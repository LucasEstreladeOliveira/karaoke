// Karaoke lyric display, laid out like a karaoke machine: two big lines low on the screen, the
// upper one to the left and the lower one to the right. They take turns: while one is sung (it
// fills with colour), the other already shows the line after it. Shows a countdown before the
// first line and after long breaks, which always resume on the upper line.

import { lineAt } from './lrc.js';

const BREAK = 6;      // seconds of silence that count as an instrumental break
const MIN_FIT = 0.62; // smallest size, as a share of the full one, before a long line wraps
const COUNTDOWN = 3;  // seconds of countdown dots before singing resumes

export class Stage {
  constructor(root) {
    this.root = root;
    this.root.innerHTML = `
      <div class="stage-lines">
        <div class="countdown" aria-hidden="true"><i></i><i></i><i></i></div>
        <div class="ln upper"></div>
        <div class="ln lower"></div>
      </div>
      <div class="stage-break"></div>
      <div class="sheet"><div class="sheet-inner"></div></div>`;
    this.el = {
      count: root.querySelector('.countdown'),
      brk: root.querySelector('.stage-break'),
      sheet: root.querySelector('.sheet'),
      sheetInner: root.querySelector('.sheet-inner'),
    };
    this.rows = [...root.querySelectorAll('.ln')].map((el) => ({ el, line: null, words: [] }));
    this.duration = 0;
    this.lines = [];
    this.slots = [];
    this.shown = null; // what the two rows show now, to redraw them only when it changes
    window.addEventListener('resize', () => this._fitAll());
    document.fonts?.ready.then(() => this._fitAll());
    this.synced = false;
    this.parts = null;
    this.names = ['', ''];
  }

  /** A duet: who sings each line ('A', 'B' or '+'), and the two names. Null for one singer. */
  setParts(parts, names = ['', '']) {
    this.parts = parts;
    this.names = names;
    this.root.classList.toggle('duet', !!parts);
    for (const row of this.rows) this._paintPart(row);
  }

  _paintPart(row) {
    const part = row.line === null ? null : this.parts?.[row.line];
    row.el.classList.toggle('p-a', part === 'A');
    row.el.classList.toggle('p-b', part === 'B');
    row.el.classList.toggle('p-both', part === '+');
    if (part) row.el.dataset.who = part === '+' ? 'Both' : this.names[part === 'A' ? 0 : 1];
    else delete row.el.dataset.who;
  }

  setLyrics(parsed, { title = '', artist = '', album = '', year = '', cover = null } = {}) {
    this.synced = parsed.synced;
    this.lines = parsed.lines;
    this.title = title;
    this.artist = artist;
    this.album = album;
    this.year = year;
    this.cover = cover;
    this.brkKey = null;
    this.slots = parsed.synced ? rowsFor(this.lines) : [];
    this.shown = null;
    for (const row of this.rows) this._setRow(row, null);
    this.root.classList.toggle('plain', !parsed.synced);
    this.root.classList.toggle('empty', !this.lines.some((l) => l.text));
    if (!parsed.synced) this._renderPlain();
  }

  /** The song's title card: cover, title, artist, album and year. */
  _titleCard() {
    const album = [this.album, this.year].filter(Boolean).map(esc).join(' · ');
    return `${this.cover ? `<img class="brk-cover" src="${esc(this.cover)}" alt="">` : ''}<b>${esc(this.title)}</b><span>${esc(this.artist)}</span>${album ? `<small>${album}</small>` : ''}`;
  }

  /** Set the break area only when it changes (an image must not reload every frame). */
  _setBreak(key, html) {
    if (key === this.brkKey) return;
    this.brkKey = key;
    this.el.brk.innerHTML = html;
  }

  _renderPlain() {
    this.el.count.classList.remove('on');
    if (!this.lines.some((l) => l.text)) {
      this.el.sheetInner.textContent = '';
      this._setBreak('empty', `${this._titleCard()}<em>No lyrics yet. Add them with the Lyrics button.</em>`);
      return;
    }
    this._setBreak('', '');
    this.el.sheetInner.innerHTML = this.lines.map((l) => l.text ? `<p>${esc(l.text)}</p>` : '<p class="gap"></p>').join('');
  }

  /** Called every animation frame with the heard playback time. */
  update(t) {
    if (!this.synced) return this._updatePlain(t);
    const lines = this.lines;
    const i = lineAt(lines, t);

    // Countdown before the first line or after a long break.
    const nextIdx = i + 1;
    const next = lines[nextIdx];
    const cur = lines[i];
    const inBreak = !!next && (!cur || !cur.text || t > lineEnd(lines, i)) && isBreak(lines, nextIdx);
    const until = next ? next.time - t : Infinity;
    const showCount = inBreak && until <= COUNTDOWN && until > 0;
    this.el.count.classList.toggle('on', showCount);
    if (showCount) {
      const dots = this.el.count.children;
      for (let k = 0; k < 3; k++) dots[k].classList.toggle('gone', until < COUNTDOWN - k);
    }
    this.root.classList.toggle('in-break', inBreak && until > COUNTDOWN);
    if (!cur && inBreak && until > COUNTDOWN) this._setBreak('title', this._titleCard());
    else if (inBreak && until > COUNTDOWN) this._setBreak('note', '<span class="note">♪ ♪ ♪</span>');
    else this._setBreak('', '');

    this._showRows(i, inBreak || !cur?.text);

    // Fill the line being sung; lines already sung stay filled, the ones to come stay white.
    for (const row of this.rows) {
      if (row.line === null) continue;
      this._fill(row, row.line < i ? 1 : row.line === i ? progress(lines, i, t) : 0);
    }
  }

