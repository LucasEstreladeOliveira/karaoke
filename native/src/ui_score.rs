//! Scoring in the sing view: reference melody, live pitch from the mic, pitch lane, per-line
//! ratings, score card, and the "Mic & score" panel with the two audio setups.

use crate::app::{KaraokeApp, Nav, SingState};
use crate::audio::{self, Mode, Second};
use crate::duet;
use crate::lrc;
use crate::pitch::{self, Melody, NEEDED, RATE};
use crate::score::{LEVELS, LineWindow, ScoreResult, Scorer, level, pitch_credit};
use egui::{Align2, Color32, CornerRadius, Pos2, Rect, RichText, pos2, vec2};
use std::sync::atomic::AtomicU32;
use std::sync::mpsc::channel;
use std::time::Instant;

const LANE_PAST: f64 = 2.5;
const LANE_FUTURE: f64 = 4.0;

// Score reveal timeline, in seconds after the song ends.
const BARS_AT: f32 = 1.5;
const BAR: f32 = 0.65;
const GAP: f32 = 0.28;
const DONE_AT: f32 = BARS_AT + 3.0 * (BAR + GAP) + 2.6;
/// Width of one singer's part of the score card.
const SIDE: f32 = 400.0;
const CHEERS: [(&str, &str); 5] =
    [("S", "Superstar!"), ("A", "Amazing!"), ("B", "Great singing!"), ("C", "Nice effort!"), ("D", "Keep practising!")];

/// This many readings in a row with the same sound on both channels: it is one mic.
const ONE_MIC_READS: u32 = 40;

/// One singer being scored.
pub struct Voice {
    /// 0 or 1: which mic, and which singer in a duet.
    pub k: usize,
    pub lines: Vec<LineWindow>,
    pub notes: Vec<pitch::Note>,
    pub center: f32,
    pub scorer: Option<Scorer>,
    last_t: Option<f64>,
    /// The mic picked up a voice at least once.
    heard: bool,
}

/// What one mic hears.
#[derive(Default)]
pub struct Ear {
    buf: Vec<f32>,
    pub level: f32,
    last: Option<Instant>,
}

/// Are these two channels really one mic? Many USB mics send the same sound on both. None when too
/// quiet to tell. One silent channel is no sign: the other singer may have their mic muted.
fn one_mic(left: &[f32], right: &[f32]) -> Option<bool> {
    let peak = left.iter().chain(right).fold(0.0f32, |m, v| m.max(v.abs()));
    let diff = left.iter().zip(right).fold(0.0f32, |m, (a, b)| m.max((a - b).abs()));
    (peak >= 0.005).then_some(diff < peak * 0.001)
}

/// One singer's half of the score card.
pub struct Side {
    k: usize,
    result: ScoreResult,
    /// The best score to show under this one; None if this one is the new best.
    best: Option<u64>,
    roll_value: u32,
}

pub struct Card {
    /// One singer, or two in a duet.
    sides: Vec<Side>,
    duet: bool,
    /// Why a duet singer has no score.
    missing: Option<String>,
    new_best: bool,
    pub rough: bool,
    pub shown: Instant,
    pub skipped: bool,
    roll_next: f32,
    seed: u32,
}

impl Card {
    fn new(sides: Vec<Side>, duet: bool, missing: Option<String>, new_best: bool, rough: bool) -> Self {
        let seed = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(1, |d| d.subsec_nanos() | 1);
        Self { sides, duet, missing, new_best, rough, shown: Instant::now(), skipped: false, roll_next: 0.0, seed }
    }
    fn elapsed(&self) -> f32 {
        if self.skipped { DONE_AT + 10.0 } else { self.shown.elapsed().as_secs_f32() }
    }
    /// The reveal is still building up (keys and clicks skip it).
    pub fn revealing(&self) -> bool {
        self.elapsed() < DONE_AT
    }
    fn rand(&mut self) -> f32 {
        self.seed ^= self.seed << 13;
        self.seed ^= self.seed >> 17;
        self.seed ^= self.seed << 5;
        (self.seed % 10_000) as f32 / 10_000.0
    }
}

fn ease_back(x: f32) -> f32 {
    let c = 1.70158;
    1.0 + (c + 1.0) * (x - 1.0).powi(3) + c * (x - 1.0).powi(2)
}

impl Ear {
    /// The latest `need` samples (fewer just after the mic opens).
    fn tail(&self, need: usize) -> &[f32] {
        &self.buf[self.buf.len().saturating_sub(need)..]
    }
}

impl SingState {
    /// The first voice with something to sing; its level holds for both.
    pub fn scorer(&self) -> Option<&Scorer> {
        self.voices.iter().find_map(|v| v.scorer.as_ref())
    }
}

fn hash01(mut x: u32) -> f32 {
    x = x.wrapping_mul(0x9E37_79B1) ^ (x >> 15);
    x = x.wrapping_mul(0x85EB_CA77) ^ (x >> 13);
    (x % 10_000) as f32 / 10_000.0
}

fn rotate(c: Pos2, p: Pos2, a: f32) -> Pos2 {
    let (s, co) = a.sin_cos();
    let d = p - c;
    c + vec2(d.x * co - d.y * s, d.x * s + d.y * co)
}

impl KaraokeApp {
    /// Apply the setup's monitoring rule to the engine.
    pub fn apply_monitor(&self) {
        self.engine
            .set_mic_monitor(self.settings.setup != "home" && self.settings.mic_monitor);
    }

