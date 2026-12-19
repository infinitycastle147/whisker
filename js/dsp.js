// Signal processing for the mouse side channel.
//
// The mouse gives irregular events with integer displacement counts (dx, dy),
// and none at all while the sensor sees no motion. To get a velocity signal on a
// uniform grid, each event's counts are summed into the bin its timestamp falls
// in. An empty bin means zero motion. Interpolating between events would be
// wrong, because the absence of an event carries information.
'use strict';

class Ring {
  constructor(size) { this.size = size; this.buf = new Float32Array(size); this.count = 0; }
  push(v) { this.buf[this.count % this.size] = v; this.count++; }
  get(i) { return this.buf[((i % this.size) + this.size) % this.size]; }
  // Copy samples [start, start+len) (absolute indices) into a new array; older than the ring returns 0.
  slice(start, len) {
    const out = new Float32Array(len);
    const oldest = Math.max(0, this.count - this.size);
    for (let i = 0; i < len; i++) {
      const a = start + i;
      out[i] = (a >= oldest && a < this.count) ? this.buf[a % this.size] : 0;
    }
    return out;
  }
}

// Bins timestamped events onto a uniform grid of `fs` samples per second.
class UniformStream {
  constructor(fs, onSample, latencyMs = 40) {
    this.fs = fs; this.onSample = onSample; this.latencyMs = latencyMs;
    this.t0 = null; this.next = 0;            // next sample index to finalize
    this.pending = new Map();                 // idx -> [dx, dy, nEvents]
    this.late = 0;
  }
  start(t0) { this.t0 = t0; this.next = 0; this.pending.clear(); }
  push(t, dx, dy) {
    if (this.t0 === null) return;
    let idx = Math.floor((t - this.t0) * this.fs / 1000);
    if (idx < this.next) { idx = this.next; this.late++; }
    let p = this.pending.get(idx);
    if (!p) { p = [0, 0, 0]; this.pending.set(idx, p); }
    p[0] += dx; p[1] += dy; p[2]++;
  }
  // Finalize every bin older than now - latency.
  advance(nowMs) {
    if (this.t0 === null) return;
    const upto = Math.floor((nowMs - this.latencyMs - this.t0) * this.fs / 1000);
    // Guard against huge catch-up after the tab was backgrounded.
    if (upto - this.next > this.fs * 5) {
      this.next = upto - this.fs * 5;
      for (const k of this.pending.keys()) if (k < this.next) this.pending.delete(k);
    }
    while (this.next < upto) {
      const p = this.pending.get(this.next);
      if (p) { this.pending.delete(this.next); this.onSample(p[0], p[1], p[2]); }
      else this.onSample(0, 0, 0);
      this.next++;
    }
  }
}