  /** Put the line being sung (or, in a pause, the line to come) and the one after it in their rows. */
  _showRows(i, pause) {
    const key = `${i}|${pause}`;
    if (key === this.shown) return;
    this.shown = key;
    const L = this.lines;
    let k = pause ? i + 1 : i;
    while (k < L.length && !L[k].text) k++;
    if (k >= L.length) return; // the song is over: the last lines stay up
    let n = k + 1;
    while (n < L.length && !L[n].text) n++;
    const row = this.rows[this.slots[k]], other = this.rows[1 - this.slots[k]];
    this._setRow(row, k);
    // After a break the lyrics start again on the upper row, so the next line may want the row
    // being sung: then it waits, and the line before stays where it is.
    if (n < L.length && this.slots[n] !== this.slots[k]) this._setRow(other, n);
    else {
      let m = k - 1;
      while (m >= 0 && !L[m].text) m--;
      this._setRow(other, m >= 0 && !pause && this.slots[m] !== this.slots[k] ? m : null);
    }
  }

  _setRow(row, k) {
    if (row.line === k) return;
    row.line = k;
    row.p = null;
    const words = k === null ? [] : splitWords(this.lines[k].text);
    row.el.innerHTML = words.length ? `<span class="fit">${words.map((w) => `<span class="w" data-t="${esc(w.text)}">${esc(w.text)}</span>${w.space}`).join('')}</span>` : '';
    const els = row.el.querySelectorAll('.w');
    row.words = words.map((w, j) => ({ el: els[j], from: w.from, to: w.from + w.text.length }));
    row.length = k === null ? 0 : this.lines[k].text.length;
    this._paintPart(row);
    this._fit(row);
  }

  /** Fill a row up to `p` (0-1), word by word, so it also reads right on a line that wraps. */
  _fill(row, p) {
    if (row.p === p) return;
    row.p = p;
    const at = p * row.length;
    for (const w of row.words) {
      const f = Math.max(0, Math.min(1, (at - w.from) / (w.to - w.from)));
      if (f === w.f) continue;
      w.f = f;
      w.el.style.setProperty('--p', f.toFixed(4));
      w.el.classList.toggle('lit', f > 0);
    }
  }

  /** Shrink a long line to fit on one row; one that would get too small wraps instead. */
  _fit(row) {
    const inner = row.el.firstElementChild;
    if (!inner) return;
    row.el.classList.remove('wrap');
    row.el.style.setProperty('--fit', '1');
    const room = row.el.clientWidth, need = inner.offsetWidth;
    if (!room || need <= room) return;
    const fit = (room / need) * 0.99;
    row.el.classList.toggle('wrap', fit < MIN_FIT);
    row.el.style.setProperty('--fit', Math.max(MIN_FIT, fit).toFixed(3));
  }

  _fitAll() { for (const row of this.rows) this._fit(row); }

  // Unsynced lyrics: scroll the whole sheet in step with the song.
  _updatePlain(t) {
    const sheet = this.el.sheet;
    if (!this.lines.length || !this.duration) return;
    const room = sheet.scrollHeight - sheet.clientHeight;
    const frac = Math.max(0, Math.min(1, (t - 8) / Math.max(1, this.duration - 20)));
    sheet.scrollTop = room * frac;
  }
}

/** Is there a long instrumental gap right before line k? */
function isBreak(lines, k) {
  const before = lines[k - 1];
  const from = before ? (before.text ? lineEnd(lines, k - 1) : before.time) : 0;
  return lines[k].time - from >= BREAK;
}

/** The row each line is sung on (0 upper, 1 lower): they alternate, and restart after a break. */
export function rowsFor(lines) {
  let last = 1;
  return lines.map((l, k) => {
    if (!l.text) return null;
    last = isBreak(lines, k) ? 0 : 1 - last;
    return last;
  });
}

/** The words of a line, with where each starts. Chinese and Japanese split at every character. */
export function splitWords(text) {
  return [...text.matchAll(/([\u3040-\u30ff\u3400-\u9fff]|[^\s\u3040-\u30ff\u3400-\u9fff]+)(\s*)/g)]
    .map((m) => ({ text: m[1], space: m[2], from: m.index }));
}

/** When the current line is considered sung through. */
export function lineEnd(lines, i) {
  const l = lines[i];
  const next = lines[i + 1];
  const est = l.time + Math.max(2, l.text.length * 0.11);
  if (l.words?.length) {
    const last = l.words[l.words.length - 1];
    const wordEnd = last.time + Math.max(0.4, last.text.length * 0.12);
    return next ? Math.min(next.time, wordEnd) : wordEnd;
  }
  return next ? Math.min(next.time, est) : est;
}

function progress(lines, i, t) {
  const l = lines[i];
  const end = lineEnd(lines, i);
  if (l.words?.length) {
    const total = l.words.reduce((n, w) => n + w.text.length, 0) || 1;
    let done = 0;
    for (let k = 0; k < l.words.length; k++) {
      const w = l.words[k];
      const wEnd = k + 1 < l.words.length ? l.words[k + 1].time : end;
      if (t >= wEnd) { done += w.text.length; continue; }
      if (t > w.time) done += w.text.length * Math.min(1, (t - w.time) / Math.max(0.05, wEnd - w.time));
      break;
    }
    return Math.min(1, done / total);
  }
  return Math.max(0, Math.min(1, (t - l.time) / Math.max(0.2, end - l.time)));
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}
