//! Duets: who sings each line, and what each singer is scored on. Mirrors web/js/duet.js.
//!
//! The marks are one character per sung line, saved in the song's meta.json ("duet": "AAB+"), so
//! lyrics.lrc stays a standard LRC file: A the first singer, B the second, + both. They follow the
//! order the lines are sung in; lines without a time yet come last.

use crate::lrc::{Line, line_end};
use crate::pitch::gate_melody;
use crate::score::LineWindow;
use std::collections::HashMap;

/// Seconds of silence that end a verse, when no blank line does.
const STANZA_GAP: f64 = 4.0;
/// A verse longer than this is shared out in fours.
const LONG_VERSE: usize = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Part {
    A,
    B,
    Both,
}

impl Part {
    /// Whose turn it is: A, B, A…
    fn turn(n: usize) -> Self {
        if n % 2 == 0 { Self::A } else { Self::B }
    }

    /// Does singer k (0 or 1) sing this?
    pub fn sung_by(self, k: usize) -> bool {
        self == Self::Both || self == Self::turn(k)
    }

    /// Which of the three duet colours: singer 1, singer 2, both.
    pub fn index(self) -> usize {
        self as usize
    }

    fn from_char(c: char) -> Option<Self> {
        match c {
            'A' => Some(Self::A),
            'B' => Some(Self::B),
            '+' => Some(Self::Both),
            _ => None,
        }
    }
}

/// One per lyric line; None for blank and unmarked lines.
pub type Marks = Vec<Option<Part>>;

/// Indexes of the lines with words, in singing order.
fn sung_order(lines: &[Line]) -> Vec<usize> {
    let at = |i: &usize| lines[*i].time.unwrap_or(f64::INFINITY);
    let mut order: Vec<usize> = (0..lines.len()).filter(|&i| !lines[i].text.is_empty()).collect();
    order.sort_by(|a, b| at(a).total_cmp(&at(b)));
    order
}

/// Marks as saved → one per line, or None if they don't fit these lyrics.
pub fn read_marks(saved: &str, lines: &[Line]) -> Option<Marks> {
    let order = sung_order(lines);
    let parts: Vec<Part> = saved.chars().map(Part::from_char).collect::<Option<_>>()?;
    if order.is_empty() || parts.len() != order.len() {
        return None;
    }
    let mut marks = vec![None; lines.len()];
    for (i, p) in order.into_iter().zip(parts) {
        marks[i] = Some(p);
    }
    Some(marks)
}

/// The marks saved for a song, for the lines on screen. `all` also has the lines without a time,
/// which are marked too but not sung.
pub fn marks_for(saved: Option<&str>, lines: &[Line], all: &[Line]) -> Option<Marks> {
    let saved = saved?;
    read_marks(saved, all)?;
    let n = lines.iter().filter(|l| !l.text.is_empty()).count();
    read_marks(saved.get(..n)?, lines)
}

/// One mark per line → the saved form. Unmarked lines are for both; no marks at all is None.
pub fn write_marks(marks: &Marks, lines: &[Line]) -> Option<String> {
    let order = sung_order(lines);
    let at = |i: &usize| marks.get(*i).copied().flatten();
    order.iter().any(|i| at(i).is_some()).then(|| {
        order.iter().map(|i| match at(i) { Some(Part::A) => 'A', Some(Part::B) => 'B', _ => '+' }).collect()
    })
}

/// Carry marks over to edited lyrics: unchanged lines at both ends, and edits line for line.
pub fn move_marks(marks: &Marks, before: &[Line], after: &[Line]) -> Marks {
    let same = |i: usize, j: usize| before[i].text == after[j].text;
    let (n, m) = (before.len(), after.len());
    let head = (0..n.min(m)).take_while(|&k| same(k, k)).count();
    let tail = (0..(n - head).min(m - head)).take_while(|&k| same(n - 1 - k, m - 1 - k)).count();
    let (old_mid, new_mid) = (n - head - tail, m - head - tail);
    let mark = |i: usize| marks.get(i).copied().flatten();
    (0..m)
        .map(|j| {
            if after[j].text.is_empty() {
                None
            } else if j < head || (j < m - tail && old_mid == new_mid) {
                mark(j)
            } else if j >= m - tail {
                mark(n - (m - j))
            } else {
                (head..head + old_mid).find(|&i| same(i, j)).and_then(mark)
            }
        })
        .collect()
}

