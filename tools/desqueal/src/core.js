// Desqueal DSP core. Plain JS, no dependencies: runs in a Web Worker and in Node (for tests).
//
// Two passes over a recording:
//   1. Analyzer  - looks for narrow tones that sit at the same frequency for a large part of the show.
//                  Speech and music move around; an electrical whine does not. Those bins become "lines".
//   2. Cleaner   - short-time FFT, overlap-add. In each frame it checks whether the learned lines are
//                  sticking out above their surroundings ("gate"). Only then does it pull each line down
//                  to the local floor. Frames without the whine (e.g. music) pass through bit-for-bit
//                  except for float rounding.
//
// Both channels of a stereo pair are packed into one complex FFT (L + iR), which halves the work.

var DQ = (function () {
  'use strict';

  var N = 8192;               // FFT size: 5.4 Hz bins at 44.1 kHz
  // How far past a learned tone's edge the cut reaches (bins). Whine tones are wider at the base than
  // the detector sees. Measured on the 2024-06-08 show (energy within 50 Hz of each tone vs. halfway
  // between tones, quietest frames): 1 bin left +2.5 dB of whine, 3 bins ~0 dB, 5 bins cut 3 dB too deep.
  var PAD = 3;
  var LN10_10 = Math.LN10 / 10;

  function makeFFT(n) {
    var rev = new Uint32Array(n), bits = Math.round(Math.log2(n));
    for (var i = 0; i < n; i++) {
      var r = 0;
      for (var b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      rev[i] = r;
    }
    var cs = new Float64Array(n / 2), sn = new Float64Array(n / 2);
    for (var k = 0; k < n / 2; k++) { cs[k] = Math.cos(2 * Math.PI * k / n); sn[k] = -Math.sin(2 * Math.PI * k / n); }
    // In-place complex FFT. inverse=true gives the unscaled inverse (caller divides by n).
    return function fft(re, im, inverse) {
      for (var i = 0; i < n; i++) {
        var j = rev[i];
        if (j > i) { var t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
      }
      var sgn = inverse ? -1 : 1;
      for (var size = 2; size <= n; size <<= 1) {
        var half = size >> 1, step = n / size;
        for (var jj = 0, tw = 0; jj < half; jj++, tw += step) {
          var wr = cs[tw], wi = sgn * sn[tw];
          for (var a = jj; a < n; a += size) {
            var bb = a + half;
            var xr = re[bb] * wr - im[bb] * wi, xi = re[bb] * wi + im[bb] * wr;
            re[bb] = re[a] - xr; im[bb] = im[a] - xi;
            re[a] += xr; im[a] += xi;
          }
        }
      }
    };
  }

  var fft = makeFFT(N);

  function hann(n, sqrt) {
    var w = new Float64Array(n);
    for (var i = 0; i < n; i++) { var v = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n); w[i] = sqrt ? Math.sqrt(v) : v; }
    return w;
  }

  // Simple growable stereo FIFO used by both passes.
  function Fifo() { this.L = new Float32Array(1 << 16); this.R = new Float32Array(1 << 16); this.start = 0; this.end = 0; }
  Fifo.prototype.push = function (L, R) {
    var n = L.length;
    if (this.end + n > this.L.length) {
      var live = this.end - this.start;
      if (live + n > this.L.length) {
        var cap = this.L.length; while (cap < live + n) cap *= 2;
        var nl = new Float32Array(cap), nr = new Float32Array(cap);
        nl.set(this.L.subarray(this.start, this.end)); nr.set(this.R.subarray(this.start, this.end));
        this.L = nl; this.R = nr;
      } else {
        this.L.copyWithin(0, this.start, this.end); this.R.copyWithin(0, this.start, this.end);
      }
      this.end = live; this.start = 0;
    }
    this.L.set(L, this.end);
    if (R) this.R.set(R, this.end); else this.R.fill(0, this.end, this.end + n);
    this.end += n;
  };
  Fifo.prototype.size = function () { return this.end - this.start; };

  // ---------------------------------------------------------------- pass 1
  // opts.exclude: lines already found. Their bins are blanked out (bridged over with the level on either
  // side), so fainter tones right next to them, which their big neighbour used to hide, can be detected.
  function Analyzer(sampleRate, opts) {
    opts = opts || {};
    this.sr = sampleRate;
    this.bw = sampleRate / N;
    this.kmin = Math.max(4, Math.round((opts.fmin || 4000) / this.bw));
    this.kmax = Math.min(N / 2 - 40, Math.round(Math.min(opts.fmax || 16500, sampleRate / 2 - 300) / this.bw));
    this.ra = Math.round(45 / this.bw);   // ring around a bin used as its "floor": 45..115 Hz away
    this.rb = Math.round(115 / this.bw);
    this.win = hann(N, false);
    this.fifo = new Fifo();
    this.counts = new Float64Array(N / 2 + 1);
    this.frames = 0;
    this.peaks = [];     // per analysis frame: Uint16Array of prominent bins
    this.loud = [];      // per analysis frame: level in dB
    this.re = new Float64Array(N); this.im = new Float64Array(N);
    this.P = new Float64Array(N / 2 + 1); this.S = new Float64Array(N / 2 + 2); this.LP = new Float64Array(N / 2 + 1);
    this.masked = new Uint8Array(N / 2 + 1); this.gaps = [];
    var self = this;
    (opts.exclude || []).forEach(function (l) {
      var a = Math.max(2, l.lo - PAD), b = Math.min(N / 2 - 2, l.hi + PAD);
      for (var k = a; k <= b; k++) self.masked[k] = 1;
    });
    for (var k = 1, a0 = -1; k < N / 2; k++) {   // merge masked bins into runs [a, b]
      if (this.masked[k] && a0 < 0) a0 = k;
      if (!this.masked[k] && a0 >= 0) { this.gaps.push([a0, k - 1]); a0 = -1; }
    }
  }
  Analyzer.prototype.push = function (L, R) {
    this.fifo.push(L, R);
    while (this.fifo.size() >= N) { this._frame(this.fifo.L, this.fifo.R, this.fifo.start); this.fifo.start += N; }
  };
  Analyzer.prototype._frame = function (L, R, p) {
    var re = this.re, im = this.im, w = this.win, P = this.P, S = this.S, i, k;
    for (i = 0; i < N; i++) { re[i] = L[p + i] * w[i]; im[i] = R[p + i] * w[i]; }
    fft(re, im, false);
    var tot = 0;
    for (k = 1; k < N / 2; k++) {
      var a = re[k], b = im[k], c = re[N - k], d = im[N - k];
      P[k] = 0.5 * (a * a + b * b + c * c + d * d) + 1e-20;
      tot += P[k];
    }
    this.loud.push(10 * Math.log10(tot + 1e-12));
    var LP = this.LP;
    for (k = 0; k <= N / 2; k++) LP[k] = Math.log(P[k] || 1e-20);
    for (var gi = 0; gi < this.gaps.length; gi++) {
      var ga = this.gaps[gi][0], gb = this.gaps[gi][1], va = LP[ga - 1], vb = LP[gb + 1];
      for (k = ga; k <= gb; k++) LP[k] = va + (vb - va) * (k - ga + 1) / (gb - ga + 2);
    }
    // prefix sums of log power, so each bin's ring average is O(1)
    S[0] = 0;
    for (k = 0; k <= N / 2; k++) S[k + 1] = S[k] + LP[k];
    var ra = this.ra, rb = this.rb, cnt = rb - ra + 1, thr = 10 * LN10_10, hits = [];
    for (k = this.kmin; k <= this.kmax; k++) {
      if (this.masked[k] || !(LP[k] > LP[k - 1] && LP[k] >= LP[k + 1])) continue;
      // must stand out above BOTH sides: a real tone does, the edge of a filtered band doesn't
      var left = (S[k - ra + 1] - S[k - rb]) / cnt, right = (S[k + rb + 1] - S[k + ra]) / cnt;
      if (LP[k] - Math.max(left, right) > thr) { this.counts[k]++; hits.push(k); }
    }
    this.peaks.push(Uint16Array.from(hits));
    this.frames++;
  };
  // Picks the bins that are prominent far more often than chance, merges neighbours into lines.
  Analyzer.prototype.learn = function (opts) {
    opts = opts || {};
    var minShare = opts.minShare || 0.04;   // a line must stick out in at least 4% of the whole show
    var F = Math.max(1, this.frames), k, sm = new Float64Array(N / 2 + 1), vals = [];
    for (k = this.kmin; k <= this.kmax; k++) {
      sm[k] = (this.counts[k - 1] + this.counts[k] + this.counts[k + 1]) / F; // peaks wobble a bin either way
      vals.push(sm[k]);
    }
    vals.sort(function (a, b) { return a - b; });
    var base = vals[vals.length >> 1] || 0;
    var thr = Math.max(minShare, base * (opts.baseMult || 4));
    var lines = [], cur = null;
    for (k = this.kmin; k <= this.kmax; k++) {
      if (sm[k] >= thr) {
        if (cur && k - cur.hi <= 2) { cur.hi = k; if (sm[k] > cur.share) { cur.share = sm[k]; cur.peak = k; } }
        else { cur = { lo: k, hi: k, peak: k, share: sm[k] }; lines.push(cur); }
      }
    }
    var bw = this.bw, maxW = Math.max(3, Math.round((opts.maxWidthHz || 70) / bw));
    // a whine tone is narrow; a wide band that is often "peaky" is a voice or instrument range, not a tone
    lines = lines.filter(function (l) { return l.hi - l.lo + 1 <= maxW; });
    lines.forEach(function (l) { l.freq = l.peak * bw; });
    this.lines = lines;
    this.thr = thr; this.base = base;
    this.persist = { kmin: this.kmin, bw: bw, share: Float32Array.from(sm.subarray(this.kmin, this.kmax + 1)) };
    return lines;
  };
  // After learn(): per analysis frame, how many learned lines were prominent.
  Analyzer.prototype.timeline = function () {
    var lines = this.lines || [], map = new Int16Array(N / 2 + 1).fill(-1);
    lines.forEach(function (l, i) { for (var k = l.lo - 1; k <= l.hi + 1; k++) map[k] = i; });
    var gate = gateCount(lines.length);
    var out = new Uint8Array(this.frames), seen = new Int32Array(lines.length).fill(-1);
    for (var f = 0; f < this.frames; f++) {
      var pk = this.peaks[f], c = 0;
      for (var j = 0; j < pk.length; j++) { var li = map[pk[j]]; if (li >= 0 && seen[li] !== f) { seen[li] = f; c++; } }
      out[f] = Math.min(255, c);
    }
    return { counts: out, gate: gate, hop: N / this.sr, loud: Float32Array.from(this.loud) };
  };

  function gateCount(nLines) { return Math.max(1, Math.min(5, Math.round(nLines * 0.1))); }

  // ---------------------------------------------------------------- pass 2
  function Cleaner(sampleRate, lines, opts) {
    opts = opts || {};
    this.sr = sampleRate;
    this.H = N / 4;
    this.win = hann(N, true);
    this.detect = Math.pow(10, (opts.detectDb || 10) / 10); // line must be this far over its floor to count for the gate
    this.cut = Math.pow(10, (opts.cutDb || 3) / 10);        // bins above floor*cut get pulled down to the floor
    this.gate = opts.gate || gateCount(lines.length);
    this.holdFrames = opts.holdFrames == null ? 3 : opts.holdFrames;
    this.hold = 0;
    var bw = sampleRate / N, ra = Math.round(45 / bw), rb = Math.round(115 / bw);
    var mask = new Uint8Array(N / 2 + 1);
    var pad = opts.pad == null ? PAD : opts.pad;
    this.lines = lines.map(function (l) {
      var lo = Math.max(2, l.lo - pad), hi = Math.min(N / 2 - 2, l.hi + pad);
      for (var k = lo; k <= hi; k++) mask[k] = 1;
      return { lo: lo, hi: hi, g: new Float64Array(hi - lo + 1) };   // g: each bin's attenuation in dB, smoothed over time
    });
    // The cut eases in fast and out slowly. Re-deciding it from scratch every slice made it flicker
    // ~21 times a second, and that flicker itself created faint new tones either side of each whine tone.
    var hopSec = this.H / sampleRate;
    this.att = Math.exp(-hopSec / ((opts.attackMs || 5) / 1000));
    this.rel = Math.exp(-hopSec / ((opts.releaseMs || 300) / 1000));
    this.lines.forEach(function (l) {
      var ring = [];
      for (var k = l.lo - rb; k <= l.hi + rb; k++) {
        if (k < 1 || k >= N / 2 || mask[k]) continue;
        if (k > l.lo - ra && k < l.hi + ra) continue;
        ring.push(k);
      }
      l.ring = Uint16Array.from(ring);
      l.tmp = new Float64Array(ring.length);
    });
    this.fifo = new Fifo();
    this.acc = { L: new Float64Array(N), R: new Float64Array(N) }; // overlap-add accumulator, circular over N
    this.accPos = 0;
    this.re = new Float64Array(N); this.im = new Float64Array(N);
    this.pending = N - this.H;  // leading zeros we must drop from the output
    this.inCount = 0; this.outCount = 0;
    this.frames = 0; this.gatedFrames = 0;
    this.fifo.push(new Float32Array(N - this.H), null); // prime so the first frame ends at the first hop
  }
  Cleaner.prototype._power = function (k) {
    var re = this.re, im = this.im;
    return 0.5 * (re[k] * re[k] + im[k] * im[k] + re[N - k] * re[N - k] + im[N - k] * im[N - k]) + 1e-20;
  };
  Cleaner.prototype._floor = function (l) {
    var t = l.tmp, r = l.ring;
    for (var i = 0; i < r.length; i++) t[i] = this._power(r[i]);
    t.sort();
    return t[t.length >> 1];
  };
  Cleaner.prototype._frame = function (outL, outR, o) {
    var f = this.fifo, p = f.start, L = f.L, R = f.R, w = this.win, re = this.re, im = this.im, H = this.H, i, k;
    for (i = 0; i < N; i++) { re[i] = L[p + i] * w[i]; im[i] = R[p + i] * w[i]; }
    fft(re, im, false);
    var lines = this.lines, floors = new Float64Array(lines.length), hits = 0;
    for (var li = 0; li < lines.length; li++) {
      var l = lines[li], fl = this._floor(l), pk = 0;
      floors[li] = fl;
      for (k = l.lo; k <= l.hi; k++) { var pw = this._power(k); if (pw > pk) pk = pw; }
      if (pk > fl * this.detect) hits++;
    }
    if (hits >= this.gate) this.hold = this.holdFrames + 1;
    var on = this.hold > 0, any = false;
    if (on) { this.hold--; this.gatedFrames++; }
    for (li = 0; li < lines.length; li++) {
      var ln = lines[li], fl2 = floors[li], lim = fl2 * this.cut, g = ln.g;
      for (k = ln.lo; k <= ln.hi; k++) {
        // each bin that sticks out is brought down to the level of the sound around the line
        var pw2 = this._power(k), j0 = k - ln.lo, target = 0;
        if (on && pw2 > lim) target = 10 * Math.log10(fl2 / pw2);
        g[j0] = target + (g[j0] - target) * (target < g[j0] ? this.att : this.rel);
        if (g[j0] < -0.05) {
          any = true;
          var sc = Math.pow(10, g[j0] / 20);
          re[k] *= sc; im[k] *= sc; re[N - k] *= sc; im[N - k] *= sc;
        }
      }
    }
    var acc = this.acc, ap = this.accPos;
    if (any) {
      fft(re, im, true);
      var g = 1 / (2 * N);  // 1/N for the inverse FFT, 1/2 because sqrt-Hann^2 at 75% overlap sums to 2
      for (i = 0; i < N; i++) { var j = (ap + i) & (N - 1); acc.L[j] += re[i] * w[i] * g; acc.R[j] += im[i] * w[i] * g; }
    } else {
      // untouched frame: skip the inverse FFT, its overlap-add contribution is just x * w^2 / 2
      for (i = 0; i < N; i++) { var j2 = (ap + i) & (N - 1), ww = w[i] * w[i] * 0.5; acc.L[j2] += L[p + i] * ww; acc.R[j2] += R[p + i] * ww; }
    }
    // first H samples of this frame are now final
    for (i = 0; i < H; i++) {
      var jo = (ap + i) & (N - 1);
      outL[o + i] = acc.L[jo]; outR[o + i] = acc.R[jo];
      acc.L[jo] = 0; acc.R[jo] = 0;
    }
    this.accPos = (ap + H) & (N - 1);
    f.start += H;
    this.frames++;
  };
  // Feed audio; returns the cleaned audio that is ready (the cleaner has ~N samples of latency).
  Cleaner.prototype.push = function (L, R) {
    this.inCount += L.length;
    this.fifo.push(L, R);
    return this._run();
  };
  Cleaner.prototype.finish = function () {
    this.fifo.push(new Float32Array(N), null);
    return this._run();
  };
  Cleaner.prototype._run = function () {
    var nf = this.fifo.size() >= N ? Math.floor((this.fifo.size() - N) / this.H) + 1 : 0;
    var oL = new Float32Array(nf * this.H), oR = new Float32Array(nf * this.H);
    for (var f = 0; f < nf; f++) this._frame(oL, oR, f * this.H);
    return this._emit(oL, oR);
  };
  Cleaner.prototype._emit = function (oL, oR) {
    var drop = Math.min(this.pending, oL.length);
    this.pending -= drop;
    var n = oL.length - drop;
    var remain = this.inCount - this.outCount;
    if (n > remain) n = remain;
    this.outCount += n;
    return { L: oL.subarray(drop, drop + n), R: oR.subarray(drop, drop + n) };
  };

  return { N: N, PAD: PAD, Analyzer: Analyzer, Cleaner: Cleaner, gateCount: gateCount };
})();

if (typeof module !== 'undefined') module.exports = DQ;
