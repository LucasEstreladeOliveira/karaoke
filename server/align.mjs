// Time a karaoke track against the original recording, so lyrics timed to the original (LRCLIB,
// or a song already in the library) land right on the karaoke version.
//
// Karaoke versions are often re-recordings: a different intro, a slightly different tempo, a
// different ending. Both recordings share the harmony, though, so each is described as a chroma
// sequence (energy per pitch class, 10 frames a second) and dynamic time warping finds the path
// that best matches them. The path gives, for each moment of the
// original, the moment of the karaoke track; it is smoothed (median over ±10 s) so short
// mismatches (a different fill, a solo) can't throw single lines off.
// Needs ffmpeg to decode.

import { spawn } from 'node:child_process';

const RATE = 11025;
const N = 4096;          // FFT size (~370 ms)
const HOP = 1102;        // ~10 frames a second
export const FRAME = HOP / RATE;
const STEP_COST = 0.1;   // penalty for stretching one side (a step that is not diagonal)
const SMOOTH = 100;      // frames each side for the median (±10 s)
const FREE_START = Math.round(30 / FRAME); // either recording may start up to 30 s into the other
const SKIP_COST = 0.2;   // per frame skipped at the start: worse than a match, better than a hold

/** Decode any audio file to mono float32 (at RATE unless told) with ffmpeg. */
export function decodeMono(file, rate = RATE) {
  return new Promise((resolve, reject) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(rate), '-f', 'f32le', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    let err = '';
    p.stdout.on('data', (c) => chunks.push(c));
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', reject);
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffmpeg could not decode ${file}: ${err.trim().split('\n').pop()}`));
      const b = Buffer.concat(chunks);
      resolve(new Float32Array(b.buffer, b.byteOffset, Math.floor(b.length / 4)));
    });
  });
}

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a), half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < half; j++) {
        const p = i + j, q = p + half;
        const xr = re[q] * cr - im[q] * ci, xi = re[q] * ci + im[q] * cr;
        re[q] = re[p] - xr; im[q] = im[p] - xi;
        re[p] += xr; im[p] += xi;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

/** Unit-length 12-bin chroma vectors, one per frame (flat Float32Array, 12 per frame). */
export function chroma(x) {
  const frames = Math.max(0, Math.floor((x.length - N) / HOP));
  const out = new Float32Array(frames * 12);
  const win = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
  const pc = new Int8Array(N / 2).fill(-1);
  for (let k = 1; k < N / 2; k++) {
    const f = k * RATE / N;
    if (f >= 60 && f <= 2500) pc[k] = ((Math.round(12 * Math.log2(f / 440)) % 12) + 12) % 12;
  }
  const re = new Float64Array(N), im = new Float64Array(N), c = new Float64Array(12);
  for (let f = 0; f < frames; f++) {
    for (let i = 0; i < N; i++) { re[i] = x[f * HOP + i] * win[i]; im[i] = 0; }
    fft(re, im);
    c.fill(0);
    for (let k = 1; k < N / 2; k++) if (pc[k] >= 0) c[pc[k]] += Math.sqrt(re[k] * re[k] + im[k] * im[k]);
    let s = 0;
    for (let k = 0; k < 12; k++) s += c[k] * c[k];
    s = Math.sqrt(s);
    // Silence gets a flat vector: equally (un)like everything.
    for (let k = 0; k < 12; k++) out[f * 12 + k] = s > 1e-6 ? c[k] / s : 1 / Math.sqrt(12);
  }
  return out;
}

/**
 * Align chroma sequences A (original) and B (karaoke). Returns
 * { map: Float32Array (for each frame of A, the matching frame of B, smoothed),
 *   cost: mean match cost on the path, baseline: mean cost of unrelated frames }.
 */
export function align(A, B) {
  const n = A.length / 12, m = B.length / 12;
  if (n < 50 || m < 50) throw new Error('too short to align');
  const dist = (i, j) => {
    let s = 0;
    for (let k = 0; k < 12; k++) s += A[i * 12 + k] * B[j * 12 + k];
    return 1 - s;
  };
  // Accumulated cost, two rows at a time; the step taken is kept for the way back (1 byte each).
  // The start is loose: the path may begin up to FREE_START into either recording (a longer
  // intro on one side), each skipped frame costing SKIP_COST. Inside, a stretch on one side is
  // absorbed by steps that hold the other, each costing STEP_COST on top of the mismatch.
  // The end is open: a karaoke version often stops early (a chorus left out, an early fade), so
  // the path may end anywhere in the last half of either recording's final frame row or column,
  // where its cost per step is lowest.
  const steps = new Uint8Array(n * m); // 1 diagonal, 2 from i-1 (B held), 3 from j-1 (A held)
  let prev = new Float64Array(m), cur = new Float64Array(m);
  const lastCol = new Float64Array(n);
  let lastRow = null;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      const c = dist(i, j);
      if (i === 0 && j === 0) { cur[0] = c; continue; }
      const d = i > 0 && j > 0 ? prev[j - 1] : Infinity;
      const u = i > 0 ? prev[j] + STEP_COST : Infinity;
      const l = j > 0 ? cur[j - 1] + STEP_COST : Infinity;
      // Or start here, skipping the first frames of one recording (a longer intro, a count-in).
      const s = (i === 0 && j < FREE_START) || (j === 0 && i < FREE_START) ? (i + j) * SKIP_COST : Infinity;
      if (s < d && s < u && s < l) { cur[j] = c + s; steps[i * m + j] = 0; }
      else if (d <= u && d <= l) { cur[j] = c + d; steps[i * m + j] = 1; }
      else if (u <= l) { cur[j] = c + u; steps[i * m + j] = 2; }
      else { cur[j] = c + l; steps[i * m + j] = 3; }
    }
    lastCol[i] = cur[m - 1];
    if (i === n - 1) lastRow = Float64Array.from(cur);
    [prev, cur] = [cur, prev];
  }
  // Per step, a path from (0,0) to (i,j) has about i + j + 1 cells (diagonals count once each
  // way, holds once): normalise by that, so shorter paths aren't favoured just for being short.
  let endI = n - 1, endJ = m - 1, best = lastRow[m - 1] / (n + m - 1);
  for (let j = Math.floor(m / 2); j < m - 1; j++) {
    const v = lastRow[j] / (n + j);
    if (v < best) { best = v; endI = n - 1; endJ = j; }
  }
  for (let i = Math.floor(n / 2); i < n - 1; i++) {
    const v = lastCol[i] / (i + m);
    if (v < best) { best = v; endI = i; endJ = m - 1; }
  }
  const map = new Float32Array(n).fill(NaN);
  let i = endI, j = endJ, len = 0, total = 0;
  for (;;) {
    if (Number.isNaN(map[i])) map[i] = j;
    total += dist(i, j);
    len++;
    const s = steps[i * m + j];
    if ((i === 0 && j === 0) || s === 0) break;
    if (s === 1) { i--; j--; } else if (s === 2) i--; else j--;
  }

  // Before the path's start (the original's intro, missing from the karaoke version), the first
  // shift holds.
  const startI = map.findIndex((v) => !Number.isNaN(v));
  for (let k = 0; k < startI; k++) map[k] = map[startI] - (startI - k);
  // Smooth the shift (B frame − A frame) with a running median, then rebuild the map. Past the
  // matched part (the karaoke version stopped early), the last shift carries on.
  const shift = Float32Array.from(map, (v, k) => v - k);
  const smooth = new Float32Array(n);
  const win = [];
  for (let k = 0; k < n; k++) {
    if (k > endI) { smooth[k] = smooth[endI]; continue; }
    const a = Math.max(0, k - SMOOTH), b = Math.min(endI + 1, k + SMOOTH + 1);
    win.length = 0;
    for (let q = a; q < b; q += 5) win.push(shift[q]);
    win.sort((x, y) => x - y);
    smooth[k] = win[win.length >> 1];
  }
  const out = Float32Array.from(smooth, (s, k) => Math.max(0, k <= endI ? Math.min(m - 1, k + s) : k + s));

  // How good is this match? Compare with frames paired at random.
  let base = 0;
  const R = 4000;
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  for (let r = 0; r < R; r++) base += dist(Math.floor(rnd() * n), Math.floor(rnd() * m));
  return { map: out, cost: total / len, baseline: base / R, matched: endI + 1 };
}

/**
 * Is this the same song? A karaoke version of it is shifted by a few seconds and at most a few
 * percent faster or slower, so the shift grows in a straight line; a different song makes the
 * path wander. Trusted when the shift fits a line closely, with a tempo within ±8%, and the path
 * matches clearly better than unrelated music would.
 */
export function judge(map, cost, baseline, matched = map.length) {
  const n = Math.min(map.length, matched); // only the part of the original that was matched
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (let k = 0; k < n; k++) {
    const x = k * FRAME, y = (map[k] - k) * FRAME;
    sx += x; sy += y; sxx += x * x; sxy += x * y;
  }
  const slope = (n * sxy - sx * sy) / (n * sxx - sx * sx || 1);
  const icept = (sy - slope * sx) / n;
  let r = 0;
  for (let k = 0; k < n; k++) r += ((map[k] - k) * FRAME - (icept + slope * k * FRAME)) ** 2;
  const residual = Math.sqrt(r / n);
  return { slope, residual, trusted: Math.abs(slope) < 0.08 && residual < 2 && cost < baseline * 0.85 };
}

/**
 * The inverse of a warp: for a time in the karaoke track, the time in the original (of length
 * `duration` seconds). Built on the warp's frames; where the warp holds still, the earliest.
 */
export function invertWarp(warp, duration) {
  const n = Math.max(2, Math.ceil(duration / FRAME) + 1);
  const at = new Float64Array(n);
  let last = -Infinity;
  for (let k = 0; k < n; k++) { last = Math.max(last, warp(k * FRAME)); at[k] = last; }
  return (u) => {
    if (u <= at[0]) return Math.max(0, u - at[0]);
    if (u >= at[n - 1]) return (n - 1) * FRAME + (u - at[n - 1]);
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (at[mid] < u) lo = mid; else hi = mid; }
    const span = at[hi] - at[lo];
    return (lo + (span > 0 ? (u - at[lo]) / span : 0)) * FRAME;
  };
}

/** Time in the karaoke track for time t (seconds) in the original. */
export function warpTime(map, t) {
  const f = t / FRAME;
  const k = Math.max(0, Math.min(map.length - 1, Math.floor(f)));
  const next = Math.min(map.length - 1, k + 1);
  const frac = Math.max(0, Math.min(1, f - k));
  // Past the end of the original: keep the last shift.
  const over = Math.max(0, f - (map.length - 1));
  return (map[k] + (map[next] - map[k]) * frac + over) * FRAME;
}

/**
 * A melody extracted from the original ({ hop, f0: [midi or 0 per frame] }) moved onto the
 * karaoke track's timeline: frame k of the result is what the original sang at the moment that
 * warp() maps onto k·hop. Silent where the karaoke track has nothing of the original.
 */
export function warpMelody(m, warp, duration) {
  const { hop, f0 } = m;
  const n = f0.length;
  const at = new Float64Array(n); // karaoke time of each original frame, never going back
  let last = -Infinity;
  for (let i = 0; i < n; i++) { last = Math.max(last, warp(i * hop)); at[i] = last; }
  const frames = Math.ceil(duration / hop);
  const out = new Array(frames).fill(0);
  let i = 0;
  for (let k = 0; k < frames; k++) {
    const t = k * hop;
    while (i < n - 1 && at[i + 1] <= t) i++;
    if (at[i] > t + hop || (i === n - 1 && t - at[i] > hop)) continue; // outside the original
    const j = i < n - 1 && t - at[i] > at[i + 1] - t ? i + 1 : i;
    out[k] = f0[j];
  }
  return { ...m, f0: out, warped: true };
}

const STAMP = /([[<])(\d+):(\d+(?:\.\d+)?)([\]>])/g;

/** Move every [mm:ss.xx] and <mm:ss.xx> stamp of an LRC through fn(seconds) → seconds. */
export function warpLrc(lrc, fn) {
  return lrc.replace(STAMP, (all, open, mm, ss, close) => {
    if (open === '[' && close !== ']') return all;
    if (open === '<' && close !== '>') return all;
    const t = Math.max(0, fn(Number(mm) * 60 + Number(ss)));
    const m = Math.floor(t / 60), s = t - m * 60;
    return `${open}${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}${close}`;
  });
}

/**
 * Align two audio files: { warp(t), trusted, tempo, residual, cost, baseline, shift (median, s), spread }.
 * Throws when decoding fails.
 */
export async function alignFiles(originalFile, karaokeFile) {
  const [a, b] = await Promise.all([decodeMono(originalFile), decodeMono(karaokeFile)]);
  const r = align(chroma(a), chroma(b));
  const shifts = Array.from(r.map.subarray(0, r.matched), (v, k) => (v - k) * FRAME).sort((x, y) => x - y);
  const j = judge(r.map, r.cost, r.baseline, r.matched);
  const warp = (t) => warpTime(r.map, t);
  return {
    duration: b.length / RATE, // of the karaoke track
    originalDuration: a.length / RATE,
    matchedUntil: r.matched * FRAME, // of the original: the karaoke version may stop early
    warp,
    unwarp: invertWarp(warp, a.length / RATE),
    trusted: j.trusted,
    tempo: 1 + j.slope,
    residual: j.residual,
    cost: r.cost,
    baseline: r.baseline,
    shift: shifts[shifts.length >> 1],
    spread: shifts[Math.floor(shifts.length * 0.95)] - shifts[Math.floor(shifts.length * 0.05)],
  };
}
