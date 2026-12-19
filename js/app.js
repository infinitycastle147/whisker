// Whisker: UI and wiring.
'use strict';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const S = {
  mode: 'real', fs: 1000, running: false,
  analyzer: null, stream: null,
  micAnalyzer: null, micDec: null, micT0: null, micRate: 0,
  mouse: null, mic: new MicSource(onMicBlock), sim: null, tone: new ToneGen(),
  rec: new Recognizer(), currentLabel: 'yes',
  recording: null, busy: null,         // busy: 'sweep' | 'poll' | 'calib'
  mouseEnv: [], micEnv: [], eventLog: [],
  lastRecon: null, lastFrame: null,
  specScale: { mouse: { hi: 20 }, mic: { hi: -20 } },
  stillEvents: [],
};
const DEFAULT_LABELS = ['yes', 'no', 'hello', 'stop'];

// ---------- pipeline ----------
function buildPipeline() {
  const fs = S.fs;
  S.analyzer = new Analyzer({ fs, channels: 2 });
  S.analyzer.params.thrDb = +$('thr').value;
  // Simulated events arrive in mic-sized blocks, so allow more time before finalizing bins.
  S.stream = new UniformStream(fs, (x, y, n) => S.analyzer.pushSample(x, y, n), S.mode === 'sim' ? 120 : 40);
  const t0 = performance.now();
  S.stream.start(t0); S.analyzer.t0 = t0;
  S.analyzer.onFrame = onMouseFrame;
  S.analyzer.onSegment = onSegment;
  S.specScale.mouse = { hi: 10 * Math.log10(0.375 * S.analyzer.N) + 20, floor: 10 * Math.log10(0.375 * S.analyzer.N) + 20 };
  S.mouseEnv = []; S.micEnv = [];
  if (S.mic.running) buildMicPipeline();
  $('chipFs').textContent = `fs: ${fs} Hz · Nyquist ${fs / 2} Hz`;
  $('lblMouseBand').textContent = `0 – ${fs / 2} Hz · frame ${S.analyzer.N} pts (${(S.analyzer.N / fs * 1000).toFixed(0)} ms)`;
  updateNoiseChip();
  clearCanvas($('cvSpec')); clearCanvas($('cvMic')); clearCanvas(vadCanvas);
}

function buildMicPipeline() {
  S.micAnalyzer = new Analyzer({ fs: S.fs, channels: 1, keepSec: 30 });
  S.micAnalyzer.onFrame = onMicFrame;
  S.micDec = new Decimator(S.micRate, S.fs, (v) => S.micAnalyzer.pushSample(v * 1000, 0, 0));
  S.micT0 = null;
}

function onMouseEvent(t, dx, dy) {
  if (!S.running) return;
  S.stream.push(t, dx, dy);
  S.eventLog.push([t, dx, dy]);
  if (S.eventLog.length > 400000) S.eventLog.splice(0, 100000);
}

function onMicBlock(block, rate, tEnd) {
  if (S.micAnalyzer) {
    if (S.micT0 === null) { S.micT0 = tEnd - block.length / rate * 1000; S.micAnalyzer.t0 = S.micT0; }
    S.micDec.push(block);
  }
  if (S.mode === 'sim' && S.sim && S.running) S.sim.push(block, rate, tEnd);
}

// ---------- frames ----------
function onMouseFrame(f) {
  S.lastFrame = f;
  S.mouseEnv.push({ t: f.t, v: f.energyDb });
  if (S.mouseEnv.length > 2000) S.mouseEnv.splice(0, 500);
  drawSpecColumn($('cvSpec'), $('chkDenoised').checked ? f.D : f.P, S.specScale.mouse);
  drawVad(f);
  if (S.recording) S.recording.frames.push(f);
}
function onMicFrame(f) {
  S.micEnv.push({ t: f.t, v: f.energyDb });
  if (S.micEnv.length > 2000) S.micEnv.splice(0, 500);
  drawSpecColumn($('cvMic'), f.P, S.specScale.mic);
}

