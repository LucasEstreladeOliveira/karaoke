// Runs MusicRemover on the audio thread. Input 0 is the home theater's mixed output, input 1 the
// music being played; the output is the voice. Sends both, at a lower rate, to the page (unmix.js),
// which works out the delay.

import { MusicRemover, DECIMATE } from './cancel.js';

const CHUNK = 512;

class MusicRemoverNode extends AudioWorkletProcessor {
  constructor() {
    super();
    this.remover = new MusicRemover(sampleRate);
    this.quiet = new Float32Array(128);
    this.sum = [0, 0];
    this.n = 0;
    this.peak = 0;
    this.open = true;
    this.fresh();
    this.port.onmessage = ({ data }) => {
      if (data.delay != null) this.remover.setDelay(data.delay);
      if (data.bypass) this.remover.bypass = true;
      if (data.close) this.open = false;
    };
  }

  fresh() { this.music = new Float32Array(CHUNK); this.mic = new Float32Array(CHUNK); this.at = 0; }

  process([micIn, musicIn], [out]) {
    const mic = micIn[0] ?? this.quiet;
    const left = musicIn[0] ?? this.quiet, right = musicIn[1] ?? left;
    this.remover.process(mic, left, right, out[0]);
    for (let i = 0; i < mic.length; i++) {
      this.sum[0] += (left[i] + right[i]) / 2;
      this.sum[1] += mic[i];
      this.peak = Math.max(this.peak, Math.abs(mic[i]));
      if (++this.n < DECIMATE) continue;
      this.music[this.at] = this.sum[0] / DECIMATE;
      this.mic[this.at] = this.sum[1] / DECIMATE;
      this.sum[0] = this.sum[1] = this.n = 0;
      if (++this.at < CHUNK) continue;
      this.port.postMessage({ music: this.music, mic: this.mic, removed: this.remover.removed, peak: this.peak }, [this.music.buffer, this.mic.buffer]);
      this.peak = 0;
      this.fresh();
    }
    return this.open;
  }
}

registerProcessor('music-remover', MusicRemoverNode);
