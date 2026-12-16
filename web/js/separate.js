// Vocal separation without Demucs, done once when a song loads.
//
// Per frequency bin and moment (STFT), the lead vocal is what sits in the centre of the stereo
// mix (left and right equal in level and phase), within the voice band, and is sustained in time
// (harmonic) rather than a short hit spread across frequencies (drums). Each bin gets a soft mask
// from those three tests; the masked centre is the vocal estimate and everything else is the
// instrumental. instrumental + vocals adds back up to the original exactly.

const SHARP = 6;    // how strictly "centre" is judged: (similarity)^SHARP
const MED = 4;      // median half-width for the harmonic / percussive split (frames, bins)

function makeFft(n) {
  const levels = Math.log2(n);
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    for (let b = 0; b < levels; b++) r |= ((i >> b) & 1) << (levels - 1 - b);
    rev[i] = r;
  }
  const cos = new Float64Array(n / 2), sin = new Float64Array(n / 2);
  for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = Math.sin(2 * Math.PI * i / n); }
  /** In-place complex FFT; inverse when inv (unscaled). */
  return (re, im, inv) => {
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
    }
    const sgn = inv ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const wr = cos[k], wi = sgn * sin[k];
          const a = i + j, b = a + half;
          const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
          re[b] = re[a] - xr; im[b] = im[a] - xi;
          re[a] += xr; im[a] += xi;
        }
      }
    }
  };
}

function median9(v) {
  // Insertion sort of up to 9 values; returns the middle.
  for (let i = 1; i < v.length; i++) {
    const x = v[i];
    let j = i - 1;
    while (j >= 0 && v[j] > x) { v[j + 1] = v[j]; j--; }
    v[j + 1] = x;
  }
  return v[v.length >> 1];
}

/**
 * Split stereo audio into instrumental (stereo) and vocals (stereo, original minus instrumental).
 * L and R are overwritten with the vocals. Returns { instL, instR }.
 */
export function separate(L, R, rate, onProgress) {
  const N = rate > 32000 ? 4096 : 2048, H = N / 4, K = N / 2 + 1;
  const len = L.length;
  const fft = makeFft(N);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = Math.sqrt(0.5 - 0.5 * Math.cos(2 * Math.PI * i / N)); // sqrt-Hann, both ends
  const norm = 1 / (N * 2); // inverse FFT scale; Hann² at 75% overlap sums to 2

  // Voice band with soft edges; bass, kick and the very top stay in the music.
  const band = new Float32Array(K);
  const ramp = (f, a, b) => Math.max(0, Math.min(1, (f - a) / (b - a)));
  for (let k = 0; k < K; k++) {
    const f = k * rate / N;
    band[k] = ramp(f, 90, 160) * (1 - ramp(f, 8000, 12000));
  }
  let kLo = 0; while (kLo < K && band[kLo] === 0) kLo++;
  let kHi = K - 1; while (kHi > 0 && band[kHi] === 0) kHi--;

  const frames = Math.ceil((len + N) / H);
  const SLOTS = 2 * MED + 1;
  const ring = Array.from({ length: SLOTS }, () => ({
    lr: new Float32Array(K), li: new Float32Array(K), rr: new Float32Array(K), ri: new Float32Array(K),
    c: new Float32Array(K), // centre-mask × |mid|: the candidate vocal magnitude
  }));
  const re = new Float64Array(N), im = new Float64Array(N);
  const instL = new Float32Array(len), instR = new Float32Array(len);
  const tv = new Float32Array(SLOTS), fv = new Float32Array(2 * MED + 1);

  const analyse = (f) => {
    const slot = ring[((f % SLOTS) + SLOTS) % SLOTS];
    const start = f * H - N;
    // Left in the real part, right in the imaginary part: one FFT for both channels.
    for (let i = 0; i < N; i++) {
      const p = start + i;
      const inside = p >= 0 && p < len;
      re[i] = inside ? L[p] * win[i] : 0;
      im[i] = inside ? R[p] * win[i] : 0;
    }
    fft(re, im, false);
    for (let k = 0; k < K; k++) {
      const m = (N - k) % N;
      const lr = 0.5 * (re[k] + re[m]), li = 0.5 * (im[k] - im[m]);
      const rr = 0.5 * (im[k] + im[m]), ri = -0.5 * (re[k] - re[m]);
      slot.lr[k] = lr; slot.li[k] = li; slot.rr[k] = rr; slot.ri[k] = ri;
      if (band[k] === 0) { slot.c[k] = 0; continue; }
      const pl = lr * lr + li * li, pr = rr * rr + ri * ri;
      const sim = Math.max(0, 2 * (lr * rr + li * ri) / (pl + pr + 1e-12));
      const mr = 0.5 * (lr + rr), mi = 0.5 * (li + ri);
      slot.c[k] = band[k] * sim ** SHARP * Math.sqrt(mr * mr + mi * mi);
    }
  };

  const synth = (f) => {
    const slot = ring[((f % SLOTS) + SLOTS) % SLOTS];
    re.fill(0); im.fill(0);
    for (let k = 0; k < K; k++) {
      let lr = slot.lr[k], li = slot.li[k], rr = slot.rr[k], ri = slot.ri[k];
      if (k >= kLo && k <= kHi && slot.c[k] > 0) {
        // Harmonic (median over time) vs percussive (median over frequency) centre energy.
        for (let s = 0; s < SLOTS; s++) tv[s] = ring[s].c[k];
        const h = median9(tv);
        let n = 0;
        for (let j = k - MED; j <= k + MED; j++) fv[n++] = j >= 0 && j < K ? slot.c[j] : 0;
        const p = median9(fv);
        const mr = 0.5 * (lr + rr), mi = 0.5 * (li + ri);
        const mag = Math.sqrt(mr * mr + mi * mi) + 1e-12;
        // Vocal share of this bin: centre share × harmonic share.
        const g = (slot.c[k] / mag) * (h * h / (h * h + p * p + 1e-12));
        lr -= g * mr; li -= g * mi; rr -= g * mr; ri -= g * mi;
      }
      // Pack instrumental L + i·R spectra into one inverse FFT (both signals are real).
      re[k] = lr - ri; im[k] = li + rr;
      if (k > 0 && k < N / 2) { re[N - k] = lr + ri; im[N - k] = -li + rr; }
    }
    fft(re, im, true);
    const start = f * H - N;
    for (let i = 0; i < N; i++) {
      const p = start + i;
      if (p < 0 || p >= len) continue;
      instL[p] += re[i] * win[i] * norm;
      instR[p] += im[i] * win[i] * norm;
    }
  };

  for (let f = 0; f < MED; f++) analyse(f);
  for (let f = 0; f < frames; f++) {
    if (f + MED < frames) analyse(f + MED);
    else ring[(f + MED) % SLOTS].c.fill(0);
    synth(f);
    if (onProgress && f % 500 === 0) onProgress(f / frames);
  }
  for (let i = 0; i < len; i++) { L[i] -= instL[i]; R[i] -= instR[i]; }
  return { instL, instR };
}
