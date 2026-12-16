//! Scoring in the sing view: reference melody, live pitch from the mic, pitch lane, per-line
//! ratings, score card, and the "Mic & score" panel with the two audio setups.

use crate::app::{KaraokeApp, Nav, SingState};
use crate::audio::{self, Mode};
use crate::lrc;
use crate::pitch::{self, Melody, NEEDED, RATE};
use crate::score::{LineWindow, ScoreResult, Scorer, pitch_credit};
use egui::{Align2, Color32, CornerRadius, Rect, RichText, pos2};
use std::sync::atomic::AtomicU32;
use std::sync::mpsc::channel;
use std::time::{Duration, Instant};

const LANE_PAST: f64 = 2.5;
const LANE_FUTURE: f64 = 4.0;

pub struct Card {
    pub result: ScoreResult,
    pub prev_best: Option<u64>,
    pub rough: bool,
}

impl KaraokeApp {
    /// Apply the setup's monitoring rule to the engine.
    pub fn apply_monitor(&self) {
        self.engine
            .set_mic_monitor(self.settings.setup != "home" && self.settings.mic_monitor);
    }

    /// Load melody.json, or extract the melody once in the background.
    pub fn prepare_melody(&mut self, s: &mut SingState) {
        let file = self.lib.dir(&s.song.id).join("melody.json");
        let want_stems = self.engine.mode() == Some(Mode::Stems);
        if let Some(m) = std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Melody>(&t).ok()) {
            if m.source == "stems" || !want_stems {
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
        s.notes = pitch::notes_from_melody(&m.f0, m.hop);
        let mut v: Vec<i32> = s.notes.iter().map(|n| n.note).collect();
        v.sort();
        s.lane_center = v.get(v.len() / 2).copied().unwrap_or(60) as f32;
        s.melody_note = if v.is_empty() {
            "No singing found in this song, so there is nothing to score.".into()
        } else if m.source == "mix" {
            "Scores are rough for this song: the melody was guessed from the full mix. Split it with Demucs for accurate scoring.".into()
        } else {
            String::new()
        };
        s.melody = Some(m);
        self.reset_score(s);
    }

    pub fn reset_score(&self, s: &mut SingState) {
        s.last_song_t = None;
        s.scorer = None;
        s.live = 0;
        let Some(m) = s.melody.as_ref() else { return };
        if s.notes.is_empty() {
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
        s.scorer = Some(Scorer::new(m.f0.clone(), m.hop, lines, self.settings.easy));
    }

    pub fn scoring_active(&self, s: &SingState) -> bool {
        self.engine.mic_active() && self.settings.scoring && s.scorer.is_some()
    }

    fn score_delay(&self) -> f64 {
        self.engine.input_latency() + (NEEDED as f64 / 2.0) / RATE as f64 + self.settings.delay_ms as f64 / 1000.0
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
        self.engine.drain_mic(&mut s.mic_buf);
        let need = ((NEEDED + 16) as f64 * rate as f64 / RATE as f64).ceil() as usize;
        if s.mic_buf.len() > need * 2 {
            s.mic_buf.drain(..s.mic_buf.len() - need * 2);
        }
        let tail = &s.mic_buf[s.mic_buf.len().saturating_sub(need)..];
        let rms = if tail.is_empty() { 0.0 } else { (tail.iter().map(|v| v * v).sum::<f32>() / tail.len() as f32).sqrt() };
        s.level = s.level * 0.8 + (rms * 6.0).min(1.0) * 0.2;

        if !(self.scoring_active(s) && self.engine.is_playing()) || tail.len() < need {
            s.last_song_t = None;
            return;
        }
        let x = pitch::resample_to_16k(tail, rate);
        let midi = x.len().checked_sub(NEEDED).and_then(|off| pitch::yin(&x, off, 0.15, 0.006));
        let song_t = self.engine.position() - self.score_delay();
        let scorer = s.scorer.as_mut().unwrap();
        scorer.push(song_t, midi);
        if let Some(prev) = s.last_song_t {
            for ev in scorer.advance(prev, song_t) {
                s.pop = Some((ev.rating, ev.streak, Instant::now()));
            }
        }
        s.last_song_t = Some(song_t);
        if s.live_at.elapsed() > Duration::from_millis(400) {
            s.live_at = Instant::now();
            s.live = scorer.result().score;
        }
    }

    /// The song reached its end: show the card and save the score.
    pub fn finish_score(&mut self, s: &mut SingState) {
        if !self.scoring_active(s) {
            return;
        }
        let dur = self.engine.duration();
        let Some(scorer) = s.scorer.as_mut() else { return };
        scorer.advance(s.last_song_t.unwrap_or(0.0), dur + 1.0);
        s.last_song_t = None;
        let r = scorer.result();
        if r.frames < 100 {
            return;
        }
        let prev_best = s.song.extra.get("bestScore").and_then(|b| b.get("score")).and_then(|v| v.as_u64());
        let entry = serde_json::json!({ "score": r.score, "grade": r.grade, "at": crate::library::now_iso() });
        let is_best = prev_best.is_none_or(|b| r.score as u64 > b);
        if let Ok(updated) = self.lib.update(&s.song.id, |m| {
            m.extra.insert("lastScore".into(), entry.clone());
            if is_best {
                m.extra.insert("bestScore".into(), entry.clone());
            }
        }) {
            s.song.extra = updated.extra;
        }
        let rough = s.melody.as_ref().is_some_and(|m| m.source == "mix");
        s.card = Some(Card { result: r, prev_best, rough });
    }

    // ------------------------------------------------------------ painting

    /// Pitch lane across the top of the stage. Returns the area left for the lyrics.
    pub fn paint_lane(&self, p: &egui::Painter, rect: Rect, s: &SingState, now: f64) -> Rect {
        if !(self.scoring_active(s) && self.settings.lane) {
            return rect;
        }
        let t = &self.t;
        let lane = Rect::from_min_max(
            pos2(rect.left() + rect.width() * 0.04, rect.top() + rect.height() * 0.08),
            pos2(rect.right() - rect.width() * 0.04, rect.top() + rect.height() * 0.23),
        );
        p.rect_filled(lane, CornerRadius::same(14), Color32::from_black_alpha(100));
        let span = LANE_PAST + LANE_FUTURE;
        let x0 = now - LANE_PAST;
        let x = |time: f64| lane.left() + ((time - x0) / span) as f32 * lane.width();
        let y = |note: f32| lane.center().y - (note - s.lane_center) / 12.0 * (lane.height() / 2.0 - 8.0);
        let clip = p.with_clip_rect(lane.intersect(p.clip_rect()));
        for n in &s.notes {
            if n.end < x0 || n.start > x0 + span {
                continue;
            }
            let yy = y(n.note as f32);
            let r = Rect::from_min_max(pos2(x(n.start), yy - 5.0), pos2(x(n.end).max(x(n.start) + 4.0), yy + 5.0));
            let alpha = if n.start < now { 0.32 } else { 0.18 };
            clip.rect_filled(r, CornerRadius::same(5), Color32::WHITE.gamma_multiply(alpha));
        }
        if let (Some(sc), Some(m)) = (s.scorer.as_ref(), s.melody.as_ref()) {
            let a = (x0 / m.hop).floor().max(0.0) as usize;
            let b = ((s.last_song_t.unwrap_or(now) / m.hop).floor().max(0.0) as usize).min(sc.len().saturating_sub(1));
            for i in a..=b.max(a) {
                let v = sc.sung.get(i).copied().unwrap_or(0.0);
                if v <= 0.0 {
                    continue;
                }
                let r = sc.reference[i];
                let target = if r > 0.0 { r } else { s.lane_center };
                let mut f = v - sc.key_shift;
                while f - target > 6.0 {
                    f -= 12.0;
                }
                while target - f > 6.0 {
                    f += 12.0;
                }
                let good = r > 0.0 && pitch_credit(v, r, sc.key_shift) >= 0.5;
                let c = if good { t.accent } else { Color32::from_rgba_unmultiplied(255, 120, 120, 220) };
                clip.circle_filled(pos2(x(i as f64 * m.hop), y(f)), 3.2, c);
            }
        }
        let px = x(now);
        clip.rect_filled(Rect::from_min_max(pos2(px - 1.0, lane.top() + 6.0), pos2(px + 1.0, lane.bottom() - 6.0)), 0.0, Color32::WHITE.gamma_multiply(0.5));
        Rect::from_min_max(pos2(rect.left(), rect.top() + rect.height() * 0.24), pos2(rect.right(), rect.bottom() - rect.height() * 0.04))
    }

    pub fn paint_score_overlays(&self, p: &egui::Painter, rect: Rect, s: &mut SingState) {
        if !self.scoring_active(s) {
            return;
        }
        let t = &self.t;
        let lane = self.settings.lane;
        let top = rect.top() + rect.height() * if lane { 0.25 } else { 0.11 };
        let right = rect.right() - rect.width() * 0.05;
        p.text(pos2(right, top), Align2::RIGHT_TOP, "SCORE", egui::FontId::proportional(12.0), t.muted);
        p.text(pos2(right, top + 16.0), Align2::RIGHT_TOP, s.live.to_string(), self.lyric_font(40.0), t.text);

        if let Some((rating, streak, at)) = s.pop {
            let age = at.elapsed().as_secs_f32();
            if age > 1.3 {
                s.pop = None;
                return;
            }
            let alpha = if age < 0.15 { age / 0.15 } else if age > 0.9 { 1.0 - (age - 0.9) / 0.4 } else { 1.0 };
            let color = match rating {
                "Perfect" => t.accent,
                "Great" => t.ok,
                "Good" => Color32::from_rgb(0x8f, 0xb8, 0xff),
                _ => t.err,
            };
            let text = if streak >= 3 { format!("{rating}  ×{streak}") } else { rating.to_string() };
            let y = rect.top() + rect.height() * 0.4 - age * 12.0;
            p.text(pos2(rect.center().x, y), Align2::CENTER_CENTER, text, self.lyric_font(44.0), color.gamma_multiply(alpha.clamp(0.0, 1.0)));
        }
    }

    pub fn score_card(&mut self, ctx: &egui::Context, s: &mut SingState) {
        let Some(card) = s.card.as_ref() else { return };
        let t = self.t.clone();
        let r = &card.result;
        let mut action = None;
        let lyric = |l: &Option<crate::score::LineResult>| {
            l.as_ref().and_then(|x| s.lyrics.lines.get(x.lyric)).map(|l| l.text.clone()).unwrap_or_default()
        };
        let (best_line, worst_line) = (lyric(&r.best_line), lyric(&r.worst_line));
        egui::Area::new(egui::Id::unique("score-dim"))
            .fixed_pos(pos2(0.0, 0.0))
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                ui.painter().rect_filled(ctx.content_rect(), 0.0, Color32::from_black_alpha(150));
            });
        egui::Area::new(egui::Id::unique("score-card"))
            .anchor(Align2::CENTER_CENTER, [0.0, 0.0])
            .order(egui::Order::Tooltip)
            .show(ctx, |ui| {
                egui::Frame::new()
                    .fill(t.panel)
                    .stroke((1.0, t.line))
                    .corner_radius(18)
                    .inner_margin(egui::Margin::symmetric(28, 24))
                    .show(ui, |ui| {
                        ui.set_width(400.0);
                        ui.vertical_centered(|ui| {
                            ui.label(RichText::new(&s.song.title).color(t.muted));
                            ui.horizontal(|ui| {
                                ui.add_space(110.0);
                                let (gbg, gfg) = if matches!(r.grade, "S" | "A") { (t.accent, t.accent_ink) } else { (t.panel2, t.text) };
                                egui::Frame::new().fill(gbg).corner_radius(14).inner_margin(egui::Margin::symmetric(16, 4)).show(ui, |ui| {
                                    ui.label(RichText::new(r.grade).size(34.0).strong().color(gfg));
                                });
                                ui.label(RichText::new(r.score.to_string()).size(60.0).strong());
                            });
                            match card.prev_best {
                                Some(b) if r.score as u64 <= b => ui.label(RichText::new(format!("Best {b}")).color(t.muted)),
                                _ => ui.label(RichText::new("New best!").strong().color(t.accent)),
                            };
                        });
                        ui.add_space(10.0);
                        for (label, w, v) in [("Pitch", "65%", r.pitch), ("Timing", "20%", r.timing), ("Coverage", "15%", r.coverage)] {
                            ui.horizontal(|ui| {
                                ui.add_sized([110.0, 20.0], egui::Label::new(RichText::new(format!("{label} {w}"))));
                                ui.add(egui::ProgressBar::new(v as f32).desired_width(200.0).fill(t.accent));
                                ui.label(RichText::new(format!("{:.0}%", v * 100.0)).strong());
                            });
                        }
                        let mut facts = Vec::new();
                        if r.best_streak >= 2 {
                            facts.push(format!("Longest streak: {} lines", r.best_streak));
                        }
                        if r.key_shift != 0 {
                            let dir = if r.key_shift > 0 { "higher" } else { "lower" };
                            facts.push(format!("Sung {} semitone(s) {dir}", r.key_shift.abs()));
                        }
                        if !facts.is_empty() {
                            ui.label(RichText::new(facts.join(" · ")).size(13.0).color(t.muted));
                        }
                        if !best_line.is_empty() {
                            ui.add_space(6.0);
                            ui.label(RichText::new("BEST LINE").size(11.0).color(t.muted));
                            ui.label(&best_line);
                        }
                        if !worst_line.is_empty() {
                            ui.label(RichText::new("PRACTISE").size(11.0).color(t.muted));
                            ui.label(&worst_line);
                        }
                        if card.rough {
                            ui.label(RichText::new("Rough score: this song has not been split with Demucs yet.").size(12.0).color(t.muted));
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

    // ------------------------------------------------------------ panel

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
                    let dev = self.settings.mic_device.clone();
                    match self.engine.mic_enable(dev.as_deref()) {
                        Ok(_) => {
                            self.settings.mic_enabled = true;
                            changed_scoring = true;
                        }
                        Err(e) => self.toast_err(format!("Microphone: {e}")),
                    }
                }
                self.save_settings();
            }
            ui.add(egui::ProgressBar::new(s.level).desired_width(70.0).desired_height(8.0).fill(t.ok));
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
        ui.horizontal_wrapped(|ui| {
            let st = &mut self.settings;
            changed_scoring |= ui.checkbox(&mut st.scoring, "Score my singing").changed();
            ui.checkbox(&mut st.lane, "Show the pitch lane");
            changed_scoring |= ui
                .checkbox(&mut st.easy, "Easy mode (any key)")
                .on_hover_text("Sing the whole song lower or higher and still score: only the shape of the melody counts")
                .changed();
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