function onSegment(frames, durMs) {
  if (S.recording || S.busy) return;
  const tag = S.mode === 'sim' ? ' sim' : '';
  const hasTemplates = S.rec.templates.some(t => t.fs === S.fs);
  if ($('chkRecog').checked && hasTemplates && frames.length >= 3) {
    const r = S.rec.classify(frames.map(f => f.feat), S.fs);
    if (r) {
      const sure = r.confidence > 0.55 && r.margin > 0.06;
      addWord(sure ? r.label : r.label + '?', `${Math.round(r.confidence * 100)}%`, (sure ? 'word' : 'word unsure') + tag);
      return;
    }
  }
  addWord('〰 vibration', `${Math.round(durMs)} ms`, 'word burst' + tag);
}

function addWord(text, meta, cls) {
  const tr = $('transcript');
  const e = tr.querySelector('.empty'); if (e) e.remove();
  const el = document.createElement('span');
  el.className = cls; el.textContent = text;
  const s = document.createElement('small'); s.textContent = meta; el.appendChild(s);
  tr.appendChild(el); tr.scrollTop = tr.scrollHeight;
  while (tr.children.length > 120) tr.firstChild.remove();
}

// ---------- drawing ----------
const vadCanvas = document.createElement('canvas');
vadCanvas.setAttribute('height', '5');
$('vadStrip').appendChild(vadCanvas);

function fitCanvas(c) {
  const dpr = window.devicePixelRatio || 1;
  if (!c.dataset.h) { c.dataset.h = c.getAttribute('height') || 100; c.style.height = c.dataset.h + 'px'; }
  const w = Math.round(c.clientWidth * dpr), h = Math.round(+c.dataset.h * dpr);
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
}
function clearCanvas(c) { fitCanvas(c); const g = c.getContext('2d'); g.fillStyle = '#070908'; g.fillRect(0, 0, c.width, c.height); }

// Perceptual-ish colormap (dark → green → amber → white).
const CMAP = (() => {
  const stops = [[7, 9, 8], [16, 48, 34], [40, 130, 80], [124, 240, 168], [255, 200, 90], [255, 250, 235]];
  const lut = [];
  for (let i = 0; i < 256; i++) {
    const p = i / 255 * (stops.length - 1), a = Math.floor(p), f = p - a, b = Math.min(a + 1, stops.length - 1);
    lut.push(stops[a].map((v, k) => Math.round(v + (stops[b][k] - v) * f)));
  }
  return lut;
})();

function drawSpecColumn(c, P, scale) {
  fitCanvas(c);
  const g = c.getContext('2d'), W = c.width, H = c.height, dx = Math.max(1, Math.round(devicePixelRatio || 1));
  g.drawImage(c, -dx, 0);
  const bins = P.length;
  let mx = -Infinity;
  const col = g.createImageData(dx, H);
  for (let y = 0; y < H; y++) {
    const k = Math.min(bins - 1, Math.floor((1 - y / H) * bins));
    const db = 10 * Math.log10(P[k] + 1e-4);
    if (db > mx) mx = db;
    const v = Math.max(0, Math.min(255, Math.round((db - (scale.hi - 45)) / 45 * 255)));
    const [r, gg, b] = CMAP[v];
    for (let x = 0; x < dx; x++) { const o = (y * dx + x) * 4; col.data[o] = r; col.data[o + 1] = gg; col.data[o + 2] = b; col.data[o + 3] = 255; }
  }
  g.putImageData(col, W - dx, 0);
  // Auto-range: follow the loudest bins, decay slowly.
  // Never let the range fall below scale.floor (the mouse: ~20 dB over one jitter count).
  scale.hi = Math.max(mx, scale.hi - 0.05, scale.floor ?? -Infinity);
}

function drawVad(f) {
  const c = vadCanvas; fitCanvas(c);
  const g = c.getContext('2d'), dx = Math.max(1, Math.round(devicePixelRatio || 1));
  g.drawImage(c, -dx, 0);
  g.fillStyle = f.motion ? '#ffb547' : f.speech ? '#7cf0a8' : '#0e1210';
  g.fillRect(c.width - dx, 0, dx, c.height);
}

