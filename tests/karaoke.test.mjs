// node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import { rankVideos, pickLyrics, cleanTitle, GOOD_ENOUGH } from '../server/karaoke.mjs';
import { duplicateGroups } from '../server/library-tools.mjs';
import { Scorer, pitchlessRef, WEIGHTS_NO_PITCH } from '../web/js/score.js';

const v = (title, channel, duration, views = 1000) => ({ id: title.slice(0, 11).padEnd(11, 'x'), title, channel, duration, views });

test('ranking puts a real karaoke track of the right song first', () => {
  const want = { title: 'Break of Dawn', artist: 'Michael Jackson', duration: 333 };
  const ranked = rankVideos([
    v('Michael Jackson - Break of Dawn (Official Audio)', 'Michael Jackson', 333, 5e6),
    v('Michael Jackson - Break Of Dawn (Live) Karaoke', 'someone', 340),
    v('Break of Dawn - Michael Jackson | Karaoke Version | KaraFun', 'KaraFun Karaoke', 329, 20000),
    v('Michael Jackson - Break of Dawn (Karaoke with guide vocals)', 'x', 333),
    v('Michael Jackson - Butterflies Karaoke', 'Sing King', 249, 1e6),
    v('Break of Dawn Karaoke', 'y', 45),
  ], want);
  assert.match(ranked[0].title, /KaraFun/);
  assert.ok(ranked[0].score >= GOOD_ENOUGH);
  const score = (re) => ranked.find((r) => re.test(r.title)).score;
  assert.ok(score(/Official Audio/) < GOOD_ENOUGH, 'not a karaoke track');
  assert.ok(score(/guide vocals/) < ranked[0].score - 5, 'guide vocal loses');
  assert.ok(score(/Butterflies/) < GOOD_ENOUGH, 'another song');
  assert.ok(score(/Live/) < ranked[0].score - 5, 'live version loses');
  assert.ok(score(/^Break of Dawn Karaoke$/) < GOOD_ENOUGH, 'too short');
});

test('accents and Portuguese karaoke words count', () => {
  const [best] = rankVideos([v('Karaokê - Djavan - Capim - MPB', 'VIDEOKÊ DIGITAL', 262)], { title: 'Capim', artist: 'Djavan', duration: 257 });
  assert.ok(best.score >= GOOD_ENOUGH, `score ${best.score}`);
});

test('cleanTitle drops remaster notes but keeps real title parts', () => {
  assert.equal(cleanTitle('Billie Jean (Remastered 2008)'), 'Billie Jean');
  assert.equal(cleanTitle('Capim (Ao Vivo)'), 'Capim');
  assert.equal(cleanTitle('Se...'), 'Se...');
  assert.equal(cleanTitle('(I Can\'t Get No) Satisfaction'), '(I Can\'t Get No) Satisfaction');
});

test('lyrics: synced ones of the closest length win', () => {
  const list = [
    { trackName: 'Capim', artistName: 'Djavan', duration: 300, syncedLyrics: 'far', plainLyrics: 'p' },
    { trackName: 'Capim', artistName: 'Djavan', duration: 258, syncedLyrics: 'close', plainLyrics: 'p' },
    { trackName: 'Capim', artistName: 'Djavan', duration: 257, syncedLyrics: null, plainLyrics: 'plain' },
    { trackName: 'Other', artistName: 'Djavan', duration: 257, syncedLyrics: 'wrong' },
  ];
  assert.deepEqual(pickLyrics(list, { title: 'Capim', artist: 'Djavan', duration: 257 }), { text: 'close', duration: 258, synced: true });
  assert.equal(pickLyrics(list.slice(2, 3), { title: 'Capim', artist: 'Djavan', duration: 257 }).text, 'plain');
  assert.equal(pickLyrics(list.slice(3), { title: 'Capim', artist: 'Djavan' }), null);
});

