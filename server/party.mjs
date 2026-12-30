// Party queue: guests add songs from their phones, so nobody has to take over the computer
// between songs.
//
// The main server only listens on this computer (127.0.0.1). While party mode is on, a second,
// small server listens on the local network (port 7778 by default) and serves only the guest
// page, the list of songs, their covers, the queue, and the karaoke search (find a karaoke version
// on YouTube and add it, as in the library). Guests can add songs and take back their own; they
// can't delete songs, edit lyrics or change settings, because the guest server has no such routes
// at all. The host (the main server) can also reorder, remove and start songs.
//
// The queue is kept in memory and saved to <library>/.party.json, so a restart keeps it.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_QUEUE = 100;
const MAX_PER_GUEST = 3; // songs waiting per phone
const NAME_MAX = 30;
const MAX_DOWNLOADING = 5; // songs guests added from YouTube that are still downloading, all phones together
const SEARCHES_PER_MINUTE = 15; // per phone and per network address
const MAX_SEARCHING = 2; // YouTube searches running at once, all phones together

/** Can a queued song be sung yet? { ready, failed, status } from its library entry. */
export function readiness(s) {
  if (!s) return { ready: false, failed: true, status: 'No longer in the library' };
  if (s.kind === 'karaoke' && s.fetch?.state === 'running') {
    const st = s.fetch.stage;
    return { ready: false, status: st && st !== 'Downloading' ? `${st}…` : `Downloading ${s.fetch.progress || 0}%` };
  }
  if (s.kind === 'karaoke' && s.fetch?.state === 'error') return { ready: false, failed: true, status: 'Download failed' };
  if (s.lyricsState === 'none') return { ready: false, failed: true, status: 'No lyrics found' };
  return { ready: true };
}

/** The computer's address on the local network, for the guest link: Wi-Fi or Ethernet first. */
export function lanAddress(ifaces = os.networkInterfaces()) {
  const found = [];
  for (const [name, list] of Object.entries(ifaces)) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      const priv = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address);
      const wired = /^(en|eth|wl|wlan|wlp|enp|eno)/.test(name);
      // Virtual adapters (Docker, VPNs, bridges) last.
      const virtual = /^(docker|br-|veth|utun|tun|tap|vbox|vmnet|bridge|llw|awdl|lo)/.test(name);
      found.push({ address: a.address, rank: (priv ? 0 : 2) + (wired ? 0 : 1) + (virtual ? 4 : 0) });
    }
  }
  found.sort((a, b) => a.rank - b.rank);
  return found[0]?.address || null;
}

const cleanName = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);

export class Party {
  /**
   * @param o.file      where the queue is saved
   * @param o.port      the guest server's port
   * @param o.webDir    the web folder (guest page files are in web/guest)
   * @param o.songs     async () => the library's songs (publicSong objects)
   * @param o.song      async (id) => one song (publicSong) or null
   * @param o.coverFile async (id) => the cover image path of a song, or null
   * @param o.find      async ({ q } | { title, artist, duration }) => karaoke search results
   * @param o.addKaraoke async (body) => { song, duplicate }: add a karaoke video to the library
   * @param o.youtube   () => whether YouTube search works (yt-dlp installed)
   */
  constructor({ file, port, webDir, songs, song, coverFile, find, addKaraoke, youtube }) {
    this.file = file;
    this.port = port;
    this.webDir = webDir;
    this.songs = songs;
    this.song = song || (async (id) => (await songs()).find((x) => x.id === id) || null);
    this.coverFile = coverFile;
    this.find = find;
    this.addKaraoke = addKaraoke;
    this.youtube = youtube || (() => false);
    this.searching = 0;
    this.searchLog = new Map(); // phone id or address → times of recent searches
    this.on = false;
    this.items = []; // { id, songId, title, artist, name, guest, addedAt }
    this.nowPlaying = null;
    this.rev = 0; // goes up with every change, so pages can tell
    this.server = null;
    this.error = null;
    this.writing = Promise.resolve();
  }