function drawTrace() {
  const c = $('cvTrace'); fitCanvas(c);
  const g = c.getContext('2d'), W = c.width, H = c.height;
  g.fillStyle = '#070908'; g.fillRect(0, 0, W, H);
  g.strokeStyle = '#1a221e'; g.lineWidth = 1;
  g.beginPath(); g.moveTo(0, H / 2); g.lineTo(W, H / 2); g.stroke();
  if (!S.analyzer) return;
  const r = S.analyzer.recent(3);
  const n = r.rawX.length; if (!n) return;
  let peak = 3;
  for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(r.rawX[i]), Math.abs(r.rawY[i]));
  const per = n / W;
  for (const [arr, color] of [[r.rawY, '#ffb547'], [r.rawX, '#7cf0a8']]) {
    g.strokeStyle = color; g.beginPath();
    for (let px = 0; px < W; px++) {
      const a = Math.floor(px * per), b = Math.max(a + 1, Math.floor((px + 1) * per));
      let lo = 0, hi = 0;
      for (let i = a; i < b && i < n; i++) { lo = Math.min(lo, arr[i]); hi = Math.max(hi, arr[i]); }
      if (lo === 0 && hi === 0) continue;
      g.moveTo(px + .5, H / 2 - hi / peak * (H / 2 - 4)); g.lineTo(px + .5, H / 2 - lo / peak * (H / 2 - 4) + 1);
    }
    g.stroke();
  }
  g.fillStyle = '#56645c'; g.font = `${10 * (devicePixelRatio || 1)}px ui-monospace, monospace`;
  g.fillText(`±${peak} counts`, 6, 12 * (devicePixelRatio || 1));
}

function drawBars(c, freqs, series, opts = {}) {
  fitCanvas(c);
  const g = c.getContext('2d'), W = c.width, H = c.height, d = devicePixelRatio || 1;
  g.fillStyle = '#070908'; g.fillRect(0, 0, W, H);
  const padL = 30 * d, padB = 18 * d, padT = 8 * d;
  const lo = opts.lo ?? -5, hi = Math.max(opts.hi ?? 20, ...series.flatMap(s => s.values.filter(Number.isFinite)));
  const y = (v) => padT + (1 - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo)) * (H - padT - padB);
  g.font = `${9 * d}px ui-monospace, monospace`; g.fillStyle = '#56645c'; g.strokeStyle = '#1a221e';
  for (let v = 0; v <= hi; v += 10) { g.beginPath(); g.moveTo(padL, y(v)); g.lineTo(W, y(v)); g.stroke(); g.fillText(`${v}dB`, 2, y(v) + 3 * d); }
  const bw = (W - padL) / freqs.length;
  series.forEach((s, si) => {
    g.fillStyle = s.color;
    s.values.forEach((v, i) => {
      if (!Number.isFinite(v)) return;
      const x = padL + i * bw + (si === 0 ? bw * 0.15 : bw * 0.55);
      const w = series.length > 1 ? bw * 0.3 : bw * 0.7;
      g.fillRect(x, Math.min(y(v), y(0)), w, Math.abs(y(0) - y(v)) || 1);
    });
  });
  g.fillStyle = '#8b9a91';
  freqs.forEach((f, i) => { if (i % Math.ceil(freqs.length / 10) === 0) g.fillText(f >= 1000 ? (f / 1000) + 'k' : f, padL + i * bw + 2, H - 4 * d); });
  g.strokeStyle = '#ffb547'; g.setLineDash([4 * d, 4 * d]); g.beginPath(); g.moveTo(padL, y(6)); g.lineTo(W, y(6)); g.stroke(); g.setLineDash([]);
}

