//! Library view: the songs, as a wall of covers.

use crate::app::{KaraokeApp, Nav};
use crate::library::{Entry, LyricsState};
use crate::stage;
use egui::{Align, Layout, Rect, RichText, Sense, vec2};
use std::time::{Duration, Instant};

/// Narrowest card on the wall, the room under its cover, and the gap between cards.
const CARD_MIN: f32 = 200.0;
const CARD_TEXT: f32 = 128.0;
const GAP: f32 = 20.0;

impl KaraokeApp {
    pub fn library_ui(&mut self, ui: &mut egui::Ui) {
        let t = self.t.clone();
        egui::Panel::top("lib-top")
            .frame(egui::Frame::new().fill(t.bg).inner_margin(egui::Margin { left: 28, right: 28, top: 20, bottom: 14 }))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    self.wordmark(ui, 52.0);
                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                        if ui
                            .add(egui::Button::new(RichText::new("Add songs").strong().color(t.accent_ink)).fill(t.accent))
                            .clicked()
                        {
                            self.pick_files();
                        }
                        if ui.button("From CD").on_hover_text("Rip tracks from an audio CD").clicked() {
                            self.open_cd(ui.ctx());
                        }
                        if ui.button("Settings").clicked() {
                            self.open_settings();
                        }
                        let (label, color, tip) = if self.sep.available() {
                            ("Vocal separation: Demucs", t.ok, "New songs are split into vocals and instruments automatically.")
                        } else {
                            (
                                "Vocal separation: basic",
                                t.warn,
                                "Demucs is not installed, so vocals are reduced with a filter. Run scripts/install-demucs.sh for clean separation.",
                            )
                        };
                        ui.label(RichText::new(label).size(12.0).color(color)).on_hover_text(tip);
                    });
                });
                ui.add_space(14.0);
                ui.add(
                    egui::TextEdit::singleline(&mut self.search)
                        .hint_text("Search songs")
                        .font(egui::FontId::proportional(18.0))
                        .margin(egui::Margin::symmetric(20, 13))
                        .desired_width(f32::INFINITY),
                );
                ui.add_space(12.0);
                stage::bulbs(ui, &t);
            });

        egui::CentralPanel::default()
            .frame(egui::Frame::new().fill(t.bg).inner_margin(egui::Margin { left: 28, right: 28, top: 4, bottom: 20 }))
            .show(ui, |ui| {
                if self.importing > 0 {
                    ui.horizontal(|ui| {
                        ui.spinner();
                        ui.label(RichText::new(format!("Adding {} song(s)…", self.importing)).color(t.muted));
                    });
                    ui.add_space(8.0);
                }
                let hovering_files = ui.ctx().input(|i| !i.raw.hovered_files.is_empty());
                if self.entries.is_empty() || hovering_files {
                    self.empty_state(ui, hovering_files);
                    return;
                }
                let q = self.search.to_lowercase();
                let mut action: Option<(String, &'static str)> = None;
                let entries: Vec<Entry> = self
                    .entries
                    .iter()
                    .filter(|e| q.is_empty() || format!("{} {}", e.song.title, e.song.artist).to_lowercase().contains(&q))
                    .cloned()
                    .collect();
                // A wall of covers: as many as fit across, all the same size.
                let room = ui.available_width() - 14.0; // the scroll bar
                let cols = ((room + GAP) / (CARD_MIN + GAP)).floor().max(1.0) as usize;
                let side = (room - GAP * (cols - 1) as f32) / cols as f32;
                ui.spacing_mut().item_spacing = vec2(GAP, GAP);
                egui::ScrollArea::vertical().auto_shrink([false, false]).show_rows(ui, side + CARD_TEXT, entries.len().div_ceil(cols), |ui, rows| {
                    for row in rows {
                        ui.horizontal_top(|ui| {
                            for e in entries.iter().skip(row * cols).take(cols) {
                                ui.allocate_ui_with_layout(vec2(side, side + CARD_TEXT), Layout::top_down(Align::Min), |ui| {
                                    ui.set_min_size(vec2(side, side + CARD_TEXT));
                                    ui.set_max_width(side);
                                    ui.push_id(&e.song.id, |ui| {
                                        if let Some(act) = self.song_card(ui, e, side) {
                                            action = Some((e.song.id.clone(), act));
                                        }
                                    });
                                });
                            }
                        });
                    }
                });
                if let Some((id, act)) = action {
                    match act {
                        "sing" => self.nav = Some(Nav::Sing(id)),
                        "edit" => self.nav = Some(Nav::Edit(id)),
                        "split" => {
                            self.sep.enqueue(&self.lib, &id);
                            self.toast("Vocal separation started");
                            self.rescan();
                        }
                        "arm" => self.armed_delete = Some((id, Instant::now())),
                        "delete" => {
                            let running = self.entries.iter().any(|e| e.song.id == id && e.song.stems.state == "running");
                            if running {
                                self.toast_err("Wait for vocal separation to finish first");
                            } else if let Err(e) = self.lib.delete(&id) {
                                self.toast_err(format!("Could not delete: {e}"));
                            } else {
                                self.toast("Song deleted");
                            }
                            self.armed_delete = None;
                            self.rescan();
                        }
                        _ => {}
                    }
                }
            });
    }

    /// One song on the wall: its cover (click to sing), names, tags and actions. Returns the
    /// action chosen, if any.
    fn song_card(&mut self, ui: &mut egui::Ui, e: &Entry, side: f32) -> Option<&'static str> {
        let t = self.t.clone();
        let s = &e.song;
        let mut action = None;
        ui.spacing_mut().item_spacing = vec2(6.0, 4.0);
        let (rect, r) = ui.allocate_exact_size(vec2(side, side), Sense::click());
        r.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Button, s.playable(), format!("Sing {}", s.title)));
        if r.clicked() && s.playable() {
            action = Some("sing");
        }
        let p = ui.painter().clone();
        match self.covers.get(ui.ctx(), &self.lib, s) {
            Some(c) => {
                p.add(stage::rounded(&c.image, rect, 14));
            }
            None => stage::sleeve(self, &p, rect, &s.title),
        }
        if !s.playable() {
            p.rect_filled(rect, 14.0, t.bg.gamma_multiply(0.6));
        } else if r.hovered() || r.has_focus() {
            p.rect_stroke(rect, 14.0, (4.0, t.accent), egui::StrokeKind::Inside);
            let c = rect.max - vec2(38.0, 38.0);
            p.circle_filled(c, 26.0, t.accent);
            p.text(c + vec2(1.0, 0.0), stage::CENTER, "▶", egui::FontId::proportional(20.0), t.accent_ink);
            ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
        }
        if let Some(b) = s.extra.get("bestScore") {
            let sc = b.get("score").and_then(|v| v.as_u64()).unwrap_or(0);
            let g = b.get("grade").and_then(|v| v.as_str()).unwrap_or("");
            let lv = b.get("level").and_then(|v| v.as_str()).map(|k| format!(" ({})", crate::score::level(k).name)).unwrap_or_default();
            let text = p.layout_no_wrap(format!("Best {sc} · {g}{lv}"), self.lyric_font(12.0), t.stage_accent);
            let badge = Rect::from_min_size(rect.min + vec2(10.0, 10.0), text.size() + vec2(16.0, 6.0));
            p.rect_filled(badge, 12.0, t.ink);
            p.galley(badge.min + vec2(8.0, 3.0), text, t.stage_accent);
        }
        ui.add_space(4.0);
        stage::clipped_label(ui, RichText::new(&s.title).font(self.lyric_font(17.0)));
        let mut sub = if s.artist.is_empty() { "Unknown artist".to_string() } else { s.artist.clone() };
        if let Some(d) = s.duration {
            sub.push_str(&format!(" · {}", fmt_time(d)));
        }
        stage::clipped_label(ui, RichText::new(sub).size(13.5).color(t.muted));
        let st = s.stems.state.as_str();
        ui.horizontal_wrapped(|ui| {
            match st {
                _ if s.is_karaoke() => match s.fetch_state() {
                    Some("done") => self.tag(ui, "Karaoke track", t.ok),
                    Some("error") => self.tag(ui, "Download failed", t.err),
                    _ => self.tag(ui, "Downloading", t.accent),
                },
                "done" => self.tag(ui, "Studio stems", t.ok),
                "running" => self.tag(ui, &format!("Separating {}%", s.stems.progress.unwrap_or(0)), t.accent),
                "queued" => self.tag(ui, "Queued", t.accent),
                "error" => {
                    let msg = s.stems.error.clone().unwrap_or_default();
                    ui.scope(|ui| self.tag(ui, "Separation failed", t.err)).response.on_hover_text(msg);
                }
                _ => self.tag(ui, "Basic vocal cut", t.muted),
            }
            match e.lyrics {
                LyricsState::Synced => self.tag(ui, "Synced lyrics", t.ok),
                LyricsState::Plain => self.tag(ui, "Lyrics not synced", t.warn),
                LyricsState::None => self.tag(ui, "No lyrics", t.warn),
            }
        });
        ui.horizontal(|ui| {
            ui.spacing_mut().button_padding = vec2(6.0, 4.0);
            let small = |text: &str| RichText::new(text).size(13.0).color(t.muted);
            if ui.add(egui::Button::new(small("Lyrics")).frame(false)).clicked() {
                action = Some("edit");
            }
            if !s.is_karaoke() && self.sep.available() && (st == "none" || st == "error" || st.is_empty()) {
                let label = if st == "error" { "Retry split" } else { "Split vocals" };
                if ui.add(egui::Button::new(small(label)).frame(false)).clicked() {
                    action = Some("split");
                }
            }
            let armed = self.armed_delete.as_ref().is_some_and(|(id, at)| id == &s.id && at.elapsed() < Duration::from_secs(3));
            let del = if armed { small("Confirm delete").color(t.err) } else { small("Delete") };
            if ui.add(egui::Button::new(del).frame(false)).clicked() {
                action = Some(if armed { "delete" } else { "arm" });
            }
        });
        action
    }

    fn empty_state(&mut self, ui: &mut egui::Ui, hovering: bool) {
        let t = &self.t;
        let rect = ui.available_rect_before_wrap().shrink(4.0);
        let color = if hovering { t.accent } else { t.line };
        ui.painter().rect_stroke(rect, 16.0, (2.0, color), egui::StrokeKind::Inside);
        let c = rect.center();
        let p = ui.painter();
        let title = if hovering { "Drop to add to the library" } else { "Drop audio files here to start" };
        p.text(c - vec2(0.0, 18.0), egui::Align2::CENTER_CENTER, title, egui::FontId::proportional(22.0), if hovering { t.accent } else { t.text });
        p.text(
            c + vec2(0.0, 16.0),
            egui::Align2::CENTER_CENTER,
            "MP3, FLAC, WAV, M4A, OGG, AIFF, or .cda tracks from a CD in the drive. Name files \"Artist - Title.mp3\" and the title fills itself in.",
            egui::FontId::proportional(14.0),
            t.muted,
        );
    }
}

pub fn fmt_time(t: f64) -> String {
    let t = t.max(0.0) as u64;
    format!("{}:{:02}", t / 60, t % 60)
}
