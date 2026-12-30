// Lyrics editor: paste or find lyrics, then tap along with the song to time each line.

import { api, esc, fmtTime, toast, syncProgress, prefs, jobLabel } from './api.js';
import { parseLrc, toLrc, formatStamp } from './lrc.js';
import { readMarks, writeMarks, moveMarks, quickSplit } from './duet.js';

const TAP_LEAD = 0.15; // people tap a little after a line starts; pull stamps back by this much

const PARTS = { A: ['1', 'Singer 1'], B: ['2', 'Singer 2'], '+': ['1+2', 'Both singers'] };

/** Retime a line; its word times (from an automatic sync) move along with it. */
function setLineTime(l, t) {
  if (t === null) { l.time = null; l.words = null; return; }
  if (l.words && l.time !== null) {
    const d = t - l.time;
    l.words = l.words.map((w) => ({ ...w, time: Math.max(0, Math.round((w.time + d) * 100) / 100) }));
  }
  l.time = t;
}

export class Editor {
  constructor(root, engine) {
    this.root = root;
    this.engine = engine;
    this.song = null;
    this.lines = [];
    this.target = 0;
    this.dirty = false;
    this.raf = 0;

    root.innerHTML = `
      <header class="ed-head">
        <button class="btn icon back" aria-label="Back to library" title="Back (Esc)">←</button>
        <div class="ed-meta">
          <input class="ed-title" type="text" placeholder="Title" aria-label="Title">
          <input class="ed-artist" type="text" placeholder="Artist" aria-label="Artist">
        </div>
        <button class="btn ghost ed-find">Find lyrics online</button>
        <button class="btn ghost ed-autosync" hidden title="Listen to the recording with Whisper and time every line and word">Sync to recording</button>
        <button class="btn ghost ed-sing">Sing</button>
        <button class="btn primary ed-save">Save</button>
      </header>
      <div class="ed-body">
        <section class="ed-text">
          <h2>Lyrics</h2>
          <p class="hint">Paste lyrics, one sung line per row. Timed LRC lyrics work too.</p>
          <textarea spellcheck="false" placeholder="Paste the lyrics here…" aria-label="Lyrics"></textarea>
        </section>
        <section class="ed-sync">
          <h2>Timing</h2>
          <p class="hint"><kbd>Space</kbd> play/pause · <kbd>Enter</kbd> or <kbd>↓</kbd> time the highlighted line as it starts ·
            <kbd>Backspace</kbd> undo · <kbd>←</kbd><kbd>→</kbd> 5 s · click a line to jump to it</p>
          <div class="ed-transport">
            <button class="btn icon ed-play" aria-label="Play">▶</button>
            <span class="ed-time">0:00</span>
            <input class="ed-seek" type="range" min="0" max="1" step="0.01" value="0" aria-label="Position">
            <label class="slider compact"><span>Vocal</span><input class="ed-vocal" type="range" min="0" max="1" step="0.01" value="1"></label>
            <button class="btn primary ed-tap">Tap line</button>
          </div>
          <div class="ed-duet">
            <span><b>Duet</b> <span class="hint">Who sings each line: click its mark, or press <kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> (both) for the highlighted line.</span></span>
            <button class="btn mini ed-split" title="Verses take turns, everyone sings the chorus">Quick split</button>
            <button class="btn mini ed-unsplit">Clear</button>
          </div>
          <div class="ed-autonote" hidden><span></span><progress max="100" hidden></progress></div>
          <ol class="ed-lines"></ol>
        </section>
      </div>
      <div class="modal ed-modal" hidden>
        <div class="modal-box">
          <header><h2>Find lyrics</h2><button class="btn icon modal-close" aria-label="Close">✕</button></header>
          <form class="ed-search"><input type="search" name="q" placeholder="Artist and title" aria-label="Search"><button class="btn primary">Search</button></form>
          <p class="hint">From LRCLIB, a free community lyrics database. Results marked "timed" are ready to sing.</p>
          <ul class="ed-results"></ul>
        </div>
      </div>`;

    const $ = (s) => root.querySelector(s);
    this.$ = $;
    this.ta = $('textarea');
    this.list = $('.ed-lines');

    $('.back').onclick = () => { location.hash = '#/'; };
    $('.ed-save').onclick = () => this.save();
    $('.ed-sing').onclick = async () => { if (await this.save()) location.hash = `#/sing/${this.song.id}`; };
    $('.ed-play').onclick = () => engine.toggle();
    $('.ed-tap').onclick = () => this.tap();
    $('.ed-vocal').oninput = (e) => { engine.vocal = Number(e.target.value); };
    const seek = $('.ed-seek');
    seek.addEventListener('input', () => { this.seeking = true; });
    seek.addEventListener('change', () => { engine.seek(Number(seek.value)); this.seeking = false; });

    this.ta.addEventListener('input', () => {
      this.dirty = this.pendingText = true;
      clearTimeout(this.parseTimer);
      this.parseTimer = setTimeout(() => this.fromText(), 250);
    });
    $('.ed-title').oninput = $('.ed-artist').oninput = () => { this.dirty = true; };

    this.list.addEventListener('click', (e) => {
      const li = e.target.closest('li');
      if (!li) return;
      const i = Number(li.dataset.i);
      if (e.target.closest('.part')) {
        const order = [null, 'A', 'B', '+'];
        this.mark(i, order[(order.indexOf(this.lines[i].part) + 1) % order.length]);
        return;
      }
      const nudge = e.target.closest('[data-nudge]');
      if (nudge) {
        const l = this.lines[i];
        if (l.time !== null) { setLineTime(l, Math.max(0, Math.round((l.time + Number(nudge.dataset.nudge)) * 100) / 100)); this.toText(); this.engine.seek(Math.max(0, l.time - 1)); }
        return;
      }
      this.target = i;
      const l = this.lines[i];
      if (l.time !== null) this.engine.seek(Math.max(0, l.time - 2));
      this.renderLines();
    });

    $('.ed-split').onclick = () => { this.setParts(quickSplit(this.lines)); this.dirty = true; };
    $('.ed-unsplit').onclick = () => { this.setParts([]); this.dirty = true; };
    $('.ed-find').onclick = () => this.openSearch();
    $('.ed-autosync').onclick = () => this.autoSync();
    $('.modal-close').onclick = () => this.closeSearch();
    $('.ed-modal').addEventListener('click', (e) => { if (e.target.classList.contains('ed-modal')) this.closeSearch(); });
    $('.ed-search').onsubmit = (e) => { e.preventDefault(); this.search(e.target.q.value); };
    $('.ed-results').addEventListener('click', (e) => {
      const b = e.target.closest('[data-use]');
      if (!b) return;
      const r = this.results[Number(b.dataset.use)];
      this.ta.value = r.synced || r.plain || '';
      this.dirty = true;
      this.fromText();
      this.closeSearch();
      toast(r.synced ? 'Timed lyrics imported. Check them with Sing.' : 'Lyrics imported. Now tap along to time them.');
    });

    engine.addEventListener('statechange', () => {
      if (!this.song) return;
      $('.ed-play').textContent = engine.playing ? '❚❚' : '▶';
    });

    this.onKey = (e) => this.key(e);
    this.onUnload = (e) => { if (this.dirty) { e.preventDefault(); e.returnValue = ''; } };
  }

