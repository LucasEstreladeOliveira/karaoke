//! Korean lyrics in Latin letters: Hangul → Revised Romanization ("saranghae"), with the sound
//! changes between syllables that singers make: a final consonant carried over to a following
//! vowel (색을 → saegeul), nasal and ㄹ assimilation (입니다 → imnida, 신라 → silla), ㅎ aspiration
//! (좋다 → jota) and palatalization (같이 → gachi). Only Hangul changes; English, numbers and
//! punctuation stay. The same rules as web/js/romanize.js.

use crate::lrc::{Line, Lyrics, Word};

const INITIAL: [&str; 19] = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
const VOWEL: [&str; 21] = [
    "a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i",
];
/// The sound of each final consonant at the end of a word or before another consonant.
const FINAL: [&str; 28] = [
    "", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "l", "l", "l", "p", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t",
];
/// Before a vowel (initial ㅇ): what stays as the final, what moves on as the next initial.
const CARRY: [(&str, &str); 28] = [
    ("", ""), ("", "g"), ("", "kk"), ("k", "s"), ("", "n"), ("n", "j"), ("", "n"), ("", "d"), ("", "r"), ("l", "g"),
    ("l", "m"), ("l", "b"), ("l", "s"), ("l", "t"), ("l", "p"), ("", "r"), ("", "m"), ("", "b"), ("p", "s"), ("", "s"),
    ("", "ss"), ("ng", ""), ("", "j"), ("", "ch"), ("", "k"), ("", "t"), ("", "p"), ("", ""),
];

const G: usize = 0;
const N: usize = 2;
const D: usize = 3;
const R: usize = 5;
const M: usize = 6;
const S: usize = 9;
const SILENT: usize = 11;
const J: usize = 12;
const H: usize = 18;
const I_VOWEL: usize = 20;
const NH: usize = 6;
const LH: usize = 15;
const HIEUT: usize = 27;

fn k_sound(t: usize) -> bool {
    matches!(t, 1 | 2 | 3 | 9 | 24)
}
fn t_sound(t: usize) -> bool {
    matches!(t, 7 | 19 | 20 | 22 | 23 | 25)
}
fn p_sound(t: usize) -> bool {
    matches!(t, 14 | 17 | 18 | 26)
}
fn n_sound(t: usize) -> bool {
    matches!(t, 4 | 5)
}
fn l_sound(t: usize) -> bool {
    matches!(t, 8 | 11 | 12 | 13)
}

fn is_syllable(c: char) -> bool {
    ('\u{ac00}'..='\u{d7a3}').contains(&c)
}

/// Does this text have any Hangul?
pub fn has_hangul(text: &str) -> bool {
    text.chars().any(|c| is_syllable(c) || ('\u{1100}'..='\u{11ff}').contains(&c) || ('\u{3130}'..='\u{318f}').contains(&c))
}

