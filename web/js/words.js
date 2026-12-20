// Words: did the singer sing the right words? Compares a lyric line with what Whisper heard from
// the microphone. Accents, case and punctuation don't matter, and near misses count
// ("goiabera" for "goiabeira"), because recognising sung words is never exact.

export function normalize(w) {
  return String(w || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9']/g, '');
}

export function tokens(text) {
  return String(text || '').split(/[\s\-–—]+/).map(normalize).filter(Boolean);
}

/** 0..1, from edit distance; words of up to 2 letters must match exactly. */
export function similarity(a, b) {
  if (a === b) return 1;
  if (a.length <= 2 || b.length <= 2) return 0;
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[n] / Math.max(m, n);
}

const MATCH = 0.6;   // similarity needed for a word to count
const ENOUGH = 0.8;  // share of the line's words recognised for full credit (recognition is imperfect)

/**
 * How well `heard` matches the lyric `line`, in order (a fuzzy longest common subsequence).
 * Returns { credit 0..1, matched, total }.
 */
export function wordCredit(line, heard) {
  const a = tokens(line), b = tokens(heard);
  if (!a.length) return { credit: 0, matched: 0, total: 0 };
  const dp = Array.from({ length: a.length + 1 }, () => new Float32Array(b.length + 1));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const s = similarity(a[i - 1], b[j - 1]);
      dp[i][j] = Math.max(dp[i - 1][j], dp[i][j - 1], s >= MATCH ? dp[i - 1][j - 1] + 1 : 0);
    }
  }
  const matched = dp[a.length][b.length];
  return { credit: Math.min(1, matched / a.length / ENOUGH), matched, total: a.length };
}
