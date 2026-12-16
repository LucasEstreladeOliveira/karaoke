// Speech recognition with whisper.cpp (whisper-cli): timed words for the lyric aligner.

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BINARIES = ['whisper-cli', 'whisper-cpp', 'whisper.cpp', 'whisper-main'];
// Best first. large-v3-turbo is accurate on singing and still quick; smaller ones are fallbacks.
const MODEL_PREFERENCE = ['large-v3-turbo', 'large-v3', 'medium', 'small', 'base'];

function which(cmd) {
  try { return execFileSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).trim() || null; } catch { return null; }
}

/** Folders where models are looked for. */
export function modelDirs() {
  const dirs = [];
  if (process.env.KARAOKE_WHISPER_MODELS) dirs.push(process.env.KARAOKE_WHISPER_MODELS);
  if (process.platform === 'darwin') dirs.push(path.join(os.homedir(), 'Library/Application Support/Karaoke/models'));
  dirs.push(path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'karaoke/models'));
  dirs.push('/opt/homebrew/share/whisper-cpp', '/usr/local/share/whisper-cpp', '/usr/share/whisper.cpp/models');
  return dirs;
}

/** { bin, model } or null with a reason. */
export function findWhisper(modelArg) {
  const bin = process.env.KARAOKE_WHISPER_BIN || BINARIES.map(which).find(Boolean);
  if (!bin) return { error: 'whisper.cpp is not installed (run scripts/install-whisper.sh)' };
  let model = modelArg || process.env.KARAOKE_WHISPER_MODEL;
  if (!model) {
    const found = modelDirs().flatMap((d) => { try { return fs.readdirSync(d).filter((f) => /^ggml-.*\.bin$/.test(f)).map((f) => path.join(d, f)); } catch { return []; } });
    const rank = (f) => { const i = MODEL_PREFERENCE.findIndex((m) => path.basename(f).includes(m)); return i < 0 ? 99 : i; };
    model = found.sort((a, b) => rank(a) - rank(b))[0];
  }
  if (!model || !fs.existsSync(model)) return { error: 'No whisper model found (run scripts/install-whisper.sh, or pass --model FILE)' };
  return { bin, model };
}

/** whisper.cpp's HTTP server (keeps the model loaded, for checking sung words live), or null. */
export function findWhisperServer() {
  if (process.env.KARAOKE_WHISPER_SERVER) return process.env.KARAOKE_WHISPER_SERVER;
  const w = findWhisper();
  if (w.error) return null;
  const sibling = path.join(path.dirname(w.bin), 'whisper-server');
  return (path.isAbsolute(w.bin) && fs.existsSync(sibling) ? sibling : null) || which('whisper-server');
}

/** The lyrics as a recognition hint: Whisper then expects these words and spellings. */
export function promptFrom(lines, max = 600) {
  const seen = new Set(), parts = [];
  for (const l of lines) {
    const t = (l.text || '').trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    parts.push(t);
  }
  let p = parts.join(' / ');
  if (p.length > max) p = p.slice(0, p.lastIndexOf(' ', max));
  return p;
}

/**
 * Transcribe a 16 kHz mono WAV. Returns [{ text, start, end }] words in seconds.
 * lang: "auto" or a code like "pt"; prompt: optional hint text.
 */
export function transcribe(wav16k, { bin, model, lang = 'auto', prompt = '', threads = Math.max(2, os.cpus().length - 1), log = () => {} }) {
  const outBase = wav16k.replace(/\.wav$/, '');
  const args = ['-m', model, '-f', wav16k, '-l', lang, '-t', String(threads), '-ml', '1', '-sow', '-ojf', '-of', outBase, '-np'];
  if (prompt) args.push('--prompt', prompt);
  // Word times from Whisper's own timestamp tokens drift badly on music (seconds). DTW aligns every
  // token to the audio through the model's attention and is far more precise. It needs a preset
  // for the model, and flash attention off (whisper.cpp silently skips DTW otherwise).
  const preset = { 'large-v3-turbo': 'large.v3.turbo', 'large-v3': 'large.v3', 'large-v2': 'large.v2', medium: 'medium', small: 'small', base: 'base', tiny: 'tiny' };
  const name = Object.keys(preset).find((k) => path.basename(model).includes(k));
  if (!name) log('No DTW preset for this model: word times will be rough (use a large-v3-turbo, medium or small model)');
  const attempts = name ? [[...args, '-nfa', '-dtw', preset[name]], args] : [args];
  let res;
  for (const a of attempts) {
    log(`Running ${path.basename(bin)} with ${path.basename(model)}…`);
    res = spawnSync(bin, a, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (res.status === 0 && fs.existsSync(`${outBase}.json`)) break;
  }
  if (res.status !== 0) throw new Error(`whisper failed: ${(res.stderr || res.error?.message || '').trim().split('\n').slice(-3).join(' ')}`);
  const json = JSON.parse(fs.readFileSync(`${outBase}.json`, 'utf8'));
  return parseTranscript(json);
}

/**
 * whisper.cpp JSON (one word per segment with -ml 1 -sow) → timed words. Uses the DTW time of the
 * word's first token when present (-ojf with -dtw), else the segment's own timestamps.
 */
export function parseTranscript(json) {
  const words = [];
  for (const seg of json.transcription || []) {
    const text = (seg.text || '').trim();
    // Skip non-speech markers like [Música], (music), ♪.
    if (!text || /^[[(♪*].*[\])♪*]?$/.test(text) || /^[♪♫]+$/.test(text)) continue;
    const dtw = (seg.tokens || []).filter((t) => !/^\[_/.test(t.text || '') && t.t_dtw != null && t.t_dtw >= 0).map((t) => t.t_dtw / 100);
    let start = (seg.offsets?.from ?? 0) / 1000, end = (seg.offsets?.to ?? 0) / 1000;
    if (dtw.length) { start = dtw[0]; end = Math.max(start + 0.05, dtw[dtw.length - 1] + 0.1); }
    for (const piece of text.split(/\s+/)) words.push({ text: piece, start, end, dtw: dtw.length > 0 });
  }
  return words;
}
