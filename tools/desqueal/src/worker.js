// Desqueal worker: decodes audio (MP3 via WebCodecs, WAV directly, or PCM handed over by the page),
// runs the DSP core and writes a 16-bit WAV. Concatenated after core.js at build time.
/* global DQ */
'use strict';

var MP3_BR = { 1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], 2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160] };
var MP3_SR = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };

function mp3Header(b, p) {
  if (p + 4 > b.length || b[p] !== 0xff || (b[p + 1] & 0xe0) !== 0xe0) return null;
  var ver = (b[p + 1] >> 3) & 3, layer = (b[p + 1] >> 1) & 3;
  if (ver === 1 || layer !== 1) return null;               // MPEG audio layer III only
  var bri = b[p + 2] >> 4, sri = (b[p + 2] >> 2) & 3, pad = (b[p + 2] >> 1) & 1;
  if (bri === 0 || bri === 15 || sri === 3) return null;
  var br = MP3_BR[ver === 3 ? 1 : 2][bri] * 1000, sr = MP3_SR[ver][sri];
  return { sr: sr, len: Math.floor((ver === 3 ? 144 : 72) * br / sr) + pad, ch: (b[p + 3] >> 6) === 3 ? 1 : 2, spf: ver === 3 ? 1152 : 576, ver: ver };
}

function isWav(h) { return h[0] === 0x52 && h[1] === 0x49 && h[2] === 0x46 && h[3] === 0x46 && h[8] === 0x57 && h[9] === 0x41 && h[10] === 0x56 && h[11] === 0x45; }

// ------------------------------------------------------------------ sources
// Every source: { sr, channels, frames (sample frames, maybe approximate), read(fromSec, toSec, onBlock, onProgress) }

async function openWav(file) {
  var head = new DataView(await file.slice(0, Math.min(file.size, 1 << 20)).arrayBuffer());
  var p = 12, fmt = null, dataOff = -1, dataLen = 0;
  while (p + 8 <= head.byteLength) {
    var id = String.fromCharCode(head.getUint8(p), head.getUint8(p + 1), head.getUint8(p + 2), head.getUint8(p + 3));
    var sz = head.getUint32(p + 4, true);
    if (id === 'fmt ') {
      var tag = head.getUint16(p + 8, true);
      if (tag === 0xfffe) tag = head.getUint16(p + 32, true);
      fmt = { tag: tag, ch: head.getUint16(p + 10, true), sr: head.getUint32(p + 12, true), align: head.getUint16(p + 20, true), bits: head.getUint16(p + 22, true) };
    }
    if (id === 'data') { dataOff = p + 8; dataLen = Math.min(sz, file.size - dataOff); break; }
    p += 8 + sz + (sz & 1);
  }
  if (!fmt || dataOff < 0) throw new Error('This WAV file has no audio data I can find.');
  if (!((fmt.tag === 1 && [8, 16, 24, 32].indexOf(fmt.bits) >= 0) || (fmt.tag === 3 && (fmt.bits === 32 || fmt.bits === 64))))
    throw new Error('Unsupported WAV encoding (format ' + fmt.tag + ', ' + fmt.bits + '-bit).');
  var frames = Math.floor(dataLen / fmt.align), bps = fmt.bits / 8;
  return {
    kind: 'WAV', sr: fmt.sr, channels: fmt.ch, frames: frames,
    read: async function (from, to, onBlock, onProgress) {
      var f0 = Math.max(0, Math.round((from || 0) * fmt.sr)), f1 = to == null ? frames : Math.min(frames, Math.round(to * fmt.sr));
      var step = 1 << 16;
      for (var f = f0; f < f1; f += step) {
        var n = Math.min(step, f1 - f);
        var dv = new DataView(await file.slice(dataOff + f * fmt.align, dataOff + (f + n) * fmt.align).arrayBuffer());
        var L = new Float32Array(n), R = fmt.ch > 1 ? new Float32Array(n) : null;
        for (var i = 0; i < n; i++) {
          var o = i * fmt.align;
          L[i] = sampleAt(dv, o, fmt, bps);
          if (R) R[i] = sampleAt(dv, o + bps, fmt, bps);
        }
        onBlock(L, R);
        if (onProgress) onProgress((f + n - f0) / (f1 - f0));
        await drainSink();
        await tick();
      }
    }
  };
}
function sampleAt(dv, o, fmt, bps) {
  if (fmt.tag === 3) return bps === 4 ? dv.getFloat32(o, true) : dv.getFloat64(o, true);
  switch (bps) {
    case 1: return (dv.getUint8(o) - 128) / 128;
    case 2: return dv.getInt16(o, true) / 32768;
    case 3: var v = dv.getUint8(o) | (dv.getUint8(o + 1) << 8) | (dv.getInt8(o + 2) << 16); return v / 8388608;
    default: return dv.getInt32(o, true) / 2147483648;
  }
}

