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

test('yin never returns an infinite or runaway pitch', async () => {
  const { yin, cleanMelody, NEEDED } = await import('../web/js/pitch.js');
  // Noise and clicks used to send the parabolic refinement to infinity and hang cleanMelody.
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) - 0.5;
  for (let k = 0; k < 400; k++) {
    const x = new Float32Array(NEEDED).map((_, i) => (i % (17 + k % 50) === 0 ? 0.8 : 0) + 0.3 * rnd());
    const m = yin(x, 0, { threshold: 0.3, gate: 0.001 });
    assert.ok(m === null || Number.isFinite(m));
  }
  assert.deepEqual(cleanMelody([60, 60, 1e9, 60, 60]).map((v) => Number.isFinite(v)), [true, true, true, true, true]);
});

test('difficulty levels tighten pitch and timing', async () => {
  const { pitchCredit, LEVELS, Scorer } = await import('../web/js/score.js');
  assert.equal(pitchCredit(60.8, 60, 0, LEVELS.easy), 1);
  assert.equal(pitchCredit(60.8, 60, 0, LEVELS.expert), 0);
  assert.equal(pitchCredit(60.2, 60, 0, LEVELS.hard), 1);
  assert.ok(pitchCredit(60.25, 60, 0, LEVELS.expert) < 1);
  // The same slightly flat (0.4 semitone) performance scores lower as the level goes up.
  const ref = new Array(300).fill(0).map((_, i) => (i >= 50 && i < 250 ? 64 : 0));
  const scores = ['easy', 'medium', 'hard', 'expert'].map((level) => {
    const s = new Scorer(ref, 0.02, [], { level });
    for (let i = 0; i < 300; i++) { s.push(i * 0.02, ref[i] ? 63.6 : null); s.advance(i * 0.02, (i + 1) * 0.02); }
    s.advance(6, 7);
    return s.result().score;
  });
  assert.ok(scores[0] >= scores[1] && scores[1] > scores[2] && scores[2] > scores[3], scores.join(' '));
});

test('melody outside the lyric lines is ignored', async () => {
  const { gateMelody } = await import('../web/js/pitch.js');
  const f0 = new Array(500).fill(50); // a bass line the whole way through
  const gated = gateMelody(f0, 0.02, [{ start: 4, end: 6 }]);
  assert.equal(gated[100], 0);          // 2 s: before the line
  assert.equal(gated[250], 50);         // 5 s: sung line
  assert.equal(gated[400], 0);          // 8 s: after it
  assert.deepEqual(gateMelody(f0, 0.02, []), f0); // no synced lyrics: keep everything
});

test('words sung are matched to the lyric line, forgiving accents and near misses', async () => {
  const { wordCredit } = await import('../web/js/words.js');
  const line = 'Capim do vale, vara de goiabeira';
  assert.equal(wordCredit(line, ' Capim do vale vara de goiabera').credit, 1);
  assert.equal(wordCredit('Mãe d\'Água, sai um pouquinho', 'mae dagua sai um pouquinho').matched >= 4, true);
  const half = wordCredit(line, 'vale de');
  assert.ok(half.credit > 0.3 && half.credit < 0.6, `partial: ${half.credit}`);
  assert.equal(wordCredit(line, 'Obrigado por assistir').credit, 0);
  assert.equal(wordCredit(line, '').credit, 0);
});

test('the words part joins the score once enough lines were checked', async () => {
  const { Scorer, WEIGHTS_WITH_WORDS } = await import('../web/js/score.js');
  const hop = 0.02, n = 1000;
  const ref = new Float32Array(n).fill(60);
  const lines = [0, 1, 2, 3, 4].map((k) => ({ start: k * 4, end: k * 4 + 3.5 }));
  const s = new Scorer(ref, hop, lines, { level: 'medium' });
  for (let i = 0; i < n; i++) s.push(i * hop, 60);
  s.advance(0, 0.5);
  for (let t = 0.5; t < n * hop; t += 0.5) s.advance(t - 0.5, t);
  assert.equal(s.result().words, null);
  assert.equal(s.result().score, 100);
  s.setWords(0, 1); s.setWords(1, 0);
  assert.equal(s.result().words, null, 'two of five lines is not enough');
  s.setWords(2, 0.5);
  const r = s.result();
  assert.equal(r.words, 0.5);
  assert.deepEqual(r.weights, WEIGHTS_WITH_WORDS);
  assert.equal(r.score, Math.round(100 * (0.5 + 0.15 + 0.15 + 0.2 * 0.5)));
});

test('Easy rewards joining in, not singing well', async () => {
  const { Scorer } = await import('../web/js/score.js');
  const ref = new Float32Array(500).fill(60, 50, 150).fill(64, 250, 400);
  const run = (level, f) => {
    const s = new Scorer(ref, 0.02, [{ start: 1, end: 3 }, { start: 5, end: 8 }], { level });
    const events = [];
    for (let i = 0; i < 500; i++) { s.push(i * 0.02, f(i)); events.push(...s.advance(i * 0.02, (i + 1) * 0.02)); }
    s.advance(10, 11);
    return { ...s.result(), events };
  };
  // Up to two semitones off, 0.3 s late: an S on Easy, poor on Medium.
  const sloppy = (i) => (i >= 15 && ref[i - 15] > 0 ? ref[i - 15] + (i % 100 < 50 ? 1.7 : -1.7) : null);
  assert.equal(run('easy', sloppy).grade, 'S');
  assert.ok(run('medium', sloppy).score < 30);
  // Every line sung on one note: still a top grade.
  const drone = run('easy', (i) => (ref[i] > 0 ? 57 : null));
  assert.ok(drone.score >= 80, `${drone.score}`);
  assert.ok(drone.events.every((e) => e.rating !== 'Miss'));
  // Never pausing between phrases is no late start.
  assert.equal(run('easy', () => 62).timing, 1);
  // But one line out of two is half the song, and silence is nothing.
  const half = run('easy', (i) => (i < 200 && ref[i] > 0 ? ref[i] : null)).score;
  assert.ok(half >= 40 && half < 65, `${half}`);
  assert.equal(run('easy', () => null).score, 0);
});