test('a karaoke version is not a duplicate of the original recording', () => {
  const songs = [
    { id: 'a', title: 'Capim', artist: 'Djavan', size: 1 },
    { id: 'b', title: 'Capim', artist: 'Djavan', kind: 'karaoke', size: 2 },
    { id: 'c', title: 'Capim', artist: 'Djavan', kind: 'karaoke', size: 3 },
  ];
  const groups = duplicateGroups(songs, () => false);
  assert.equal(groups.length, 1);
  assert.deepEqual([groups[0].keep.id, ...groups[0].drop.map((s) => s.id)].sort(), ['b', 'c']);
});

test('pitchless scoring: singing through the lines scores, any pitch', () => {
  const lines = [{ start: 1, end: 3 }, { start: 4, end: 6 }];
  const hop = 0.02;
  const s = new Scorer(pitchlessRef(lines, 8, hop), hop, lines, { pitch: false });
  // Sing 80% of each line, at random pitches, starting on time.
  for (let t = 0; t < 8; t += hop) {
    const inLine = lines.some((l) => t >= l.start && t < l.start + (l.end - l.start) * 0.8);
    s.push(t, inLine ? 40 + Math.random() * 40 : null);
  }
  for (let t = 0; t < 8.5; t += 0.1) s.advance(t, t + 0.1);
  const r = s.result();
  assert.equal(r.pitch, null);
  assert.deepEqual(r.weights, WEIGHTS_NO_PITCH);
  assert.ok(r.coverage > 0.99, `coverage ${r.coverage}`);
  assert.ok(r.score >= 95, `score ${r.score}`);

  const quiet = new Scorer(pitchlessRef(lines, 8, hop), hop, lines, { pitch: false });
  for (let t = 0; t < 8; t += hop) quiet.push(t, null);
  for (let t = 0; t < 8.5; t += 0.1) quiet.advance(t, t + 0.1);
  assert.equal(quiet.result().score, 0);
});

import { warpLrc, judge, align, FRAME, warpTime, warpMelody, invertWarp } from '../server/align.mjs';
import { pickOriginal, pickOriginals } from '../server/karaoke.mjs';

test('warpLrc moves line and word stamps, and leaves the rest', () => {
  const lrc = '[ar:Queen]\n[00:01.50]<00:01.50>Is <00:02.00>this\n[01:00.00]Mama';
  const out = warpLrc(lrc, (t) => t * 2 - 1);
  assert.equal(out, '[ar:Queen]\n[00:02.00]<00:02.00>Is <00:03.00>this\n[01:59.00]Mama');
});

test('alignment: a shifted, slightly faster copy is trusted; a wandering path is not', () => {
  // Synthetic chroma: a random chord sequence; the copy starts 3 s later and runs 3% faster.
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const n = 1500, chords = Array.from({ length: 60 }, () => Math.floor(rnd() * 12));
  const frame = (t) => { const v = new Float32Array(12); const c = chords[Math.floor(t / 2.5) % 60]; v[c] = 0.8; v[(c + 4) % 12] = 0.5; v[(c + 7) % 12] = 0.33; return v; };
  const A = new Float32Array(n * 12), m = Math.round(n / 1.03) + 30, B = new Float32Array(m * 12);
  for (let i = 0; i < n; i++) A.set(frame(i * FRAME), i * 12);
  for (let j = 0; j < m; j++) B.set(j * FRAME < 3 ? new Float32Array(12).fill(0.29) : frame((j * FRAME - 3) * 1.03), j * 12);
  const r = align(A, B);
  const j = judge(r.map, r.cost, r.baseline);
  assert.ok(j.trusted, JSON.stringify(j));
  assert.ok(Math.abs(warpTime(r.map, 60) - (3 + 60 / 1.03)) < 1, `60 s → ${warpTime(r.map, 60)}`);

  const wandering = Float32Array.from({ length: n }, (_, k) => k + 300 * Math.sin(k / 150));
  assert.ok(!judge(wandering, 0.1, 0.3).trusted);
});

