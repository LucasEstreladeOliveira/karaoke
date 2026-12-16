#!/usr/bin/env node
// Karaoke server: song library, stem separation jobs (Demucs), lyrics lookup.
// Zero npm dependencies: needs only Node 20+. Demucs is optional.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WEB = path.join(ROOT, 'web');
const PORT = Number(process.env.KARAOKE_PORT) || 7777;
const HOST = process.env.KARAOKE_HOST || '127.0.0.1';
const LIBRARY = process.env.KARAOKE_LIBRARY || defaultLibrary();
const MODEL = process.env.KARAOKE_DEMUCS_MODEL || 'htdemucs';
const DEVICE = process.env.KARAOKE_DEMUCS_DEVICE || ''; // cpu | cuda | mps ('' = Demucs decides)

const AUDIO_EXT = new Set(['.mp3', '.wav', '.flac', '.ogg', '.m4a', '.aac', '.opus', '.webm']);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.opus': 'audio/ogg', '.webm': 'audio/webm',
  '.lrc': 'text/plain; charset=utf-8',
};

function defaultLibrary() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library/Application Support/Karaoke/library');
  if (process.platform === 'linux') {
    const data = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share');
    return path.join(data, 'karaoke/library');
  }
  return path.join(ROOT, 'library');
}

// ---------- Demucs detection ----------

let demucsBin = null;
let demucsChecked = 0;

function tryCommand(cmd, args) {
  return new Promise((resolve) => {
    let p;
    try { p = spawn(cmd, args, { stdio: 'ignore' }); } catch { return resolve(false); }
    p.on('error', () => resolve(false));
    p.on('exit', (code) => resolve(code === 0));
  });
}

async function findDemucs(force = false) {
  if (demucsBin && !force) return demucsBin;
  if (!force && Date.now() - demucsChecked < 30_000) return demucsBin;
  demucsChecked = Date.now();
  const candidates = [
    process.env.KARAOKE_DEMUCS,
    'demucs',
    path.join(os.homedir(), '.local/bin/demucs'),
  ].filter(Boolean);
  for (const c of candidates) {
    if (await tryCommand(c, ['--help'])) { demucsBin = c; return c; }
  }
  demucsBin = null;
  return null;
}

// ---------- Library storage ----------

const songDir = (id) => path.join(LIBRARY, id);
const validId = (id) => /^[a-z0-9-]{6,40}$/.test(id);

async function readMeta(id) {
  const raw = await fsp.readFile(path.join(songDir(id), 'meta.json'), 'utf8');
  return JSON.parse(raw);
}

async function writeMeta(meta) {
  const file = path.join(songDir(meta.id), 'meta.json');
  const tmp = file + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(meta, null, 2));
  await fsp.rename(tmp, file);
}

async function readLyrics(id) {
  try { return await fsp.readFile(path.join(songDir(id), 'lyrics.lrc'), 'utf8'); }
  catch { return ''; }
}

async function listSongs() {
  await fsp.mkdir(LIBRARY, { recursive: true });
  const entries = await fsp.readdir(LIBRARY, { withFileTypes: true });
  const songs = [];
  for (const e of entries) {
    if (!e.isDirectory() || !validId(e.name)) continue;
    try {
      const meta = await readMeta(e.name);
      const lyrics = await readLyrics(e.name);
      songs.push(publicSong(meta, lyrics));
    } catch { /* skip broken entries */ }
  }
  songs.sort((a, b) => a.title.localeCompare(b.title));
  return songs;
}

function publicSong(meta, lyrics) {
  const hasTimestamps = /\[\d+:\d+(?:[.:]\d+)?\]/.test(lyrics);
  return {
    ...meta,
    lyricsState: !lyrics.trim() ? 'none' : hasTimestamps ? 'synced' : 'plain',
    audio: {
      original: `/api/songs/${meta.id}/audio/original`,
      instrumental: meta.stems?.state === 'done' ? `/api/songs/${meta.id}/audio/instrumental` : null,
      vocals: meta.stems?.state === 'done' ? `/api/songs/${meta.id}/audio/vocals` : null,
    },
  };
}

function guessTitle(filename) {
  const base = path.basename(filename, path.extname(filename)).replace(/[_]+/g, ' ').trim();
  const m = base.match(/^(.+?)\s+-\s+(.+)$/);
  if (m) return { artist: m[1].trim(), title: m[2].trim() };
  return { artist: '', title: base || 'Untitled' };
}

