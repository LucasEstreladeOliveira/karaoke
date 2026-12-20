// Party queue: the queue's rules, what the guest server allows, the LAN address, QR codes.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Party, lanAddress } from '../server/party.mjs';
import { qrMatrix, qrSvg } from '../server/qr.mjs';

const WEB = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', 'web');
const SONGS = [
  { id: 'song-aaaaaa', title: 'Monalisa', artist: 'Jorge Vercillo', lyricsState: 'synced', kind: 'karaoke', fetch: { state: 'done' }, coverUrl: null },
  { id: 'song-bbbbbb', title: 'Capim', artist: 'Djavan', lyricsState: 'synced', coverUrl: null },
  { id: 'song-cccccc', title: 'No lyrics yet', artist: '', lyricsState: 'none', coverUrl: null },
  { id: 'song-dddddd', title: 'Still downloading', artist: '', lyricsState: 'plain', kind: 'karaoke', fetch: { state: 'running' }, coverUrl: null },
];

async function makeParty(port = 0) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'party-test-'));
  const file = path.join(dir, '.party.json');
  const party = new Party({ file, port, webDir: WEB, songs: async () => SONGS, coverFile: async () => null });
  return { party, file, dir };
}

const A = 'a'.repeat(24), B = 'b'.repeat(24);

test('only songs that can be sung now are offered', async () => {
  const { party } = await makeParty();
  assert.deepEqual((await party.singable()).map((s) => s.title), ['Monalisa', 'Capim']);
  await assert.rejects(party.add({ songId: 'song-cccccc', name: 'Ana', guest: A }), /not ready/);
});

test('queue rules: names, three per phone, only your own can be taken back', async () => {
  const { party } = await makeParty();
  await party.add({ songId: 'song-aaaaaa', name: '  Ana\u0007  ', guest: A });
  await party.add({ songId: 'song-bbbbbb', name: 'Bruno', guest: B });
  await party.add({ songId: 'song-bbbbbb', name: 'Ana', guest: A });
  await party.add({ songId: 'song-aaaaaa', name: 'Ana', guest: A });
  await assert.rejects(party.add({ songId: 'song-aaaaaa', name: 'Ana', guest: A }), /3 songs waiting/);
  const v = party.view(A);
  assert.deepEqual(v.items.map((i) => [i.place, i.name, i.mine]), [[1, 'Ana', true], [2, 'Bruno', false], [3, 'Ana', true], [4, 'Ana', true]]);
  assert.ok(!JSON.stringify(party.view()).includes(A), 'phone ids never leave the server');
  await assert.rejects(party.remove(v.items[0].id, B), /your own/);
  await party.remove(v.items[0].id, A);
  assert.equal(party.items.length, 3);
});

test('host: move, start (leaves the queue, becomes now playing), and it all survives a restart', async () => {
  const { party, file } = await makeParty();
  const a = await party.add({ songId: 'song-aaaaaa', name: 'Ana', guest: A });
  const b = await party.add({ songId: 'song-bbbbbb', name: 'Bruno', guest: B });
  await party.move(b.id, 0);
  assert.deepEqual(party.items.map((i) => i.name), ['Bruno', 'Ana']);
  const started = await party.start(b.id);
  assert.equal(started.name, 'Bruno');
  assert.equal(party.nowPlaying.songId, 'song-bbbbbb');
  await party.writing;
  const again = new Party({ file, port: 0, webDir: WEB, songs: async () => SONGS, coverFile: async () => null });
  await again.load();
  assert.deepEqual(again.items.map((i) => i.id), [a.id]);
  assert.equal(again.nowPlaying.name, 'Bruno');
  await again.dropSong('song-aaaaaa');
  assert.equal(again.items.length, 0);
});

test('the guest server serves the guest page and the queue, and nothing else', async () => {
  const { party } = await makeParty(0);
  await party.setOn(true);
  try {
    const base = `http://127.0.0.1:${party.server.address().port}`;
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.equal((await fetch(`${base}/guest.js`)).status, 200);
    for (const [method, p] of [['GET', '/api/status'], ['DELETE', '/api/songs/song-aaaaaa'], ['PATCH', '/api/songs/song-aaaaaa'], ['POST', '/api/party'], ['GET', '/index.html/../../server/server.js'], ['GET', '/js/main.js'], ['POST', '/api/queue/abcdefabcdef/start']]) {
      assert.equal((await fetch(base + p, { method })).status, 404, `${method} ${p}`);
    }
    const add = await fetch(`${base}/api/queue`, { method: 'POST', headers: { 'X-Guest': A, 'Content-Type': 'application/json' }, body: JSON.stringify({ songId: 'song-bbbbbb', name: 'Ana' }) });
    assert.equal(add.status, 201);
    const noId = await fetch(`${base}/api/queue`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"songId":"song-bbbbbb","name":"X"}' });
    assert.equal(noId.status, 400);
    const big = await fetch(`${base}/api/queue`, { method: 'POST', headers: { 'X-Guest': B, 'Content-Type': 'application/json' }, body: JSON.stringify({ songId: 'x'.repeat(10000) }) }).catch(() => ({ status: 413 }));
    assert.equal(big.status, 413);
    const q = await (await fetch(`${base}/api/queue`, { headers: { 'X-Guest': A } })).json();
    assert.equal(q.items[0].mine, true);
    const res = await fetch(`${base}/api/queue`);
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
  } finally {
    await party.setOn(false);
  }
  assert.equal(party.server, null);
});

test('LAN address: a private Wi-Fi or Ethernet address, not loopback, link-local or a VPN', () => {
  const ifaces = {
    lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
    utun3: [{ family: 'IPv4', address: '10.8.0.2', internal: false }],
    en0: [{ family: 'IPv6', address: 'fe80::1', internal: false }, { family: 'IPv4', address: '192.168.15.151', internal: false }],
    en5: [{ family: 'IPv4', address: '169.254.3.3', internal: false }],
  };
  assert.equal(lanAddress(ifaces), '192.168.15.151');
  assert.equal(lanAddress({ lo0: ifaces.lo0 }), null);
});

test('QR codes: the right size for the text, finder patterns, and an SVG', () => {
  assert.equal(qrMatrix('http://192.168.15.151:7778/').length, 29); // version 3
  assert.equal(qrMatrix('hi').length, 21); // version 1
  assert.equal(qrMatrix('x'.repeat(200)).length, 57); // version 10
  assert.throws(() => qrMatrix('x'.repeat(300)), /too long/);
  const m = qrMatrix('http://192.168.15.151:7778/');
  const finder = (x0, y0) => [0, 1, 2, 3, 4, 5, 6].every((k) => m[y0][x0 + k] && m[y0 + 6][x0 + k] && m[y0 + k][x0] && m[y0 + k][x0 + 6]) && m[y0 + 3][x0 + 3];
  assert.ok(finder(0, 0) && finder(m.length - 7, 0) && finder(0, m.length - 7));
  assert.ok(m[m.length - 8][8], 'the dark module');
  assert.match(qrSvg('hi'), /^<svg[^>]+viewBox="0 0 29 29"/);
});
