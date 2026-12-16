// Song library: list, add (button or drag & drop), separate, delete.

import { api, esc, fmtTime, toast, syncProgress } from './api.js';

/** Lower case without accents, for searching: "Lilás" → "lilas". */
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

export class Library {
  constructor(root, { status }) {
    this.root = root;
    this.status = status;
    this.songs = [];
    this.filter = '';
    this.artist = null; // folded artist name to show only, or null for all
    this.uploads = new Map(); // name -> progress
    this.pollTimer = null;

    root.innerHTML = `
      <header class="lib-head">
        <div class="brand"><span class="logo">♪</span><h1>Karaoke</h1></div>
        <input class="search" type="search" placeholder="Search songs, artists, albums" aria-label="Search songs, artists or albums">
        <div class="engine-pill" title=""></div>
        <label class="btn primary add">
          <input type="file" accept="audio/*,.mp3,.flac,.wav,.m4a,.ogg,.opus" multiple hidden>
          Add songs
        </label>
      </header>
      <div class="artist-bar" role="toolbar" aria-label="Filter by artist"></div>
      <div class="uploads"></div>
      <ul class="songs" aria-label="Songs"></ul>
      <div class="empty-lib">
        <p class="big">Drop audio files here to start</p>
        <p>MP3, FLAC, WAV, M4A or OGG. Name files <code>Artist - Title.mp3</code> and the title fills itself in.</p>
      </div>
      <div class="dropzone"><div>Drop to add to the library</div></div>`;

    this.list = root.querySelector('.songs');
    this.uploadsEl = root.querySelector('.uploads');
    this.pill = root.querySelector('.engine-pill');

    root.querySelector('.search').addEventListener('input', (e) => { this.filter = e.target.value; this.render(); });
    this.artistBar = root.querySelector('.artist-bar');
    this.artistBar.addEventListener('click', (e) => {
      const b = e.target.closest('[data-artist]');
      if (!b) return;
      this.artist = b.dataset.artist || null;
      this.render();
    });
    root.querySelector('.add input').addEventListener('change', (e) => { this.addFiles([...e.target.files]); e.target.value = ''; });

    let depth = 0;
    root.addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; root.classList.add('dragging'); } });
    root.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; root.classList.remove('dragging'); } });
    root.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
    root.addEventListener('drop', (e) => {
      e.preventDefault(); depth = 0; root.classList.remove('dragging');
      this.addFiles([...e.dataTransfer.files]);
    });

    this.list.addEventListener('click', (e) => this.onClick(e));
  }

  async show() {
    this.renderPill();
    await this.refresh();
  }

  hide() { clearTimeout(this.pollTimer); }

  renderPill() {
    const s = this.status();
    if (!s) return;
    this.pill.className = `engine-pill ${s.demucs ? 'ok' : 'basic'}`;
    this.pill.textContent = s.demucs ? 'Vocal separation: Demucs' : 'Vocal separation: basic';
    this.pill.title = s.demucs
      ? `New songs are split into vocals and instruments with the ${s.model} model.`
      : 'Demucs is not installed, so vocals are reduced in the browser. Run scripts/install-demucs.sh for real separation.';
  }

  async refresh() {
    try {
      this.songs = await api.songs();
    } catch (e) {
      toast(`Could not load songs: ${e.message}`, 'error');
    }
    this.render();
    clearTimeout(this.pollTimer);
    if (this.songs.some((s) => ['queued', 'running'].includes(s.stems?.state) || ['queued', 'running'].includes(s.sync?.state))) {
      this.pollTimer = setTimeout(() => this.refresh(), 2000);
    }
  }

  render() {
    const words = fold(this.filter).split(/\s+/).filter(Boolean);
    if (this.artist && !this.songs.some((s) => fold(s.artist) === this.artist)) this.artist = null;
    const songs = this.songs.filter((s) => {
      if (this.artist && fold(s.artist) !== this.artist) return false;
      const hay = fold(`${s.title} ${s.artist} ${s.album || ''} ${s.genre || ''} ${s.year || ''}`);
      return words.every((w) => hay.includes(w));
    });
    // One artist: in album order, like a discography.
    if (this.artist) {
      songs.sort((a, b) => String(a.year || 9999).localeCompare(String(b.year || 9999)) || fold(a.album).localeCompare(fold(b.album))
        || (Number(a.track) || 999) - (Number(b.track) || 999) || fold(a.title).localeCompare(fold(b.title)));
    }
    this.renderArtists();
    this.root.classList.toggle('is-empty', this.songs.length === 0 && this.uploads.size === 0);
    const demucs = this.status()?.demucs;
    this.list.innerHTML = songs.map((s) => {
      const st = s.stems?.state || 'none';
      const stems = st === 'done' ? '<span class="tag ok">Studio stems</span>'
        : st === 'running' ? `<span class="tag busy">Separating ${s.stems.progress || 0}%</span>`
        : st === 'queued' ? '<span class="tag busy">Queued</span>'
        : st === 'error' ? `<span class="tag err" title="${esc(s.stems.error)}">Separation failed</span>`
        : '<span class="tag dim">Basic vocal cut</span>';
      const sy = s.sync?.state;
      const prog = syncProgress(s.sync);
      const lyr = sy === 'running' ? `<span class="tag busy sync-prog" style="--p:${prog.pct}%" title="Whisper is timing the lyrics to this recording${s.sync.stage ? `: ${esc(s.sync.stage)}` : ''}${prog.left ? ` (${prog.left})` : ''}">Syncing lyrics ${prog.pct}%${prog.left ? ` · ${prog.left.replace(' left', '')}` : ''}</span>`
        : sy === 'queued' ? '<span class="tag busy" title="Waiting for another song to finish syncing">Lyrics sync queued</span>'
        : sy === 'error' ? `<span class="tag err" title="${esc(s.sync.error)}">Lyrics sync failed</span>`
        : s.lyricsState === 'synced' ? `<span class="tag ok"${sy === 'done' ? ' title="Timed word by word to this recording"' : ''}>Synced lyrics</span>`
        : s.lyricsState === 'plain' ? '<span class="tag warn">Lyrics not synced</span>'
        : '<span class="tag warn">No lyrics</span>';
      const best = s.bestScore ? `<span class="tag song-best" title="Best score">Best ${s.bestScore.score} · ${esc(s.bestScore.grade)}${s.bestScore.level ? ` (${esc(s.bestScore.level[0].toUpperCase() + s.bestScore.level.slice(1))})` : ''}</span>` : '';
      const canSeparate = demucs && (st === 'none' || st === 'error');
      return `
        <li class="song" data-id="${s.id}">
          <button class="song-main" data-act="sing" aria-label="Sing ${esc(s.title)}">
            <span class="cover${s.coverUrl ? '' : ' none'}" aria-hidden="true">${s.coverUrl ? `<img src="${esc(s.coverUrl)}" alt="" loading="lazy">` : '♪'}<i>▶</i></span>
            <span class="song-text">
              <span class="song-title">${esc(s.title)}</span>
              <span class="song-artist">${esc(s.artist || 'Unknown artist')}${s.duration ? ` · ${fmtTime(s.duration)}` : ''}</span>
              ${s.album || s.year ? `<span class="song-album">${esc([s.album, s.year].filter(Boolean).join(' · '))}${s.genre ? ` · ${esc(s.genre)}` : ''}</span>` : ''}
            </span>
          </button>
          <span class="song-tags">${best}${stems}${lyr}</span>
          <span class="song-actions">
            <button class="btn ghost" data-act="edit">Lyrics</button>
            ${canSeparate ? `<button class="btn ghost" data-act="separate">${st === 'error' ? 'Retry split' : 'Split vocals'}</button>` : ''}
            <button class="btn ghost danger" data-act="delete">Delete</button>
          </span>
        </li>`;
    }).join('');

    this.uploadsEl.innerHTML = [...this.uploads].map(([name, p]) =>
      `<div class="upload"><span>${esc(name)}</span><progress max="1" value="${p}"></progress></div>`).join('');
  }

  /** Artist chips, most songs first; hidden with a single artist. */
  renderArtists() {
    const by = new Map();
    for (const s of this.songs) {
      const key = fold(s.artist);
      if (!key) continue;
      const a = by.get(key) || { name: s.artist, n: 0 };
      a.n++;
      by.set(key, a);
    }
    this.artistBar.hidden = by.size < 2;
    if (by.size < 2) return;
    const list = [...by.entries()].sort((x, y) => y[1].n - x[1].n || x[0].localeCompare(y[0]));
    const chip = (key, name, n) => `<button class="chip${(this.artist || '') === key ? ' on' : ''}" data-artist="${esc(key)}" aria-pressed="${(this.artist || '') === key}">${esc(name)} <small>${n}</small></button>`;
    this.artistBar.innerHTML = chip('', 'All artists', this.songs.length) + list.map(([k, a]) => chip(k, a.name, a.n)).join('');
  }

  async onClick(e) {
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = btn.closest('.song').dataset.id;
    const act = btn.dataset.act;
    if (act === 'sing') location.hash = `#/sing/${id}`;
    if (act === 'edit') location.hash = `#/edit/${id}`;
    if (act === 'separate') {
      try { await api.separate(id); toast('Vocal separation started'); } catch (err) { toast(err.message, 'error'); }
      this.refresh();
    }
    if (act === 'delete') {
      if (btn.dataset.armed !== '1') {
        btn.dataset.armed = '1';
        btn.textContent = 'Confirm delete';
        setTimeout(() => { if (btn.isConnected) { btn.dataset.armed = ''; btn.textContent = 'Delete'; } }, 3000);
        return;
      }
      try { await api.remove(id); toast('Song deleted'); } catch (err) { toast(err.message, 'error'); }
      this.refresh();
    }
  }

  async addFiles(files) {
    const audio = files.filter((f) => f.type.startsWith('audio/') || /\.(mp3|flac|wav|m4a|aac|ogg|opus|webm)$/i.test(f.name));
    if (!audio.length) { toast('Those are not audio files', 'error'); return; }
    for (const f of audio) this.uploads.set(f.name, 0);
    this.render();
    for (const f of audio) {
      try {
        const song = await api.upload(f, (p) => { this.uploads.set(f.name, p); this.render(); });
        if (song.duplicate) toast(`${f.name} is already in your library as “${song.title}${song.artist ? ` · ${song.artist}` : ''}”`);
        else toast(`Added ${f.name}`);
      } catch (err) {
        toast(`${f.name}: ${err.message}`, 'error');
      }
      this.uploads.delete(f.name);
      await this.refresh();
    }
  }
}

function hasFiles(e) { return [...(e.dataTransfer?.types || [])].includes('Files'); }
