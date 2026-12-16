// Guess the language of a song from its lyrics, so Whisper is told what it will hear instead of
// guessing from the first 30 s (often an instrumental intro). Only words that are typical of one
// language are counted, so Portuguese and Spanish are told apart.

const WORDS = {
  pt: 'não você vocês eu um uma é meu minha meus seu sua isso também coração ao nos nas dos das pra pro então ela ele ninguém tudo ainda mim comigo sem até onde quem mais muito agora nosso nossa vou sou estou tenho quero amor',
  es: 'el yo tú y pero los del muy ella ellos quiero eres soy estoy tengo corazón nunca contigo conmigo ahora siempre hasta donde quien nuestro voy amo mucho cuando así',
  en: 'the you and i to it me my is that your we be all for love know oh what don\'t can this just with i\'m it\'s baby never want like got',
  fr: 'je tu les et pas qui est dans mon moi toi avec sur ce mais une suis plus tout comme jamais toujours fait',
  it: 'che il sei nel della gli sono perché questo cosa cuore anche ancora sempre tutto mio mia',
  de: 'ich du und der die das nicht ist ein eine mich dich mein dein auf wir sie mit was wie noch',
};
const SETS = Object.fromEntries(Object.entries(WORDS).map(([k, v]) => [k, new Set(v.split(' '))]));

/** 'pt', 'en', … or 'auto' when the lyrics don't say clearly enough. */
export function detectLanguage(text) {
  const words = String(text || '')
    .replace(/\[[^\]]*\]|<[^>]*>/g, ' ') // LRC tags and word stamps
    .toLowerCase()
    .match(/[\p{L}']+/gu) || [];
  const score = Object.fromEntries(Object.keys(SETS).map((k) => [k, 0]));
  for (const w of words) for (const k in SETS) if (SETS[k].has(w)) score[k]++;
  const [best, second] = Object.entries(score).sort((a, b) => b[1] - a[1]);
  if (best[1] < 4 || best[1] < second[1] * 1.3) return 'auto';
  return best[0];
}
