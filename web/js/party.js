// Party queue on the host: the panel in the library (party mode, QR code, the queue) and the
// "Next up" bar in the sing view when a song ends. Guests add songs from the party server's page
// (server/party.mjs, web/guest/).

import { api, esc, toast } from './api.js';

const AUTOPLAY = 'karaoke.autoplay';

/** Start a queued song: take it off the queue, open it, and play it once it has loaded. */
export async function startQueued(item) {
  const r = await api.queueStart(item.id);
  sessionStorage.setItem(AUTOPLAY, JSON.stringify({ id: r.started.songId, singer: r.started.name || null }));
  const hash = `#/sing/${r.started.songId}`;
  if (location.hash === hash) window.dispatchEvent(new HashChangeEvent('hashchange')); // the same song again
  else location.hash = hash;
}

/**
 * Was this song opened from the queue? Then it plays by itself, sung by the guest who asked for
 * it: returns { singer } (the name they gave), or null. Asks once.
 */
export function takeAutoplay(id) {
  let want = null;
  try { want = JSON.parse(sessionStorage.getItem(AUTOPLAY)); } catch { /* none */ }
  if (want?.id !== id) return null;
  sessionStorage.removeItem(AUTOPLAY);
  return { singer: want.singer || null };
}

const qrSrc = (state) => `/api/party/qr?u=${encodeURIComponent(state.url || '')}`;

/** The library's party panel, and the "Up next" banner above the songs. */
export class PartyPanel {
  constructor(root) {
    this.root = root; // the library view
    this.state = null;
    this.timer = null;
    this.panel = root.querySelector('.party');
    this.banner = root.querySelector('.up-next');
    this.button = root.querySelector('.party-btn');
    this.button.addEventListener('click', () => this.toggle());
    root.addEventListener('click', (e) => this.onClick(e));
  }

  show() { this.poll(); }
  hide() { clearTimeout(this.timer); }

  toggle(open = this.panel.hidden) {
    this.panel.hidden = !open;
    this.button.setAttribute('aria-expanded', String(open));
    this.render();
  }

  async poll() {
    clearTimeout(this.timer);
    try {
      const s = await api.party();
      const json = JSON.stringify(s);
      if (json !== this.json) { this.state = s; this.json = json; this.render(); }
    } catch { /* the library shows server errors */ }
    this.timer = setTimeout(() => this.poll(), 3000);
  }

  render() {
    const s = this.state;
    if (!s) return;
    const items = s.items || [];
    this.button.textContent = s.on ? `Party${items.length ? ` · ${items.length}` : ''}` : 'Party';
    this.button.classList.toggle('on', s.on);

    // Up next, above the songs (also with the panel closed): the first song that can be sung.
    // One a guest just added from YouTube may still be downloading: it's passed over until ready.
    const next = items.find((i) => i.ready);
    const waiting = !next && items.find((i) => !i.failed);
    this.banner.hidden = !next && !waiting;
    if (waiting) {
      this.banner.innerHTML = `
        <span class="un-label">Up next</span>
        <span class="un-song"><b>${esc(waiting.title)}</b>${waiting.artist ? ` · ${esc(waiting.artist)}` : ''}</span>
        <span class="un-name">${esc(waiting.name)}</span>
        <span class="tag busy">${esc(waiting.status)}</span>`;
    } else if (next) {
      this.banner.innerHTML = `
        <span class="un-label">Up next</span>
        <span class="un-song"><b>${esc(next.title)}</b>${next.artist ? ` · ${esc(next.artist)}` : ''}</span>
        <span class="un-name">${esc(next.name)}</span>
        ${items.length > 1 ? `<span class="un-more">+${items.length - 1} more</span>` : ''}
        <button class="btn primary" data-party="start" data-item="${esc(next.id)}">Sing now</button>`;
    }

    if (this.panel.hidden) return;
    if (!s.on) {
      this.panel.innerHTML = `
        <div class="party-off">
          <div>
            <h2>Party mode</h2>
            <p>Guests scan a QR code with their phone (on the same Wi-Fi), pick songs from this library under their name, and see the queue. When a song ends, the next one starts by itself.</p>
            ${s.error ? `<p class="warn">${esc(s.error)}</p>` : ''}
            <p class="hint">Guests can only add songs and take back their own: they can't delete songs, edit lyrics or change settings. Your computer may ask to allow incoming connections for Node: allow it, or phones can't connect.</p>
          </div>
          <button class="btn primary" data-party="on">Turn on party mode</button>
        </div>
        ${items.length ? this.queueHtml(items) : ''}`;
      return;
    }
    this.panel.innerHTML = `
      <div class="party-on">
        <div class="party-join">
          ${s.url ? `<img class="qr" src="${qrSrc(s)}" alt="QR code for ${esc(s.url)}" width="180" height="180">
            <p class="join-url"><span>Or type</span><b>${esc(s.url.replace(/\/$/, ''))}</b></p>`
            : '<p class="warn">This computer has no network address. Connect it to the Wi-Fi the guests are on.</p>'}
          <button class="btn ghost" data-party="off">Turn off party mode</button>
        </div>
        ${this.queueHtml(items)}
      </div>`;
  }

