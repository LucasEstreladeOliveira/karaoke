#!/usr/bin/env node
// Karaoke server: song library, stem separation jobs (Demucs), lyrics lookup, automatic lyric
// sync (Whisper). Zero npm dependencies: needs only Node 20+. Demucs and Whisper are optional.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { findWhisper, findWhisperServer } from '../scripts/sync/whisper.mjs';
import { detectLanguage } from '../scripts/sync/lang.mjs';
import { readTags } from './tags.mjs';
import { lookupSong, fetchImage } from './metadata.mjs';
import { duplicateGroups, sameName, wantsAutoSync, lyricWords } from './library-tools.mjs';
import { findYtDlp, searchVideos, downloadAudio, identifySong, rankVideos, pickLyrics, pickOriginal, pickOriginals, GOOD_ENOUGH } from './karaoke.mjs';
import { alignFiles, warpLrc, warpMelody, decodeMono } from './align.mjs';
import { Party } from './party.mjs';
import { qrSvg } from './qr.mjs';
import { Scores } from './scores.mjs';
import { extractMelody, MELODY_ALGO } from '../web/js/pitch.js';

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
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.opus': 'audio/ogg', '.webm': 'audio/webm',
  '.lrc': 'text/plain; charset=utf-8', '.woff2': 'font/woff2',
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
  const tmp = `${file}.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`; // writers never share it
  await fsp.writeFile(tmp, JSON.stringify(meta, null, 2));
  await fsp.rename(tmp, file);
}

