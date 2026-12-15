// Minimal MP3 encoder: LAME compiled to WebAssembly by the wasm-media-encoders project (MIT,
// https://github.com/arseneyr/wasm-media-encoders, v0.7.0). LAME itself is LGPL (https://lame.sourceforge.io).
// This replaces that package's JS wrapper with a smaller one; the .wasm is used unmodified.
// LAME_WASM_B64 is filled in by build.js.
var MP3 = (function () {
  'use strict';
  var mod = null;
  function b64(s) {
    if (typeof atob === 'function') { var bin = atob(s), u = new Uint8Array(bin.length); for (var i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return u; }
    return Uint8Array.from(Buffer.from(s, 'base64'));
  }
  async function load() {
    if (mod) return mod;
    var imports = { wasi_snapshot_preview1: { proc_exit: function (c) { throw new Error('MP3 encoder exit(' + c + ')'); } },
      env: { emscripten_notify_memory_growth: function () {} } };
    var r = await WebAssembly.instantiate(b64(LAME_WASM_B64), imports);
    mod = r.instance.exports; mod._initialize();
    return mod;
  }
  // opts: { channels, sampleRate, bitrate (CBR kbps) | vbrQuality (0 best .. 9.999) }
  async function Encoder(opts) {
    var m = await load();
    var p = m.malloc(20), I = function (ptr, n) { return new Int32Array(m.memory.buffer, ptr, n); };
    var hdr = I(p, 5), f = new Float32Array(m.memory.buffer, p + 12, 1);
    hdr[0] = opts.channels; hdr[1] = opts.sampleRate; hdr[2] = opts.bitrate || 0; hdr[4] = opts.outputSampleRate || 0;
    f[0] = opts.bitrate ? -1 : (opts.vbrQuality == null ? 2 : opts.vbrQuality);
    var ref = m.enc_init(p); m.free(p);
    if (!ref) throw new Error('MP3 encoder failed to start');
    var ch = opts.channels;
    return {
      // returns a copy of the MP3 bytes produced so far
      encode: function (L, R) {
        var n = L.length, ptrs = m.enc_get_pcm(ref, n);
        if (!ptrs) throw new Error('MP3 encoder out of memory');
        var pp = I(ptrs, ch);
        new Float32Array(m.memory.buffer, pp[0], n).set(L);
        if (ch > 1) new Float32Array(m.memory.buffer, pp[1], n).set(R || L);
        var len = m.enc_encode(ref, n);
        if (len < 0) throw new Error('MP3 encoding error ' + len);
        return new Uint8Array(m.memory.buffer, m.enc_get_out_buf(ref), len).slice();
      },
      finish: function () {
        var len = m.enc_flush(ref);
        if (len < 0) throw new Error('MP3 encoding error ' + len);
        var out = new Uint8Array(m.memory.buffer, m.enc_get_out_buf(ref), len).slice();
        m.enc_free(ref);
        return out;
      }
    };
  }
  return { Encoder: Encoder };
})();
if (typeof module !== 'undefined') module.exports = MP3;
