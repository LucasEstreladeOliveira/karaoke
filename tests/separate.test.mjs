import { test } from 'node:test';
import assert from 'node:assert/strict';
import { separate } from '../web/js/separate.js';

const RATE = 44100;
const rms = (a, from = 0, to = a.length) => { let s = 0; for (let i = from; i < to; i++) s += a[i] * a[i]; return Math.sqrt(s / (to - from)); };
const db = (x) => 20 * Math.log10(x);

function mix(secs) {
  const n = RATE * secs;
  const voice = new Float32Array(n), L = new Float32Array(n), R = new Float32Array(n);
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / RATE;
    // Centre "voice": a sung tone with vibrato and harmonics.
    const f = 330 * 2 ** ((0.3 * Math.sin(2 * Math.PI * 5.5 * t)) / 12);
    ph += 2 * Math.PI * f / RATE;
    voice[i] = 0.2 * (Math.sin(ph) + 0.5 * Math.sin(2 * ph) + 0.25 * Math.sin(3 * ph));
    // Guitar panned left, keys panned right, centred kick every half second.
    const gtr = 0.15 * Math.sin(2 * Math.PI * 196 * t), keys = 0.12 * Math.sin(2 * Math.PI * 523 * t);
    const kt = t % 0.5, kick = 0.5 * Math.exp(-kt * 30) * Math.sin(2 * Math.PI * 60 * kt);
    L[i] = voice[i] + 0.9 * gtr + 0.25 * keys + kick;
    R[i] = voice[i] + 0.25 * gtr + 0.9 * keys + kick;
  }
  return { voice, L, R };
}

test('separator pulls the centred voice out and keeps the band', () => {
  const { voice, L, R } = mix(6);
  const origL = L.slice(), origR = R.slice();
  const { instL, instR } = separate(L, R, RATE);
  // Exact reconstruction: instrumental + vocals = original.
  let err = 0;
  for (let i = 0; i < origL.length; i++) err = Math.max(err, Math.abs(instL[i] + L[i] - origL[i]), Math.abs(instR[i] + R[i] - origR[i]));
  assert.ok(err < 1e-4, `reconstruction error ${err}`);
  // How much voice is left in the instrumental, measured on the mid channel against the
  // expected band (original minus the true voice).
  const a = RATE, b = origL.length - RATE;
  const resid = new Float32Array(origL.length), band = new Float32Array(origL.length);
  for (let i = 0; i < origL.length; i++) {
    band[i] = 0.5 * (origL[i] + origR[i]) - voice[i];
    resid[i] = 0.5 * (instL[i] + instR[i]) - band[i];
  }
  const leak = db(rms(resid, a, b) / rms(voice, a, b));
  console.log(`voice left in the music: ${leak.toFixed(1)} dB`);
  assert.ok(leak < -12, `voice only reduced by ${-leak.toFixed(1)} dB`);
  // The guitar side keeps its level.
  const side = new Float32Array(origL.length);
  for (let i = 0; i < origL.length; i++) side[i] = (instL[i] - instR[i]) - (origL[i] - origR[i]);
  assert.ok(rms(side, a, b) < 0.01, 'stereo instruments were changed');
});

test('separator is fast enough for a whole song', () => {
  const n = RATE * 60;
  const L = new Float32Array(n).map(() => Math.random() - 0.5), R = L.map((x) => 0.5 * x + 0.5 * (Math.random() - 0.5));
  const t0 = performance.now();
  separate(L, R, RATE);
  const ms = performance.now() - t0;
  console.log(`60 s of audio separated in ${(ms / 1000).toFixed(2)} s`);
  assert.ok(ms < 30000, `${ms} ms`); // generous: CI or a busy machine can be several times slower
});
