//! Sing view: painted lyric stage plus auto-hiding controls.

use crate::app::{KaraokeApp, Nav, SingState};
use crate::audio::{LoadStatus, Mode};
use crate::lrc::{self, Line};
use crate::ui_library::fmt_time;
use egui::text::{CCursor, LayoutJob, TextFormat};
use egui::{Align, Align2, Color32, Key, Pos2, Rect, RichText, Sense, pos2, vec2};
use std::sync::Arc;
use std::time::{Duration, Instant};

const BREAK: f64 = 6.0;
const COUNTDOWN: f64 = 3.0;

impl KaraokeApp {
    pub fn sing_ui(&mut self, ui: &mut egui::Ui, s: &mut SingState) {
        let ctx = ui.ctx().clone();
        let t = self.t.clone();

        // Loading
        match self.engine.status() {
            LoadStatus::Loading(p) => {
                egui::CentralPanel::default().frame(egui::Frame::new().fill(t.bg)).show(ui, |ui| {
                    ui.centered_and_justified(|ui| {
                        ui.vertical_centered(|ui| {
                            ui.add_space(ui.available_height() / 2.0 - 30.0);
                            ui.label(RichText::new("Loading song…").color(t.muted));
                            ui.add(egui::ProgressBar::new(p).desired_width(260.0));
                        });
                    });
                });
                ctx.request_repaint_after(Duration::from_millis(50));
                return;
            }
            LoadStatus::Failed(e) => {
                self.toast_err(format!("Could not play this file: {e}"));
                self.nav = Some(Nav::Library);
                return;
            }
            LoadStatus::Idle => {
                // Output was reopened at a new rate: reload.
                self.engine.load(self.lib.original_path(&s.song), self.lib.stem_paths(&s.song), s.song.is_karaoke());
                return;
            }
            LoadStatus::Ready => {}
        }
        if !s.ready {
            s.ready = true;
            let d = self.engine.duration();
            if s.song.duration.is_none_or(|x| (x - d).abs() > 1.0) {
                let _ = self.lib.update(&s.song.id, |m| m.duration = Some(d.round()));
            }
            if self.settings.mic_enabled && !self.engine.mic_active() {
                let dev = self.settings.mic_device.clone();
                if let Err(e) = self.engine.mic_enable(dev.as_deref()) {
                    self.toast_err(format!("Microphone: {e}"));
                }
            }
            self.prepare_melody(s);
        }
        self.tick_score(s);

        if !s.card.as_ref().is_some_and(|c| c.revealing()) {
            self.sing_keys(&ctx, s);
        }
        if self.engine.take_ended() {
            s.last_activity = Instant::now();
            self.finish_score(s);
        }
        if self.engine.is_playing() {
            s.card = None;
        }
        let moved = ctx.input(|i| i.pointer.delta() != egui::Vec2::ZERO || i.pointer.any_down());
        if moved {
            s.last_activity = Instant::now();
        }
        let awake = (!self.engine.is_playing() || s.mic_panel || s.last_activity.elapsed() < Duration::from_secs(3)) && s.card.is_none();
        if !awake {
            ctx.set_cursor_icon(egui::CursorIcon::None);
        }
        // Save a changed lyric offset once the user stops nudging.
        if s.offset_changed.is_some_and(|at| at.elapsed() > Duration::from_millis(800)) {
            let off = s.song.offset;
            let _ = self.lib.update(&s.song.id, |m| m.offset = off);
            s.offset_changed = None;
            if !self.engine.is_playing() {
                self.reset_score(s); // move the lane with the lyrics
            }
        }

        // Stage
        egui::CentralPanel::default().frame(egui::Frame::new().fill(t.bg)).show(ui, |ui| {
            let rect = ui.max_rect();
            let painter = ui.painter_at(rect);
            let time = ctx.input(|i| i.time);
            self.paint_background(&painter, rect, time);
            let pos = self.engine.position() + s.song.offset;
            let lyric_rect = self.paint_lane(&painter, rect, s, self.engine.position());
            if s.lyrics.synced {
                self.paint_synced(&painter, lyric_rect, s, pos);
            } else {
                self.paint_plain(&painter, lyric_rect, s, pos);
            }
            self.paint_score_overlays(&painter, rect, s);
            // Click on empty stage toggles playback, like a video player.
            let bg = ui.interact(rect, ui.scope_id().with("stage"), Sense::click());
            if bg.clicked() {
                self.engine.toggle();
            }
        });

        if awake {
            self.sing_top_bar(&ctx, s);
            self.sing_controls(&ctx, s);
        }
        self.score_card(&ctx, s);
        ctx.request_repaint();
    }

