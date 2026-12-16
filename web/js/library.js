// Song library: list, add (button or drag & drop), separate, delete.

import { api, esc, fmtTime, toast } from './api.js';

export class Library {
  constructor(root, { status }) {
    this.root = root;
    this.status = status;
    this.songs = [];
    this.filter = '';
    this.uploads = new Map(); // name -> progress
    this.pollTimer = null;

    root.innerHTML = `
      <header class="lib-head">
        <div class="brand"><span class="logo">♪</span><h1>Karaoke</h1></div>
        <input class="search" type="search" placeholder="Search songs" aria-label="Search songs">
        <div class="engine-pill" title=""></div>
        <label class="btn primary add">
          <input type="file" accept="audio/*,.mp3,.flac,.wav,.m4a,.ogg,.opus" multiple hidden>
          Add songs
        </label>
      </header>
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

    root.querySelector('.search').addEventListener('input', (e) => { this.filter = e.target.value.toLowerCase(); this.render(); });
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
    const f = this.filter;
    const songs = this.songs.filter((s) => !f || `${s.title} ${s.artist}`.toLowerCase().includes(f));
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
      const lyr = sy === 'running' ? `<span class="tag busy" title="Whisper is timing the lyrics to this recording">Syncing lyrics${s.sync.stage ? `: ${esc(s.sync.stage)}` : ''}…</span>`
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
            <span class="play-ico" aria-hidden="true">▶</span>
            <span class="song-text">
              <span class="song-title">${esc(s.title)}</span>
              <span class="song-artist">${esc(s.artist || 'Unknown artist')}${s.duration ? ` · ${fmtTime(s.duration)}` : ''}</span>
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
