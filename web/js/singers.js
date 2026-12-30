// Singers and high scores (issue #2): who sings each song, the song's top 5 on the score reveal,
// and a page per singer. Scores are kept by the server in <library>/scores.json (server/scores.mjs).

import { api, esc, toast } from './api.js';

export const LEVEL_NAMES = { easy: 'Easy', medium: 'Medium', hard: 'Hard', expert: 'Expert' };
const GUEST = 'Guest';

export const singerHref = (name) => `#/singer/${encodeURIComponent(name)}`;

/** "today", "yesterday", "3 days ago", or the date. */
export function when(iso) {
  if (!iso) return '';
  const d = new Date(iso), now = new Date();
  const days = Math.round((new Date(now.toDateString()) - new Date(d.toDateString())) / 86400000);
  if (days <= 0) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 7) return `${days} days ago`;
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

const pct = (x) => (x == null ? '—' : `${Math.round(x * 100)}%`);

// ------------------------------------------------------------ who's singing (sing view)

/**
 * "Who's singing?": the singers, the last one first, and a field for a new one. Lives in the sing
 * view; the chosen name is remembered by the server, so the next song starts with it.
 */
export class SingerPicker {
  constructor(root, { onChange, second = false } = {}) {
    this.root = root; // the sing view
    this.second = second; // the second singer of a duet
    const which = second ? '.two' : ':not(.two)';
    this.el = root.querySelector(`.singer-pick${which}`);
    this.chip = root.querySelector(`.singer-btn${which}`);
    this.onChange = onChange;
    this.name = null;     // who sings this song
    this.list = [];
    this.then = null;
    this.chip.addEventListener('click', () => this.open());
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.el.addEventListener('submit', (e) => { e.preventDefault(); this.addNew(); });
    this.el.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); this.close(); }
    });
  }

  get isOpen() { return !this.el.hidden; }

  /** The remembered singer, for a new song. */
  async load() {
    try {
      const r = await api.singers();
      this.list = r.singers;
      this.set(this.second ? r.second : r.current);
    } catch { /* the server will say so elsewhere */ }
  }

  set(name) {
    this.name = name || null;
    this.chip.textContent = this.name ? `🎤 ${this.name}` : this.second ? '🎤 Singer 2?' : '🎤 Who’s singing?';
    this.chip.title = this.second ? 'Change the second singer (Shift+S)' : 'Change who is singing (S)';
    this.onChange?.(this.name);
  }

  /** Who the score goes to. */
  get singer() { return this.name || (this.second ? `${GUEST} 2` : GUEST); }

  /** Show the list. `then` runs after a choice (the sing view starts the song with it). */
  async open({ then = null } = {}) {
    this.then = then;
    await this.load();
    this.render();
    this.el.hidden = false;
    const first = this.el.querySelector('.sp-name.on') || this.el.querySelector('.sp-name') || this.el.querySelector('.sp-new');
    first?.focus({ preventScroll: true });
    if (!this.list.length) this.el.querySelector('.sp-new').focus();
  }

  close() {
    this.el.hidden = true;
    this.then = null;
  }

  render() {
    const names = this.list.map((s) => `
      <button type="button" class="sp-name${s.name === this.name ? ' on' : ''}" data-name="${esc(s.name)}">
        <b>${esc(s.name)}</b>
        <small>${s.sung ? `sang ${s.sung}× · best ${s.best}` : 'new'}</small>
      </button>`).join('');
    this.el.innerHTML = `
      <div class="sp-box" role="dialog" aria-label="Who's singing?">
        <h2>${this.second ? 'Who’s the second singer?' : 'Who’s singing?'}</h2>
        ${names ? `<div class="sp-names">${names}</div>` : '<p class="hint">Add the first singer. Scores are saved under their name.</p>'}
        <form class="sp-form">
          <input class="sp-new" type="text" maxlength="30" placeholder="New singer" aria-label="New singer's name" autocomplete="off" spellcheck="false">
          <button class="btn" type="submit">Add</button>
        </form>
        <div class="sp-foot">
          <a href="#/singers" class="sp-all">All singers and scores</a>
          <button type="button" class="btn ghost" data-act="close">${this.name ? `Keep ${esc(this.name)}` : 'Not now'}</button>
        </div>
      </div>`;
  }

  async choose(name) {
    try {
      const r = await api.chooseSinger(name, this.second);
      this.list = r.singers;
      this.set(this.second ? r.second : r.current);
    } catch (e) {
      toast(e.message, 'error');
      return;
    }
    const then = this.then;
    this.close();
    then?.();
  }

  addNew() {
    const name = this.el.querySelector('.sp-new').value.trim();
    if (!name) { this.el.querySelector('.sp-new').focus(); return; }
    this.choose(name);
  }

  onClick(e) {
    const b = e.target.closest('[data-name], [data-act]');
    if (!b && e.target === this.el) return this.close();
    if (!b) return;
    if (b.dataset.name) return this.choose(b.dataset.name);
    if (b.dataset.act === 'close') {
      const then = this.then;
      this.close();
      then?.();
    }
  }
}

