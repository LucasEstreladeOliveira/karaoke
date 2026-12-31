// Several Whisper transcripts of one song → one, with the gaps of the best filled from the others.

import { syncLines } from './align.mjs';
import { silentLines } from './voice.mjs';

/** How many lines a transcript places by what was sung, not counting those placed in silence. */
export function recognised(lines, words, parts = []) {
  const hit = syncLines(lines, words).lines.filter((l) => l.source === 'whisper');
  return hit.length - (parts.length ? silentLines(hit, parts) : 0);
}

/** Stretches of time in which no line was recognised: [[from, to]]. */
function gaps(lines, words) {
  const out = [];
  let from = 0, open = false;
  for (const l of syncLines(lines, words).lines.filter((x) => x.text)) {
    if (l.source !== 'whisper') { open = true; continue; }
    if (open) out.push([from, l.time - 0.05]);
    open = false;
    from = Math.max(l.time, ...(l.words || []).map((w) => w.time ?? 0)) + 0.05;
  }
  if (open) out.push([from, Infinity]);
  return out.filter(([a, b]) => b > a);
}

/**
 * The best transcript, where each gap takes the words another one heard there if that
 * recognises more lines.
 */
export function mergeTries(lines, tries, parts = []) {
  const ranked = tries.map((words) => ({ words, n: recognised(lines, words, parts) })).sort((a, b) => b.n - a.n);
  let { words: best, n } = ranked[0] || { words: [], n: 0 };
  for (const other of ranked.slice(1)) {
    for (const [a, b] of gaps(lines, best)) {
      const inside = (w) => w.start >= a && w.start < b;
      const next = [...best.filter((w) => !inside(w)), ...other.words.filter(inside)].sort((x, y) => x.start - y.start);
      const m = recognised(lines, next, parts);
      if (m > n) { best = next; n = m; }
    }
  }
  return best;
}
