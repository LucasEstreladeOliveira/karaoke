// LRC lyrics: parse and serialise. Supports
//   [mm:ss.xx]line            standard line timing
//   [mm:ss.xx][mm:ss.xx]line  repeated lines (chorus)
//   <mm:ss.xx>word            enhanced (A2) word timing
//   [offset:+/-ms]            global offset tag
// Lines without timestamps become plain (unsynced) lines with time = null.

const STAMP = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
const WORD = /<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>/g;
const TAG = /^\[([a-z]+):(.*)\]$/i;

const toSec = (m, s) => Number(m) * 60 + Number(String(s).replace(':', '.'));

export function parseLrc(text, { keepUnsynced = false } = {}) {
  const meta = {};
  const lines = [];
  for (const raw of String(text || '').replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    const tag = line.match(TAG);
    if (tag && !/^\d/.test(tag[1])) { meta[tag[1].toLowerCase()] = tag[2].trim(); continue; }

    const stamps = [...line.matchAll(STAMP)];
    const body = line.replace(STAMP, '');
    if (!stamps.length) {
      if (line) lines.push({ time: null, text: cleanWords(body), words: null });
      else if (lines.length && lines[lines.length - 1].time === null) lines.push({ time: null, text: '', words: null });
      continue;
    }
    for (const st of stamps) {
      const time = toSec(st[1], st[2]);
      lines.push({ time, text: cleanWords(body).trim(), words: parseWords(body, time) });
    }
  }
  const offset = Number(meta.offset) / 1000 || 0;
  const synced = lines.some((l) => l.time !== null);
  if (keepUnsynced) {
    // Editor view: keep every line in written order, stamped or not.
    return { meta, lines: lines.filter((l) => l.text || l.time !== null).map((l) => (l.time === null ? l : { ...l, time: l.time - offset })), synced };
  }
  if (synced) {
    // Drop unsynced stragglers in a synced file and sort by time.
    const timed = lines.filter((l) => l.time !== null).map((l) => ({ ...l, time: l.time - offset }));
    timed.sort((a, b) => a.time - b.time);
    return { meta, lines: timed, synced: true };
  }
  // Trim blank lines at the edges of plain lyrics.
  while (lines.length && !lines[0].text) lines.shift();
  while (lines.length && !lines[lines.length - 1].text) lines.pop();
  return { meta, lines, synced: false };
}

function cleanWords(s) { return s.replace(WORD, '').replace(/\s+/g, ' '); }

function parseWords(body, lineTime) {
  const marks = [...body.matchAll(WORD)];
  if (!marks.length) return null;
  const words = [];
  const lead = body.slice(0, marks[0].index);
  if (lead.trim()) words.push({ time: lineTime, text: lead.trimStart() });
  for (let i = 0; i < marks.length; i++) {
    const start = marks[i].index + marks[i][0].length;
    const end = i + 1 < marks.length ? marks[i + 1].index : body.length;
    const text = body.slice(start, end);
    if (text.trim()) words.push({ time: toSec(marks[i][1], marks[i][2]), text });
  }
  return words.length ? words : null;
}

export function formatStamp(t) {
  t = Math.max(0, t);
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${String(m).padStart(2, '0')}:${s.toFixed(2).padStart(5, '0')}`;
}

export function toLrc({ title, artist, lines }) {
  const out = [];
  if (title) out.push(`[ti:${title}]`);
  if (artist) out.push(`[ar:${artist}]`);
  for (const l of lines) {
    if (l.time === null || l.time === undefined) { out.push(l.text); continue; }
    // Word-by-word timing (enhanced LRC) is kept when every word has a time.
    const timed = l.words?.length && l.words.every((w) => Number.isFinite(w.time));
    const body = timed ? l.words.map((w) => `<${formatStamp(w.time)}>${w.text.trim()}`).join(' ') : l.text;
    out.push(`[${formatStamp(l.time)}]${body}`);
  }
  return out.join('\n') + '\n';
}

/** Index of the line playing at time t (or -1 before the first line). */
export function lineAt(lines, t) {
  let lo = 0, hi = lines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}