/// One run of Hangul syllables (a word) in Latin letters.
fn romanize_word(syl: &[char]) -> String {
    let n = syl.len();
    let (mut l, mut v, mut t) = (Vec::with_capacity(n), Vec::with_capacity(n), Vec::with_capacity(n));
    for &c in syl {
        let k = c as usize - 0xac00;
        l.push(k / 588);
        v.push((k % 588) / 28);
        t.push(k % 28);
    }
    let mut ini: Vec<&str> = l.iter().map(|&x| INITIAL[x]).collect();
    let mut fin: Vec<&str> = t.iter().map(|&x| FINAL[x]).collect();
    for i in 0..n.saturating_sub(1) {
        let (tt, ll, vv) = (t[i], l[i + 1], v[i + 1]);
        if tt == 0 {
            continue;
        }
        if ll == SILENT {
            let (stay, mut mv) = CARRY[tt];
            if vv == I_VOWEL && matches!(tt, 7 | 25 | 13) {
                mv = if tt == 7 { "j" } else { "ch" };
            }
            fin[i] = stay;
            ini[i + 1] = mv;
        } else if ll == H {
            if k_sound(tt) {
                fin[i] = if tt == 9 { "l" } else { "" };
                ini[i + 1] = "k";
            } else if t_sound(tt) {
                fin[i] = "";
                ini[i + 1] = if vv == I_VOWEL && matches!(tt, 7 | 25) { "ch" } else { "t" };
            } else if p_sound(tt) {
                fin[i] = if tt == 14 { "l" } else { "" };
                ini[i + 1] = "p";
            } else if tt == 5 {
                fin[i] = "n";
                ini[i + 1] = "ch";
            } else if matches!(tt, NH | LH | HIEUT) {
                fin[i] = match tt {
                    NH => "n",
                    LH => "l",
                    _ => "",
                };
            }
        } else if matches!(tt, NH | LH | HIEUT) {
            let keep = match tt {
                NH => "n",
                LH => "l",
                _ => "",
            };
            match ll {
                G => {
                    fin[i] = keep;
                    ini[i + 1] = "k";
                }
                D => {
                    fin[i] = keep;
                    ini[i + 1] = "t";
                }
                J => {
                    fin[i] = keep;
                    ini[i + 1] = "ch";
                }
                S => {
                    fin[i] = keep;
                    ini[i + 1] = "ss";
                }
                N => {
                    fin[i] = if tt == LH { "l" } else { "n" };
                    if tt == LH {
                        ini[i + 1] = "l";
                    }
                }
                _ => fin[i] = keep,
            }
        } else if ll == N || ll == M {
            if k_sound(tt) {
                fin[i] = "ng";
            } else if t_sound(tt) {
                fin[i] = "n";
            } else if p_sound(tt) {
                fin[i] = "m";
            } else if l_sound(tt) && ll == N {
                ini[i + 1] = "l";
            }
        } else if ll == R {
            if n_sound(tt) || l_sound(tt) {
                fin[i] = "l";
                ini[i + 1] = "l";
            } else {
                ini[i + 1] = "n";
                if k_sound(tt) {
                    fin[i] = "ng";
                } else if t_sound(tt) {
                    fin[i] = "n";
                } else if p_sound(tt) {
                    fin[i] = "m";
                }
            }
        }
    }
    let mut out = String::new();
    for i in 0..n {
        out.push_str(ini[i]);
        out.push_str(VOWEL[v[i]]);
        out.push_str(fin[i]);
    }
    out
}

/// Text with every run of Hangul syllables romanized.
pub fn romanize(text: &str) -> String {
    if !has_hangul(text) {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len() * 2);
    let mut run: Vec<char> = Vec::new();
    for ch in text.chars() {
        if is_syllable(ch) {
            run.push(ch);
            continue;
        }
        if !run.is_empty() {
            out.push_str(&romanize_word(&run));
            run.clear();
        }
        out.push(ch);
    }
    if !run.is_empty() {
        out.push_str(&romanize_word(&run));
    }
    out
}

/// The lyrics to show: Korean romanized unless `hangul`, times unchanged. Scoring keeps the
/// lyrics as written.
pub fn shown(lyrics: &Lyrics, hangul: bool) -> Lyrics {
    if hangul || !lyrics.lines.iter().any(|l| has_hangul(&l.text)) {
        return lyrics.clone();
    }
    Lyrics {
        lines: lyrics
            .lines
            .iter()
            .map(|l| Line {
                time: l.time,
                text: romanize(&l.text),
                words: l.words.as_ref().map(|ws| ws.iter().map(|w| Word { time: w.time, text: romanize(&w.text) }).collect()),
            })
            .collect(),
        ..lyrics.clone()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn romanizes_with_sound_changes() {
        for (k, want) in [
            ("사랑해", "saranghae"),
            ("색을", "saegeul"),
            ("없어", "eopseo"),
            ("입니다", "imnida"),
            ("신라", "silla"),
            ("설날", "seollal"),
            ("좋다", "jota"),
            ("좋아", "joa"),
            ("축하", "chuka"),
            ("같이", "gachi"),
            ("종로", "jongno"),
            ("국립", "gungnip"),
            ("흔들린", "heundeullin"),
            ("안녕하세요", "annyeonghaseyo"),
            ("감사합니다", "gamsahamnida"),
            ("앉아", "anja"),
            ("밝은", "balgeun"),
        ] {
            assert_eq!(romanize(k), want, "{k}");
        }
    }

    #[test]
    fn leaves_other_text_alone() {
        assert_eq!(romanize("자연스레 건네, oh, what's your name?"), "jayeonseure geonne, oh, what's your name?");
        assert_eq!(romanize("Don't look at me"), "Don't look at me");
    }
}
