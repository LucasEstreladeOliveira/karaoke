//! Lyrics editor: paste or find lyrics, then tap along with the song to time each line.

use crate::app::{EditState, KaraokeApp, Nav, SearchState};
use crate::audio::LoadStatus;
use crate::duet::{self, Part};
use crate::lrc;
use crate::ui_library::fmt_time;
use egui::{Align, Key, Layout, RichText, Sense, vec2};
use std::sync::mpsc::channel;
use std::time::Duration;

/// People tap slightly after a line starts; pull stamps back by this much.
const TAP_LEAD: f64 = 0.15;

impl KaraokeApp {
    pub fn edit_ui(&mut self, ui: &mut egui::Ui, e: &mut EditState) {
        let ctx = ui.ctx().clone();
        let t = self.t.clone();
        let status = self.engine.status();
        if status == LoadStatus::Ready && !e.ready {
            e.ready = true;
            self.engine.set_vocal(e.vocal);
        }
        if let LoadStatus::Failed(err) = &status {
            if !e.ready {
                e.ready = true; // report once
                self.toast_err(format!("Could not load audio: {err}"));
            }
        }
        if self.engine.is_playing() || matches!(status, LoadStatus::Loading(_)) {
            ctx.request_repaint();
        }
        self.edit_keys(&ctx, e);

        egui::Panel::top("ed-top")
            .frame(egui::Frame::new().fill(t.bg).inner_margin(egui::Margin::symmetric(20, 12)))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    if ui.button("←").on_hover_text("Back to library (Esc)").clicked() {
                        self.nav = Some(Nav::Library);
                    }
                    let tw = (ui.available_width() * 0.28).clamp(140.0, 340.0);
                    if ui.add(egui::TextEdit::singleline(&mut e.title).hint_text("Title").desired_width(tw)).changed() {
                        e.dirty = true;
                    }
                    if ui.add(egui::TextEdit::singleline(&mut e.artist).hint_text("Artist").desired_width(tw * 0.8)).changed() {
                        e.dirty = true;
                    }
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui.add(egui::Button::new(RichText::new("Save").strong().color(t.accent_ink)).fill(t.accent)).clicked()
                            && self.save_edit(e)
                        {
                            e.dirty = false;
                            self.toast("Saved");
                        }
                        if ui.button("Sing").clicked() && self.save_edit(e) {
                            e.dirty = false;
                            self.nav = Some(Nav::Sing(e.song.id.clone()));
                        }
                        if ui.button("Find lyrics online").clicked() {
                            e.search = Some(SearchState {
                                query: [e.artist.trim(), e.title.trim()].iter().filter(|s| !s.is_empty()).copied().collect::<Vec<_>>().join(" "),
                                rx: None,
                                results: None,
                            });
                        }
                    });
                });
            });

        egui::Panel::left("ed-text")
            .resizable(true)
            .default_size(ui.available_width() * 0.42)
            .frame(egui::Frame::new().fill(t.bg).inner_margin(egui::Margin::symmetric(20, 12)))
            .show(ui, |ui| {
                ui.label(RichText::new("LYRICS").size(13.0).color(t.muted));
                ui.label(RichText::new("Paste lyrics, one sung line per row. Timed LRC lyrics work too.").size(13.0).color(t.muted));
                ui.add_space(6.0);
                egui::ScrollArea::vertical().id_salt("ed-ta").show(ui, |ui| {
                    let r = ui.add_sized(
                        ui.available_size(),
                        egui::TextEdit::multiline(&mut e.text).code_editor().hint_text("Paste the lyrics here…").lock_focus(true),
                    );
                    if r.changed() {
                        e.dirty = true;
                        read_text(e);
                        e.target = e.target.min(e.lines.len().saturating_sub(1));
                    }
                });
            });

        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(t.bg).inner_margin(egui::Margin::symmetric(20, 12)))
            .show(ui, |ui| {
                ui.label(RichText::new("TIMING").size(13.0).color(t.muted));
                ui.label(
                    RichText::new("Space play/pause · Enter or ↓ time the highlighted line as it starts · Backspace undo · ← → 5 s · click a line to jump to it")
                        .size(13.0)
                        .color(t.muted),
                );
                ui.add_space(8.0);
                ui.horizontal(|ui| {
                    let playing = self.engine.is_playing();
                    let ready = matches!(status, LoadStatus::Ready);
                    if ui.add_enabled(ready, egui::Button::new(if playing { "❚❚" } else { "▶" }).min_size(vec2(40.0, 32.0))).clicked() {
                        self.engine.toggle();
                    }
                    let dur = self.engine.duration();
                    let cur = e.seek_drag.unwrap_or_else(|| self.engine.position());
                    ui.label(RichText::new(fmt_time(cur)).monospace().color(t.muted));
                    ui.spacing_mut().slider_width = (ui.available_width() - 300.0).max(80.0);
                    let mut v = cur;
                    let r = ui.add(egui::Slider::new(&mut v, 0.0..=dur.max(0.1)).show_value(false));
                    if r.dragged() || r.changed() {
                        e.seek_drag = Some(v);
                    }
                    if r.drag_stopped() || (r.changed() && !r.dragged()) {
                        self.engine.seek(v);
                        e.seek_drag = None;
                    }
                    ui.spacing_mut().slider_width = 70.0;
                    ui.label(RichText::new("Vocal").color(t.muted));
                    if ui.add(egui::Slider::new(&mut e.vocal, 0.0..=1.0).show_value(false)).changed() {
                        self.engine.set_vocal(e.vocal);
                    }
                    if ui.add(egui::Button::new(RichText::new("Tap line").strong().color(t.accent_ink)).fill(t.accent)).clicked() {
                        self.tap(e);
                    }
                });
                ui.add_space(8.0);
                ui.horizontal(|ui| {
                    ui.label(RichText::new("Duet").strong());
                    if ui.small_button("Quick split").on_hover_text("Verses take turns, everyone sings the chorus").clicked() {
                        e.parts = duet::quick_split(&e.lines);
                        e.dirty = true;
                    }
                    if e.parts.iter().any(Option::is_some) && ui.small_button("Clear").clicked() {
                        e.parts = vec![None; e.lines.len()];
                        e.dirty = true;
                    }
                });
                ui.label(
                    RichText::new("Who sings each line: click its mark, or press 1, 2 or 3 (both) for the highlighted line.")
                        .size(13.0)
                        .color(t.muted),
                );
                ui.add_space(8.0);

                let now = self.engine.position();
                let playing_idx = e
                    .lines
                    .iter()
                    .enumerate()
                    .filter(|(_, l)| l.time.is_some_and(|x| x <= now))
                    .map(|(i, _)| i)
                    .last();
                let mut clicked: Option<usize> = None;
                let mut nudge: Option<(usize, f64)> = None;
                let mut mark: Option<usize> = None;
                egui::Frame::new().fill(t.panel).corner_radius(10).stroke((1.0, t.line)).show(ui, |ui| {
                    egui::ScrollArea::vertical().id_salt("ed-lines").auto_shrink([false, false]).show(ui, |ui| {
                        if e.lines.is_empty() {
                            ui.add_space(30.0);
                            ui.vertical_centered(|ui| {
                                ui.label(RichText::new("Paste lyrics on the left, or use Find lyrics online.").color(t.muted))
                            });
                        }
                        for (i, l) in e.lines.iter().enumerate() {
                            let is_target = i == e.target;
                            let fill = if is_target {
                                t.panel2
                            } else if Some(i) == playing_idx {
                                t.accent.gamma_multiply(0.08)
                            } else {
                                egui::Color32::TRANSPARENT
                            };
                            let resp = egui::Frame::new().fill(fill).inner_margin(egui::Margin::symmetric(12, 6)).show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                ui.horizontal(|ui| {
                                    if is_target {
                                        let r = ui.max_rect();
                                        ui.painter().rect_filled(
                                            egui::Rect::from_min_size(r.min - vec2(12.0, 6.0), vec2(3.0, r.height() + 12.0)),
                                            0.0,
                                            t.accent,
                                        );
                                    }
                                    let stamp = l.time.map(lrc::format_stamp).unwrap_or_else(|| "   –    ".into());
                                    let sc = if is_target { t.accent } else if l.time.is_some() { t.muted } else { t.line };
                                    ui.label(RichText::new(stamp).monospace().color(sc));
                                    ui.add_space(8.0);
                                    let tc = if Some(i) == playing_idx { t.accent } else { t.text };
                                    if l.text.is_empty() {
                                        ui.label(RichText::new("(break)").italics().color(t.muted));
                                    } else {
                                        ui.label(RichText::new(&l.text).color(tc));
                                    }
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        if l.time.is_some() {
                                            if ui.small_button("+").on_hover_text("Later by 0.1 s").clicked() {
                                                nudge = Some((i, 0.1));
                                            }
                                            if ui.small_button("−").on_hover_text("Earlier by 0.1 s").clicked() {
                                                nudge = Some((i, -0.1));
                                            }
                                        }
                                        if l.text.is_empty() {
                                            return;
                                        }
                                        let part = e.parts.get(i).copied().flatten();
                                        let (text, tip) = match part {
                                            None => ("·", "not marked"),
                                            Some(Part::A) => ("1", "singer 1"),
                                            Some(Part::B) => ("2", "singer 2"),
                                            Some(Part::Both) => ("1+2", "both singers"),
                                        };
                                        let (fg, bg) = part.map_or((t.muted, egui::Color32::TRANSPARENT), |p| (egui::Color32::WHITE, t.parts[p.index()].sung));
                                        let b = egui::Button::new(RichText::new(text).size(13.0).strong().color(fg)).fill(bg).stroke((1.0, if part.is_some() { bg } else { t.muted.gamma_multiply(0.6) })).corner_radius(10).min_size(vec2(44.0, 20.0));
                                        if ui.add(b).on_hover_text(format!("Duet: {tip}. Click to change")).clicked() {
                                            mark = Some(i);
                                        }
                                    });
                                });
                            });
                            if is_target && e.scroll_to_target {
                                resp.response.scroll_to_me(Some(Align::Center));
                                e.scroll_to_target = false;
                            }
                            if nudge.is_none() && mark.is_none() && resp.response.interact(Sense::click()).clicked() {
                                clicked = Some(i);
                            }
                        }
                    });
                });
                if let Some(i) = mark {
                    e.parts[i] = match e.parts[i] {
                        None => Some(Part::A),
                        Some(Part::A) => Some(Part::B),
                        Some(Part::B) => Some(Part::Both),
                        Some(Part::Both) => None,
                    };
                    e.dirty = true;
                } else if let Some((i, d)) = nudge {
                    if let Some(tm) = e.lines[i].time.as_mut() {
                        *tm = (*tm + d).max(0.0);
                        let back = *tm;
                        self.engine.seek((back - 1.0).max(0.0));
                        sync_text(e);
                    }
                } else if let Some(i) = clicked {
                    e.target = i;
                    if let Some(tm) = e.lines[i].time {
                        self.engine.seek((tm - 2.0).max(0.0));
                    }
                }
            });

        self.search_window(&ctx, e);
    }

    fn edit_keys(&mut self, ctx: &egui::Context, e: &mut EditState) {
        if ctx.egui_wants_keyboard_input() || e.search.is_some() {
            if e.search.is_some() && ctx.input(|i| i.key_pressed(Key::Escape)) {
                e.search = None;
            }
            return;
        }
        let pressed = |k: Key| ctx.input(|i| i.key_pressed(k));
        if pressed(Key::Space) {
            self.engine.toggle();
        } else if pressed(Key::Enter) || pressed(Key::ArrowDown) {
            self.tap(e);
        } else if pressed(Key::Backspace) {
            self.untap(e);
        } else if pressed(Key::ArrowUp) {
            e.target = e.target.saturating_sub(1);
            e.scroll_to_target = true;
        } else if pressed(Key::ArrowLeft) {
            self.engine.seek(self.engine.position() - 5.0);
        } else if pressed(Key::ArrowRight) {
            self.engine.seek(self.engine.position() + 5.0);
        } else if pressed(Key::Num1) {
            mark_target(e, Part::A);
        } else if pressed(Key::Num2) {
            mark_target(e, Part::B);
        } else if pressed(Key::Num3) {
            mark_target(e, Part::Both);
        } else if pressed(Key::Escape) {
            self.nav = Some(Nav::Library);
        }
    }

    fn tap(&mut self, e: &mut EditState) {
        if e.lines.is_empty() {
            return;
        }
        if !self.engine.is_playing() {
            self.engine.play();
            return;
        }
        let at = ((self.engine.position() - TAP_LEAD).max(0.0) * 100.0).round() / 100.0;
        e.lines[e.target].time = Some(at);
        if e.target + 1 < e.lines.len() {
            e.target += 1;
        }
        e.scroll_to_target = true;
        sync_text(e);
    }

    fn untap(&mut self, e: &mut EditState) {
        if e.lines.is_empty() {
            return;
        }
        if e.lines[e.target].time.is_none() && e.target > 0 {
            e.target -= 1;
        }
        if let Some(back) = e.lines[e.target].time.take() {
            self.engine.seek((back - 3.0).max(0.0));
        }
        e.scroll_to_target = true;
        sync_text(e);
    }

    fn search_window(&mut self, ctx: &egui::Context, e: &mut EditState) {
        let Some(search) = e.search.as_mut() else { return };
        let t = self.t.clone();
        if let Some(rx) = &search.rx {
            if let Ok(r) = rx.try_recv() {
                search.results = Some(r);
                search.rx = None;
            } else {
                ctx.request_repaint_after(Duration::from_millis(100));
            }
        }
        let mut open = true;
        let mut chosen: Option<String> = None;
        let mut start = search.rx.is_none() && search.results.is_none() && !search.query.trim().is_empty();
        let dur = self.engine.duration();
        egui::Window::new("Find lyrics")
            .open(&mut open)
            .collapsible(false)
            .default_width(620.0)
            .default_height(480.0)
            .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    let r = ui.add(egui::TextEdit::singleline(&mut search.query).hint_text("Artist and title").desired_width(440.0));
                    if (r.lost_focus() && ui.input(|i| i.key_pressed(Key::Enter))) || ui.button("Search").clicked() {
                        start = true;
                    }
                });
                ui.label(RichText::new("From LRCLIB, a free community lyrics database. \"Timed\" results are ready to sing.").size(13.0).color(t.muted));
                ui.separator();
                egui::ScrollArea::vertical().show(ui, |ui| {
                    match &search.results {
                        None if search.rx.is_some() => {
                            ui.horizontal(|ui| {
                                ui.spinner();
                                ui.label("Searching…");
                            });
                        }
                        None => {}
                        Some(Err(err)) => {
                            ui.label(RichText::new(err).color(t.err));
                        }
                        Some(Ok(hits)) if hits.is_empty() => {
                            ui.label(RichText::new("Nothing found. Try fewer words, or paste the lyrics yourself.").color(t.muted));
                        }
                        Some(Ok(hits)) => {
                            let mut order: Vec<usize> = (0..hits.len()).collect();
                            if dur > 0.0 {
                                order.sort_by(|&a, &b| {
                                    let (ha, hb) = (&hits[a], &hits[b]);
                                    hb.synced_lyrics.is_some().cmp(&ha.synced_lyrics.is_some()).then(
                                        (ha.duration.unwrap_or(0.0) - dur)
                                            .abs()
                                            .partial_cmp(&(hb.duration.unwrap_or(0.0) - dur).abs())
                                            .unwrap_or(std::cmp::Ordering::Equal),
                                    )
                                });
                            }
                            for i in order {
                                let h = &hits[i];
                                ui.horizontal(|ui| {
                                    ui.vertical(|ui| {
                                        ui.label(RichText::new(format!("{} — {}", h.track_name, h.artist_name)).strong());
                                        let mut sub = h.album_name.clone().unwrap_or_default();
                                        if let Some(d) = h.duration {
                                            if !sub.is_empty() {
                                                sub.push_str(" · ");
                                            }
                                            sub.push_str(&fmt_time(d));
                                            if dur > 0.0 && (d - dur).abs() > 3.0 {
                                                sub.push_str(&format!("  ({:.0} s off your file)", (d - dur).abs()));
                                            }
                                        }
                                        ui.label(RichText::new(sub).size(12.0).color(t.muted));
                                    });
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        let timed = h.synced_lyrics.is_some();
                                        if ui.button("Use").clicked() {
                                            chosen = h.synced_lyrics.clone().or_else(|| h.plain_lyrics.clone());
                                        }
                                        self.tag(ui, if timed { "timed" } else { "text only" }, if timed { t.ok } else { t.muted });
                                    });
                                });
                                ui.separator();
                            }
                        }
                    }
                });
            });
        if start && !search.query.trim().is_empty() {
            let (tx, rx) = channel();
            let q = search.query.clone();
            let ctx2 = ctx.clone();
            std::thread::spawn(move || {
                let _ = tx.send(crate::lyrics_search::search(&q));
                ctx2.request_repaint();
            });
            search.rx = Some(rx);
            search.results = None;
        }
        if let Some(text) = chosen {
            e.text = text;
            read_text(e);
            e.target = e.lines.iter().position(|l| l.time.is_none()).unwrap_or(0);
            e.dirty = true;
            e.scroll_to_target = true;
            e.search = None;
            self.toast("Lyrics imported. Tap along to time any untimed lines, then Save.");
            return;
        }
        if !open {
            e.search = None;
        }
    }
}

/// Read the lines from the text box; duet marks stay with their lines.
fn read_text(e: &mut EditState) {
    let lines = lrc::parse(&e.text, true).lines;
    e.parts = duet::move_marks(&e.parts, &e.lines, &lines);
    e.lines = lines;
}

/// Rewrite the text box from the timed line list.
fn sync_text(e: &mut EditState) {
    e.text = lrc::to_lrc(&e.lines);
    e.dirty = true;
}

/// Mark who sings the highlighted line, and move on to the next one.
fn mark_target(e: &mut EditState, part: Part) {
    if e.lines.get(e.target).is_none_or(|l| l.text.is_empty()) {
        return;
    }
    e.parts[e.target] = Some(part);
    e.dirty = true;
    if let Some(k) = (e.target + 1..e.lines.len()).find(|&k| !e.lines[k].text.is_empty()) {
        e.target = k;
        e.scroll_to_target = true;
    }
}