async function openMp3(file, onProgress) {
  if (typeof AudioDecoder === 'undefined') return null;
  // Index every frame: byte offset + length. Handles a stream capture that starts mid-frame.
  var offs = new Float64Array(1 << 16), lens = new Uint16Array(1 << 16), count = 0, info = null;
  var CH = 8 << 20, pos = 0, carry = new Uint8Array(0), synced = false;
  if (file.size > 10) {
    var id3 = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (id3[0] === 0x49 && id3[1] === 0x44 && id3[2] === 0x33)
      pos = 10 + ((id3[6] & 0x7f) << 21 | (id3[7] & 0x7f) << 14 | (id3[8] & 0x7f) << 7 | (id3[9] & 0x7f));
  }
  var base = pos;   // file offset of carry[0]
  while (base + carry.length < file.size) {
    var chunk = new Uint8Array(await file.slice(base + carry.length, Math.min(file.size, base + carry.length + CH)).arrayBuffer());
    var b = new Uint8Array(carry.length + chunk.length); b.set(carry); b.set(chunk, carry.length);
    var atEnd = base + b.length >= file.size, p = 0;
    while (p + 4 <= b.length) {
      var h = mp3Header(b, p);
      if (h && !synced) {   // require two more valid frames in a row before trusting a sync word
        var h2 = mp3Header(b, p + h.len), h3 = h2 && mp3Header(b, p + h.len + h2.len);
        if (!h2 || !h3) { if (!atEnd && p + 4000 > b.length) break; h = null; }
        else if (h2.sr !== h.sr) h = null;
      }
      if (!h || (info && h.sr !== info.sr)) { synced = false; p++; continue; }
      if (p + h.len > b.length) { if (!atEnd) break; else { p = b.length; break; } }
      synced = true;
      if (!info) {
        info = h;
        // skip a Xing/Info header frame: it decodes to silence
        var side = h.ver === 3 ? (h.ch === 1 ? 17 : 32) : (h.ch === 1 ? 9 : 17), tagAt = p + 4 + side;
        var tg = String.fromCharCode(b[tagAt], b[tagAt + 1], b[tagAt + 2], b[tagAt + 3]);
        if (tg === 'Xing' || tg === 'Info') { p += h.len; continue; }
      }
      if (count === offs.length) {
        var no = new Float64Array(count * 2); no.set(offs); offs = no;
        var nl = new Uint16Array(count * 2); nl.set(lens); lens = nl;
      }
      offs[count] = base + p; lens[count] = h.len; count++;
      p += h.len;
    }
    carry = b.slice(p); base += p;
    if (onProgress) onProgress(Math.min(1, base / file.size));
    if (atEnd) break;
  }
  if (!info || count < 2) throw new Error('No MP3 audio frames found in this file.');
  var cfg = { codec: 'mp3', sampleRate: info.sr, numberOfChannels: info.ch };
  var sup = await AudioDecoder.isConfigSupported(cfg).catch(function () { return { supported: false }; });
  if (!sup.supported) return null;
  var spf = info.spf;
  return {
    kind: 'MP3', sr: info.sr, channels: info.ch, frames: count * spf,
    read: function (from, to, onBlock, onProgressR) {
      return new Promise(function (resolve, reject) {
        var s0 = Math.max(0, Math.round((from || 0) * info.sr)), s1 = to == null ? Infinity : Math.round(to * info.sr);
        var target = Math.floor(s0 / spf), warm = Math.min(target, 12);   // decode a few frames early: bit reservoir
        var i0 = target - warm, i1 = to == null ? count : Math.min(count, Math.ceil(s1 / spf) + 2);
        var outPos = i0 * spf, failed = false;
        var dec = new AudioDecoder({
          output: function (ad) {
            var n = ad.numberOfFrames, nc = ad.numberOfChannels;
            var L = new Float32Array(n), R = nc > 1 ? new Float32Array(n) : null;
            ad.copyTo(L, { planeIndex: 0, format: 'f32-planar' });
            if (R) ad.copyTo(R, { planeIndex: 1, format: 'f32-planar' });
            ad.close();
            var a = outPos, e = outPos + n; outPos = e;
            var lo = Math.max(a, s0), hi = Math.min(e, s1);
            if (hi <= lo) return;
            if (lo > a || hi < e) { L = L.subarray(lo - a, hi - a); if (R) R = R.subarray(lo - a, hi - a); }
            onBlock(L, R);
          },
          error: function (e) { failed = true; reject(e); }
        });
        dec.configure(cfg);
        (async function () {
          var i = i0, SL = 2 << 20;
          while (i < i1 && !failed) {
            // read a slab of whole frames
            var j = i, end = offs[i];
            while (j < i1 && offs[j] + lens[j] - offs[i] <= SL) { end = offs[j] + lens[j]; j++; }
            if (j === i) { end = offs[i] + lens[i]; j = i + 1; }
            var slab = new Uint8Array(await file.slice(offs[i], end).arrayBuffer()), sb = offs[i];
            for (var k = i; k < j; k++) {
              dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: Math.round(k * spf * 1e6 / info.sr), data: slab.subarray(offs[k] - sb, offs[k] - sb + lens[k]) }));
              if (dec.decodeQueueSize > 200) await new Promise(function (r) { dec.addEventListener('dequeue', r, { once: true }); });
            }
            i = j;
            if (onProgressR) onProgressR((i - i0) / (i1 - i0));
            await drainSink();
          }
          if (failed) return;
          await dec.flush();
          dec.close();
          resolve();
        })().catch(function (e) { failed = true; reject(e); });
      });
    }
  };
}

