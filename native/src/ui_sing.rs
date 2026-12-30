//! Sing view: painted lyric stage plus auto-hiding controls.

use crate::app::{KaraokeApp, Nav, SingState};
use crate::audio::{LoadStatus, Mode};
use crate::duet::Part;
use crate::lrc;
use crate::ui_library::fmt_time;
use crate::stage::{CENTER, Cover, outlined};
use egui::{Align, Align2, Color32, Key, Pos2, Rect, RichText, Sense, pos2, vec2};
use std::time::{Duration, Instant};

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
                self.open_mic();
            }
            self.reset_score(s); // who sings which line, before the melody is ready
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
            let cover = self.covers.get(&ctx, &self.lib, &s.song);
            self.paint_stage(&painter, rect, self.engine.position(), cover.as_ref().map(|c| &c.glow));
            let pos = self.engine.position() + s.song.offset;
            let lane = self.paint_lane(&painter, rect, s, self.engine.position());
            if s.lyrics.synced {
                self.paint_synced(&painter, rect, lane, cover.as_deref(), s, pos);
            } else {
                self.paint_plain(&painter, lane.map_or(rect, |l| rect.with_min_y(l.bottom())), s, pos);
            }
            self.paint_score_overlays(&painter, rect, lane, s);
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
                    .fill(t.bar)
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
                    .fill(t.bar)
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

    /// The lyrics, like on a karaoke machine: two big lines low on the screen, the upper one to the
    /// left and the lower one to the right, taking turns (lrc::on_screen).
    fn paint_synced(&self, p: &egui::Painter, rect: Rect, lane: Option<Rect>, cover: Option<&Cover>, s: &SingState, now: f64) {
        let lines = &s.shown.lines;
        let t = &self.t;
        let (w, h) = (rect.width(), rect.height());
        let idx = lrc::line_at(lines, now);
        let singing = idx.is_some_and(|i| !lines[i].text.is_empty());

        // Break / countdown logic.
        let next = idx.map_or(0, |i| i + 1);
        let past_line = idx.is_none_or(|i| !singing || now > lrc::line_end(lines, i));
        let in_break = past_line && next < lines.len() && lrc::is_break(lines, next);
        let until = lines.get(next).and_then(|n| n.time).map_or(f64::INFINITY, |nt| nt - now);
        let resting = in_break && until > COUNTDOWN;
        let title = resting && idx.is_none();

        // Each row keeps its height whatever it shows, so the line being sung never jumps. The room
        // below is for the controls.
        let duet = s.parts.as_ref();
        let size = if duet.is_some() && lane.is_some() {
            (w * 0.054).min(h * 0.086).clamp(30.0, 100.0) // two pitch lanes leave less room
        } else {
            (w * 0.064).min(h * 0.11).clamp(30.0, 124.0)
        };
        let gap = if duet.is_some() { 20.0 } else { 0.0 }; // for the names above the lines
        let row_h = size * 1.5;
        let bottom = rect.bottom() - (h * 0.19).max(150.0);
        let (left, right) = (rect.left() + w * 0.05, rect.right() - w * 0.05);
        // Under the pitch lane there is no room for the title card and the lyrics at once (and the
        // lane already shows the first words).
        if !(title && lane.is_some()) {
            for (row, k) in lrc::on_screen(lines, idx, in_break || !singing).into_iter().enumerate() {
                let Some(k) = k else { continue };
                let (x, align) = if row == 0 { (left, Align::LEFT) } else { (right, Align::RIGHT) };
                let (g, size) = self.lay_fit(p, &lines[k].text, size, right - left, align);
                let y = bottom - row_h * (1.5 - row as f32) - gap * (1 - row) as f32 - g.size().y / 2.0;
                let prog = match idx {
                    Some(i) if k < i => 1.0,
                    Some(i) if k == i => lrc::progress(lines, i, now),
                    _ => 0.0,
                };
                let part = duet.and_then(|d| d[k]);
                let colors = part.map_or(t.lettering(), |p| t.parts[p.index()]);
                let dim = if resting { 0.35 } else { 1.0 };
                self.paint_line(p, pos2(x, y), &g, size, prog, dim, colors);
                if let Some(part) = part {
                    self.paint_singer(p, pos2(x, y), row == 1, part, dim);
                }
            }
        }

        // Title card before the first line, notes during long breaks, and countdown dots above the
        // upper row, where the singing resumes.
        let top = lane.map_or(rect.top() + h * 0.13, |l| l.bottom() + 18.0);
        if title {
            self.paint_title(p, rect, top, lane.is_some(), cover, s);
        } else if resting {
            self.outlined_text(p, pos2(rect.center().x, top + size * 0.6), "♪  ♪  ♪", size, t.stage_accent, 1.0);
        }
        if in_break && until <= COUNTDOWN && until > 0.0 {
            for k in 0..3 {
                if until >= COUNTDOWN - k as f64 {
                    let from = if duet.is_some() { 190.0 } else { 22.0 }; // past the singer's name
                    let c = pos2(left + from + k as f32 * 40.0, bottom - row_h * 2.0 - 8.0 - gap);
                    p.circle_filled(c, 15.0, t.ink);
                    p.circle_filled(c, 12.0, t.sung_edge);
                    p.circle_filled(c, 8.5, t.sung);
                }
            }
        }
    }

    /// Who sings a duet line, above it, so it doesn't take colour vision to follow. `at` is the top
    /// of the line at its aligned edge.
    fn paint_singer(&self, p: &egui::Painter, at: Pos2, right: bool, part: Part, dim: f32) {
        let c = self.t.parts[part.index()];
        let name = if part == Part::Both { "Both".into() } else { self.duet_name(part.index()) };
        let short: String = if name.chars().count() > 14 { name.chars().take(13).chain(['…']).collect() } else { name };
        let g = self.lay(p, &short, 15.0, f32::INFINITY, Align::LEFT);
        let size = g.size() + vec2(22.0, 5.0);
        let min = pos2(if right { at.x - size.x } else { at.x }, at.y - size.y + 3.0);
        let pill = Rect::from_min_size(min, size);
        p.rect(pill, size.y / 2.0, c.sung.gamma_multiply(dim), (2.0, c.edge.gamma_multiply(dim)), egui::StrokeKind::Inside);
        p.galley_with_override_text_color(pill.min + vec2(11.0, 2.5), g, c.edge.gamma_multiply(dim));
    }

    /// The song's title card: cover, title, artist, album and year.
    fn paint_title(&self, p: &egui::Painter, rect: Rect, top: f32, small: bool, cover: Option<&Cover>, s: &SingState) {
        let t = &self.t;
        let (w, h) = (rect.width(), rect.height());
        let side = if small { (h * 0.14).clamp(64.0, 130.0) } else { (h * 0.26).clamp(96.0, 280.0) };
        let gap = if cover.is_some() { 32.0 } else { 0.0 };
        let img = if cover.is_some() { side } else { 0.0 };
        let size = if small { (w * 0.04).min(h * 0.07).clamp(26.0, 72.0) } else { (w * 0.064).min(h * 0.11).clamp(34.0, 112.0) };
        let (title, size) = self.lay_fit(p, &s.song.title, size, w * 0.88 - img - gap, Align::LEFT);
        let sub = |text: String, size: f32| (!text.is_empty()).then(|| self.lay(p, &text, size, w * 0.88 - img - gap, Align::LEFT));
        let extra = |k: &str| s.song.extra.get(k).map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_string)).filter(|v| !v.is_empty() && v != "null");
        let artist = sub(s.song.artist.clone(), size * 0.44);
        let album = sub([extra("album"), extra("year")].into_iter().flatten().collect::<Vec<_>>().join(" · "), size * 0.26);
        let below: Vec<_> = [(artist, t.stage_accent), (album, Color32::from_white_alpha(190))].into_iter().filter_map(|(g, c)| g.map(|g| (g, c))).collect();
        let text_w = below.iter().map(|(g, _)| g.size().x).fold(title.size().x, f32::max);
        let text_h = title.size().y + below.iter().map(|(g, _)| g.size().y + 4.0).sum::<f32>();
        let block_h = side.max(text_h);
        let mut x = rect.center().x - (img + gap + text_w) / 2.0;
        if let Some(c) = cover {
            let r = Rect::from_min_size(pos2(x, top + (block_h - side) / 2.0), vec2(side, side));
            p.add(crate::stage::rounded(&c.image, r, 12));
            x += side + gap;
        }
        let mut y = top + (block_h - text_h) / 2.0;
        outlined(p, pos2(x, y), &title, size * 0.07, Color32::WHITE, t.ink);
        y += title.size().y + 4.0;
        for (g, c) in below {
            let gh = g.size().y;
            p.galley_with_override_text_color(pos2(x, y), g, c);
            y += gh + 4.0;
        }
    }

    fn paint_plain(&self, p: &egui::Painter, rect: Rect, s: &SingState, now: f64) {
        let has_text = s.shown.lines.iter().any(|l| !l.text.is_empty());
        if !has_text {
            let top = rect.top() + rect.height() * 0.24;
            self.paint_title(p, rect, top, false, None, s);
            let c = pos2(rect.center().x, top + rect.height() * 0.4);
            p.text(c, CENTER, "No lyrics yet. Add them with Edit lyrics.", egui::FontId::proportional(18.0), Color32::WHITE);
            return;
        }
        // Unsynced: scroll the whole sheet in step with the song, above the controls.
        let size = (rect.width() * 0.038).clamp(24.0, 60.0);
        let text: String = s.shown.lines.iter().map(|l| l.text.as_str()).collect::<Vec<_>>().join("\n");
        let g = self.lay(p, &text, size, rect.width() * 0.84, Align::Center);
        let dur = self.engine.duration().max(1.0);
        let frac = ((now - 8.0) / (dur - 20.0).max(1.0)).clamp(0.0, 1.0) as f32;
        let travel = g.size().y + rect.height() * 0.1;
        let y = rect.top() + rect.height() * 0.4 - travel * frac;
        let clip = Rect::from_min_max(pos2(rect.left(), rect.top() + 72.0), pos2(rect.right(), rect.bottom() - 150.0));
        outlined(&p.with_clip_rect(clip), pos2(rect.center().x, y), &g, size * 0.07, Color32::WHITE, self.t.ink);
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
