// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { yin, resampleTo16k, extractMelody, notesFromMelody, RATE, NEEDED } from '../web/js/pitch.js';
import { Scorer, pitchCredit, grade } from '../web/js/score.js';

const sine = (hz, secs, rate = RATE, amp = 0.3) =>
  Float32Array.from({ length: Math.round(secs * rate) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));

test('yin finds A3 (220 Hz) and rejects silence', () => {
  const m = yin(sine(220, 0.1), 0);
  assert.ok(Math.abs(m - 57) < 0.1, `got ${m}`);
  assert.equal(yin(new Float32Array(NEEDED), 0), null);
});

test('yin works across the singing range, including a resampled 48 kHz input', () => {
  for (const hz of [82, 147, 330, 587, 880]) {
    const x = resampleTo16k(sine(hz, 0.1, 48000), 48000);
    const want = 69 + 12 * Math.log2(hz / 440);
    assert.ok(Math.abs(yin(x, 0) - want) < 0.2, `${hz} Hz`);
  }
});

test('melody extraction and note bars', () => {
  // 0.5 s silence, 1 s of E4, 0.5 s silence
  const rate = 44100;
  const x = new Float32Array(rate * 2);
  x.set(sine(329.63, 1, rate), rate / 2);
  const mel = extractMelody([x], rate, 'stems');
  const voiced = mel.f0.filter((v) => v > 0);
  assert.ok(voiced.length > 40 && voiced.length < 55, `voiced frames ${voiced.length}`);
  assert.ok(voiced.every((v) => Math.abs(v - 64) < 0.3));
  const notes = notesFromMelody(mel.f0);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].note, 64);
});

test('pitch credit folds octaves and fades out by one semitone', () => {
  assert.equal(pitchCredit(60, 60), 1);
  assert.equal(pitchCredit(48, 60), 1);       // an octave down
  assert.equal(pitchCredit(60.4, 60), 1);
  assert.equal(pitchCredit(61, 60), 0);
  assert.ok(Math.abs(pitchCredit(60.75, 60) - 0.5) < 1e-9);
  assert.equal(pitchCredit(63, 60, 3), 1);     // easy mode key shift
});

function song() {
  // 10 s at 50 frames/s: phrases at 1–3 s (note 60) and 5–8 s (note 64).
  const ref = new Array(500).fill(0);
  for (let i = 50; i < 150; i++) ref[i] = 60;
  for (let i = 250; i < 400; i++) ref[i] = 64;
  return { ref, lines: [{ start: 1, end: 3 }, { start: 5, end: 8 }] };
}

function sing(s, fn) {
  let prev = 0;
  const events = [];
  for (let i = 0; i < 500; i++) {
    const t = i * 0.02;
    s.push(t, fn(i));
    events.push(...s.advance(prev, t + 0.02));
    prev = t + 0.02;
  }
  events.push(...s.advance(prev, 11));
  return events;
}

test('perfect singing scores 100 with Perfect lines', () => {
  const { ref, lines } = song();
  const s = new Scorer(ref, 0.02, lines);
  const ev = sing(s, (i) => (ref[i] ? ref[i] - 12 : null)); // an octave lower: still perfect
  const r = s.result();
  assert.equal(r.score, 100);
  assert.equal(r.grade, 'S');
  assert.deepEqual(ev.map((e) => e.rating), ['Perfect', 'Perfect']);
});

test('silence scores 0; half a phrase scores in between', () => {
  const { ref, lines } = song();
  const quiet = new Scorer(ref, 0.02, lines);
  sing(quiet, () => null);
  assert.equal(quiet.result().score, 0);

  const half = new Scorer(ref, 0.02, lines);
  sing(half, (i) => (ref[i] && i < 100 ? ref[i] : ref[i] ? ref[i] + 3 : null));
  const r = half.result();
  assert.ok(r.score > 30 && r.score < 75, `score ${r.score}`);
});

test('late entries lose timing; easy mode forgives a different key', () => {
  const { ref, lines } = song();
  const late = new Scorer(ref, 0.02, lines);
  sing(late, (i) => (ref[i - 15] ? ref[i - 15] : null)); // 0.3 s late
  assert.ok(late.result().timing < 0.5);

  const hard = new Scorer(ref, 0.02, lines);
  sing(hard, (i) => (ref[i] ? ref[i] + 4 : null));
  const easy = new Scorer(ref, 0.02, lines, { easy: true });
  sing(easy, (i) => (ref[i] ? ref[i] + 4 : null));
  assert.ok(hard.result().score < 40);
  assert.ok(easy.result().score > 90, `easy ${easy.result().score}`);
});

test('seeking past a section does not count it against you', () => {
  const { ref, lines } = song();
  const s = new Scorer(ref, 0.02, lines);
  // Only play 4.5–10 s (skip the first phrase), singing perfectly.
  let prev = 4.5;
  for (let i = 225; i < 500; i++) {
    s.push(i * 0.02, ref[i] || null);
    s.advance(prev, i * 0.02 + 0.02);
    prev = i * 0.02 + 0.02;
  }
  s.advance(prev, 11);
  assert.equal(s.result().score, 100);
  assert.equal(grade(79), 'B');
});
