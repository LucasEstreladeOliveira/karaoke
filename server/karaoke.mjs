// Karaoke versions from YouTube: type a song, get its audio from a karaoke video.
//
// 1. The song is identified first (iTunes Search API: title, artist, length of the original), so
//    the video search and the lyrics lookup use the real names, not what was typed.
// 2. yt-dlp searches YouTube for "<artist> <title> karaoke"; rankVideos() scores the results:
//    karaoke words in the title, the song's own words, length close to the original, known karaoke
//    channels, popularity; covers, live versions, tutorials and versions with a guide vocal lose.
// 3. yt-dlp downloads only the audio, as MP3 (ffmpeg converts it).
// Needs yt-dlp (and ffmpeg) on the PATH, or KARAOKE_YTDLP pointing at the binary.

import { spawn, spawnSync } from 'node:child_process';
import { normName } from './library-tools.mjs';

const UA = 'LocalKaraoke/0.1';

// ---------------------------------------------------------------- yt-dlp

let ytdlp;
/** Path of yt-dlp, or null. Checked once. */
export function findYtDlp() {
  if (ytdlp !== undefined) return ytdlp;
  for (const c of [process.env.KARAOKE_YTDLP, 'yt-dlp', '/opt/homebrew/bin/yt-dlp', '/usr/local/bin/yt-dlp', '/usr/bin/yt-dlp']) {
    if (!c) continue;
    const r = spawnSync(c, ['--version'], { encoding: 'utf8', timeout: 15_000 });
    if (r.status === 0) return (ytdlp = c);
  }
  return (ytdlp = null);
}

function run(args, { onLine, timeout = 0, signal } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(findYtDlp(), args, { stdio: ['ignore', 'pipe', 'pipe'], signal });
    let out = '', err = '', buf = '';
    const timer = timeout ? setTimeout(() => p.kill('SIGKILL'), timeout) : null;
    p.stdout.on('data', (d) => {
      const s = d.toString();
      out += s;
      if (!onLine) return;
      buf += s;
      const lines = buf.split('\n');
      buf = lines.pop();
      lines.forEach(onLine);
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('error', reject);
    p.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(err.trim().split('\n').filter((l) => /ERROR/.test(l)).pop()?.replace(/^ERROR:\s*/, '') || `yt-dlp exited with ${code}`));
    });
  });
}

/** Up to `n` YouTube results for a query: { id, title, channel, duration, views, url, thumb }. */
export async function searchVideos(query, n = 15) {
  const out = await run(['--flat-playlist', '--dump-json', '--no-warnings', `ytsearch${n}:${query}`], { timeout: 30_000 });
  return out.trim().split('\n').filter(Boolean).map((l) => {
    const j = JSON.parse(l);
    return {
      id: j.id, title: j.title || '', channel: j.channel || j.uploader || '', duration: j.duration || 0,
      views: j.view_count || 0, url: `https://www.youtube.com/watch?v=${j.id}`,
      thumb: `https://i.ytimg.com/vi/${j.id}/mqdefault.jpg`,
    };
  }).filter((v) => /^[\w-]{11}$/.test(v.id));
}

/**
 * Download a video's audio as <dir>/<base>.mp3. onProgress(0..1). Resolves with the file name.
 * The id is checked, so only YouTube video ids reach yt-dlp.
 */
export async function downloadAudio(id, dir, base, onProgress, signal) {
  if (!/^[\w-]{11}$/.test(id)) throw new Error('Not a YouTube video id');
  await run([
    '--no-playlist', '--no-warnings', '-f', 'bestaudio/best', '-x', '--audio-format', 'mp3', '--audio-quality', '0',
    '--newline', '--progress-template', 'download:@@%(progress._percent_str)s',
    '-P', dir, '-o', `${base}.%(ext)s`, `https://www.youtube.com/watch?v=${id}`,
  ], {
    timeout: 15 * 60_000,
    signal,
    onLine: (l) => {
      const m = l.match(/@@\s*([\d.]+)%/);
      if (m) onProgress?.(Math.min(0.97, Number(m[1]) / 100 * 0.9));
      else if (/ExtractAudio/.test(l)) onProgress?.(0.92);
    },
  });
  return `${base}.mp3`;
}

