// The party guest page: pick a song from the karaoke library under your name, see the queue and
// your place in it. Served by the party server (server/party.mjs) to phones on the same network.

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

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
let filter = '';

const nameInput = $('.name');
nameInput.value = localStorage.getItem('party.name') || '';
nameInput.addEventListener('input', () => { localStorage.setItem('party.name', nameInput.value.trim()); nameInput.classList.remove('need'); });
nameInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') nameInput.blur(); });
$('.search').addEventListener('input', (e) => { filter = fold(e.target.value.trim()); renderSongs(); });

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
      ${i.mine ? `<button class="btn back" data-remove="${esc(i.id)}">Take back</button>` : ''}
    </li>`).join('');
}

function renderSongs() {
  const mine = new Set((queue.items || []).filter((i) => i.mine).map((i) => i.songId));
  const list = songs.filter((s) => !filter || fold(`${s.title} ${s.artist} ${s.album}`).includes(filter));
  $('.songs-empty').hidden = list.length > 0 || !songs.length;
  $('.songs').innerHTML = list.map((s) => `
    <li>
      ${s.cover ? `<img class="cover" src="/api/songs/${encodeURIComponent(s.id)}/cover" alt="" loading="lazy">` : '<span class="cover none">♪</span>'}
      <div class="txt"><p class="t">${esc(s.title)}</p><p class="s">${esc(s.artist || ' ')}</p></div>
      ${mine.has(s.id) ? '<button class="btn queued" disabled>Queued</button>' : `<button class="btn add" data-add="${esc(s.id)}">Add</button>`}
    </li>`).join('');
}

document.addEventListener('click', async (e) => {
  const add = e.target.closest('[data-add]');
  const back = e.target.closest('[data-remove]');
  if (add) {
    const name = nameInput.value.trim();
    if (!name) {
      nameInput.classList.add('need');
      nameInput.focus();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      toast('Type your name first, so everyone knows who is up', true);
      return;
    }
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
    if (q.rev !== queue.rev) { queue = q; render(); }
  } catch {
    $('.offline').hidden = false;
  }
  setTimeout(poll, document.hidden ? 10000 : 3000);
}

async function loadSongs() {
  try {
    songs = await call('/api/songs');
    renderSongs();
  } catch { /* poll() shows the offline note */ }
  setTimeout(loadSongs, 60000);
}

document.addEventListener('visibilitychange', () => { if (!document.hidden) { queue.rev = -1; } });
loadSongs();
poll();
