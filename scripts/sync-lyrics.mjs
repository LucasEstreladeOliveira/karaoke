#!/usr/bin/env node
// Sync a song's lyrics to its recording.
//
//   node scripts/sync-lyrics.mjs capim              a song from the karaoke library (id or title)
//   node scripts/sync-lyrics.mjs --audio song.mp3 --lyrics song.lrc --out synced.lrc
//
// With whisper.cpp installed (scripts/install-whisper.sh), the vocals are transcribed and the
// lyric text is matched word by word to what was sung, so every line and word gets a real time.
// Each line start is then snapped onto the vocal onset in the waveform. Without Whisper, lyrics
// that already have timestamps are fitted to the vocal onsets (overall shift and tempo, then
// small per-line corrections).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseLrc, formatStamp } from '../web/js/lrc.js';
import { syncLines } from './sync/align.mjs';
import { loadSong, voiceShare, snapToOnsets, fitToOnsets, resample, writeWav, tmpDir } from './sync/audio.mjs';
import { findWhisper, transcribe, transcribeClips, promptFrom } from './sync/whisper.mjs';
import { sungParts, silentLines, moveToVoice, snapToPhrases } from './sync/voice.mjs';
import { settle, listenAgain, CLIP } from './sync/reference.mjs';
import { mergeTries, recognised } from './sync/merge.mjs';
import { detectLanguage } from './sync/lang.mjs';

const HELP = `Sync lyrics to a song.

Usage:
  node scripts/sync-lyrics.mjs SONG [options]          SONG = library id or part of the title
  node scripts/sync-lyrics.mjs --audio FILE --lyrics FILE [--out FILE] [options]

Options:
  --dry-run        show the new timing without saving
  --lang CODE      language sung, for Whisper (pt, en, es…; default: guessed from the lyrics)
  --model FILE     whisper.cpp model (default: the best one installed)
  --no-whisper     use the waveform only (lyrics must already have timestamps)
  --no-words       time lines only, not every word
  --no-prompt      do not give Whisper the lyrics as a hint
  --listen WHAT    what Whisper hears: vocals or mix (default: vocals if split with Demucs, else mix)
  --snap           also snap Whisper's line starts onto vocal onsets in the waveform
  --vocals FILE    a separated vocal track for the song (with --audio)
  --report FILE    also write what was done as JSON
  --progress       print "· @progress 0.42" lines (for the app)
  --keep-temp      keep the temporary audio files
  -h, --help       this help

The library is ${libraryDir()} (set KARAOKE_LIBRARY to change it).`;

function libraryDir() {
  if (process.env.KARAOKE_LIBRARY) return process.env.KARAOKE_LIBRARY;
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library/Application Support/Karaoke/library');
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'karaoke/library');
}

function parseArgs(argv) {
  const o = { words: true, prompt: true, whisper: true, lang: 'auto' };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], next = () => { if (i + 1 >= argv.length) fail(`${a} needs a value`); return argv[++i]; };
    if (a === '-h' || a === '--help') { console.log(HELP); process.exit(0); }
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--no-whisper') o.whisper = false;
    else if (a === '--no-words') o.words = false;
    else if (a === '--no-prompt') o.prompt = false;
    else if (a === '--keep-temp') o.keepTemp = true;
    else if (a === '--snap') o.snap = true;
    else if (a === '--progress') o.progress = true;
    else if (a === '--lang') o.lang = next();
    else if (a === '--model') o.model = next();
    else if (a === '--listen') o.listen = next();
    else if (a === '--audio') o.audio = next();
    else if (a === '--lyrics') o.lyrics = next();
    else if (a === '--out') o.out = next();
    else if (a === '--vocals') o.vocals = next();
    else if (a === '--report') o.report = next();
    else if (a.startsWith('-')) fail(`Unknown option ${a} (see --help)`);
    else rest.push(a);
  }
  o.song = rest.join(' ');
  return o;
}

function fail(msg) { console.error(`sync-lyrics: ${msg}`); process.exit(1); }
const log = (m) => console.error(`· ${m}`);
const plain = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** Find a library song by id or title words. */
function findSong(query) {
  const lib = libraryDir();
  if (!fs.existsSync(lib)) fail(`No library at ${lib}`);
  const songs = fs.readdirSync(lib).flatMap((id) => {
    try { return [{ id, dir: path.join(lib, id), meta: JSON.parse(fs.readFileSync(path.join(lib, id, 'meta.json'), 'utf8')) }]; } catch { return []; }
  });
  const exact = songs.find((s) => s.id === query);
  if (exact) return exact;
  const q = plain(query).split(/\s+/).filter(Boolean);
  const hits = songs.filter((s) => q.every((w) => plain(`${s.meta.title} ${s.meta.artist || ''}`).includes(w)));
  if (hits.length === 1) return hits[0];
  if (!hits.length) fail(`No song matches "${query}". Songs: ${songs.map((s) => s.meta.title).join(', ')}`);
  const sameTitle = hits.filter((s) => plain(s.meta.title) === plain(query));
  if (sameTitle.length === 1) return sameTitle[0];
  fail(`"${query}" matches several songs: ${hits.map((s) => `${s.meta.title} (${s.id})`).join(', ')}`);
}

