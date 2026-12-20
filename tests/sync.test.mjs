import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, similarity, alignSequences, syncLines } from '../scripts/sync/align.mjs';
import { onsetContrast, snapToOnsets, fitToOnsets } from '../scripts/sync/audio.mjs';
import { parseTranscript, promptFrom } from '../scripts/sync/whisper.mjs';

test('words are compared without accents, case or punctuation', () => {
  assert.equal(normalize("Mãe d'Água,"), 'maedagua');
  assert.equal(normalize('PARÁ!'), 'para');
  assert.equal(similarity('goiabeira', 'goiabera'), 1 - 1 / 9);
  assert.equal(similarity('eu', 'ou'), 0); // short words must match exactly
});

test('sequence alignment skips extra and missing words', () => {
  const m = alignSequences(['capim', 'do', 'vale', 'vara'], ['obrigado', 'capim', 'vale', 'vara', 'uh']);
  assert.deepEqual(m, [1, -1, 2, 3]);
});

// A song: 4 lines, the chorus (lines 0 and 3) is repeated.
const LYRICS = [
  { text: 'Capim do vale, vara de goiabeira', time: 20 },
  { text: 'Na beira do rio, paro para me benzer', time: 24 },
  { text: 'Que fim levou o amor?', time: 30 },
  { text: 'Capim do vale, vara de goiabeira', time: 40 },
];
// What Whisper "heard": the singing really starts 1.5 s earlier than the old timestamps say,
// with a hallucinated credit in the intro, a misheard word and a missing word.
function heardWords() {
  const out = [{ text: 'Legendas', start: 2, end: 2.5 }, { text: 'pela', start: 2.5, end: 2.8 }, { text: 'comunidade', start: 2.8, end: 3.4 }];
  const say = (t0, words) => words.forEach((w, k) => out.push({ text: w, start: t0 + k * 0.4, end: t0 + k * 0.4 + 0.35 }));
  say(18.5, ['Capim', 'do', 'vale', 'vara', 'de', 'goiabera']);      // misheard last word
  say(22.5, ['Na', 'beira', 'do', 'rio', 'paro', 'pra', 'me', 'benzer']); // "para" → "pra"
  say(28.5, ['Que', 'fim', 'levou', 'amor']);                        // "o" missing
  say(38.5, ['Capim', 'do', 'vale', 'vara', 'de', 'goiabeira']);
  return out;
}

test('lines take their times from the words that were sung', () => {
  const { lines, stats } = syncLines(LYRICS, heardWords());
  assert.deepEqual(lines.map((l) => l.source), ['whisper', 'whisper', 'whisper', 'whisper']);
  assert.deepEqual(lines.map((l) => +l.time.toFixed(2)), [18.5, 22.5, 28.5, 38.5]);
  assert.equal(stats.whisper, 4);
  // The repeated chorus went to its own occurrence, not the first one.
  assert.equal(lines[3].words[0].time, 38.5);
  // Every word got a time, in order, including the one Whisper missed.
  for (const l of lines) {
    assert.ok(l.words.every((w) => w.time != null));
    for (let k = 1; k < l.words.length; k++) assert.ok(l.words[k].time > l.words[k - 1].time, l.text);
  }
  const o = lines[2].words.find((w) => w.text === 'o');
  assert.ok(o.time > 29.2 && o.time < 29.7, `missing word placed at ${o.time}`);
});

test('a line Whisper did not hear follows its neighbours', () => {
  const heard = heardWords().filter((w) => !(w.start >= 28 && w.start < 31)); // drop "Que fim levou amor"
  const { lines } = syncLines(LYRICS, heard);
  assert.equal(lines[2].source, 'kept');
  assert.ok(Math.abs(lines[2].time - 28.5) < 0.01, `${lines[2].time}`); // old 30 moved by the neighbours' -1.5
});

test('lyrics without timestamps are spread between heard lines', () => {
  const plain = LYRICS.map((l) => ({ text: l.text }));
  const heard = heardWords().filter((w) => !(w.start >= 28 && w.start < 31));
  const { lines } = syncLines(plain, heard);
  assert.equal(lines[2].source, 'spread');
  assert.ok(lines[2].time > lines[1].time && lines[2].time < lines[3].time);
});

// A voice-share curve with the singer coming in at the given times.
function share(onsets, secs = 60) {
  const s = new Float32Array(secs * 100).fill(0.05);
  for (const t of onsets) for (let i = Math.round(t * 100); i < Math.round((t + 2.5) * 100) && i < s.length; i++) s[i] = 0.6;
  return { hop: 0.01, share: s };
}