function drawWave(c, sig) {
  fitCanvas(c);
  const g = c.getContext('2d'), W = c.width, H = c.height;
  g.fillStyle = '#070908'; g.fillRect(0, 0, W, H);
  if (!sig || !sig.length) return;
  let peak = 1e-9; for (const v of sig) peak = Math.max(peak, Math.abs(v));
  g.strokeStyle = '#7cf0a8'; g.beginPath();
  const per = sig.length / W;
  for (let px = 0; px < W; px++) {
    let lo = 0, hi = 0;
    for (let i = Math.floor(px * per); i < Math.floor((px + 1) * per); i++) { lo = Math.min(lo, sig[i]); hi = Math.max(hi, sig[i]); }
    g.moveTo(px + .5, H / 2 - hi / peak * H / 2.2); g.lineTo(px + .5, H / 2 - lo / peak * H / 2.2 + 1);
  }
  g.stroke();
}

// ---------- live loop ----------
setInterval(() => {
  if (!S.running) return;
  S.stream.advance(performance.now());
}, 15);

let lastUi = 0;
function loop(now) {
  requestAnimationFrame(loop);
  if (S.running) drawTrace();
  if (now - lastUi < 120) return;
  lastUi = now;
  updateUi(now);
}
requestAnimationFrame(loop);

function updateUi(now) {
  const rate = S.running && S.mode === 'real' && S.mouse ? S.mouse.eventRate(now) : (S.running ? countSimRate(now) : 0);
  $('chipRate').textContent = `reports: ${rate}/s`;
  const f = S.lastFrame;
  if (f && S.running) {
    const snr = Math.max(0, f.snrDb);
    $('mSnr').style.width = Math.min(100, snr / 40 * 100) + '%';
    $('vSnr').textContent = `${f.snrDb.toFixed(1)} dB`;
    $('vEv').textContent = f.motion ? '—' : Math.round(recentEventRate());
    let s = 'quiet', txt = 'Listening… quiet';
    if (S.recording) { s = 'rec'; txt = `Recording “${S.recording.label}”`; }
    else if (S.busy === 'sweep') { s = 'rec'; txt = 'Tone sweep running'; }
    else if (S.busy === 'calib') { s = 'rec'; txt = 'Calibrating, stay silent'; }
    else if (S.busy === 'poll') { s = 'motion'; txt = 'Move the mouse in fast circles'; }
    else if (f.motion) { s = 'motion'; txt = 'Hand motion (ignored)'; }
    else if (f.speech) { s = 'vib'; txt = 'Vibration detected'; }
    $('state').dataset.s = s; $('stateTxt').textContent = txt;
  }
  $('mThr').style.left = Math.min(100, +$('thr').value / 40 * 100) + '%';
  if (S.mic.running && S.running) {
    const c = envelopeCorrelation(S.mouseEnv, S.micEnv, 10000, 20, 300);
    if (c) {
      $('vCorr').textContent = c.r.toFixed(2);
      $('vCorrNote').textContent = c.r > 0.5 ? `strong · lag ${c.lagMs} ms` : c.r > 0.25 ? `weak · lag ${c.lagMs} ms` : 'no relationship';
    } else { $('vCorr').textContent = '—'; $('vCorrNote').textContent = 'collecting…'; }
  } else { $('vCorr').textContent = '—'; $('vCorrNote').textContent = 'turn on Mic reference'; }
}

function recentEventRate() {
  const fr = S.analyzer.framesSince(1000);
  let n = 0; for (const f of fr) if (!f.motion) n += f.events;
  return n; // each frame counts the events of its newest hop only, so this is events per second
}
function countSimRate(now) {
  const cut = now - 1000; let n = 0;
  for (let i = S.eventLog.length - 1; i >= 0 && S.eventLog[i][0] > cut; i--) n++;
  return n;
}