    /// Load melody.json, or extract the melody once in the background.
    pub fn prepare_melody(&mut self, s: &mut SingState) {
        // A karaoke track has no singer: its melody comes from the original recording, found by the
        // web server (melody.json). Without it, score without pitch.
        if s.song.is_karaoke() {
            let file = self.lib.dir(&s.song.id).join("melody.json");
            if let Some(m) = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Melody>(&t).ok()) {
                self.use_melody(s, m);
                return;
            }
            self.reset_score(s);
            s.melody_note = if s.scorer().is_some() {
                "Karaoke track without its melody yet (the web app finds it), so the score is your timing and singing every line.".into()
            } else {
                "Karaoke track: scoring needs synced lyrics.".into()
            };
            return;
        }
        let file = self.lib.dir(&s.song.id).join("melody.json");
        let want_stems = self.engine.mode() == Some(Mode::Stems);
        if let Some(m) = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Melody>(&t).ok()) {
            if (m.source == "stems" || !want_stems) && (m.algo >= pitch::MELODY_ALGO || m.source == "stems") {
                self.use_melody(s, m);
                return;
            }
        }
        let (src, source) = match self.lib.stem_paths(&s.song) {
            Some((_, vocals)) if want_stems => (vocals, "stems"),
            _ => (self.lib.original_path(&s.song), "mix"),
        };
        s.melody_note = "Preparing scoring: finding the melody…".into();
        let (tx, rx) = channel();
        std::thread::spawn(move || {
            let r = audio::decode(&src, RATE, &AtomicU32::new(0)).map(|st| {
                let mono: Vec<f32> = st.chunks_exact(2).map(|f| 0.5 * (f[0] + f[1])).collect();
                let m = pitch::extract_melody(&mono, source);
                if let Ok(json) = serde_json::to_string(&m) {
                    let _ = std::fs::write(&file, json);
                }
                m
            });
            let _ = tx.send(r);
        });
        s.melody_rx = Some(rx);
    }

    fn use_melody(&mut self, s: &mut SingState, m: Melody) {
        let source = m.source.clone();
        s.melody = Some(m);
        self.reset_score(s);
        s.melody_note = if s.voices.iter().all(|v| v.notes.is_empty()) {
            "No singing found in this song, so there is nothing to score.".into()
        } else if source == "mix" {
            "Scores are rough for this song: the melody was guessed from the full mix. Split it with Demucs for accurate scoring.".into()
        } else if source == "split" {
            "Scores are approximate: the melody comes from vocals estimated without Demucs.".into()
        } else {
            String::new()
        };
    }

    /// Open the mic, or both mics for a duet. Without a second mic, duets turn off with a note.
    pub fn open_mic(&mut self) -> bool {
        self.duet_note = None;
        let st = &self.settings;
        let second = st.duet.then(|| st.mic_second.as_deref().map_or(Second::RightChannel, Second::Device));
        match self.engine.mic_enable(st.mic_device.as_deref(), second) {
            Ok(note) => {
                if let Some(n) = note {
                    self.duet_off(n);
                }
                true
            }
            Err(e) => {
                self.toast_err(format!("Microphone: {e}"));
                false
            }
        }
    }

    fn duet_off(&mut self, note: String) {
        self.settings.duet = false;
        self.settings.save();
        self.toast(note.clone());
        self.duet_note = Some(note);
    }

    /// The second mic is gone, or never was one: carry on with the first.
    fn lose_second_mic(&mut self, s: &mut SingState, note: &str) {
        self.settings.duet = false;
        self.open_mic();
        self.duet_off(note.to_string());
        self.reset_score(s);
    }

    /// Build the reference for this session: the melody limited to where lyrics are sung (in
    /// audio time, so it follows the lyric offset), the lane's note bars, and a fresh scorer. In a
    /// duet each singer gets their own, from their own lines and the shared ones.
    pub fn reset_score(&self, s: &mut SingState) {
        s.voices.clear();
        s.same_mic = 0;
        // Who sings which line, when two mics are on: the song's marks, or a quick split.
        s.parts = None;
        if self.engine.duet() && s.lyrics.synced && s.lyrics.lines.iter().any(|l| !l.text.is_empty()) {
            let saved = s.song.extra.get("duet").and_then(|v| v.as_str());
            let all = lrc::parse(&self.lib.lyrics(&s.song.id), true).lines;
            let marks = duet::marks_for(saved, &s.lyrics.lines, &all);
            s.marked = marks.is_some();
            s.parts = Some(marks.unwrap_or_else(|| duet::quick_split(&s.lyrics.lines)));
        }
        let pitchless = s.song.is_karaoke() && s.melody.is_none();
        if s.melody.is_none() && !pitchless {
            return;
        }
        let off = s.song.offset;
        let lines: Vec<LineWindow> = if s.lyrics.synced {
            s.lyrics
                .lines
                .iter()
                .enumerate()
                .filter(|(_, l)| !l.text.is_empty())
                .map(|(i, l)| LineWindow {
                    start: l.time.unwrap_or(0.0) - off,
                    end: lrc::line_end(&s.lyrics.lines, i) - off,
                    lyric: i,
                })
                .collect()
        } else {
            Vec::new()
        };
        let singers = if s.parts.is_some() { 2 } else { 1 };
        s.voices = (0..singers).map(|k| self.make_voice(k, &lines, s)).collect();
    }

    fn make_voice(&self, k: usize, all: &[LineWindow], s: &SingState) -> Voice {
        let lines: Vec<LineWindow> = match &s.parts {
            Some(m) => all.iter().filter(|l| m[l.lyric].is_some_and(|p| p.sung_by(k))).cloned().collect(),
            None => all.to_vec(),
        };
        let mut v = Voice { k, lines, notes: Vec::new(), center: 60.0, scorer: None, last_t: None, heard: false };
        let level = level(&self.settings.level);
        let Some(m) = s.melody.as_ref() else {
            if !v.lines.is_empty() {
                v.scorer = Some(Scorer::pitchless(v.lines.clone(), self.engine.duration(), level));
            }
            return v;
        };
        let reference = match &s.parts {
            Some(marks) => duet::part_melody(&m.f0, m.hop, all, marks, k),
            None => pitch::gate_melody(&m.f0, m.hop, &all.iter().map(|l| (l.start, l.end)).collect::<Vec<_>>()),
        };
        v.notes = pitch::notes_from_melody(&reference, m.hop);
        let mut n: Vec<i32> = v.notes.iter().map(|n| n.note).collect();
        n.sort();
        v.center = n.get(n.len() / 2).copied().unwrap_or(60) as f32;
        if !v.notes.is_empty() {
            v.scorer = Some(Scorer::new(reference, m.hop, v.lines.clone(), level));
        }
        v
    }

    pub fn scoring_active(&self, s: &SingState) -> bool {
        self.engine.mic_active() && self.settings.scoring && s.scorer().is_some()
    }

    /// The name of duet singer k, never empty.
    pub fn duet_name(&self, k: usize) -> String {
        let n = self.settings.duet_names[k].trim();
        if n.is_empty() { format!("Singer {}", k + 1) } else { n.to_string() }
    }

    fn score_delay(&self, k: usize) -> f64 {
        self.engine.input_latency(k) + (NEEDED as f64 / 2.0) / RATE as f64 + self.settings.delay_ms as f64 / 1000.0
    }

    /// Once per frame: melody arrival, mic level, pitch, scoring.
    pub fn tick_score(&mut self, s: &mut SingState) {
        if let Some(rx) = &s.melody_rx {
            if let Ok(r) = rx.try_recv() {
                s.melody_rx = None;
                match r {
                    Ok(m) => self.use_melody(s, m),
                    Err(e) => s.melody_note = format!("Scoring unavailable: {e}"),
                }
            }
        }
        let rate = self.engine.rate;
        let need = ((NEEDED + 16) as f64 * rate as f64 / RATE as f64).ceil() as usize;
        let mics = if self.engine.duet() { 2 } else { 1 };
        let had = [s.ears[0].buf.len(), s.ears[1].buf.len()];
        let [a, b] = &mut s.ears;
        self.engine.drain_mics([&mut a.buf, &mut b.buf]);
        for (k, ear) in s.ears.iter_mut().enumerate() {
            if k >= mics {
                *ear = Ear::default();
                continue;
            }
            if ear.buf.len() > had[k] || ear.last.is_none() {
                ear.last = Some(Instant::now());
            }
            if ear.buf.len() > need * 2 {
                ear.buf.drain(..ear.buf.len() - need * 2);
            }
            let tail = ear.tail(need);
            let rms = if tail.is_empty() { 0.0 } else { (tail.iter().map(|v| v * v).sum::<f32>() / tail.len() as f32).sqrt() };
            ear.level = ear.level * 0.8 + (rms * 6.0).min(1.0) * 0.2;
        }
        if mics == 2 {
            // An unplugged mic says so, or just goes quiet for good while the other still sends.
            let silent = |k: usize| s.ears[k].last.is_some_and(|t: Instant| t.elapsed().as_secs_f32() > 2.0);
            if self.engine.second_mic_lost() || (silent(1) && !silent(0)) {
                self.lose_second_mic(s, "Duet is off: the second mic was unplugged.");
                return;
            }
            if self.engine.duet_split() {
                if let Some(one) = one_mic(s.ears[0].tail(need), s.ears[1].tail(need)) {
                    s.same_mic = if one { s.same_mic + 1 } else { 0 };
                }
                if s.same_mic >= ONE_MIC_READS {
                    self.lose_second_mic(s, "Duet is off: this input sends the same mic on both channels. Choose the second mic's input.");
                    return;
                }
            }
        }

        if !(self.scoring_active(s) && self.engine.is_playing()) {
            s.voices.iter_mut().for_each(|v| v.last_t = None);
            return;
        }
        let position = self.engine.position();
        for v in &mut s.voices {
            let tail = s.ears[v.k].tail(need);
            let Some(scorer) = v.scorer.as_mut().filter(|_| tail.len() >= need) else {
                v.last_t = None;
                continue;
            };
            let x = pitch::resample_to_16k(tail, rate);
            let midi = x.len().checked_sub(NEEDED).and_then(|off| pitch::yin(&x, off, 0.15, 0.006));
            v.heard |= midi.is_some();
            let song_t = position - self.score_delay(v.k);
            scorer.push(song_t, midi);
            if let Some(prev) = v.last_t {
                for ev in scorer.advance(prev, song_t) {
                    s.pops[v.k] = Some((ev.rating, ev.streak, Instant::now()));
                }
            }
            v.last_t = Some(song_t);
        }
    }

    /// The song reached its end: show the card and save the score.
    pub fn finish_score(&mut self, s: &mut SingState) {
        if !self.scoring_active(s) {
            return;
        }
        let dur = self.engine.duration();
        let prev_best = s.song.extra.get("bestScore").and_then(|b| b.get("score")).and_then(|v| v.as_u64());
        let is_duet = s.parts.is_some();
        // Only voices with ~2 s of melody played; a duet partner never heard at all isn't judged.
        let any_heard = s.voices.iter().any(|v| v.heard);
        let mut sides = Vec::new();
        let mut missing = Vec::new();
        for v in &mut s.voices {
            let last = v.last_t.take().unwrap_or(0.0);
            let result = v.scorer.as_mut().map(|sc| {
                sc.advance(last, dur + 1.0);
                sc.result()
            });
            let name = self.duet_name(v.k);
            match result {
                None => missing.push(format!("{name} has no lines in this song.")),
                Some(r) if r.frames < 100 => missing.push(format!("Too little of {name}'s part was played to score it.")),
                Some(_) if is_duet && any_heard && !v.heard => {
                    missing.push(format!("Nothing was heard from {name}'s mic, so there is no score for it."))
                }
                Some(result) => sides.push(Side { k: v.k, result, best: None, roll_value: 0 }),
            }
        }
        // The song keeps the better score of a duet.
        let Some(top) = sides.iter().map(|x| &x.result).max_by_key(|r| r.score) else { return };
        let entry = serde_json::json!({ "score": top.score, "grade": top.grade, "level": self.settings.level, "at": crate::library::now_iso() });
        let is_best = prev_best.is_none_or(|b| top.score as u64 > b);
        let best = prev_best.unwrap_or(0).max(top.score as u64);
        if let Ok(updated) = self.lib.update(&s.song.id, |m| {
            m.extra.insert("lastScore".into(), entry.clone());
            if is_best {
                m.extra.insert("bestScore".into(), entry.clone());
            }
        }) {
            s.song.extra = updated.extra;
        }
        for side in &mut sides {
            side.best = (!is_best || (side.result.score as u64) < best).then_some(best);
        }
        let rough = s.melody.as_ref().is_some_and(|m| m.source != "stems");
        s.card = Some(Card::new(sides, is_duet, (!missing.is_empty()).then(|| missing.join(" ")), is_best, rough));
    }

    // ------------------------------------------------------------ painting

    /// Pitch lane across the top of the stage (a duet has one above the other). Returns where it is,
    /// if it is shown.
    pub fn paint_lane(&self, p: &egui::Painter, rect: Rect, s: &SingState, now: f64) -> Option<Rect> {
        if !(self.scoring_active(s) && self.settings.lane) || s.voices.iter().all(|v| v.notes.is_empty()) {
            return None;
        }
        let t = &self.t;
        let duet = s.voices.len() > 1;
        let lane = Rect::from_min_max(
            pos2(rect.left() + rect.width() * 0.05, rect.top() + 72.0),
            pos2(rect.right() - rect.width() * 0.05, rect.top() + 72.0 + rect.height() * if duet { 0.3 } else { 0.22 }),
        );
        p.rect_filled(lane, CornerRadius::same(16), t.ink.gamma_multiply(0.7));
        for k in (1..5).filter(|_| !duet) {
            let y = lane.top() + lane.height() * k as f32 / 5.0;
            p.hline(lane.x_range(), y, (1.0, Color32::from_white_alpha(22)));
        }
        p.rect_stroke(lane, CornerRadius::same(16), (2.0, Color32::from_white_alpha(45)), egui::StrokeKind::Inside);
        let h = lane.height() / s.voices.len() as f32;
        for (i, v) in s.voices.iter().enumerate() {
            let half = Rect::from_min_size(lane.min + vec2(0.0, i as f32 * h), vec2(lane.width(), h));
            self.paint_voice(p, half, s, v, now);
            if duet {
                let ahead = t.parts[v.k].ahead;
                p.text(half.min + vec2(14.0, 8.0), Align2::LEFT_TOP, self.duet_name(v.k), self.lyric_font(14.0), ahead);
                if i > 0 {
                    p.hline(lane.x_range(), half.top(), (2.0, Color32::from_white_alpha(60)));
                }
            }
        }
        Some(lane)
    }

    fn paint_voice(&self, p: &egui::Painter, lane: Rect, s: &SingState, v: &Voice, now: f64) {
        let t = &self.t;
        let good_color = if s.voices.len() > 1 { t.parts[v.k].ahead } else { t.stage_accent };
        let span = LANE_PAST + LANE_FUTURE;
        let x0 = now - LANE_PAST;
        let x = |time: f64| lane.left() + ((time - x0) / span) as f32 * lane.width();
        let y = |note: f32| lane.center().y - (note - v.center) / 12.0 * (lane.height() / 2.0 - 8.0);
        let clip = p.with_clip_rect(lane.intersect(p.clip_rect()));
        // Lyric lines under their notes, so words and bars line up.
        if s.lyrics.synced {
            let off = s.song.offset;
            for i in v.lines.iter().map(|l| l.lyric) {
                let l = &s.lyrics.lines[i];
                let Some(start) = l.time.map(|t| t - off) else { continue };
                let end = lrc::line_end(&s.lyrics.lines, i) - off;
                if l.text.is_empty() || end < x0 || start > x0 + span {
                    continue;
                }
                let (xa, xb) = (x(start), x(end));
                let words = p.with_clip_rect(Rect::from_min_max(pos2(xa, lane.top()), pos2(xb, lane.bottom())).intersect(lane));
                let c = if start <= now && now < end { 0.75 } else { 0.35 };
                let shown = s.shown.lines.get(i).map_or(l.text.as_str(), |x| x.text.as_str());
                words.text(pos2(xa + 3.0, lane.bottom() - 4.0), Align2::LEFT_BOTTOM, shown, egui::FontId::proportional(12.0), Color32::WHITE.gamma_multiply(c));
            }
        }
        // Reference notes; their thickness shows how close you must sing on this difficulty.
        let lv = v.scorer.as_ref().map_or_else(|| level(&self.settings.level), |sc| sc.level);
        let per_semi = (lane.height() / 2.0 - 8.0) / 12.0;
        let core = (lv.full as f32 * per_semi).max(3.0);
        let halo = (lv.zero as f32 * per_semi).max(core + 1.0);
        for n in &v.notes {
            if n.end < x0 || n.start > x0 + span {
                continue;
            }
            let yy = y(n.note as f32);
            let (xa, xb) = (x(n.start), x(n.end).max(x(n.start) + 4.0));
            clip.rect_filled(Rect::from_min_max(pos2(xa, yy - halo), pos2(xb, yy + halo)), CornerRadius::same(6), Color32::WHITE.gamma_multiply(0.06));
            let alpha = if n.start < now { 0.34 } else { 0.2 };
            clip.rect_filled(Rect::from_min_max(pos2(xa, yy - core), pos2(xb, yy + core)), CornerRadius::same(5), Color32::WHITE.gamma_multiply(alpha));
        }
        if let (Some(sc), Some(m)) = (v.scorer.as_ref(), s.melody.as_ref()) {
            let a = (x0 / m.hop).floor().max(0.0) as usize;
            let b = ((v.last_t.unwrap_or(now) / m.hop).floor().max(0.0) as usize).min(sc.len().saturating_sub(1));
            for i in a..=b.max(a) {
                let midi = sc.sung.get(i).copied().unwrap_or(0.0);
                if midi <= 0.0 {
                    continue;
                }
                let r = sc.reference[i];
                let target = if r > 0.0 { r } else { v.center };
                let mut f = midi - sc.key_shift;
                f -= 12.0 * ((f - target) / 12.0).round();
                let good = r > 0.0 && pitch_credit(midi, r, sc.key_shift, sc.level) >= 0.5;
                let c = if good { good_color } else { Color32::from_rgba_unmultiplied(255, 120, 120, 220) };
                clip.circle_filled(pos2(x(i as f64 * m.hop), y(f)), 3.2, c);
            }
        }
        let px = x(now);
        clip.rect_filled(Rect::from_min_max(pos2(px - 1.0, lane.top() + 6.0), pos2(px + 1.0, lane.bottom() - 6.0)), 0.0, Color32::WHITE.gamma_multiply(0.5));
    }

    pub fn paint_score_overlays(&self, p: &egui::Painter, rect: Rect, lane: Option<Rect>, s: &mut SingState) {
        if !self.scoring_active(s) {
            return;
        }
        // The score itself stays secret until the end; only line ratings pop up.
        let t = &self.t;

        let duet = s.voices.len() > 1;
        for (k, pop) in s.pops.iter_mut().enumerate() {
            let Some((rating, streak, at)) = *pop else { continue };
            let age = at.elapsed().as_secs_f32();
            if age > 1.3 {
                *pop = None;
                continue;
            }
            let alpha = if age < 0.15 { age / 0.15 } else if age > 0.9 { 1.0 - (age - 0.9) / 0.4 } else { 1.0 };
            let color = match rating {
                "Perfect" => t.stage_accent,
                "Great" => t.ok,
                "Good" => Color32::from_rgb(0x8f, 0xb8, 0xff),
                _ => t.err,
            };
            let text = if streak >= 3 { format!("{rating}  ×{streak}") } else { rating.to_string() };
            // In a duet, each singer's rating shows on their own lane, or on their own side.
            let (at, size) = match lane {
                Some(l) if duet => (pos2(l.right() - l.width() * 0.14, l.top() + l.height() * (0.25 + 0.5 * k as f32)), (rect.width() * 0.032).clamp(24.0, 52.0)),
                _ => {
                    let x = if duet { 0.25 + 0.5 * k as f32 } else { 0.5 };
                    (pos2(rect.left() + rect.width() * x, rect.top() + rect.height() * 0.42), (rect.width() * 0.05).clamp(34.0, 84.0))
                }
            };
            self.outlined_text(p, at - vec2(0.0, age * 12.0), &text, size, color, alpha.clamp(0.0, 1.0));
        }
    }

    pub fn score_card(&mut self, ctx: &egui::Context, s: &mut SingState) {
        let Some(card) = s.card.as_mut() else { return };
        let t = self.t.clone();
        let el = card.elapsed();
        let done = el >= DONE_AT;
        // Any click or key during the build-up jumps to the result.
        if !done && ctx.input(|i| i.pointer.any_pressed() || i.events.iter().any(|e| matches!(e, egui::Event::Key { pressed: true, .. }))) {
            card.skipped = true;
        }
        let el = card.elapsed();
        let done = el >= DONE_AT;
        let roll_start = BARS_AT + 3.0 * (BAR + GAP);
        if !done && el >= roll_start && el >= card.roll_next {
            let p = (el - roll_start) / (DONE_AT - roll_start);
            for i in 0..card.sides.len() {
                let rnd = card.rand();
                let v = if p < 0.55 {
                    (rnd * 101.0) as i64
                } else {
                    let spread = (45.0 * (1.0 - p).powf(1.5)).max(2.0);
                    card.sides[i].result.score as i64 + ((rnd * 2.0 - 1.0) * spread).round() as i64
                };
                card.sides[i].roll_value = v.clamp(0, 100) as u32;
            }
            card.roll_next = el + 0.045 + 0.23 * p * p;
        }
        let card = s.card.as_ref().unwrap();
        let r_level = s.scorer().map_or("", |sc| sc.level.name);
        let mut action = None;
        let fade = (el / 0.6).min(1.0);
        egui::Area::new(egui::Id::unique("score-dim"))
            .fixed_pos(pos2(0.0, 0.0))
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                ui.painter().rect_filled(ctx.content_rect(), 0.0, Color32::from_black_alpha((180.0 * fade) as u8));
            });
        let width = if card.duet { 2.0 * SIDE + 40.0 } else { SIDE };
        let card_rect = egui::Area::new(egui::Id::unique("score-card"))
            .anchor(Align2::CENTER_CENTER, [0.0, 0.0])
            .order(egui::Order::Tooltip)
            .show(ctx, |ui| {
                egui::Frame::new()
                    .fill(t.panel)
                    .stroke((1.0, t.line))
                    .corner_radius(18)
                    .inner_margin(egui::Margin::symmetric(28, 24))
                    .show(ui, |ui| {
                        ui.set_width(width);
                        ui.vertical_centered(|ui| {
                            ui.label(RichText::new(format!("{} · {}", s.song.title, r_level)).color(t.muted));
                        });
                        if card.duet {
                            if !done {
                                ui.vertical_centered(|ui| ui.label(RichText::new(format!("And your scores are{}", dots(el))).size(20.0).color(t.text)));
                            }
                            ui.horizontal_top(|ui| {
                                ui.spacing_mut().item_spacing.x = 40.0;
                                for k in 0..2 {
                                    ui.vertical(|ui| {
                                        ui.spacing_mut().item_spacing.x = 8.0;
                                        ui.set_width(SIDE);
                                        ui.vertical_centered(|ui| {
                                            // The light tint is for dark panels; on a light one use the full colour.
                                            let c = if t.panel.r() > 128 { t.parts[k].sung } else { t.parts[k].ahead };
                                            ui.label(RichText::new(self.duet_name(k)).font(self.lyric_font(22.0)).color(c));
                                        });
                                        if let Some(side) = card.sides.iter().find(|x| x.k == k) {
                                            self.score_side(ui, s, card, side, el);
                                        }
                                    });
                                }
                            });
                        } else {
                            self.score_side(ui, s, card, &card.sides[0], el);
                        }
                        visible_ui(ui, done, |ui| {
                            let muted = t.muted.gamma_multiply(after(el, 0.7));
                            if let Some(m) = &card.missing {
                                ui.label(RichText::new(m).color(muted));
                            }
                            if card.rough {
                                ui.label(RichText::new("Approximate score: this song has not been split with Demucs yet.").size(12.0).color(muted));
                            }
                            ui.add_space(12.0);
                            ui.horizontal(|ui| {
                                if ui.add(egui::Button::new(RichText::new("Sing again").strong().color(t.accent_ink)).fill(t.accent)).clicked() {
                                    action = Some("again");
                                }
                                if ui.button("Library").clicked() {
                                    action = Some("library");
                                }
                                if ui.button("Close").clicked() {
                                    action = Some("close");
                                }
                            });
                        });
                    });
            })
            .response
            .rect;
        // Confetti for great results, bursting from the score.
        if done && !card.skipped && (card.new_best || card.sides.iter().any(|x| x.result.score >= 80)) && el - DONE_AT < 3.0 {
            let age = el - DONE_AT;
            let p = ctx.layer_painter(egui::LayerId::new(egui::Order::Tooltip, egui::Id::unique("confetti")));
            let screen = ctx.content_rect();
            let origin = pos2(card_rect.center().x, card_rect.top() + 120.0);
            let colors = [t.accent, t.ok, t.err, Color32::from_rgb(0x8f, 0xb8, 0xff), Color32::WHITE, Color32::from_rgb(0xc7, 0x92, 0xea)];
            let alpha = 1.0 - ((age - 2.2) / 0.8).clamp(0.0, 1.0);
            for i in 0..160u32 {
                let h = |k: u32| hash01(i * 7 + k);
                let v = vec2((h(1) - 0.5) * screen.width() * 1.3, -(h(2) * 1.4 + 0.5) * screen.height());
                let g = screen.height() * 2.2;
                let pos = origin + vec2((h(3) - 0.5) * 80.0, 0.0) + v * age * (1.0 - 0.35 * age.min(2.0) / 2.0) + vec2(0.0, 0.5 * g * age * age);
                let size = 5.0 + 6.0 * h(4);
                let ang = h(5) * 6.28 + age * (h(6) - 0.5) * 14.0;
                let pts: Vec<Pos2> = [(-1.0, -0.5), (1.0, -0.5), (1.0, 0.5), (-1.0, 0.5)]
                    .iter()
                    .map(|(x, y)| rotate(pos, pos + vec2(x * size / 2.0, y * size / 2.0), ang))
                    .collect();
                let c = colors[(h(7) * colors.len() as f32) as usize % colors.len()];
                p.add(egui::Shape::convex_polygon(pts, c.gamma_multiply(alpha), egui::Stroke::NONE));
            }
        }
        match action {
            Some("again") => {
                s.card = None;
                self.reset_score(s);
                self.engine.seek(0.0);
                self.engine.play();
            }
            Some("library") => self.nav = Some(Nav::Library),
            Some("close") => s.card = None,
            _ => {}
        }
    }

    /// One singer's number, grade, bars and lines on the score card.
    fn score_side(&self, ui: &mut egui::Ui, s: &SingState, card: &Card, side: &Side, el: f32) {
        let t = &self.t;
        let r = &side.result;
        let done = el >= DONE_AT;
        let lyric = |l: &Option<crate::score::LineResult>| {
            l.as_ref().and_then(|x| s.shown.lines.get(x.lyric)).map(|l| l.text.clone()).unwrap_or_default()
        };
        let (best_line, worst_line) = (lyric(&r.best_line), lyric(&r.worst_line));
        // The big row is painted by hand so the stamp and landing can scale freely.
        let (row, _) = ui.allocate_exact_size(egui::vec2(SIDE, 112.0), egui::Sense::hover());
        let p = ui.painter();
        if !done && el < BARS_AT + 3.0 * (BAR + GAP) {
            if !card.duet {
                p.text(row.center(), Align2::CENTER_CENTER, format!("And your score is{}", dots(el)), egui::FontId::proportional(24.0), t.text);
            }
        } else if !done {
            let jitter = vec2(((el * 97.0).sin() * 1.5) as f32, ((el * 71.0).cos() * 1.5) as f32);
            self.outlined_text(p, row.center() + jitter, &side.roll_value.to_string(), 84.0, t.muted, 1.0);
        } else {
            let land = 1.0 + 0.6 * (1.0 - ease_back(((el - DONE_AT) / 0.5).min(1.0)));
            let k = ((el - DONE_AT - 0.1) / 0.45).clamp(0.0, 1.0);
            let (gbg, gfg) = if matches!(r.grade, "S" | "A") { (t.accent, t.accent_ink) } else { (t.panel2, t.text) };
            if k > 0.0 {
                let gs = 1.0 + 2.0 * (1.0 - ease_back(k));
                let wobble = if r.grade == "D" { (el * 14.0).sin() * 0.2 * (1.0 - k) } else { -0.3 * (1.0 - k) };
                let c = pos2(row.center().x - 70.0, row.center().y);
                let half = 32.0 * gs;
                let box_pts: Vec<Pos2> = [(-1.0, -1.0), (1.0, -1.0), (1.0, 1.0), (-1.0, 1.0)]
                    .iter()
                    .map(|(x, y)| rotate(c, c + vec2(x * half, y * half), wobble))
                    .collect();
                let a = k.min(1.0);
                p.add(egui::Shape::convex_polygon(box_pts, gbg.gamma_multiply(a), egui::Stroke::NONE));
                p.text(c, Align2::CENTER_CENTER, r.grade, egui::FontId::proportional(36.0 * gs), gfg.gamma_multiply(a));
            }
            self.outlined_text(p, pos2(row.center().x + 44.0, row.center().y), &r.score.to_string(), 84.0 * land, Color32::WHITE, 1.0);
        }
        let a = after(el, 0.35);
        ui.vertical_centered(|ui| {
            visible_ui(ui, done, |ui| {
                let cheer = CHEERS.iter().find(|(g, _)| *g == r.grade).map(|(_, c)| *c).unwrap_or("");
                let cc = if matches!(r.grade, "S" | "A") { t.accent } else { t.text };
                ui.label(RichText::new(cheer).font(self.lyric_font(22.0)).color(cc.gamma_multiply(a)));
                match side.best {
                    Some(b) => ui.label(RichText::new(format!("Best {b}")).color(t.muted.gamma_multiply(a))),
                    _ => {
                        let glow = 0.75 + 0.25 * (el * 3.0).sin().abs();
                        ui.label(RichText::new("New best!").strong().color(t.accent.gamma_multiply(a * glow)))
                    }
                };
            });
        });
        ui.add_space(10.0);
        let pct = |w: f64| format!("{:.0}%", w * 100.0);
        let mut bars = Vec::new();
        if let Some(p) = r.pitch {
            bars.push(("Pitch", pct(r.weights[0]), p));
        }
        bars.push(("Timing", pct(r.weights[1]), r.timing));
        bars.push(("Coverage", pct(r.weights[2]), r.coverage));
        for (i, (label, w, v)) in bars.into_iter().enumerate() {
            let start = BARS_AT + i as f32 * (BAR + GAP);
            let k = if done { 1.0 } else { ((el - start) / BAR).clamp(0.0, 1.0) };
            let shown = v as f32 * (1.0 - (1.0 - k).powi(3));
            visible_ui(ui, done || el >= start, |ui| {
                ui.horizontal(|ui| {
                    ui.add_sized([110.0, 20.0], egui::Label::new(RichText::new(format!("{label} {w}"))));
                    ui.add(egui::ProgressBar::new(shown).desired_width(200.0).fill(if card.duet { t.parts[side.k].sung } else { t.sung }));
                    ui.label(RichText::new(format!("{:.0}%", shown * 100.0)).strong());
                });
            });
        }
        visible_ui(ui, done, |ui| {
            let a = after(el, 0.7);
            let muted = t.muted.gamma_multiply(a);
            let mut facts = Vec::new();
            if r.best_streak >= 2 {
                facts.push(format!("Longest streak: {} lines", r.best_streak));
            }
            if r.key_shift != 0 {
                let dir = if r.key_shift > 0 { "higher" } else { "lower" };
                facts.push(format!("Sung {} semitone(s) {dir}", r.key_shift.abs()));
            }
            if !facts.is_empty() {
                ui.label(RichText::new(facts.join(" · ")).size(13.0).color(muted));
            }
            if !best_line.is_empty() {
                ui.add_space(6.0);
                ui.label(RichText::new("BEST LINE").size(11.0).color(muted));
                ui.label(RichText::new(&best_line).color(t.text.gamma_multiply(a)));
            }
            if !worst_line.is_empty() {
                ui.label(RichText::new("PRACTISE").size(11.0).color(muted));
                ui.label(RichText::new(&worst_line).color(t.text.gamma_multiply(a)));
            }
        });
    }

    // ------------------------------------------------------------ panel

    /// The duet part of the panel. Returns whether the mics changed.
    fn duet_options(&mut self, ui: &mut egui::Ui, s: &SingState) -> bool {
        let t = self.t.clone();
        let mut reopen = false;
        ui.horizontal(|ui| {
            reopen |= ui.checkbox(&mut self.settings.duet, "Duet: two mics, two scores").changed();
            // Also shown when a duet just turned itself off, to choose another second mic.
            if !self.settings.duet && self.duet_note.is_none() {
                return;
            }
            const SAME: &str = "Same input: left and right channel";
            let second = self.settings.mic_second.clone();
            let name = |id: &String| self.inputs.iter().find(|d| &d.id == id).map_or("Not plugged in".into(), |d| d.name.clone());
            let current = second.as_ref().map_or(SAME.into(), name);
            let mut chosen = None;
            egui::ComboBox::from_id_salt("mic-dev2").width(260.0).selected_text(current).show_ui(ui, |ui| {
                if ui.selectable_label(second.is_none(), SAME).clicked() {
                    chosen = Some(None);
                }
                for d in self.inputs.iter().filter(|d| self.settings.mic_device.as_ref() != Some(&d.id)) {
                    if ui.selectable_label(second.as_ref() == Some(&d.id), &d.name).clicked() {
                        chosen = Some(Some(d.id.clone()));
                    }
                }
            });
            if let Some(c) = chosen {
                self.settings.mic_second = c;
                self.settings.duet = true;
                reopen = true;
            }
            for k in 0..2 {
                ui.add(egui::TextEdit::singleline(&mut self.settings.duet_names[k]).hint_text(format!("Singer {}", k + 1)).char_limit(30).desired_width(110.0))
                    .on_hover_text(if k == 0 { "The first singer's name" } else { "The second singer's name" });
                ui.add(egui::ProgressBar::new(s.ears[k].level).desired_width(60.0).desired_height(8.0).fill(t.parts[k].sung));
            }
        });
        if reopen {
            self.duet_note = None;
            if self.engine.mic_active() {
                self.open_mic();
            }
            self.settings.save();
        }
        let hint = if let Some(n) = &self.duet_note {
            n.as_str()
        } else if !self.settings.duet {
            return reopen;
        } else if !self.engine.mic_active() {
            "Turn the mic on to use both mics."
        } else if !s.lyrics.synced {
            "This song has no timed lyrics, so it is scored for one singer. Time them in Edit lyrics."
        } else if s.marked {
            "The lines are shared out as marked in Edit lyrics."
        } else {
            "No lines are marked for this song: verses take turns and everyone sings the chorus. Change it in Edit lyrics."
        };
        ui.label(RichText::new(hint).size(12.0).color(t.muted));
        reopen
    }

    pub fn mic_score_panel(&mut self, ui: &mut egui::Ui, s: &mut SingState) {
        let t = self.t.clone();
        let mut changed_scoring = false;
        ui.horizontal(|ui| {
            for (key, title, body) in [
                ("home", "Home theater", "Mics plug into the home theater; its mic out goes to the computer for scoring."),
                ("computer", "This computer", "No home theater: a USB mic into the computer, music on its speakers or headphones."),
            ] {
                let on = self.settings.setup == key;
                let r = egui::Frame::new()
                    .fill(t.panel)
                    .stroke((if on { 2.0 } else { 1.0 }, if on { t.accent } else { t.line }))
                    .corner_radius(10)
                    .inner_margin(egui::Margin::symmetric(12, 8))
                    .show(ui, |ui| {
                        ui.set_width(300.0);
                        ui.label(RichText::new(title).strong());
                        ui.label(RichText::new(body).size(12.0).color(t.muted));
                    })
                    .response
                    .interact(egui::Sense::click());
                if r.clicked() && !on {
                    self.settings.setup = key.into();
                    if key == "home" {
                        self.settings.mic_monitor = false;
                    }
                    self.apply_monitor();
                    self.settings.save();
                }
            }
        });
        ui.horizontal(|ui| {
            let current = self
                .settings
                .mic_device
                .as_ref()
                .and_then(|id| self.inputs.iter().find(|d| &d.id == id).map(|d| d.name.clone()))
                .unwrap_or_else(|| "Default input".into());
            let mut changed = false;
            egui::ComboBox::from_id_salt("mic-dev").width(320.0).selected_text(current).show_ui(ui, |ui| {
                if ui.selectable_label(self.settings.mic_device.is_none(), "Default input").clicked() {
                    self.settings.mic_device = None;
                    changed = true;
                }
                for d in &self.inputs {
                    if ui.selectable_label(self.settings.mic_device.as_deref() == Some(&d.id), &d.name).clicked() {
                        self.settings.mic_device = Some(d.id.clone());
                        changed = true;
                    }
                }
            });
            let on = self.engine.mic_active();
            if ui.button(if on { "Turn mic off" } else { "Turn mic on" }).clicked() || (changed && on) {
                if on && !changed {
                    self.engine.mic_disable();
                    self.settings.mic_enabled = false;
                } else {
                    if self.open_mic() {
                        self.settings.mic_enabled = true;
                    }
                    changed_scoring = true;
                }
                self.save_settings();
            }
            ui.add(egui::ProgressBar::new(s.ears[0].level).desired_width(70.0).desired_height(8.0).fill(t.ok));
        });
        let home = self.settings.setup == "home";
        ui.label(
            RichText::new(if home {
                "Pick the input the home theater's mic out is connected to (for example a USB audio interface). You already hear yourself through the amplifier, so the computer only listens."
            } else {
                "Pick your USB mic. Headphones are best: music from the speakers can leak into the mic."
            })
            .size(12.0)
            .color(t.muted),
        );
        changed_scoring |= self.duet_options(ui, s);
        ui.horizontal_wrapped(|ui| {
            let st = &mut self.settings;
            changed_scoring |= ui.checkbox(&mut st.scoring, "Score my singing").changed();
            ui.checkbox(&mut st.lane, "Show the pitch lane");
            ui.add_enabled_ui(!home, |ui| {
                if ui.checkbox(&mut st.mic_monitor, "Hear my voice through the speakers").changed() {
                    st.save();
                }
            });
        });
        self.apply_monitor();
        if !home && self.settings.mic_monitor {
            ui.horizontal(|ui| {
                ui.label(RichText::new("Mic volume").color(t.muted));
                if ui.add(egui::Slider::new(&mut self.settings.mic_volume, 0.0..=2.0).show_value(false)).changed() {
                    self.engine.set_mic_volume(self.settings.mic_volume);
                }
                ui.label(RichText::new("Echo").color(t.muted));
                if ui.add(egui::Slider::new(&mut self.settings.mic_reverb, 0.0..=1.0).show_value(false)).changed() {
                    self.engine.set_mic_reverb(self.settings.mic_reverb);
                }
                ui.label(
                    RichText::new(format!("{:.0} ms delay; Low-latency audio in Settings lowers it.", self.engine.latency_ms()))
                        .size(12.0)
                        .color(t.muted),
                );
            });
        }
        ui.horizontal(|ui| {
            ui.label(RichText::new("Difficulty").color(t.muted));
            for l in &LEVELS {
                let on = self.settings.level == l.key;
                let text = if on { RichText::new(l.name).strong().color(t.accent_ink) } else { RichText::new(l.name) };
                let b = egui::Button::new(text).fill(if on { t.accent } else { t.panel2 });
                if ui.add(b).on_hover_text(l.hint).clicked() && !on {
                    self.settings.level = l.key.into();
                    changed_scoring = true;
                }
            }
        });
        ui.label(RichText::new(level(&self.settings.level).hint).size(12.0).color(t.muted));
        ui.horizontal(|ui| {
            ui.label(RichText::new("Delay correction").color(t.muted))
                .on_hover_text("If your notes show up late in the pitch lane, raise this (sound systems with their own delay need it)");
            ui.add(egui::Slider::new(&mut self.settings.delay_ms, 0.0..=400.0).step_by(10.0).suffix(" ms"));
        });
        if !s.melody_note.is_empty() {
            ui.label(RichText::new(&s.melody_note).size(12.0).color(t.muted));
        }
        if changed_scoring {
            self.reset_score(s);
            self.settings.save();
        }
        if ui.ctx().input(|i| i.pointer.any_released()) {
            self.settings.save();
        }
    }
}

