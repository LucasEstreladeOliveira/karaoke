// The party guest page: pick a song from the karaoke library (or find a karaoke version on
// YouTube, as in the library) under your name, see the queue and your place in it. Served by the party server (server/party.mjs) to phones on the same network.

import { renderFound, karaokeBody, esc, fold, LOOKING, noteHtml } from '/finder.js';

const $ = (s) => document.querySelector(s);

// This phone's id, so the queue can show which songs are yours (and let you take them back).
// crypto.randomUUID needs https; getRandomValues works on a plain local address too.
function guestId() {
  let id = localStorage.getItem('party.guest');
  if (!id) {
    const b = crypto.getRandomValues(new Uint8Array(16));
    id = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('party.guest', id);
  }
  return id;
}
const GUEST = guestId();

async function call(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'X-Guest': GUEST, ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...opts.headers } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Error ${res.status}`);
  return data;
}

let songs = [];
let queue = { items: [] };
let queueJson = '';
let filter = '';
let found = null; // the karaoke search results
let findTicket = 0;

const nameInput = $('.name');
nameInput.value = localStorage.getItem('party.name') || '';
nameInput.addEventListener('input', () => { localStorage.setItem('party.name', nameInput.value.trim()); nameInput.classList.remove('need'); });
nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') nameInput.blur(); });
$('.search').addEventListener('input', (e) => { filter = fold(e.target.value.trim()); renderSongs(); });
$('.find-form').addEventListener('submit', (e) => { e.preventDefault(); find($('.find-q').value); });
$('.find-this').addEventListener('click', () => {
  const q = $('.search').value.trim();
  $('.find-q').value = q;
  $('.finder').scrollIntoView({ behavior: 'smooth', block: 'start' });
  find(q);
});

let toastTimer;
function toast(text, err = false) {
  const t = $('.toast');
  t.textContent = text;
  t.classList.toggle('err', err);
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

const ordinal = (n) => (n === 1 ? 'next' : `#${n}`);

function renderQueue() {
  const items = queue.items || [];
  $('.count').textContent = items.length ? `· ${items.length}` : '';
  $('.now').hidden = !queue.nowPlaying;
  if (queue.nowPlaying) $('.now-song').textContent = `${queue.nowPlaying.title} · ${queue.nowPlaying.name}`;
  $('.queue-empty').hidden = items.length > 0;
  $('.queue').innerHTML = items.map((i) => `
    <li class="${i.mine ? 'mine' : ''}">
      <span class="place">${i.place}</span>
      <div class="txt"><p class="t">${esc(i.title)}</p><p class="s">${esc(i.name)}${i.mine ? ' · you' : ''}${i.artist ? ` · ${esc(i.artist)}` : ''}</p></div>
      ${i.ready ? '' : `<span class="state${i.failed ? ' failed' : ''}">${esc(i.status)}</span>`}
      ${i.mine ? `<button class="btn back" data-remove="${esc(i.id)}">Take back</button>` : ''}
    </li>`).join('');
}

function renderSongs() {
  const mine = new Set((queue.items || []).filter((i) => i.mine).map((i) => i.songId));
  const words = filter.split(/\s+/).filter(Boolean);
  const list = songs.filter((s) => { const t = fold(`${s.title} ${s.artist} ${s.album}`); return words.every((w) => t.includes(w)); });
  $('.songs-empty').hidden = list.length > 0 || !songs.length;
  const q = $('.search').value.trim();
  const findThis = $('.find-this');
  findThis.hidden = !q || !queue.youtube;
  findThis.textContent = `Find “${q}” on YouTube`;
  $('.finder').hidden = !queue.youtube;
  $('.songs').innerHTML = list.map((s) => `
    <li>
      ${s.cover ? `<img class="cover" src="/api/songs/${encodeURIComponent(s.id)}/cover" alt="" loading="lazy">` : '<span class="cover none">♪</span>'}
      <div class="txt"><p class="t">${esc(s.title)}</p><p class="s">${esc(s.artist || ' ')}</p></div>
      ${mine.has(s.id) ? '<button class="btn queued" disabled>Queued</button>' : `<button class="btn add" data-add="${esc(s.id)}">Add</button>`}
    </li>`).join('');
}

