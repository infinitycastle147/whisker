<div align="center">

# 🖱️〰️ Whisker

### Can your optical mouse hear you speak?

A browser lab for the **mouse-as-microphone acoustic side channel**. It reads your mouse's raw
sensor reports, turns desk vibrations into a signal, detects voice, plays back what the mouse
"heard", and recognizes words you teach it, with **no microphone access**.

![JavaScript](https://img.shields.io/badge/vanilla-JavaScript-f7df1e?logo=javascript&logoColor=black)
![No dependencies](https://img.shields.io/badge/dependencies-0-7cf0a8)
![Runs locally](https://img.shields.io/badge/privacy-100%25%20local-7cf0a8)
![Chrome / Edge](https://img.shields.io/badge/browser-Chrome%20%7C%20Edge-4285F4?logo=googlechrome&logoColor=white)
![Status](https://img.shields.io/badge/status-research%20prototype-ffb547)

<img src="docs/screenshot-sim.png" alt="Whisker detecting syllables from a simulated 8 kHz mouse sensor" width="900">

<sub>Simulated 8 kHz sensor: each syllable shows up as a vibration burst, with the voice's harmonic stack visible up to the 4 kHz Nyquist limit.</sub>

</div>

---

## Table of contents

- [Why this exists](#why-this-exists)
- [Quick start](#quick-start)
- [The research behind it](#the-research-behind-it)
- [How Whisker works](#how-whisker-works)
- [Features](#features)
- [A protocol that gives you a real answer](#a-protocol-that-gives-you-a-real-answer)
- [Where we are](#where-we-are)
- [Limitations we hit](#limitations-we-hit)
- [How to push it further](#how-to-push-it-further)
- [Defences](#defences)
- [Project layout](#project-layout)
- [Ethics](#ethics)

---

## Why this exists

In 2025, UC Irvine researchers showed that a high-end gaming mouse can work as a
**microphone**. When you talk, the desk vibrates by tiny amounts. The mouse's
optical sensor photographs the surface thousands of times a second, sees those
micro-shifts, and reports them as cursor movement. Any app can read that movement
without asking for microphone permission.

Whisker lets you **test that claim on your own hardware**, in a browser, and see
for yourself what a mouse can and can't hear.

## Quick start

```sh
git clone https://github.com/infinitycastle147/whisker.git
cd whisker
./serve.sh                    # or: python3 -m http.server 8765
```

Open **http://localhost:8765** in **Chrome or Edge**. Use `localhost`, not `file://`,
because `pointerrawupdate` and the mic need a secure context.

Run the signal-processing tests (Node 18+):

```sh
node tests/dsp.test.js
```

## The research behind it

**Fakih et al., *Invisible Ears at Your Fingertips: Acoustic Eavesdropping via Mouse Sensors***,
UC Irvine, ACSAC 2025. [arXiv:2509.13581](https://arxiv.org/abs/2509.13581). The attack is called "Mic-E-Mouse".

| | |
|---|---|
| **Mechanism** | Sound → desk vibration → sub-pixel surface shift → (ΔX, ΔY) movement counts |
| **Hardware** | ≥ 20,000 DPI sensors (PixArt PAW3395 / PAW3399) polled at **4–8 kHz**. Nyquist = polling ÷ 2 |
| **Access** | User space, no privileges: `LowLevelMouseProc` (Win), `CGEventTapCreate` (macOS), SDL/Qt/GTK |
| **Pipeline** | Resample to 16 kHz → Wiener filter (idle-jitter noise profile) → Whisper-tiny-style transformer |
| **Results** | Up to **+19 dB SNR**, **42–61 %** keyword accuracy (ground truth ≈ 99 %), ~17 % human WER |
| **Caveats** | Loudspeaker at **80 dB** (at 50 dB: 61 % → 18 %). Thin plastic/paper pads work best. A hand on the mouse ruins it |
| **Browsers** | The paper considered them limited to display refresh (60–144 Hz) and out of reach |

## How Whisker works

```mermaid
flowchart LR
    A["Optical sensor<br/>(ΔX, ΔY) counts"] --> B["pointerrawupdate<br/>+ getCoalescedEvents()"]
    B --> C["Bin onto uniform grid<br/>(no report = 0 motion)"]
    C --> D["20 Hz high-pass<br/>+ hand-motion guard"]
    D --> E["STFT<br/>64 ms Hann, 75 % overlap"]
    E --> F["Noise model<br/>calibrated / asymmetric tracker"]
    F --> G["Spectral subtraction<br/>(Wiener-style gain)"]
    G --> H["Vibration detector<br/>SNR + onset + hangover"]
    H --> I["Band features<br/>→ DTW k-NN"]
    I --> J["🗣️ yes / no / …"]
    G --> K["Inverse STFT<br/>→ ▶ playback / WAV"]
```

**Key ideas:**

1. **Beating the browser limit.** The paper wrote off browsers, but
   `getCoalescedEvents()` returns *every* HID report merged into one event, each with
   its own timestamp. With Chromium's `pointerrawupdate`, that recovers the mouse's true
   polling rate instead of the display's 60 Hz.
2. **Raw counts.** Pointer lock with `{ unadjustedMovement: true }` turns off OS
   acceleration, which would otherwise scale or round away single-count vibrations.
3. **Binning, not interpolation.** A still sensor sends *no* reports, and that silence is
   data. Counts are summed into uniform bins, so an empty bin means zero velocity.
   Interpolating between sparse events would invent motion.
4. **Jitter-proof noise model.** Sensor noise is sparse ±1 blips, so a classic minimum
   tracker sits at zero and fires on every blip. Whisker floors SNR at the energy of
   one count and tracks noise asymmetrically (falls in ~0.1 s, rises over ~4 s), so
   speech never leaks into the noise estimate.
5. **Few-shot recognition.** Per-utterance-normalized band energies + **DTW nearest
   neighbour** recognize words from about 5 examples each. A neural net from scratch would need hours of data.

## Features

| | |
|---|---|
| 📈 **Live sensor view** | Raw ΔX/ΔY trace, denoised vibration spectrogram, activity strip |
| 🎙️ **Mic ground truth** (opt-in) | Mic spectrogram in the same band, plus a **mouse↔mic envelope correlation** meter, the honest proof of whether the mouse really tracks sound |
| 🧠 **Teach it words** | Record examples with <kbd>Space</kbd>, then a leave-one-out accuracy test **vs chance** with a confusion matrix |
| 💬 **"What the mouse heard"** | Live transcript of recognized words and unlabelled vibration bursts |
| ⏱️ **Polling-rate test** | Wiggle for 3 s → measured report rate → the highest frequency your mouse can capture |
| 🔊 **Frequency-response sweep** | Plays 40 Hz–3 kHz tones and measures the mouse's response per frequency (Goertzel vs silence) |
| 🎧 **Listen through the mouse** | Principal-axis projection → denoise → inverse STFT → playback, A/B with the band-limited mic, WAV/CSV export |
| 🧪 **Simulated 8 kHz sensor** | Mic-driven model of a high-end sensor with integer quantization, sub-count offset and jitter. Clearly labelled *sim* |
| 🔒 **Private** | Zero dependencies, zero network calls. Everything stays in the tab |

**Keyboard:** <kbd>L</kbd> lock sensor · <kbd>C</kbd> calibrate silence · <kbd>Space</kbd> record word ·
<kbd>[</kbd> <kbd>]</kbd> switch word · <kbd>P</kbd> play · <kbd>Esc</kbd> release.
Shortcuts matter because your hand has to stay *off* the mouse.

## A protocol that gives you a real answer

1. **Start capture** → **Measure polling rate** → click *use N Hz*.
2. Press <kbd>L</kbd>, take your hand **off** the mouse, press <kbd>C</kbd> and stay silent for 5 s.
3. Turn on **Mic reference**. Tap the desk: you should see a burst and a high *r*. That checks the plumbing.
4. Speak normally → loudly → play speech from a speaker **on the same desk**. Watch the spectrogram and *r*.
5. Run the **frequency sweep** to map your mouse's acoustic band.
6. If speech produces bursts, record about 5 samples each of 2–4 words, run **Leave-one-out**, then speak them live.

Then repeat in **Simulated mode** and drag *Sensitivity* down. You'll watch quiet
sounds fall below one count and vanish, which is the core difficulty of the real attack.

## Where we are

| Area | Status |
|---|---|
| Raw report capture in browser (`pointerrawupdate` + coalesced + unadjusted lock) | ✅ Working, verified with a live mouse |
| Uniform binning, high-pass, STFT, denoising, vibration detector | ✅ Working, covered by `tests/dsp.test.js` |
| Silence and sub-count rejection (no false alarms from jitter) | ✅ Tested |
| Audio reconstruction (inverse STFT) | ✅ Correlation with source velocity > 0.9 on synthetic signals |
| Few-shot word recognition (DTW k-NN) | ✅ 100 % LOO on synthetic words. Live yes/no/no/yes sequence recognized in-browser |
| Simulated high-end sensor | ✅ Syllable-level detection, harmonics visible to 4 kHz |
| Validation on **real speech through a real high-DPI 8 kHz mouse** | ⏳ **Not yet done.** Needs the hardware below |
| Open-vocabulary speech-to-text from a mouse | ❌ Out of scope (see limitations) |

## Limitations we hit

**Physics and hardware**

- **Ordinary mice are deaf to speech.** One count at 1600 DPI ≈ 16 µm, and voice moves a
  desk far less than that. On a typical office mouse, normal speech produces *no reports at all*.
  Taps, footsteps and loud bass do register. That null result is correct, and it's why the
  paper needed 20k+ DPI sensors.
- **Nyquist ceiling.** A 1 kHz mouse only captures content below 500 Hz: voice pitch, some
  low formants, little intelligibility. You need 4–8 kHz polling to capture the speech band.
- **Surface and loudness dominate.** The paper's own numbers fall from 61 % to 23 % on cardboard and to 18 % at 50 dB.
- **Your hand is noise.** Any touch swamps the signal. Whisker detects and discards hand motion, but can't recover from it.

**Browser**

- **Report rate is capped by the browser, not just the mouse.** Chromium delivers ~1 kHz+
  reliably. Rates above that depend on OS/driver and aren't guaranteed. Firefox and Safari
  lack `pointerrawupdate`, or have bugs in coalesced events under pointer lock (see Mozilla bug 2071024).
- **`unadjustedMovement` isn't everywhere.** Without it, OS acceleration can swallow single
  counts. The header chip tells you which mode you got.
- **Timestamps are main-thread.** Event timestamps carry scheduling jitter, which smears
  high frequencies when binning at 4–8 kHz.

**Method**

- **Closed vocabulary only.** DTW few-shot recognition distinguishes a handful of words you trained.
  It is not transcription. The paper's neural model reached only 42–61 % keyword accuracy even offline.
- **No real-hardware ground truth yet.** All quantitative results so far come from synthetic
  signals and the simulator. The simulator models quantization and jitter, but not real desk
  mechanics (resonances, damping, the sensor's own filtering).
- **Speaker-dependent.** Templates come from one person, one desk and one mouse position. Move anything and you should re-record.

## How to push it further

**Get better data**

- [ ] **Native high-rate logger** (Python/Rust via raw HID or `CGEventTap` / `LowLevelMouseProc`) to
      capture full 8 kHz with kernel timestamps, then import the CSV into Whisker for analysis.
- [ ] **Real-hardware benchmark:** PAW3395/3950 mouse at max DPI, thin plastic pad, calibrated
      speaker at 60/70/80 dB, digits 0–9 × 20 reps. Publish the confusion matrices.
- [ ] **Per-desk frequency-response compensation:** invert the measured sweep response as an equalizer.

**Better signal processing**

- [ ] Sinc / non-uniform resampling using exact per-report timestamps instead of nearest-bin.
- [ ] Multi-channel Wiener filtering that exploits ΔX/ΔY cross-correlation, not just the principal axis.
- [ ] Bandwidth extension: predict >Nyquist content from low-band harmonics.

**Better recognition**

- [ ] Small CNN / transformer on log-mel features trained in-browser (TensorFlow.js / ONNX Runtime Web) once enough templates exist.
- [ ] Pretrain on the paper's public datasets (AudioMNIST, VCTK passed through a sensor model), then fine-tune few-shot.
- [ ] Data augmentation: simulate different DPI, polling rate, jitter and surface damping from clean speech.
- [ ] Speaker-independent features (CMVN across sessions, pitch-normalized bands).

**Product polish**

- [ ] Move DSP into a Web Worker / AudioWorklet for lower latency at 8 kHz.
- [ ] Session recording and replay, plus an automated eval harness on saved CSVs.
- [ ] Defence mode: detect apps polling raw mouse input at high rates (native companion).

## Defences

From the paper's discussion, plus our own testing:

- Lower DPI and polling rate when you aren't gaming. Most vendor apps support profiles.
- Use a **thick, damped mousepad**. Thin hard surfaces transmit vibration best.
- Treat software that reads high-rate raw mouse input as sensitive.
- OS vendors could rate-limit raw input to background or unfocused processes.

## Project layout

```
index.html          UI
css/style.css       styling (oscilloscope-inspired dark theme)
js/fft.js           radix-2 FFT, Hann window, Goertzel
js/dsp.js           binning stream, high-pass, STFT analyzer, denoising, detector, reconstruction, WAV
js/recognizer.js    DTW k-NN few-shot recognizer (templates in localStorage, JSON export)
js/capture.js       mouse capture, mic tap (AudioWorklet), simulated sensor, tone generator
js/app.js           wiring, plots, experiments, keyboard shortcuts
tests/dsp.test.js   headless tests for the signal chain
serve.sh            local server on :8765
```

## Ethics

Whisker is for **education and defensive research on your own devices**. Recording
people through their peripherals without consent is wrong and, in many places, illegal.
The tool is built so the signal source is always *your* mouse in *your* browser tab, with nothing transmitted anywhere.

## References

- Fakih et al., [*Invisible Ears at Your Fingertips: Acoustic Eavesdropping via Mouse Sensors*](https://arxiv.org/abs/2509.13581), ACSAC 2025
- Kaspersky, [*Can your mouse eavesdrop on you?*](https://www.kaspersky.com/blog/mic-e-mouse-attack/54659/)
- Tom's Hardware, [*High-performance mice can be used as a microphone*](https://www.tomshardware.com/tech-industry/cyber-security/high-performance-mice-can-be-used-as-a-microphone-to-spy-on-users-thanks-to-ai-mic-e-mouse-technique-uses-mouse-sensors-to-convert-acoustic-vibrations-into-speech)
- MDN: [`pointerrawupdate`](https://developer.mozilla.org/docs/Web/API/Element/pointerrawupdate_event), [`getCoalescedEvents()`](https://developer.mozilla.org/docs/Web/API/PointerEvent/getCoalescedEvents)
- Chrome Developers: [*Aligned input events*](https://developer.chrome.com/blog/aligning-input-events)
