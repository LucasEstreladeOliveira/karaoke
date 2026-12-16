// Pitch detection (YIN) and reference-melody extraction.
// Pure functions: used by the page, the melody worker and the node tests.
// Same parameters as native/src/pitch.rs so both apps produce the same melody.json.

export const RATE = 16000;   // analysis sample rate
export const HOP = 0.02;     // seconds between frames
export const WINDOW = 512;   // YIN integration window (32 ms)
export const TAU_MIN = 16;   // 1000 Hz
export const TAU_MAX = 229;  // ~70 Hz
export const NEEDED = WINDOW + TAU_MAX; // samples per analysis
// Bump when extraction changes, so melodies saved by an older version are redone.
export const MELODY_ALGO = 2;
// Human singing range kept in a reference melody (MIDI 43 = G2, 84 = C6).
const VOICE_LO = 43, VOICE_HI = 84;

const midiFromHz = (f) => 69 + 12 * Math.log2(f / 440);

/** Linear resample with a box pre-filter (good enough for pitch tracking). */
export function resampleTo16k(input, rate) {
  if (rate === RATE) return Float32Array.from(input);
  const ratio = rate / RATE;
  const n = Math.floor(input.length / ratio);
  const out = new Float32Array(n);
  const box = Math.max(1, Math.floor(ratio));
  for (let i = 0; i < n; i++) {
    const pos = i * ratio;
    const k = Math.floor(pos);
    let acc = 0;
    for (let b = 0; b < box; b++) acc += input[Math.min(input.length - 1, k + b)];
    out[i] = acc / box;
  }
  return out;
}

/**
 * YIN pitch of buf[offset .. offset + NEEDED). Returns a MIDI note (fractional) or null when
 * the frame is too quiet or not clearly pitched.
 */
export function yin(buf, offset = 0, { threshold = 0.15, gate = 0.01 } = {}) {
  if (offset + NEEDED > buf.length) return null;
  let energy = 0;
  for (let j = 0; j < WINDOW; j++) { const x = buf[offset + j]; energy += x * x; }
  if (Math.sqrt(energy / WINDOW) < gate) return null;

  const d = new Float32Array(TAU_MAX + 1);
  for (let tau = 1; tau <= TAU_MAX; tau++) {
    let sum = 0;
    for (let j = 0; j < WINDOW; j++) {
      const diff = buf[offset + j] - buf[offset + j + tau];
      sum += diff * diff;
    }
    d[tau] = sum;
  }
  // Cumulative mean normalised difference.
  let running = 0;
  const c = new Float32Array(TAU_MAX + 1);
  c[0] = 1;
  for (let tau = 1; tau <= TAU_MAX; tau++) {
    running += d[tau];
    c[tau] = running > 0 ? (d[tau] * tau) / running : 1;
  }
  let tau = -1;
  for (let t = TAU_MIN; t <= TAU_MAX; t++) {
    if (c[t] < threshold) {
      while (t + 1 <= TAU_MAX && c[t + 1] < c[t]) t++;
      tau = t;
      break;
    }
  }
  if (tau < 0) return null;
  // Parabolic interpolation around the minimum.
  let better = tau;
  if (tau > 1 && tau < TAU_MAX) {
    const a = c[tau - 1], b = c[tau], g = c[tau + 1];
    const den = a - 2 * b + g;
    const shift = den !== 0 ? (a - g) / (2 * den) : 0;
    // A flat or noisy dip can throw the fit far off (even to infinity): trust it only nearby.
    if (Math.abs(shift) < 1) better = tau + shift;
  }
  const midi = midiFromHz(RATE / better);
  return Number.isFinite(midi) ? midi : null;
}

/**
 * Reference melody from a track. `channels` are Float32Arrays (1 or 2) at `rate`.
 * source "stems" = isolated vocals (accurate); "mix" = full song (rough estimate).
 * Returns { version, source, hop, f0 } with f0[i] = MIDI note or 0 when nobody sings.
 */
