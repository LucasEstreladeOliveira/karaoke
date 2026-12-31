// Whisper's line times ↔ the times the lyrics came with.
//
// When a chorus repeats, Whisper may skip one and the lyrics are matched to the wrong repeat, or
// several lines get squeezed into a second. Lyrics found online were usually timed by a person, to
// the same recording give or take a constant shift. Where the two disagree, each line takes the
// time that fits the singing better, keeping the lines in order.

import { lineWords, normalize, similarity } from './align.mjs';

const AGREE = 1.5;      // seconds: closer than this, Whisper's (more precise) time stays
const NEED = 0.06;      // seconds of singing per letter, at the least
const BIN = 0.5;
const LEAN = 0.7;        // the old time wins a near tie
const TURN = 0.3;        // changing sides costs: wrong matches come in runs

const median = (a) => [...a].sort((x, y) => x - y)[a.length >> 1];
const needs = (l) => Math.min(4, Math.max(0.5, l.text.length * NEED));

/** The shift most lines agree on, or null when the old times are no guide to this recording. */
export function commonShift(lines) {
  const d = lines.filter((l) => l.text && l.time != null && l.old != null).map((l) => l.time - l.old);
  if (d.length < 6) return null;
  const near = (c) => d.filter((x) => Math.abs(x - c) <= BIN);
  const best = d.map(near).sort((a, b) => b.length - a.length)[0];
  return best.length >= Math.max(5, d.length * 0.3) ? median(best) : null;
}

function sung(parts, a, b) {
  let s = 0;
  for (const p of parts) s += Math.max(0, Math.min(p.end, b) - Math.max(p.start, a));
  return b > a ? s / (b - a) : 0;
}

/** How well a line starting at t fits the singing: sung through, and starting with a phrase. */
function fits(parts, l, t) {
  const starts = parts.some((p, i) => Math.abs(p.start - t) <= 0.4 && (!i || p.start - parts[i - 1].end >= 0.3));
  return sung(parts, t, t + needs(l)) + (starts ? 0.5 : 0);
}

/** The timed lines, how far each is from its old time (moved by the shift), and that old time. */
function compare(lines, shift) {
  const L = lines.filter((l) => l.text && l.time != null);
  const off = L.map((l) => (l.old == null ? null : l.time - l.old - shift));
  const around = (i) => {
    const near = [];
    for (let k = 1; k < 12 && near.length < 6; k++) for (const j of [i - k, i + k]) if (off[j] != null && Math.abs(off[j]) <= AGREE) near.push(off[j]);
    return near.length ? median(near) : 0;
  };
  return { L, off, oldTime: (i) => L[i].old + shift + around(i) };
}

/**
 * Listen to a short clip at both times of every disputed line. `clips(starts)` transcribes the
 * CLIP seconds from each start → texts. Returns the `heardAt` for settle().
 */
export const CLIP = 8;
export async function listenAgain(lines, clips) {
  const shift = commonShift(lines);
  if (shift == null) return null;
  const { L, off, oldTime } = compare(lines, shift);
  const key = (t) => Math.max(0, t - 1.2).toFixed(1);
  const want = new Set();
  L.forEach((l, i) => { if (off[i] != null && Math.abs(off[i]) > AGREE && oldTime(i) >= 0) want.add(key(l.time)).add(key(oldTime(i))); });
  const starts = [...want];
  if (!starts.length) return null;
  const texts = await clips(starts.map(Number));
  const said = new Map(starts.map((s, i) => [s, lineWords(texts[i] || '').map(normalize).filter(Boolean)]));
  return (l, t) => {
    const heard = said.get(key(t)), words = lineWords(l.text).map(normalize).filter(Boolean);
    if (!heard || !words.length) return null;
    return words.filter((w) => heard.some((h) => similarity(w, h) >= 0.75)).length / words.length;
  };
}

/**
 * Settle the lines where the two times disagree. `parts` are the sung stretches (voice.mjs);
 * `heardAt(line, time)` says how much of the line is heard there (0..1), if known (listenAgain).
 * Changes `lines` ({ text, time, old, words, source }); returns how many went to the old time.
 */
export function settle(lines, parts, heardAt = null) {
  const shift = commonShift(lines);
  if (shift == null || !parts.length) return 0;
  const { L, off, oldTime } = compare(lines, shift);
  // Each line's possible times, with a score.
  const options = L.map((l, i) => {
    const mine = { t: l.time, old: false, score: fits(parts, l, l.time) };
    if (off[i] == null || Math.abs(off[i]) <= AGREE) return [{ ...mine, score: mine.score + 1 }];
    // The recordings may really differ by a little in one part: several lines in a row say so.
    const same = [-3, -2, -1, 1, 2, 3].filter((k) => off[i + k] != null && Math.abs(off[i + k] - off[i]) <= 0.5).length;
    if (Math.abs(off[i]) < 4 && same >= 3) mine.score += 0.5;
    const t = oldTime(i);
    if (t < 0) return [mine];
    const said = heardAt?.(l, l.time), saidOld = heardAt?.(l, t);
    if (said != null && saidOld != null) mine.score += 2.5 * (said - saidOld);
    return [mine, { t, old: true, score: fits(parts, l, t) + LEAN }];
  });
  // The best choice in order; lines squeezed together or out of order cost.
  const step = (a, b, l) => {
    const gap = b.t - a.t;
    return gap < 0.2 ? -6 : gap < needs(l) * 0.4 ? -1 : 0;
  };
  const best = options.map((o) => o.map((x) => ({ total: x.score, from: 0 })));
  for (let i = 1; i < L.length; i++) options[i].forEach((o, k) => {
    const c = options[i - 1].map((p, j) => best[i - 1][j].total + step(p, o, L[i - 1]) - (p.old !== o.old ? TURN : 0));
    const from = c.indexOf(Math.max(...c));
    best[i][k] = { total: c[from] + o.score, from };
  });
  let k = L.length ? best.at(-1).map((b) => b.total).reduce((m, v, i, a) => (v > a[m] ? i : m), 0) : 0;
  const pick = [];
  for (let i = L.length - 1; i >= 0; i--) { pick[i] = options[i][k]; k = best[i][k].from; }
  let n = 0;
  pick.forEach((o, i) => {
    if (!o.old) return;
    const l = L[i], end = Math.min(i < L.length - 1 ? pick[i + 1].t - 0.05 : Infinity, o.t + needs(l) * 1.3);
    l.time = o.t;
    l.source = 'kept';
    const chars = (l.words || []).reduce((s, w) => s + w.text.length + 1, 0);
    let acc = 0;
    for (const w of l.words || []) { w.time = o.t + (acc / chars) * Math.max(0.3, end - o.t); delete w.end; acc += w.text.length + 1; }
    n++;
  });
  // Words of an earlier line may now run past the start of the next.
  L.forEach((l, i) => { const next = L[i + 1]?.time; if (next != null) for (const w of l.words || []) if (w.time != null && w.time > next - 0.02) w.time = Math.max(l.time, next - 0.02); });
  return n;
}
