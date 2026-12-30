import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Scores, cleanName, nameKey } from '../server/scores.mjs';

const tmpFile = async () => path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'scores-')), 'scores.json');
const perf = (singer, score, extra = {}) => ({ songId: 'song-aaaaaa', title: 'Monalisa', artist: 'Jorge Vercillo', level: 'medium', singer, score, grade: 'B', pitch: 0.7, timing: 0.8, coverage: 0.9, ...extra });

test('three performances of one song by two singers: the top 5 in the right order', async () => {
  const s = await new Scores(await tmpFile()).load();
  const a = await s.add(perf('Ana', 72));
  assert.equal(a.first, true);
  assert.equal(a.record, false);
  const b = await s.add(perf('Bruno', 85));
  assert.equal(b.record, true, 'beat Ana');
  assert.equal(b.previousRecord.singer, 'Ana');
  const c = await s.add(perf('Ana', 78));
  assert.equal(c.record, false);
  assert.equal(c.personalBest, true);
  assert.equal(c.previousBest, 72);
  assert.equal(c.rank, 2);
  assert.deepEqual(c.top.map((p) => [p.singer, p.score]), [['Bruno', 85], ['Ana', 78], ['Ana', 72]]);
  assert.equal(c.top[1].id, c.entry.id, 'this performance is marked by its id');
});

test('a tie keeps the earlier performance ahead; only 5 on the board, the rest are ranked', async () => {
  const s = await new Scores(await tmpFile()).load();
  await s.add(perf('Ana', 80));
  const tie = await s.add(perf('Bruno', 80));
  assert.equal(tie.record, false, 'a tie is not a record');
  assert.equal(tie.rank, 2);
  for (const [n, x] of [['C', 90], ['D', 88], ['E', 86], ['F', 84]]) await s.add(perf(n, x));
  const low = await s.add(perf('G', 10));
  assert.equal(low.top.length, 5);
  assert.equal(low.rank, 7);
  assert.equal(low.of, 7);
});

test('scores survive a restart and are kept per difficulty', async () => {
  const file = await tmpFile();
  const s = await new Scores(file).load();
  await s.add(perf('Ana', 60, { level: 'hard' }));
  await s.add(perf('Ana', 90, { level: 'easy' }));
  await s.choose('Bruno');
  const again = await new Scores(file).load();
  assert.deepEqual(again.top('song-aaaaaa', 'hard').map((p) => p.score), [60]);
  assert.deepEqual(again.top('song-aaaaaa', 'easy').map((p) => p.score), [90]);
  assert.deepEqual(again.top('song-aaaaaa', 'medium'), []);
  const hard = await again.add(perf('Bruno', 70, { level: 'hard' }));
  assert.equal(hard.record, true, 'the Easy 90 does not count on Hard');
  assert.equal(again.singers().current, 'Bruno', 'the last singer is remembered');
});

test('singer names: tidy, and the same singer whatever the case or accents', async () => {
  assert.equal(cleanName('  Zé \n  Maria  '), 'Zé Maria');
  assert.equal(cleanName('x'.repeat(50)).length, 30);
  assert.equal(nameKey('ZÉ'), nameKey('ze'));
  const s = await new Scores(await tmpFile()).load();
  await s.choose('Zé');
  await s.add(perf('ze', 50));
  const r = s.singers();
  assert.equal(r.singers.length, 1);
  assert.equal(r.singers[0].name, 'Zé', 'the first spelling wins');
  await assert.rejects(s.choose('   '), /name/);
  await assert.rejects(s.add(perf('Ana', 50, { level: 'insane' })), /difficulty/);
});

test('singer page: best scores, songs sung, average by difficulty', async () => {
  const s = await new Scores(await tmpFile()).load();
  await s.add(perf('Ana', 70));
  await s.add(perf('Ana', 80));
  await s.add(perf('Ana', 50, { level: 'hard' }));
  await s.add(perf('Ana', 90, { songId: 'song-bbbbbb', title: 'Pineapple Slice', artist: 'BAEKHYUN' }));
  await s.add(perf('Bruno', 95));
  const p = s.page('ana');
  assert.equal(p.name, 'Ana');
  assert.equal(p.performances, 4);
  // One best per song and difficulty, best first; Bruno holds the Monalisa Medium record.
  assert.deepEqual(p.best.map((x) => [x.title, x.level, x.score, x.rank]), [
    ['Pineapple Slice', 'medium', 90, 1], ['Monalisa', 'medium', 80, 2], ['Monalisa', 'hard', 50, 1],
  ]);
  assert.equal(p.records, 2);
  assert.deepEqual(p.songs.map((x) => [x.title, x.times, x.best]), [['Monalisa', 3, 80], ['Pineapple Slice', 1, 90]]);
  const medium = p.byLevel.find((l) => l.level === 'medium');
  assert.equal(medium.count, 3);
  assert.equal(medium.average, 80);
  assert.equal(medium.best, 90);
  assert.equal(p.byLevel.find((l) => l.level === 'expert').average, null);
  assert.equal(s.page('nobody'), null);
});

test('rename merges into an existing singer; delete takes their scores', async () => {
  const s = await new Scores(await tmpFile()).load();
  await s.add(perf('Anna', 60));
  await s.add(perf('Ana', 70));
  assert.equal(await s.rename('Anna', 'ana'), 'Ana');
  assert.equal(s.singers().singers.length, 1);
  assert.equal(s.page('Ana').performances, 2);
  await s.remove('Ana', { scores: true });
  assert.equal(s.singers().singers.length, 0);
  assert.deepEqual(s.top('song-aaaaaa', 'medium'), []);
});

test('a duet: both scores are kept with the partner, and the second singer is remembered apart', async () => {
  const file = await tmpFile();
  const s = await new Scores(file).load();
  await s.add(perf('Ana', 81, { duetWith: 'Bruno' }));
  const b = await s.add(perf('Bruno', 74, { duetWith: 'ana', second: true }));
  assert.equal(b.entry.duetWith, 'Ana', 'the stored spelling');
  assert.deepEqual(b.top.map((p) => [p.singer, p.duetWith]), [['Ana', 'Bruno'], ['Bruno', 'Ana']]);
  await s.choose('Caio', { second: true });
  await s.rename('Ana', 'Ana Paula');
  const again = await new Scores(file).load();
  assert.equal(again.singers().current, 'Ana Paula');
  assert.equal(again.singers().second, 'Caio');
  assert.equal(again.page('Bruno').recent[0].duetWith, 'Ana Paula');
  assert.equal((await again.add(perf('Ana', 60))).entry.duetWith, undefined, 'singing alone');
});
