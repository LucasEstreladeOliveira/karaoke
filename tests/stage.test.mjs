// The two-row karaoke lyric layout.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rowsFor, splitWords } from '../web/js/stage.js';

const line = (time, text = 'la la la') => ({ time, text, words: null });

test('lines alternate between the upper and the lower row', () => {
  assert.deepEqual(rowsFor([line(1), line(4), line(7), line(10)]), [0, 1, 0, 1]);
});

test('lyrics start again on the upper row after a long break', () => {
  assert.deepEqual(rowsFor([line(1), line(4), line(7), line(30), line(33)]), [0, 1, 0, 0, 1]);
  assert.deepEqual(rowsFor([line(1), line(4, ''), line(20)]), [0, null, 0], 'a break marked by a blank line');
});

test('a short blank line does not restart the rows', () => {
  assert.deepEqual(rowsFor([line(1), line(4, ''), line(6)]), [0, null, 1]);
});

test('splitWords keeps the text, with where each word starts', () => {
  const text = "Don't stop, 君が代 색을";
  const words = splitWords(text);
  assert.equal(words.map((w) => w.text + w.space).join(''), text);
  assert.deepEqual(words.map((w) => w.text), ["Don't", 'stop,', '君', 'が', '代', '색을']);
  for (const w of words) assert.equal(text.slice(w.from, w.from + w.text.length), w.text);
});