    fn sing_keys(&mut self, ctx: &egui::Context, s: &mut SingState) {
        if ctx.egui_wants_keyboard_input() {
            return;
        }
        let pressed = |k: Key| ctx.input(|i| i.key_pressed(k));
        let shift = ctx.input(|i| i.modifiers.shift);
        let mut any = true;
        if pressed(Key::Space) || pressed(Key::K) {
            self.engine.toggle();
        } else if pressed(Key::ArrowLeft) {
            self.engine.seek(self.engine.position() - 5.0);
        } else if pressed(Key::ArrowRight) {
            self.engine.seek(self.engine.position() + 5.0);
        } else if pressed(Key::ArrowUp) {
            self.engine.set_vocal(vocal_step(self.engine.vocal(), 1.0));
            self.save_settings();
        } else if pressed(Key::ArrowDown) {
            self.engine.set_vocal(vocal_step(self.engine.vocal(), -1.0));
            self.save_settings();
        } else if pressed(Key::OpenBracket) || pressed(Key::OpenCurlyBracket) {
            nudge(s, if shift { 1.0 } else { 0.1 });
        } else if pressed(Key::CloseBracket) || pressed(Key::CloseCurlyBracket) {
            nudge(s, if shift { -1.0 } else { -0.1 });
        } else if pressed(Key::N) {
            let msg = line_starts_now(s, self.engine.position());
            self.toast(msg);
        } else if pressed(Key::F) || pressed(Key::F11) {
            let fs = ctx.input(|i| i.viewport().fullscreen.unwrap_or(false));
            ctx.send_viewport_cmd(egui::ViewportCommand::Fullscreen(!fs));
        } else if pressed(Key::Home) {
            self.engine.seek(0.0);
            self.reset_score(s);
        } else if pressed(Key::Escape) && s.card.is_some() {
            s.card = None;
        } else if pressed(Key::Escape) {
            let fs = ctx.input(|i| i.viewport().fullscreen.unwrap_or(false));
            if fs && !self.start_fullscreen {
                ctx.send_viewport_cmd(egui::ViewportCommand::Fullscreen(false));
            } else {
                self.nav = Some(Nav::Library);
            }
        } else {
            any = false;
        }
        if any {
            s.last_activity = Instant::now();
        }
    }

