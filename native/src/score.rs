//! Scoring. Mirrors web/js/score.js:
//!   Pitch    65%  within half a semitone = full credit, fading to none at one semitone; any octave
//!                 counts, and easy mode forgives singing the whole song in another key.
//!   Timing   20%  phrase starts within 0.15 s = full credit, fading to none at 0.4 s.
//!   Coverage 15%  share of the sung part where you were singing at all.
//! Only parts of the song you played through are scored; pauses never count.

const W_PITCH: f64 = 0.65;
const W_TIMING: f64 = 0.2;
const W_COVER: f64 = 0.15;
const ONSET_GAP: usize = 8;
const ONSET_WINDOW: i64 = 20;

pub const RATINGS: [&str; 4] = ["Miss", "Good", "Great", "Perfect"];

pub fn pitch_credit(sung: f32, reference: f32, key_shift: f32) -> f64 {
    let mut d = (sung - key_shift - reference) % 12.0;
    if d > 6.0 {
        d -= 12.0;
    }
    if d < -6.0 {
        d += 12.0;
    }
    let d = d.abs() as f64;
    if d <= 0.5 {
        1.0
    } else if d >= 1.0 {
        0.0
    } else {
        2.0 * (1.0 - d)
    }
}

pub fn grade(score: u32) -> &'static str {
    match score {
        90.. => "S",
        80.. => "A",
        65.. => "B",
        50.. => "C",
        _ => "D",
    }
}

#[derive(Clone, Debug)]
pub struct LineWindow {
    pub start: f64,
    pub end: f64,
    /// Index into the lyric lines, for showing the text later.
    pub lyric: usize,
}

#[derive(Clone, Debug)]
pub struct LineResult {
    pub lyric: usize,
    pub accuracy: f64,
}

#[derive(Clone, Debug)]
pub struct Event {
    pub rating: &'static str,
    pub streak: u32,
}

#[derive(Clone, Debug)]
pub struct ScoreResult {
    pub score: u32,
    pub grade: &'static str,
    pub pitch: f64,
    pub timing: f64,
    pub coverage: f64,
    pub frames: usize,
    pub key_shift: i32,
    pub best_streak: u32,
    pub best_line: Option<LineResult>,
    pub worst_line: Option<LineResult>,
}

struct Onset {
    i: usize,
    done: bool,
    credit: f64,
}

pub struct Scorer {
    pub reference: Vec<f32>,
    pub hop: f64,
    pub sung: Vec<f32>,
    heard: Vec<bool>,
    lines: Vec<(LineWindow, bool)>,
    onsets: Vec<Onset>,
    diffs: Vec<f32>,
    easy: bool,
    pub key_shift: f32,
    streak: u32,
    best_streak: u32,
    results: Vec<LineResult>,
}

impl Scorer {
    pub fn new(reference: Vec<f32>, hop: f64, lines: Vec<LineWindow>, easy: bool) -> Self {
        let n = reference.len();
        let onsets = (1..n)
            .filter(|&i| reference[i] > 0.0 && (1..=ONSET_GAP).all(|k| i >= k && reference[i - k] <= 0.0))
            .map(|i| Onset { i, done: false, credit: 0.0 })
            .collect();
        Self {
            sung: vec![0.0; n],
            heard: vec![false; n],
            reference,
            hop,
            lines: lines.into_iter().map(|l| (l, false)).collect(),
            onsets,
            diffs: Vec::new(),
            easy,
            key_shift: 0.0,
            streak: 0,
            best_streak: 0,
            results: Vec::new(),
        }
    }

    pub fn len(&self) -> usize {
        self.reference.len()
    }

    pub fn push(&mut self, t: f64, midi: Option<f32>) {
        let i = (t / self.hop).round();
        if i < 0.0 || i as usize >= self.len() {
            return;
        }
        let i = i as usize;
        self.sung[i] = midi.unwrap_or(0.0);
        if let Some(m) = midi {
            if self.reference[i] > 0.0 {
                let mut d = (m - self.reference[i]) % 12.0;
                if d > 6.0 {
                    d -= 12.0;
                }
                if d < -6.0 {
                    d += 12.0;
                }
                self.diffs.push(d);
                if self.easy && self.diffs.len() % 25 == 0 {
                    let tail = &self.diffs[self.diffs.len().saturating_sub(1500)..];
                    let mut s = tail.to_vec();
                    s.sort_by(|a, b| a.partial_cmp(b).unwrap());
                    self.key_shift = s[s.len() / 2];
                }
            }
        }
    }

    /// Mark playback as having passed [from, to); settle phrase starts and lines behind `to`.
    pub fn advance(&mut self, from: f64, to: f64) -> Vec<Event> {
        let n = self.len();
        let a = ((from / self.hop).round().max(0.0) as usize).min(n);
        let b = ((to / self.hop).round().max(0.0) as usize).min(n);
        if b > a && b - a < 50 {
            self.heard[a..b].iter_mut().for_each(|h| *h = true); // ignore seeks
        }
        for o in &mut self.onsets {
            if o.done || (b as i64) < o.i as i64 + ONSET_WINDOW || !self.heard[o.i] {
                continue;
            }
            o.done = true;
            let mut best = f64::INFINITY;
            for k in -ONSET_WINDOW..=ONSET_WINDOW {
                let j = o.i as i64 + k;
                if j < 0 || j as usize >= n || self.sung[j as usize] <= 0.0 {
                    continue;
                }
                let j = j as usize;
                if j > 0 && self.sung[j - 1] > 0.0 && k > -ONSET_WINDOW {
                    continue;
                }
                best = best.min(k.unsigned_abs() as f64 * self.hop);
            }
            o.credit = if best <= 0.15 { 1.0 } else if best >= 0.4 { 0.0 } else { 1.0 - (best - 0.15) / 0.25 };
        }
        let mut events = Vec::new();
        for idx in 0..self.lines.len() {
            let (ref l, rated) = self.lines[idx];
            if rated || to < l.end + 0.1 {
                continue;
            }
            let (start, end, lyric) = (l.start, l.end, l.lyric);
            self.lines[idx].1 = true;
            if let Some((accuracy, rating)) = self.rate(start, end) {
                self.results.push(LineResult { lyric, accuracy });
                self.streak = if rating >= 2 { self.streak + 1 } else { 0 };
                self.best_streak = self.best_streak.max(self.streak);
                events.push(Event { rating: RATINGS[rating], streak: self.streak });
            }
        }
        events
    }