  queueHtml(items) {
    if (!items.length) return '<div class="party-queue"><h3>Queue</h3><p class="hint">Nobody is waiting yet. Songs guests add show up here.</p></div>';
    return `
      <div class="party-queue">
        <h3>Queue · ${items.length}</h3>
        <ol>
          ${items.map((i, k) => `
            <li>
              <span class="pq-place">${k + 1}</span>
              <span class="pq-text"><b>${esc(i.title)}</b><small>${esc(i.name)}${i.artist ? ` · ${esc(i.artist)}` : ''}</small></span>
              ${i.ready ? '' : `<span class="tag ${i.failed ? 'err' : 'busy'}">${esc(i.status)}</span>`}
              <button class="btn mini" data-party="up" data-item="${esc(i.id)}" data-index="${k - 1}" title="Move up" aria-label="Move up" ${k === 0 ? 'disabled' : ''}>↑</button>
              <button class="btn mini" data-party="down" data-item="${esc(i.id)}" data-index="${k + 1}" title="Move down" aria-label="Move down" ${k === items.length - 1 ? 'disabled' : ''}>↓</button>
              <button class="btn mini danger" data-party="remove" data-item="${esc(i.id)}" title="Remove from the queue" aria-label="Remove from the queue">✕</button>
              <button class="btn" data-party="start" data-item="${esc(i.id)}" ${i.ready ? '' : 'disabled'}>Sing</button>
            </li>`).join('')}
        </ol>
      </div>`;
  }

  async onClick(e) {
    const b = e.target.closest('[data-party]');
    if (!b) return;
    const act = b.dataset.party, id = b.dataset.item;
    b.disabled = true;
    try {
      if (act === 'on' || act === 'off') {
        this.state = await api.setParty(act === 'on');
        this.json = '';
        if (act === 'on' && !this.state.on) toast(`Could not open the guest page: ${this.state.error}`, 'error');
      } else if (act === 'up' || act === 'down') this.state = await api.queueMove(id, Number(b.dataset.index));
      else if (act === 'remove') this.state = await api.queueRemove(id);
      else if (act === 'start') { await startQueued({ id }); return; }
      this.render();
    } catch (err) {
      toast(err.message, 'error');
      this.poll();
    } finally {
      b.disabled = false;
    }
  }
}

/**
 * The sing view's "Next up" bar: when a song ends, the next queued song with a countdown (longer
 * while the score is being revealed), then it starts. The host can start it now, skip it (it
 * leaves the queue) or wait. With party mode on and nobody waiting, it shows the QR code.
 */
export class NextUp {
  constructor(root) {
    this.root = root; // the sing view
    this.el = document.createElement('div');
    this.el.className = 'next-up';
    this.el.hidden = true;
    root.append(this.el);
    this.el.addEventListener('click', (e) => this.onClick(e));
    this.timer = null;
    this.item = null;
  }

  /** A song ended. `scoring`: a score is being revealed, so give it time. */
  async songEnded({ scoring }) {
    this.cancel();
    let s;
    try { s = await api.party(); } catch { return; }
    this.state = s;
    this.item = s.items?.find((i) => i.ready) || null;
    this.pending = !this.item && s.items?.find((i) => !i.failed) || null;
    if (!this.item && !this.pending && !s.on) return;
    this.left = this.item ? (scoring ? 20 : 10) : 0;
    this.render();
    if (this.item) this.tick();
    else if (this.pending) this.waitTimer = setTimeout(() => this.songEnded({ scoring: false }), 3000); // still downloading
  }

  tick() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (--this.left <= 0) return this.start();
      this.render();
      this.tick();
    }, 1000);
  }

  render() {
    const s = this.state, i = this.item;
    const qr = s?.on && s.url ? `<div class="nu-qr"><img src="${qrSrc(s)}" alt="QR code to add songs" width="96" height="96"><span>Add a song:<br>scan with your phone</span></div>` : '';
    const p = this.pending;
    this.el.innerHTML = !i && p ? `
      <div class="nu-main">
        <span class="nu-label">Next, when it's ready</span>
        <span class="nu-song"><b>${esc(p.title)}</b>${p.artist ? ` · ${esc(p.artist)}` : ''}</span>
        <span class="nu-name">${esc(p.name)} · ${esc(p.status)}</span>
        <div class="nu-actions"><button class="btn ghost" data-nu="close">Close</button></div>
      </div>${qr}` : i ? `
      <div class="nu-main">
        <span class="nu-label">Next${this.left > 0 ? ` in <b class="nu-count">${this.left}</b>` : ''}</span>
        <span class="nu-song"><b>${esc(i.title)}</b>${i.artist ? ` · ${esc(i.artist)}` : ''}</span>
        <span class="nu-name">${esc(i.name)}</span>
        <div class="nu-actions">
          <button class="btn primary" data-nu="start">Sing now</button>
          <button class="btn" data-nu="skip" title="Take it off the queue">Skip</button>
          ${this.left > 0 ? '<button class="btn ghost" data-nu="wait">Wait</button>' : ''}
        </div>
      </div>${qr}` : `
      <div class="nu-main"><span class="nu-label">The queue is empty</span><span class="nu-song">Pick the next song from the phone, or the library.</span>
        <div class="nu-actions"><button class="btn ghost" data-nu="close">Close</button></div></div>${qr}`;
    this.el.hidden = false;
  }

  async start() {
    const item = this.item;
    this.cancel();
    if (!item) return;
    try { await startQueued(item); } catch (e) { toast(e.message, 'error'); }
  }

  async onClick(e) {
    const act = e.target.closest('[data-nu]')?.dataset.nu;
    if (!act) return;
    if (act === 'start') return this.start();
    if (act === 'wait') { clearTimeout(this.timer); this.left = 0; return this.render(); }
    if (act === 'close') return this.cancel();
    if (act === 'skip') {
      try {
        await api.queueRemove(this.item.id);
        toast(`Skipped “${this.item.title}”`);
      } catch (err) { toast(err.message, 'error'); }
      return this.songEnded({ scoring: false });
    }
  }

  cancel() {
    clearTimeout(this.timer);
    clearTimeout(this.waitTimer);
    this.timer = null;
    this.item = null;
    this.pending = null;
    this.el.hidden = true;
  }
}
