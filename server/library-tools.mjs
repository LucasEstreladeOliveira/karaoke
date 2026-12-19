// Library rules shared by the server and the tests: what counts as the same song, which copy of a
// duplicate to keep, and when changed lyrics deserve a new automatic sync.

import { parseLrc } from '../web/js/lrc.js';

/** Title or artist reduced to letters and digits, without accents or case: "Se..." → "se". */
export function normName(s) {
  return String(s || '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** Same song by name: same title, and the same artist unless one of them has none. */
export function sameName(a, b) {
  const ta = normName(a.title), tb = normName(b.title);
  if (!ta || ta !== tb || ta === 'untitled' || /^track \d+$/.test(ta)) return false;
  const aa = normName(a.artist), ab = normName(b.artist);
  return !aa || !ab || aa === ab;
}

/** The sung words of some lyrics, without timestamps or tags. */
export function lyricWords(lrc) {
  return parseLrc(lrc || '', { keepUnsynced: true }).lines
    .map((l) => l.text).join(' ')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().match(/[a-z0-9']+/g) || [];
}

/** How much two lyrics share, 0…1 (word counts compared as bags). */
export function lyricSimilarity(a, b) {
  const wa = lyricWords(a), wb = lyricWords(b);
  if (!wa.length || !wb.length) return wa.length === wb.length ? 1 : 0;
  const count = new Map();
  for (const w of wa) count.set(w, (count.get(w) || 0) + 1);
  let common = 0;
  for (const w of wb) { const n = count.get(w); if (n) { common++; count.set(w, n - 1); } }
  return common / Math.max(wa.length, wb.length);
}

/**
 * Should saving `next` over `prev` start an automatic sync? Yes when lyrics were added or swapped
 * for different ones; no for timing edits and small corrections, so manual work is not redone.
 */
export function wantsAutoSync(prev, next) {
  if (lyricWords(next).length < 4) return false;
  if (!lyricWords(prev).length) return true;
  return lyricSimilarity(prev, next) < 0.8;
}

/** Higher is more worth keeping. */
export function keepScore(s) {
  let n = 0;
  if (s.lyricsState === 'synced') n += 4; else if (s.lyricsState === 'plain') n += 2;
  if (s.wordTimed) n += 1;
  if (s.stems?.state === 'done') n += 3;
  if (s.bestScore) n += 2;
  if (s.hasMelody) n += 1;
  return n;
}

/**
 * Group duplicate songs. `songs` carry {id, title, artist, size, createdAt, lyricsState, …};
 * `sameAudio(a, b)` compares the audio files (only asked for files of equal size).
 * Returns [{ keep, drop: [...] }] with the most complete (then oldest) copy kept.
 */
export function duplicateGroups(songs, sameAudio) {
  const parent = songs.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < songs.length; i++) {
    for (let j = i + 1; j < songs.length; j++) {
      const a = songs[i], b = songs[j];
      // A karaoke version and the original recording of a song are different songs.
      if ((a.kind || 'song') !== (b.kind || 'song')) continue;
      if (sameName(a, b) || (a.size && a.size === b.size && sameAudio(a, b))) parent[find(j)] = find(i);
    }
  }
  const groups = new Map();
  songs.forEach((s, i) => { const r = find(i); groups.set(r, [...(groups.get(r) || []), s]); });
  return [...groups.values()].filter((g) => g.length > 1).map((g) => {
    const sorted = [...g].sort((a, b) => keepScore(b) - keepScore(a) || String(a.createdAt).localeCompare(String(b.createdAt)));
    return { keep: sorted[0], drop: sorted.slice(1) };
  });
}
