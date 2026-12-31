// Lyrics ↔ singing check: no line may start while nobody sings.
//
// Whisper sometimes places words it heard after an instrumental break inside the break itself
// (typically the first line of a song: heard at 0:21, timed at 0:11). The separated vocal track
// says when the singer really sings, so lines placed in silence are moved to the singing.

const FRAME = 0.05;      // seconds per loudness frame
const SILENCE = 0.6;     // a start this close before the voice is fine
const JOIN = 0.35;       // shorter gaps are breaths, not silence
const MIN_SUNG = 0.2;    // shorter bursts are clicks or bleed

/** When the voice is heard: [{ start, end }] in seconds, from a separated vocal track. */
export function sungParts(vocals, rate) {
  const n = Math.max(1, Math.round(rate * FRAME));
  const loud = [];
  for (let i = 0; i + n <= vocals.length; i += n) {
    let s = 0;
    for (let k = i; k < i + n; k++) s += vocals[k] * vocals[k];
    loud.push(Math.sqrt(s / n));
  }
  const top = [...loud].sort((a, b) => a - b)[Math.floor(loud.length * 0.95)] || 0;
  if (top < 1e-4) return [];
  const parts = [];
  loud.forEach((v, i) => {
    if (v < top * 0.1) return;
    const t = i * FRAME, last = parts.at(-1);
    if (last && t - last.end <= JOIN) last.end = t + FRAME;
    else parts.push({ start: t, end: t + FRAME });
  });
  return parts.filter((p) => p.end - p.start >= MIN_SUNG);
}

/** Seconds from t until someone sings (0 while singing, Infinity after the last sung part). */
export function untilSung(parts, t) {
  const p = parts.find((x) => x.end > t + 0.1);
  return p ? Math.max(0, p.start - t) : Infinity;
}

const silent = (parts, l) => l.time != null && !!l.text && untilSung(parts, l.time) > SILENCE;

/** Lines that start in silence. */
export const silentLines = (lines, parts) => lines.filter((l) => silent(parts, l)).length;

/**
 * Move lines that start in silence onto the singing: to their old time (carried along with their
 * neighbours) if someone sings there, else to where the voice comes in. A line is only moved
 * within the room its neighbours leave. Changes `lines`; returns how many moved.
 */
export function moveToVoice(lines, parts) {
  if (!parts.length) return 0;
  let moved = 0;
  const timed = lines.filter((l) => l.time != null && l.text);
  // Backwards, so that several lines in one silence can each make room for the one before.
  for (let i = timed.length - 1; i >= 0; i--) {
    const l = timed[i];
    if (!silent(parts, l)) continue;
    const lo = i ? timed[i - 1].time + 0.3 : 0;
    const hi = i < timed.length - 1 ? timed[i + 1].time - 0.4 : Infinity;
    const near = timed.filter((x, k) => k !== i && Math.abs(k - i) <= 3 && x.old != null && !silent(parts, x)).map((x) => x.time - x.old).sort((a, b) => a - b);
    const old = l.old != null && near.length ? l.old + near[near.length >> 1] : null;
    let t = null;
    if (old != null && old >= lo && old <= hi && untilSung(parts, old) <= SILENCE) t = old + untilSung(parts, old);
    else if (Number.isFinite(untilSung(parts, l.time))) t = l.time + untilSung(parts, l.time);
    if (t == null || t < lo || t > hi) continue;
    respread(l, t, Math.min(hi + 0.35, t + Math.max(1, l.text.length * 0.16)), parts);
    moved++;
  }
  return moved;
}

const lastWord = (l) => Math.max(l.time, ...(l.words || []).map((w) => w.time ?? 0));

/**
 * Line starts onto phrase starts (where the voice comes in after a pause):
 *  - a line nobody recognised (placed by its neighbours) goes to the nearest phrase start within
 *    3 s, after the line before it has ended;
 *  - a recognised line that starts a little after the voice came back from a pause (up to 2.5 s
 *    after a long one), with nothing else to sing in between, starts with the voice: Whisper
 *    times such first words late.
 * Changes `lines`; returns how many moved.
 */
export function snapToPhrases(lines, parts) {
  let moved = 0;
  const timed = lines.filter((l) => l.time != null && l.text);
  timed.forEach((l, i) => {
    const lo = i ? lastWord(timed[i - 1]) + 0.2 : 0;
    const hi = i < timed.length - 1 ? timed[i + 1].time - 0.5 : Infinity;
    if (l.source === 'kept' || l.source === 'spread') {
      const s = parts.map((p) => p.start).filter((t) => t >= lo && t <= hi && Math.abs(t - l.time) <= 3)
        .sort((a, b) => Math.abs(a - l.time) - Math.abs(b - l.time))[0];
      if (s == null || Math.abs(s - l.time) < 0.15) return;
      for (const w of l.words || []) w.time = null; // guesses: spread them again
      respread(l, s, Math.min(hi + 0.45, s + Math.max(1, l.text.length * 0.16)), parts);
      moved++;
    } else if (l.source === 'whisper') {
      const k = parts.findIndex((p, q) => {
        const pause = q ? p.start - parts[q - 1].end : Infinity, late = l.time - p.start;
        return p.start >= lo && late > 0.15 && ((pause >= 2 && late <= 2.5) || (pause >= 0.9 && late <= 1.6));
      });
      if (k < 0) return;
      l.time = parts[k].start;
      if (l.words?.[0]) l.words[0].time = l.time;
      moved++;
    }
  });
  return moved;
}

/** Put a line at `start`, its words spread by length over the singing before `limit`. */
function respread(l, start, limit, parts) {
  const words = l.words || [];
  // Words already timed after the voice came in were heard there: they stay.
  let n = words.findIndex((w) => w.time != null && w.time > start + 0.1);
  if (n < 0) n = words.length;
  const end = n < words.length ? Math.min(limit, words[n].time) : limit;
  const spans = parts.map((p) => [Math.max(p.start, start), Math.min(p.end, end)]).filter(([a, b]) => b > a);
  const total = spans.reduce((s, [a, b]) => s + b - a, 0);
  const chars = words.slice(0, n).reduce((s, w) => s + w.text.length + 1, 0);
  let acc = 0;
  for (const w of words.slice(0, n)) {
    let d = chars ? (acc / chars) * total : 0;
    w.time = start;
    for (const [a, b] of spans) { if (d <= b - a) { w.time = a + d; break; } d -= b - a; }
    acc += w.text.length + 1;
  }
  l.time = start;
  if (words[0]) words[0].time = start;
}