/// A split for songs without marks: verses take turns, everyone sings the chorus.
pub fn quick_split(lines: &[Line]) -> Marks {
    let order = sung_order(lines);
    let mut marks = vec![None; lines.len()];
    if order.is_empty() {
        return marks;
    }
    // Verses end at a blank line or a pause.
    let mut verses: Vec<Vec<usize>> = vec![Vec::new()];
    for (k, &i) in order.iter().enumerate() {
        if let Some(&p) = k.checked_sub(1).and_then(|k| order.get(k)) {
            let blank = i > p && lines[p + 1..i].iter().any(|l| l.text.is_empty());
            let pause = lines[i].time.zip(lines[p].time).is_some_and(|(t, _)| t - line_end(lines, p) >= STANZA_GAP);
            if blank || pause {
                verses.push(Vec::new());
            }
        }
        verses.last_mut().unwrap().push(i);
    }

    // The chorus is what comes back: lines whose words are sung again later or earlier.
    let mut count: HashMap<String, usize> = HashMap::new();
    for &i in &order {
        *count.entry(crate::library::letters(&lines[i].text)).or_default() += 1;
    }
    let repeated = |i: usize| count[&crate::library::letters(&lines[i].text)] > 1;
    let mut blocks: Vec<(Vec<usize>, bool)> = Vec::new(); // lines, sung by both
    for v in verses {
        if v.len() <= LONG_VERSE {
            let both = v.len() > 1 && v.iter().filter(|&&i| repeated(i)).count() * 2 > v.len();
            blocks.push((v, both));
            continue;
        }
        // No breaks to go by: two or more repeated lines in a row are the chorus.
        let chorus: Vec<bool> = (0..v.len())
            .map(|k| repeated(v[k]) && ((k > 0 && repeated(v[k - 1])) || v.get(k + 1).is_some_and(|&n| repeated(n))))
            .collect();
        let mut from = 0;
        for k in 1..=v.len() {
            if k < v.len() && chorus[k] == chorus[from] {
                continue;
            }
            let size = if chorus[from] { k - from } else { 4 };
            blocks.extend(v[from..k].chunks(size).map(|c| (c.to_vec(), chorus[from])));
            from = k;
        }
    }

    let mut turn = 0;
    for (block, both) in &blocks {
        let who = if *both { Part::Both } else { Part::turn(turn) };
        turn += usize::from(!both);
        block.iter().for_each(|&i| marks[i] = Some(who));
    }
    // Fewer than two verses: nobody may be left out, so they take turns line by line instead.
    if turn < 2 {
        let own: Vec<usize> = order.iter().copied().filter(|&i| marks[i] != Some(Part::Both)).collect();
        for (k, i) in (if own.len() > 1 { own } else { order }).into_iter().enumerate() {
            marks[i] = Some(Part::turn(k));
        }
    }
    marks
}