    fn sing_top_bar(&mut self, ctx: &egui::Context, s: &mut SingState) {
        let t = self.t.clone();
        egui::Area::new(egui::Id::unique("sing-top"))
            .anchor(Align2::LEFT_TOP, [0.0, 0.0])
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                let w = ctx.content_rect().width();
                egui::Frame::new()
                    .fill(Color32::from_black_alpha(140))
                    .inner_margin(egui::Margin::symmetric(20, 12))
                    .show(ui, |ui| {
                        ui.set_width(w - 40.0);
                        ui.horizontal(|ui| {
                            if ui.button("←  Library").on_hover_text("Esc").clicked() {
                                self.nav = Some(Nav::Library);
                            }
                            ui.add_space(8.0);
                            ui.label(RichText::new(&s.song.title).strong());
                            if !s.song.artist.is_empty() {
                                ui.label(RichText::new(format!("· {}", s.song.artist)).color(t.muted));
                            }
                            ui.with_layout(egui::Layout::right_to_left(Align::Center), |ui| {
                                if ui.button("Edit lyrics").clicked() {
                                    self.nav = Some(Nav::Edit(s.song.id.clone()));
                                }
                                // Korean lyrics: romanized (the default) or Hangul.
                                if s.lyrics.lines.iter().any(|l| crate::romanize::has_hangul(&l.text)) {
                                    let hangul = self.settings.korean_hangul;
                                    let (label, tip) = if hangul {
                                        ("Romanized", "Show the Korean lyrics romanized (in Latin letters)")
                                    } else {
                                        ("Hangul", "Show the Korean lyrics in Hangul")
                                    };
                                    if ui.button(label).on_hover_text(tip).clicked() {
                                        self.settings.korean_hangul = !hangul;
                                        s.shown = crate::romanize::shown(&s.lyrics, !hangul);
                                        self.save_settings();
                                    }
                                }
                                match self.engine.mode() {
                                    Some(Mode::Stems) => self.tag(ui, "Studio stems", t.ok),
                                    Some(Mode::Plain) => self.tag(ui, "Karaoke track", t.ok),
                                    _ => {
                                        ui.scope(|ui| self.tag(ui, "Basic vocal cut", t.warn)).response.on_hover_text(
                                            "The centre of the stereo mix is filtered out. Split the song with Demucs for a much cleaner result.",
                                        );
                                    }
                                }
                            });
                        });
                    });
            });
    }

    fn sing_controls(&mut self, ctx: &egui::Context, s: &mut SingState) {
        let t = self.t.clone();
        let w = ctx.content_rect().width();
        egui::Area::new(egui::Id::unique("sing-controls"))
            .anchor(Align2::LEFT_BOTTOM, [0.0, 0.0])
            .order(egui::Order::Foreground)
            .show(ctx, |ui| {
                egui::Frame::new()
                    .fill(Color32::from_black_alpha(170))
                    .inner_margin(egui::Margin { left: 24, right: 24, top: 14, bottom: 18 })
                    .show(ui, |ui| {
                        ui.set_width(w - 48.0);
                        if s.mic_panel {
                            self.mic_score_panel(ui, s);
                            ui.add_space(10.0);
                        }
                        // Seek row
                        let dur = self.engine.duration();
                        ui.horizontal(|ui| {
                            let cur = s.seek_drag.unwrap_or_else(|| self.engine.position());
                            ui.label(RichText::new(fmt_time(cur)).monospace().color(t.muted));
                            ui.spacing_mut().slider_width = (w - 48.0 - 120.0).max(100.0);
                            let mut v = cur;
                            let r = ui.add(egui::Slider::new(&mut v, 0.0..=dur.max(0.1)).show_value(false));
                            if r.dragged() || r.changed() {
                                s.seek_drag = Some(v);
                            }
                            if r.drag_stopped() || (r.changed() && !r.dragged()) {
                                self.engine.seek(v);
                                s.seek_drag = None;
                            }
                            ui.label(RichText::new(fmt_time(dur)).monospace().color(t.muted));
                        });
                        ui.add_space(6.0);
                        ui.horizontal(|ui| {
                            let playing = self.engine.is_playing();
                            let play = ui
                                .add(
                                    egui::Button::new(
                                        RichText::new(if playing { "❚❚" } else { "▶" }).size(18.0).color(t.accent_ink),
                                    )
                                    .fill(t.accent)
                                    .min_size(vec2(52.0, 52.0))
                                    .corner_radius(26),
                                )
                                .on_hover_text("Play / pause (Space)");
                            if play.clicked() {
                                self.engine.toggle();
                            }
                            ui.add_space(12.0);
                            ui.spacing_mut().slider_width = 130.0;
                            let karaoke = self.engine.mode() == Some(Mode::Plain); // no guide vocal to set
                            if !karaoke {
                                ui.label(RichText::new("Guide vocal").color(t.muted)).on_hover_text("↑ / ↓");
                                let mut v = self.engine.vocal();
                                if ui
                                    .add(
                                        // Logarithmic so the quiet end (1-10%) gets most of the travel.
                                        egui::Slider::new(&mut v, 0.0..=1.0)
                                            .logarithmic(true)
                                            .smallest_positive(0.01)
                                            .custom_formatter(|x, _| format!("{:.0}%", x * 100.0)),
                                    )
                                    .changed()
                                {
                                    self.engine.set_vocal(v);
                                    self.save_settings();
                                }
                            }
                            ui.add_space(12.0);
                            ui.label(RichText::new("Music").color(t.muted));
                            let mut m = self.engine.music();
                            if ui
                                .add(egui::Slider::new(&mut m, 0.0..=1.5).custom_formatter(|x, _| format!("{:.0}%", x * 100.0)))
                                .changed()
                            {
                                self.engine.set_music(m);
                                self.save_settings();
                            }
                            ui.with_layout(egui::Layout::right_to_left(Align::Center), |ui| {
                                if ui.button("⛶").on_hover_text("Full screen (F)").clicked() {
                                    let fs = ctx.input(|i| i.viewport().fullscreen.unwrap_or(false));
                                    ctx.send_viewport_cmd(egui::ViewportCommand::Fullscreen(!fs));
                                }
                                let mic_label = if self.engine.mic_active() {
                                    RichText::new("Mic & score ●").color(t.ok)
                                } else {
                                    RichText::new("Mic & score")
                                };
                                if ui.button(mic_label).clicked() {
                                    s.mic_panel = !s.mic_panel;
                                    if s.mic_panel {
                                        self.inputs = crate::audio::Engine::input_devices();
                                    }
                                }
                                ui.add_space(12.0);
                                // Right to left: the visual order is « ‹ offset › » Line starts now.
                                if ui
                                    .button("Line starts now")
                                    .on_hover_text("Press when a line should start: moves all the lyrics so the nearest line starts now ( N )")
                                    .clicked()
                                {
                                    let msg = line_starts_now(s, self.engine.position());
                                    self.toast(msg);
                                }
                                if ui.button("»").on_hover_text("Show lyrics 1 second later ( } )").clicked() {
                                    nudge(s, -1.0);
                                }
                                if ui.button("›").on_hover_text("Show lyrics 0.1 s later ( ] )").clicked() {
                                    nudge(s, -0.1);
                                }
                                let mut off = s.song.offset;
                                let drag = ui
                                    .add(egui::DragValue::new(&mut off).speed(0.05).range(-30.0..=30.0).fixed_decimals(1).suffix("s"))
                                    .on_hover_text(
                                        "Lyrics offset in seconds: below 0 shows them later (for a track that starts late), \
                                         above 0 earlier. Drag or click to type.",
                                    );
                                if drag.changed() {
                                    set_offset(s, off);
                                }
                                if ui.button("‹").on_hover_text("Show lyrics 0.1 s earlier ( [ )").clicked() {
                                    nudge(s, 0.1);
                                }
                                if ui.button("«").on_hover_text("Show lyrics 1 second earlier ( { )").clicked() {
                                    nudge(s, 1.0);
                                }
                                ui.label(RichText::new("Lyrics").color(t.muted))
                                    .on_hover_text("Move all the lyrics if they run ahead of or behind the music");
                            });
                        });
                    });
            });
    }

    // ------------------------------------------------------------ painting

    fn paint_background(&self, p: &egui::Painter, rect: Rect, time: f64) {
        p.rect_filled(rect, 0.0, self.t.bg);
        let w = rect.width();
        let h = rect.height();
        let tt = time as f32 * 0.05;
        let spots = [
            (0.25 + 0.05 * tt.sin(), 0.3 + 0.04 * (tt * 1.3).cos(), 0.45, self.t.glow[0]),
            (0.75 + 0.05 * (tt * 0.8).cos(), 0.7 + 0.05 * (tt * 1.1).sin(), 0.5, self.t.glow[1]),
            (0.6 + 0.06 * (tt * 0.6).sin(), 0.2 + 0.03 * tt.cos(), 0.35, self.t.glow[2]),
        ];
        // Soft radial glows from stacked translucent discs.
        for (x, y, r, c) in spots {
            let center = pos2(rect.left() + w * x, rect.top() + h * y);
            let radius = w.max(h) * r;
            let steps = 14;
            for k in 0..steps {
                let f = 1.0 - k as f32 / steps as f32;
                p.circle_filled(center, radius * f, c.gamma_multiply(0.09));
            }
        }
    }

    fn layout(&self, p: &egui::Painter, text: &str, size: f32, color: Color32, wrap: f32) -> Arc<egui::Galley> {
        let mut job = LayoutJob::single_section(
            text.to_string(),
            TextFormat { font_id: self.lyric_font(size), color, ..Default::default() },
        );
        job.wrap.max_width = wrap;
        job.halign = Align::Center;
        p.layout_job(job)
    }

    fn paint_synced(&mut self, p: &egui::Painter, rect: Rect, s: &SingState, now: f64) {
        let lines: &[Line] = &s.shown.lines;
        let t = &self.t;
        let w = rect.width();
        let base = (w * 0.054).clamp(30.0, 92.0);
        let wrap = w * 0.86;
        let idx = lrc::line_at(lines, now);
        let text_at = |k: Option<usize>| k.and_then(|k| lines.get(k)).map(|l| l.text.as_str()).unwrap_or("");
        let cur = idx.map(|i| &lines[i]);
        let cur_has_text = cur.is_some_and(|l| !l.text.is_empty());

        // While on a blank break line (or before the first line), show what comes next unsung.
        let (prev_k, cur_k, n1_k, n2_k) = match idx {
            Some(i) if cur_has_text => (i.checked_sub(1), Some(i), Some(i + 1), Some(i + 2)),
            Some(i) => (i.checked_sub(1), Some(i + 1), Some(i + 2), Some(i + 3)),
            None => (None, Some(0), Some(1), Some(2)),
        };
        let prog = match idx {
            Some(i) if cur_has_text => lrc::progress(lines, i, now),
            _ => 0.0,
        };

        // Break / countdown logic.
        let next = idx.map_or(Some(0), |i| Some(i + 1)).and_then(|k| lines.get(k));
        let gap_start = match idx {
            Some(i) if cur_has_text => lrc::line_end(lines, i),
            Some(i) => lines[i].time.unwrap_or(0.0),
            None => 0.0,
        };
        let past_line = idx.is_none_or(|i| !cur_has_text || now > lrc::line_end(lines, i));
        let in_break = next.is_some_and(|n| past_line && n.time.unwrap_or(0.0) - gap_start >= BREAK);
        let until = next.and_then(|n| n.time).map_or(f64::INFINITY, |nt| nt - now);
        let resting = in_break && until > COUNTDOWN;

        let dim = if resting { 0.35 } else { 1.0 };
        let galleys = [
            (text_at(prev_k), base * 0.48, t.text.gamma_multiply(0.28 * dim)),
            (text_at(cur_k), base, t.text.gamma_multiply(dim)),
            (text_at(n1_k), base * 0.62, t.text.gamma_multiply(0.6 * dim)),
            (text_at(n2_k), base * 0.48, t.text.gamma_multiply(0.32 * dim)),
        ]
        .map(|(txt, size, color)| (self.layout(p, txt, size, color, wrap), size));
        let gap = rect.height() * 0.025;
        let total: f32 = galleys.iter().map(|(g, size)| g.size().y.max(size * 1.15)).sum::<f32>() + gap * 3.0;
        let mut y = rect.center().y - total / 2.0 + rect.height() * 0.02;
        let cx = rect.center().x;
        for (k, (g, size)) in galleys.iter().enumerate() {
            let pos = pos2(cx, y);
            if k == 1 && prog > 0.0 {
                let gold = self.layout(p, text_at(cur_k), *size, t.accent, wrap);
                self.paint_wipe(p, rect, pos, g.clone(), gold, prog);
            } else {
                p.galley(pos, g.clone(), t.text);
            }
            y += g.size().y.max(size * 1.15) + gap;
        }

        // Title card before the first line, ♪ during long breaks, countdown dots before singing resumes.
        if resting {
            let top = rect.top() + rect.height() * 0.2;
            if idx.is_none() {
                p.text(pos2(cx, top), Align2::CENTER_CENTER, &s.song.title, self.lyric_font(base * 0.85), t.text);
                if !s.song.artist.is_empty() {
                    p.text(pos2(cx, top + base * 0.85), Align2::CENTER_CENTER, &s.song.artist, egui::FontId::proportional(base * 0.4), t.muted);
                }
            } else {
                p.text(pos2(cx, top), Align2::CENTER_CENTER, "♪", egui::FontId::proportional(48.0), t.accent.gamma_multiply(0.7));
            }
        }
        if in_break && until <= COUNTDOWN && until > 0.0 {
            let top = rect.top() + rect.height() * 0.24;
            for k in 0..3 {
                if until >= COUNTDOWN - k as f64 {
                    let x = cx + (k as f32 - 1.0) * 36.0;
                    p.circle_filled(pos2(x, top), 9.0, t.accent);
                }
            }
        }
    }

    /// Paint `white`, then `gold` clipped to the sung part, in reading order across wrapped rows.
    fn paint_wipe(&self, p: &egui::Painter, area: Rect, pos: Pos2, white: Arc<egui::Galley>, gold: Arc<egui::Galley>, prog: f64) {
        p.galley(pos, white.clone(), self.t.text);
        let n = white.text().chars().count();
        let exact = prog * n as f64;
        let k = exact.floor() as usize;
        let frac = (exact - k as f64) as f32;
        let a = white.pos_from_cursor(CCursor::new(k.min(n)));
        let b = white.pos_from_cursor(CCursor::new((k + 1).min(n)));
        let x = if (b.min.y - a.min.y).abs() < 1.0 { a.min.x + (b.min.x - a.min.x) * frac } else { a.min.x };
        let top = Rect::from_min_max(pos2(area.left(), pos.y - 20.0), pos2(area.right(), pos.y + a.min.y));
        let row = Rect::from_min_max(pos2(area.left(), pos.y + a.min.y), pos2(pos.x + x, pos.y + a.max.y + 8.0));
        p.with_clip_rect(top.intersect(p.clip_rect())).galley(pos, gold.clone(), self.t.accent);
        p.with_clip_rect(row.intersect(p.clip_rect())).galley(pos, gold, self.t.accent);
    }

    fn paint_plain(&mut self, p: &egui::Painter, rect: Rect, s: &SingState, now: f64) {
        let t = &self.t;
        let has_text = s.shown.lines.iter().any(|l| !l.text.is_empty());
        if !has_text {
            let c = rect.center();
            p.text(c - vec2(0.0, 40.0), Align2::CENTER_CENTER, &s.song.title, self.lyric_font(56.0), t.text);
            p.text(c + vec2(0.0, 10.0), Align2::CENTER_CENTER, &s.song.artist, egui::FontId::proportional(26.0), t.muted);
            p.text(c + vec2(0.0, 70.0), Align2::CENTER_CENTER, "No lyrics yet. Add them with Edit lyrics.", egui::FontId::proportional(16.0), t.muted);
            return;
        }
        // Unsynced: scroll the whole sheet in step with the song.
        let size = (rect.width() * 0.032).clamp(22.0, 48.0);
        let text: String = s.shown.lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>().join("\n");
        let g = self.layout(p, &text, size, t.text, rect.width() * 0.84);
        let dur = self.engine.duration().max(1.0);
        let frac = ((now - 8.0) / (dur - 20.0).max(1.0)).clamp(0.0, 1.0) as f32;
        let travel = g.size().y + rect.height() * 0.2;
        let y = rect.top() + rect.height() * 0.45 - travel * frac;
        let clip = rect.shrink2(vec2(0.0, rect.height() * 0.1));
        p.with_clip_rect(clip).galley(pos2(rect.center().x, y), g, t.text);
    }
}