test('line starts snap onto the vocal onset', () => {
  const vs = share([18.5, 22.5, 28.5, 38.5]);
  assert.ok(onsetContrast(vs, 18.5) > onsetContrast(vs, 18.8));
  const lines = [{ text: 'a b', time: 18.7, words: [{ text: 'a', time: 18.7 }, { text: 'b', time: 19 }] }, { text: 'c', time: 22.4, words: [{ text: 'c', time: 22.4 }] }];
  snapToOnsets(lines, vs);
  assert.ok(Math.abs(lines[0].time - 18.5) < 0.03, `${lines[0].time}`);
  assert.ok(Math.abs(lines[1].time - 22.5) < 0.03, `${lines[1].time}`);
});

test('without a transcript, old timestamps are fitted to the onsets', () => {
  const vs = share([18.5, 22.5, 28.5, 38.5]);
  const { lines, shift } = fitToOnsets(LYRICS, vs);
  assert.ok(Math.abs(shift + 1.5) < 0.05, `shift ${shift}`);
  assert.ok(Math.abs(lines[3].time - 38.5) < 0.1);
});

test('whisper output is read and the lyrics become a hint', () => {
  const words = parseTranscript({ transcription: [
    { offsets: { from: 1000, to: 1400 }, text: ' Capim' },
    { offsets: { from: 1400, to: 1600 }, text: ' [Música]' },
    { offsets: { from: 1600, to: 1900 }, text: ' ♪' },
    { offsets: { from: 2000, to: 2300 }, text: ' vale,' },
  ] });
  assert.deepEqual(words.map((w) => w.text), ['Capim', 'vale,']);
  assert.equal(words[1].start, 2);
  assert.equal(promptFrom(LYRICS), 'Capim do vale, vara de goiabeira / Na beira do rio, paro para me benzer / Que fim levou o amor?');
});

test('precise DTW word times are preferred over segment timestamps', () => {
  const words = parseTranscript({ transcription: [
    { offsets: { from: 20000, to: 21950 }, text: ' Capim', tokens: [{ text: '[_BEG_]', t_dtw: -1 }, { text: ' Cap', t_dtw: 2990 }, { text: 'im', t_dtw: 3008 }] },
    { offsets: { from: 21950, to: 22730 }, text: ' do', tokens: [{ text: ' do', t_dtw: 3018 }] },
    { offsets: { from: 22730, to: 25080 }, text: ' vale,' },
  ] });
  assert.equal(words[0].start, 29.9);
  assert.ok(words[0].dtw && words[1].dtw && !words[2].dtw);
  assert.equal(words[1].start, 30.18);
  assert.equal(words[2].start, 22.73); // no DTW: segment time
});

test('language is guessed from the lyrics', async () => {
  const { detectLanguage } = await import('../scripts/sync/lang.mjs');
  assert.equal(detectLanguage('Capim do vale, vara de goiabeira\nQue eu tenho um carinho para lhe fazer\nNão é Deus, mas acham que sim\nQue fim levou o amor?\nPlantei um pé de fulô'), 'pt');
  assert.equal(detectLanguage("I don't know what you want from me\nAll the love that you gave\nIt's just the way it is, baby"), 'en');
  assert.equal(detectLanguage('Yo quiero estar contigo\nEres mi corazón y nunca te dejaré\nPero ahora no estoy'), 'es');
  assert.equal(detectLanguage('la la la\noh oh'), 'auto');
});

test('sync progress moves on between Whisper reports and estimates the time left', async () => {
  const { syncProgress } = await import('../web/js/api.js');
  const t = (s) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();
  const ms = (s) => Date.parse(t(s));
  assert.equal(syncProgress({ state: 'queued' }), null);
  // Whisper started at 20 s with 15% done; at 80 s it reported 35%: 20 points a minute.
  const sync = { state: 'running', startedAt: t(0), stageAt: t(10), stageFrom: 0.15, paceAt: t(20), paceFrom: 0.15, progress: 0.35, progressAt: t(80) };
  assert.equal(syncProgress(sync, ms(80)).pct, 35);
  assert.equal(syncProgress(sync, ms(95)).pct, 40, 'keeps moving at the same pace');
  assert.equal(syncProgress(sync, ms(300)).pct, 43, 'but never runs far ahead of the last report');
  assert.equal(syncProgress(sync, ms(80)).left, 'about 3 min left'); // 65 points at 20 a minute
  assert.equal(syncProgress({ ...sync, paceFrom: 0.35 }, ms(80)).left, '', 'no pace yet: no estimate');
  assert.equal(syncProgress({ ...sync, progress: 0.12, paceFrom: 0.03 }, ms(80)).left, '', 'early steps: no estimate');
});
