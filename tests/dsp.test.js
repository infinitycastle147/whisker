// Headless tests for the signal chain. Run: node tests/dsp.test.js
// Synthesizes quantized optical-sensor reports from known vibrations and checks
// detection, silence rejection, sub-count rejection, reconstruction and recognition.
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');

const ctx = { console, Math, Float32Array, Float64Array, Uint32Array, Map, Set, Array, Object, JSON, Number, Infinity,
  localStorage: { getItem: () => null, setItem: () => {} } };
vm.createContext(ctx);
const src = ['fft', 'dsp', 'recognizer'].map(f => fs.readFileSync(path.join(__dirname, '..', 'js', f + '.js'), 'utf8').replace("'use strict';", '')).join('\n');
vm.runInContext(src + ';this.FFT=FFT;this.Analyzer=Analyzer;this.UniformStream=UniformStream;this.reconstruct=reconstruct;this.Recognizer=Recognizer;', ctx);
const { Analyzer, UniformStream, reconstruct, Recognizer, FFT } = ctx;

let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log('  ✓ ' + name); };

// Simulated sensor: `poll` Hz reports, integer counts, ~0.2% jitter per report.
function run(vib, gain, seconds, poll = 4000) {
  const A = new Analyzer({ fs: 4000 }), segs = [];
  A.onSegment = (fr, d) => segs.push({ fr, d });
  const st = new UniformStream(4000, (x, y, n) => A.pushSample(x, y, n)); st.start(0);
  let last = 0;
  for (let k = 0; k < seconds * poll; k++) {
    const t = k * 1000 / poll, c = Math.floor(vib(t / 1000) * gain + 0.5);
    let dx = c - last; last = c;
    if (Math.random() < 0.002) dx += 1;
    if (dx) st.push(t, dx, Math.round(dx * 0.3));
    if (k % 400 === 0) st.advance(t);
  }
  st.advance(seconds * 1000 + 100);
  return { A, segs };
}
// Chirp bursts at 1.0–1.5 s and 3.0–3.5 s.
const chirp = (f0, f1) => (t) => {
  if (!((t > 1 && t < 1.5) || (t > 3 && t < 3.5))) return 0;
  const u = (t % 2) - 1;
  return Math.sin(2 * Math.PI * (f0 * u + (f1 - f0) * u * u)) * Math.sin(Math.PI * u * 2);
};

console.log('Whisker DSP tests');

test('FFT of a unit cosine puts N/2 in bin 1', () => {
  const re = new Float64Array(8).map((_, i) => Math.cos(2 * Math.PI * i / 8)), im = new Float64Array(8);
  FFT.fft(re, im);
  assert(Math.abs(re[1] - 4) < 1e-9);
});

test('pure silence + jitter produces no segments', () => {
  assert.strictEqual(run(() => 0, 1, 5).segs.length, 0);
});

test('vibration below one count produces no segments', () => {
  assert.strictEqual(run(chirp(200, 600), 0.4, 5).segs.length, 0);
});

test('two bursts are detected with correct boundaries (±80 ms)', () => {
  const { segs } = run(chirp(200, 600), 8, 5);
  assert.strictEqual(segs.length, 2);
  const b = segs.map(s => [s.fr[0].t, s.fr[s.fr.length - 1].t]);
  assert(Math.abs(b[0][0] - 1000) < 80 && Math.abs(b[0][1] - 1500) < 80, JSON.stringify(b));
  assert(Math.abs(b[1][0] - 3000) < 80 && Math.abs(b[1][1] - 3500) < 80, JSON.stringify(b));
});

test('reconstruction tracks source velocity (|r| > 0.9)', () => {
  const vib = chirp(200, 600), { A } = run(vib, 8, 5);
  const r = A.recent(5), sig = reconstruct(r.x, r.y, 4000, null);
  const s = (i) => vib((r.start + i) / 4000);
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < sig.length; i++) { const a = sig[i], b = s(i) - s(i - 1); num += a * b; da += a * a; db += b * b; }
  const corr = Math.abs(num / Math.sqrt(da * db));
  assert(corr > 0.9, 'r=' + corr);
});

test('DTW recognizer separates rising vs falling chirps (LOO ≥ 75%)', () => {
  const R = new Recognizer('test'); R.templates = [];
  for (let i = 0; i < 4; i++) for (const [lab, v] of [['up', chirp(150, 700)], ['down', chirp(700, 150)]]) {
    const { segs } = run(v, 6 + Math.random() * 4, 2.2);
    if (segs[0]) R.add(lab, segs[0].fr.map(f => f.feat), 4000);
  }
  const ev = R.evaluate(4000);
  assert(ev && ev.accuracy >= 0.75, JSON.stringify(ev));
});

console.log(`\n${passed} passed`);