  async load() {
    try {
      const s = JSON.parse(await fsp.readFile(this.file, 'utf8'));
      this.items = Array.isArray(s.items) ? s.items.filter((i) => i && i.id && i.songId) : [];
      this.nowPlaying = s.nowPlaying || null;
      if (s.on) await this.setOn(true);
    } catch { /* first time */ }
  }

  save() {
    this.rev++;
    const body = JSON.stringify({ on: this.on, items: this.items, nowPlaying: this.nowPlaying }, null, 2);
    const tmp = `${this.file}.${process.pid}.tmp`;
    this.writing = this.writing.then(() => fsp.writeFile(tmp, body).then(() => fsp.rename(tmp, this.file))).catch((e) => console.error('[party] save:', e.message));
    return this.writing;
  }

  get guestUrl() {
    const ip = lanAddress();
    return ip ? `http://${ip}:${this.port}/` : null;
  }

  /**
   * The state for a page: the queue (without who added what), whether each song can be sung yet
   * (one added from YouTube may still be downloading), and which items are `guest`'s.
   */
  async view(guest = null) {
    const items = await Promise.all(this.items.map(async (i, k) => ({
      id: i.id, songId: i.songId, title: i.title, artist: i.artist, name: i.name, place: k + 1,
      ...readiness(await this.song(i.songId).catch(() => null)),
      ...(guest ? { mine: i.guest === guest } : {}),
    })));
    return {
      on: this.on,
      rev: this.rev,
      url: this.on ? this.guestUrl : null,
      error: this.error,
      youtube: !!this.youtube(),
      nowPlaying: this.nowPlaying && { songId: this.nowPlaying.songId, title: this.nowPlaying.title, artist: this.nowPlaying.artist, name: this.nowPlaying.name },
      items,
    };
  }

  /** Songs a guest can pick: those that can be sung now (lyrics, and audio downloaded). */
  async singable() {
    return (await this.songs())
      .filter((s) => s.lyricsState !== 'none' && (s.kind !== 'karaoke' || s.fetch?.state === 'done'))
      .map((s) => ({ id: s.id, title: s.title, artist: s.artist || '', album: s.album || '', year: s.year || null, duration: s.duration || null, cover: !!s.coverUrl }));
  }

  /** Can `guest` add another song now? Throws when not. */
  checkRoom(guest) {
    if (this.items.length >= MAX_QUEUE) throw httpError(409, 'The queue is full');
    if (guest && this.items.filter((i) => i.guest === guest).length >= MAX_PER_GUEST) {
      throw httpError(409, `You already have ${MAX_PER_GUEST} songs waiting: sing one first`);
    }
  }

  /** Queue a song. `pending`: it may still be downloading (just added from YouTube). */
  async add({ songId, name, guest = null, pending = false }) {
    let song;
    if (pending) {
      const s = await this.song(songId);
      song = s && { id: s.id, title: s.title, artist: s.artist || '' };
    } else {
      song = (await this.singable()).find((s) => s.id === songId);
    }
    if (!song) throw httpError(404, 'That song is not in the library, or not ready to sing yet');
    this.checkRoom(guest);
    const item = {
      id: crypto.randomBytes(6).toString('hex'),
      songId, title: song.title, artist: song.artist,
      name: cleanName(name) || (guest ? 'Guest' : 'Host'),
      guest, addedAt: new Date().toISOString(),
    };
    this.items.push(item);
    await this.save();
    console.log(`[party] ${item.name} added “${item.title}” (${this.items.length} in the queue)`);
    return item;
  }

  async remove(id, guest = null) {
    const k = this.items.findIndex((i) => i.id === id);
    if (k < 0) throw httpError(404, 'Not in the queue any more');
    if (guest && this.items[k].guest !== guest) throw httpError(403, 'You can only take back your own songs');
    this.items.splice(k, 1);
    await this.save();
  }

