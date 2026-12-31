// Takes the music out of a home theater's mixed output, so only the singer is left to score.
//
// The app knows exactly what it plays. What comes back is that music, later and with the home
// theater's own volume and tone, plus the voice. An adaptive filter learns how the music changes on
// the way (one filter per stereo channel) and subtracts it. It is a frequency-domain Kalman filter:
// it learns fast while nobody sings and holds still while someone does, because the voice counts as
// noise in its own estimate. What little is left is then turned down where it is stronger than
// the voice.
//
// Pure functions and classes: used by the audio worklet, the page and the node tests.

export const BLOCK = 1024;          // samples per step (21 ms at 48 kHz)
const SIZE = BLOCK * 2;             // FFT size
const PARTS = 10;                   // filter length in blocks (213 ms: also covers speaker sound in the mics)
const EARLY = 0.02;                 // the filter starts this long before the measured delay, in seconds
const KEEP = 0.9995;                // how steady the way through the home theater is, per block
const PRIOR = 1;                    // how unsure a new filter is (power, per frequency)
const GATE = 0.015;                  // a voice this far under the mix (-18 dB) fades out
export const MAX_DELAY = 1;         // seconds
const MIN_DELAY = 0.002;
export const PROCESS_DELAY = BLOCK * 2; // samples the voice comes out late
export const DECIMATE = 8;          // the delay is looked for at 1/8 of the sample rate

/** In-place complex FFT of a fixed power-of-two size. */
export class FFT {
  constructor(n) {
    this.n = n;
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { this.cos[i] = Math.cos((2 * Math.PI * i) / n); this.sin[i] = Math.sin((2 * Math.PI * i) / n); }
    this.rev = new Uint32Array(n);
    for (let i = 1; i < n; i++) this.rev[i] = (this.rev[i >> 1] >> 1) | (i & 1 ? n >> 1 : 0);
  }