  async show(id) {
    document.addEventListener('keydown', this.onKey);
    window.addEventListener('beforeunload', this.onUnload);
    try {
      this.song = await api.song(id);
    } catch (e) {
      toast(e.message, 'error'); location.hash = '#/'; return;
    }
    const s = this.song;
    this.$('.ed-title').value = s.title;
    this.$('.ed-artist').value = s.artist || '';
    this.ta.value = s.lyrics || '';
    this.dirty = false;
    this.target = 0;
    this.lines = [];
    this.fromText();
    this.setParts(readMarks(s.duet, this.lines) ?? []);
    const firstOpen = this.lines.findIndex((l) => l.time === null);
    this.target = firstOpen >= 0 ? firstOpen : 0;
    this.renderLines();
    document.title = `Lyrics · ${s.title}`;
    this.paintSync();
    // Whisper times lyrics by listening to the singer. A karaoke track has none, so for one it
    // listens to the original recording, and the times are moved onto the karaoke track.
    api.status().then((st) => { if (this.song?.id === id) this.$('.ed-autosync').hidden = !st.whisper; }).catch(() => {});
    this.$('.ed-autosync').title = s.kind === 'karaoke'
      ? 'Whisper listens to the singer in the original recording and times every line and word; the times are then moved onto this karaoke track'
      : 'Listen to the recording with Whisper and time every line and word';

    this.$('.ed-play').disabled = true;
    try {
      await this.engine.load(s);
      this.engine.vocal = Number(this.$('.ed-vocal').value);
      this.$('.ed-vocal').closest('label').hidden = s.kind === 'karaoke'; // no vocal in a karaoke track
    } catch (e) {
      toast(`Could not load audio: ${e.message}`, 'error');
    }
    this.$('.ed-play').disabled = false;
    this.$('.ed-seek').max = this.engine.duration;
    if (!s.lyrics?.trim()) this.openSearch();
    this.loop();
  }