function openPcm(pcm) {
  var L = pcm.L, R = pcm.R, sr = pcm.sr;
  return {
    kind: 'decoded', sr: sr, channels: R ? 2 : 1, frames: L.length,
    read: async function (from, to, onBlock, onProgress) {
      var a = Math.max(0, Math.round((from || 0) * sr)), b = to == null ? L.length : Math.min(L.length, Math.round(to * sr)), step = 1 << 16;
      for (var i = a; i < b; i += step) {
        var e = Math.min(b, i + step);
        onBlock(L.subarray(i, e), R ? R.subarray(i, e) : null);
        if (onProgress) onProgress((e - a) / (b - a));
        if (((i - a) / step) % 16 === 0) await tick();
      }
    }
  };
}

async function openSource(msg, onProgress) {
  if (msg.pcm) return openPcm(msg.pcm);
  var file = msg.file;
  var head = new Uint8Array(await file.slice(0, 12).arrayBuffer());
  if (isWav(head)) return openWav(file);
  if (/\.mp3$/i.test(file.name) || (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) || mp3Header(head, 0)) {
    var s = await openMp3(file, onProgress);
    if (s) return s;
  }
  return null;  // page falls back to the browser's own decoder
}

function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }

// ------------------------------------------------------------------ output
// The current sink, so the readers can wait for the disk (or the MP3 encoder) to catch up.
var currentSink = null;
function drainSink() { return currentSink ? currentSink.drain() : Promise.resolve(); }