fn nudge(s: &mut SingState, d: f64) {
    set_offset(s, s.song.offset + d);
}

/// Move all the lyrics: positive shows them earlier, negative later (a track that starts late).
fn set_offset(s: &mut SingState, v: f64) {
    s.song.offset = (v.clamp(-30.0, 30.0) * 10.0).round() / 10.0;
    s.offset_changed = Some(Instant::now());
}

/// "This line starts now": shift every lyric so the line nearest the current lyric time (within
/// 15 s) starts at `pos` in the track. Returns a message for a toast.
fn line_starts_now(s: &mut SingState, pos: f64) -> String {
    if !s.lyrics.synced {
        return "These lyrics have no timing to move".into();
    }
    let lyric_t = pos + s.song.offset;
    let best = s
        .lyrics
        .lines
        .iter()
        .zip(s.shown.lines.iter())
        .filter(|(l, _)| !l.text.is_empty())
        .filter_map(|(l, shown)| l.time.map(|t| (t, shown.text.clone())))
        .min_by(|a, b| (a.0 - lyric_t).abs().total_cmp(&(b.0 - lyric_t).abs()));
    match best {
        Some((t, text)) if (t - lyric_t).abs() <= 15.0 => {
            set_offset(s, t - pos);
            let short: String = text.chars().take(40).collect();
            let more = if text.chars().count() > 40 { "…" } else { "" };
            format!("“{short}{more}” now starts here")
        }
        _ => "No lyric line near here: play to where a line starts".into(),
    }
}

/// Arrow keys on the guide vocal: 1% steps up to 10%, 5% steps above.
fn vocal_step(v: f32, dir: f32) -> f32 {
    let fine = if dir > 0.0 { v < 0.095 } else { v <= 0.105 };
    let step = if fine { 0.01 } else { 0.05 };
    ((v + dir * step) * 100.0).round() / 100.0
}