/// The melody singer k is scored on: their own lines and the shared ones. The other singer's lines
/// are silence, so not singing them costs nothing.
pub fn part_melody(f0: &[f32], hop: f64, lines: &[LineWindow], marks: &Marks, k: usize) -> Vec<f32> {
    let mine = |l: &&LineWindow| marks[l.lyric].is_some_and(|p| p.sung_by(k));
    let windows: Vec<(f64, f64)> = lines.iter().filter(mine).map(|l| (l.start, l.end)).collect();
    if windows.is_empty() {
        return vec![0.0; f0.len()];
    }
    let mut out = gate_melody(f0, hop, &windows);
    let n = out.len();
    for l in lines.iter().filter(|l| !mine(l)) {
        let a = ((l.start / hop).floor().max(0.0) as usize).min(n);
        let b = ((l.end / hop).ceil().max(0.0) as usize).min(n);
        out[a..b.max(a)].fill(0.0);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lrc;
    use crate::score::{Scorer, level};

    fn l(texts: &[&str]) -> Vec<Line> {
        texts.iter().enumerate().map(|(i, t)| Line { time: Some(i as f64 * 3.0), text: t.to_string(), words: None }).collect()
    }
    fn show(marks: &Marks) -> String {
        marks.iter().map(|m| match m { None => '.', Some(Part::A) => 'A', Some(Part::B) => 'B', Some(Part::Both) => '+' }).collect()
    }
    fn marks(s: &str) -> Marks {
        s.chars().map(Part::from_char).collect()
    }

    #[test]
    fn marks_survive_saving() {
        // The same case as tests/duet.test.mjs, so both apps read each other's marks.
        let text = "[00:20.00]second\n[00:05.00][00:30.00]chorus\n[00:10.00]\n[00:12.00]first\nno time yet\n";
        let all = lrc::parse(text, true).lines; // in written order
        let m: Marks = all.iter().map(|l| match l.text.as_str() { "second" => Some(Part::B), "chorus" => Some(Part::Both), "first" => Some(Part::A), _ => None }).collect();
        let saved = write_marks(&m, &all).unwrap();
        assert_eq!(saved, "+AB++");
        let sung = lrc::parse(text, false).lines; // in singing order, timed lines only
        assert_eq!(show(&marks_for(Some(&saved), &sung, &all).unwrap()), "+.AB+");
    }

    #[test]
    fn marks_that_do_not_fit_are_ignored() {
        assert_eq!(read_marks("AB", &l(&["a", "b", "c"])), None);
        assert_eq!(read_marks("AXB", &l(&["a", "b", "c"])), None);
        assert_eq!(read_marks("é", &l(&["a", "b"])), None);
        assert_eq!(write_marks(&vec![None, None], &l(&["a", "b"])), None);
        assert_eq!(write_marks(&marks("A."), &l(&["a", "b"])).as_deref(), Some("A+"));
    }

    #[test]
    fn editing_keeps_the_marks_on_their_lines() {
        let (a, m) = (l(&["one", "two", "three", "four"]), marks("AB+A"));
        assert_eq!(show(&move_marks(&m, &a, &l(&["one", "new", "two", "three", "four"]))), "A.B+A");
        assert_eq!(show(&move_marks(&m, &a, &l(&["one", "three", "four"]))), "A+A");
        assert_eq!(show(&move_marks(&m, &a, &l(&["one", "too", "three", "four"]))), "AB+A");
        assert_eq!(show(&move_marks(&Vec::new(), &[], &a)), "....");
    }

    #[test]
    fn quick_split_shares_out_a_song() {
        let split = |t: &[&str]| show(&quick_split(&l(t)));
        assert_eq!(split(&["a1", "a2", "", "Oh la", "la la", "", "b1", "b2", "", "oh, la!", "la la"]), "AA.++.BB.++");
        assert_eq!(split(&["a", "b", "c", "d", "x", "y", "e", "f", "g", "h", "x", "y"]), "AAAA++BBBB++");
        assert_eq!(split(&["가", "나", "", "사랑 해", "너를", "", "다", "라", "", "사랑해", "너를"]), "AA.++.BB.++");
        for t in [&["a", "b", "c", "d"][..], &["x", "y", "", "x", "y"], &["a", "", "x", "y", "", "x", "y"]] {
            let s = split(t);
            assert!(s.contains('A') && s.contains('B'), "{s}");
        }
        assert!(quick_split(&[]).is_empty());
    }

    /// A steady note throughout: A's line, B's right after it, then a shared one.
    fn sing(k: usize, when: impl Fn(f64) -> bool) -> crate::score::ScoreResult {
        let w = |start, end, lyric| LineWindow { start, end, lyric };
        let (lines, m) = (vec![w(1.0, 4.0, 0), w(4.0, 7.0, 1), w(8.0, 11.0, 2)], marks("AB+"));
        let f0: Vec<f32> = (0..600).map(|i| if (50..350).contains(&i) || (400..550).contains(&i) { 60.0 } else { 0.0 }).collect();
        let mine = lines.iter().filter(|l| m[l.lyric].unwrap().sung_by(k)).cloned().collect();
        let mut s = Scorer::new(part_melody(&f0, 0.02, &lines, &m, k), 0.02, mine, level("medium"));
        for i in 0..600 {
            let t = i as f64 * 0.02;
            s.push(t, when(t).then_some(60.0));
            s.advance(t - 0.02, t);
        }
        s.advance(11.98, 12.5);
        s.result()
    }

    #[test]
    fn each_singer_is_scored_only_on_their_own_and_shared_lines() {
        let shared = |t: f64| (8.0..11.0).contains(&t);
        assert_eq!(sing(0, |t| (1.0..4.0).contains(&t) || shared(t)).score, 100);
        assert_eq!(sing(1, |t| (4.0..7.0).contains(&t) || shared(t)).score, 100);
        assert_eq!(sing(1, |_| false).score, 0);
        let skips = sing(0, |t| (1.0..4.0).contains(&t));
        assert!((0.45..0.55).contains(&skips.coverage), "{}", skips.coverage);
    }
}
