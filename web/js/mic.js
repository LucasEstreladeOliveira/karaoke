// Optional microphone path through the computer: input -> gain -> (dry + reverb) -> speakers.
// If the home theater already mixes its own mic inputs into its amplifier, leave this off:
// that path has no computer latency at all.

export class Mic {
  constructor(ctx) {
    this.ctx = ctx;
    this.stream = null;
    this.source = null;
    this.input = ctx.createGain();
    this.dry = ctx.createGain();
    this.wet = ctx.createGain();
    this.reverb = ctx.createConvolver();
    this.reverb.buffer = impulse(ctx, 2.2, 3.0);
    this.out = ctx.createGain();
    this.input.connect(this.dry).connect(this.out);
    this.input.connect(this.reverb).connect(this.wet).connect(this.out);
    this.out.connect(ctx.destination);
    this.settings = { enabled: false, deviceId: '', volume: 0.9, reverb: 0.25, ...load() };
    this._apply();
  }

  static async devices() {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput');
  }

  async enable(deviceId = this.settings.deviceId) {
    this.disable(false);
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        latency: 0,
        channelCount: 1,
      },
    });
    this.source = this.ctx.createMediaStreamSource(this.stream);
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
    if (persist) { this.settings.enabled = false; save(this.settings); }
  }

  set volume(v) { this.settings.volume = v; this._apply(); save(this.settings); }
  get volume() { return this.settings.volume; }
  set reverbMix(v) { this.settings.reverb = v; this._apply(); save(this.settings); }
  get reverbMix() { return this.settings.reverb; }

  /** Round-trip estimate the browser reports, in milliseconds. */
  get latencyMs() {
    const track = this.stream?.getAudioTracks()[0];
    const inLat = track?.getSettings?.().latency || 0;
    return Math.round((inLat + (this.ctx.baseLatency || 0) + (this.ctx.outputLatency || 0)) * 1000);
  }

  _apply() {
    const t = this.ctx.currentTime;
    this.out.gain.setTargetAtTime(this.settings.volume, t, 0.02);
    this.dry.gain.setTargetAtTime(1 - this.settings.reverb * 0.5, t, 0.02);
    this.wet.gain.setTargetAtTime(this.settings.reverb, t, 0.02);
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
