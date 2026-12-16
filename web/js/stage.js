// Karaoke lyric display: previous line, current line with a left-to-right wipe,
// and the next lines. Shows a countdown before the first line and after long breaks.

import { lineAt } from './lrc.js';

const BREAK = 6;      // seconds of silence that count as an instrumental break
const COUNTDOWN = 3;  // seconds of countdown dots before singing resumes

export class Stage {
  constructor(root) {
    this.root = root;
    this.root.innerHTML = `
      <div class="stage-lines">
        <div class="ln prev"></div>
        <div class="ln cur"><span class="wipe"></span></div>
        <div class="ln next1"></div>
        <div class="ln next2"></div>
      </div>
      <div class="countdown" aria-hidden="true"><i></i><i></i><i></i></div>
      <div class="stage-break"></div>
      <div class="sheet"><div class="sheet-inner"></div></div>`;
    this.el = {
      prev: root.querySelector('.prev'),
      cur: root.querySelector('.cur'),
      wipe: root.querySelector('.wipe'),
      next1: root.querySelector('.next1'),
      next2: root.querySelector('.next2'),
      count: root.querySelector('.countdown'),
      brk: root.querySelector('.stage-break'),
      sheet: root.querySelector('.sheet'),
      sheetInner: root.querySelector('.sheet-inner'),
    };
    this.duration = 0;
    this.lines = [];
    this.idx = -2;
    this.synced = false;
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
    this.idx = -2;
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
    const { prev, wipe, next1, next2, count, brk } = this.el;
    prev.textContent = next1.textContent = next2.textContent = '';
    count.classList.remove('on');
    wipe.textContent = '';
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
    if (i !== this.idx) { this.idx = i; this._renderAround(i); }

    // Countdown before the first line or after a long break.
    const nextIdx = i + 1;
    const next = lines[nextIdx];
    const cur = lines[i];
    const gapStart = cur ? (cur.text ? lineEnd(lines, i) : cur.time) : 0;
    const inBreak = next && (!cur || !cur.text || t > lineEnd(lines, i)) && next.time - gapStart >= BREAK;
    const until = next ? next.time - t : Infinity;
    const showCount = inBreak && until <= COUNTDOWN && until > 0;
    this.el.count.classList.toggle('on', showCount);
    if (showCount) {
      const dots = this.el.count.children;
      for (let k = 0; k < 3; k++) dots[k].classList.toggle('gone', until < COUNTDOWN - k);
    }
    this.root.classList.toggle('in-break', !!inBreak && until > COUNTDOWN);
    if (!cur && inBreak && until > COUNTDOWN) this._setBreak('title', this._titleCard());
    else if (inBreak && until > COUNTDOWN) this._setBreak('note', '<span class="note">♪</span>');
    else this._setBreak('', '');

    // Wipe progress through the current line.
    let p = 0;
    if (cur && cur.text) p = progress(lines, i, t);
    this.el.cur.style.setProperty('--p', `${(p * 100).toFixed(2)}%`);
  }

  _renderAround(i) {
    const L = this.lines;
    const text = (k) => (L[k] && L[k].text) || '';
    // When sitting on a blank (break) line, show the upcoming line as "current" but unsung.
    const curText = text(i);
    this.el.prev.textContent = text(i - 1);
    this.el.wipe.textContent = curText;
    let n = i + 1;
    this.el.next1.textContent = text(n);
    this.el.next2.textContent = text(n + 1);
    if (!curText) {
      this.el.wipe.textContent = text(n);
      this.el.next1.textContent = text(n + 1);
      this.el.next2.textContent = text(n + 2);
      this.el.cur.style.setProperty('--p', '0%');
    }
    this.el.cur.classList.toggle('waiting', !curText);
  }

  // Unsynced lyrics: scroll the whole sheet in step with the song.
  _updatePlain(t) {
    const sheet = this.el.sheet;
    if (!this.lines.length || !this.duration) return;
    const room = sheet.scrollHeight - sheet.clientHeight;
    const frac = Math.max(0, Math.min(1, (t - 8) / Math.max(1, this.duration - 20)));
    sheet.scrollTop = room * frac;
  }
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