// RBJ biquad high-pass, streaming.
class HighPass {
  constructor(fs, fc, q = 0.707) {
    const w = 2 * Math.PI * Math.min(fc, fs * 0.45) / fs, a = Math.sin(w) / (2 * q), c = Math.cos(w);
    const a0 = 1 + a;
    this.b0 = (1 + c) / 2 / a0; this.b1 = -(1 + c) / a0; this.b2 = this.b0;
    this.a1 = -2 * c / a0; this.a2 = (1 - a) / a0;
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }
  step(x) {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

function frameSizeFor(fs) { return Math.max(16, FFT.nextPow2(fs * 0.064)); }

function logBandEdges(fmin, fmax, n) {
  const e = [];
  for (let i = 0; i <= n; i++) e.push(fmin * Math.pow(fmax / fmin, i / n));
  return e;
}

// Streaming STFT analyzer with noise tracking, spectral-subtraction (Wiener-like)
// denoising, a vibration activity detector and per-frame features.
class Analyzer {
  constructor(opts) {
    this.fs = opts.fs;
    this.channels = opts.channels || 2;
    this.N = frameSizeFor(this.fs);
    this.hop = this.N / 4;
    this.bins = this.N / 2 + 1;
    this.hpCut = opts.hpCut ?? 20;
    this.fmin = opts.fmin ?? 60;
    this.nBands = opts.nBands ?? 12;
    this.keepSec = opts.keepSec ?? 30;
    const cap = Math.ceil(this.fs * this.keepSec);
    this.rawX = new Ring(cap); this.rawY = new Ring(cap);
    this.hpX = new Ring(cap); this.hpY = new Ring(cap);
    this.evCount = new Ring(cap);
    this.hfX = new HighPass(this.fs, this.hpCut); this.hfY = new HighPass(this.fs, this.hpCut);
    this.frames = [];          // recent frames
    this.maxFrames = Math.ceil(this.keepSec * this.fs / this.hop);
    this.sinceHop = 0;
    this.noise = new Float64Array(this.bins).fill(0);
    this.noiseInit = false;
    this.calibrated = false;
    this.calib = null;
    this.params = { beta: 1.5, gFloor: 0.05, thrDb: 8, hangMs: 220, minSegMs: 120, motionCounts: 40 };
    const fmax = this.fs / 2 * 0.95;
    this.bandEdges = logBandEdges(Math.min(this.fmin, fmax / 4), fmax, this.nBands);
    this.bandBins = this.bandEdges.map(f => Math.round(f * this.N / this.fs));
    this.fminBin = Math.max(1, Math.round(this.fmin * this.N / this.fs));
    this.re = new Float64Array(this.N); this.im = new Float64Array(this.N);
    this.re2 = new Float64Array(this.N); this.im2 = new Float64Array(this.N);
    this.vad = { active: false, startFrame: 0, lastSpeech: -1, frameIndex: 0 };
    this.onFrame = null; this.onSegment = null;
    this.t0 = 0; // ms time of sample 0
  }

  get frameMs() { return this.hop / this.fs * 1000; }
  sampleTime(i) { return this.t0 + i / this.fs * 1000; }

  pushSample(x, y = 0, n = 0) {
    this.rawX.push(x); this.rawY.push(y); this.evCount.push(n);
    this.hpX.push(this.hfX.step(x)); this.hpY.push(this.channels > 1 ? this.hfY.step(y) : 0);
    if (++this.sinceHop >= this.hop) { this.sinceHop = 0; if (this.hpX.count >= this.N) this._frame(); }
  }

  _frame() {
    const { N, re, im, re2, im2, bins } = this;
    const w = FFT.hann(N);
    const end = this.hpX.count, start = end - N;
    let motion = 0, events = 0;
    for (let n = 0; n < N; n++) {
      re[n] = this.hpX.get(start + n) * w[n]; im[n] = 0;
      re2[n] = this.hpY.get(start + n) * w[n]; im2[n] = 0;
    }
    // Hand motion: large net low-frequency displacement in the newest hop.
    let sx = 0, sy = 0;
    for (let n = end - this.hop; n < end; n++) {
      sx += this.rawX.get(n); sy += this.rawY.get(n); events += this.evCount.get(n);
      motion += Math.abs(this.rawX.get(n)) + Math.abs(this.rawY.get(n));
    }
    FFT.fft(re, im);
    if (this.channels > 1) FFT.fft(re2, im2);
    const P = new Float32Array(bins);
    for (let k = 0; k < bins; k++) {
      P[k] = re[k] * re[k] + im[k] * im[k] + (this.channels > 1 ? re2[k] * re2[k] + im2[k] * im2[k] : 0);
    }
    const isMotion = Math.abs(sx) + Math.abs(sy) > this.params.motionCounts * (this.hop / 16);

    // Noise tracking. A calibrated profile wins; otherwise a slow minimum-follower.
    if (this.calib) {
      this.calib.n++;
      for (let k = 0; k < bins; k++) this.calib.sum[k] += P[k];
    }
    // Mouse noise is sparse (occasional ±1 jitter reports, mostly exact zeros), so a
    // minimum-follower would sit at zero and fire on every jitter count. Track the
    // mean power of non-active frames instead (time constant about 2 s).
    if (!this.calibrated && !isMotion && !this.vad.active) {
      // Asymmetric: falls fast in quieter frames (~0.1 s), rises slowly in louder
      // ones (~4 s). So speech at start-up, or a long word, can't become "noise".
      let tot = 0, ntot = 0;
      for (let k = 0; k < bins; k++) { tot += P[k]; ntot += this.noise[k]; }
      const a = !this.noiseInit ? 1 : tot < ntot ? Math.min(0.5, this.frameMs / 100) : this.frameMs / 4000;
      for (let k = 0; k < bins; k++) this.noise[k] += a * (P[k] - this.noise[k]);
      this.noiseInit = true;
    }

    const D = new Float32Array(bins);
    const { beta, gFloor } = this.params;
    let E = 0, En = 0;
    for (let k = 0; k < bins; k++) {
      const p = P[k], nz = this.noise[k];
      const g = p > 0 ? Math.max(1 - beta * nz / p, gFloor) : gFloor;
      D[k] = g * p;
      if (k >= this.fminBin) { E += D[k]; En += nz; }
    }
    // SNR floor: the energy of a single ±1 count inside the window, so one
    // isolated jitter report can never look like a loud vibration.
    const eps = 0.375 * N;
    const snrDb = 10 * Math.log10((E + eps) / (En + eps));

    // Features: log band energies of the denoised spectrum + log event rate.
    const feat = new Float32Array(this.nBands + 1);
    for (let b = 0; b < this.nBands; b++) {
      let s = 0;
      const k0 = Math.max(1, this.bandBins[b]), k1 = Math.max(k0 + 1, this.bandBins[b + 1]);
      for (let k = k0; k < k1 && k < bins; k++) s += D[k];
      feat[b] = Math.log10(1e-2 + s);
    }
    feat[this.nBands] = Math.log10(1 + events);

    const fi = this.vad.frameIndex++;
    const frame = { i: fi, t: this.sampleTime(end), P, D, snrDb, events, motion: isMotion, feat, speech: false, energyDb: 10 * Math.log10(E + eps) };

    // Vibration-activity detector with hangover.
    const hangFrames = Math.ceil(this.params.hangMs / this.frameMs);
    // Onset needs two consecutive hot frames, so a single jitter report can't open a segment.
    const hot = !isMotion && snrDb > this.params.thrDb && fi > 8;
    this.vad.hotRun = hot ? (this.vad.hotRun || 0) + 1 : 0;
    if (hot && (this.vad.active || this.vad.hotRun >= 2)) {
      if (!this.vad.active) { this.vad.active = true; this.vad.startFrame = fi - 1; }
      this.vad.lastSpeech = fi;
    }
    if (this.vad.active) frame.speech = true;
    if (this.vad.active && (isMotion || fi - this.vad.lastSpeech > hangFrames)) {
      this.vad.active = false;
      const s = this.vad.startFrame, e = this.vad.lastSpeech;
      const durMs = (e - s + 1) * this.frameMs;
      if (!isMotion && durMs >= this.params.minSegMs && this.onSegment) {
        this.onSegment(this.framesBetween(s, e), durMs);
      }
    }

    this.frames.push(frame);
    if (this.frames.length > this.maxFrames) this.frames.splice(0, this.frames.length - this.maxFrames);
    if (this.onFrame) this.onFrame(frame);
  }

  framesBetween(a, b) { return this.frames.filter(f => f.i >= a && f.i <= b); }
  framesSince(ms) { const t = this.frames.length ? this.frames[this.frames.length - 1].t - ms : 0; return this.frames.filter(f => f.t >= t); }

  startCalibration() { this.calib = { sum: new Float64Array(this.bins), n: 0 }; }
  finishCalibration() {
    const c = this.calib; this.calib = null;
    if (!c || c.n === 0) return false;
    for (let k = 0; k < this.bins; k++) this.noise[k] = c.sum[k] / c.n + 1e-6;
    this.calibrated = true; this.noiseInit = true;
    return true;
  }
  resetNoise() { this.calibrated = false; this.noiseInit = false; this.noise.fill(0); }

  // Last `sec` seconds of high-passed samples.
  recent(sec) {
    const len = Math.min(Math.floor(sec * this.fs), this.hpX.count);
    const start = this.hpX.count - len;
    return { x: this.hpX.slice(start, len), y: this.hpY.slice(start, len), rawX: this.rawX.slice(start, len), rawY: this.rawY.slice(start, len), ev: this.evCount.slice(start, len), start };
  }
}

// Offline reconstruction: project (x,y) onto its principal axis, STFT, Wiener-style
// gain against the noise profile, inverse STFT with overlap-add.
function reconstruct(x, y, fs, noise, beta = 1.5, gFloor = 0.05) {
  // PCA direction of the 2-D vibration.
  let sxx = 0, syy = 0, sxy = 0;
  for (let i = 0; i < x.length; i++) { sxx += x[i] * x[i]; syy += y[i] * y[i]; sxy += x[i] * y[i]; }
  const th = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const c = Math.cos(th), s = Math.sin(th);
  const sig = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) sig[i] = x[i] * c + y[i] * s;

  const N = frameSizeFor(fs), hop = N / 4, w = FFT.hann(N);
  const out = new Float64Array(sig.length + N), norm = new Float64Array(sig.length + N);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let st = 0; st + N <= sig.length; st += hop) {
    for (let n = 0; n < N; n++) { re[n] = sig[st + n] * w[n]; im[n] = 0; }
    FFT.fft(re, im);
    for (let k = 0; k <= N / 2; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      const nz = noise ? noise[k] : 0;            // noise profile is summed over x+y; ok as upper bound
      const g = p > 0 ? Math.max(1 - beta * nz / p, gFloor) : 0;
      const gs = Math.sqrt(g);
      re[k] *= gs; im[k] *= gs;
      if (k > 0 && k < N / 2) { re[N - k] = re[k]; im[N - k] = -im[k]; }
    }
    FFT.fft(re, im, true);
    for (let n = 0; n < N; n++) { out[st + n] += re[n] * w[n]; norm[st + n] += w[n] * w[n]; }
  }
  const res = new Float32Array(sig.length);
  for (let i = 0; i < sig.length; i++) res[i] = norm[i] > 1e-6 ? out[i] / norm[i] : 0;
  return res;
}

