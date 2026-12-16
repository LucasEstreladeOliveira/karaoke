// Records the microphone while a song plays, so each sung lyric line can be sent to Whisper to
// check the words. Keeps the last 30 s, stamped in song time.

import { resampleTo16k } from './pitch.js';

const WORKLET = `
class LineTap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) {
          // context time of the sample after the last one in this buffer
          this.port.postMessage({ end: currentTime + (i + 1) / sampleRate, data: this.buf }, [this.buf.buffer]);
          this.buf = new Float32Array(2048);
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor('line-tap', LineTap);`;

const loaded = new WeakMap(); // AudioContext → Promise

export class LineRecorder {
  /**
   * @param ctx    the AudioContext
   * @param input  node carrying the mic signal
   * @param clock  (contextTime) → song time that audio was sung at, or null when not playing
   */
  constructor(ctx, input, clock) {
    this.ctx = ctx;
    this.input = input;
    this.clock = clock;
    this.chunks = [];
    this.node = null;
  }

  async start() {
    if (this.node) return;
    if (!loaded.has(this.ctx)) {
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }));
      loaded.set(this.ctx, this.ctx.audioWorklet.addModule(url));
    }
    await loaded.get(this.ctx);
    if (this.node) return;
    this.node = new AudioWorkletNode(this.ctx, 'line-tap', { channelCount: 1, channelCountMode: 'explicit' });
    this.node.port.onmessage = (e) => this._add(e.data);
    this.mute = this.ctx.createGain();
    this.mute.gain.value = 0;
    this.input.connect(this.node);
    this.node.connect(this.mute).connect(this.ctx.destination); // pulled by the graph, silent
  }

  stop() {
    if (!this.node) return;
    try { this.input.disconnect(this.node); } catch { /* already */ }
    this.node.disconnect();
    this.mute.disconnect();
    this.node = null;
    this.chunks = [];
  }

  _add({ end, data }) {
    const songEnd = this.clock(end);
    if (songEnd == null) { this.chunks = []; return; }
    const dur = data.length / this.ctx.sampleRate;
    const last = this.chunks[this.chunks.length - 1];
    if (last && Math.abs(songEnd - dur - last.end) > 0.15) this.chunks = []; // seek or pause
    this.chunks.push({ end: songEnd, data });
    while (this.chunks.length && songEnd - this.chunks[0].end > 30) this.chunks.shift();
  }

  /** Mic audio sung between song times a and b, as 16 kHz mono; null if it wasn't all recorded. */
  slice(a, b) {
    if (!this.chunks.length) return null;
    const rate = this.ctx.sampleRate;
    const t0 = this.chunks[0].end - this.chunks[0].data.length / rate;
    const t1 = this.chunks[this.chunks.length - 1].end;
    b = Math.min(b, t1); // the song may have just ended
    if (t0 > a + 0.05 || b - a < 0.5) return null;
    const total = this.chunks.reduce((s, c) => s + c.data.length, 0);
    const all = new Float32Array(total);
    let o = 0;
    for (const c of this.chunks) { all.set(c.data, o); o += c.data.length; }
    const i0 = Math.max(0, Math.round((a - t0) * rate)), i1 = Math.min(total, Math.round((b - t0) * rate));
    return resampleTo16k(all.subarray(i0, i1), rate);
  }
}

/** 16 kHz mono float samples → a 16-bit WAV file. */
export function wav16k(x) {
  const buf = new ArrayBuffer(44 + x.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, x.length * 2, true);
  // Normalise quiet mics so Whisper hears a healthy level.
  let peak = 0;
  for (let i = 0; i < x.length; i++) peak = Math.max(peak, Math.abs(x[i]));
  const gain = peak > 0 ? Math.min(20, 0.9 / peak) : 1;
  for (let i = 0; i < x.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, x[i] * gain)) * 32767, true);
  return new Blob([buf], { type: 'audio/wav' });
}