// ---------- controls ----------
async function startCapture() {
  if (S.running) { stopCapture(); return; }
  if (S.mode === 'sim') {
    if (!S.mic.running) {
      const ok = await toggleMic(true);
      if (!ok) { banner('Simulated mode needs the microphone to drive the modelled sensor.'); return; }
    }
    S.fs = +$('simPoll').value;
    $('selFs').value = String(S.fs);
    S.sim = new SimulatedMouse(onMouseEvent);
    applySimParams();
  } else {
    S.mouse = S.mouse || new MouseCapture(onMouseEvent);
    S.mouse.onLockChange = onLockChange;
    S.mouse.start();
  }
  S.running = true;
  S.eventLog = [];
  buildPipeline();
  $('btnStart').textContent = 'Stop capture'; $('btnStart').classList.add('on');
  if (S.mode === 'real') {
    $('chipApi').textContent = `api: ${S.mouse.api}${S.mouse.coalesced ? ' + coalesced' : ''}`;
    $('chipApi').className = 'chip ' + (S.mouse.api === 'pointerrawupdate' ? 'ok' : 'warn');
    if (S.mouse.api !== 'pointerrawupdate') banner('This browser has no pointerrawupdate, so reports may be limited to the display refresh rate. Chrome or Edge on localhost give the highest rate.');
    else banner('Press L to lock the sensor (raw counts), take your hand off the mouse, and press C to calibrate silence.');
  } else {
    $('chipApi').textContent = 'api: SIMULATED sensor'; $('chipApi').className = 'chip warn';
    banner('SIMULATION: an 8 kHz high-DPI sensor modelled from your microphone. This is not your real mouse.');
  }
}
function stopCapture() {
  S.running = false;
  if (S.mouse) { S.mouse.stop(); S.mouse.unlock(); }
  S.sim = null;
  $('btnStart').textContent = 'Start capture'; $('btnStart').classList.remove('on');
  $('state').dataset.s = 'idle'; $('stateTxt').textContent = 'Idle';
}

function onLockChange(locked) {
  $('lockShade').hidden = !locked;
  $('chipLock').textContent = locked ? `sensor: locked${S.mouse.unadjusted ? ' · raw' : ' · accelerated'}` : 'sensor: free';
  $('chipLock').className = 'chip ' + (locked ? (S.mouse.unadjusted ? 'ok' : 'warn') : '');
  $('btnLock').classList.toggle('on', locked);
}

async function toggleLock() {
  if (S.mode !== 'real') return banner('Pointer lock only applies to the real mouse.');
  if (!S.running) await startCapture();
  if (document.pointerLockElement) S.mouse.unlock();
  else await S.mouse.lock(document.body);
}

async function toggleMic(force) {
  const want = force ?? !S.mic.running;
  if (want && !S.mic.running) {
    try { S.micRate = await S.mic.start(); }
    catch (e) { banner('Microphone unavailable: ' + e.message); return false; }
    if (S.running) buildMicPipeline();
  } else if (!want && S.mic.running) {
    if (S.mode === 'sim' && S.running) stopCapture();
    S.mic.stop(); S.micAnalyzer = null;
    clearCanvas($('cvMic'));
  }
  $('btnMic').textContent = `Mic reference: ${S.mic.running ? 'on' : 'off'}`;
  $('btnMic').classList.toggle('on', S.mic.running);
  return true;
}

async function calibrate() {
  if (!S.running) return banner('Start capture first.');
  if (S.busy) return;
  S.busy = 'calib';
  S.analyzer.resetNoise();
  S.analyzer.startCalibration();
  for (let i = 5; i > 0; i--) { $('chipNoise').textContent = `noise: calibrating ${i}s`; await sleep(1000); }
  S.analyzer.finishCalibration();
  if (S.micAnalyzer) { /* mic uses adaptive tracking; display only */ }
  S.busy = null;
  updateNoiseChip();
  banner('Silence calibrated. Vibration is now measured against your desk’s own noise floor.');
}
function updateNoiseChip() {
  const cal = S.analyzer && S.analyzer.calibrated;
  $('chipNoise').textContent = cal ? 'noise: calibrated' : 'noise: adaptive';
  $('chipNoise').className = 'chip ' + (cal ? 'ok' : '');
}

function applySimParams() {
  if (!S.sim) return;
  S.sim.gain = +$('simGain').value;
  S.sim.jitter = +$('simJit').value / 2000;
  S.sim.pollHz = +$('simPoll').value;
  $('simGainOut').textContent = $('simGain').value;
}

function setMode(m) {
  if (S.running) stopCapture();
  S.mode = m;
  $('simCtl').hidden = m !== 'sim';
  $('btnLock').disabled = m !== 'real';
  banner(m === 'sim' ? 'SIMULATION mode: the microphone drives a modelled high-end sensor, so you can see what the attack would capture. Press Start capture.' : '');
}

