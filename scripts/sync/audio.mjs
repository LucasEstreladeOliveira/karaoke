// Audio half of lyric syncing: decoding, the vocal track, and vocal onsets from the waveform.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { separate } from '../../web/js/separate.js';
import { lineWords } from './align.mjs';

const has = (cmd) => { try { execFileSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }); return true; } catch { return false; } };

/** Decode any audio file to 16-bit PCM WAV at `rate` with `channels`, using ffmpeg or (macOS) afconvert. */
export function decodeToWav(input, output, { rate = 44100, channels = 2 } = {}) {
  if (has('ffmpeg')) {
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', input, '-ac', String(channels), '-ar', String(rate), '-c:a', 'pcm_s16le', output]);
  } else if (has('afconvert')) {
    execFileSync('afconvert', ['-f', 'WAVE', '-d', `LEI16@${rate}`, '-c', String(channels), input, output]);
  } else {
    throw new Error('Need ffmpeg to decode audio (Arch: sudo pacman -S ffmpeg, macOS: brew install ffmpeg)');
  }
}

/** Read a 16-bit PCM WAV into Float32Array channels. */
export function readWav(file) {
  const b = fs.readFileSync(file);
  let off = 12, fmt = null;
  while (off < b.length) {
    const id = b.toString('ascii', off, off + 4), size = b.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = { channels: b.readUInt16LE(off + 10), rate: b.readUInt32LE(off + 12), bits: b.readUInt16LE(off + 22) };
    if (id === 'data') {
      if (!fmt || fmt.bits !== 16) throw new Error('Expected 16-bit PCM WAV');
      const frames = Math.floor(size / (2 * fmt.channels));
      const ch = Array.from({ length: fmt.channels }, () => new Float32Array(frames));
      for (let i = 0; i < frames; i++) for (let c = 0; c < fmt.channels; c++) ch[c][i] = b.readInt16LE(off + 8 + 2 * (i * fmt.channels + c)) / 32768;
      return { rate: fmt.rate, channels: ch };
    }
    off += 8 + size + (size & 1);
  }
  throw new Error(`No audio data in ${file}`);
}

/** Write mono Float32 samples as 16-bit WAV. */
export function writeWav(file, samples, rate) {
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + samples.length * 2, 4); b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(samples.length * 2, 40);
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32767))), 44 + 2 * i);
  fs.writeFileSync(file, b);
}

export function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'karaoke-sync-'));
}

/** Linear-interpolating resample of mono audio. */
export function resample(x, from, to) {
  if (from === to) return x;
  const ratio = from / to, n = Math.floor(x.length / ratio), out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * ratio, k = Math.floor(p), f = p - k;
    out[i] = x[k] * (1 - f) + (x[Math.min(k + 1, x.length - 1)] ?? 0) * f;
  }
  return out;
}

/**
 * Load the song as stereo, and its vocals: from Demucs' vocal stem when there is one, otherwise
 * separated here (centre of the mix, voice band, sustained sounds). Returns mono Float32 arrays.
 */
export function loadSong(originalFile, vocalsFile, dir, log = () => {}, onProgress = () => {}) {
  const mixWav = path.join(dir, 'mix.wav');
  decodeToWav(originalFile, mixWav);
  const { rate, channels } = readWav(mixWav);
  const L = channels[0], R = channels[1] ?? channels[0];
  const mix = new Float32Array(L.length);
  for (let i = 0; i < L.length; i++) mix[i] = 0.5 * (L[i] + R[i]);
  let vocals, vocalSource;
  if (vocalsFile && fs.existsSync(vocalsFile)) {
    const vWav = path.join(dir, 'vocals.wav');
    decodeToWav(vocalsFile, vWav, { rate, channels: 1 });
    vocals = readWav(vWav).channels[0];
    vocalSource = 'demucs';
  } else {
    log('Separating the vocals from the mix…');
    const l = L.slice(), r = R.slice();
    separate(l, r, rate, onProgress); // l, r become the vocals
    vocals = new Float32Array(l.length);
    for (let i = 0; i < l.length; i++) vocals[i] = 0.5 * (l[i] + r[i]);
    vocalSource = 'separated';
  }
  return { rate, mix, vocals, vocalSource, duration: mix.length / rate };
}

