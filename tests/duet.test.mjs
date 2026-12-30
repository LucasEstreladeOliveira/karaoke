// Duets: line marks, the quick split, and scoring each singer on their own lines.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readMarks, writeMarks, moveMarks, quickSplit, partMelody, sings } from '../web/js/duet.js';
import { Scorer } from '../web/js/score.js';
import { oneMic } from '../web/js/mic.js';
import { parseLrc, toLrc } from '../web/js/lrc.js';

const L = (...texts) => texts.map((text, i) => ({ time: i * 3, text, words: null }));
const split = (lines) => quickSplit(lines).map((m) => m ?? '.').join('');

test('marks survive saving, blank lines and repeated stamps', () => {
  const text = '[00:20.00]second\n[00:05.00][00:30.00]chorus\n[00:10.00]\n[00:12.00]first\n';
  const edited = parseLrc(text, { keepUnsynced: true }).lines; // in written order
  const marks = edited.map((l) => ({ second: 'B', chorus: '+', first: 'A' }[l.text] ?? null));
  const saved = writeMarks(marks, edited);
  assert.equal(saved, '+AB+');
  const sung = parseLrc(text).lines; // in singing order
  assert.deepEqual(readMarks(saved, sung).map((m, i) => [sung[i].text, m]), [['chorus', '+'], ['', null], ['first', 'A'], ['second', 'B'], ['chorus', '+']]);
  assert.deepEqual(readMarks(saved, edited), marks);
  assert.ok(!/[+]|AB/.test(toLrc({ lines: edited })), 'the LRC file has no marks');
});

test('marks that do not fit the lyrics are ignored', () => {
  assert.equal(readMarks('AB', L('a', 'b', 'c')), null);
  assert.equal(readMarks('AXB', L('a', 'b', 'c')), null);
  assert.equal(readMarks(undefined, L('a')), null);
  assert.equal(writeMarks([null, null], L('a', 'b')), null);
  assert.equal(writeMarks(['A', null], L('a', 'b')), 'A+');
});

test('editing the lyrics keeps the marks on their lines', () => {
  const a = L('one', 'two', 'three', 'four'), m = ['A', 'B', '+', 'A'];
  assert.deepEqual(moveMarks(m, a, L('one', 'new', 'two', 'three', 'four')), ['A', null, 'B', '+', 'A']);
  assert.deepEqual(moveMarks(m, a, L('one', 'three', 'four')), ['A', '+', 'A']);
  assert.deepEqual(moveMarks(m, a, L('one', 'too', 'three', 'four')), m);
});

test('quick split: verses take turns, everyone on the chorus', () => {
  assert.equal(split(L('a1', 'a2', '', 'Oh la', 'la la', '', 'b1', 'b2', '', 'oh, la!', 'la la')), 'AA.++.BB.++');
});

test('quick split without blank lines finds the chorus by what repeats', () => {
  assert.equal(split(L('a', 'b', 'c', 'd', 'x', 'y', 'e', 'f', 'g', 'h', 'x', 'y')), 'AAAA++BBBB++');
});

test('quick split always gives both singers something of their own', () => {
  for (const lines of [L('a', 'b', 'c', 'd'), L('x', 'y', '', 'x', 'y'), L('a', '', 'x', 'y', '', 'x', 'y')]) {
    const s = split(lines);
    assert.ok(s.includes('A') && s.includes('B'), s);
  }
});

// 12 s at 50 frames/s, a steady note throughout: A's line, B's line right after it, a shared one.
const HOP = 0.02;
const lines = [{ start: 1, end: 4, part: 'A' }, { start: 4, end: 7, part: 'B' }, { start: 8, end: 11, part: '+' }];
const f0 = Array.from({ length: 600 }, (_, i) => (i >= 50 && i < 350) || (i >= 400 && i < 550) ? 60 : 0);

function sing(k, when) {
  const s = new Scorer(partMelody(f0, HOP, lines, k), HOP, lines.filter((l) => sings(l.part, k)));
  let prev = 0;
  for (let i = 0; i < 600; i++) {
    const t = i * HOP;
    s.push(t, when(t) ? 60 : null);
    s.advance(prev, t);
    prev = t;
  }
  s.advance(prev, 12.5);
  return s.result();
}

test('each singer is scored only on their own lines and the shared ones', () => {
  const a = sing(0, (t) => (t >= 1 && t < 4) || (t >= 8 && t < 11));
  const b = sing(1, (t) => (t >= 4 && t < 7) || (t >= 8 && t < 11));
  assert.equal(a.score, 100);
  assert.equal(b.score, 100);
});

test('silence from one mic costs the other nothing, and only shared lines count for both', () => {
  const a = sing(0, (t) => (t >= 1 && t < 4) || (t >= 8 && t < 11));
  const silent = sing(1, () => false);
  assert.equal(a.score, 100);
  assert.equal(silent.score, 0);
  const skipsShared = sing(0, (t) => t >= 1 && t < 4);
  assert.ok(skipsShared.coverage > 0.45 && skipsShared.coverage < 0.55, `coverage ${skipsShared.coverage}`);
});

test('one mic on both channels is told apart from two mics, one of them muted', () => {
  const tone = Float32Array.from({ length: 2048 }, (_, i) => 0.2 * Math.sin(i / 20)), quiet = new Float32Array(2048);
  assert.equal(oneMic(tone, tone.slice()), true);
  assert.equal(oneMic(tone, tone.map((x) => x * 0.8)), false);
  assert.equal(oneMic(tone, quiet), false);
  assert.equal(oneMic(quiet, quiet), null);
});
