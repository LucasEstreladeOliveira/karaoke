// Taking the music out of a home theater's mixed output. The "home theater" here delays the music,
// mixes its channels unevenly and changes the tone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FFT, MusicRemover, DelayFinder, DECIMATE, PROCESS_DELAY } from '../web/js/cancel.js';
import { verdict } from '../web/js/unmix.js';
import { yin, resampleTo16k, NEEDED } from '../web/js/pitch.js';

const RATE = 48000, SECS = 12, N = RATE * SECS, DELAY = 6600;

let seed = 1;
const rand = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; };

/** Four chords going round, one every half second, a loud lead melody, a hi-hat, and some width
 * between the channels. */
function song() {
  const left = new Float32Array(N), right = new Float32Array(N);
  const chords = [[220, 262, 330], [175, 220, 262], [131, 165, 196], [196, 247, 294]];
  let notes = [];
  for (let i = 0; i < N; i++) {
    if (i % (RATE / 2) === 0) notes = chords[(i / (RATE / 2)) % 4];
    const t = i / RATE, beat = (i % (RATE / 4)) / RATE;
    const tone = notes.map((f) => Math.sin(2 * Math.PI * f * t) + 0.4 * Math.sin(4 * Math.PI * f * t));
    const hat = rand() * Math.exp(-beat * 30);
    const lead = 0.3 * Math.sin(4 * Math.PI * notes[0] * t);
    left[i] = 0.04 * (tone[0] + tone[1]) + lead + 0.2 * hat;
    right[i] = 0.04 * (tone[1] + tone[2]) + lead + 0.2 * hat;
  }
  return [left, right];
}

function theater([left, right]) {
  const out = new Float32Array(N);
  let low = 0;
  for (let i = DELAY; i < N; i++) {
    const x = 0.5 * left[i - DELAY] + 0.3 * right[i - DELAY];
    low += 0.05 * (x - low);
    out[i] = 0.7 * x + 0.6 * low + 0.0005 * rand();
  }
  return out;
}

const music = song(), back = theater(music);

function clean(mic, delay = DELAY) {
  const remover = new MusicRemover(RATE), out = new Float32Array(N);
  if (delay != null) remover.setDelay(delay);
  for (let i = 0; i < N; i += 128) {
    const cut = (x) => x.subarray(i, i + 128);
    remover.process(cut(mic), cut(music[0]), cut(music[1]), cut(out));
  }
  return { out, removed: remover.removed };
}

const pitches = (x, from) => {
  const need = Math.ceil((NEEDED + 8) * 3), found = [];
  for (let i = from; i + need < N; i += RATE / 25) {
    const y = resampleTo16k(x.subarray(i, i + need), RATE);
    found.push(yin(y, y.length - NEEDED, { threshold: 0.15, gate: 0.006 }));
  }
  return found;
};
const power = (x) => x.reduce((s, v) => s + v * v, 0) / x.length;

test('the FFT and its inverse undo each other', () => {
  const fft = new FFT(64);
  const x = Float64Array.from({ length: 64 }, rand), re = x.slice(), im = new Float64Array(64);
  fft.forward(re, im);
  fft.inverse(re, im);
  x.forEach((v, i) => assert.ok(Math.abs(v - re[i]) < 1e-12 && Math.abs(im[i]) < 1e-12));
});

test('music alone is taken out and scores nothing', () => {
  const { out, removed } = clean(back);
  const db = 10 * Math.log10(power(back.subarray(RATE * 4)) / power(out.subarray(RATE * 4)));
  assert.ok(db > 15, `removed ${db.toFixed(1)} dB`);
  assert.ok(removed > 15);
  const share = (x) => { const p = pitches(x, RATE * 4); return p.filter((m) => m != null).length / p.length; };
  // A loud pure tone that jumps at once is far harder than a real song (about 0-1% there).
  assert.ok(share(out) < 0.1, `false notes ${share(out).toFixed(3)}`);
  assert.ok(share(back) > 0.1, `the mix alone gives notes: ${share(back).toFixed(3)}`);
});

test('a voice over the music keeps its pitch', () => {
  // Sings a new note every second, with a short breath between them.
  const mic = back.slice(), want = (i) => 52 + ((Math.floor(i / RATE) * 5) % 12);
  let phase = 0;
  for (let i = RATE * 3; i < N; i++) {
    phase += (2 * Math.PI * 440 * 2 ** ((want(i) - 69) / 12)) / RATE;
    if (i % RATE < RATE * 0.8) mic[i] += 0.12 * Math.sin(phase) + 0.05 * Math.sin(2 * phase);
  }
  const score = (x, late) => {
    let right = 0, all = 0;
    pitches(x, RATE * 4 + late).forEach((m, n) => {
      const i = RATE * 4 + n * (RATE / 25);
      if (i % RATE < RATE * 0.1 || i % RATE > RATE * 0.7) return; // well inside a note
      all++;
      if (m != null && Math.abs(m - want(i)) < 0.5) right++;
    });
    return right / all;
  };
  const before = score(mic, 0), after = score(clean(mic).out, PROCESS_DELAY);
  assert.ok(after > 0.9, `right ${after.toFixed(2)}, was ${before.toFixed(2)}`);
  assert.ok(before < 0.6, `the mix alone already gave ${before.toFixed(2)}`);
});

test('nothing comes through before the delay is known, and everything when there is no music', () => {
  assert.equal(power(clean(back, null).out), 0);
  const remover = new MusicRemover(RATE), out = new Float32Array(N);
  remover.bypass = true;
  remover.process(back, music[0], music[1], out);
  for (let i = RATE; i < RATE + 5000; i++) assert.equal(out[i + PROCESS_DELAY], back[i]);
});

const thin = (x) => Float32Array.from({ length: N / DECIMATE }, (_, i) => x.subarray(i * DECIMATE, (i + 1) * DECIMATE).reduce((s, v) => s + v, 0) / DECIMATE);
function looks(mic) {
  const finder = new DelayFinder(RATE), a = thin(music[0].map((v, i) => (v + music[1][i]) / 2)), b = thin(mic), found = [];
  for (let i = 0; i + 512 <= a.length; i += 512) { const r = finder.push(a.subarray(i, i + 512), b.subarray(i, i + 512)); if (r) found.push(r); }
  return found;
}

test('the delay is found from the music itself', () => {
  const found = looks(back);
  assert.ok(found.length >= 4);
  for (const r of found.slice(1)) assert.ok(r.sure && Math.abs(r.lag - DELAY) <= 3 * DECIMATE, JSON.stringify(r));
});

test('no delay is made up for an input without the music, or a silent one', () => {
  let phase = 0;
  const voice = Float32Array.from({ length: N }, (_, i) => { phase += (2 * Math.PI * (200 + 60 * Math.sin(i / 30000))) / RATE; return 0.2 * Math.sin(phase) + 0.01 * rand(); });
  assert.ok(looks(voice).every((r) => r.heard && !r.sure));
  assert.ok(looks(new Float32Array(N)).every((r) => !r.heard && !r.sure));
});

test('what the panel says about the music removal', () => {
  const s = { found: true, clean: false, clipped: false, removed: 30, settled: true };
  assert.equal(verdict(s), 'good');
  assert.equal(verdict({ ...s, removed: 5 }), 'poor');
  assert.equal(verdict({ ...s, removed: 5, settled: false }), 'learning');
  assert.equal(verdict({ ...s, found: false }), 'waiting');
  assert.equal(verdict({ ...s, found: false, clean: true }), 'clean');
  assert.equal(verdict({ ...s, clipped: true }), 'loud');
});
