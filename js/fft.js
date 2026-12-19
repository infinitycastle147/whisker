// Small radix-2 FFT + window helpers. No dependencies.
'use strict';

const FFT = (() => {
  const cache = new Map();

  function tables(n) {
    let t = cache.get(n);
    if (t) return t;
    const levels = Math.log2(n);
    if (!Number.isInteger(levels)) throw new Error('FFT size must be a power of 2');
    const rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < levels; b++) r |= ((i >>> b) & 1) << (levels - 1 - b);
      rev[i] = r;
    }
    const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) {
      cos[i] = Math.cos(2 * Math.PI * i / n);
      sin[i] = Math.sin(2 * Math.PI * i / n);
    }
    t = { rev, cos, sin };
    cache.set(n, t);
    return t;
  }

  // In-place forward FFT (sign -1). re/im are Float64Array or Float32Array of length n.
  function fft(re, im, inverse = false) {
    const n = re.length;
    const { rev, cos, sin } = tables(n);
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    const s = inverse ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >>> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const wr = cos[k], wi = s * sin[k];
          const a = i + j, b = a + half;
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
    if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }

  const winCache = new Map();
  function hann(n) {
    let w = winCache.get(n);
    if (!w) {
      w = new Float64Array(n);
      for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / n); // periodic Hann (COLA at hop n/4)
      winCache.set(n, w);
    }
    return w;
  }

  const nextPow2 = (x) => 1 << Math.ceil(Math.log2(Math.max(1, x)));

  // Goertzel power of a single frequency in a real signal.
  function goertzel(sig, start, len, f, fs) {
    const w = 2 * Math.PI * f / fs, c = 2 * Math.cos(w);
    let s1 = 0, s2 = 0;
    for (let i = 0; i < len; i++) {
      const s0 = sig[start + i] + c * s1 - s2;
      s2 = s1; s1 = s0;
    }
    return (s1 * s1 + s2 * s2 - c * s1 * s2) / (len * len);
  }

  return { fft, hann, nextPow2, goertzel };
})();
