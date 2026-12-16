// Lyrics ↔ transcript alignment: the text half of lyric syncing.
//
// The transcript is a list of timed words (from Whisper). The lyrics are lines of text. Both are
// reduced to plain words (lowercase, no accents or punctuation) and lined up with a global
// sequence alignment that tolerates mishearings, missed words and extra words. Repeated choruses
// line up in order. Each lyric line then takes its time from the words matched inside it; lines
// with too little evidence are placed between their neighbours.

/** Plain form of a word for comparison: "Mãe" → "mae", "d'Água," → "dagua". */
export function normalize(word) {
  return word.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Display words of a line, keeping their original spelling. */
export function lineWords(text) {
  return text.split(/\s+/).filter((w) => normalize(w));
}

function levenshtein(a, b) {
  if (a === b) return 0;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

/** 0..1 similarity of two normalized words. Very short words must match exactly. */
export function similarity(a, b) {
  if (a === b) return 1;
  if (a.length <= 2 || b.length <= 2) return 0;
  return 1 - levenshtein(a, b) / Math.max(a.length, b.length);
}

const MIN_SIM = 0.6;     // weaker pairs are not considered the same word
const GAP_LYRIC = -0.35; // a lyric word Whisper did not hear
const GAP_HEARD = -0.25; // a heard word that is not in the lyrics (ad-lib, hallucination)

/**
 * Align lyric words to heard words. Both are arrays of normalized strings.
 * Returns pairs: match[i] = index into heard, or -1.
 */
export function alignSequences(lyric, heard) {
  const n = lyric.length, m = heard.length, W = m + 1;
  const score = new Float64Array((n + 1) * W);
  const move = new Uint8Array((n + 1) * W); // 1 diag, 2 up (skip lyric), 3 left (skip heard)
  for (let i = 1; i <= n; i++) { score[i * W] = i * GAP_LYRIC; move[i * W] = 2; }
  for (let j = 1; j <= m; j++) { score[j] = j * GAP_HEARD; move[j] = 3; }
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      let best = score[(i - 1) * W + j] + GAP_LYRIC, mv = 2;
      const left = score[i * W + j - 1] + GAP_HEARD;
      if (left > best) { best = left; mv = 3; }
      const s = similarity(lyric[i - 1], heard[j - 1]);
      if (s >= MIN_SIM) {
        const diag = score[(i - 1) * W + j - 1] + 0.5 + s;
        if (diag > best) { best = diag; mv = 1; }
      }
      score[i * W + j] = best;
      move[i * W + j] = mv;
    }
  }
  const match = new Array(n).fill(-1);
  let i = n, j = m;
  while (i > 0 || j > 0) {
    const mv = move[i * W + j];
    if (mv === 1) { match[i - 1] = j - 1; i--; j--; }
    else if (mv === 2) i--;
    else j--;
  }
  return match;
}

const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : NaN; };

/**
 * Time every lyric line (and word) from a timed transcript.
 * @param lines  [{ text, time? }]  lyric lines; `time` is the old timestamp, if any
 * @param heard  [{ text, start, end }] transcript words, in seconds
 * @returns { lines: [{ text, time, words: [{ text, time }], source, confidence }], stats }
 *   source: "whisper" (from matched words), "kept" (old time, moved with its neighbours),
 *           "spread" (placed between neighbours), "blank" (empty line)
 */
export function syncLines(lines, heard) {
  const heardNorm = heard.map((w) => normalize(w.text));
  const keep = heardNorm.map((w) => !!w);
  const H = heard.filter((_, i) => keep[i]);
  const Hn = heardNorm.filter((_, i) => keep[i]);

  const flat = []; // lyric words: { line, k, text, norm }
  lines.forEach((l, li) => lineWords(l.text || '').forEach((text, k) => flat.push({ line: li, k, text, norm: normalize(text) })));
  const match = alignSequences(flat.map((w) => w.norm), Hn);

  const wordDur = Math.min(0.6, Math.max(0.15, median(H.map((w) => w.end - w.start)) || 0.3));
  const out = lines.map((l) => ({ text: l.text || '', old: l.time ?? null, words: lineWords(l.text || '').map((text) => ({ text, time: null })), time: null, source: null, confidence: 0 }));
  flat.forEach((w, i) => {
    if (match[i] < 0) return;
    out[w.line].words[w.k].time = H[match[i]].start;
    out[w.line].words[w.k].end = H[match[i]].end;
  });

  // Anchor lines with enough matched words.
  for (const l of out) {
    if (!l.words.length) { l.source = 'blank'; continue; }
    const hit = l.words.map((w, k) => ({ ...w, k })).filter((w) => w.time != null);
    l.confidence = hit.length / l.words.length;
    const enough = hit.length >= 2 || (hit.length === 1 && l.words.length <= 2);
    if (!enough || l.confidence < 0.3) continue;
    // Drop matched words far from the rest of the line (a stray match elsewhere in the song).
    const mid = median(hit.map((w) => w.time - w.k * wordDur));
    const good = hit.filter((w) => Math.abs(w.time - w.k * wordDur - mid) < Math.max(3, l.words.length * 0.5));
    if (good.length < Math.min(2, hit.length)) continue;
    for (const w of hit) if (!good.includes(w)) l.words[w.k].time = null;
    const first = good[0];
    l.time = Math.max(0, first.time - first.k * wordDur);
    l.source = 'whisper';
  }
  // Keep anchors in order: a line that starts before the previous anchor is dropped.
  let prev = -Infinity;
  for (const l of out) {
    if (l.source !== 'whisper') continue;
    if (l.time < prev + 0.3) { l.source = null; l.time = null; l.words.forEach((w) => { w.time = null; }); continue; }
    prev = l.time;
  }

  placeUnanchored(out, wordDur);
  for (const l of out) fillWordTimes(l, out, wordDur);
  const counted = out.filter((l) => l.source !== 'blank');
  const stats = {
    lines: counted.length,
    whisper: counted.filter((l) => l.source === 'whisper').length,
    kept: counted.filter((l) => l.source === 'kept').length,
    spread: counted.filter((l) => l.source === 'spread').length,
    wordsMatched: match.filter((j) => j >= 0).length,
    words: flat.length,
  };
  return { lines: out.map(({ text, time, words, source, confidence, old }) => ({ text, time, old, words, source, confidence })), stats };
}