// ---------- Separation queue ----------

const queue = [];
let working = false;

function enqueue(id) {
  if (!queue.includes(id)) queue.push(id);
  pump();
}

async function pump() {
  if (working) return;
  const id = queue.shift();
  if (!id) return;
  working = true;
  try { await separate(id); }
  catch (err) { console.error(`[separate ${id}]`, err); }
  finally { working = false; pump(); }
}

async function setStems(id, patch) {
  const meta = await readMeta(id);
  meta.stems = { ...(meta.stems || {}), ...patch };
  await writeMeta(meta);
  return meta;
}

async function separate(id) {
  const bin = await findDemucs(true);
  if (!bin) {
    await setStems(id, { state: 'error', error: 'Demucs is not installed. Run scripts/install-demucs.sh.' });
    return;
  }
  const meta = await readMeta(id);
  const dir = songDir(id);
  const input = path.join(dir, meta.original);
  const outRoot = path.join(dir, '.stems-tmp');
  await fsp.rm(outRoot, { recursive: true, force: true });
  await setStems(id, { state: 'running', progress: 0, error: null, model: MODEL });

  const args = ['--two-stems=vocals', '-n', MODEL, '--mp3', '--mp3-bitrate', '256', '-o', outRoot];
  if (DEVICE) args.push('-d', DEVICE);
  args.push(input);

  console.log(`[separate ${id}] ${bin} ${args.join(' ')}`);
  const started = Date.now();
  let lastWrite = 0;
  let tail = '';

  const code = await new Promise((resolve) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const onData = async (buf) => {
      const text = buf.toString();
      tail = (tail + text).slice(-4000);
      const matches = [...text.matchAll(/(\d{1,3})%\|/g)];
      if (matches.length && Date.now() - lastWrite > 1000) {
        lastWrite = Date.now();
        const pct = Math.min(99, Number(matches[matches.length - 1][1]));
        setStems(id, { progress: pct }).catch(() => {});
      }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('error', (e) => { tail += `\n${e.message}`; resolve(-1); });
    p.on('exit', resolve);
  });

  if (code !== 0) {
    const lastLines = tail.trim().split('\n').slice(-4).join('\n');
    await setStems(id, { state: 'error', error: `Demucs failed (exit ${code}):\n${lastLines}` });
    return;
  }

  const stemBase = path.join(outRoot, MODEL, path.basename(meta.original, path.extname(meta.original)));
  await fsp.rename(path.join(stemBase, 'no_vocals.mp3'), path.join(dir, 'instrumental.mp3'));
  await fsp.rename(path.join(stemBase, 'vocals.mp3'), path.join(dir, 'vocals.mp3'));
  await fsp.rm(outRoot, { recursive: true, force: true });
  await fsp.rm(path.join(dir, 'melody.json'), { force: true }); // re-extract from the clean vocals
  await setStems(id, { state: 'done', progress: 100, seconds: Math.round((Date.now() - started) / 1000) });
  console.log(`[separate ${id}] done in ${Math.round((Date.now() - started) / 1000)}s`);
}

async function resumeQueue() {
  for (const s of await listSongs()) {
    if (s.stems?.state === 'running' || s.stems?.state === 'queued') {
      await setStems(s.id, { state: 'queued', progress: 0 });
      queue.push(s.id);
    }
  }
  pump();
}

