//! Scoring. Mirrors web/js/score.js:
//!   Pitch    65%  close enough to the reference = full credit, fading to none further off; any
//!                 octave counts, and Easy forgives singing the whole song in another key.
//!   Timing   20%  phrase starts close to the original = full credit, fading to none later.
//!   How close is "close" depends on the difficulty level (LEVELS).
//!   Coverage 15%  share of the sung part where you were singing at all.
//! Karaoke tracks have no lead vocal to take a melody from: they are scored without pitch
//! (`Scorer::pitchless`), on Coverage 65% and Timing 35%.
//! Only parts of the song you played through are scored; pauses never count.

const W_PITCH: f64 = 0.65;
const W_TIMING: f64 = 0.2;
const W_COVER: f64 = 0.15;
const NO_PITCH: [f64; 3] = [0.0, 0.35, 0.65];
/// Singing this share of a lyric line counts as covering it all, when the reference is whole
/// lines rather than a melody (breaths and gaps inside lines).
const LINE_SINGING: f64 = 0.7;
const ONSET_GAP: usize = 8;
const ONSET_WINDOW: i64 = 20;

pub const RATINGS: [&str; 4] = ["Miss", "Good", "Great", "Perfect"];

/// Pitch: full credit within `full` semitones, none beyond `zero`. Timing: full credit for phrase
/// starts within `on_full` seconds, none beyond `on_zero`.
#[derive(Debug, PartialEq)]
pub struct Level {
    pub key: &'static str,
    pub name: &'static str,
    pub full: f64,
    pub zero: f64,
    pub on_full: f64,
    pub on_zero: f64,
    pub any_key: bool,
    pub hint: &'static str,
}

pub const LEVELS: [Level; 4] = [
    Level { key: "easy", name: "Easy", full: 1.0, zero: 2.0, on_full: 0.25, on_zero: 0.6, any_key: true,
        hint: "Within a semitone counts as spot on, relaxed timing, and you can sing in any key." },
    Level { key: "medium", name: "Medium", full: 0.5, zero: 1.0, on_full: 0.15, on_zero: 0.4, any_key: false,
        hint: "Within half a semitone counts as spot on." },
    Level { key: "hard", name: "Hard", full: 0.3, zero: 0.7, on_full: 0.1, on_zero: 0.3, any_key: false,
        hint: "Within a third of a semitone, and phrases must start on time." },
    Level { key: "expert", name: "Expert", full: 0.15, zero: 0.4, on_full: 0.06, on_zero: 0.2, any_key: false,
        hint: "Pitch-perfect: within a sixth of a semitone, with very tight timing." },
];

pub fn level(key: &str) -> &'static Level {
    LEVELS.iter().find(|l| l.key == key).unwrap_or(&LEVELS[1])
}