function banner(msg) { $('banner').textContent = msg || ''; }

// ---------- training ----------
function renderLabels() {
  const labels = [...new Set([...DEFAULT_LABELS.filter(l => !S.removedDefaults?.has(l)), ...S.rec.labels(), ...(S.extraLabels || [])])];
  if (!labels.includes(S.currentLabel)) S.currentLabel = labels[0] || 'yes';
  const counts = S.rec.countBy();
  const box = $('labels'); box.innerHTML = '';
  for (const l of labels) {
    const el = document.createElement('span');
    el.className = 'lbl' + (l === S.currentLabel ? ' sel' : '');
    el.innerHTML = `<span></span><span class="n">${counts[l] || 0}</span><span class="x" title="delete">×</span>`;
    el.firstChild.textContent = l;
    el.onclick = (e) => {
      if (e.target.classList.contains('x')) {
        S.rec.removeLabel(l);
        S.removedDefaults = S.removedDefaults || new Set(); S.removedDefaults.add(l);
        S.extraLabels = (S.extraLabels || []).filter(x => x !== l);
      } else S.currentLabel = l;
      renderLabels();
    };
    box.appendChild(el);
  }
  $('recLabel').textContent = S.currentLabel;
  S.labelList = labels;
  const n = S.rec.templates.length;
  if (!n) $('evalBox').textContent = 'No templates yet. Pick a word, press Space, then say it within 2 seconds.';
  else if (!$('evalBox').dataset.eval) $('evalBox').textContent = `${n} templates across ${S.rec.labels().length} word(s).`;
}

async function recordSample() {
  if (!S.running) await startCapture();
  if (S.recording || S.busy) return;
  const label = S.currentLabel;
  $('btnRec').classList.add('live');
  for (let i = 3; i > 0; i--) { $('countdown').textContent = `get ready… ${i}`; await sleep(450); }
  $('countdown').textContent = 'SPEAK NOW';
  S.recording = { label, frames: [] };
  await sleep(2000 + S.stream.latencyMs + 60);
  const frames = S.recording.frames; S.recording = null;
  $('btnRec').classList.remove('live');
  // Trim to the detected vibration span, with a little padding.
  const idx = frames.map((f, i) => f.speech && !f.motion ? i : -1).filter(i => i >= 0);
  let use = frames, note = '';
  if (idx.length) use = frames.slice(Math.max(0, idx[0] - 3), Math.min(frames.length, idx[idx.length - 1] + 4));
  else note = ' (no vibration detected: this sample is probably just noise)';
  if (frames.some(f => f.motion)) note = ' (hand motion detected: sample discarded)';
  if (note.includes('discarded') || use.length < 3) { $('countdown').textContent = 'discarded' + note; return; }
  S.rec.add(label, use.map(f => f.feat), S.fs);
  $('countdown').textContent = `saved “${label}”, ${use.length} frames${note}`;
  $('evalBox').dataset.eval = '';
  renderLabels();
}

function runEval() {
  const r = S.rec.evaluate(S.fs);
  if (!r) { $('evalBox').textContent = 'Need at least 2 words with 2 or more examples each, recorded at this analysis rate.'; return; }
  let s = `Leave-one-out accuracy: ${(r.accuracy * 100).toFixed(0)}% on ${r.n} samples (chance ${(r.chance * 100).toFixed(0)}%)\n`;
  s += r.accuracy > r.chance + 0.25 ? '→ The vibration carries word-distinguishing information.\n' : r.accuracy > r.chance + 0.1 ? '→ Weakly above chance. Collect more examples.\n' : '→ About chance level: the sensor is not resolving these words.\n';
  s += '\nconfusion (true → predicted):\n';
  for (const t of r.labels) { const row = r.confusion[t] || {}; s += `  ${t.padEnd(8)} ` + r.labels.map(p => `${p}:${row[p] || 0}`).join('  ') + '\n'; }
  $('evalBox').textContent = s; $('evalBox').dataset.eval = '1';
}