    fn rate(&self, start: f64, end: f64) -> Option<(f64, usize)> {
        let a = (start / self.hop).floor().max(0.0) as usize;
        let b = ((end / self.hop).ceil().max(0.0) as usize).min(self.len());
        let (mut count, mut credit) = (0usize, 0.0);
        for i in a..b {
            if self.reference[i] <= 0.0 || !self.heard[i] {
                continue;
            }
            count += 1;
            if self.sung[i] > 0.0 {
                credit += pitch_credit(self.sung[i], self.reference[i], self.key_shift);
            }
        }
        if count < 10 {
            return None;
        }
        let acc = credit / count as f64;
        let rating = if acc >= 0.85 { 3 } else if acc >= 0.65 { 2 } else if acc >= 0.4 { 1 } else { 0 };
        Some((acc, rating))
    }

    pub fn result(&self) -> ScoreResult {
        let (mut frames, mut sung, mut credit) = (0usize, 0usize, 0.0);
        for i in 0..self.len() {
            if self.reference[i] <= 0.0 || !self.heard[i] {
                continue;
            }
            frames += 1;
            if self.sung[i] > 0.0 {
                sung += 1;
                credit += pitch_credit(self.sung[i], self.reference[i], self.key_shift);
            }
        }
        let pitch = if frames > 0 { credit / frames as f64 } else { 0.0 };
        let coverage = if frames > 0 { sung as f64 / frames as f64 } else { 0.0 };
        let done: Vec<&Onset> = self.onsets.iter().filter(|o| o.done).collect();
        let timing = if done.is_empty() { coverage } else { done.iter().map(|o| o.credit).sum::<f64>() / done.len() as f64 };
        let score = (100.0 * (W_PITCH * pitch + W_TIMING * timing + W_COVER * coverage)).round() as u32;
        let mut lines = self.results.clone();
        lines.sort_by(|a, b| b.accuracy.partial_cmp(&a.accuracy).unwrap());
        ScoreResult {
            score,
            grade: grade(score),
            pitch,
            timing,
            coverage,
            frames,
            key_shift: if self.easy { self.key_shift.round() as i32 } else { 0 },
            best_streak: self.best_streak,
            best_line: lines.first().cloned(),
            worst_line: if lines.len() > 1 { lines.last().cloned() } else { None },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn song() -> (Vec<f32>, Vec<LineWindow>) {
        let mut r = vec![0.0f32; 500];
        r[50..150].iter_mut().for_each(|v| *v = 60.0);
        r[250..400].iter_mut().for_each(|v| *v = 64.0);
        let lines = vec![
            LineWindow { start: 1.0, end: 3.0, lyric: 0 },
            LineWindow { start: 5.0, end: 8.0, lyric: 1 },
        ];
        (r, lines)
    }

    fn sing(s: &mut Scorer, f: impl Fn(usize) -> Option<f32>) -> Vec<Event> {
        let mut prev = 0.0;
        let mut ev = Vec::new();
        for i in 0..500 {
            let t = i as f64 * 0.02;
            s.push(t, f(i));
            ev.extend(s.advance(prev, t + 0.02));
            prev = t + 0.02;
        }
        ev.extend(s.advance(prev, 11.0));
        ev
    }

    #[test]
    fn perfect_and_silent() {
        let (r, lines) = song();
        let mut s = Scorer::new(r.clone(), 0.02, lines.clone(), false);
        let ev = sing(&mut s, |i| (r[i] > 0.0).then(|| r[i] - 12.0));
        assert_eq!(s.result().score, 100);
        assert_eq!(ev.iter().map(|e| e.rating).collect::<Vec<_>>(), vec!["Perfect", "Perfect"]);
        let mut q = Scorer::new(r.clone(), 0.02, lines, false);
        sing(&mut q, |_| None);
        assert_eq!(q.result().score, 0);
    }

    #[test]
    fn late_and_easy_mode() {
        let (r, lines) = song();
        let mut late = Scorer::new(r.clone(), 0.02, lines.clone(), false);
        sing(&mut late, |i| (i >= 15 && r[i - 15] > 0.0).then(|| r[i - 15]));
        assert!(late.result().timing < 0.5);
        let mut hard = Scorer::new(r.clone(), 0.02, lines.clone(), false);
        sing(&mut hard, |i| (r[i] > 0.0).then(|| r[i] + 4.0));
        let mut easy = Scorer::new(r.clone(), 0.02, lines, true);
        sing(&mut easy, |i| (r[i] > 0.0).then(|| r[i] + 4.0));
        assert!(hard.result().score < 40);
        assert!(easy.result().score > 90, "{}", easy.result().score);
    }

    #[test]
    fn credit_and_grades() {
        assert_eq!(pitch_credit(48.0, 60.0, 0.0), 1.0);
        assert_eq!(pitch_credit(61.0, 60.0, 0.0), 0.0);
        assert!((pitch_credit(60.75, 60.0, 0.0) - 0.5).abs() < 1e-6);
        assert_eq!(grade(79), "B");
    }
}