pub fn pitch_credit(sung: f32, reference: f32, key_shift: f32, level: &Level) -> f64 {
    let mut d = (sung - key_shift - reference) % 12.0;
    if d > 6.0 {
        d -= 12.0;
    }
    if d < -6.0 {
        d += 12.0;
    }
    let d = d.abs() as f64;
    if d <= level.full {
        1.0
    } else if d >= level.zero {
        0.0
    } else {
        (level.zero - d) / (level.zero - level.full)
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
    /// None when scored without pitch (karaoke tracks).
    pub pitch: Option<f64>,
    /// Weights of pitch, timing and coverage.
    pub weights: [f64; 3],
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
    pub level: &'static Level,
    pub key_shift: f32,
    pitched: bool,
    streak: u32,
    best_streak: u32,
    results: Vec<LineResult>,
}

impl Scorer {
    pub fn new(reference: Vec<f32>, hop: f64, lines: Vec<LineWindow>, level: &'static Level) -> Self {
        let easy = level.any_key;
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
            level,
            key_shift: 0.0,
            pitched: true,
            streak: 0,
            best_streak: 0,
            results: Vec::new(),
        }
    }

    /// Scoring without a melody: the reference is "singing" during every lyric line.
    pub fn pitchless(lines: Vec<LineWindow>, duration: f64, level: &'static Level) -> Self {
        let hop = 0.02;
        let mut reference = vec![0.0f32; (duration / hop).ceil() as usize + 1];
        let n = reference.len();
        for l in &lines {
            let a = ((l.start / hop).floor().max(0.0) as usize).min(n);
            let b = ((l.end / hop).ceil().max(0.0) as usize).min(n);
            reference[a..b.max(a)].iter_mut().for_each(|v| *v = 1.0);
        }
        let mut s = Self::new(reference, hop, lines, level);
        s.pitched = false;
        s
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
        if let Some(m) = midi.filter(|_| self.pitched) {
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
            let (f, z) = (self.level.on_full, self.level.on_zero);
            o.credit = if best <= f { 1.0 } else if best >= z { 0.0 } else { (z - best) / (z - f) };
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
        let (mut count, mut credit, mut sung) = (0usize, 0.0, 0usize);
        for i in a..b {
            if self.reference[i] <= 0.0 || !self.heard[i] {
                continue;
            }
            count += 1;
            if self.sung[i] > 0.0 {
                sung += 1;
                credit += pitch_credit(self.sung[i], self.reference[i], self.key_shift, self.level);
            }
        }
        if count < 10 {
            return None;
        }
        let acc = if self.pitched { credit / count as f64 } else { (sung as f64 / count as f64 / LINE_SINGING).min(1.0) };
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
                credit += pitch_credit(self.sung[i], self.reference[i], self.key_shift, self.level);
            }
        }
        let pitch = if frames > 0 { credit / frames as f64 } else { 0.0 };
        let mut coverage = if frames > 0 { sung as f64 / frames as f64 } else { 0.0 };
        if !self.pitched {
            coverage = (coverage / LINE_SINGING).min(1.0);
        }
        let done: Vec<&Onset> = self.onsets.iter().filter(|o| o.done).collect();
        let timing = if done.is_empty() { coverage } else { done.iter().map(|o| o.credit).sum::<f64>() / done.len() as f64 };
        let weights = if self.pitched { [W_PITCH, W_TIMING, W_COVER] } else { NO_PITCH };
        let score = (100.0 * (weights[0] * pitch + weights[1] * timing + weights[2] * coverage)).round() as u32;
        let mut lines = self.results.clone();
        lines.sort_by(|a, b| b.accuracy.partial_cmp(&a.accuracy).unwrap());
        ScoreResult {
            score,
            grade: grade(score),
            pitch: self.pitched.then_some(pitch),
            weights,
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
        let mut s = Scorer::new(r.clone(), 0.02, lines.clone(), level("medium"));
        let ev = sing(&mut s, |i| (r[i] > 0.0).then(|| r[i] - 12.0));
        assert_eq!(s.result().score, 100);
        assert_eq!(ev.iter().map(|e| e.rating).collect::<Vec<_>>(), vec!["Perfect", "Perfect"]);
        let mut q = Scorer::new(r.clone(), 0.02, lines, level("medium"));
        sing(&mut q, |_| None);
        assert_eq!(q.result().score, 0);
    }

    #[test]
    fn late_and_easy_mode() {
        let (r, lines) = song();
        let mut late = Scorer::new(r.clone(), 0.02, lines.clone(), level("medium"));
        sing(&mut late, |i| (i >= 15 && r[i - 15] > 0.0).then(|| r[i - 15]));
        assert!(late.result().timing < 0.5);
        let mut hard = Scorer::new(r.clone(), 0.02, lines.clone(), level("medium"));
        sing(&mut hard, |i| (r[i] > 0.0).then(|| r[i] + 4.0));
        let mut easy = Scorer::new(r.clone(), 0.02, lines, level("easy"));
        sing(&mut easy, |i| (r[i] > 0.0).then(|| r[i] + 4.0));
        assert!(hard.result().score < 40);
        assert!(easy.result().score > 90, "{}", easy.result().score);
    }

    #[test]
    fn credit_and_grades() {
        let m = level("medium");
        assert_eq!(pitch_credit(48.0, 60.0, 0.0, m), 1.0);
        assert_eq!(pitch_credit(61.0, 60.0, 0.0, m), 0.0);
        assert!((pitch_credit(60.75, 60.0, 0.0, m) - 0.5).abs() < 1e-6);
        assert_eq!(pitch_credit(60.8, 60.0, 0.0, level("easy")), 1.0);
        assert_eq!(pitch_credit(60.8, 60.0, 0.0, level("expert")), 0.0);
        assert_eq!(level("nonsense").key, "medium");
        assert_eq!(grade(79), "B");
    }

    #[test]
    fn pitchless_scores_singing_the_lines() {
        let lines = vec![LineWindow { start: 1.0, end: 3.0, lyric: 0 }, LineWindow { start: 4.0, end: 6.0, lyric: 1 }];
        let mut s = Scorer::pitchless(lines.clone(), 8.0, level("medium"));
        let mut t = 0.0;
        while t < 8.0 {
            let singing = lines.iter().any(|l| t >= l.start && t < l.start + (l.end - l.start) * 0.8);
            s.push(t, singing.then_some(40.0 + (t * 7.0) as f32 % 30.0)); // any pitch
            t += 0.02;
        }
        let mut t = 0.0;
        while t < 8.5 {
            s.advance(t, t + 0.1);
            t += 0.1;
        }
        let r = s.result();
        assert!(r.pitch.is_none());
        assert_eq!(r.weights, [0.0, 0.35, 0.65]);
        assert!(r.score >= 95, "score {}", r.score);
    }
}