// ---------- experiments ----------
async function measurePolling() {
  if (S.mode !== 'real') { $('resPoll').textContent = `simulated: ${S.fs} Hz`; return; }
  if (!S.running) await startCapture();
  S.busy = 'poll'; S.mouse.resetPolling();
  for (let i = 3; i > 0; i--) { $('resPoll').textContent = `move! ${i}…`; await sleep(1000); }
  S.busy = null;
  const est = S.mouse.pollingEstimate();
  if (!est) { $('resPoll').textContent = 'not enough reports. Move faster, over the page.'; return; }
  const snap = snapRate(est);
  $('resPoll').innerHTML = '';
  $('resPoll').append(`≈ ${est.toFixed(0)} Hz (nearest standard: ${snap} Hz) → hears up to ${snap / 2} Hz `);
  if (snap !== S.fs) {
    const b = document.createElement('button'); b.className = 'ghost small'; b.textContent = `use ${snap} Hz`;
    b.onclick = () => { S.fs = snap; $('selFs').value = String(snap); buildPipeline(); b.remove(); };
    $('resPoll').append(b);
  }
}

async function runSweep() {
  if (!S.running) await startCapture();
  if (S.busy) return;
  const nyq = S.fs / 2;
  const freqs = [40, 60, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150].filter(f => f < nyq * 0.9);
  const lvl = +$('toneLvl').value / 100;
  S.busy = 'sweep';
  const A = S.analyzer, M = S.micAnalyzer;
  const winLen = Math.round(0.8 * S.fs), lag = S.stream.latencyMs + 80;
  const grab = (an) => {
    const end = an.hpX.count - Math.round(0.1 * S.fs);
    return { x: an.hpX.slice(end - winLen, winLen), y: an.hpY.slice(end - winLen, winLen), ev: an.evCount.slice(end - winLen, winLen) };
  };
  const power = (w, f) => FFT.goertzel(w.x, 0, w.x.length, f, S.fs) + FFT.goertzel(w.y, 0, w.y.length, f, S.fs);
  $('resSweep').textContent = 'measuring silence…';
  await sleep(1200 + lag);
  const base = grab(A), mbase = M ? grab(M) : null;
  const mouseSnr = [], micSnr = [];
  let respond = 0;
  for (const f of freqs) {
    $('resSweep').textContent = `${f} Hz…`;
    await S.tone.play(f, 1100, lvl);
    await sleep(lag);
    const w = grab(A);
    const s = 10 * Math.log10((power(w, f) + 1e-6) / (power(base, f) + 1e-6));
    mouseSnr.push(s); if (s > 6) respond++;
    if (M) { const mw = grab(M); micSnr.push(10 * Math.log10((power(mw, f) + 1e-9) / (power(mbase, f) + 1e-9))); }
    drawBars($('cvSweep'), freqs, [{ values: mouseSnr, color: '#7cf0a8' }, ...(M ? [{ values: micSnr, color: '#7ab8ff' }] : [])]);
    await sleep(150);
  }
  S.busy = null;
  $('resSweep').textContent = `mouse responded (>6 dB) to ${respond}/${freqs.length} tones${M ? ' · blue = mic' : ''}`;
}