export function extractMelody(channels, rate, source = 'stems') {
  const len = channels[0].length;
  const mono = new Float32Array(len);
  for (const ch of channels) for (let i = 0; i < len; i++) mono[i] += ch[i] / channels.length;
  const x = resampleTo16k(mono, rate);
  const hop = Math.round(HOP * RATE);
  const frames = Math.floor(x.length / hop);
  // Mixes are noisier: demand a clearer pitch and more level. Browser-separated vocals carry some
  // music too, so their pitch is less clean: accept it more readily (short blips are cleaned up).
  const opts = { mix: { threshold: 0.1, gate: 0.02 }, split: { threshold: 0.2, gate: 0.008 } }[source] ?? { threshold: 0.15, gate: 0.01 };
  const raw = new Array(frames);
  for (let i = 0; i < frames; i++) {
    // Centre the analysis window on the frame time.
    const off = i * hop - (NEEDED >> 1);
    const m = off >= 0 ? yin(x, off, opts) : null;
    raw[i] = m != null && m >= VOICE_LO && m <= VOICE_HI ? m : null;
  }
  // Estimated vocals still carry drum hits: those are short, so demand longer notes (120 ms).
  const minRun = source === 'stems' ? 4 : 6;
  return { version: 1, algo: MELODY_ALGO, source, hop: HOP, f0: cleanMelody(raw, minRun).map((v) => (v == null ? 0 : Math.round(v * 100) / 100)) };
}

/**
 * Keep the melody only where lyrics are being sung. windows: [{ start, end }] in seconds.
 * Whatever pitch is found between lines (intros, solos, beats) is not the singer's melody.
 */
export function gateMelody(f0, hop, windows, { before = 0.3, after = 0.5 } = {}) {
  if (!windows.length) return f0;
  const keep = new Uint8Array(f0.length);
  for (const w of windows) {
    const a = Math.max(0, Math.floor((w.start - before) / hop));
    const b = Math.min(f0.length, Math.ceil((w.end + after) / hop));
    for (let i = a; i < b; i++) keep[i] = 1;
  }
  return Array.from(f0, (v, i) => (keep[i] ? v : 0));
}

/** Median-smooth, fix lone octave jumps and drop blips shorter than minRun frames (80 ms). */
export function cleanMelody(raw, minRun = 4) {
  const n = raw.length;
  const out = raw.slice();
  for (let i = 0; i < n; i++) {
    if (raw[i] == null) continue;
    const win = [];
    for (let k = i - 2; k <= i + 2; k++) if (k >= 0 && k < n && raw[k] != null) win.push(raw[k]);
    win.sort((a, b) => a - b);
    const med = win[win.length >> 1];
    let v = raw[i];
    if (Math.abs(v - med) > 9) v -= 12 * Math.round((v - med) / 12); // fix octave jumps
    out[i] = win.length >= 3 ? (v + med) / 2 : v;
  }
  let i = 0;
  while (i < n) {
    if (out[i] == null) { i++; continue; }
    let j = i;
    while (j < n && out[j] != null) j++;
    if (j - i < minRun) for (let k = i; k < j; k++) out[k] = null;
    i = j;
  }
  return out;
}

/** Group a melody into note bars for display: [{ start, end, note }] in seconds / MIDI. */
export function notesFromMelody(f0, hop = HOP) {
  const notes = [];
  let cur = null;
  for (let i = 0; i <= f0.length; i++) {
    const v = i < f0.length && f0[i] > 0 ? Math.round(f0[i]) : null;
    if (cur && v === cur.note) { cur.end = (i + 1) * hop; continue; }
    if (cur && (cur.end - cur.start) >= 0.06) notes.push(cur);
    cur = v == null ? null : { start: i * hop, end: (i + 1) * hop, note: v };
  }
  return notes;
}
