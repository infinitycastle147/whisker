// Few-shot word recognizer for vibration features: per-utterance mean/variance
// normalization, then k-nearest-neighbour by dynamic time warping (DTW).
// Small closed vocabularies with a handful of examples per word suit DTW better
// than a neural net trained from scratch in a browser.
'use strict';

class Recognizer {
  constructor(storageKey = 'whisker.templates.v1') {
    this.key = storageKey;
    this.templates = [];   // {id, label, feats: number[][], fs, createdAt}
    this.load();
  }

  static normalize(frames) {
    const T = frames.length, D = frames[0].length;
    const mean = new Float64Array(D), sd = new Float64Array(D);
    for (const f of frames) for (let d = 0; d < D; d++) mean[d] += f[d] / T;
    for (const f of frames) for (let d = 0; d < D; d++) sd[d] += (f[d] - mean[d]) ** 2 / T;
    // Keep overall loudness as weak evidence; mostly compare spectral-temporal shape.
    return frames.map(f => Array.from(f, (v, d) => (v - mean[d]) / Math.sqrt(sd[d] + 0.05)));
  }

  static dtw(a, b) {
    const n = a.length, m = b.length, band = Math.max(Math.abs(n - m) + 2, Math.ceil(Math.max(n, m) * 0.35));
    let prev = new Float64Array(m + 1).fill(Infinity), cur = new Float64Array(m + 1);
    prev[0] = 0;
    for (let i = 1; i <= n; i++) {
      cur.fill(Infinity);
      const jc = Math.round(i * m / n);
      for (let j = Math.max(1, jc - band); j <= Math.min(m, jc + band); j++) {
        let d = 0;
        const x = a[i - 1], y = b[j - 1];
        for (let k = 0; k < x.length; k++) d += (x[k] - y[k]) ** 2;
        d = Math.sqrt(d);
        cur[j] = d + Math.min(prev[j], cur[j - 1], prev[j - 1]);
      }
      [prev, cur] = [cur, prev];
    }
    return prev[m] / (n + m);
  }

  labels() { return [...new Set(this.templates.map(t => t.label))]; }
  countBy() { const c = {}; for (const t of this.templates) c[t.label] = (c[t.label] || 0) + 1; return c; }

  add(label, rawFrames, fs) {
    if (!rawFrames.length) return null;
    const t = { id: Math.random().toString(36).slice(2, 9), label, feats: Recognizer.normalize(rawFrames.map(f => Array.from(f))), fs, createdAt: Date.now() };
    this.templates.push(t); this.save();
    return t;
  }
  remove(id) { this.templates = this.templates.filter(t => t.id !== id); this.save(); }
  removeLabel(label) { this.templates = this.templates.filter(t => t.label !== label); this.save(); }
  clear() { this.templates = []; this.save(); }

  classify(rawFrames, fs, exclude = null, k = 3) {
    const pool = this.templates.filter(t => t !== exclude && (!fs || t.fs === fs));
    if (pool.length === 0 || rawFrames.length < 2) return null;
    const q = Recognizer.normalize(rawFrames.map(f => Array.from(f)));
    const scored = pool.map(t => ({ t, d: Recognizer.dtw(q, t.feats) })).sort((a, b) => a.d - b.d);
    const top = scored.slice(0, Math.min(k, scored.length));
    const votes = {};
    for (const s of top) votes[s.t.label] = (votes[s.t.label] || 0) + 1 / (s.d + 1e-3);
    const ranked = Object.entries(votes).sort((a, b) => b[1] - a[1]);
    const total = ranked.reduce((s, [, v]) => s + v, 0);
    // Distance to the best template of the runner-up label → margin.
    const bestByLabel = {};
    for (const s of scored) if (!(s.t.label in bestByLabel)) bestByLabel[s.t.label] = s.d;
    const dists = Object.values(bestByLabel).sort((a, b) => a - b);
    const margin = dists.length > 1 ? (dists[1] - dists[0]) / dists[1] : 0;
    return { label: ranked[0][0], confidence: ranked[0][1] / total, distance: scored[0].d, margin };
  }

  // Leave-one-out accuracy over stored templates.
  evaluate(fs) {
    const pool = this.templates.filter(t => !fs || t.fs === fs);
    const labels = [...new Set(pool.map(t => t.label))];
    if (labels.length < 2) return null;
    let correct = 0, n = 0;
    const confusion = {};
    for (const t of pool) {
      if (pool.filter(o => o.label === t.label).length < 2) continue;
      const others = pool.filter(o => o !== t);
      const q = t.feats;
      const scored = others.map(o => ({ o, d: Recognizer.dtw(q, o.feats) })).sort((a, b) => a.d - b.d);
      const pred = scored[0].o.label;
      n++; if (pred === t.label) correct++;
      confusion[t.label] = confusion[t.label] || {};
      confusion[t.label][pred] = (confusion[t.label][pred] || 0) + 1;
    }
    if (!n) return null;
    return { accuracy: correct / n, n, chance: 1 / labels.length, labels, confusion };
  }

  save() { try { localStorage.setItem(this.key, JSON.stringify(this.templates)); } catch (e) { console.warn('save failed', e); } }
  load() { try { this.templates = JSON.parse(localStorage.getItem(this.key) || '[]'); } catch { this.templates = []; } }
  exportJson() { return JSON.stringify({ version: 1, templates: this.templates }, null, 0); }
  importJson(s) { const o = JSON.parse(s); if (!Array.isArray(o.templates)) throw new Error('bad file'); this.templates = o.templates; this.save(); }
}