function toLrcText(lines, { words, title, artist }) {
  const out = [];
  if (title) out.push(`[ti:${title}]`);
  if (artist) out.push(`[ar:${artist}]`);
  for (const l of lines) {
    if (l.time == null) { if (l.text) out.push(l.text); continue; }
    const timedWords = words && l.text && l.words?.length && l.words.every((w) => w.time != null);
    const body = timedWords ? l.words.map((w) => `<${formatStamp(w.time)}>${w.text}`).join(' ') : l.text;
    out.push(`[${formatStamp(l.time)}]${body}`);
  }
  return out.join('\n') + '\n';
}

function report(lines) {
  const rows = lines.filter((l) => l.text);
  const how = { whisper: 'heard', kept: 'moved', spread: 'guessed', fit: 'fitted' };
  for (const l of rows) {
    const old = l.old != null ? formatStamp(l.old) : '   --   ';
    const now = l.time != null ? formatStamp(l.time) : '   --   ';
    const d = l.old != null && l.time != null ? `${l.time - l.old >= 0 ? '+' : ''}${(l.time - l.old).toFixed(2)}` : '';
    console.log(`${old} → ${now} ${d.padStart(6)}  ${(how[l.source] || '').padEnd(7)} ${l.text.slice(0, 60)}`);
  }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  let audioFile, vocalsFile, lyricsText, outFile, song;
  if (o.audio) {
    if (!o.lyrics) fail('--audio needs --lyrics');
    audioFile = o.audio;
    vocalsFile = o.vocals;
    lyricsText = fs.readFileSync(o.lyrics, 'utf8');
    outFile = o.out || o.lyrics.replace(/(\.\w+)?$/, '.synced.lrc');
  } else {
    if (!o.song) { console.log(HELP); process.exit(1); }
    song = findSong(o.song);
    audioFile = path.join(song.dir, song.meta.original);
    const v = path.join(song.dir, 'vocals.mp3');
    if (song.meta.stems?.state === 'done' && fs.existsSync(v)) vocalsFile = v;
    const lrc = path.join(song.dir, 'lyrics.lrc');
    if (!fs.existsSync(lrc)) fail(`"${song.meta.title}" has no lyrics yet: add them in the app first`);
    lyricsText = fs.readFileSync(lrc, 'utf8');
    outFile = o.out || lrc;
    log(`${song.meta.title}${song.meta.artist ? ` · ${song.meta.artist}` : ''}`);
  }
  const parsed = parseLrc(lyricsText, { keepUnsynced: true });
  const lines = parsed.lines.map((l) => ({ text: l.text, time: l.time, words: l.words }));
  if (!lines.some((l) => l.text)) fail('The lyrics are empty');
  if (o.lang === 'auto') {
    o.lang = detectLanguage(lines.map((l) => l.text).join('\n'));
    if (o.lang !== 'auto') log(`Language: ${o.lang} (from the lyrics)`);
  }

  // One overall progress figure: decoding, finding the voice, then Whisper (by far the longest).
  let lastShown = -1;
  const progress = (p) => {
    if (!o.progress) return;
    const pct = Math.round(Math.max(0, Math.min(1, p)) * 100);
    // writeSync: the separation step blocks the event loop, and piped stderr is async on macOS.
    if (pct !== lastShown) { lastShown = pct; fs.writeSync(2, `· @progress ${(pct / 100).toFixed(2)}\n`); }
  };
  const PHASE = { decode: [0, 0.03], voice: [0.03, 0.15], listen: [0.15, 0.97] };
  const within = ([a, b]) => (x) => progress(a + (b - a) * x);

  const tmp = tmpDir();
  try {
    log('Decoding audio…');
    progress(0);
    const audio = loadSong(audioFile, vocalsFile, tmp, log, within(PHASE.voice));
    progress(PHASE.voice[1]);
    log(`Vocals: ${audio.vocalSource === 'demucs' ? 'Demucs stem' : 'separated from the mix'} · ${audio.duration.toFixed(0)} s`);
    const vs = voiceShare(audio.vocals, audio.mix, audio.rate);

    let result, method;
    const w = o.whisper ? findWhisper(o.model) : { error: 'disabled' };
    if (!w.error) {
      const listen = o.listen || (audio.vocalSource === 'demucs' ? 'vocals' : 'mix');
      const wav = path.join(tmp, 'listen.wav');
      const parts = audio.vocalSource === 'demucs' ? sungParts(audio.vocals, audio.rate) : [];
      // Whisper sometimes loops or skips on music. When it recognised too little, listen again
      // without hint or context, then to the full mix, and fill the gaps of the best try with
      // what the others heard there.
      const tries = [[listen, o.prompt, true], [listen, false, false], ...(listen === 'vocals' && !o.listen ? [['mix', o.prompt, true], ['mix', false, false]] : [])];
      const all = [];
      let heard = [];
      for (const [k, [what, hint, context]] of tries.entries()) {
        writeWav(wav, resample(what === 'vocals' ? audio.vocals : audio.mix, audio.rate, 16000), 16000);
        const [a, b] = PHASE.listen, at = (x) => a + (b - a) * (1 - 0.5 ** k + x * 0.5 ** (k + 1));
        all.push(await transcribe(wav, { ...w, lang: o.lang, context, prompt: hint ? promptFrom(lines) : '', log, onProgress: (p) => progress(at(p)) }));
        heard = mergeTries(lines, all, parts);
        const good = recognised(lines, heard, parts), total = lines.filter((l) => l.text).length;
        log(`Try ${k + 1} (${what}${hint ? ', with the lyrics as a hint' : ''}): ${recognised(lines, all[k], parts)} of ${total} lines recognised where someone sings, ${good} with the tries together`);
        if (good >= total * 0.8) break;
      }
      progress(PHASE.listen[1]);
      const precise = heard.filter((h) => h.dtw).length;
      log(`Whisper heard ${heard.length} words${precise ? ` (${precise} with precise DTW timing)` : ''}`);
      result = { precise: precise > heard.length / 2 };
      result = { ...syncLines(lines, heard), precise: result.precise };
      const s = result.stats;
      // Where Whisper and the lyrics' own times disagree: listen to both places again.
      const heardAt = parts.length ? await listenAgain(result.lines, (starts) => {
        log(`Listening again to ${starts.length} places where the old and new times disagree`);
        const files = starts.map((t, i) => {
          const f = path.join(tmp, `clip-${i}.wav`), from = Math.round(t * audio.rate);
          writeWav(f, resample(audio.vocals.subarray(from, from + CLIP * audio.rate), audio.rate, 16000), 16000);
          return f;
        });
        return transcribeClips(files, { ...w, lang: o.lang });
      }).catch((e) => { log(e.message); return null; }) : null;
      s.settled = settle(result.lines, parts, heardAt);
      if (s.settled) log(`${s.settled} lines were matched to the wrong place: put back where the lyrics had them`);
      s.moved = moveToVoice(result.lines, parts) + snapToPhrases(result.lines, parts);
      s.silent = silentLines(result.lines, parts);
      if (parts.length) log(`Moved ${s.moved} line starts onto the singing${s.silent ? `; ${s.silent} still start while nobody sings` : ''}`);
      log(`Matched ${s.wordsMatched} of ${s.words} lyric words; ${s.whisper} of ${s.lines} lines placed by what was sung`);
      if (s.whisper < s.lines * 0.3) log('Few lines were recognised: check the result, or try --lang, --listen vocals or a larger model');
      method = 'whisper';
    } else {
      if (o.whisper) log(`No Whisper: ${w.error}. Using the waveform only.`);
      if (!lines.some((l) => l.time != null)) fail('These lyrics have no timestamps, so syncing them needs Whisper (scripts/install-whisper.sh)');
      const fit = fitToOnsets(lines, vs);
      log(`Waveform fit: shifted ${fit.shift >= 0 ? '+' : ''}${fit.shift.toFixed(2)} s, tempo ×${fit.scale.toFixed(3)}`);
      log('Note: the waveform alone only corrects small errors (a few seconds) and a lead instrument can fool it. Check the result, or install Whisper.');
      result = { lines: fit.lines.map((l) => ({ ...l, source: l.text ? 'fit' : 'blank' })) };
      method = 'waveform';
    }
    // DTW word times are already precise, and the waveform can be fooled by a lead instrument, so
    // only snap when the times are rough (no DTW) or when asked to.
    if (method === 'waveform' || !result.precise || o.snap) {
      const moved = snapToOnsets(result.lines, vs);
      log(`Snapped ${moved} line starts onto the vocal onsets`);
    }

    report(result.lines);
    const text = toLrcText(result.lines, { words: o.words && method === 'whisper', title: song?.meta.title, artist: song?.meta.artist });
    if (o.dryRun) { log('Dry run: nothing saved'); return; }
    if (fs.existsSync(outFile)) {
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
      const backup = outFile.replace(/\.lrc$/, '') + `.backup-${stamp}.lrc`;
      fs.copyFileSync(outFile, backup);
      log(`Previous lyrics kept in ${path.basename(backup)}`);
    }
    fs.writeFileSync(outFile, text);
    progress(1);
    if (o.report) fs.writeFileSync(o.report, JSON.stringify({ method, lang: o.lang, stats: result.stats || null }));
    if (song && song.meta.offset) {
      // The new timestamps already match the recording.
      fs.writeFileSync(path.join(song.dir, 'meta.json'), JSON.stringify({ ...song.meta, offset: 0 }, null, 2));
      log('Reset the lyric offset to 0');
    }
    log(`Saved ${outFile}`);
  } finally {
    if (!o.keepTemp) fs.rmSync(tmp, { recursive: true, force: true });
    else log(`Temporary files in ${tmp}`);
  }
}

main().catch((e) => fail(e.message));
