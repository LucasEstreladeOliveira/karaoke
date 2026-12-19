// Audio engine. Three modes:
//  - "plain":    a karaoke track (already without the lead vocal), played as it is.
//  - "stems":    instrumental + vocals tracks, mixed with independent gains. They come from
//                Demucs (quality "demucs") or from the in-browser separator (quality "split").
//  - "fallback": the original track through a mid/side filter network that cuts the
//                centre-panned voice band but keeps bass, cymbals and stereo instruments.
// Both play from decoded AudioBuffers so tracks stay sample-locked when seeking.

export class Engine extends EventTarget {
  constructor() {
    super();
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.master = this.ctx.createGain();
    this.master.connect(this.ctx.destination);
    this.mode = null;
    this.quality = null; // "demucs" | "split" | "filter" | "karaoke"
    this.buffers = {};
    this.sources = [];
    this.playing = false;
    this.startAt = 0;   // ctx time when position 0 would have played
    this.pausedAt = 0;  // position in seconds while paused
    this.duration = 0;
    this._vocal = 0.03; // guide vocal level: the gain itself (0.03 = 3%)
    this._music = 1;
    this._build();
  }

  _build() {
    const c = this.ctx;
    // Stem mode buses
    this.musicGain = c.createGain();
    this.vocalGain = c.createGain();
    this.musicGain.connect(this.master);
    this.vocalGain.connect(this.master);

    // Fallback mid/side network
    this.fbIn = c.createGain();
    // Upmix mono files to L=R so the mid/side maths holds.
    this.fbIn.channelCount = 2;
    this.fbIn.channelCountMode = 'explicit';
    this.fbIn.channelInterpretation = 'speakers';
    const split = c.createChannelSplitter(2);
    const merge = c.createChannelMerger(2);
    this.fbIn.connect(split);

    const mid = c.createGain();
    const side = c.createGain();
    const half = (from, to, sign) => { const g = c.createGain(); g.gain.value = 0.5 * sign; split.connect(g, from); g.connect(to); };
    half(0, mid, 1); half(1, mid, 1);
    half(0, side, 1); half(1, side, -1);

    // Keep the low end (bass, kick) and the very top (cymbals, air) of the centre.
    const lows = c.createBiquadFilter(); lows.type = 'lowpass'; lows.frequency.value = 140; lows.Q.value = 0.7;
    const highs = c.createBiquadFilter(); highs.type = 'highpass'; highs.frequency.value = 7500; highs.Q.value = 0.7;
    // The voice band of the centre is what the vocal slider controls.
    const vHp = c.createBiquadFilter(); vHp.type = 'highpass'; vHp.frequency.value = 140; vHp.Q.value = 0.7;
    const vLp = c.createBiquadFilter(); vLp.type = 'lowpass'; vLp.frequency.value = 7500; vLp.Q.value = 0.7;
    this.fbVoice = c.createGain();
    mid.connect(lows); mid.connect(highs); mid.connect(vHp); vHp.connect(vLp); vLp.connect(this.fbVoice);

    const keep = c.createGain();
    lows.connect(keep); highs.connect(keep); this.fbVoice.connect(keep);
    keep.connect(merge, 0, 0); keep.connect(merge, 0, 1);

    const sideL = c.createGain(); sideL.gain.value = 1;
    const sideR = c.createGain(); sideR.gain.value = -1;
    side.connect(sideL); side.connect(sideR);
    sideL.connect(merge, 0, 0); sideR.connect(merge, 0, 1);

    this.fbOut = c.createGain();
    merge.connect(this.fbOut);
    this.fbOut.connect(this.master);
    this._applyGains();
  }