  async move(id, to) {
    const k = this.items.findIndex((i) => i.id === id);
    if (k < 0) throw httpError(404, 'Not in the queue any more');
    const [item] = this.items.splice(k, 1);
    this.items.splice(Math.max(0, Math.min(this.items.length, Math.round(Number(to) || 0))), 0, item);
    await this.save();
  }

  /** Take an item off the queue to sing it now. */
  async start(id) {
    const k = this.items.findIndex((i) => i.id === id);
    if (k < 0) throw httpError(404, 'Not in the queue any more');
    const r = readiness(await this.song(this.items[k].songId).catch(() => null));
    if (!r.ready) throw httpError(409, `“${this.items[k].title}” can't be sung yet: ${r.status.toLowerCase()}`);
    const [item] = this.items.splice(k, 1);
    this.nowPlaying = { ...item, startedAt: new Date().toISOString() };
    await this.save();
    return item;
  }

  /** A song was deleted from the library. */
  async dropSong(songId) {
    const before = this.items.length;
    this.items = this.items.filter((i) => i.songId !== songId);
    if (this.nowPlaying?.songId === songId) this.nowPlaying = null;
    if (this.items.length !== before) await this.save();
  }

  async setOn(on) {
    on = !!on;
    if (on && !this.server) {
      this.error = null;
      const server = http.createServer((req, res) => this.handleGuest(req, res).catch((e) => {
        if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong' });
        else res.destroy();
        if (!e.status) console.error('[party]', e);
      }));
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(this.port, '0.0.0.0', resolve);
        });
      } catch (e) {
        this.error = e.code === 'EADDRINUSE' ? `Port ${this.port} is in use by another program` : e.message;
        this.on = false;
        console.error(`[party] could not open the guest page: ${this.error}`);
        this.rev++;
        return;
      }
      this.server = server;
      console.log(`[party] guests can add songs at ${this.guestUrl || `port ${this.port} (no network address found)`}`);
    } else if (!on && this.server) {
      const s = this.server;
      this.server = null;
      s.closeAllConnections?.();
      await new Promise((r) => s.close(() => r()));
      console.log('[party] guest page closed');
    }
    this.on = on;
    await this.save();
  }

  // ---------- The guest server: only what a phone needs ----------

  async handleGuest(req, res) {
    const url = new URL(req.url, 'http://guest');
    const p = url.pathname;
    const guest = guestToken(req);

    if (req.method === 'GET' && (p === '/' || p === '/guest' || p === '/index.html')) return this.serveStatic(res, 'guest.html', 'text/html; charset=utf-8');
    if (req.method === 'GET' && p === '/guest.js') return this.serveStatic(res, 'guest.js', 'text/javascript; charset=utf-8');
    if (req.method === 'GET' && /^\/fonts\/[a-z0-9-]+\.woff2$/.test(p)) return this.serveStatic(res, `../${p.slice(1)}`, 'font/woff2');
    if (req.method === 'GET' && p === '/guest.css') return this.serveStatic(res, 'guest.css', 'text/css; charset=utf-8');
    if (req.method === 'GET' && p === '/finder.js') return this.serveStatic(res, '../js/finder.js', 'text/javascript; charset=utf-8');

    if (req.method === 'GET' && p === '/api/songs') return send(res, 200, await this.singable());
    const cover = p.match(/^\/api\/songs\/([\w-]{1,64})\/cover$/);
    if (req.method === 'GET' && cover) {
      const file = await this.coverFile(cover[1]);
      if (!file) return send(res, 404, { error: 'No cover' });
      const type = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp' }[path.extname(file).toLowerCase()] || 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'private, max-age=86400', ...SECURITY });
      return fs.createReadStream(file).pipe(res);
    }

    if (p === '/api/queue' && req.method === 'GET') return send(res, 200, await this.view(guest));
    if (p === '/api/queue' && req.method === 'POST') {
      if (!guest) throw httpError(400, 'Reload the page and try again');
      const body = await readJson(req);
      const item = await this.add({ songId: String(body.songId || ''), name: body.name, guest });
      return send(res, 201, { ...(await this.view(guest)), added: item.id });
    }
    const one = p.match(/^\/api\/queue\/([\da-f]{12})$/);
    if (one && req.method === 'DELETE') {
      await this.remove(one[1], guest || '-');
      return send(res, 200, await this.view(guest));
    }

    // Find a karaoke version on YouTube, as in the library.
    if (req.method === 'GET' && (p === '/api/find' || p === '/api/find/videos')) {
      if (!guest) throw httpError(400, 'Reload the page and try again');
      if (!this.find || !this.youtube()) throw httpError(409, 'Searching YouTube is not set up on the karaoke computer');
      this.checkSearchRate(guest, req.socket.remoteAddress);
      if (this.searching >= MAX_SEARCHING) throw httpError(429, 'Others are searching too: try again in a few seconds');
      this.searching++;
      try {
        const q = url.searchParams;
        return send(res, 200, await this.find(p === '/api/find'
          ? { q: q.get('q') }
          : { title: q.get('title'), artist: q.get('artist'), duration: q.get('duration') }));
      } finally {
        this.searching--;
      }
    }
    if (req.method === 'POST' && p === '/api/songs/karaoke') {
      if (!guest) throw httpError(400, 'Reload the page and try again');
      if (!this.addKaraoke || !this.youtube()) throw httpError(409, 'Adding from YouTube is not set up on the karaoke computer');
      const body = await readJson(req);
      const name = cleanName(body.name);
      if (!name) throw httpError(400, 'Type your name first');
      this.checkRoom(guest);
      const downloading = (await this.view()).items.filter((i) => !i.ready && !i.failed).length;
      if (downloading >= MAX_DOWNLOADING) throw httpError(429, 'Several songs are still downloading: try again in a minute');
      const { song, duplicate } = await this.addKaraoke(body);
      const queued = this.items.find((i) => i.songId === song.id && i.guest === guest);
      if (queued) throw httpError(409, 'That song is already in the queue for you');
      const item = await this.add({ songId: song.id, name, guest, pending: true });
      console.log(`[party] ${name} added “${song.title}” from YouTube${duplicate ? ' (already in the library)' : ''}`);
      return send(res, 201, { ...(await this.view(guest)), added: item.id, duplicate });
    }
    return send(res, 404, { error: 'Not found' });
  }

  /** At most SEARCHES_PER_MINUTE YouTube searches a minute per phone, and per network address. */
  checkSearchRate(guest, address) {
    const now = Date.now();
    for (const key of [`g:${guest}`, `a:${address}`]) {
      const recent = (this.searchLog.get(key) || []).filter((t) => now - t < 60_000);
      if (recent.length >= SEARCHES_PER_MINUTE) throw httpError(429, 'That was a lot of searches: wait a minute and try again');
      recent.push(now);
      this.searchLog.set(key, recent);
    }
    if (this.searchLog.size > 500) for (const [k, v] of this.searchLog) if (!v.some((t) => now - t < 60_000)) this.searchLog.delete(k);
  }

  async serveStatic(res, name, type) {
    const body = await fsp.readFile(path.join(this.webDir, 'guest', name));
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...SECURITY });
    res.end(body);
  }
}

const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  // Video thumbnails come from YouTube, song covers from Apple (the karaoke search results).
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data: https://i.ytimg.com https://*.mzstatic.com; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'",
};

/** A phone's random id (made by the guest page and kept there): which queued songs are its own. */
function guestToken(req) {
  const t = String(req.headers['x-guest'] || '');
  return /^[\w-]{16,64}$/.test(t) ? t : null;
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY });
  res.end(JSON.stringify(body));
}

function readJson(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(httpError(413, 'Too much data')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(httpError(400, 'Bad request')); }
    });
    req.on('error', reject);
  });
}