// Background jobs update the same song at the same time (progress, stage, state): each update
// reads, changes and writes meta.json in turn, so none is lost.
const metaLocks = new Map();
function updateMeta(id, change) {
  const run = (metaLocks.get(id) || Promise.resolve()).then(async () => {
    const meta = await readMeta(id);
    change(meta);
    await writeMeta(meta);
    return meta;
  });
  const tail = run.catch(() => {});
  metaLocks.set(id, tail);
  tail.then(() => { if (metaLocks.get(id) === tail) metaLocks.delete(id); });
  return run;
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
    hasMelody: meta.kind === 'karaoke' ? fs.existsSync(path.join(songDir(meta.id), 'melody.json')) : undefined,
    coverUrl: meta.cover ? `/api/songs/${meta.id}/cover?v=${encodeURIComponent(meta.detailsAt || '')}` : null,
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

function enqueue(id, first = false) {
  const at = queue.indexOf(id);
  if (at >= 0 && first) queue.splice(at, 1);
  if (first) queue.unshift(id);
  else if (at < 0) queue.push(id);
  pump();
}

/** Queue Demucs for a song that has no stems yet (songs with lyrics are the ones that get sung). */
async function wantStems(id, first = false) {
  if (!(await findDemucs())) return false;
  const meta = await readMeta(id);
  if (meta.kind === 'karaoke') return wantMelody(id, first); // nothing to separate: but a melody to find
  const st = meta.stems?.state || 'none';
  if (st === 'done' || st === 'running') return false;
  if (st !== 'queued') await setStems(id, { state: 'queued', progress: 0, error: null });
  enqueue(id, first);
  return true;
}

async function pump() {
  if (working) return;
  const id = queue.shift();
  if (!id) return;
  working = true;
  try { await separate(id); }
  catch (err) { console.error(`[separate ${id}]`, err); }
  finally { working = false; await releaseSync(id).catch(() => {}); pump(); }
}

function setStems(id, patch) {
  return updateMeta(id, (meta) => { meta.stems = { ...(meta.stems || {}), ...patch }; });
}

async function separate(id) {
  if ((await readMeta(id)).kind === 'karaoke') return karaokeMelody(id);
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
  const started = Date.now();
  const { code, tail, stemBase } = await runDemucs(bin, input, outRoot, (pct) => setStems(id, { progress: pct }), `separate ${id}`);
  if (code !== 0) {
    const lastLines = tail.trim().split('\n').slice(-4).join('\n');
    await setStems(id, { state: 'error', error: `Demucs failed (exit ${code}):\n${lastLines}` });
    return;
  }
  await fsp.rename(path.join(stemBase, 'no_vocals.mp3'), path.join(dir, 'instrumental.mp3'));
  await fsp.rename(path.join(stemBase, 'vocals.mp3'), path.join(dir, 'vocals.mp3'));
  await fsp.rm(outRoot, { recursive: true, force: true });
  await fsp.rm(path.join(dir, 'melody.json'), { force: true }); // re-extract from the clean vocals
  await setStems(id, { state: 'done', progress: 100, seconds: Math.round((Date.now() - started) / 1000) });
  console.log(`[separate ${id}] done in ${Math.round((Date.now() - started) / 1000)}s`);
}

/** Split `input` into vocals and the rest with Demucs, at low priority. onProgress(0..99). */
async function runDemucs(bin, input, outRoot, onProgress, label) {
  const args = ['--two-stems=vocals', '-n', MODEL, '--mp3', '--mp3-bitrate', '256', '-o', outRoot];
  if (DEVICE) args.push('-d', DEVICE);
  args.push(input);
  console.log(`[${label}] ${bin} ${args.join(' ')}`);
  let lastWrite = 0;
  let tail = '';
  const code = await new Promise((resolve) => {
    const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    // Background work: let playback, the mic and Whisper have the CPU first.
    try { os.setPriority(p.pid, 10); } catch { /* not allowed: run at normal priority */ }
    const onData = async (buf) => {
      const text = buf.toString();
      tail = (tail + text).slice(-4000);
      const matches = [...text.matchAll(/(\d{1,3})%\|/g)];
      if (matches.length && Date.now() - lastWrite > 1000) {
        lastWrite = Date.now();
        const pct = Math.min(99, Number(matches[matches.length - 1][1]));
        Promise.resolve(onProgress(pct)).catch(() => {});
      }
    };
    p.stdout.on('data', onData);
    p.stderr.on('data', onData);
    p.on('error', (e) => { tail += `\n${e.message}`; resolve(-1); });
    p.on('exit', resolve);
  });
  const stemBase = path.join(outRoot, MODEL, path.basename(input, path.extname(input)));
  return { code, tail, stemBase };
}

async function resumeQueue() {
  for (const s of await listSongs()) {
    if (s.stems?.state === 'running' || s.stems?.state === 'queued') {
      await setStems(s.id, { state: 'queued', progress: 0 });
      queue.push(s.id);
    }
    if (s.sync?.state === 'running' || s.sync?.state === 'queued') {
      await queueSync(s.id);
    }
    if (s.fetch?.state === 'running') fetchKaraoke(s.id); // interrupted download: start again
    else if (s.kind === 'karaoke' && s.fetch?.state === 'done' && (s.melodyJob?.state !== 'error' || (s.melodyJob.version || 1) < ORIGINAL_JOB)) {
      if (s.melodyJob?.state === 'running') await setMelodyJob(s.id, { state: 'queued' }); // interrupted
      await wantMelody(s.id);
    }
  }
  // Songs with lyrics but no stems: separate them in the background, so they play with clean
  // instrumentals. Other songs are separated when they get lyrics or are opened to sing.
  if (await findDemucs()) {
    for (const s of await listSongs()) {
      if ((s.stems?.state || 'none') === 'none' && (await readLyrics(s.id)).trim()) await wantStems(s.id);
    }
  }
  pump();
  pumpSync();
}

// ---------- Automatic lyric sync (Whisper) ----------
// Runs scripts/sync-lyrics.mjs on a copy of the lyrics. The result is only used if the lyrics were
// not changed while it ran, so edits made meanwhile always win.

const SYNC_SCRIPT = path.join(ROOT, 'scripts', 'sync-lyrics.mjs');
const syncQueue = [];
let syncing = null; // { id, child }
let whisper = null;
let whisperChecked = 0;

function whisperReady() {
  if (!whisper || Date.now() - whisperChecked > 60_000) {
    try { whisper = findWhisper(); } catch (e) { whisper = { error: e.message }; }
    whisperChecked = Date.now();
  }
  return !whisper.error;
}

function setSync(id, patch) {
  return updateMeta(id, (meta) => { meta.sync = { ...(meta.sync || {}), ...patch }; });
}

async function queueSync(id) {
  await setSync(id, { state: 'queued', stage: null, error: null, note: null });
  if (await syncNeedsStems(id)) return; // releaseSync carries on once the singer is separated
  if (!syncQueue.includes(id)) syncQueue.push(id);
  pumpSync();
}

/**
 * The timing is checked against the singer alone (scripts/sync/voice.mjs), so a new song's lyrics
 * wait for Demucs. Without Demucs, or if it failed on this song, Whisper listens to the full mix.
 */
async function syncNeedsStems(id) {
  const state = (await readMeta(id)).stems?.state || 'none';
  if (state === 'done' || state === 'error' || !(await findDemucs())) return false;
  await wantStems(id);
  return true;
}

/** Demucs is finished with this song, well or not: time its lyrics if they were waiting for it. */
async function releaseSync(id) {
  const meta = await readMeta(id);
  if (meta.kind === 'karaoke' || meta.sync?.state !== 'queued' || syncQueue.includes(id) || syncing?.id === id) return;
  syncQueue.push(id);
  pumpSync();
}

async function pumpSync() {
  if (syncing) return;
  const id = syncQueue.shift();
  if (!id) return;
  syncing = { id, child: null };
  try { await runSync(id); }
  catch (e) {
    console.error(`[sync ${id}]`, e);
    await setSync(id, { state: 'error', error: e.message }).catch(() => {});
  }
  finally { syncing = null; pumpSync(); }
}

const SYNC_STAGES = [
  [/^Decoding/, 'reading the song'],
  [/^Separating|^Vocals:/, 'finding the voice'],
  [/^Running whisper/, 'listening to the singing'],
  [/^Whisper heard|^Matched/, 'matching the words'],
];

async function runSync(id) {
  const meta = await readMeta(id);
  const dir = songDir(id);
  const input = await readLyrics(id);
  if (!lyricWords(input).length) { await setSync(id, { state: 'none' }); return; }
  if (!whisperReady()) { await setSync(id, { state: 'error', error: 'Whisper is not installed. Run scripts/install-whisper.sh.' }); return; }

  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'karaoke-autosync-'));
  try {
    const inFile = path.join(tmp, 'in.lrc'), outFile = path.join(tmp, 'out.lrc'), reportFile = path.join(tmp, 'report.json');
    await fsp.writeFile(inFile, input);
    const args = [SYNC_SCRIPT, '--audio', path.join(dir, meta.original), '--lyrics', inFile, '--out', outFile, '--report', reportFile, '--progress'];
    const vocals = path.join(dir, 'vocals.mp3');
    if (meta.stems?.state === 'done' && fs.existsSync(vocals)) args.push('--vocals', vocals);
    const now = new Date().toISOString();
    await setSync(id, { state: 'running', stage: 'starting', progress: 0, startedAt: now, progressAt: now, stageAt: now, stageFrom: 0, error: null, note: null });
    console.log(`[sync ${id}] ${meta.title}`);
    const started = Date.now();
    let tail = '';
    let writes = Promise.resolve(); // status updates, one after another, all before the result
    let progress = 0, stageName = 'starting', paced = false;
    const code = await new Promise((resolve) => {
      const p = spawn(process.execPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
      if (syncing) syncing.child = p;
      p.stderr.on('data', (buf) => {
        const text = buf.toString();
        tail = (tail + text).slice(-3000);
        const patch = {};
        for (const line of text.split('\n')) {
          const p = line.match(/^· @progress ([\d.]+)/);
          if (p) {
            progress = patch.progress = Number(p[1]);
            patch.progressAt = new Date().toISOString();
            // The step's first report: its pace is measured from here (loading the model is excluded).
            if (!paced) { paced = true; patch.paceAt = patch.progressAt; patch.paceFrom = progress; }
            continue;
          }
          const stage = SYNC_STAGES.find(([re]) => re.test(line.replace(/^· /, '')));
          if (stage && stage[1] !== stageName) {
            // When each step starts, so the page can tell its pace (Whisper is much slower).
            stageName = patch.stage = stage[1];
            patch.stageAt = new Date().toISOString();
            patch.stageFrom = progress;
            paced = false;
          }
        }
        if (Object.keys(patch).length) writes = writes.then(() => setSync(id, patch)).catch(() => {});
      });
      p.on('error', (e) => { tail += `\n${e.message}`; resolve(-1); });
      p.on('exit', (c, signal) => resolve(signal ? 'killed' : c));
    });
    await writes;
    if (code === 'killed') return; // cancelled (song deleted)
    if (code !== 0) {
      const last = tail.trim().split('\n').filter((l) => !l.startsWith('· ')).slice(-2).join(' ') || `exit ${code}`;
      await setSync(id, { state: 'error', stage: null, error: `Sync failed: ${last.replace(/^sync-lyrics: /, '')}` });
      return;
    }

    const report = JSON.parse(await fsp.readFile(reportFile, 'utf8'));
    const result = await fsp.readFile(outFile, 'utf8');
    if ((await readLyrics(id)) !== input) {
      // Edited meanwhile: their version wins. A new sync may already be queued for it.
      if (!syncQueue.includes(id)) await setSync(id, { state: 'skipped', stage: null, note: 'The lyrics were edited while syncing, so the result was not used.' });
      return;
    }
    const s = report.stats || {};
    const hadTimes = /\[\d+:\d+/.test(input);
    if (report.method === 'whisper' && hadTimes && s.lines && s.whisper < s.lines * 0.4) {
      await setSync(id, { state: 'weak', stage: null, note: `Whisper recognised only ${s.whisper} of ${s.lines} lines, so the original timing was kept.` });
      return;
    }
    await fsp.writeFile(path.join(dir, 'lyrics.before-autosync.lrc'), input);
    await fsp.writeFile(path.join(dir, 'lyrics.lrc'), result);
    const after = await readMeta(id);
    after.offset = 0; // the new timestamps match the recording
    after.sync = { state: 'done', at: new Date().toISOString(), seconds: Math.round((Date.now() - started) / 1000), lines: s.lines, heard: s.whisper, lang: report.lang };
    await writeMeta(after);
    console.log(`[sync ${id}] done in ${after.sync.seconds}s: ${s.whisper}/${s.lines} lines heard`);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

// ---------- Live word check (whisper-server) ----------
// While someone sings, the page sends each lyric line it recorded from the mic; whisper.cpp's
// server (model loaded once) says what words it heard. Started on first use, stopped when idle.

const HEAR_PORT = Number(process.env.KARAOKE_WHISPER_PORT) || PORT + 3;
const HEAR_IDLE_MS = 10 * 60_000;
let hear = null; // { proc, ready: Promise<boolean>, lastUse }
let hearBin;

function hearAvailable() {
  if (!whisperReady()) return false;
  if (hearBin === undefined) hearBin = findWhisperServer();
  return !!hearBin;
}

function startHear() {
  if (hear) { hear.lastUse = Date.now(); return hear.ready; }
  if (!hearAvailable()) return Promise.resolve(false);
  // -ac 512: a 10 s audio window instead of Whisper's usual 30 s, about 10× faster for one line.
  const args = ['-m', whisper.model, '--host', '127.0.0.1', '--port', String(HEAR_PORT), '-t', String(Math.max(2, os.cpus().length - 2)), '-nt', '-ac', '512'];
  console.log(`[words] starting ${hearBin} on port ${HEAR_PORT}`);
  const proc = spawn(hearBin, args, { stdio: 'ignore' });
  const me = { proc, lastUse: Date.now() };
  hear = me;
  proc.on('exit', () => { if (hear === me) hear = null; });
  proc.on('error', (e) => { console.error('[words]', e.message); if (hear === me) hear = null; });
  me.ready = (async () => {
    for (let i = 0; i < 120 && hear === me; i++) {
      try { if ((await fetch(`http://127.0.0.1:${HEAR_PORT}/`, { signal: AbortSignal.timeout(1000) })).ok) return true; } catch { /* starting */ }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (hear === me) { proc.kill(); hear = null; } // never came up: try again next time
    return false;
  })();
  return me.ready;
}

setInterval(() => {
  if (hear && Date.now() - hear.lastUse > HEAR_IDLE_MS) { console.log('[words] idle: stopping whisper-server'); hear.proc.kill(); hear = null; }
}, 60_000).unref();
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { hear?.proc.kill(); process.exit(0); });

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Body too large'), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

// ---------- Song details: album, year, genre, cover ----------
// From the file's own tags first; what they lack is looked up online (server/metadata.mjs).
// One song at a time, a little apart, to be gentle with the free services.

const DETAILS_VERSION = 1;
const DETAIL_KEYS = ['album', 'year', 'genre', 'track'];
const detailsQueue = [];
let detailsBusy = false;

function queueDetails(id, force = false) {
  const queued = detailsQueue.find((j) => j.id === id);
  if (queued) queued.force ||= force;
  else detailsQueue.push({ id, force });
  pumpDetails();
}

async function pumpDetails() {
  if (detailsBusy) return;
  const job = detailsQueue.shift();
  if (!job) return;
  detailsBusy = true;
  let online = false;
  try { online = await fillDetails(job.id, job.force); }
  catch (e) { if (e.code !== 'ENOENT') console.error(`[details ${job.id}]`, e.message); }
  finally {
    detailsBusy = false;
    setTimeout(pumpDetails, online ? 1200 : 0);
  }
}

const IMAGE_EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' };

async function saveCover(id, img) {
  const name = `cover.${IMAGE_EXT[img.mime] || 'jpg'}`;
  for (const ext of Object.values(IMAGE_EXT)) await fsp.rm(path.join(songDir(id), `cover.${ext}`), { force: true });
  await fsp.writeFile(path.join(songDir(id), name), img.data);
  return name;
}

/** Fill in a song's details. `force`: its title or artist changed, so look online again. → went online? */
async function fillDetails(id, force) {
  const meta = await readMeta(id);
  const set = {};
  const fromNet = new Set(force ? [] : meta.detailsOnline || []);
  if (force) for (const k of meta.detailsOnline || []) if (k !== 'cover') set[k] = undefined;
  const have = (k) => (k in set ? set[k] : meta[k]);

  const tags = readTags(path.join(songDir(id), meta.original));
  for (const k of DETAIL_KEYS) if (!have(k) && tags[k]) set[k] = tags[k];
  if (!meta.artist && tags.artist) set.artist = tags.artist;
  let cover = meta.cover && !(force && meta.coverSource !== 'tags') ? meta.cover : null;
  if (!cover && tags.cover) { cover = await saveCover(id, tags.cover); set.cover = cover; set.coverSource = 'tags'; }

  let online = false;
  if (!cover || !have('album') || !have('year')) {
    online = true;
    const hit = await lookupSong({ title: meta.title, artist: have('artist') ?? meta.artist, album: have('album'), duration: meta.duration });
    if (hit) {
      for (const k of DETAIL_KEYS) if (!have(k) && hit[k]) { set[k] = hit[k]; fromNet.add(k); }
      if (!cover && hit.coverUrl) {
        const img = await fetchImage(hit.coverUrl);
        if (img) { set.cover = await saveCover(id, img); set.coverSource = hit.source; }
      }
    } else if (force && meta.coverSource && meta.coverSource !== 'tags') {
      set.cover = undefined; // the old online cover was for the old title
    }
  }
  // Re-read before writing: the song may have changed meanwhile (score, sync…).
  const fresh = await readMeta(id);
  for (const [k, v] of Object.entries(set)) { if (v === undefined) delete fresh[k]; else fresh[k] = v; }
  fresh.detailsOnline = [...fromNet].filter((k) => fresh[k] !== undefined);
  fresh.detailsVersion = DETAILS_VERSION;
  fresh.detailsAt = new Date().toISOString();
  await writeMeta(fresh);
  const found = DETAIL_KEYS.filter((k) => fresh[k]).length + (fresh.cover ? 1 : 0);
  console.log(`[details] ${fresh.title}: ${found}/5 known${online ? ' (looked online)' : ''}`);
  return online;
}

// ---------- Duplicates ----------

async function sameFile(a, b) {
  const [x, y] = await Promise.all([fsp.readFile(a), fsp.readFile(b)]);
  return x.equals(y);
}

/** The song already in the library that `file` (with this title and artist) duplicates, if any. */
async function findDuplicate(file, title, artist, exceptId) {
  const size = (await fsp.stat(file)).size;
  for (const s of await listSongs()) {
    if (s.id === exceptId || s.kind === 'karaoke') continue;
    if (sameName({ title, artist }, s)) return s;
    const other = path.join(songDir(s.id), s.original);
    try { if ((await fsp.stat(other)).size === size && await sameFile(file, other)) return s; } catch { /* missing file */ }
  }
  return null;
}

/**
 * Merge duplicate songs: keep the most complete copy (lyrics, stems, scores), carry over what only
 * the others had, and move the others to <library>/.trash, so nothing is lost.
 */
async function dedupeLibrary() {
  const songs = [];
  for (const s of await listSongs()) {
    const dir = songDir(s.id);
    let size = 0;
    try { size = (await fsp.stat(path.join(dir, s.original))).size; } catch { /* missing */ }
    const lyrics = await readLyrics(s.id);
    songs.push({ ...s, size, wordTimed: /<\d+:\d+/.test(lyrics), hasMelody: fs.existsSync(path.join(dir, 'melody.json')) });
  }
  const same = new Set();
  for (let i = 0; i < songs.length; i++) for (let j = i + 1; j < songs.length; j++) {
    const a = songs[i], b = songs[j];
    if (a.size && a.size === b.size && await sameFile(path.join(songDir(a.id), a.original), path.join(songDir(b.id), b.original)).catch(() => false)) {
      same.add(`${a.id}|${b.id}`);
    }
  }
  const groups = duplicateGroups(songs, (a, b) => same.has(`${a.id}|${b.id}`) || same.has(`${b.id}|${a.id}`));
  const trash = path.join(LIBRARY, '.trash');
  for (const { keep, drop } of groups) {
    if ([keep, ...drop].some((s) => s.stems?.state === 'running' || s.sync?.state === 'running')) continue;
    const meta = await readMeta(keep.id);
    for (const d of drop) {
      if (!meta.artist && d.artist) meta.artist = d.artist;
      if (d.bestScore && (!meta.bestScore || d.bestScore.score > meta.bestScore.score)) meta.bestScore = d.bestScore;
      if (d.lastScore && (!meta.lastScore || d.lastScore.at > meta.lastScore.at)) meta.lastScore = d.lastScore;
      for (const q of [queue, syncQueue]) { const i = q.indexOf(d.id); if (i >= 0) q.splice(i, 1); }
      await fsp.mkdir(trash, { recursive: true });
      await fsp.rename(songDir(d.id), path.join(trash, d.id));
      console.log(`[dedupe] "${d.title}" (${d.id}) duplicated "${keep.title}" (${keep.id}): moved to ${path.join(trash, d.id)}`);
    }
    await writeMeta(meta);
  }
  return groups;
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
    return send(res, 200, { demucs: !!bin, whisper: whisperReady(), words: hearAvailable(), youtube: !!findYtDlp(), model: MODEL, library: LIBRARY, platform: process.platform, queue: queue.length + (working ? 1 : 0) });
  }

  // ---------- Party queue (host side; guests use the party's own server, see party.mjs) ----------
  if (parts[0] === 'party' && !parts[1]) {
    if (req.method === 'GET') return send(res, 200, await party.view());
    if (req.method === 'POST') {
      const body = await readJson(req);
      if (typeof body.on === 'boolean') await party.setOn(body.on);
      return send(res, 200, await party.view());
    }
  }
  if (parts[0] === 'party' && parts[1] === 'qr' && req.method === 'GET') {
    const link = party.guestUrl;
    if (!party.on || !link) return send(res, 404, { error: 'Party mode is off, or this computer has no network address' });
    return send(res, 200, qrSvg(link), { 'Content-Type': 'image/svg+xml' });
  }
  if (parts[0] === 'queue') {
    const item = parts[1];
    if (!item && req.method === 'GET') return send(res, 200, await party.view());
    if (!item && req.method === 'POST') {
      const body = await readJson(req);
      await party.add({ songId: String(body.songId || ''), name: body.name });
      return send(res, 201, await party.view());
    }
    if (item && !parts[2] && req.method === 'DELETE') { await party.remove(item); return send(res, 200, await party.view()); }
    if (item && parts[2] === 'move' && req.method === 'POST') { await party.move(item, (await readJson(req)).index); return send(res, 200, await party.view()); }
    if (item && parts[2] === 'start' && req.method === 'POST') { const it = await party.start(item); return send(res, 200, { ...(await party.view()), started: it }); }
    return send(res, 405, { error: 'Method not allowed' });
  }

  // ---------- Singers and high scores (server/scores.mjs) ----------
  if (parts[0] === 'singers') {
    const name = parts[1] ? decodeURIComponent(parts[1]) : null;
    if (!name && req.method === 'GET') return send(res, 200, scores.singers());
    if (!name && req.method === 'POST') {
      const body = await readJson(req);
      return send(res, 200, await scores.choose(body.name, { second: body.second === true }));
    }
    if (name && !parts[2] && req.method === 'GET') {
      const page = scores.page(name);
      return page ? send(res, 200, page) : send(res, 404, { error: 'No such singer' });
    }
    if (name && !parts[2] && req.method === 'PATCH') {
      const renamed = await scores.rename(name, (await readJson(req)).name);
      return send(res, 200, { name: renamed, ...scores.singers() });
    }
    if (name && !parts[2] && req.method === 'DELETE') {
      await scores.remove(name, { scores: url.searchParams.get('scores') === '1' });
      return send(res, 200, scores.singers());
    }
    return send(res, 405, { error: 'Method not allowed' });
  }
  if (parts[0] === 'scores' && !parts[1]) {
    if (req.method === 'GET') {
      const song = url.searchParams.get('song') || '', level = url.searchParams.get('level') || 'medium';
      return send(res, 200, { top: scores.top(song, level) });
    }
    if (req.method === 'POST') {
      const b = await readJson(req);
      if (!validId(String(b.songId || ''))) return send(res, 400, { error: 'Which song?' });
      const meta = await readMeta(b.songId).catch(() => null);
      if (!meta) return send(res, 404, { error: 'No such song' });
      const r = await scores.add({ ...b, title: meta.title, artist: meta.artist });
      console.log(`[scores] ${r.entry.singer} sang “${meta.title}” (${r.entry.level}): ${r.entry.score}, #${r.rank} of ${r.of}${r.record ? ', a new record!' : ''}`);
      return send(res, 201, r);
    }
    return send(res, 405, { error: 'Method not allowed' });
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

  // /api/find?q=…: which song is meant, and karaoke videos of the likeliest one.
  // /api/find/videos?title=…&artist=…&duration=…: karaoke videos of a given song.
  if (parts[0] === 'find' && req.method === 'GET') {
    const r = await findKaraoke(parts[1] === 'videos'
      ? { title: url.searchParams.get('title'), artist: url.searchParams.get('artist'), duration: url.searchParams.get('duration') }
      : { q: url.searchParams.get('q') });
    return send(res, 200, r);
  }

  // /api/words/warm: start Whisper's server now, so the first sung line isn't slow.
  if (parts[0] === 'words' && parts[1] === 'warm' && req.method === 'POST') {
    if (!hearAvailable()) return send(res, 200, { ok: false });
    startHear();
    return send(res, 202, { ok: true });
  }

  if (parts[0] !== 'songs') return send(res, 404, { error: 'Unknown endpoint' });

  // /api/songs/karaoke: add a song from a karaoke video (JSON { videoId, title, artist, … }).
  if (parts[1] === 'karaoke' && parts.length === 2 && req.method === 'POST') return createKaraoke(req, res);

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
      const named = `${meta.title}\n${meta.artist}`;
      if (typeof body.title === 'string') meta.title = body.title.trim().slice(0, 200) || meta.title;
      if (typeof body.artist === 'string') meta.artist = body.artist.trim().slice(0, 200);
      if (typeof body.offset === 'number' && Number.isFinite(body.offset)) meta.offset = Math.max(-30, Math.min(30, body.offset));
      if (typeof body.duration === 'number' && Number.isFinite(body.duration)) meta.duration = body.duration;
      // Duet marks: who sings each line (web/js/duet.js). Lyrics replaced by others drop them.
      const lyricsBefore = typeof body.lyrics === 'string' ? await readLyrics(id) : '';
      if (body.duet === null || (body.duet === undefined && typeof body.lyrics === 'string' && wantsAutoSync(lyricsBefore, body.lyrics))) delete meta.duet;
      else if (typeof body.duet === 'string' && /^[AB+]{1,5000}$/.test(body.duet)) meta.duet = body.duet;
      if (body.lastScore && typeof body.lastScore.score === 'number') {
        const entry = { score: Math.max(0, Math.min(100, Math.round(body.lastScore.score))), grade: String(body.lastScore.grade || '').slice(0, 2), at: new Date().toISOString() };
        if (['easy', 'medium', 'hard', 'expert'].includes(body.lastScore.level)) entry.level = body.lastScore.level;
        meta.lastScore = entry;
        if (!meta.bestScore || entry.score > meta.bestScore.score) meta.bestScore = entry;
      }
      await writeMeta(meta);
      if (`${meta.title}\n${meta.artist}` !== named) queueDetails(id, true); // renamed: look its details up again
      if (typeof body.lyrics === 'string') {
        const before = lyricsBefore;
        const next = body.lyrics.slice(0, 500_000);
        await fsp.writeFile(path.join(songDir(id), 'lyrics.lrc'), next);
        // New lyrics (first ones, or different ones): sync them to the recording in the background.
        if (body.autoSync !== false && meta.kind !== 'karaoke' && wantsAutoSync(before, next) && whisperReady()) await queueSync(id);
        if (meta.kind === 'karaoke' && next !== before) {
          // New lyrics are taken to be timed to the original (as found online), and are timed again
          // with Whisper; timing edits (the editor's tap sync) are on this track, and are kept.
          const fresh = wantsAutoSync(before, next);
          await updateMeta(id, (m) => { m.lyricsTime = fresh ? 'original' : 'karaoke'; });
          if (fresh && body.autoSync !== false) await wantMelody(id, false, true);
        }
        if (!before.trim() && next.trim()) await wantStems(id); // first lyrics: it will be sung
      }
      const lyrics = await readLyrics(id);
      return send(res, 200, { ...publicSong(await readMeta(id), lyrics), lyrics });
    }
    if (req.method === 'DELETE') {
      fetching.get(id)?.abort();
      fetching.delete(id);
      const qi = queue.indexOf(id);
      if (qi >= 0) queue.splice(qi, 1);
      if (meta.stems?.state === 'running') return send(res, 409, { error: 'Wait for separation to finish first' });
      const si = syncQueue.indexOf(id);
      if (si >= 0) syncQueue.splice(si, 1);
      if (syncing?.id === id) syncing.child?.kill();
      await fsp.rm(songDir(id), { recursive: true, force: true });
      await party.dropSong(id);
      return send(res, 200, { ok: true });
    }
    return send(res, 405, { error: 'Method not allowed' });
  }

  // /api/songs/:id/separate
  if (parts[2] === 'separate' && req.method === 'POST') {
    if (meta.kind === 'karaoke') { // nothing to separate; ?first=1 hurries its melody job instead
      await wantMelody(id, url.searchParams.get('first') === '1');
      return send(res, 202, { ok: true });
    }
    if (!(await findDemucs(true))) return send(res, 409, { error: 'Demucs is not installed. Run scripts/install-demucs.sh, then try again.' });
    // ?first=1: the song is open to sing, so it goes ahead of the background queue.
    await wantStems(id, url.searchParams.get('first') === '1');
    return send(res, 202, { ok: true });
  }

  // /api/songs/:id/fetch: try a failed karaoke download again.
  if (parts[2] === 'fetch' && req.method === 'POST') {
    if (meta.kind !== 'karaoke') return send(res, 400, { error: 'Not a karaoke song' });
    fetchKaraoke(id);
    return send(res, 202, { ok: true });
  }

  // /api/songs/:id/sync  (time the lyrics to the recording with Whisper)
  if (parts[2] === 'sync' && req.method === 'POST') {
    if (!whisperReady()) return send(res, 409, { error: 'Whisper is not installed. Run scripts/install-whisper.sh, then try again.' });
    if (!lyricWords(await readLyrics(id)).length) return send(res, 400, { error: 'Add the lyrics first' });
    if (meta.kind === 'karaoke') {
      // No singer on this track: Whisper listens to the original recording instead.
      if (meta.fetch?.state !== 'done') return send(res, 409, { error: 'The karaoke track is still downloading' });
      if (meta.melodyJob?.state === 'running') return send(res, 409, { error: 'Already working on this song: try again when it is done' });
      await wantMelody(id, true, true);
      return send(res, 202, publicSong(await readMeta(id), await readLyrics(id)));
    }
    if (syncing?.id !== id) await queueSync(id);
    return send(res, 202, publicSong(await readMeta(id), await readLyrics(id)));
  }

  // /api/songs/:id/hear  (body: a WAV of one sung line from the mic → the words Whisper heard)
  if (parts[2] === 'hear' && req.method === 'POST') {
    const wav = await readBody(req, 4_000_000);
    if (!hearAvailable()) return send(res, 409, { error: 'Whisper is not installed' });
    if (!(await startHear())) return send(res, 503, { error: 'Whisper is still starting' });
    hear.lastUse = Date.now();
    const lang = meta.sync?.lang && meta.sync.lang !== 'auto' ? meta.sync.lang : detectLanguage(await readLyrics(id));
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'line.wav');
    form.append('response_format', 'json');
    form.append('temperature', '0');
    form.append('language', lang || 'auto');
    try {
      const r = await fetch(`http://127.0.0.1:${HEAR_PORT}/inference`, { method: 'POST', body: form, signal: AbortSignal.timeout(30_000) });
      const out = await r.json();
      return send(res, 200, { text: String(out.text || '').trim(), lang });
    } catch (e) {
      return send(res, 502, { error: `Whisper did not answer: ${e.message}` });
    }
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

  // /api/songs/:id/cover
  if (parts[2] === 'cover' && req.method === 'GET') {
    if (!meta.cover) return send(res, 404, { error: 'No cover' });
    return serveFile(req, res, path.join(songDir(id), meta.cover), 'private, max-age=86400');
  }

  // /api/songs/:id/details  (look the album, year and cover up again)
  if (parts[2] === 'details' && req.method === 'POST') {
    queueDetails(id, true);
    return send(res, 202, { ok: true });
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

// ---------- Karaoke versions from YouTube (server/karaoke.mjs) ----------

const fetching = new Map(); // song id → AbortController of its running download

async function createKaraoke(req, res) {
  const r = await addKaraokeSong(await readJson(req, 100_000));
  return send(res, r.duplicate ? 200 : 201, r.duplicate ? { ...r.song, duplicate: true } : r.song);
}

/**
 * Search YouTube for karaoke versions: { q } (a song name: iTunes says which song first) or
 * { title, artist, duration } (a song already picked). Returns { songs, song, videos, best }.
 * Used by the library and by the party guest page.
 */
async function findKaraoke({ q, title, artist, duration }) {
  if (!findYtDlp()) throw httpError(409, 'yt-dlp is not installed. Run scripts/install-ytdlp.sh, then try again.');
  let songs = [], want;
  if (q == null) {
    want = { title: String(title || '').trim().slice(0, 200), artist: String(artist || '').trim().slice(0, 200), duration: Number(duration) || null };
    if (!want.title) throw httpError(400, 'Give the song title');
  } else {
    q = String(q).trim().slice(0, 200);
    if (!q) throw httpError(400, 'Type a song name');
    try { songs = await identifySong(q); } catch { songs = []; }
    want = songs[0] || { title: q, artist: '', duration: null };
  }
  try {
    const videos = rankVideos(await searchVideos(`${want.artist} ${want.title} karaoke`.trim()), want).slice(0, 8);
    return { songs, song: want, videos, best: videos[0]?.score >= GOOD_ENOUGH ? videos[0].id : null };
  } catch (e) {
    throw httpError(502, `YouTube search failed: ${e.message}`);
  }
}

/**
 * Add a karaoke video as a song and start downloading it. Returns { song, duplicate }: the same
 * video twice is the same song. Used by the library and by the party guest page.
 */
async function addKaraokeSong(b) {
  if (!findYtDlp()) throw httpError(409, 'yt-dlp is not installed. Run scripts/install-ytdlp.sh, then try again.');
  const str = (v, n = 200) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
  const videoId = str(b.videoId, 20);
  if (!/^[\w-]{11}$/.test(videoId)) throw httpError(400, 'Not a YouTube video');
  const title = str(b.title) || 'Untitled';
  const artist = str(b.artist);

  for (const s of await listSongs()) {
    if (s.source?.videoId === videoId) return { song: s, duplicate: true };
  }

  const id = `${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
  await fsp.mkdir(songDir(id), { recursive: true });
  const meta = {
    id, title, artist,
    kind: 'karaoke',
    original: 'original.mp3',
    offset: 0,
    createdAt: new Date().toISOString(),
    stems: { state: 'none' },
    fetch: { state: 'running', progress: 0 },
    source: {
      site: 'youtube', videoId, url: `https://www.youtube.com/watch?v=${videoId}`,
      videoTitle: str(b.videoTitle, 300), channel: str(b.channel), originalDuration: Number(b.originalDuration) || null,
    },
  };
  if (str(b.album)) meta.album = str(b.album);
  if (/^\d{4}$/.test(str(b.year))) meta.year = str(b.year);
  if (Number(b.videoDuration) > 0) meta.duration = Math.round(Number(b.videoDuration));
  await writeMeta(meta);
  fetchKaraoke(id);
  return { song: publicSong(meta, ''), duplicate: false };
}

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function setFetch(id, patch) {
  return updateMeta(id, (meta) => { meta.fetch = { ...(meta.fetch || {}), ...patch }; });
}

/**
 * Download the karaoke audio, find lyrics, time them to this track, fetch details. Runs in the
 * background; meta.fetch.stage says which step it is on.
 */
async function fetchKaraoke(id) {
  if (fetching.has(id)) return;
  const ctl = new AbortController();
  fetching.set(id, ctl);
  const dir = songDir(id);
  let lastWrite = 0;
  try {
    const meta = await readMeta(id);
    console.log(`[karaoke ${id}] downloading ${meta.source.url} (${meta.source.videoTitle})`);
    await setFetch(id, { state: 'running', stage: 'Downloading', progress: 0, error: null });
    const file = await downloadAudio(meta.source.videoId, dir, 'original', (p) => {
      if (Date.now() - lastWrite < 800) return;
      lastWrite = Date.now();
      setFetch(id, { progress: Math.round(p * 100) }).catch(() => {});
    }, ctl.signal);
    if (!fs.existsSync(path.join(dir, file))) throw new Error('the download produced no audio');
    await new Promise((r) => setTimeout(r, 50)); // let a last progress write land first
    await updateMeta(id, (m) => { m.original = file; });
    console.log(`[karaoke ${id}] downloaded`);
    if (!(await readLyrics(id)).trim()) {
      await setFetch(id, { stage: 'Finding the lyrics', progress: 100 });
      const found = await findKaraokeLyrics(id);
      if (found?.synced && !ctl.signal.aborted) {
        await setFetch(id, { stage: 'Timing the lyrics to this track' });
        await timeKaraokeLyrics(id, found, ctl.signal);
      }
    }
    await setFetch(id, { state: 'done', stage: null, progress: 100 });
    queueDetails(id, true);
    await wantMelody(id);
  } catch (e) {
    if (ctl.signal.aborted) return; // deleted meanwhile
    console.error(`[karaoke ${id}]`, e.message);
    await setFetch(id, { state: 'error', stage: null, error: e.message }).catch(() => {});
  } finally {
    fetching.delete(id);
  }
}

/**
 * Lyrics for a new karaoke song: the same song already in the library (its lyrics may have been
 * corrected and synced by hand), else LRCLIB, preferring synced lyrics timed to a recording of
 * the original's length. Writes lyrics.lrc. Returns { synced, from: 'library', song } or
 * { synced, from: 'lrclib', duration }, or null when none were found.
 */
async function findKaraokeLyrics(id) {
  const meta = await readMeta(id);
  for (const s of await listSongs()) {
    if (s.id === id || s.kind === 'karaoke' || !sameName(meta, s) || s.lyricsState !== 'synced') continue;
    await fsp.writeFile(path.join(songDir(id), 'lyrics.lrc'), await readLyrics(s.id));
    console.log(`[karaoke ${id}] lyrics copied from the library song “${s.title}”`);
    return { synced: true, from: 'library', song: s };
  }
  try {
    const qs = new URLSearchParams({ track_name: meta.title });
    if (meta.artist) qs.set('artist_name', meta.artist);
    const r = await fetch(`https://lrclib.net/api/search?${qs}`, { headers: { 'User-Agent': 'LocalKaraoke/0.1' }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return null;
    const hit = pickLyrics(await r.json(), { title: meta.title, artist: meta.artist, duration: meta.source?.originalDuration || meta.duration });
    if (!hit) return null;
    await fsp.writeFile(path.join(songDir(id), 'lyrics.lrc'), hit.text);
    console.log(`[karaoke ${id}] lyrics from LRCLIB (${hit.synced ? 'synced' : 'plain'})`);
    return { synced: hit.synced, from: 'lrclib', duration: hit.duration };
  } catch (e) {
    console.error(`[karaoke ${id}] lyrics:`, e.message);
    return null;
  }
}

/**
 * Lyrics are timed to the original recording; the karaoke track may start earlier or later and
 * run a little faster or slower. Align the two recordings (server/align.mjs) and move every
 * timestamp. The original is the library's copy the lyrics came from, else the official audio,
 * downloaded for this and deleted after. Untouched when the match isn't convincing.
 */
async function timeKaraokeLyrics(id, found, signal) {
  const meta = await readMeta(id);
  const dir = songDir(id);
  const karaoke = path.join(dir, meta.original);
  const tmp = path.join(dir, '.reference');
  let reference = null, source;
  try {
    if (found.from === 'library') {
      reference = path.join(songDir(found.song.id), found.song.original);
      source = { from: 'library', song: found.song.id };
    } else {
      const want = { title: meta.title, artist: meta.artist };
      const videos = await searchVideos(`${meta.artist} ${meta.title} official audio`.trim(), 10);
      const v = pickOriginal(videos, want, found.duration || meta.source?.originalDuration);
      if (!v) {
        console.log(`[karaoke ${id}] no original recording found to time the lyrics with`);
        return setAlign(id, { state: 'skipped', reason: 'No original recording found to time the lyrics with' });
      }
      await fsp.mkdir(tmp, { recursive: true });
      console.log(`[karaoke ${id}] original for timing: ${v.title} (${v.channel})`);
      reference = path.join(tmp, await downloadAudio(v.id, tmp, 'original', null, signal));
      source = { from: 'youtube', videoId: v.id, videoTitle: v.title };
    }
    const r = await alignFiles(reference, karaoke);
    console.log(`[karaoke ${id}] alignment: shift ${r.shift.toFixed(2)} s, tempo ×${r.tempo.toFixed(3)}, residual ${r.residual.toFixed(2)} s → ${r.trusted ? 'applied' : 'not trusted'}`);
    const stats = { shift: +r.shift.toFixed(2), tempo: +r.tempo.toFixed(3), residual: +r.residual.toFixed(2), ...source };
    if (!r.trusted) return setAlign(id, { state: 'skipped', reason: 'The original and this track did not match clearly', ...stats });
    const lrcFile = path.join(dir, 'lyrics.lrc');
    const before = await fsp.readFile(lrcFile, 'utf8');
    await fsp.writeFile(path.join(dir, 'lyrics.before-align.lrc'), before);
    await fsp.writeFile(lrcFile, warpLrc(before, r.warp));
    await updateMeta(id, (m) => { m.lyricsTime = 'karaoke'; });
    await setAlign(id, { state: 'done', ...stats });
  } catch (e) {
    if (signal?.aborted) throw e;
    console.error(`[karaoke ${id}] timing the lyrics:`, e.message);
    await setAlign(id, { state: 'failed', reason: e.message });
  } finally {
    // The melody job (below) reuses the downloaded original, and deletes it when done.
    if (!(await findDemucs())) await fsp.rm(tmp, { recursive: true, force: true });
  }
}

function setAlign(id, align) {
  return updateMeta(id, (meta) => { meta.align = { ...align, at: new Date().toISOString() }; });
}

// ---------- Lyrics timing and melody from the original recording ----------
// A karaoke track has no singer, so Whisper can't time its lyrics and there is no melody to take.
// The original recording has both. One background job (in the Demucs queue, one at a time):
//   1. gets the original: the library's copy of the song, else the official audio;
//   2. matches it to the karaoke track (server/align.mjs): how each moment maps across;
//   3. takes the singer out of it (the library's Demucs stems, or Demucs now);
//   4. has Whisper time the lyrics to that singer (scripts/sync-lyrics.mjs), then moves the
//      times onto the karaoke track;
//   5. takes the melody from the singer, moved onto the karaoke track the same way.
// Steps 4 and 5 run only when needed: lyrics not yet timed this way, or no melody yet. Its
// status is meta.melodyJob (named before it also timed the lyrics).

const ORIGINAL_JOB = 2; // jobs that failed before this version are tried again at start-up

function setMelodyJob(id, patch) {
  return updateMeta(id, (meta) => { meta.melodyJob = { ...(meta.melodyJob || {}), ...patch }; });
}

/** What the original-recording job still has to do for this karaoke song. */
async function originalJobNeeds(id, meta) {
  const melody = !fs.existsSync(path.join(songDir(id), 'melody.json'));
  const lyrics = meta.timing?.state !== 'done' && whisperReady() && lyricWords(await readLyrics(id)).length > 0;
  return { melody, lyrics };
}

/**
 * Queue the original-recording job for a karaoke song, if it has something to do. `retime`
 * times the lyrics with Whisper again even if that was done before.
 */
async function wantMelody(id, first = false, retime = false) {
  const meta = await readMeta(id);
  if (meta.kind !== 'karaoke' || meta.fetch?.state !== 'done') return false;
  if (meta.melodyJob?.state === 'running') return false;
  if (retime && meta.timing?.state === 'done') await updateMeta(id, (m) => { m.timing = { ...m.timing, state: 'redo' }; });
  const needs = await originalJobNeeds(id, await readMeta(id));
  if (!needs.melody && !needs.lyrics) return false;
  if (meta.melodyJob?.state !== 'queued') await setMelodyJob(id, { state: 'queued', stage: null, progress: 0, error: null, version: ORIGINAL_JOB });
  enqueue(id, first);
  return true;
}

/** Run scripts/sync-lyrics.mjs; onProgress(0..1). Returns { code, tail }. */
function runSyncScript(args, onProgress, signalChild) {
  return new Promise((resolve) => {
    let tail = '';
    const p = spawn(process.execPath, [SYNC_SCRIPT, ...args, '--progress'], { stdio: ['ignore', 'ignore', 'pipe'] });
    signalChild?.(p);
    p.stderr.on('data', (buf) => {
      const text = buf.toString();
      tail = (tail + text).slice(-3000);
      for (const line of text.split('\n')) {
        const m = line.match(/^· @progress ([\d.]+)/);
        if (m) onProgress?.(Number(m[1]));
      }
    });
    p.on('error', (e) => resolve({ code: -1, tail: `${tail}\n${e.message}` }));
    p.on('exit', (code, signal) => resolve({ code: signal ? 'killed' : code, tail }));
  });
}

async function karaokeMelody(id) {
  const meta = await readMeta(id);
  const dir = songDir(id);
  const karaoke = path.join(dir, meta.original);
  const tmp = path.join(dir, '.reference');
  const needs = await originalJobNeeds(id, meta);
  const stage = (s, progress = 0) => setMelodyJob(id, { state: 'running', stage: s, progress, error: null, version: ORIGINAL_JOB }).catch(() => {});
  const notes = [];
  try {
    if (!needs.melody && !needs.lyrics) { await setMelodyJob(id, { state: 'done', stage: null, progress: 100 }); return; }
    await stage('Finding the original recording');
    // 1. The original: the library's copy of the song, else the official audio.
    const lib = (await listSongs()).find((s) => s.kind !== 'karaoke' && sameName(meta, s) && fs.existsSync(path.join(songDir(s.id), s.original)));
    let refFile, refVocals = null, refMelody = null;
    if (lib) {
      refFile = path.join(songDir(lib.id), lib.original);
      if (lib.stems?.state === 'done' && fs.existsSync(path.join(songDir(lib.id), 'vocals.mp3'))) refVocals = path.join(songDir(lib.id), 'vocals.mp3');
      try {
        const m = JSON.parse(await fsp.readFile(path.join(songDir(lib.id), 'melody.json'), 'utf8'));
        if (m.source === 'stems' && (m.algo ?? 1) >= MELODY_ALGO && !m.warped) refMelody = m;
      } catch { /* none yet */ }
      console.log(`[original ${id}] the library's “${lib.title}”${refVocals ? ' (vocals ready)' : ''}`);
    }

    // 2. How the original maps onto the karaoke track. From YouTube, up to three candidates are
    // tried (the one that timed the lyrics first), until one clearly matches.
    const describe = (r) => `shift ${r.shift.toFixed(2)} s, tempo ×${r.tempo.toFixed(3)}, residual ${r.residual.toFixed(2)} s, original matched until ${r.matchedUntil.toFixed(0)} of ${r.originalDuration.toFixed(0)} s → ${r.trusted ? 'trusted' : 'not trusted'}`;
    let r = null, original = null;
    if (lib) {
      await stage('Matching it to the karaoke track');
      r = await alignFiles(refFile, karaoke);
      console.log(`[original ${id}] match: ${describe(r)}`);
      if (!r.trusted) throw new Error('The original recording and the karaoke track did not match clearly');
    } else {
      const ids = [];
      if (meta.align?.from === 'youtube' && meta.align.state === 'done') ids.push({ id: meta.align.videoId, title: meta.align.videoTitle });
      const videos = await searchVideos(`${meta.artist || ''} ${meta.title} official audio`.trim(), 10);
      for (const v of pickOriginals(videos, meta, meta.source?.originalDuration)) if (!ids.some((x) => x.id === v.id)) ids.push(v);
      if (!ids.length) throw new Error('No original recording found on YouTube');
      await fsp.mkdir(tmp, { recursive: true });
      for (const v of ids.slice(0, 3)) {
        await stage('Finding the original recording');
        const file = path.join(tmp, await downloadAudio(v.id, tmp, 'original', (p) => stage('Finding the original recording', Math.round(p * 100))));
        await stage('Matching it to the karaoke track');
        const tried = await alignFiles(file, karaoke);
        console.log(`[original ${id}] “${v.title}”: ${describe(tried)}`);
        if (tried.trusted) { r = tried; refFile = file; original = { videoId: v.id, videoTitle: v.title }; break; }
        await fsp.rm(file, { force: true });
      }
      if (!r) throw new Error(`None of the ${Math.min(3, ids.length)} original recordings found on YouTube matched this karaoke track`);
    }

    // 3. The singer, alone.
    if (!refVocals && (needs.lyrics || !refMelody)) {
      const bin = await findDemucs(true);
      if (!bin) throw new Error('This needs Demucs to hear the singer (scripts/install-demucs.sh)');
      await stage('Separating the singer (Demucs)');
      const outRoot = path.join(tmp, 'stems');
      const { code, tail, stemBase } = await runDemucs(bin, refFile, outRoot, (pct) => stage('Separating the singer (Demucs)', pct), `original ${id}`);
      if (code !== 0) throw new Error(`Demucs failed (exit ${code}): ${tail.trim().split('\n').pop()}`);
      refVocals = path.join(stemBase, 'vocals.mp3');
    }

    // 4. Whisper times the lyrics to the singer; the times move onto the karaoke track.
    if (needs.lyrics) {
      await stage('Timing the lyrics with Whisper');
      const fresh = await readMeta(id);
      const input = await readLyrics(id);
      // The lyrics now are timed to the karaoke track if they were moved onto it before (or by
      // hand in the editor: assume so when this song was timed before); otherwise, as found, to
      // the original. Whisper gets them in the original's time: it uses them for lines it can't hear.
      const onKaraoke = fresh.lyricsTime ? fresh.lyricsTime === 'karaoke' : fresh.align?.state === 'done' || !!fresh.timing;
      const inOriginal = onKaraoke ? warpLrc(input, r.unwarp) : input;
      const work = path.join(tmp, 'timing');
      await fsp.mkdir(work, { recursive: true });
      const inFile = path.join(work, 'in.lrc'), outFile = path.join(work, 'out.lrc'), reportFile = path.join(work, 'report.json');
      await fsp.writeFile(inFile, inOriginal);
      const run = await runSyncScript(['--audio', refFile, '--vocals', refVocals, '--lyrics', inFile, '--out', outFile, '--report', reportFile],
        (p) => stage('Timing the lyrics with Whisper', Math.round(p * 100)));
      if (run.code !== 0) {
        const last = run.tail.trim().split('\n').filter((l) => !l.startsWith('· ')).slice(-2).join(' ') || `exit ${run.code}`;
        notes.push(`Whisper could not time the lyrics: ${last.replace(/^sync-lyrics: /, '')}`);
        await updateMeta(id, (m) => { m.timing = { state: 'error', error: notes.at(-1), at: new Date().toISOString() }; });
      } else {
        const report = JSON.parse(await fsp.readFile(reportFile, 'utf8'));
        const s = report.stats || {};
        const hadTimes = /\[\d+:\d+/.test(input);
        if ((await readLyrics(id)) !== input) {
          notes.push('The lyrics were edited meanwhile, so the new timing was not used');
          await updateMeta(id, (m) => { m.timing = { state: 'skipped', reason: notes.at(-1), at: new Date().toISOString() }; });
        } else if (hadTimes && s.lines && s.whisper < s.lines * 0.4) {
          notes.push(`Whisper recognised only ${s.whisper} of ${s.lines} lines, so the timing was kept`);
          await updateMeta(id, (m) => { m.timing = { state: 'weak', heard: s.whisper, lines: s.lines, reason: notes.at(-1), at: new Date().toISOString() }; });
        } else {
          const timed = warpLrc(await fsp.readFile(outFile, 'utf8'), r.warp);
          await fsp.writeFile(path.join(dir, 'lyrics.before-whisper.lrc'), input);
          await fsp.writeFile(path.join(dir, 'lyrics.lrc'), timed);
          await updateMeta(id, (m) => {
            m.offset = 0; // the new times match this track
            m.lyricsTime = 'karaoke';
            m.timing = { state: 'done', heard: s.whisper, lines: s.lines, moved: s.moved, silent: s.silent, settled: s.settled, lang: report.lang, from: lib ? 'library' : 'youtube', ...(original || {}), shift: +r.shift.toFixed(2), tempo: +r.tempo.toFixed(3), at: new Date().toISOString() };
          });
          console.log(`[original ${id}] lyrics timed by Whisper: ${s.whisper}/${s.lines} lines heard`);
        }
      }
    }

    // 5. The melody, from the singer, onto the karaoke timeline.
    if (needs.melody) {
      if (!refMelody) {
        await stage('Reading the melody', 99);
        refMelody = extractMelody([await decodeMono(refVocals, 16000)], 16000, 'stems');
      }
      const m = warpMelody(refMelody, r.warp, r.duration);
      await fsp.writeFile(path.join(dir, 'melody.json'), JSON.stringify(m));
      console.log(`[original ${id}] melody: ${m.f0.filter((v) => v > 0).length} sung frames`);
    }
    await setMelodyJob(id, { state: 'done', stage: null, progress: 100, from: lib ? 'library' : 'youtube', note: notes.join('. ') || null });
  } catch (e) {
    console.error(`[original ${id}]`, e.message);
    await setMelodyJob(id, { state: 'error', stage: null, error: e.message }).catch(() => {});
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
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

  // The file's own tags name it best; the file name is the fallback.
  const tags = readTags(target);
  const guess = guessTitle(filename);
  const title = url.searchParams.get('title') || tags.title || guess.title;
  const artist = url.searchParams.get('artist') ?? (tags.artist || guess.artist);
  const dup = await findDuplicate(target, title, artist, id);
  if (dup) {
    await fsp.rm(dir, { recursive: true, force: true });
    return send(res, 200, { ...publicSong(dup, await readLyrics(dup.id)), duplicate: true });
  }
  const meta = {
    id,
    title,
    artist,
    original,
    offset: 0,
    createdAt: new Date().toISOString(),
    stems: { state: 'none' },
  };
  await writeMeta(meta);

  queueDetails(id);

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
const party = new Party({
  file: path.join(LIBRARY, '.party.json'),
  port: Number(process.env.KARAOKE_PARTY_PORT) || PORT + 1,
  webDir: WEB,
  songs: listSongs,
  song: async (id) => {
    if (!validId(id)) return null;
    try { return publicSong(await readMeta(id), await readLyrics(id)); } catch { return null; }
  },
  find: findKaraoke,
  addKaraoke: async (body) => addKaraokeSong(body),
  youtube: () => !!findYtDlp(),
  coverFile: async (id) => {
    if (!validId(id)) return null;
    try {
      const meta = await readMeta(id);
      return meta.cover && fs.existsSync(path.join(songDir(id), meta.cover)) ? path.join(songDir(id), meta.cover) : null;
    } catch { return null; }
  },
});
await party.load();
const scores = await new Scores(path.join(LIBRARY, 'scores.json')).load();
server.listen(PORT, HOST, async () => {
  console.log(`Karaoke running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  console.log(`Library: ${LIBRARY}`);
  const bin = await findDemucs(true);
  console.log(bin ? `Vocal separation: Demucs (${bin}, model ${MODEL})` : 'Vocal separation: Demucs not found, using in-browser vocal reduction');
  console.log(whisperReady() ? `Lyric sync: Whisper (${path.basename(whisper.model)})` : 'Lyric sync: Whisper not found (scripts/install-whisper.sh)');
  dedupeLibrary()
    .then((g) => g.length && console.log(`[dedupe] merged ${g.length} duplicate song${g.length > 1 ? 's' : ''}`))
    .catch((e) => console.error('[dedupe]', e))
    .then(() => resumeQueue())
    .then(() => listSongs())
    .then((songs) => songs.filter((s) => s.detailsVersion !== DETAILS_VERSION).forEach((s) => queueDetails(s.id)))
    .catch((e) => console.error(e));
});