/** Lines without their own evidence: follow their neighbours. */
function placeUnanchored(out, wordDur) {
  const anchors = out.map((l, i) => (l.source === 'whisper' ? i : -1)).filter((i) => i >= 0);
  // How far anchors moved from their old times, to carry along unmatched lines that had times.
  const shiftAt = (i) => {
    const before = anchors.filter((a) => a < i && out[a].old != null).slice(-3);
    const after = anchors.filter((a) => a > i && out[a].old != null).slice(0, 3);
    const near = [...before, ...after].map((a) => out[a].time - out[a].old);
    return near.length ? median(near) : 0;
  };
  for (let i = 0; i < out.length; i++) {
    const l = out[i];
    if (l.source === 'whisper') continue;
    const pa = anchors.filter((a) => a < i).pop();
    const na = anchors.find((a) => a > i);
    const lo = pa != null ? out[pa].time : -Infinity;
    const hi = na != null ? out[na].time : Infinity;
    if (l.old != null) {
      const t = l.old + shiftAt(i);
      if (t > lo && t < hi) { l.time = t; if (l.source !== 'blank') l.source = 'kept'; continue; }
    }
    if (l.source === 'blank' && l.old == null) continue;
    // Spread the run of unplaced lines between the anchors, by length of text.
    let a = i; while (a > 0 && out[a - 1].source !== 'whisper' && out[a - 1].time == null) a--;
    let b = i; while (b < out.length - 1 && out[b + 1].source !== 'whisper' && out[b + 1].time == null) b++;
    const run = out.slice(a, b + 1);
    const len = (x) => Math.max(1, x.words.length);
    const total = run.reduce((s, x) => s + len(x), 0);
    let start, span;
    if (pa != null && na != null) {
      const prevEnd = endOf(out[pa], wordDur);
      start = Math.min(prevEnd + 0.3, out[na].time - 0.5);
      span = Math.max(0.5, out[na].time - start);
    } else if (na != null) {
      span = total * wordDur * 1.3;
      start = Math.max(0, out[na].time - span - 0.5);
    } else {
      start = pa != null ? endOf(out[pa], wordDur) + 0.5 : 0;
      span = total * wordDur * 1.3;
    }
    let acc = 0;
    for (const x of run) {
      x.time = start + (acc / total) * span;
      acc += len(x);
      if (x.source !== 'blank') x.source = 'spread';
    }
    i = b;
  }
}

function endOf(line, wordDur) {
  const timed = line.words.filter((w) => w.time != null);
  if (!timed.length) return line.time + line.words.length * wordDur;
  const last = timed[timed.length - 1];
  return (last.end ?? last.time + wordDur) + (line.words.length - 1 - line.words.indexOf(last)) * wordDur;
}

/** Give every word of a line a time: matched words keep theirs, the rest are spread by length. */
function fillWordTimes(line, all, wordDur) {
  const w = line.words;
  if (!w.length || line.time == null) return;
  const next = all.slice(all.indexOf(line) + 1).find((l) => l.time != null && l.time > line.time);
  const limit = next ? next.time - 0.05 : line.time + w.length * wordDur * 1.5;
  w[0].time = w[0].time ?? line.time;
  w[0].time = Math.max(line.time, Math.min(w[0].time, limit));
  for (let k = 1; k < w.length; k++) {
    if (w[k].time != null && w[k].time > w[k - 1].time && w[k].time < limit) continue;
    // Next timed word after k (or the line limit), then spread the gap by character count.
    let j = k; while (j < w.length && !(w[j].time != null && w[j].time > w[k - 1].time && w[j].time < limit)) j++;
    const end = j < w.length ? w[j].time : Math.min(limit, w[k - 1].time + (j - k + 1) * wordDur);
    const chars = (x) => x.text.length + 1;
    const total = w.slice(k - 1, j).reduce((s, x) => s + chars(x), 0);
    let acc = chars(w[k - 1]);
    for (let q = k; q < j; q++) { w[q].time = w[k - 1].time + ((end - w[k - 1].time) * acc) / total; acc += chars(w[q]); }
    k = j - 1;
  }
  for (const x of w) delete x.end;
}