/**
 * Share of the sound that is voice, every 10 ms (0..1), smoothed over 100 ms. Rises where the
 * singer comes in; used to place line starts on the actual first syllable.
 */
export function voiceShare(vocals, mix, rate) {
  const hop = Math.round(rate / 100), frames = Math.floor(vocals.length / hop);
  const v = new Float64Array(frames), t = new Float64Array(frames);
  for (let f = 0; f < frames; f++) {
    let a = 0, b = 0;
    for (let i = f * hop; i < (f + 1) * hop; i++) { a += vocals[i] * vocals[i]; b += mix[i] * mix[i]; }
    v[f] = a; t[f] = b;
  }
  const smooth = (a) => { const o = new Float64Array(frames); let s = 0; for (let i = 0; i < frames; i++) { s += a[i]; if (i >= 10) s -= a[i - 10]; o[i] = s; } return o; };
  const V = smooth(v), T = smooth(t);
  return { hop: 0.01, share: Float32Array.from(V, (x, i) => Math.min(1, x / (T[i] + 1e-9))) };
}

/** How sharply the voice comes in at time t: share just after minus just before. */
export function onsetContrast({ hop, share }, t) {
  const mean = (a, b) => {
    const i = Math.max(0, Math.round(a / hop)), j = Math.min(share.length, Math.round(b / hop));
    let s = 0; for (let k = i; k < j; k++) s += share[k];
    return j > i ? s / (j - i) : 0;
  };
  return mean(t, t + 0.5) - mean(t - 0.45, t - 0.05);
}

/**
 * Nudge each timed line onto the nearest clear vocal onset within [-before, +after] seconds.
 * Only moves a line when the onset there is clearly stronger. Words move with their line.
 */
export function snapToOnsets(lines, vs, { before = 0.35, after = 0.25, minGain = 0.08 } = {}) {
  let moved = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.time == null || !l.text) continue;
    const prev = lines.slice(0, i).reverse().find((x) => x.time != null);
    const next = lines.slice(i + 1).find((x) => x.time != null);
    const c0 = onsetContrast(vs, l.time);
    let best = 0, bestC = c0;
    for (let d = -before; d <= after + 1e-9; d += 0.01) {
      const t = l.time + d;
      if ((prev && t < prev.time + 0.3) || (next && t > next.time - 0.3)) continue;
      const c = onsetContrast(vs, t);
      if (c > bestC) { bestC = c; best = d; }
    }
    if (best !== 0 && bestC - c0 >= minGain) {
      l.time += best;
      const timed = (l.words || []).filter((w) => w.time != null);
      if (timed[0]) timed[0].time = l.time;
      for (const w of timed.slice(1)) if (w.time < l.time) w.time = l.time;
      moved++;
    }
  }
  return moved;
}

/**
 * Without a transcript: fit old timestamps to the vocal onsets. Finds the overall shift and
 * tempo stretch that best explain where the singing starts, then lets individual lines move
 * a little more when the evidence is clear.
 */
export function fitToOnsets(lines, vs) {
  const timed = lines.filter((l) => l.time != null && l.text);
  if (timed.length < 3) throw new Error('The waveform-only sync needs lyrics that already have timestamps');
  const anchor = timed[0].time;
  let best = { sc: -Infinity, shift: 0, scale: 1 };
  for (let scale = 0.97; scale <= 1.03 + 1e-9; scale += 0.002) {
    for (let shift = -5; shift <= 5 + 1e-9; shift += 0.02) {
      let sc = 0;
      for (const l of timed) sc += onsetContrast(vs, anchor + (l.time - anchor) * scale + shift);
      if (sc > best.sc) best = { sc, shift, scale };
    }
  }
  const map = (t) => anchor + (t - anchor) * best.scale + best.shift;
  const out = lines.map((l) => ({ ...l, old: l.time, time: l.time == null ? null : map(l.time), words: l.words?.map((w) => ({ ...w, time: w.time == null ? null : map(w.time) })) ?? lineWords(l.text || '').map((text) => ({ text, time: null })) }));
  return { lines: out, shift: best.shift, scale: best.scale };
}
