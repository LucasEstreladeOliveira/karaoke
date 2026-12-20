// Korean lyrics in Latin letters: Hangul → Revised Romanization (the official system, as in
// "saranghae"), with the sound changes between syllables that singers actually make: a final
// consonant carried over to a following vowel (색을 → saegeul, 없어 → eopseo), nasal and ㄹ
// assimilation (입니다 → imnida, 신라 → silla), ㅎ aspiration (좋다 → jota, 축하 → chuka) and
// palatalization (같이 → gachi). Only Hangul changes; English words, numbers and punctuation stay.
// The same rules are in native/src/romanize.rs.

const INITIAL = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
const VOWEL = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
// The sound of each final consonant at the end of a word or before another consonant.
const FINAL = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];
// Before a vowel (initial ㅇ): [what stays as the final, what moves on as the next initial].
const CARRY = [
  ['', ''], ['', 'g'], ['', 'kk'], ['k', 's'], ['', 'n'], ['n', 'j'], ['', 'n'], ['', 'd'], ['', 'r'], ['l', 'g'],
  ['l', 'm'], ['l', 'b'], ['l', 's'], ['l', 't'], ['l', 'p'], ['', 'r'], ['', 'm'], ['', 'b'], ['p', 's'], ['', 's'],
  ['', 'ss'], ['ng', ''], ['', 'j'], ['', 'ch'], ['', 'k'], ['', 't'], ['', 'p'], ['', ''],
];

// Initials (index into INITIAL).
const G = 0, N = 2, D = 3, R = 5, M = 6, S = 9, SILENT = 11, J = 12, H = 18;
const I_VOWEL = 20;
// Finals (index into FINAL) by the sound they make.
const K_SOUND = new Set([1, 2, 3, 9, 24]);
const T_SOUND = new Set([7, 19, 20, 22, 23, 25]);
const P_SOUND = new Set([14, 17, 18, 26]);
const N_SOUND = new Set([4, 5]);
const L_SOUND = new Set([8, 11, 12, 13]);
const M_SOUND = new Set([10, 16]);
const NG = 21, NH = 6, LH = 15, HIEUT = 27;

const isSyllable = (c) => c >= 0xac00 && c <= 0xd7a3;

/** Does this text have any Hangul? */
export function hasHangul(text) {
  return /[가-힣ᄀ-ᇿ㄰-㆏]/.test(String(text ?? ''));
}

/** One run of Hangul syllables (a word) in Latin letters. */
function romanizeWord(syl) {
  const n = syl.length;
  const L = [], V = [], T = [];
  for (const c of syl) {
    const k = c - 0xac00;
    L.push(Math.floor(k / 588));
    V.push(Math.floor((k % 588) / 28));
    T.push(k % 28);
  }
  const ini = L.map((l) => INITIAL[l]);
  const fin = T.map((t) => FINAL[t]);
  for (let i = 0; i < n - 1; i++) {
    const t = T[i], l = L[i + 1], v = V[i + 1];
    if (!t) continue;
    if (l === SILENT) {
      // The final carries over to the vowel. ㄷ/ㅌ before 이 become j/ch (같이 → gachi).
      let [stay, move] = CARRY[t];
      if (v === I_VOWEL && (t === 7 || t === 25 || t === 13)) move = t === 7 ? 'j' : 'ch';
      fin[i] = stay;
      ini[i + 1] = move;
    } else if (l === H) {
      // A plain consonant meets ㅎ: aspirated (축하 → chuka, 좋은 is above).
      if (K_SOUND.has(t)) { fin[i] = t === 9 ? 'l' : ''; ini[i + 1] = 'k'; }
      else if (T_SOUND.has(t)) { fin[i] = ''; ini[i + 1] = v === I_VOWEL && (t === 7 || t === 25) ? 'ch' : 't'; }
      else if (P_SOUND.has(t)) { fin[i] = t === 14 ? 'l' : ''; ini[i + 1] = 'p'; }
      else if (t === 5) { fin[i] = 'n'; ini[i + 1] = 'ch'; }
      else if (t === NH || t === LH || t === HIEUT) { fin[i] = t === NH ? 'n' : t === LH ? 'l' : ''; }
    } else if (t === NH || t === LH || t === HIEUT) {
      // ㅎ in the final aspirates a following ㄱ ㄷ ㅈ (좋다 → jota), doubles ㅅ, and before ㄴ…
      const keep = t === NH ? 'n' : t === LH ? 'l' : '';
      if (l === G) { fin[i] = keep; ini[i + 1] = 'k'; }
      else if (l === D) { fin[i] = keep; ini[i + 1] = 't'; }
      else if (l === J) { fin[i] = keep; ini[i + 1] = 'ch'; }
      else if (l === S) { fin[i] = keep; ini[i + 1] = 'ss'; }
      else if (l === N) { fin[i] = t === LH ? 'l' : 'n'; if (t === LH) ini[i + 1] = 'l'; }
      else fin[i] = keep;
    } else if (l === N || l === M) {
      // Before ㄴ ㅁ: k t p become ng n m (입니다 → imnida); ㄹ makes ㄴ an l (설날 → seollal).
      if (K_SOUND.has(t)) fin[i] = 'ng';
      else if (T_SOUND.has(t)) fin[i] = 'n';
      else if (P_SOUND.has(t)) fin[i] = 'm';
      else if (L_SOUND.has(t) && l === N) ini[i + 1] = 'l';
    } else if (l === R) {
      // ㄹ after a consonant: ll after ㄴ or ㄹ (신라 → silla), else n (종로 → jongno, 국립 → gungnip).
      if (N_SOUND.has(t) || L_SOUND.has(t)) { fin[i] = 'l'; ini[i + 1] = 'l'; }
      else {
        ini[i + 1] = 'n';
        if (K_SOUND.has(t)) fin[i] = 'ng';
        else if (T_SOUND.has(t)) fin[i] = 'n';
        else if (P_SOUND.has(t)) fin[i] = 'm';
      }
    }
  }
  let out = '';
  for (let i = 0; i < n; i++) out += ini[i] + VOWEL[V[i]] + fin[i];
  return out;
}

/** Text with every run of Hangul syllables romanized. */
export function romanize(text) {
  const s = String(text ?? '');
  if (!hasHangul(s)) return s;
  let out = '', run = [];
  const flush = () => { if (run.length) { out += romanizeWord(run); run = []; } };
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (isSyllable(c)) { run.push(c); continue; }
    flush();
    out += ch;
  }
  flush();
  return out;
}

/** Parsed lyrics (lrc.js) with the text of every line and word romanized; times unchanged. */
export function romanizeLyrics(parsed) {
  if (!parsed?.lines?.some((l) => hasHangul(l.text))) return parsed;
  return {
    ...parsed,
    lines: parsed.lines.map((l) => ({
      ...l,
      text: romanize(l.text),
      words: l.words ? l.words.map((w) => ({ ...w, text: romanize(w.text) })) : l.words,
    })),
  };
}