  async hide() {
    cancelAnimationFrame(this.raf);
    clearTimeout(this.syncTimer);
    this.engine.stop();
    document.removeEventListener('keydown', this.onKey);
    window.removeEventListener('beforeunload', this.onUnload);
    if (this.dirty) await this.save(true);
    this.closeSearch();
    // Restore the user's singing level for the sing view.
    this.engine.vocal = prefs.get('vocalLevel', 0.03);
    this.song = null;
  }

  fromText() {
    this.pendingText = false;
    const parsed = parseLrc(this.ta.value, { keepUnsynced: true });
    const before = this.lines;
    this.lines = parsed.lines.map((l) => ({ time: l.time, text: l.text, words: l.words, part: null }));
    moveMarks(before.map((l) => l.part), before, this.lines).forEach((p, i) => { this.lines[i].part = p; });
    this.target = Math.min(this.target, Math.max(0, this.lines.length - 1));
    this.renderLines();
  }

  toText() {
    this.ta.value = toLrc({ title: '', artist: '', lines: this.lines });
    this.dirty = true;
    this.renderLines();
  }

  /** Say who sings line i: 'A', 'B', '+' (both) or null (not marked). */
  mark(i, part) {
    if (!this.lines[i]?.text) return;
    this.lines[i].part = part;
    this.dirty = true;
    this.renderLines();
  }

  setParts(marks) {
    this.lines.forEach((l, i) => { l.part = (l.text && marks[i]) || null; });
    this.renderLines();
  }

  /** 1, 2, 3: mark the highlighted line and move on to the next one. */
  markTarget(part) {
    this.mark(this.target, part);
    let next = this.target + 1;
    while (next < this.lines.length && !this.lines[next].text) next++;
    if (next < this.lines.length) { this.target = next; this.renderLines(); }
  }

  renderLines() {
    this.$('.ed-unsplit').hidden = !this.lines.some((l) => l.part);
    const now = this.engine.currentTime;
    this.list.innerHTML = this.lines.map((l, i) => `
      <li data-i="${i}" class="${i === this.target ? 'target' : ''} ${l.time === null ? 'open' : ''} ${l.text ? '' : 'break'}">
        <span class="stamp">${l.time === null ? '–' : formatStamp(l.time)}</span>
        <span class="txt">${l.text ? esc(l.text) : '<em>(break)</em>'}</span>
        ${l.text ? `<button class="part${l.part ? ` p-${{ A: 'a', B: 'b', '+': 'both' }[l.part]}` : ''}" title="Duet: ${l.part ? PARTS[l.part][1] : 'not marked'}. Click to change" aria-label="Duet: ${l.part ? PARTS[l.part][1] : 'not marked'}">${l.part ? PARTS[l.part][0] : '·'}</button>` : '<span></span>'}
        <span class="nudges">
          <button class="btn mini" data-nudge="-0.1" title="Earlier by 0.1 s" aria-label="Earlier">−</button>
          <button class="btn mini" data-nudge="0.1" title="Later by 0.1 s" aria-label="Later">+</button>
        </span>
      </li>`).join('') || '<li class="none">Paste lyrics on the left, or use Find lyrics online.</li>';
    this.list.querySelector('.target')?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    this.lastPainted = now;
  }

  loop() {
    cancelAnimationFrame(this.raf);
    let lastActive = -1;
    const tick = () => {
      const t = this.engine.currentTime;
      this.$('.ed-time').textContent = fmtTime(t);
      if (!this.seeking) this.$('.ed-seek').value = t;
      // Highlight the line currently playing.
      let active = -1;
      for (let i = 0; i < this.lines.length; i++) if (this.lines[i].time !== null && this.lines[i].time <= t) active = i;
      if (active !== lastActive) {
        this.list.querySelector('.playing')?.classList.remove('playing');
        this.list.children[active]?.classList.add('playing');
        lastActive = active;
      }
      this.raf = requestAnimationFrame(tick);
    };
    tick();
  }