  async _decode(url, onProgress) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Could not load audio (${res.status})`);
    const total = Number(res.headers.get('Content-Length')) || 0;
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      got += value.length;
      if (total && onProgress) onProgress(got / total);
    }
    const bytes = new Uint8Array(got);
    let o = 0;
    for (const ch of chunks) { bytes.set(ch, o); o += ch.length; }
    return this.ctx.decodeAudioData(bytes.buffer);
  }

  /** Separate a decoded song into instrumental + vocals in a worker. */
  _split(orig, onProgress) {
    const L = orig.getChannelData(0).slice();
    const R = orig.getChannelData(orig.numberOfChannels > 1 ? 1 : 0).slice();
    return new Promise((resolve, reject) => {
      const w = new Worker(new URL('./separate-worker.js', import.meta.url), { type: 'module' });
      this._splitWorker = w;
      w.onmessage = (e) => {
        if (e.data.progress != null) return onProgress?.(e.data.progress);
        w.terminate();
        if (!e.data.ok) return reject(new Error(e.data.error));
        const make = (a, b) => {
          const buf = this.ctx.createBuffer(2, a.length, orig.sampleRate);
          buf.copyToChannel(a, 0);
          buf.copyToChannel(b, 1);
          return buf;
        };
        resolve({ inst: make(e.data.instL, e.data.instR), voc: make(e.data.vocL, e.data.vocR) });
      };
      w.onerror = (e) => { w.terminate(); reject(new Error(e.message || 'separator failed')); };
      w.postMessage({ L, R, rate: orig.sampleRate }, [L.buffer, R.buffer]);
    });
  }

  /**
   * Load a song. Uses Demucs stems when available, unless forceFallback. Otherwise, with split,
   * separates the vocals in the browser (onStage('split') announces it); else the live filter.
   */
  async load(song, { onProgress, onStage, forceFallback = false, split = false } = {}) {
    this._splitWorker?.terminate();
    this.stop();
    this.buffers = {};
    const useStems = !forceFallback && song.audio.instrumental && song.audio.vocals;
    if (song.kind === 'karaoke') {
      const inst = await this._decode(song.audio.original, onProgress);
      this.buffers = { inst };
      this.mode = 'plain';
      this.quality = 'karaoke';
      this.duration = inst.duration;
    } else if (useStems) {
      const p = [0, 0];
      const report = () => onProgress?.((p[0] + p[1]) / 2);
      const [inst, voc] = await Promise.all([
        this._decode(song.audio.instrumental, (x) => { p[0] = x; report(); }),
        this._decode(song.audio.vocals, (x) => { p[1] = x; report(); }),
      ]);
      this.buffers = { inst, voc };
      this.mode = 'stems';
      this.quality = 'demucs';
      this.duration = Math.max(inst.duration, voc.duration);
    } else {
      const orig = await this._decode(song.audio.original, split ? (x) => onProgress?.(x * 0.3) : onProgress);
      let parts = null;
      if (split) {
        onStage?.('split');
        parts = await this._split(orig, (x) => onProgress?.(0.3 + 0.7 * x)).catch((e) => {
          console.warn('In-browser separation failed, using the live filter:', e);
          return null;
        });
      }
      if (parts) {
        this.buffers = parts;
        this.mode = 'stems';
        this.quality = 'split';
      } else {
        this.buffers = { orig };
        this.mode = 'fallback';
        this.quality = 'filter';
      }
      this.duration = orig.duration;
    }
    this.pausedAt = 0;
    this._applyGains();
    this.dispatchEvent(new Event('loaded'));
  }

  get vocal() { return this._vocal; }
  set vocal(v) { this._vocal = Math.max(0, Math.min(1, v)); this._applyGains(); }
  get music() { return this._music; }
  set music(v) { this._music = Math.max(0, Math.min(1.5, v)); this._applyGains(); }

  _applyGains() {
    const t = this.ctx.currentTime;
    const ramp = (param, v) => param.setTargetAtTime(v, t, 0.03);
    const vocal = this._vocal;
    if (this.mode === 'stems' || this.mode === 'plain') {
      ramp(this.musicGain.gain, this._music);
      ramp(this.vocalGain.gain, this.mode === 'plain' ? 0 : vocal);
      ramp(this.fbOut.gain, 0);
    } else {
      ramp(this.fbVoice.gain, vocal);
      ramp(this.fbOut.gain, this._music);
      ramp(this.musicGain.gain, 0);
      ramp(this.vocalGain.gain, 0);
    }
  }

  /** Playback position as heard through the speakers. */
  get currentTime() {
    if (!this.playing) return this.pausedAt;
    const latency = (this.ctx.outputLatency || 0) + (this.ctx.baseLatency || 0);
    return Math.max(0, Math.min(this.duration, this.ctx.currentTime - this.startAt - latency));
  }

  async play() {
    if (this.playing || !this.mode) return;
    if (this.ctx.state !== 'running') await this.ctx.resume();
    if (this.pausedAt >= this.duration - 0.05) this.pausedAt = 0;
    const when = this.ctx.currentTime + 0.05;
    const offset = this.pausedAt;
    const make = (buf, dest) => {
      const s = this.ctx.createBufferSource();
      s.buffer = buf;
      s.connect(dest);
      s.start(when, offset);
      return s;
    };
    if (this.mode === 'plain') {
      this.sources = [make(this.buffers.inst, this.musicGain)];
    } else if (this.mode === 'stems') {
      this.sources = [make(this.buffers.inst, this.musicGain), make(this.buffers.voc, this.vocalGain)];
    } else {
      this.sources = [make(this.buffers.orig, this.fbIn)];
    }
    const first = this.sources[0];
    first.onended = () => {
      if (this.sources[0] !== first || !this.playing) return;
      this.playing = false;
      this.pausedAt = this.duration;
      this.sources = [];
      this.dispatchEvent(new Event('ended'));
      this.dispatchEvent(new Event('statechange'));
    };
    this.startAt = when - offset;
    this.playing = true;
    this.dispatchEvent(new Event('statechange'));
  }

  pause() {
    if (!this.playing) return;
    this.pausedAt = Math.max(0, Math.min(this.duration, this.ctx.currentTime - this.startAt));
    this._killSources();
    this.playing = false;
    this.dispatchEvent(new Event('statechange'));
  }

  toggle() { return this.playing ? this.pause() : this.play(); }

  seek(t) {
    const wasPlaying = this.playing;
    if (wasPlaying) { this._killSources(); this.playing = false; }
    this.pausedAt = Math.max(0, Math.min(this.duration, t));
    if (wasPlaying) this.play();
    else this.dispatchEvent(new Event('statechange'));
  }

  stop() {
    this._killSources();
    this.playing = false;
    this.pausedAt = 0;
  }

  _killSources() {
    for (const s of this.sources) {
      s.onended = null;
      try { s.stop(); } catch { /* already stopped */ }
      s.disconnect();
    }
    this.sources = [];
  }
}