  forward(re, im) {
    const { n, rev, cos, sin } = this;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    for (let half = 1; half < n; half <<= 1) {
      const step = n / (half << 1);
      for (let at = 0; at < n; at += half << 1) {
        for (let k = 0, w = 0; k < half; k++, w += step) {
          const a = at + k, b = a + half;
          const xr = re[b] * cos[w] + im[b] * sin[w], xi = im[b] * cos[w] - re[b] * sin[w];
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  }

  inverse(re, im) {
    this.forward(im, re);
    for (let i = 0; i < this.n; i++) { re[i] /= this.n; im[i] /= this.n; }
  }
}

/** Splits FFT(a + ib) of two real signals into the spectra of a and b (bins 0..n/2). */
function unpack(re, im, ar, ai, br, bi) {
  const n = re.length;
  for (let k = 0; k <= n / 2; k++) {
    const m = (n - k) % n;
    ar[k] = (re[k] + re[m]) / 2; ai[k] = (im[k] - im[m]) / 2;
    br[k] = (im[k] + im[m]) / 2; bi[k] = (re[m] - re[k]) / 2;
  }
}

/** The opposite: re + i·im whose inverse FFT is a + ib, both real. */
function pack(ar, ai, br, bi, re, im) {
  const n = re.length;
  for (let k = 0; k <= n / 2; k++) {
    re[k] = ar[k] - bi[k]; im[k] = ai[k] + br[k];
    if (k && k < n / 2) { re[n - k] = ar[k] + bi[k]; im[n - k] = br[k] - ai[k]; }
  }
}

const BINS = BLOCK + 1;
const spectra = (n) => Array.from({ length: n }, () => new Float64Array(BINS));

export class MusicRemover {
  constructor(rate) {
    this.rate = rate;
    this.fft = new FFT(SIZE);
    this.ring = [0, 1].map(() => new Float32Array(Math.ceil(rate * (MAX_DELAY + 0.1)) + SIZE)); // music played
    this.ringAt = 0;
    this.mic = new Float32Array(BLOCK);
    this.ready = new Float32Array(BLOCK); // cleaned samples on their way out
    this.fill = 0;
    this.re = new Float64Array(SIZE);
    this.im = new Float64Array(SIZE);
    this.win = Float64Array.from({ length: SIZE }, (_, i) => Math.sin((Math.PI * (i + 0.5)) / SIZE));
    this.err = new Float64Array(SIZE); // the last two blocks after subtraction
    this.ola = new Float64Array(BLOCK);
    this.E = spectra(2);
    this.tmp = spectra(4);
    this.noise = new Float64Array(BINS);
    this.left = new Float64Array(BINS); // music thought to be left over, per frequency
    this.lastLeft = new Float64Array(BINS);
    this.lastDry = new Float64Array(BINS);
    this.dry = new Float64Array(BINS);
    this.bypass = false; // the input has no music in it: pass it through
    this.delay = null;   // samples; null = not known yet, and nothing is let through
    this.reset();
  }

  reset() {
    this.X = [0, 1].map(() => [spectra(PARTS), spectra(PARTS)]); // channel → [re, im] → partition
    this.W = [0, 1].map(() => [spectra(PARTS), spectra(PARTS)]);
    this.P = [0, 1].map(() => spectra(PARTS).map((p) => p.fill(PRIOR)));
    this.newest = 0;
    this.tidy = 0;
    this.noise.fill(0);
    this.micPow = 0;
    this.gateMic = 0;
    this.gateOut = 0;
    this.open = 0;
    this.outPow = 0;
    this.blocks = 0;
    this.removed = 0; // best reduction lately, in dB
  }

  /** The music comes back this many samples after it is played. */
  setDelay(samples) {
    this.delay = Math.max(0, Math.round(samples));
    this.skip = Math.max(0, this.delay - Math.round(EARLY * this.rate));
    this.bypass = false;
    this.reset();
  }

  /** Any number of samples; `out` gets the voice, PROCESS_DELAY later. */
  process(mic, left, right, out) {
    const size = this.ring[0].length;
    for (let i = 0; i < mic.length; i++) {
      this.ring[0][this.ringAt] = left ? left[i] : 0;
      this.ring[1][this.ringAt] = right ? right[i] : left ? left[i] : 0;
      this.ringAt = (this.ringAt + 1) % size;
      out[i] = this.ready[this.fill];
      this.mic[this.fill++] = mic[i];
      if (this.fill === BLOCK) { this._block(); this.fill = 0; }
    }
  }

  _block() {
    const { fft, re, im, X, W, P, E, tmp, noise, err, win } = this;
    if (this.delay == null && !this.bypass) { this.ready.fill(0); return; }
    err.copyWithin(0, BLOCK);
    if (this.bypass) {
      for (let i = 0; i < BLOCK; i++) { this.ready[i] = err[i]; err[BLOCK + i] = this.mic[i]; }
      return;
    }

    // The newest two blocks of music, as they come back now.
    const size = this.ring[0].length;
    let from = (this.ringAt - SIZE - this.skip + 2 * size) % size;
    for (let i = 0; i < SIZE; i++) { re[i] = this.ring[0][from]; im[i] = this.ring[1][from]; if (++from === size) from = 0; }
    fft.forward(re, im);
    this.newest = (this.newest + PARTS - 1) % PARTS;
    const now = this.newest;
    unpack(re, im, X[0][0][now], X[0][1][now], X[1][0][now], X[1][1][now]);

    // The music expected in the mic signal, and what is left without it.
    const [yr, yi, zr, zi] = tmp;
    yr.fill(0); yi.fill(0);
    this.lastLeft.set(this.left);
    this.left.fill(0);
    for (let c = 0; c < 2; c++) {
      for (let p = 0; p < PARTS; p++) {
        const s = (now + p) % PARTS;
        const xr = X[c][0][s], xi = X[c][1][s], wr = W[c][0][p], wi = W[c][1][p], u = P[c][p];
        for (let k = 0; k < BINS; k++) {
          yr[k] += xr[k] * wr[k] - xi[k] * wi[k];
          yi[k] += xr[k] * wi[k] + xi[k] * wr[k];
          this.left[k] += 0.5 * (xr[k] * xr[k] + xi[k] * xi[k]) * u[k];
        }
      }
    }
    zr.fill(0); zi.fill(0);
    pack(yr, yi, zr, zi, re, im);
    fft.inverse(re, im);
    let micPow = 0;
    for (let i = 0; i < BLOCK; i++) { micPow += this.mic[i] ** 2; err[BLOCK + i] = this.mic[i] - re[BLOCK + i]; }

    // Learn from it. The mic's own spectrum goes along in the same FFT.
    for (let i = 0; i < BLOCK; i++) { re[i] = 0; im[i] = 0; re[BLOCK + i] = err[BLOCK + i]; im[BLOCK + i] = this.mic[i]; }
    fft.forward(re, im);
    unpack(re, im, E[0], E[1], zr, zi);
    this.lastDry.set(this.dry);
    for (let k = 0; k < BINS; k++) {
      const e = E[0][k] ** 2 + E[1][k] ** 2;
      noise[k] = this.blocks ? 0.7 * noise[k] + 0.3 * e : e;
      this.dry[k] = zr[k] ** 2 + zi[k] ** 2;
    }
    for (let c = 0; c < 2; c++) {
      for (let p = 0; p < PARTS; p++) {
        const s = (now + p) % PARTS;
        const xr = X[c][0][s], xi = X[c][1][s], wr = W[c][0][p], wi = W[c][1][p], u = P[c][p];
        for (let k = 0; k < BINS; k++) {
          const g = u[k] / (this.left[k] + noise[k] + 1e-9);
          wr[k] += g * (xr[k] * E[0][k] + xi[k] * E[1][k]);
          wi[k] += g * (xr[k] * E[1][k] - xi[k] * E[0][k]);
          const after = u[k] * (1 - 0.5 * g * (xr[k] * xr[k] + xi[k] * xi[k]));
          u[k] = KEEP * KEEP * Math.max(0, after) + (1 - KEEP * KEEP) * (wr[k] * wr[k] + wi[k] * wi[k]);
        }
      }
    }
    // Each partition is only one block long; put one right per step (two at first).
    for (let n = this.blocks < 2 * PARTS ? 2 : 1; n > 0; n--) this._trim(this.tidy = (this.tidy + 1) % PARTS);
    this.blocks++;

    // Turn down whatever is probably music rather than voice.
    for (let i = 0; i < SIZE; i++) { re[i] = err[i] * win[i]; im[i] = 0; }
    fft.forward(re, im);
    for (let k = 0; k < BINS; k++) {
      const pow = re[k] ** 2 + im[k] ** 2;
      const music = 2 * Math.max((this.left[k] + this.lastLeft[k]) / 2, 0.001 * (this.dry[k] + this.lastDry[k]) / 2);
      const g = Math.max(0.03, 1 - music / (pow + 1e-12));
      re[k] *= g; im[k] *= g;
      if (k && k < BLOCK) { re[SIZE - k] *= g; im[SIZE - k] *= g; }
    }
    fft.inverse(re, im);
    let outPow = 0;
    for (let i = 0; i < BLOCK; i++) {
      const y = this.ola[i] + re[i] * win[i];
      this.ola[i] = re[BLOCK + i] * win[BLOCK + i];
      this.ready[i] = y;
      outPow += y * y;
    }

    // Far quieter than the mix it came from: a leftover (say, of a sudden loud note), not a singer.
    this.gateMic = 0.6 * this.gateMic + 0.4 * micPow;
    this.gateOut = 0.6 * this.gateOut + 0.4 * outPow;
    const open = Math.min(1, this.gateOut / (GATE * this.gateMic + 1e-12)), step = (open - this.open) / BLOCK;
    for (let i = 0; i < BLOCK; i++) this.ready[i] *= this.open += step;

    // How much is being removed: judged in the moments nobody sings, so the best lately.
    this.micPow = 0.9 * this.micPow + 0.1 * micPow;
    this.outPow = 0.9 * this.outPow + 0.1 * outPow;
    if (this.blocks > 20 && this.micPow / BLOCK > 1e-6) {
      const db = 10 * Math.log10(this.micPow / (this.outPow + 1e-12));
      this.removed = Math.max(db, this.removed - 0.002); // forgets about 0.1 dB a second
    }
  }

  _trim(p) {
    const { fft, re, im, W } = this;
    pack(W[0][0][p], W[0][1][p], W[1][0][p], W[1][1][p], re, im);
    fft.inverse(re, im);
    re.fill(0, BLOCK); im.fill(0, BLOCK);
    fft.forward(re, im);
    unpack(re, im, W[0][0][p], W[0][1][p], W[1][0][p], W[1][1][p]);
  }
}

/**
 * Finds how long after being played the music comes back, by matching the two signals. Fed with
 * audio at 1/DECIMATE of the sample rate; works on the last few seconds.
 */
export class DelayFinder {
  constructor(rate) {
    this.rate = rate / DECIMATE;
    this.size = 2 ** Math.ceil(Math.log2(this.rate * 4)); // at least 4 s, half of it padding
    this.need = this.size / 2;
    this.music = new Float32Array(this.need);
    this.mic = new Float32Array(this.need);
    this.fft = new FFT(this.size);
    this.clear();
  }

  clear() { this.got = 0; this.last = null; }

  /** Returns null until there is enough, then { heard, lag, sure }: lag in full-rate samples. */
  push(music, mic) {
    const n = music.length;
    this.music.copyWithin(0, n); this.music.set(music, this.need - n);
    this.mic.copyWithin(0, n); this.mic.set(mic, this.need - n);
    this.got += n;
    if (this.got < this.need) return null;
    this.got = this.need / 2; // look again after half a window
    return this.look();
  }

  look() {
    const { size, need, fft } = this;
    let pm = 0, pv = 0;
    for (let i = 0; i < need; i++) { pm += this.music[i] ** 2; pv += this.mic[i] ** 2; }
    if (pm / need < 1e-6 || pv / need < 1e-7) { this.last = null; return { heard: false, lag: 0, sure: false }; }
    const re = new Float64Array(size), im = new Float64Array(size);
    re.set(this.music); im.set(this.mic);
    fft.forward(re, im);
    const ar = new Float64Array(size / 2 + 1), ai = ar.slice(), br = ar.slice(), bi = ar.slice();
    unpack(re, im, ar, ai, br, bi);
    for (let k = 0; k <= size / 2; k++) { // phase only, so loud bass doesn't blur the match
      const r = ar[k] * br[k] + ai[k] * bi[k], i = ar[k] * bi[k] - ai[k] * br[k];
      const m = Math.hypot(r, i) + 1e-9;
      ar[k] = k < 4 ? 0 : r / m; ai[k] = k < 4 ? 0 : i / m;
    }
    br.fill(0); bi.fill(0);
    pack(ar, ai, br, bi, re, im);
    fft.inverse(re, im);
    const max = Math.floor(MAX_DELAY * this.rate);
    // Nothing comes back at once: a match there is just the singer being in tune and in time.
    let at = Math.ceil(MIN_DELAY * this.rate);
    for (let i = at + 1; i < max; i++) if (Math.abs(re[i]) > Math.abs(re[at])) at = i;
    let sum = 0;
    for (let i = 0; i < max; i++) sum += re[i] ** 2;
    const sharp = Math.abs(re[at]) / Math.sqrt(sum / max);
    // Trust a clear match, or a fair one found twice in a row.
    const again = this.last != null && Math.abs(this.last - at) <= 2;
    this.last = sharp > 7 ? at : null;
    return { heard: true, lag: at * DECIMATE, sure: sharp > 14 || (sharp > 7 && again), sharp };
  }
}
