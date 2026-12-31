// Page side of the music remover: feeds it, finds the delay through the home theater, and says how
// well it is going. See cancel.js for how the music is taken out.

import { DelayFinder, MAX_DELAY, PROCESS_DELAY } from './cancel.js';

const LOOKS = 6;          // tries (about 10 s of music) before deciding the input has no music in it
const POOR = 12;          // dB: less than this removed and the music can still score
const SETTLE = 15;        // seconds of music before judging that
const CHECK_SECONDS = 6;

const loaded = new WeakMap(); // AudioContext → Promise

/** What to tell about the mixed input. Pure: { found, clean, heard, removed, clipped, settled }. */
export function verdict(s) {
  if (s.clipped) return 'loud';
  if (s.clean) return 'clean';
  if (!s.found) return 'waiting';
  if (s.removed < POOR) return s.settled ? 'poor' : 'learning';
  return 'good';
}

export class Unmixer {
  static load(ctx) {
    if (!loaded.has(ctx)) {
      const p = ctx.audioWorklet.addModule(new URL('./cancel-worklet.js', import.meta.url));
      loaded.set(ctx, p);
      p.catch(() => loaded.delete(ctx));
    }
    return loaded.get(ctx);
  }

  /** music: the node everything the app plays goes through. delay: the last one known, in seconds. */
  constructor(ctx, music, { delay = null, onChange } = {}) {
    this.ctx = ctx;
    this.music = music;
    this.onChange = onChange;
    this.finder = new DelayFinder(ctx.sampleRate);
    this.node = new AudioWorkletNode(ctx, 'music-remover', {
      numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 2, channelCountMode: 'explicit',
    });
    this.node.port.onmessage = (e) => this._hear(e.data);
    music.connect(this.node, 0, 1);
    this.mute = ctx.createGain();
    this.mute.gain.value = 0;
    this.node.connect(this.mute).connect(ctx.destination); // pulled by the graph, silent
    this._forget();
    if (delay > 0 && delay < MAX_DELAY) this._setDelay(Math.round(delay * ctx.sampleRate));
  }

  _forget() {
    this.finder.clear();
    this.lag = null;     // samples
    this.found = false;  // the music was recognised in this input
    this.clean = false;  // there is no music in it
    this.misses = 0;
    this.removed = 0;
    this.clipped = 0;
    this.time = 0;       // seconds of music since the delay was set
    this.said = '';
  }

  _setDelay(lag) {
    this.lag = lag;
    this.time = 0;
    this.node.port.postMessage({ delay: lag });
  }

  _hear({ music, mic, removed, peak }) {
    if (this.closed) return;
    this.removed = removed;
    this.clipped = peak > 0.99 ? 3 : Math.max(0, this.clipped - 0.05);
    const look = this.finder.push(music, mic);
    if (look?.heard) {
      this.time += this.finder.need / 2 / this.finder.rate;
      if (look.sure) {
        this.found = true;
        this.clean = false;
        this.misses = 0;
        // The filter reaches a little to both sides of its delay; start over only when it moved away.
        if (this.lag == null || Math.abs(look.lag - this.lag) > 0.012 * this.ctx.sampleRate) this._setDelay(look.lag);
      } else if (!this.found && !this.clean && ++this.misses >= LOOKS) {
        this.clean = true;
        this.node.port.postMessage({ bypass: true });
      }
    }
    const said = this.state;
    if (said !== this.said) { this.said = said; this.onChange?.(); }
  }

  get state() {
    return verdict({ ...this, clipped: this.clipped > 1, settled: this.time > SETTLE });
  }

  /** How long after being heard from the speakers a sung note comes out of here, in seconds. */
  get latency() {
    const { sampleRate, outputLatency = 0, baseLatency = 0 } = this.ctx;
    const back = this.lag == null ? 0.01 : Math.max(0, this.lag / sampleRate - outputLatency - baseLatency);
    return back + PROCESS_DELAY / sampleRate;
  }

  /**
   * Plays a few seconds of noise, different on each side, while nobody sings. The filter learns the
   * way through the home theater from it. Resolves to { state, removed, ms }.
   */
  async check() {
    const { ctx } = this;
    if (ctx.state !== 'running') await ctx.resume();
    this._forget();
    const n = Math.round(ctx.sampleRate * CHECK_SECONDS);
    const buf = ctx.createBuffer(2, n, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      const edge = ctx.sampleRate * 0.3;
      for (let i = 0; i < n; i++) d[i] = (Math.random() - 0.5) * 0.3 * Math.min(1, i / edge, (n - i) / edge);
    }
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.music);
    src.start();
    await new Promise((done) => { setTimeout(done, (CHECK_SECONDS - 0.4) * 1000); });
    const state = !this.found ? 'missing' : this.clipped > 1 ? 'loud' : this.removed < POOR ? 'poor' : 'good';
    const result = { state, removed: this.removed, ms: this.lag == null ? 0 : Math.round((this.lag / ctx.sampleRate) * 1000) };
    await new Promise((done) => { setTimeout(done, 800); }); // let the noise end first
    src.disconnect();
    return result;
  }

  close() {
    this.closed = true;
    this.music.disconnect(this.node);
    this.node.port.postMessage({ close: true });
    this.node.disconnect();
    this.mute.disconnect();
  }
}