  tap() {
    if (!this.lines.length) return;
    if (!this.engine.playing) { this.engine.play(); return; }
    const t = Math.max(0, this.engine.currentTime - TAP_LEAD);
    setLineTime(this.lines[this.target], Math.round(t * 100) / 100);
    if (this.target < this.lines.length - 1) this.target++;
    this.toText();
  }

  undo() {
    if (this.target > 0 && (this.lines[this.target].time === null || this.target === this.lines.length - 1 && this.lines[this.target].time !== null)) {
      if (this.lines[this.target].time === null) this.target--;
    }
    const l = this.lines[this.target];
    if (!l) return;
    const back = l.time;
    setLineTime(l, null);
    this.toText();
    if (back !== null) this.engine.seek(Math.max(0, back - 3));
  }

  key(e) {
    if (!this.$('.ed-modal').hidden) { if (e.key === 'Escape') this.closeSearch(); return; }
    if (e.target.closest('input[type="text"], input[type="search"], textarea, select')) return;
    const k = e.key;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (k === ' ') { e.preventDefault(); this.engine.toggle(); }
    else if ('123'.includes(k)) { e.preventDefault(); this.markTarget({ 1: 'A', 2: 'B', 3: '+' }[k]); }
    else if (k === 'Enter' || k === 'ArrowDown') { e.preventDefault(); this.tap(); }
    else if (k === 'Backspace') { e.preventDefault(); this.undo(); }
    else if (k === 'ArrowUp') { e.preventDefault(); this.target = Math.max(0, this.target - 1); this.renderLines(); }
    else if (k === 'ArrowLeft') { e.preventDefault(); this.engine.seek(this.engine.currentTime - 5); }
    else if (k === 'ArrowRight') { e.preventDefault(); this.engine.seek(this.engine.currentTime + 5); }
    else if (k === 'Escape') location.hash = '#/';
  }

  async save(quiet = false) {
    if (!this.song) return false;
    clearTimeout(this.parseTimer);
    if (this.pendingText) this.fromText(); // typed just now
    try {
      const updated = await api.update(this.song.id, {
        title: this.$('.ed-title').value,
        artist: this.$('.ed-artist').value,
        lyrics: this.ta.value,
        duet: writeMarks(this.lines.map((l) => l.part), this.lines),
      });
      const wasSyncing = ['queued', 'running'].includes(this.song.sync?.state);
      this.song = { ...this.song, ...updated };
      this.dirty = false;
      if (!quiet) toast('Saved');
      if (!wasSyncing && updated.sync?.state === 'queued') toast('Syncing the new lyrics to the recording in the background (a few minutes)');
      this.paintSync();
      return true;
    } catch (e) {
      toast(`Could not save: ${e.message}`, 'error');
      return false;
    }
  }

  // ------------------------------------------------------------ automatic sync (Whisper)

  async autoSync() {
    if (!this.song) return;
    if (this.dirty && !(await this.save(true))) return;
    try {
      const updated = await api.sync(this.song.id);
      this.song.sync = updated.sync;
      this.song.melodyJob = updated.melodyJob;
      this.song.timing = updated.timing;
      toast(this.song.kind === 'karaoke'
        ? 'Timing the lyrics on the original recording with Whisper (a few minutes, more if the singer has to be separated first)'
        : 'Syncing the lyrics to the recording (a few minutes)');
    } catch (e) {
      toast(e.message, 'error');
    }
    this.paintSync();
  }

  /** A karaoke track's Whisper timing runs in its original-recording job: shown like a sync. */
  syncState() {
    const song = this.song;
    if (song?.kind !== 'karaoke') return song?.sync || {};
    const j = song.melodyJob || {}, t = song.timing || {};
    if (j.state === 'queued' || j.state === 'running') {
      return { state: j.state, karaoke: true, stage: jobLabel(j).toLowerCase(), pct: j.state === 'running' ? j.progress || 0 : 0 };
    }
    if (j.state === 'error') return { state: 'error', error: `Could not time the lyrics on the original recording: ${j.error}` };
    if (t.state === 'weak' || t.state === 'skipped' || t.state === 'error') return { state: 'weak', note: t.reason || t.error };
    return { state: t.state === 'done' ? 'done' : 'none' };
  }