/// Fades in what comes after the reveal: 0 to 1, starting `delay` seconds after it.
fn after(el: f32, delay: f32) -> f32 {
    ((el - DONE_AT - delay) / 0.4).clamp(0.0, 1.0)
}

fn dots(el: f32) -> String {
    format!("{:<3}", ".".repeat(1 + (el * 2.5) as usize % 3))
}

/// Lay out `f` either way, so the card keeps its size, but only draw it when `visible`.
fn visible_ui(ui: &mut egui::Ui, visible: bool, f: impl FnOnce(&mut egui::Ui)) {
    ui.scope(|ui| {
        if !visible {
            ui.set_invisible();
        }
        f(ui);
    });
}

#[cfg(test)]
mod tests {
    use super::one_mic;

    #[test]
    fn one_mic_on_both_channels_is_told_from_two() {
        let tone: Vec<f32> = (0..2048).map(|i| 0.2 * (i as f32 / 20.0).sin()).collect();
        let other: Vec<f32> = tone.iter().map(|x| x * 0.8).collect();
        let quiet = vec![0.0; 2048];
        assert_eq!(one_mic(&tone, &tone), Some(true));
        assert_eq!(one_mic(&tone, &other), Some(false));
        assert_eq!(one_mic(&tone, &quiet), Some(false), "a muted second mic");
        assert_eq!(one_mic(&quiet, &quiet), None);
    }
}
