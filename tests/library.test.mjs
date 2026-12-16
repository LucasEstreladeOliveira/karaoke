import test from 'node:test';
import assert from 'node:assert/strict';
import { normName, sameName, wantsAutoSync, lyricSimilarity, duplicateGroups } from '../server/library-tools.mjs';

test('names compare without accents, case or punctuation', () => {
  assert.equal(normName('Se...'), 'se');
  assert.equal(normName('  Lilás '), 'lilas');
  assert.ok(sameName({ title: 'Se...', artist: 'Djavan' }, { title: 'Se', artist: 'DJAVAN' }));
  assert.ok(sameName({ title: 'Break of Dawn', artist: '' }, { title: 'break of dawn', artist: 'Michael Jackson' }));
  assert.ok(!sameName({ title: 'Capim', artist: 'Djavan' }, { title: 'Capim', artist: 'Someone Else' }));
  assert.ok(!sameName({ title: 'Track 01', artist: '' }, { title: 'Track 01', artist: '' }), 'generic CD names are not a match');
  assert.ok(!sameName({ title: 'Numb', artist: 'Linkin Park' }, { title: 'Numb (Live)', artist: 'Linkin Park' }));
});

test('duplicates keep the most complete copy and group by name or identical audio', () => {
  const songs = [
    { id: 'a1', title: 'Capim', artist: 'Djavan', size: 100, createdAt: '2026-01-01', lyricsState: 'synced', bestScore: { score: 70 } },
    { id: 'a2', title: 'Capim', artist: 'Djavan', size: 120, createdAt: '2026-02-01', lyricsState: 'none' },
    { id: 'b1', title: 'Break of Dawn', artist: '', size: 500, createdAt: '2026-02-01', lyricsState: 'none' },
    { id: 'b2', title: 'Dawn (copy)', artist: 'MJ', size: 500, createdAt: '2026-01-01', lyricsState: 'plain' },
    { id: 'c1', title: 'Numb', artist: 'Linkin Park', size: 500, createdAt: '2026-01-01', lyricsState: 'none' },
  ];
  const same = (a, b) => [a.id, b.id].sort().join() === 'b1,b2'; // equal size, but only b1/b2 are the same bytes
  const groups = duplicateGroups(songs, same);
  assert.equal(groups.length, 2);
  const capim = groups.find((g) => g.keep.title === 'Capim');
  assert.equal(capim.keep.id, 'a1');
  assert.deepEqual(capim.drop.map((s) => s.id), ['a2']);
  const dawn = groups.find((g) => g.keep.id === 'b2' || g.keep.id === 'b1');
  assert.equal(dawn.keep.id, 'b2', 'the copy with lyrics wins');
});

test('only new or different lyrics start an automatic sync', () => {
  const a = '[00:23.39]Capim do vale, vara de goiabeira\n[00:25.62]Na beira do rio, paro para me benzer\n';
  const retimed = '[00:30.00]<00:30.00>Capim <00:30.18>do <00:30.48>vale, vara de goiabeira\n[00:31.94]Na beira do rio, paro para me benzer\n';
  const typo = a.replace('benzer', 'benzê');
  assert.ok(wantsAutoSync('', a), 'first lyrics');
  assert.ok(!wantsAutoSync(a, retimed), 'timing only');
  assert.equal(lyricSimilarity(a, retimed), 1);
  assert.ok(!wantsAutoSync(a, typo), 'small correction');
  assert.ok(wantsAutoSync(a, 'I said hello to the morning sun\nAnd it said hello to me'), 'different song');
  assert.ok(!wantsAutoSync('', 'la la'), 'too short to sync');
});
