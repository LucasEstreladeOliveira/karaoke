import { test } from 'node:test';
import assert from 'node:assert/strict';
import { romanize, romanizeLyrics, hasHangul } from '../web/js/romanize.js';
import { parseLrc } from '../web/js/lrc.js';

test('Hangul is romanized with the sound changes singers make', () => {
  const cases = {
    사랑해: 'saranghae', 색을: 'saegeul', 없어: 'eopseo', 입니다: 'imnida', 신라: 'silla', 설날: 'seollal',
    좋다: 'jota', 좋아: 'joa', 축하: 'chuka', 같이: 'gachi', 종로: 'jongno', 국립: 'gungnip',
    흔들린: 'heundeullin', 안녕하세요: 'annyeonghaseyo', 감사합니다: 'gamsahamnida', 앉아: 'anja', 밝은: 'balgeun',
  };
  for (const [k, v] of Object.entries(cases)) assert.equal(romanize(k), v, k);
});

test('only Hangul changes', () => {
  assert.equal(romanize("자연스레 건네, oh, what's your name?"), "jayeonseure geonne, oh, what's your name?");
  assert.equal(romanize('Mädchen 4K'), 'Mädchen 4K');
  assert.equal(hasHangul('hello'), false);
});

test('lyrics keep their timing; text and words are romanized', () => {
  const p = parseLrc('[00:01.00]<00:01.00>사랑해 <00:02.00>baby\n[00:04.00]No Korean here');
  const r = romanizeLyrics(p);
  assert.equal(r.lines[0].text, 'saranghae baby');
  assert.deepEqual(r.lines[0].words.map((w) => [w.time, w.text.trim()]), [[1, 'saranghae'], [2, 'baby']]);
  assert.equal(r.lines[1].text, 'No Korean here');
  assert.equal(p.lines[0].text, '사랑해 baby'); // the original is untouched (scoring uses it)
  const plain = parseLrc('[00:01.00]hello');
  assert.equal(romanizeLyrics(plain), plain);
});