// ------------------------------------------------------------ the score card

/** The headline under the score: a new record, a first, a personal best, or what to beat. */
export function boardNews(b) {
  if (!b) return '';
  const lvl = LEVEL_NAMES[b.entry.level];
  if (b.record) {
    const prev = b.previousRecord;
    const who = prev.singer === b.entry.singer ? 'your own' : `${esc(prev.singer)}’s`;
    return `<p class="sc-record"><span>🏆 New record!</span><small>Beat ${who} ${prev.score} on ${lvl}</small></p>`;
  }
  if (b.first) return `<p class="sc-best">First score for this song on ${lvl}!</p>`;
  if (b.personalBest && b.previousBest != null) return `<p class="sc-best">New personal best! <small>(was ${b.previousBest})</small></p>`;
  const top = b.top[0];
  return `<p class="sc-prev">Record ${top.score} by ${esc(top.singer)}${b.previousBest != null ? ` · your best ${b.previousBest}` : ''}</p>`;
}

/** The song's top 5 at this difficulty, this performance highlighted. */
export function boardHtml(b) {
  if (!b) return '';
  const rows = b.top.map((p, i) => `
    <li class="${p.id === b.entry.id ? 'me' : ''}" style="--i:${i}">
      <span class="rk">${i === 0 ? '🏆' : i + 1}</span>
      <a href="${singerHref(p.singer)}" class="who"${p.duetWith ? ` title="Duet with ${esc(p.duetWith)}"` : ''}>${esc(p.singer)}${p.duetWith ? ' <small>duet</small>' : ''}</a>
      <span class="day">${when(p.at)}</span>
      <b>${p.score}</b>
    </li>`).join('');
  const below = b.rank > b.top.length
    ? `<li class="me below" style="--i:${b.top.length}"><span class="rk">${b.rank}</span><a href="${singerHref(b.entry.singer)}" class="who">${esc(b.entry.singer)}</a><span class="day">today</span><b>${b.entry.score}</b></li>`
    : '';
  return `
    <div class="sc-board">
      <h3>Top 5 · ${LEVEL_NAMES[b.entry.level]}</h3>
      <ol>${rows}${below}</ol>
      <p class="hint">${b.of} performance${b.of > 1 ? 's' : ''} of this song on ${LEVEL_NAMES[b.entry.level]}</p>
    </div>`;
}

// ------------------------------------------------------------ singers and singer pages

/** #/singers (everyone) and #/singer/<name> (one singer's page). */
export class SingersView {
  constructor(root) {
    this.root = root;
    root.addEventListener('click', (e) => this.onClick(e));
    root.addEventListener('submit', (e) => { e.preventDefault(); this.rename(); });
  }

  async show(name) {
    this.name = name ? decodeURIComponent(name) : null;
    this.root.innerHTML = '<p class="hint sv-loading">Loading…</p>';
    try {
      if (this.name) {
        const [page, songs] = await Promise.all([api.singer(this.name), api.songs().catch(() => [])]);
        this.page = page;
        this.songIds = new Set(songs.map((s) => s.id));
        document.title = `${page.name} · Karaoke`;
        this.renderPage();
      } else {
        const r = await api.singers();
        document.title = 'Singers · Karaoke';
        this.renderAll(r.singers);
      }
    } catch (e) {
      this.root.innerHTML = `<div class="sv"><header class="sv-head"><a class="btn ghost" href="#/singers">← Singers</a></header><p class="hint">${esc(e.message)}</p></div>`;
    }
  }

  hide() {}

  renderAll(list) {
    const rows = list.map((s) => `
      <li><a href="${singerHref(s.name)}">
        <b>${esc(s.name)}</b>
        <span>${s.sung ? `${s.sung} performance${s.sung > 1 ? 's' : ''} · best ${s.best} · last sang ${when(s.last)}` : 'no songs yet'}</span>
      </a></li>`).join('');
    this.root.innerHTML = `
      <div class="sv">
        <header class="sv-head">
          <a class="btn ghost" href="#/">← Library</a>
          <h1>Singers</h1>
        </header>
        ${rows ? `<ul class="sv-list">${rows}</ul>` : '<p class="hint">No singers yet. Pick one in the sing view (🎤 Who’s singing?) and their scores are kept here.</p>'}
      </div>`;
  }