// Bytes to a file on disk (File System Access) or, failing that, to a Blob built in parts.
function ByteSink(writable, type) {
  this.w = writable; this.type = type; this.bytes = 0; this.queued = 0;
  this.parts = []; this.partBytes = 0; this.blobs = [];
  this.chain = Promise.resolve();
}
ByteSink.prototype.write = function (u8) {
  this.bytes += u8.byteLength;
  if (this.w) {
    var w = this.w; this.queued += u8.byteLength;
    this.chain = this.chain.then(function () { return w.write(u8); });
  } else {
    this.parts.push(u8); this.partBytes += u8.byteLength;
    if (this.partBytes > (32 << 20)) { this.blobs.push(new Blob(this.parts)); this.parts = []; this.partBytes = 0; }
  }
};
ByteSink.prototype.drain = function () {
  var self = this;
  return this.w && this.queued > (48 << 20) ? this.chain.then(function () { self.queued = 0; }) : Promise.resolve();
};
// head: bytes that belong at the very start but are only known at the end (WAV header)
ByteSink.prototype.finish = async function (head) {
  if (this.w) {
    await this.chain;
    if (head) await this.w.write({ type: 'write', position: 0, data: head });
    await this.w.close();
    return null;
  }
  if (this.parts.length) this.blobs.push(new Blob(this.parts));
  return new Blob((head ? [head] : []).concat(this.blobs), { type: this.type });
};

function WavSink(sr, ch, writable) {
  this.sr = sr; this.ch = ch; this.out = new ByteSink(writable, 'audio/wav'); this.data = 0;
  if (writable) this.out.write(new Uint8Array(44));   // placeholder, patched in finish()
}
WavSink.prototype.write = function (L, R) {
  var n = L.length, ch = this.ch, buf = new Int16Array(n * ch);
  for (var i = 0; i < n; i++) {
    buf[i * ch] = q16(L[i]);
    if (ch > 1) buf[i * ch + 1] = q16(R ? R[i] : L[i]);
  }
  this.data += buf.byteLength;
  this.out.write(new Uint8Array(buf.buffer));
};
WavSink.prototype.drain = function () { return this.out.drain(); };
function q16(v) { var x = Math.round(v * 32767); return x > 32767 ? 32767 : x < -32768 ? -32768 : x; }
WavSink.prototype.header = function () {
  var h = new DataView(new ArrayBuffer(44)), ch = this.ch, sr = this.sr, len = this.data;
  function s(o, t) { for (var i = 0; i < 4; i++) h.setUint8(o + i, t.charCodeAt(i)); }
  s(0, 'RIFF'); h.setUint32(4, Math.min(0xffffffff, 36 + len), true); s(8, 'WAVE'); s(12, 'fmt ');
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, ch, true); h.setUint32(24, sr, true);
  h.setUint32(28, sr * ch * 2, true); h.setUint16(32, ch * 2, true); h.setUint16(34, 16, true);
  s(36, 'data'); h.setUint32(40, Math.min(0xffffffff, len), true);
  return h.buffer;
};
WavSink.prototype.finish = async function () {
  var blob = await this.out.finish(this.header());
  return { blob: blob, bytes: this.data + 44 };
};

// Hands cleaned audio to the MP3 encoder worker over a MessagePort, in ~1.5 s batches,
// with at most a few batches in flight so memory stays flat if the encoder is the slower one.
function RemoteSink(port, ch) {
  this.port = port; this.ch = ch; this.bufL = []; this.bufR = []; this.n = 0; this.inflight = 0; this.waiters = [];
  var self = this;
  port.onmessage = function (e) {
    var d = e.data;
    if (d.ack) { self.inflight--; var w = self.waiters; self.waiters = []; w.forEach(function (f) { f(); }); }
    if (d.done && self.onDone) self.onDone(d);
    if (d.error) {
      self.err = new Error('MP3 encoder: ' + d.error);
      if (self.onError) self.onError(self.err);
      var ws = self.waiters; self.waiters = []; ws.forEach(function (f) { f(); });
    }
  };
}
RemoteSink.prototype.write = function (L, R) {
  if (this.err) throw this.err;
  if (!L.length) return;
  this.bufL.push(L.slice()); this.bufR.push((R || L).slice()); this.n += L.length;
  if (this.n >= 65536) this._send();
};
RemoteSink.prototype._send = function () {
  if (!this.n) return;
  var L = new Float32Array(this.n), R = new Float32Array(this.n), o = 0;
  for (var i = 0; i < this.bufL.length; i++) { L.set(this.bufL[i], o); R.set(this.bufR[i], o); o += this.bufL[i].length; }
  this.bufL = []; this.bufR = []; this.n = 0; this.inflight++;
  this.port.postMessage({ pcm: true, L: L, R: R }, [L.buffer, R.buffer]);
};
RemoteSink.prototype.drain = function () {
  var self = this;
  if (this.err) return Promise.reject(this.err);
  if (this.inflight <= 6) return Promise.resolve();
  return new Promise(function (r) { self.waiters.push(r); }).then(function () { return self.drain(); });
};
RemoteSink.prototype.finish = function () {
  var self = this;
  this._send();
  return new Promise(function (resolve, reject) {
    if (self.err) { reject(self.err); return; }
    self.onDone = function (d) { resolve({ blob: d.blob, bytes: d.bytes }); };
    self.onError = reject;
    self.port.postMessage({ end: true });
  });
};

