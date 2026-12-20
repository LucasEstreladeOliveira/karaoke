// Song library: list, add (find a karaoke version on YouTube, or an audio file by button or drag &
// drop), separate, delete.

import { api, esc, fmtTime, toast, syncProgress, jobLabel } from './api.js';
import { PartyPanel } from './party.js';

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
        <button class="btn party-btn" aria-expanded="false" title="Let guests add songs from their phones">Party</button>
        <button class="btn primary add-song" aria-expanded="false">Add a song</button>
      </header>
      <section class="party" hidden aria-label="Party queue"></section>
      <div class="up-next" hidden></div>
      <section class="finder" hidden aria-label="Add a song">
        <form class="find-form">
          <input class="find-q" type="search" placeholder="Song name, and the artist if you know it" aria-label="Song name" autocomplete="off">
          <button class="btn primary" type="submit">Find karaoke</button>
          <label class="btn ghost add">
            <input type="file" accept="audio/*,.mp3,.flac,.wav,.m4a,.ogg,.opus" multiple hidden>
            Or add an audio file
          </label>
        </form>
        <div class="find-out"></div>
      </section>
      <div class="artist-bar" role="toolbar" aria-label="Filter by artist"></div>
      <div class="uploads"></div>
      <ul class="songs" aria-label="Songs"></ul>
      <div class="empty-lib">
        <p class="big">Add a song to start</p>
        <p>Type its name under <b>Add a song</b> and a karaoke version is found for you. Or drop audio files here (MP3, FLAC, WAV, M4A or OGG).</p>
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
    this.finder = root.querySelector('.finder');
    this.findOut = root.querySelector('.find-out');
    root.querySelector('.add-song').addEventListener('click', () => this.toggleFinder());
    root.querySelector('.find-form').addEventListener('submit', (e) => { e.preventDefault(); this.find(); });
    this.findOut.addEventListener('click', (e) => this.onFindClick(e));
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
    this.party = new PartyPanel(root);
  }

  async show() {
    this.renderPill();
    this.party.show();
    await this.refresh();
  }

  hide() { clearTimeout(this.pollTimer); this.party.hide(); }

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
    if (this.songs.some((s) => ['queued', 'running'].includes(s.stems?.state) || ['queued', 'running'].includes(s.sync?.state) || s.fetch?.state === 'running' || ['queued', 'running'].includes(s.melodyJob?.state))) {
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
      const karaoke = s.kind === 'karaoke';
      const fetchSt = s.fetch?.state;
      const stems = karaoke
        ? (fetchSt === 'running' ? (!s.fetch.stage || s.fetch.stage === 'Downloading'
            ? `<span class="tag busy sync-prog" style="--p:${s.fetch.progress || 0}%">Downloading ${s.fetch.progress || 0}%</span>`
            : `<span class="tag busy">${esc(s.fetch.stage)}…</span>`)
          : fetchSt === 'error' ? `<span class="tag err" title="${esc(s.fetch.error)}">Download failed</span>`
          : `<span class="tag ok" title="${esc(karaokeNote(s))}">Karaoke track</span>`
            + (['queued', 'running'].includes(s.melodyJob?.state) ? `<span class="tag busy sync-prog" style="--p:${s.melodyJob.state === 'running' ? s.melodyJob.progress || 0 : 0}%" title="Working from the original recording: Whisper times the lyrics to its singer, and its melody becomes the pitch lane${s.melodyJob.stage ? `. Now: ${esc(s.melodyJob.stage.toLowerCase())}` : ''}">${esc(jobLabel(s.melodyJob))}${s.melodyJob.state === 'running' && s.melodyJob.progress ? ` ${s.melodyJob.progress}%` : '…'}</span>`
              : s.melodyJob?.state === 'error' ? `<span class="tag warn" title="${esc(s.melodyJob.error)}">${s.hasMelody ? 'Lyrics not timed' : 'No melody'}</span>` : ''))
        : st === 'done' ? '<span class="tag ok">Studio stems</span>'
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
      const canSeparate = !karaoke && demucs && (st === 'none' || st === 'error');
      const ready = !karaoke || fetchSt === 'done';
      return `
        <li class="song" data-id="${s.id}">
          <button class="song-main" data-act="sing" aria-label="Sing ${esc(s.title)}"${ready ? '' : ' disabled'}>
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
            ${karaoke && fetchSt === 'error' ? '<button class="btn ghost" data-act="refetch">Try again</button>' : ''}
            ${karaoke && s.source?.url ? `<a class="btn ghost" href="${esc(s.source.url)}" target="_blank" rel="noopener" title="Open the video this track came from">Video</a>` : ''}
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
    if (act === 'refetch') {
      try { await api.refetch(id); } catch (err) { toast(err.message, 'error'); }
      this.refresh();
    }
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

  // ------------------------------------------------------------ finding karaoke versions

  toggleFinder(open = this.finder.hidden) {
    this.finder.hidden = !open;
    this.root.querySelector('.add-song').setAttribute('aria-expanded', String(open));
    if (open) this.root.querySelector('.find-q').focus();
  }

  async find() {
    const q = this.root.querySelector('.find-q').value.trim();
    if (!q) return;
    if (this.status()?.youtube === false) {
      this.findOut.innerHTML = '<p class="find-note">Finding karaoke versions needs yt-dlp. Run <code>scripts/install-ytdlp.sh</code>, restart the server, and try again.</p>';
      return;
    }
    const ticket = (this.findTicket = (this.findTicket || 0) + 1);
    this.findOut.innerHTML = '<p class="find-note">Looking for karaoke versions…</p>';
    try {
      const r = await api.findSong(q);
      if (ticket !== this.findTicket) return;
      this.found = r;
      this.renderFound();
    } catch (e) {
      if (ticket === this.findTicket) this.findOut.innerHTML = `<p class="find-note err">${esc(e.message)}</p>`;
    }
  }

  /** Another song of the same name was meant: search its karaoke versions. */
  async pickSong(i) {
    const song = this.found.songs[i];
    const ticket = (this.findTicket = (this.findTicket || 0) + 1);
    this.found = { ...this.found, song, videos: [], best: null, loading: true };
    this.renderFound();
    try {
      const r = await api.findVideos(song);
      if (ticket !== this.findTicket) return;
      this.found = { ...this.found, ...r, songs: this.found.songs, loading: false };
    } catch (e) {
      this.found = { ...this.found, loading: false, error: e.message };
    }
    this.renderFound();
  }

  renderFound() {
    const { songs = [], song, videos = [], best, loading, error } = this.found;
    const same = (a, b) => fold(a.title) === fold(b.title) && fold(a.artist) === fold(b.artist);
    const which = songs.length > 1 ? `
      <div class="find-which"><span>Which song?</span>${songs.map((s, i) => `
        <button class="chip${same(s, song) ? ' on' : ''}" data-song="${i}" aria-pressed="${same(s, song)}">${esc(s.title)} <small>${esc(s.artist)}${s.year ? ` · ${esc(s.year)}` : ''}</small></button>`).join('')}
      </div>` : '';
    const head = `<p class="find-song">${song.cover ? `<img src="${esc(song.cover)}" alt="">` : ''}<span><b>${esc(song.title)}</b>${song.artist ? ` · ${esc(song.artist)}` : ''}${song.duration ? ` · ${fmtTime(song.duration)}` : ''}</span></p>`;
    const list = loading ? '<p class="find-note">Looking for karaoke versions…</p>'
      : error ? `<p class="find-note err">${esc(error)}</p>`
      : !videos.length ? '<p class="find-note">No karaoke versions found. Try other words, or add an audio file.</p>'
      : `<ul class="videos">${videos.map((v) => `
        <li class="video${v.id === best ? ' best' : ''}${v.score < 8 ? ' weak' : ''}">
          <img src="${esc(v.thumb)}" alt="" loading="lazy">
          <span class="v-text">
            <span class="v-title">${esc(v.title)}</span>
            <span class="v-meta">${esc(v.channel)} · ${fmtTime(v.duration)}${v.views ? ` · ${fmtViews(v.views)} views` : ''}</span>
            ${v.id === best ? '<span class="tag ok">Best match</span>' : v.score < 8 ? '<span class="tag warn">May not be a karaoke track</span>' : ''}
          </span>
          <a class="btn ghost" href="${esc(v.url)}" target="_blank" rel="noopener">Watch</a>
          <button class="btn${v.id === best ? ' primary' : ''}" data-video="${esc(v.id)}">Add</button>
        </li>`).join('')}</ul>`;
    this.findOut.innerHTML = which + head + list;
  }

  async onFindClick(e) {
    const s = e.target.closest('[data-song]');
    if (s) return this.pickSong(Number(s.dataset.song));
    const b = e.target.closest('[data-video]');
    if (!b) return;
    const v = this.found.videos.find((x) => x.id === b.dataset.video);
    const song = this.found.song;
    b.disabled = true;
    try {
      const r = await api.addKaraoke({
        videoId: v.id, videoTitle: v.title, channel: v.channel, videoDuration: v.duration,
        title: song.title, artist: song.artist, album: song.album, year: song.year, originalDuration: song.duration,
      });
      toast(r.duplicate ? `That video is already in your library as “${r.title}”` : `Adding ${song.title}: downloading the karaoke track`);
      this.toggleFinder(false);
      this.findOut.innerHTML = '';
      this.root.querySelector('.find-q').value = '';
      await this.refresh();
    } catch (err) {
      toast(err.message, 'error');
      b.disabled = false;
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

/** Where a karaoke track came from, and how its lyrics were timed. */
function karaokeNote(s) {
  const v = s.source?.videoTitle ? `From “${s.source.videoTitle}”${s.source.channel ? ` by ${s.source.channel}` : ''}.` : 'A karaoke version.';
  const a = s.align;
  const timed = a?.state === 'done'
    ? ` Lyrics timed to this track${Math.abs(a.shift) >= 0.05 ? ` (${a.shift > 0 ? 'later' : 'earlier'} by ${Math.abs(a.shift).toFixed(1)} s` + (Math.abs(a.tempo - 1) >= 0.005 ? `, ${Math.abs((a.tempo - 1) * 100).toFixed(1)}% ${a.tempo > 1 ? 'slower' : 'faster'})` : ')') : ''}.`
    : a?.reason ? ` Lyrics not re-timed: ${a.reason}.` : '';
  const t = s.timing;
  const whisper = t?.state === 'done' ? ` Whisper timed the lyrics on the original recording (${t.heard} of ${t.lines} lines heard).`
    : t?.reason || t?.error ? ` Whisper timing: ${t.reason || t.error}.` : '';
  return v + (t?.state === 'done' ? whisper : timed + whisper);
}

function fmtViews(n) {
  return n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n);
}

function hasFiles(e) { return [...(e.dataTransfer?.types || [])].includes('Files'); }