  renderPage() {
    const p = this.page;
    const songLink = (x) => this.songIds.has(x.songId)
      ? `<a href="#/sing/${esc(x.songId)}">${esc(x.title)}</a>` : `<span>${esc(x.title)}</span>`;
    const tiles = p.byLevel.map((l) => `
      <div class="sv-tile${l.count ? '' : ' none'}">
        <span class="lv">${LEVEL_NAMES[l.level]}</span>
        <b>${l.average == null ? '—' : Math.round(l.average)}</b>
        <small>${l.count ? `average of ${l.count} · best ${l.best}` : 'not sung yet'}</small>
        ${l.count ? `<dl><dt>Pitch</dt><dd>${pct(l.pitch)}</dd><dt>Timing</dt><dd>${pct(l.timing)}</dd><dt>Coverage</dt><dd>${pct(l.coverage)}</dd></dl>` : ''}
      </div>`).join('');
    const best = p.best.map((x) => `
      <tr>
        <td class="sc">${x.score}<small>${esc(x.grade)}</small></td>
        <td>${songLink(x)}<small>${esc(x.artist)}${x.duetWith ? ` · duet with ${esc(x.duetWith)}` : ''}</small></td>
        <td>${LEVEL_NAMES[x.level]}</td>
        <td>${x.rank === 1 ? '<span class="tag rec">🏆 Record</span>' : `#${x.rank}`}</td>
        <td class="day">${when(x.at)}</td>
      </tr>`).join('');
    const songs = p.songs.map((x) => `
      <tr>
        <td>${songLink(x)}<small>${esc(x.artist)}</small></td>
        <td>${x.times}×</td>
        <td>${x.best}<small>${LEVEL_NAMES[x.bestLevel]}</small></td>
        <td class="day">${when(x.last)}</td>
      </tr>`).join('');
    this.root.innerHTML = `
      <div class="sv">
        <header class="sv-head">
          <a class="btn ghost" href="#/singers">← Singers</a>
          <h1>${esc(p.name)}</h1>
          <span class="sv-sum">${p.performances} performance${p.performances === 1 ? '' : 's'} · ${p.songs.length} song${p.songs.length === 1 ? '' : 's'}${p.records ? ` · ${p.records} record${p.records > 1 ? 's' : ''} 🏆` : ''}</span>
          <span class="sv-tools">
            <button class="btn ghost" data-act="rename">Rename</button>
            <button class="btn ghost danger" data-act="delete">Delete</button>
          </span>
        </header>
        <form class="sv-rename" hidden>
          <input type="text" maxlength="30" value="${esc(p.name)}" aria-label="New name" spellcheck="false">
          <button class="btn primary" type="submit">Save</button>
          <button class="btn ghost" type="button" data-act="cancel">Cancel</button>
        </form>
        <h2>Average by difficulty</h2>
        <div class="sv-tiles">${tiles}</div>
        <h2>Best scores</h2>
        ${best ? `<table class="sv-table"><thead><tr><th>Score</th><th>Song</th><th>Difficulty</th><th>Place</th><th>When</th></tr></thead><tbody>${best}</tbody></table>` : '<p class="hint">No scores yet.</p>'}
        <h2>Songs sung</h2>
        ${songs ? `<table class="sv-table"><thead><tr><th>Song</th><th>Times</th><th>Best</th><th>Last</th></tr></thead><tbody>${songs}</tbody></table>` : '<p class="hint">No songs yet.</p>'}
      </div>`;
  }

  async rename() {
    const input = this.root.querySelector('.sv-rename input');
    const to = input.value.trim();
    if (!to || to === this.page.name) return this.root.querySelector('.sv-rename').hidden = true;
    try {
      const r = await api.renameSinger(this.page.name, to);
      location.hash = singerHref(r.name);
    } catch (e) { toast(e.message, 'error'); }
  }

  async onClick(e) {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'rename') {
      const f = this.root.querySelector('.sv-rename');
      f.hidden = false;
      f.querySelector('input').select();
    }
    if (act === 'cancel') this.root.querySelector('.sv-rename').hidden = true;
    if (act === 'delete') {
      const b = e.target.closest('[data-act]');
      if (!b.classList.contains('sure')) {
        // Two clicks, so a slip doesn't wipe someone's scores.
        b.classList.add('sure');
        b.textContent = `Delete ${this.page.name} and all their scores?`;
        setTimeout(() => { if (b.isConnected) { b.classList.remove('sure'); b.textContent = 'Delete'; } }, 5000);
        return;
      }
      try {
        await api.removeSinger(this.page.name);
        toast(`${this.page.name} was deleted`);
        location.hash = '#/singers';
      } catch (err) { toast(err.message, 'error'); }
    }
  }
}