// ---------- HTTP helpers ----------

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== 'string' && !Buffer.isBuffer(body);
  const data = isJson ? JSON.stringify(body) : body;
  res.writeHead(status, {
    'Content-Type': isJson ? 'application/json' : 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(data);
}

async function readJson(req, limit = 2_000_000) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

async function serveFile(req, res, file, cache = 'no-cache') {
  let stat;
  try { stat = await fsp.stat(file); } catch { return send(res, 404, 'Not found'); }
  if (!stat.isFile()) return send(res, 404, 'Not found');
  const type = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range) {
    let start = range[1] ? Number(range[1]) : 0;
    let end = range[2] ? Number(range[2]) : stat.size - 1;
    if (!range[1] && range[2]) { start = stat.size - Number(range[2]); end = stat.size - 1; }
    if (start > end || end >= stat.size) {
      res.writeHead(416, { 'Content-Range': `bytes */${stat.size}` });
      return res.end();
    }
    res.writeHead(206, {
      'Content-Type': type, 'Content-Length': end - start + 1, 'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${stat.size}`, 'Cache-Control': cache,
    });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': stat.size, 'Accept-Ranges': 'bytes', 'Cache-Control': cache });
  fs.createReadStream(file).pipe(res);
}

// ---------- Routes ----------

async function handleApi(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"

  if (parts[0] === 'status' && req.method === 'GET') {
    const bin = await findDemucs();
    return send(res, 200, { demucs: !!bin, model: MODEL, library: LIBRARY, platform: process.platform, queue: queue.length + (working ? 1 : 0) });
  }

  if (parts[0] === 'lyrics' && parts[1] === 'search' && req.method === 'GET') {
    const q = url.searchParams.get('q') || '';
    const track = url.searchParams.get('track') || '';
    const artist = url.searchParams.get('artist') || '';
    const qs = new URLSearchParams();
    if (track) qs.set('track_name', track);
    if (artist) qs.set('artist_name', artist);
    if (!track && q) qs.set('q', q);
    if (![...qs.keys()].length) return send(res, 400, { error: 'Give a song title or a search query' });
    try {
      const r = await fetch(`https://lrclib.net/api/search?${qs}`, {
        headers: { 'User-Agent': 'LocalKaraoke/0.1' },
        signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok) return send(res, 502, { error: `LRCLIB answered ${r.status}` });
      const list = await r.json();
      return send(res, 200, list.slice(0, 20).map((x) => ({
        id: x.id, title: x.trackName, artist: x.artistName, album: x.albumName,
        duration: x.duration, synced: x.syncedLyrics || null, plain: x.plainLyrics || null,
      })));
    } catch (e) {
      return send(res, 502, { error: `Could not reach LRCLIB: ${e.message}` });
    }
  }

  if (parts[0] !== 'songs') return send(res, 404, { error: 'Unknown endpoint' });

  // /api/songs
  if (parts.length === 1) {
    if (req.method === 'GET') return send(res, 200, await listSongs());
    if (req.method === 'POST') return createSong(req, res, url);
    return send(res, 405, { error: 'Method not allowed' });
  }

  const id = parts[1];
  if (!validId(id)) return send(res, 400, { error: 'Bad song id' });
  let meta;
  try { meta = await readMeta(id); } catch { return send(res, 404, { error: 'Song not found' }); }

  // /api/songs/:id
  if (parts.length === 2) {
    if (req.method === 'GET') {
      const lyrics = await readLyrics(id);
      return send(res, 200, { ...publicSong(meta, lyrics), lyrics });
    }
    if (req.method === 'PATCH') {
      const body = await readJson(req);
      if (typeof body.title === 'string') meta.title = body.title.trim().slice(0, 200) || meta.title;
      if (typeof body.artist === 'string') meta.artist = body.artist.trim().slice(0, 200);
      if (typeof body.offset === 'number' && Number.isFinite(body.offset)) meta.offset = Math.max(-30, Math.min(30, body.offset));
      if (typeof body.duration === 'number' && Number.isFinite(body.duration)) meta.duration = body.duration;
      if (body.lastScore && typeof body.lastScore.score === 'number') {
        const entry = { score: Math.max(0, Math.min(100, Math.round(body.lastScore.score))), grade: String(body.lastScore.grade || '').slice(0, 2), at: new Date().toISOString() };
        if (['easy', 'medium', 'hard', 'expert'].includes(body.lastScore.level)) entry.level = body.lastScore.level;
        meta.lastScore = entry;
        if (!meta.bestScore || entry.score > meta.bestScore.score) meta.bestScore = entry;
      }
      await writeMeta(meta);
      if (typeof body.lyrics === 'string') {
        await fsp.writeFile(path.join(songDir(id), 'lyrics.lrc'), body.lyrics.slice(0, 500_000));
      }
      const lyrics = await readLyrics(id);
      return send(res, 200, { ...publicSong(meta, lyrics), lyrics });
    }
    if (req.method === 'DELETE') {
      const qi = queue.indexOf(id);
      if (qi >= 0) queue.splice(qi, 1);
      if (meta.stems?.state === 'running') return send(res, 409, { error: 'Wait for separation to finish first' });
      await fsp.rm(songDir(id), { recursive: true, force: true });
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  // /api/songs/:id/separate
  if (parts[2] === 'separate' && req.method === 'POST') {
    if (!(await findDemucs(true))) return send(res, 409, { error: 'Demucs is not installed. Run scripts/install-demucs.sh, then try again.' });
    if (meta.stems?.state === 'running' || meta.stems?.state === 'queued') return send(res, 200, { ok: true });
    await setStems(id, { state: 'queued', progress: 0, error: null });
    enqueue(id);
    return send(res, 202, { ok: true });
  }

  // /api/songs/:id/melody  (reference pitch track for scoring, shared with the Linux app)
  if (parts[2] === 'melody') {
    const file = path.join(songDir(id), 'melody.json');
    if (req.method === 'GET') {
      try { return send(res, 200, JSON.parse(await fsp.readFile(file, 'utf8'))); }
      catch { return send(res, 404, { error: 'No melody yet' }); }
    }
    if (req.method === 'PUT') {
      const body = await readJson(req, 20_000_000);
      if (body.version !== 1 || !Array.isArray(body.f0) || typeof body.hop !== 'number') return send(res, 400, { error: 'Bad melody' });
      await fsp.writeFile(file, JSON.stringify({ version: 1, algo: Number(body.algo) || 1, source: ['mix', 'split'].includes(body.source) ? body.source : 'stems', hop: body.hop, f0: body.f0 }));
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  // /api/songs/:id/audio/:which
  if (parts[2] === 'audio' && req.method === 'GET') {
    const which = parts[3];
    const file = which === 'original' ? meta.original
      : which === 'instrumental' ? 'instrumental.mp3'
      : which === 'vocals' ? 'vocals.mp3' : null;
    if (!file) return send(res, 404, { error: 'Unknown track' });
    return serveFile(req, res, path.join(songDir(id), file), 'private, max-age=3600');
  }

  return send(res, 404, { error: 'Unknown endpoint' });
}

async function createSong(req, res, url) {
  const filename = url.searchParams.get('filename') || 'song.mp3';
  const ext = path.extname(filename).toLowerCase();
  if (!AUDIO_EXT.has(ext)) return send(res, 415, { error: `Unsupported file type ${ext || '(none)'}` });

  const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = songDir(id);
  await fsp.mkdir(dir, { recursive: true });
  const original = `original${ext}`;
  const target = path.join(dir, original);

  const maxBytes = 300 * 1024 * 1024;
  let size = 0;
  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(target);
      req.on('data', (c) => {
        size += c.length;
        if (size > maxBytes) { req.destroy(); out.destroy(); reject(Object.assign(new Error('File too large'), { status: 413 })); }
      });
      req.pipe(out);
      out.on('finish', resolve);
      out.on('error', reject);
      req.on('error', reject);
    });
  } catch (e) {
    await fsp.rm(dir, { recursive: true, force: true });
    return send(res, e.status || 500, { error: e.message });
  }
  if (size === 0) {
    await fsp.rm(dir, { recursive: true, force: true });
    return send(res, 400, { error: 'Empty upload' });
  }

  const guess = guessTitle(filename);
  const meta = {
    id,
    title: url.searchParams.get('title') || guess.title,
    artist: url.searchParams.get('artist') ?? guess.artist,
    original,
    offset: 0,
    createdAt: new Date().toISOString(),
    stems: { state: 'none' },
  };
  await writeMeta(meta);

  // Separate automatically when Demucs is present.
  if (await findDemucs()) {
    await setStems(id, { state: 'queued', progress: 0 });
    enqueue(id);
  }
  return send(res, 201, publicSong(await readMeta(id), ''));
}

async function handleStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(WEB, rel));
  if (!file.startsWith(WEB + path.sep)) return send(res, 403, 'Forbidden');
  return serveFile(req, res, file);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    return await handleStatic(req, res, url);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
    else res.destroy();
  }
});

await fsp.mkdir(LIBRARY, { recursive: true });
server.listen(PORT, HOST, async () => {
  console.log(`Karaoke running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`Library: ${LIBRARY}`);
  const bin = await findDemucs(true);
  console.log(bin ? `Vocal separation: Demucs (${bin}, model ${MODEL})` : 'Vocal separation: Demucs not found, using in-browser vocal reduction');
  resumeQueue().catch((e) => console.error(e));
});