// Upsample with linear interpolation, normalize to peak 0.9.
function toAudio(sig, fsIn, fsOut) {
  const ratio = fsOut / fsIn, n = Math.floor(sig.length * ratio);
  const out = new Float32Array(n);
  let peak = 1e-9;
  for (let i = 0; i < sig.length; i++) peak = Math.max(peak, Math.abs(sig[i]));
  for (let i = 0; i < n; i++) {
    const p = i / ratio, a = Math.floor(p), f = p - a;
    const v0 = sig[a] || 0, v1 = sig[a + 1] || 0;
    out[i] = 0.9 * (v0 + (v1 - v0) * f) / peak;
  }
  return out;
}

function encodeWav(samples, fs) {
  const buf = new ArrayBuffer(44 + samples.length * 2), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, fs, true); v.setUint32(28, fs * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  w(36, 'data'); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 0x7fff, true);
  return new Blob([buf], { type: 'audio/wav' });
}

// Pearson correlation of two band-energy envelopes over a lag range.
// a, b: arrays of {t, v}; resampled onto a common grid of stepMs.
function envelopeCorrelation(a, b, spanMs = 10000, stepMs = 20, maxLagMs = 300) {
  if (a.length < 10 || b.length < 10) return null;
  const tEnd = Math.min(a[a.length - 1].t, b[b.length - 1].t), tStart = tEnd - spanMs;
  const grid = (arr) => {
    const n = Math.floor(spanMs / stepMs), out = new Float64Array(n);
    let j = 0;
    for (let i = 0; i < n; i++) {
      const t = tStart + i * stepMs;
      while (j < arr.length - 1 && arr[j + 1].t <= t) j++;
      out[i] = arr[j].t <= t + stepMs ? arr[j].v : 0;
    }
    return out;
  };
  const A = grid(a), B = grid(b);
  const maxLag = Math.round(maxLagMs / stepMs);
  let best = { r: -2, lagMs: 0 };
  for (let L = -maxLag; L <= maxLag; L++) {
    let n = 0, sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (let i = 0; i < A.length; i++) {
      const j = i + L;
      if (j < 0 || j >= B.length) continue;
      const x = A[i], y = B[j];
      n++; sa += x; sb += y; saa += x * x; sbb += y * y; sab += x * y;
    }
    if (n < 20) continue;
    const cov = sab / n - (sa / n) * (sb / n);
    const va = saa / n - (sa / n) ** 2, vb = sbb / n - (sb / n) ** 2;
    if (va < 1e-9 || vb < 1e-9) continue;
    const r = cov / Math.sqrt(va * vb);
    if (r > best.r) best = { r, lagMs: L * stepMs };
  }
  return best.r > -2 ? best : null;
}