test('alignment: a karaoke version that skips the intro and stops early', () => {
  // The copy leaves out the original's first 12 s, and stops at 150 s of the original (of 200 s).
  let seed = 11;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const chords = Array.from({ length: 90 }, () => Math.floor(rnd() * 12));
  const frame = (t) => { const v = new Float32Array(12); const c = chords[Math.floor(t / 2.5) % 90]; v[c] = 0.8; v[(c + 4) % 12] = 0.5; v[(c + 7) % 12] = 0.33; return v; };
  const n = Math.round(200 / FRAME), m = Math.round(138 / FRAME);
  const A = new Float32Array(n * 12), B = new Float32Array(m * 12);
  for (let i = 0; i < n; i++) A.set(frame(i * FRAME), i * 12);
  for (let j = 0; j < m; j++) B.set(frame(j * FRAME + 12), j * 12);
  const r = align(A, B);
  const j = judge(r.map, r.cost, r.baseline, r.matched);
  assert.ok(j.trusted, JSON.stringify(j));
  assert.ok(Math.abs(r.matched * FRAME - 150) < 3, `matched until ${r.matched * FRAME}`);
  for (const t of [20, 80, 140]) assert.ok(Math.abs(warpTime(r.map, t) - (t - 12)) < 0.5, `${t} s → ${warpTime(r.map, t)}`);
});

test('invertWarp undoes a warp', () => {
  const warp = (t) => (t < 10 ? 2 : 2 + (t - 10) * 0.98);
  const back = invertWarp(warp, 120);
  for (const t of [15, 40, 100]) assert.ok(Math.abs(back(warp(t)) - t) < 0.05, `${t} → ${back(warp(t))}`);
});

test('the original recording: official audio of the right length, never karaoke or live', () => {
  const want = { title: 'Bohemian Rhapsody', artist: 'Queen' };
  const vids = [
    v('Queen - Bohemian Rhapsody (Karaoke)', 'Sing King', 354),
    v('Queen – Bohemian Rhapsody (Official Video Remastered)', 'Queen Official', 359),
    v('Bohemian Rhapsody (Remastered 2011)', 'Queen - Topic', 355),
    v('Queen - Bohemian Rhapsody (Live Aid 1985)', 'Queen Official', 360),
  ];
  assert.equal(pickOriginal(vids, want, 355).channel, 'Queen - Topic');
  assert.equal(pickOriginal(vids.slice(0, 1), want, 355), null);
});

test('the original recording with no artist known: the artist\'s own channel, never a tour video', () => {
  const v = (title, channel, duration) => ({ id: title.slice(0, 11), title, channel, duration });
  const videos = [
    v('jão - coincidências [LETRA/LEGENDADO]', 'cam', 221),
    v('Jão - Coincidências (Turnê Memórias Póstumas São Paulo)', 'Fogs', 233),
    v('Coincidências', 'Jão', 221),
    v('Jão - Coincidências Studio Version Turnê', 'Jão Studio Version', 325),
  ];
  const picked = pickOriginals(videos, { title: 'coincidências jao', artist: '' });
  assert.equal(picked[0].title, 'Coincidências');
  assert.ok(!picked.some((p) => /Turnê/.test(p.title)));
});

test('warpMelody moves notes onto the karaoke timeline', () => {
  // Original: a note from 1 s to 2 s. Karaoke: starts 0.5 s later and runs at half speed.
  const hop = 0.02;
  const f0 = Array.from({ length: 200 }, (_, i) => (i * hop >= 1 && i * hop < 2 ? 60 : 0));
  const m = warpMelody({ version: 1, hop, f0 }, (t) => 0.5 + t * 2, 6);
  const on = m.f0.map((v, k) => (v > 0 ? k * hop : null)).filter((t) => t != null);
  assert.ok(Math.abs(on[0] - 2.5) < 0.05, `starts at ${on[0]}`);
  assert.ok(Math.abs(on[on.length - 1] - 4.5) < 0.05, `ends at ${on[on.length - 1]}`);
  assert.equal(m.f0.length, 300);
  assert.equal(m.warped, true);
});
