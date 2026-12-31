// Microphone: one input used for two things.
//   1. Listening, for scoring: pitch is read from the input several times a second.
//   2. Monitoring (optional): your voice, with echo, through the speakers.
//
// Three setups:
//   home     The mics plug into the home theater, whose amplifier already plays them with no
//            delay. Its "mic out" goes into the computer (USB audio interface) only for scoring,
//            so monitoring stays off.
//   mixed    As above, but the home theater only has an output with music and mics together. The app
//            knows the music it plays, so it takes it out (see cancel.js) and scores what is left.
//   computer No home theater: a USB mic straight into the computer, music on its speakers or
//            headphones. Echo cancellation keeps the music out of the mic so it isn't scored.
//
// Duets listen to two mics, one `Ear` each: the left and right channels of one input (a USB audio
// interface with two mics), or two separate inputs. If the second mic isn't there, or goes away,
// duets turn themselves off and `onDuetOff` gets a short note saying why.

import { resampleTo16k, yin, NEEDED, RATE } from './pitch.js';
import { Unmixer } from './unmix.js';

export const SETUPS = {
  home: { label: 'Home theater', monitor: false, echoCancellation: false },
  mixed: { label: 'Home theater, mixed output', monitor: false, echoCancellation: false, mixed: true },
  computer: { label: 'This computer', monitor: false, echoCancellation: true },
};

const DEFAULTS = {
  setup: 'computer', deviceId: '', enabled: false, monitor: false,
  volume: 0.9, reverb: 0.25, scoring: true, level: 'medium', delayMs: 0, lane: true, words: true,
  unmixDelay: 0, // seconds the music took to come back last time (mixed setup)
  duet: false, second: '', // second mic: 'split' (right channel), a device id, or '' to work it out
};

const ONE_MIC_READS = 40; // this many readings in a row with the same sound on both channels: it is one mic

/** What one singer's mic hears. */
class Ear {
  constructor(ctx) {
    this.ctx = ctx;
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 4096;
    this.buf = new Float32Array(this.analyser.fftSize);
    this.tap = ctx.createGain(); // the raw mic, for recording sung lines (word check)
    this.level = 0;
    this.track = null;
    this.unmixer = null; // takes the music out before this ear hears it
  }

  connect(node, channel, track) {
    node.connect(this.analyser, channel);
    node.connect(this.tap, channel);
    this.track = track;
  }

  /** Current sung pitch as a MIDI note, or null. Also updates `level` (0..1) for the meter. */
  read() {
    if (!this.track) return null;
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

  get latency() { return this.unmixer?.latency ?? (this.track?.getSettings?.().latency || 0.01); }
}

/**
 * Are these two channels really one mic? Many USB mics send the same sound on both. Null when too
 * quiet to tell. One silent channel is no sign: the other singer may have their mic muted.
 */
export function oneMic(left, right) {
  let peak = 0, diff = 0;
  for (let i = 0; i < left.length; i++) {
    peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
    diff = Math.max(diff, Math.abs(left[i] - right[i]));
  }
  return peak < 0.005 ? null : diff < peak * 0.001;
}

export class Mic {
  /** music: the node everything the app plays goes through. */
  constructor(ctx, music) {
    this.ctx = ctx;
    this.music = music;
    this.unmixer = null;     // mixed setup: takes the music out of the input
    this.onUnmix = null;     // called when how well that goes changes
    this.streams = [];
    this.nodes = [];
    this.ears = [new Ear(ctx), new Ear(ctx)];
    this.duet = false;       // two mics are being listened to
    this.duetNote = '';      // why not, when it was asked for
    this.onDuetOff = null;
    this.input = ctx.createGain();
    this.input.channelCount = 1; // two mics are mixed, not left and right
    this.input.channelCountMode = 'explicit';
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
    this._apply();
  }

  static async devices() {
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'audioinput');
  }

  /** Inputs that could be a second mic, next to the one in use. */
  async otherDevices() {
    const track = this.ears[0].track?.getSettings?.() ?? {};
    const alias = !track.deviceId || track.deviceId === 'default';
    return (await Mic.devices()).filter((d) => d.deviceId && !['default', 'communications'].includes(d.deviceId)
      && d.deviceId !== track.deviceId && !(alias && track.groupId && d.groupId === track.groupId));
  }

  get on() { return !!this.streams.length; }

  _open(deviceId, stereo = false) {
    const setup = SETUPS[this.settings.setup] || SETUPS.computer;
    return navigator.mediaDevices.getUserMedia({
      audio: {
        deviceId: deviceId ? { exact: deviceId } : undefined,
        echoCancellation: setup.echoCancellation && !stereo, // it would mix the two mics together
        noiseSuppression: false,
        autoGainControl: false,
        latency: 0,
        channelCount: stereo ? { ideal: 2 } : 1,
      },
    });
  }

