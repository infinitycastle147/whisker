// Event sources: a real mouse, the microphone (for ground truth), and a
// simulated high-end mouse sensor driven by the microphone.
'use strict';

// Captures every HID report the browser exposes for the mouse.
// pointerrawupdate (Chromium) fires without waiting for animation frames, and
// getCoalescedEvents() recovers the individual reports merged into one event,
// each with its own timestamp, so the effective rate approaches the mouse's
// polling rate rather than the display's refresh rate.
class MouseCapture {
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.api = ('onpointerrawupdate' in window) ? 'pointerrawupdate' : 'pointermove';
    this.coalesced = typeof PointerEvent !== 'undefined' && 'getCoalescedEvents' in PointerEvent.prototype;
    this.locked = false; this.unadjusted = false;
    this.intervals = []; this.lastT = null; this.total = 0; this.recentTimes = [];
    this._h = (e) => this._handle(e);
    this.running = false;
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement != null;
      if (!this.locked) this.unadjusted = false;
      this.onLockChange && this.onLockChange(this.locked);
    });
  }
  start() { if (!this.running) { document.addEventListener(this.api, this._h, { passive: true }); this.running = true; } }
  stop() { if (this.running) { document.removeEventListener(this.api, this._h); this.running = false; } }

  async lock(el) {
    try {
      await el.requestPointerLock({ unadjustedMovement: true });
      this.unadjusted = true;
    } catch (e) {
      // unadjustedMovement isn't supported everywhere (e.g. some macOS builds); fall back.
      try { await el.requestPointerLock(); } catch (e2) { el.requestPointerLock(); }
      this.unadjusted = false;
    }
  }
  unlock() { if (document.pointerLockElement) document.exitPointerLock(); }

  _handle(e) {
    if (e.pointerType && e.pointerType !== 'mouse') return;
    let list = this.coalesced ? e.getCoalescedEvents() : [];
    if (!list || list.length === 0) list = [e];
    // Some engines report movementX=0 on coalesced entries; fall back to the parent event.
    let sx = 0, sy = 0;
    for (const c of list) { sx += c.movementX; sy += c.movementY; }
    if (list.length > 1 && sx === 0 && sy === 0 && (e.movementX || e.movementY)) list = [e];
    for (const c of list) this._emit(c.timeStamp, c.movementX, c.movementY);
  }

  _emit(t, dx, dy) {
    if (!dx && !dy) return;
    this.total++;
    if (this.lastT !== null) {
      const d = t - this.lastT;
      if (d > 0 && d < 40) { this.intervals.push(d); if (this.intervals.length > 600) this.intervals.shift(); }
    }
    this.lastT = t;
    this.recentTimes.push(t);
    this.onEvent(t, dx, dy);
  }

  eventRate(now) {
    while (this.recentTimes.length && this.recentTimes[0] < now - 1000) this.recentTimes.shift();
    return this.recentTimes.length;
  }
  // Median inter-report interval while the mouse moves continuously → polling rate.
  pollingEstimate() {
    if (this.intervals.length < 50) return null;
    const s = [...this.intervals].sort((a, b) => a - b);
    const med = s[Math.floor(s.length / 2)];
    return 1000 / med;
  }
  resetPolling() { this.intervals = []; this.lastT = null; }
}

const STANDARD_RATES = [125, 250, 500, 1000, 2000, 4000, 8000];
function snapRate(hz) { return STANDARD_RATES.reduce((a, b) => Math.abs(b - hz) < Math.abs(a - hz) ? b : a); }

