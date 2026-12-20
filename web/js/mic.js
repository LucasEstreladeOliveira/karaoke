// Microphone: one input used for two things.
//   1. Listening, for scoring: pitch is read from the input several times a second.
//   2. Monitoring (optional): your voice, with echo, through the speakers.
//
// Two setups:
//   home     The mics plug into the home theater, whose amplifier already plays them with no
//            delay. Its "mic out" goes into the computer (USB audio interface) only for scoring,
//            so monitoring stays off.
//   computer No home theater: a USB mic straight into the computer, music on its speakers or
//            headphones. Echo cancellation keeps the music out of the mic so it isn't scored.

import { resampleTo16k, yin, NEEDED, RATE } from './pitch.js';

export const SETUPS = {
  home: { label: 'Home theater', monitor: false, echoCancellation: false },
  computer: { label: 'This computer', monitor: false, echoCancellation: true },
};

const DEFAULTS = {
  setup: 'computer', deviceId: '', enabled: false, monitor: false,
  volume: 0.9, reverb: 0.25, scoring: true, level: 'medium', delayMs: 0, lane: true, words: true,
};

export class Mic {
  constructor(ctx) {
    this.ctx = ctx;
    this.stream = null;
    this.source = null;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 4096;
    this.buf = new Float32Array(this.analyser.fftSize);
    this.input = ctx.createGain();
    this.tap = ctx.createGain(); // the raw mic, for recording sung lines (word check)
    this.dry = ctx.createGain();
    this.wet = ctx.createGain();
    this.reverb = ctx.createConvolver();
    this.reverb.buffer = impulse(ctx, 2.2, 3.0);
    this.out = ctx.createGain();
    this.input.connect(this.dry).connect(this.out);
    this.input.connect(this.reverb).connect(this.wet).connect(this.out);
    this.out.connect(ctx.destination);
    this.settings = { ...DEFAULTS, ...load() };
    if (this.settings.easy === true && !load().level) this.settings.level = 'easy'; // older setting
    this.level = 0;
    this._apply();
  }

  static async devices() {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput');
  }

  get on() { return !!this.stream; }

  async enable(deviceId = this.settings.deviceId) {
    this.disable(false);
    const setup = SETUPS[this.settings.setup] || SETUPS.computer;
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: setup.echoCancellation,
        noiseSuppression: false,
        autoGainControl: false,
        latency: 0,
        channelCount: 1,
      },
    });
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.source.connect(this.analyser);
    this.source.connect(this.tap);
    this.source.connect(this.input);
    this.settings.enabled = true;
    this.settings.deviceId = deviceId || '';
    save(this.settings);
    if (this.ctx.state !== 'running') await this.ctx.resume();
  }

  disable(persist = true) {
    this.source?.disconnect();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.source = this.stream = null;
    this.level = 0;
    if (persist) { this.settings.enabled = false; save(this.settings); }
  }

  /** Change setup; the input is reopened because echo cancellation differs. */
  async setSetup(name) {
    this.settings.setup = name;
    this.settings.monitor = SETUPS[name].monitor;
    this._apply();
    save(this.settings);
    if (this.stream) await this.enable();
  }

  set(key, value) {
    this.settings[key] = value;
    this._apply();
    save(this.settings);
  }

  /** Current sung pitch as a MIDI note, or null. Also updates `level` (0..1) for the meter. */
  readPitch() {
    if (!this.stream) return null;
    this.analyser.getFloatTimeDomainData(this.buf);
    const need = Math.ceil((NEEDED + 8) * this.ctx.sampleRate / RATE);
    const tail = this.buf.subarray(this.buf.length - need);
    let sum = 0;
    for (let i = 0; i < tail.length; i++) sum += tail[i] * tail[i];
    const rms = Math.sqrt(sum / tail.length);
    this.level = Math.min(1, this.level * 0.8 + Math.min(1, rms * 6) * 0.2);
    const x = resampleTo16k(tail, this.ctx.sampleRate);
    return yin(x, x.length - NEEDED, { threshold: 0.15, gate: 0.006 });
  }

  /** How far behind the music the analysed voice is, in seconds. */
  get scoreDelay() {
    const track = this.stream?.getAudioTracks()[0];
    const inLat = track?.getSettings?.().latency || 0.01;
    const window = NEEDED / 2 / RATE;
    return inLat + window + this.settings.delayMs / 1000;
  }

  /** How long after being sung a mic sample reaches the audio graph, in seconds. */
  get inputDelay() {
    const track = this.stream?.getAudioTracks()[0];
    return (track?.getSettings?.().latency || 0.01) + this.settings.delayMs / 1000;
  }

  /** Delay of the monitored voice through the speakers, in milliseconds. */
  get latencyMs() {
    const track = this.stream?.getAudioTracks()[0];
    const inLat = track?.getSettings?.().latency || 0;
    return Math.round((inLat + (this.ctx.baseLatency || 0) + (this.ctx.outputLatency || 0)) * 1000);
  }

  _apply() {
    const t = this.ctx.currentTime;
    const s = this.settings;
    this.out.gain.setTargetAtTime(s.monitor ? s.volume : 0, t, 0.02);
    this.dry.gain.setTargetAtTime(1 - s.reverb * 0.5, t, 0.02);
    this.wet.gain.setTargetAtTime(s.reverb, t, 0.02);
  }
}

function impulse(ctx, seconds, decay) {
  const rate = ctx.sampleRate;
  const len = Math.floor(rate * seconds);
  const buf = ctx.createBuffer(2, len, rate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
  }
  return buf;
}

const KEY = 'karaoke.mic';
function load() { try { return JSON.parse(localStorage.getItem(KEY)) || {}; } catch { return {}; } }
function save(s) { localStorage.setItem(KEY, JSON.stringify(s)); }