// ---------------------------------------------------------------- identifying the song

/**
 * What song does the user mean? iTunes' best guesses for a free-text query, most likely first:
 * [{ title, artist, album, year, duration, cover }]. Empty when offline or nothing matches.
 */
export async function identifySong(query) {
  try {
    const url = `https://itunes.apple.com/search?media=music&entity=song&limit=10&term=${encodeURIComponent(query)}`;
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return [];
    const { results = [] } = await r.json();
    const seen = new Set();
    const out = [];
    for (const x of results) {
      const title = cleanTitle(x.trackName);
      const key = `${normName(title)}|${normName(x.artistName)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        title, artist: x.artistName, album: x.collectionName, year: x.releaseDate?.slice(0, 4),
        duration: x.trackTimeMillis ? Math.round(x.trackTimeMillis / 1000) : null,
        cover: x.artworkUrl100?.replace(/\/\d+x\d+bb\./, '/600x600bb.') || null,
      });
    }
    return out.slice(0, 5);
  } catch {
    return [];
  }
}

/** "Billie Jean (Remastered 2008)" → "Billie Jean". */
export function cleanTitle(s) {
  return String(s || '').replace(/\s*[([](?:[^)\]]*?(?:remaster|version|mono|stereo|edit|mix|deluxe|bonus|live|ao vivo)[^)\]]*)[)\]]/gi, '').trim();
}

// ---------------------------------------------------------------- ranking

const fold = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const KARAOKE = /\b(karaoke|videoke|instrumental|backing track|playback|minus one|sing ?along|no vocals?|sem voz)\b/;
const GUIDE = /\b(with (lead |guide )?vocals?|guide vocals?|vocal guide|com voz( guia)?|voz guia|with melody)\b/;
const BAD = /\b(live|ao vivo|en vivo|cover|reaction|react|tutorial|lesson|aula|how to|como tocar|cifra|remix|nightcore|sped ?up|slowed|8d|reverb|bass boosted|mashup|medley|shorts?|lyrics? video|letra oficial|official (music )?video|clipe oficial)\b/;
const CHANNELS = /\b(sing king|karafun|stingray|zoom karaoke|karaoke version|singstar|sing2music|cc karaoke|karaoke box|videoke|karaoke club|karaokê|ckv|party tyme|musisi karaoke|kara\w* oficial)\b/;

/**
 * Score YouTube results for a song; best first. Each gets { score, why: [reasons] }.
 * want = { title, artist, duration } (duration of the original, seconds, if known).
 */
export function rankVideos(videos, want) {
  const tWords = words(want.title), aWords = words(want.artist);
  return videos.map((v) => {
    const t = fold(v.title).replace(/[^\p{L}\p{N}]+/gu, ' ');
    const ch = fold(v.channel);
    let score = 0;
    const why = [];
    if (KARAOKE.test(t)) { score += 6; why.push('karaoke'); } else score -= 8;
    if (GUIDE.test(t)) { score -= 6; why.push('guide vocal'); }
    if (BAD.test(t.replace(KARAOKE, ''))) { score -= 6; why.push('not a karaoke track'); }
    const tHit = share(tWords, t), aHit = share(aWords, t + ' ' + ch);
    score += 5 * tHit + 2 * aHit;
    if (tHit < 0.5) { score -= 6; why.push('other song'); }
    if (CHANNELS.test(ch)) { score += 2; why.push('karaoke channel'); }
    if (/\(.*\)/.test(v.title) && /\/|\+|&/.test(v.title.replace(/\(.*?\)/g, '')) && tHit < 1) score -= 2; // medleys "A / B"
    const d = v.duration || 0;
    if (d && (d < 75 || d > 900)) { score -= 10; why.push('too short or too long'); }
    else if (want.duration && d) {
      const off = Math.abs(d - want.duration);
      if (off <= 12) { score += 3; why.push('same length'); }
      else if (off <= 30) score += 1;
      else if (off > 75) { score -= 4; why.push('different length'); }
    }
    score += Math.min(3, Math.log10((v.views || 0) + 1) * 0.5);
    return { ...v, score: Math.round(score * 10) / 10, why };
  }).sort((a, b) => b.score - a.score);
}

function words(s) {
  const minor = new Set(['the', 'a', 'of', 'and', 'de', 'do', 'da', 'e', 'o', 'feat', 'ft']);
  return fold(s).replace(/[^\p{L}\p{N}]+/gu, ' ').split(' ').filter((w) => w && !minor.has(w));
}

function share(ws, text) {
  if (!ws.length) return 1;
  const have = new Set(text.split(' '));
  return ws.filter((w) => have.has(w)).length / ws.length;
}

/**
 * The original recording, to time lyrics against (server/align.mjs): official audio uploads,
 * "- Topic" channels (the label's own audio), the length closest to `duration` (the length the
 * lyrics were timed to). Returns the best video, or null when none is convincing.
 */
export function pickOriginal(videos, want, duration) {
  return pickOriginals(videos, want, duration)[0] || null;
}

/** Every likely original recording among the results, best first. */
export function pickOriginals(videos, want, duration) {
  const tWords = words(want.title), aWords = words(want.artist);
  const out = [];
  for (const v of videos) {
    const t = fold(v.title).replace(/[^\p{L}\p{N}]+/gu, ' ');
    const ch = fold(v.channel);
    const chText = ch.replace(/[^\p{L}\p{N}]+/gu, ' ').replace(/ topic$/, '').trim();
    if (KARAOKE.test(t) || BAD.test(t.replace(/official (music )?video|clipe oficial|lyrics? video|letra oficial/g, '')) || NOT_ORIGINAL.test(t)) continue;
    // The title's words may be in the channel's name: with no artist known, "coincidencias jao"
    // is the song "Coincidências" on the channel "Jão".
    let score = 5 * share(tWords, `${t} ${chText}`) + 2 * share(aWords, `${t} ${chText}`);
    if (/ topic$/.test(ch)) score += 4;
    // The artist's own channel.
    const chWords = words(chText);
    if (chWords.length && (aWords.length ? share(aWords, chWords.join(' ')) === 1 && share(chWords, aWords.join(' ')) === 1
      : chWords.every((w) => tWords.includes(w)))) score += 3;
    if (/\b(official audio|audio oficial|audio)\b/.test(t)) score += 3;
    if (duration && v.duration) {
      const off = Math.abs(v.duration - duration);
      score += off <= 2 ? 6 : off <= 5 ? 3 : off <= 15 ? 0 : -8;
    }
    if (score >= ORIGINAL_ENOUGH) out.push({ ...v, score });
  }
  return out.sort((a, b) => b.score - a.score);
}

// Low enough to take an artist's own upload when the song's length isn't known: the alignment
// with the karaoke track checks it is the same recording before anything is used.
const ORIGINAL_ENOUGH = 8;
const NOT_ORIGINAL = /\b(turne|tour|show|acustico|acoustic|unplugged|fan ?made|studio version|versao|version|demo|ensaio|rehearsal|karaoke)\b/;

/** Is the best result good enough to pick without asking? */
export const GOOD_ENOUGH = 8;

/**
 * Lyrics from LRCLIB for a karaoke track: synced ones whose length is closest to the original's.
 * Returns { text, duration } (the length of the recording they were timed to), or null.
 */
export function pickLyrics(list, { title, artist, duration }) {
  const t = normName(cleanTitle(title)), a = normName(artist);
  const ok = list.filter((x) => {
    const xt = normName(cleanTitle(x.trackName)), xa = normName(x.artistName);
    return (xt === t || xt.startsWith(t) || t.startsWith(xt)) && (!a || xa.includes(a) || a.includes(xa));
  });
  const score = (x) => (x.syncedLyrics ? 0 : 1000) + (duration && x.duration ? Math.abs(x.duration - duration) : 500);
  const best = ok.sort((x, y) => score(x) - score(y))[0];
  const text = best ? (best.syncedLyrics || best.plainLyrics || '') : '';
  return text ? { text, duration: best.duration || null, synced: !!best.syncedLyrics } : null;
}