  paintSync() {
    const s = this.syncState();
    const busy = s.state === 'queued' || s.state === 'running';
    const btn = this.$('.ed-autosync');
    btn.disabled = busy;
    const prog = s.karaoke ? (s.state === 'running' ? { pct: s.pct, left: '' } : null) : syncProgress(s);
    btn.textContent = s.state === 'running' ? `Syncing ${prog.pct}%` : busy ? 'Syncing…' : 'Sync to recording';
    const msg = s.state === 'queued' ? (s.karaoke ? 'Waiting to time these lyrics on the original recording…' : 'Waiting to sync these lyrics to the recording…')
      : s.state === 'running' && s.karaoke ? `Timing on the original recording: ${s.stage}… ${prog.pct}%. You can leave this page meanwhile.`
      : s.state === 'running' ? `Syncing to the recording: ${s.stage || 'starting'}… ${prog.pct}%${prog.left ? `, ${prog.left}` : ''}. You can leave this page meanwhile.`
      : s.state === 'error' ? s.error
      : s.state === 'weak' || s.state === 'skipped' ? s.note : '';
    const note = this.$('.ed-autonote');
    note.querySelector('span').textContent = msg || '';
    note.hidden = !msg;
    const bar = note.querySelector('progress');
    bar.hidden = !prog;
    if (prog) bar.value = prog.pct;
    note.classList.toggle('err', s.state === 'error');
    note.classList.toggle('busy', busy);
    clearTimeout(this.syncTimer);
    if (busy) this.syncTimer = setTimeout(() => this.pollSync(), 2000);
  }

  async pollSync() {
    const id = this.song?.id;
    if (!id) return;
    let fresh;
    try { fresh = await api.song(id); } catch { return this.paintSync(); }
    if (this.song?.id !== id) return;
    const karaoke = this.song.kind === 'karaoke';
    const was = karaoke ? this.song.timing?.at : this.song.sync?.state;
    this.song.sync = fresh.sync;
    this.song.melodyJob = fresh.melodyJob;
    this.song.timing = fresh.timing;
    const doneNow = karaoke ? fresh.timing?.state === 'done' && fresh.timing.at !== was : fresh.sync?.state === 'done' && was !== 'done';
    if (doneNow) {
      if (!this.dirty) {
        this.song = { ...this.song, ...fresh };
        this.ta.value = fresh.lyrics || '';
        this.fromText();
        toast('Lyrics synced to the recording, word by word');
      } else {
        toast('The automatic sync finished, but you have unsaved changes. Saving keeps your version.');
      }
    }
    this.paintSync();
  }

  openSearch() {
    const m = this.$('.ed-modal');
    m.hidden = false;
    const q = m.querySelector('input');
    q.value = [this.$('.ed-artist').value, this.$('.ed-title').value].filter(Boolean).join(' ');
    q.focus();
    if (q.value) this.search(q.value);
  }

  closeSearch() { this.$('.ed-modal').hidden = true; }

  async search(q) {
    const ul = this.$('.ed-results');
    if (!q.trim()) return;
    ul.innerHTML = '<li class="none">Searching…</li>';
    try {
      this.results = await api.searchLyrics({ q });
    } catch (e) {
      ul.innerHTML = `<li class="none">${esc(e.message)}</li>`;
      return;
    }
    const dur = this.engine.duration || this.song?.duration || 0;
    if (dur) this.results.sort((a, b) => (!!b.synced - !!a.synced) || Math.abs(a.duration - dur) - Math.abs(b.duration - dur));
    ul.innerHTML = this.results.map((r, i) => {
      const off = dur && r.duration ? Math.abs(r.duration - dur) : null;
      return `<li>
        <div><b>${esc(r.title)}</b> <span>${esc(r.artist)}</span>
        <small>${r.album ? esc(r.album) + ' · ' : ''}${fmtTime(r.duration)}${off !== null && off > 3 ? ` <span class="warn">(${Math.round(off)} s off your file)</span>` : ''}</small></div>
        <span class="tag ${r.synced ? 'ok' : 'dim'}">${r.synced ? 'timed' : 'text only'}</span>
        <button class="btn ${r.synced ? 'primary' : 'ghost'}" data-use="${i}">Use</button>
      </li>`;
    }).join('') || '<li class="none">Nothing found. Try fewer words, or paste the lyrics yourself.</li>';
  }
}
