// Duets: who sings each line, and the reference each singer is scored against.
//
// The marks are one character per sung line, saved in the song's meta.json ("duet": "AAB+"), so
// lyrics.lrc stays a standard LRC file: A the first singer, B the second, + both. They follow the
// order the lines are sung in; lines without a time yet come last.

import { gateMelody } from './pitch.js';
import { pitchlessRef } from './score.js';
import { lineEnd } from './stage.js';

const STANZA_GAP = 4;   // seconds of silence that end a verse, when no blank line does
const LONG_VERSE = 8;   // a verse longer than this is shared out in fours

/** Indexes of the lines with words, in singing order. */
export function sungOrder(lines) {
  const at = (i) => lines[i].time ?? Infinity;
  return lines.map((_, i) => i).filter((i) => lines[i].text).sort((a, b) => (at(a) === at(b) ? a - b : at(a) - at(b)));
}

/** Marks as saved → one per line (null for blank lines), or null if they don't fit these lyrics. */
export function readMarks(saved, lines) {
  const order = sungOrder(lines);
  if (typeof saved !== 'string' || !order.length || saved.length !== order.length || !/^[AB+]+$/.test(saved)) return null;
  const marks = lines.map(() => null);
  order.forEach((i, k) => { marks[i] = saved[k]; });
  return marks;
}

/** One mark per line → the saved form. Unmarked lines are for both; no marks at all is null. */
export function writeMarks(marks, lines) {
  const order = sungOrder(lines);
  if (!order.some((i) => marks[i])) return null;
  return order.map((i) => marks[i] || '+').join('');
}

/** Carry marks over to edited lyrics: unchanged lines at both ends, and edits line for line. */
export function moveMarks(marks, before, after) {
  const same = (i, j) => before[i].text === after[j].text;
  let a = 0;
  while (a < before.length && a < after.length && same(a, a)) a++;
  let z = 0;
  while (z < before.length - a && z < after.length - a && same(before.length - 1 - z, after.length - 1 - z)) z++;
  const oldMid = before.length - a - z, newMid = after.length - a - z;
  return after.map((l, j) => {
    if (!l.text) return null;
    if (j < a) return marks[j] ?? null;
    if (j >= after.length - z) return marks[before.length - (after.length - j)] ?? null;
    if (oldMid === newMid) return marks[j] ?? null;
    for (let i = a; i < a + oldMid; i++) if (same(i, j)) return marks[i] ?? null;
    return null;
  });
}

const norm = (s) => s.normalize('NFD').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** A split for songs without marks: verses take turns, everyone sings the chorus. */
export function quickSplit(lines) {
  const order = sungOrder(lines);
  const marks = lines.map(() => null);
  if (!order.length) return marks;

  // Verses end at a blank line or a pause.
  const verses = [[]];
  order.forEach((i, k) => {
    const p = order[k - 1];
    if (k) {
      const blank = i > p && lines.slice(p + 1, i).some((l) => !l.text);
      const pause = lines[i].time != null && lines[p].time != null && lines[i].time - lineEnd(lines, p) >= STANZA_GAP;
      if (blank || pause) verses.push([]);
    }
    verses.at(-1).push(i);
  });

  // The chorus is what comes back: lines whose words are sung again later or earlier.
  const count = new Map();
  for (const i of order) count.set(norm(lines[i].text), (count.get(norm(lines[i].text)) ?? 0) + 1);
  const repeated = (i) => count.get(norm(lines[i].text)) > 1;
  const blocks = [];
  for (const v of verses) {
    if (v.length <= LONG_VERSE) { blocks.push({ lines: v, both: v.length > 1 && v.filter(repeated).length * 2 > v.length }); continue; }
    // No breaks to go by: two or more repeated lines in a row are the chorus.
    let run = [];
    const flush = (both) => {
      if (both) blocks.push({ lines: run, both });
      else for (let k = 0; k < run.length; k += 4) blocks.push({ lines: run.slice(k, k + 4), both });
      run = [];
    };
    v.forEach((i, k) => {
      const rep = repeated(i) && ((k > 0 && repeated(v[k - 1])) || (k + 1 < v.length && repeated(v[k + 1])));
      if (run.length && rep !== run.rep) flush(run.rep);
      run.push(i);
      run.rep = rep;
    });
    if (run.length) flush(run.rep);
  }

  let turn = 0;
  for (const b of blocks) {
    const who = b.both ? '+' : 'AB'[turn++ % 2];
    for (const i of b.lines) marks[i] = who;
  }
  // Fewer than two verses: nobody may be left out, so they take turns line by line instead.
  if (turn < 2) {
    const own = order.filter((i) => marks[i] !== '+');
    (own.length > 1 ? own : order).forEach((i, k) => { marks[i] = 'AB'[k % 2]; });
  }
  return marks;
}

/** Does singer k (0 or 1) sing a line with this mark? */
export const sings = (mark, k) => mark === '+' || mark === 'AB'[k];

/**
 * The melody singer k is scored on: their own lines and the shared ones. The other singer's lines
 * are silence, so not singing them costs nothing.
 * @param lines [{ start, end, part }] in audio time
 */
export function partMelody(f0, hop, lines, k) {
  const mine = lines.filter((l) => sings(l.part, k));
  if (!mine.length) return Array.from(f0, () => 0);
  const ref = gateMelody(f0, hop, mine);
  for (const l of lines) {
    if (sings(l.part, k)) continue;
    for (let i = Math.max(0, Math.floor(l.start / hop)); i < Math.min(ref.length, Math.ceil(l.end / hop)); i++) ref[i] = 0;
  }
  return ref;
}

/** The same for a song without a melody (see pitchlessRef). */
export const partPitchless = (lines, duration, hop, k) => pitchlessRef(lines.filter((l) => sings(l.part, k)), duration, hop);