// ------------------------------------------------------------------ jobs
function post(m, tr) { self.postMessage(m, tr || []); }

async function analyze(msg) {
  var src = await openSource(msg, function (f) { post({ id: msg.id, type: 'progress', phase: 'Indexing', frac: f }); });
  if (!src) { post({ id: msg.id, type: 'needPcm' }); return; }
  post({ id: msg.id, type: 'source', kind: src.kind, sr: src.sr, channels: src.channels, duration: src.frames / src.sr });
  var an = new DQ.Analyzer(src.sr, msg.opts);
  var t0 = Date.now();
  await src.read(0, null, function (L, R) { an.push(L, R || L); },
    function (f) { post({ id: msg.id, type: 'progress', phase: 'Listening', frac: f, elapsed: (Date.now() - t0) / 1000 }); });
  var main = an.learn(msg.opts);
  var tl = an.timeline();
  // Second sweep: with the main tones blanked out, look for the fainter side tones next to them.
  // One cleaning pass then removes both, instead of the user having to run a file through twice.
  var side = [];
  if (main.length) {
    var an2 = new DQ.Analyzer(src.sr, Object.assign({}, msg.opts, { exclude: main }));
    t0 = Date.now();
    await src.read(0, null, function (L, R) { an2.push(L, R || L); },
      function (f) { post({ id: msg.id, type: 'progress', phase: 'Listening for fainter tones', frac: f, elapsed: (Date.now() - t0) / 1000 }); });
    side = an2.learn(msg.opts).filter(function (s) {
      return !main.some(function (m) { return s.hi >= m.lo - DQ.PAD && s.lo <= m.hi + DQ.PAD; });
    });
    side.forEach(function (s) { s.side = true; });
  }
  var lines = main.concat(side).sort(function (a, b) { return a.lo - b.lo; })
    .map(function (l) { return { lo: l.lo, hi: l.hi, freq: l.freq, share: l.share, side: !!l.side }; });
  post({ id: msg.id, type: 'analyzed', persist: an.persist, base: an.base, thr: an.thr, lines: lines, counts: tl.counts, loud: tl.loud, gate: tl.gate, hop: tl.hop, sr: src.sr, duration: src.frames / src.sr, kind: src.kind }, [tl.counts.buffer, tl.loud.buffer]);
}