  async enable(deviceId = this.settings.deviceId) {
    this.disable(false);
    const run = this.run = Symbol('mic');
    const s = this.settings;
    const mixed = !!SETUPS[s.setup]?.mixed;
    if (mixed) { s.duet = false; await Unmixer.load(this.ctx); } // both voices come mixed
    if (this.run !== run) return;
    const trySplit = s.duet && (!s.second || s.second === 'split');
    let first = await this._open(deviceId, trySplit), second = null;
    const stop = (...all) => all.forEach((x) => x?.getTracks().forEach((t) => t.stop()));
    const split = trySplit && (first.getAudioTracks()[0].getSettings?.().channelCount ?? 1) >= 2;
    this.duetNote = '';
    try {
      if (trySplit && !split) { stop(first); first = await this._open(deviceId); }
      this.ears[0].track = first.getAudioTracks()[0];
      if (s.duet && !split) {
        const others = await this.otherDevices().catch(() => []);
        const pick = others.find((d) => d.deviceId === s.second) ?? (s.second === 'split' ? null : others[0]);
        if (pick) second = await this._open(pick.deviceId).catch(() => null);
        if (!second) {
          this.duetNote = s.second === 'split' && others.length
            ? 'Duet is off: this input has one channel. Choose another input as the second mic.'
            : 'Duet is off: it needs a second mic, and only one is plugged in.';
        }
      }
    } catch (e) { stop(first, second); this.ears[0].track = null; throw e; }
    if (this.run !== run) { stop(first, second); return; } // switched again meanwhile

    this.streams = second ? [first, second] : [first];
    this.nodes = this.streams.map((x) => this.ctx.createMediaStreamSource(x));
    if (!mixed) for (const n of this.nodes) n.connect(this.input); // else playing it back would loop
    this.duet = split || !!second;
    this.split = split;
    this.same = 0;
    if (mixed) {
      this.unmixer = new Unmixer(this.ctx, this.music, {
        delay: s.unmixDelay,
        onChange: () => {
          const u = this.unmixer;
          if (u?.found) { s.unmixDelay = u.lag / this.ctx.sampleRate; save(s); }
          this.onUnmix?.();
        },
      });
      this.nodes[0].connect(this.unmixer.node, 0, 0);
      this.ears[0].connect(this.unmixer.node, 0, first.getAudioTracks()[0]);
      this.ears[0].unmixer = this.unmixer;
    } else if (split) {
      const sides = this.ctx.createChannelSplitter(2);
      this.nodes[0].connect(sides);
      this.nodes.push(sides);
      this.ears.forEach((ear, k) => ear.connect(sides, k, first.getAudioTracks()[0]));
    } else {
      this.streams.forEach((x, k) => this.ears[k].connect(this.nodes[k], 0, x.getAudioTracks()[0]));
    }
    // Only fires when the mic goes away by itself, not when it is turned off here.
    second?.getAudioTracks()[0].addEventListener('ended', () => this._duetOff('Duet is off: the second mic was unplugged.'));

    s.enabled = true;
    s.deviceId = deviceId || '';
    if (s.duet && !this.duet) s.duet = false;
    save(s);
    if (this.ctx.state !== 'running') await this.ctx.resume();
    if (this.duetNote) this.onDuetOff?.(this.duetNote);
  }

  disable(persist = true) {
    this.run = null;
    this.unmixer?.close();
    this.unmixer = null;
    for (const n of this.nodes) n.disconnect();
    for (const x of this.streams) x.getTracks().forEach((t) => t.stop());
    for (const ear of this.ears) { ear.track = null; ear.level = 0; ear.unmixer = null; }
    this.nodes = [];
    this.streams = [];
    this.duet = false;
    if (persist) { this.settings.enabled = false; save(this.settings); }
  }

  /** Turn duets on or off, and say where the second mic is. Reopens the input. */
  async setDuet(on, second = this.settings.second) {
    this.settings.duet = on;
    this.settings.second = second;
    this.duetNote = '';
    save(this.settings);
    if (this.on) await this.enable();
  }

  /** The second mic is gone: carry on with the first one. */
  _duetOff(note) {
    if (!this.duet) return;
    this.duet = false;
    this.settings.duet = false;
    save(this.settings);
    this.duetNote = note;
    if (this.split) { // one mic on two channels: listen to both again
      for (const ear of this.ears) this.nodes[1].disconnect(ear.analyser), this.nodes[1].disconnect(ear.tap);
      this.ears[0].connect(this.nodes[0], 0, this.streams[0].getAudioTracks()[0]);
    }
    this.ears[1].track = null;
    this.ears[1].level = 0;
    this.onDuetOff?.(note);
  }

  /** Change setup; the input is reopened because echo cancellation differs. */
  async setSetup(name) {
    this.settings.setup = name;
    this.settings.monitor = SETUPS[name].monitor;
    if (SETUPS[name].mixed) { this.settings.duet = false; this.duetNote = ''; }
    this._apply();
    save(this.settings);
    if (this.on) await this.enable();
  }

  set(key, value) {
    this.settings[key] = value;
    this._apply();
    save(this.settings);
  }

  /** What each singer is singing now: a MIDI note or null, one per mic. */
  read() {
    if (!this.on) return [null];
    if (!this.duet) return [this.ears[0].read()];
    const notes = this.ears.map((e) => e.read());
    if (this.split) {
      const one = oneMic(this.ears[0].buf, this.ears[1].buf);
      if (one !== null) this.same = one ? this.same + 1 : 0;
      if (this.same >= ONE_MIC_READS) {
        this._duetOff('Duet is off: this input sends the same mic on both channels.');
        return [notes[0] ?? notes[1]];
      }
    }
    return notes;
  }

  /** How far behind the music the analysed voice is, in seconds. */
  scoreDelay(k = 0) {
    return this.ears[k].latency + NEEDED / 2 / RATE + this.correction;
  }

  /** How long after being sung a mic sample reaches the audio graph, in seconds. */
  inputDelay(k = 0) {
    return this.ears[k].latency + this.correction;
  }

  /** The delay set by hand, in seconds. The mixed setup measures its own. */
  get correction() { return this.unmixer ? 0 : this.settings.delayMs / 1000; }

  /** Delay of the monitored voice through the speakers, in milliseconds. */
  get latencyMs() {
    const inLat = this.ears[0].track?.getSettings?.().latency || 0;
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
