//! Library view: the song list.

use crate::app::{KaraokeApp, Nav};
use crate::library::LyricsState;
use egui::{Align, Layout, RichText, Sense, vec2};
use std::time::{Duration, Instant};

impl KaraokeApp {
    pub fn library_ui(&mut self, ui: &mut egui::Ui) {
        let t = self.t.clone();
        egui::Panel::top("lib-top")
            .frame(egui::Frame::new().fill(t.bg).inner_margin(egui::Margin { left: 28, right: 28, top: 20, bottom: 14 }))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    egui::Frame::new().fill(t.accent).corner_radius(10).inner_margin(egui::Margin::symmetric(11, 5)).show(
                        ui,
                        |ui| ui.label(RichText::new("♪").size(18.0).strong().color(t.accent_ink)),
                    );
                    ui.label(RichText::new("Karaoke").size(22.0).strong());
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
                        ui.add(egui::TextEdit::singleline(&mut self.search).hint_text("Search songs").desired_width(220.0));
                    });
                });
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
                egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
                    for e in &self.entries {
                        let s = &e.song;
                        if !q.is_empty() && !format!("{} {}", s.title, s.artist).to_lowercase().contains(&q) {
                            continue;
                        }
                        let frame = egui::Frame::new()
                            .fill(t.panel)
                            .corner_radius(10)
                            .inner_margin(egui::Margin::symmetric(10, 8))
                            .show(ui, |ui| {
                                ui.set_width(ui.available_width());
                                ui.horizontal(|ui| {
                                    let play = ui.add(
                                        egui::Button::new(RichText::new("▶").size(15.0).color(t.accent))
                                            .min_size(vec2(42.0, 42.0))
                                            .corner_radius(21),
                                    );
                                    if play.clicked() && s.playable() {
                                        action = Some((s.id.clone(), "sing"));
                                    }
                                    ui.vertical(|ui| {
                                        ui.add_space(2.0);
                                        ui.label(RichText::new(&s.title).size(16.0).strong());
                                        let mut sub = if s.artist.is_empty() { "Unknown artist".to_string() } else { s.artist.clone() };
                                        if let Some(d) = s.duration {
                                            sub.push_str(&format!(" · {}", fmt_time(d)));
                                        }
                                        ui.label(RichText::new(sub).size(13.0).color(t.muted));
                                    });
                                    ui.with_layout(Layout::right_to_left(Align::Center), |ui| {
                                        let armed = self
                                            .armed_delete
                                            .as_ref()
                                            .is_some_and(|(id, at)| id == &s.id && at.elapsed() < Duration::from_secs(3));
                                        let del = if armed { RichText::new("Confirm delete").color(t.err) } else { RichText::new("Delete") };
                                        if ui.add(egui::Button::new(del).frame(false)).clicked() {
                                            action = Some((s.id.clone(), if armed { "delete" } else { "arm" }));
                                        }
                                        let st = s.stems.state.as_str();
                                        if !s.is_karaoke() && self.sep.available() && (st == "none" || st == "error" || st.is_empty()) {
                                            let label = if st == "error" { "Retry split" } else { "Split vocals" };
                                            if ui.add(egui::Button::new(label).frame(false)).clicked() {
                                                action = Some((s.id.clone(), "split"));
                                            }
                                        }
                                        if ui.add(egui::Button::new("Lyrics").frame(false)).clicked() {
                                            action = Some((s.id.clone(), "edit"));
                                        }
                                        ui.add_space(10.0);
                                        if let Some(b) = s.extra.get("bestScore") {
                                            let sc = b.get("score").and_then(|v| v.as_u64()).unwrap_or(0);
                                            let g = b.get("grade").and_then(|v| v.as_str()).unwrap_or("");
                                            let lv = b.get("level").and_then(|v| v.as_str()).map(|k| format!(" ({})", crate::score::level(k).name)).unwrap_or_default();
                                            self.tag(ui, &format!("Best {sc} · {g}{lv}"), t.text);
                                        }
                                        match e.lyrics {
                                            LyricsState::Synced => self.tag(ui, "Synced lyrics", t.ok),
                                            LyricsState::Plain => self.tag(ui, "Lyrics not synced", t.warn),
                                            LyricsState::None => self.tag(ui, "No lyrics", t.warn),
                                        }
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
                                    });
                                });
                            });
                        let row = frame.response.interact(Sense::click());
                        if row.double_clicked() {
                            action = Some((s.id.clone(), "sing"));
                        }
                        ui.add_space(6.0);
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
