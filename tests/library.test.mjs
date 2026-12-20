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

test('tags are read from ID3v2.3, including UTF-16 text and the cover picture', async () => {
  const { readTags } = await import('../server/tags.mjs');
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const frame = (id, data) => { const h = Buffer.alloc(10); h.write(id, 0, 'latin1'); h.writeUInt32BE(data.length, 4); return Buffer.concat([h, data]); };
  const text = (s) => Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(300, 7)]);
  const apic = Buffer.concat([Buffer.from([0]), Buffer.from('image/jpeg\0', 'latin1'), Buffer.from([3]), Buffer.from('Cover\0', 'latin1'), jpeg]);
  const body = Buffer.concat([frame('TIT2', text('Lilás')), frame('TPE1', text('Djavan')), frame('TALB', Buffer.from('\0Lilás', 'latin1')),
    frame('TYER', Buffer.from('\x001984', 'latin1')), frame('TCON', Buffer.from('\x00(13)', 'latin1')), frame('TRCK', Buffer.from('\x0003/10', 'latin1')),
    frame('APIC', apic), Buffer.alloc(64)]);
  const size = Buffer.from([(body.length >> 21) & 0x7f, (body.length >> 14) & 0x7f, (body.length >> 7) & 0x7f, body.length & 0x7f]);
  const file = path.join(os.tmpdir(), `tags-${process.pid}.mp3`);
  fs.writeFileSync(file, Buffer.concat([Buffer.from('ID3\x03\x00\x00', 'latin1'), size, body, Buffer.alloc(500)]));
  try {
    const t = readTags(file);
    assert.equal(t.title, 'Lilás');
    assert.equal(t.artist, 'Djavan');
    assert.equal(t.album, 'Lilás');
    assert.equal(t.year, '1984');
    assert.equal(t.track, '3');
    assert.equal(t.genre, undefined, 'numeric genre codes are dropped');
    assert.equal(t.cover.mime, 'image/jpeg');
    assert.equal(t.cover.data.length, jpeg.length);
  } finally { fs.rmSync(file); }
  assert.deepEqual(readTags('/nonexistent.mp3'), {});
});