async function preview(msg) {
  var src = await openSource(msg);
  if (!src) { post({ id: msg.id, type: 'needPcm' }); return; }
  var warm = Math.min(msg.t0, 1.5), from = msg.t0 - warm, sr = src.sr;
  var cl = new DQ.Cleaner(sr, msg.lines, msg.opts);
  var total = Math.round((msg.dur + warm) * sr) + 1, oL = new Float32Array(total), oR = new Float32Array(total), cL = new Float32Array(total), cR = new Float32Array(total), n = 0, m = 0;
  await src.read(from, msg.t0 + msg.dur, function (L, R) {
    R = R || L;
    var k = Math.min(L.length, total - n); oL.set(L.subarray(0, k), n); oR.set(R.subarray(0, k), n); n += k;
    var r = cl.push(L, R); k = Math.min(r.L.length, total - m); cL.set(r.L.subarray(0, k), m); cR.set(r.R.subarray(0, k), m); m += k;
  });
  var r = cl.finish(), k = Math.min(r.L.length, total - m); cL.set(r.L.subarray(0, k), m); cR.set(r.R.subarray(0, k), m); m += k;
  var s = Math.round(warm * sr), e = Math.min(n, m);
  var out = [oL, oR, cL, cR].map(function (a) { return a.slice(s, e); });
  post({ id: msg.id, type: 'preview', sr: sr, t0: msg.t0, orig: [out[0], out[1]], clean: [out[2], out[3]] }, out.map(function (a) { return a.buffer; }));
}

async function openWritable(msg) {
  if (msg.handle) return msg.handle.createWritable();
  if (msg.dir) return (await msg.dir.getFileHandle(msg.outName, { create: true })).createWritable();
  return null;
}

async function clean(msg) {
  var src = await openSource(msg, function (f) { post({ id: msg.id, type: 'progress', phase: 'Indexing', frac: f }); });
  if (!src) { post({ id: msg.id, type: 'needPcm' }); return; }
  var ch = Math.min(2, src.channels);
  var sink = msg.format === 'mp3' ? new RemoteSink(msg.port, ch) : new WavSink(src.sr, ch, await openWritable(msg));
  currentSink = sink;
  var cl = new DQ.Cleaner(src.sr, msg.lines, msg.opts), t0 = Date.now();
  await src.read(0, null, function (L, R) { var r = cl.push(L, R || L); sink.write(r.L, r.R); },
    function (f) { post({ id: msg.id, type: 'progress', phase: msg.format === 'mp3' ? 'Cleaning and encoding' : 'Cleaning', frac: f, elapsed: (Date.now() - t0) / 1000 }); });
  var r = cl.finish(); sink.write(r.L, r.R);
  if (msg.format === 'mp3') post({ id: msg.id, type: 'progress', phase: 'Finishing MP3', frac: 1, elapsed: (Date.now() - t0) / 1000 });
  var res = await sink.finish();
  currentSink = null;
  post({ id: msg.id, type: 'cleaned', blob: res.blob, gated: cl.gatedFrames / Math.max(1, cl.frames), seconds: (Date.now() - t0) / 1000, bytes: res.bytes, outName: msg.outName });
}

// Runs in a second worker: receives cleaned PCM over msg.port and writes the MP3.
async function encode(msg) {
  var port = msg.port;
  try {
    var enc = await MP3.Encoder({ channels: msg.channels, sampleRate: msg.sr, bitrate: msg.bitrate, outputSampleRate: msg.sr > 48000 ? 48000 : 0 });
    var out = new ByteSink(await openWritable(msg), 'audio/mpeg');
    currentSink = out;
    if (msg.id3v2) out.write(new Uint8Array(msg.id3v2));
  } catch (e) { port.postMessage({ error: e.message || String(e) }); return; }
  port.onmessage = function (e) {
    var d = e.data;
    try {
      if (d.pcm) {
        out.write(enc.encode(d.L, msg.channels > 1 ? d.R : null));
        out.drain().then(function () { port.postMessage({ ack: true }); });
      } else if (d.end) {
        out.write(enc.finish());
        if (msg.id3v1) out.write(new Uint8Array(msg.id3v1));
        out.finish().then(function (blob) { port.postMessage({ done: true, blob: blob, bytes: out.bytes }); },
          function (err) { port.postMessage({ error: err.message || String(err) }); });
      }
    } catch (err) { port.postMessage({ error: err.message || String(err) }); }
  };
}

self.onmessage = function (e) {
  var msg = e.data, job = { analyze: analyze, preview: preview, clean: clean, encode: encode }[msg.cmd];
  job(msg).catch(function (err) { post({ id: msg.id, type: 'error', message: (err && err.message) || String(err), stack: err && err.stack }); });
};