function reconstructLast() {
  if (!S.analyzer) return null;
  const r = S.analyzer.recent(5);
  const sig = reconstruct(r.x, r.y, S.fs, S.analyzer.calibrated ? S.analyzer.noise : null, S.analyzer.params.beta, S.analyzer.params.gFloor);
  const outFs = Math.max(8000, S.fs);
  S.lastRecon = { audio: toAudio(sig, S.fs, outFs), fs: outFs };
  drawWave($('cvRecon'), sig);
  return S.lastRecon;
}
async function playRecon() { const r = reconstructLast(); if (r) await S.tone.playBuffer(r.audio, r.fs); }
async function playMic() {
  if (!S.micAnalyzer) return banner('Turn on Mic reference first.');
  const r = S.micAnalyzer.recent(5);
  const outFs = Math.max(8000, S.fs);
  drawWave($('cvRecon'), r.x);
  await S.tone.playBuffer(toAudio(r.x, S.fs, outFs), outFs);
}
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------- wiring ----------
document.querySelectorAll('input[name=mode]').forEach(r => r.onchange = () => setMode(r.value));
$('btnStart').onclick = startCapture;
$('btnLock').onclick = toggleLock;
$('btnCalib').onclick = calibrate;
$('btnMic').onclick = () => toggleMic();
$('selFs').onchange = () => { S.fs = +$('selFs').value; if (S.running) buildPipeline(); };
$('thr').oninput = () => { $('thrOut').textContent = $('thr').value + ' dB'; if (S.analyzer) S.analyzer.params.thrDb = +$('thr').value; };
['simGain', 'simJit'].forEach(id => $(id).oninput = applySimParams);
$('simPoll').onchange = () => { if (S.mode === 'sim' && S.running) { stopCapture(); startCapture(); } };
$('chkDenoised').onchange = () => {};
$('btnClearTr').onclick = () => { $('transcript').innerHTML = '<p class="empty">Cleared.</p>'; };
$('btnAddLabel').onclick = () => {
  const v = $('newLabel').value.trim().toLowerCase(); if (!v) return;
  S.extraLabels = [...new Set([...(S.extraLabels || []), v])]; S.removedDefaults?.delete(v);
  S.currentLabel = v; $('newLabel').value = ''; renderLabels();
};
$('newLabel').onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Enter') $('btnAddLabel').click(); };
$('btnRec').onclick = recordSample;
$('btnEval').onclick = runEval;
$('btnExportT').onclick = () => download(new Blob([S.rec.exportJson()], { type: 'application/json' }), 'whisker-templates.json');
$('fileImport').onchange = async (e) => { const f = e.target.files[0]; if (!f) return; try { S.rec.importJson(await f.text()); renderLabels(); } catch (err) { banner('Import failed: ' + err.message); } };
$('btnClearT').onclick = () => { if (confirm('Delete all recorded word templates?')) { S.rec.clear(); renderLabels(); } };
$('btnPoll').onclick = measurePolling;
$('btnSweep').onclick = runSweep;
$('btnPlay').onclick = playRecon;
$('btnPlayMic').onclick = playMic;
$('btnWav').onclick = () => { const r = reconstructLast(); if (r) download(encodeWav(r.audio, r.fs), 'whisker-mouse-audio.wav'); };
$('btnCsv').onclick = () => {
  const rows = ['t_ms,dx,dy', ...S.eventLog.map(e => `${e[0].toFixed(3)},${e[1]},${e[2]}`)];
  download(new Blob([rows.join('\n')], { type: 'text/csv' }), `whisker-raw-${S.mode}.csv`);
};

document.addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox' && e.target.type !== 'radio') return;
  const k = e.key.toLowerCase();
  if (k === ' ') { e.preventDefault(); recordSample(); }
  else if (k === 'l') toggleLock();
  else if (k === 'c') calibrate();
  else if (k === 'p') playRecon();
  else if (k === '[' || k === ']') {
    const L = S.labelList || []; const i = L.indexOf(S.currentLabel);
    S.currentLabel = L[(i + (k === ']' ? 1 : L.length - 1)) % L.length]; renderLabels();
  }
});
window.addEventListener('resize', () => ['cvSpec', 'cvMic', 'cvTrace'].forEach(id => clearCanvas($(id))));

// Capability check on load.
(function init() {
  renderLabels();
  ['cvSpec', 'cvMic', 'cvTrace', 'cvSweep', 'cvRecon'].forEach(id => clearCanvas($(id)));
  const raw = 'onpointerrawupdate' in window;
  $('chipApi').textContent = `api: ${raw ? 'pointerrawupdate' : 'pointermove'}`;
  $('chipApi').className = 'chip ' + (raw ? 'ok' : 'warn');
  if (!window.isSecureContext) banner('Open this page via http://localhost (run ./serve.sh). pointerrawupdate and the microphone need a secure context.');
  $('chipFs').textContent = `fs: ${S.fs} Hz · Nyquist ${S.fs / 2} Hz`;
})();