// Microphone with all browser processing switched off. Delivers raw blocks.
class MicSource {
  constructor(onBlock) { this.onBlock = onBlock; this.ctx = null; this.stream = null; this.node = null; }
  async start() {
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 }
    });
    this.ctx = new AudioContext();
    const code = `
      class Tap extends AudioWorkletProcessor {
        constructor(){ super(); this.buf = new Float32Array(1024); this.n = 0; }
        process(inputs){
          const ch = inputs[0] && inputs[0][0];
          if (ch) for (let i = 0; i < ch.length; i++) {
            this.buf[this.n++] = ch[i];
            if (this.n === this.buf.length) { this.port.postMessage(this.buf.slice(0)); this.n = 0; }
          }
          return true;
        }
      }
      registerProcessor('whisker-tap', Tap);`;
    const url = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
    await this.ctx.audioWorklet.addModule(url);
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.node = new AudioWorkletNode(this.ctx, 'whisker-tap');
    this.node.port.onmessage = (m) => this.onBlock(m.data, this.ctx.sampleRate, performance.now());
    src.connect(this.node);
    // Keep the graph pulled without making sound.
    const mute = this.ctx.createGain(); mute.gain.value = 0; this.node.connect(mute).connect(this.ctx.destination);
    return this.ctx.sampleRate;
  }
  stop() {
    if (this.stream) this.stream.getTracks().forEach(t => t.stop());
    if (this.ctx) this.ctx.close();
    this.ctx = this.stream = this.node = null;
  }
  get running() { return !!this.ctx; }
}

// Decimates raw mic blocks to the analysis rate with a boxcar anti-alias filter.
class Decimator {
  constructor(inRate, outRate, onSample) {
    this.ratio = inRate / outRate; this.onSample = onSample; this.acc = 0; this.n = 0; this.phase = 0;
  }
  push(block) {
    for (let i = 0; i < block.length; i++) {
      this.acc += block[i]; this.n++; this.phase += 1;
      if (this.phase >= this.ratio) { this.phase -= this.ratio; this.onSample(this.acc / this.n); this.acc = 0; this.n = 0; }
    }
  }
}

// SIMULATION ONLY. Models what a 20k+ DPI, high-polling-rate optical sensor on a
// thin desk surface would report, using the mic signal as the desk vibration.
// The sensor reports integer counts, and only when the accumulated displacement
// crosses a count boundary, so quiet sounds produce no events at all. This lets
// you experience the quantization and sparsity problems the real attack faces.
class SimulatedMouse {
  constructor(onEvent) {
    this.onEvent = onEvent;
    this.pollHz = 8000; this.gain = 60; this.jitter = 0.0015; this.crossAxis = 0.35;
    this.phase = 0; this.offset = Math.random(); this.posX = 0; this.posY = 0; this.lastCX = 0; this.lastCY = 0;
  }
  push(block, rate, tEnd) {
    const step = rate / this.pollHz, dtMs = 1000 / rate;
    const t0 = tEnd - block.length * dtMs;
    for (let i = 0; i < block.length; i++) {
      this.phase += 1;
      if (this.phase < step) continue;
      this.phase -= step;
      const v = block[i];
      this.posX = this.gain * v;
      this.posY = this.gain * v * this.crossAxis;
      // Fixed sub-count offset: where the surface texture sits relative to the pixel grid.
      const cx = Math.floor(this.posX + this.offset), cy = Math.floor(this.posY + this.offset);
      let dx = cx - this.lastCX, dy = cy - this.lastCY;
      this.lastCX = cx; this.lastCY = cy;
      if (Math.random() < this.jitter) dx += Math.random() < 0.5 ? 1 : -1;
      if (dx || dy) this.onEvent(t0 + i * dtMs, dx, dy);
    }
  }
}

// Plays calibration tones through the speakers.
class ToneGen {
  constructor() { this.ctx = null; }
  async play(freq, ms, level) {
    if (!this.ctx) this.ctx = new AudioContext();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    const o = this.ctx.createOscillator(), g = this.ctx.createGain();
    o.frequency.value = freq; o.type = 'sine';
    const t = this.ctx.currentTime;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(level, t + 0.02);
    g.gain.setValueAtTime(level, t + ms / 1000 - 0.02);
    g.gain.linearRampToValueAtTime(0, t + ms / 1000);
    o.connect(g).connect(this.ctx.destination);
    o.start(t); o.stop(t + ms / 1000 + 0.01);
    return new Promise(r => setTimeout(r, ms));
  }
  async playBuffer(samples, fs) {
    if (!this.ctx) this.ctx = new AudioContext();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    const b = this.ctx.createBuffer(1, samples.length, fs);
    b.copyToChannel(samples, 0);
    const s = this.ctx.createBufferSource(); s.buffer = b; s.connect(this.ctx.destination); s.start();
    return new Promise(r => { s.onended = r; });
  }
}