/** Search YouTube for karaoke versions, as the library's "Add a song" does. */
async function find(q) {
  q = q.trim();
  if (!q) return;
  const out = $('.find-out');
  const ticket = ++findTicket;
  out.innerHTML = LOOKING;
  try {
    const r = await call(`/api/find?${new URLSearchParams({ q })}`);
    if (ticket !== findTicket) return;
    found = r;
    out.innerHTML = renderFound(found);
  } catch (err) {
    if (ticket === findTicket) out.innerHTML = noteHtml(err.message, true);
  }
}

/** Another song of the same name was meant: search its karaoke versions. */
async function pickSong(i) {
  const song = found.songs[i];
  const ticket = ++findTicket;
  found = { ...found, song, videos: [], best: null, loading: true };
  $('.find-out').innerHTML = renderFound(found);
  try {
    const r = await call(`/api/find/videos?${new URLSearchParams({ title: song.title, artist: song.artist || '', duration: song.duration || '' })}`);
    if (ticket !== findTicket) return;
    found = { ...found, ...r, songs: found.songs, loading: false };
  } catch (err) {
    found = { ...found, loading: false, error: err.message };
  }
  $('.find-out').innerHTML = renderFound(found);
}

function needName() {
  const name = nameInput.value.trim();
  if (name) return name;
  nameInput.classList.add('need');
  nameInput.focus();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  toast('Type your name first, so everyone knows who is up', true);
  return null;
}

document.addEventListener('click', async (e) => {
  const pick = e.target.closest('[data-song]');
  if (pick) return pickSong(Number(pick.dataset.song));
  const video = e.target.closest('[data-video]');
  if (video) {
    const name = needName();
    if (!name) return;
    const v = found.videos.find((x) => x.id === video.dataset.video);
    video.disabled = true;
    try {
      queue = await call('/api/songs/karaoke', { method: 'POST', body: JSON.stringify({ ...karaokeBody(found.song, v), name }) });
      queueJson = '';
      const mine = queue.items.find((i) => i.id === queue.added);
      toast(`Added! ${mine?.ready ? '' : 'It is downloading now. '}You're ${ordinal(mine?.place || queue.items.length)} in the queue`);
      found = null;
      $('.find-out').innerHTML = '';
      $('.find-q').value = '';
      render();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      video.disabled = false;
      toast(err.message, true);
    }
    return;
  }
  const add = e.target.closest('[data-add]');
  const back = e.target.closest('[data-remove]');
  if (add) {
    const name = needName();
    if (!name) return;
    add.disabled = true;
    try {
      queue = await call('/api/queue', { method: 'POST', body: JSON.stringify({ songId: add.dataset.add, name }) });
      const mine = queue.items.find((i) => i.id === queue.added);
      toast(mine ? `Added! You're ${ordinal(mine.place)} in the queue` : 'Added to the queue');
      render();
    } catch (err) {
      add.disabled = false;
      toast(err.message, true);
    }
  }
  if (back) {
    back.disabled = true;
    try {
      queue = await call(`/api/queue/${back.dataset.remove}`, { method: 'DELETE' });
      toast('Taken off the queue');
      render();
    } catch (err) {
      back.disabled = false;
      toast(err.message, true);
    }
  }
});

function render() { renderQueue(); renderSongs(); }

async function poll() {
  try {
    const q = await call('/api/queue');
    $('.offline').hidden = true;
    const json = JSON.stringify(q);
    if (json !== queueJson) {
      // A song that finished downloading joins the list of songs.
      const readyNow = q.items.some((i) => i.ready && !songs.some((s) => s.id === i.songId));
      queue = q;
      queueJson = json;
      render();
      if (readyNow) refreshSongs();
    }
  } catch {
    $('.offline').hidden = false;
  }
  setTimeout(poll, document.hidden ? 10000 : 3000);
}

async function refreshSongs() {
  try {
    songs = await call('/api/songs');
    renderSongs();
  } catch { /* poll() shows the offline note */ }
}

async function loadSongs() {
  await refreshSongs();
  setTimeout(loadSongs, 60000);
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) queueJson = ''; });
loadSongs();
poll();
