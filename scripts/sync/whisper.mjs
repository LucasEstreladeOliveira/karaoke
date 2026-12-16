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
  const args = ['-m', model, '-f', wav16k, '-l', lang, '-t', String(threads), '-ml', '1', '-sow', '-oj', '-of', outBase, '-np'];
  if (prompt) args.push('--prompt', prompt);
  // Token-level timing alignment, when the model is one whisper.cpp has presets for.
  const preset = { 'large-v3-turbo': 'large.v3.turbo', 'large-v3': 'large.v3', medium: 'medium', small: 'small', base: 'base' };
  const name = Object.keys(preset).find((k) => path.basename(model).includes(k));
  const attempts = name ? [[...args, '-dtw', preset[name]], args] : [args];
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

/** whisper.cpp JSON (one word per segment with -ml 1 -sow) → timed words. */
export function parseTranscript(json) {
  const words = [];
  for (const seg of json.transcription || []) {
    const text = (seg.text || '').trim();
    // Skip non-speech markers like [Música], (music), ♪.
    if (!text || /^[[(♪*].*[\])♪*]?$/.test(text) || /^[♪♫]+$/.test(text)) continue;
    const start = (seg.offsets?.from ?? 0) / 1000, end = (seg.offsets?.to ?? 0) / 1000;
    for (const piece of text.split(/\s+/)) words.push({ text: piece, start, end });
  }
  return words;
}
