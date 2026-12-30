//! App state, navigation between views, and things shared by every view.

use crate::audio::{DeviceInfo, Engine};
use crate::library::{Entry, Library, Song};
use crate::lrc::{Line, Lyrics};
use crate::lyrics_search::Hit;
use crate::separation::Separator;
use crate::settings::Settings;
use crate::theme::Theme;
use egui::{Color32, FontFamily, FontId, RichText};
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::time::{Duration, Instant};

pub enum View {
    Library,
    Sing(SingState),
    Edit(EditState),
}

pub enum Nav {
    Library,
    Sing(String),
    Edit(String),
}

pub struct SingState {
    pub song: Song,
    pub lyrics: Lyrics,
    /// The lyrics on screen: Korean romanized unless chosen otherwise. Scoring uses `lyrics`.
    pub shown: Lyrics,
    pub ready: bool,
    pub last_activity: Instant,
    pub seek_drag: Option<f64>,
    pub mic_panel: bool,
    pub offset_changed: Option<Instant>,
    // Scoring
    pub melody: Option<crate::pitch::Melody>,
    pub melody_rx: Option<Receiver<Result<crate::pitch::Melody, String>>>,
    pub melody_note: String,
    /// Who is scored: one singer, or two in a duet.
    pub voices: Vec<crate::ui_score::Voice>,
    /// What each mic hears.
    pub ears: [crate::ui_score::Ear; 2],
    /// A duet: who sings each lyric line.
    pub parts: Option<crate::duet::Marks>,
    /// The song's own marks are used, not a quick split.
    pub marked: bool,
    /// Readings in a row with the same sound on both channels.
    pub same_mic: u32,
    pub pops: [Option<(&'static str, u32, Instant)>; 2],
    pub card: Option<crate::ui_score::Card>,
}

pub struct EditState {
    pub song: Song,
    pub title: String,
    pub artist: String,
    pub text: String,
    pub lines: Vec<Line>,
    /// Duet: who sings each line.
    pub parts: crate::duet::Marks,
    pub target: usize,
    pub dirty: bool,
    pub ready: bool,
    pub vocal: f32,
    pub seek_drag: Option<f64>,
    pub scroll_to_target: bool,
    pub search: Option<SearchState>,
}

pub struct SearchState {
    pub query: String,
    pub rx: Option<Receiver<Result<Vec<Hit>, String>>>,
    pub results: Option<Result<Vec<Hit>, String>>,
}

/// The "From CD" window.
pub struct CdWindow {
    pub rx: Option<Receiver<Result<crate::cd::Disc, String>>>,
    pub disc: Option<Result<crate::cd::Disc, String>>,
    pub selected: Vec<bool>,
    pub artist: String,
}

pub struct Toast {
    pub text: String,
    pub error: bool,
    pub until: Instant,
}

pub struct KaraokeApp {
    pub t: Theme,
    pub lib: Library,
    pub entries: Vec<Entry>,
    pub last_scan: Instant,
    pub engine: Engine,
    pub sep: Separator,
    pub settings: Settings,
    pub view: View,
    pub nav: Option<Nav>,
    pub search: String,
    pub toasts: Vec<Toast>,
    pub import_tx: Sender<Result<Song, String>>,
    pub import_rx: Receiver<Result<Song, String>>,
    pub importing: usize,
    pub armed_delete: Option<(String, Instant)>,
    pub show_settings: bool,
    pub outputs: Vec<DeviceInfo>,
    pub inputs: Vec<DeviceInfo>,
    /// Why duets are off, when they were asked for.
    pub duet_note: Option<String>,
    pub lyric_family: FontFamily,
    pub start_fullscreen: bool,
    pub cd: Option<CdWindow>,
    pub covers: crate::stage::Covers,
}

impl KaraokeApp {
    pub fn new(cc: &eframe::CreationContext<'_>, start_fullscreen: bool) -> Self {
        let t = Theme::detect();
        let lyric_family = install_fonts(&cc.egui_ctx);
        apply_style(&cc.egui_ctx, &t);

        let lib = Library::open().expect("could not create the library folder");
        for (moved, kept) in lib.dedupe() {
            eprintln!("karaoke: \"{moved}\" duplicated \"{kept}\": moved to {}", lib.root.join(".trash").display());
        }
        let settings = Settings::load();
        let engine = Engine::new(settings.output_device.as_deref(), settings.low_latency);
        engine.set_vocal(settings.vocal_level);
        engine.set_music(settings.music);
        engine.set_mic_volume(settings.mic_volume);
        engine.set_mic_reverb(settings.mic_reverb);
        engine.set_mic_monitor(settings.setup != "home" && settings.mic_monitor);
        let sep = Separator::start(lib.clone());
        let (import_tx, import_rx) = channel();
        let mut app = Self {
            t,
            entries: lib.list(),
            lib,
            last_scan: Instant::now(),
            engine,
            sep,
            settings,
            view: View::Library,
            nav: None,
            search: String::new(),
            toasts: Vec::new(),
            import_tx,
            import_rx,
            importing: 0,
            armed_delete: None,
            show_settings: false,
            outputs: Vec::new(),
            inputs: Vec::new(),
            duet_note: None,
            lyric_family,
            start_fullscreen,
            cd: None,
            covers: Default::default(),
        };
        if let Some(e) = app.engine.output_error.clone() {
            app.toast_err(e);
        }
        app
    }

    pub fn toast(&mut self, text: impl Into<String>) {
        self.toasts.push(Toast { text: text.into(), error: false, until: Instant::now() + Duration::from_secs(3) });
    }

    pub fn toast_err(&mut self, text: impl Into<String>) {
        self.toasts.push(Toast { text: text.into(), error: true, until: Instant::now() + Duration::from_secs(7) });
    }

    pub fn rescan(&mut self) {
        self.entries = self.lib.list();
        self.last_scan = Instant::now();
    }

    pub fn save_settings(&mut self) {
        self.settings.vocal_level = self.engine.vocal();
        self.settings.music = self.engine.music();
        self.settings.save();
    }

    pub fn lyric_font(&self, size: f32) -> FontId {
        FontId::new(size, self.lyric_family.clone())
    }

    /// Copy files into the library on a background thread.
    pub fn import_files(&mut self, files: Vec<PathBuf>) {
        let files: Vec<PathBuf> = files
            .into_iter()
            .filter(|p| {
                p.extension()
                    .and_then(|e| e.to_str())
                    .is_some_and(|e| crate::library::IMPORT_EXT.contains(&e.to_lowercase().as_str()))
            })
            .collect();
        if files.is_empty() {
            self.toast_err("Those are not audio files (MP3, FLAC, WAV, M4A, OGG, OPUS, AIFF or CD .cda tracks)");
            return;
        }
        if files.iter().any(|f| f.extension().is_some_and(|e| e.eq_ignore_ascii_case("cda"))) {
            self.toast("Ripping from the CD. This takes about a minute per track.");
        }
        self.importing += files.len();
        let lib = self.lib.clone();
        let tx = self.import_tx.clone();
        std::thread::spawn(move || {
            for f in files {
                let name = f.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_default();
                let _ = tx.send(lib.import(&f).map_err(|e| format!("{name}: {e}")));
            }
        });
    }

    pub fn pick_files(&mut self) {
        if let Some(files) = rfd::FileDialog::new()
            .set_title("Add songs")
            .add_filter("Audio", crate::library::IMPORT_EXT)
            .pick_files()
        {
            self.import_files(files);
        }
    }

    /// Background work and housekeeping, once per frame.
    fn poll(&mut self, ctx: &egui::Context) {
        while let Ok(r) = self.import_rx.try_recv() {
            self.importing = self.importing.saturating_sub(1);
            match r {
                Ok(song) => {
                    self.toast(format!("Added {}", song.title));
                    if self.sep.available() {
                        self.sep.enqueue(&self.lib, &song.id);
                    }
                    self.rescan();
                }
                Err(e) => self.toast_err(e),
            }
        }
        let busy = self.entries.iter().any(|e| matches!(e.song.stems.state.as_str(), "queued" | "running"));
        let every = if busy { Duration::from_secs(2) } else { Duration::from_secs(15) };
        if matches!(self.view, View::Library) && self.last_scan.elapsed() > every {
            self.rescan();
        }
        if busy || self.importing > 0 {
            ctx.request_repaint_after(Duration::from_millis(500));
        }
        let dropped: Vec<PathBuf> = ctx.input(|i| i.raw.dropped_files.iter().map(|f| f.path().to_path_buf()).filter(|p| !p.as_os_str().is_empty()).collect());
        if !dropped.is_empty() {
            self.import_files(dropped);
        }
        self.toasts.retain(|t| t.until > Instant::now());
    }

    /// Leave the current view and enter another.
    fn navigate(&mut self, ctx: &egui::Context, nav: Nav) {
        let old = std::mem::replace(&mut self.view, View::Library);
        match old {
            View::Sing(s) => {
                self.engine.stop();
                if s.offset_changed.is_some() {
                    let off = s.song.offset;
                    let _ = self.lib.update(&s.song.id, |m| m.offset = off);
                }
                if ctx.input(|i| i.viewport().fullscreen.unwrap_or(false)) && !self.start_fullscreen {
                    ctx.send_viewport_cmd(egui::ViewportCommand::Fullscreen(false));
                }
            }
            View::Edit(e) => {
                self.engine.stop();
                self.engine.set_vocal(self.settings.vocal_level);
                if e.dirty {
                    self.save_edit(&e);
                }
            }
            View::Library => {}
        }
        self.view = match nav {
            Nav::Library => {
                self.rescan();
                View::Library
            }
            Nav::Sing(id) => match self.lib.read(&id) {
                Ok(song) if !song.playable() => {
                    self.toast_err("This karaoke track is still downloading (or its download failed). Check the web app.".to_string());
                    self.rescan();
                    View::Library
                }
                Ok(song) => {
                    let lyrics = crate::lrc::parse(&self.lib.lyrics(&id), false);
                    let shown = crate::romanize::shown(&lyrics, self.settings.korean_hangul);
                    self.engine.load(self.lib.original_path(&song), self.lib.stem_paths(&song), song.is_karaoke());
                    if self.settings.fullscreen_when_singing {
                        ctx.send_viewport_cmd(egui::ViewportCommand::Fullscreen(true));
                    }
                    View::Sing(SingState {
                        song,
                        lyrics,
                        shown,
                        ready: false,
                        last_activity: Instant::now(),
                        seek_drag: None,
                        mic_panel: false,
                        offset_changed: None,
                        melody: None,
                        melody_rx: None,
                        melody_note: String::new(),
                        voices: Vec::new(),
                        ears: Default::default(),
                        parts: None,
                        marked: false,
                        same_mic: 0,
                        pops: [None; 2],
                        card: None,
                    })
                }
                Err(e) => {
                    self.toast_err(format!("Could not open song: {e}"));
                    View::Library
                }
            },
            Nav::Edit(id) => match self.lib.read(&id) {
                Ok(song) => {
                    let text = self.lib.lyrics(&id);
                    let lines = crate::lrc::parse(&text, true).lines;
                    let saved = song.extra.get("duet").and_then(|v| v.as_str());
                    let parts = saved.and_then(|s| crate::duet::read_marks(s, &lines)).unwrap_or_else(|| vec![None; lines.len()]);
                    let target = lines.iter().position(|l| l.time.is_none()).unwrap_or(0);
                    self.engine.load(self.lib.original_path(&song), self.lib.stem_paths(&song), song.is_karaoke());
                    let search = text.trim().is_empty().then(|| SearchState {
                        query: [song.artist.as_str(), song.title.as_str()]
                            .iter()
                            .filter(|s| !s.is_empty())
                            .copied()
                            .collect::<Vec<_>>()
                            .join(" "),
                        rx: None,
                        results: None,
                    });
                    View::Edit(EditState {
                        title: song.title.clone(),
                        artist: song.artist.clone(),
                        song,
                        text,
                        lines,
                        parts,
                        target,
                        dirty: false,
                        ready: false,
                        vocal: 1.0,
                        seek_drag: None,
                        scroll_to_target: true,
                        search,
                    })
                }
                Err(e) => {
                    self.toast_err(format!("Could not open song: {e}"));
                    View::Library
                }
            },
        };
    }

    pub fn save_edit(&mut self, e: &EditState) -> bool {
        let (title, artist) = (e.title.trim().to_string(), e.artist.trim().to_string());
        let duet = crate::duet::write_marks(&e.parts, &e.lines);
        let r = self.lib.save_lyrics(&e.song.id, &e.text).and_then(|_| {
            self.lib.update(&e.song.id, |s| {
                if !title.is_empty() {
                    s.title = title;
                }
                s.artist = artist;
                match duet {
                    Some(d) => s.extra.insert("duet".into(), d.into()),
                    None => s.extra.remove("duet"),
                };
            })
        });
        match r {
            Ok(_) => true,
            Err(err) => {
                self.toast_err(format!("Could not save: {err}"));
                false
            }
        }
    }

    fn draw_toasts(&self, ctx: &egui::Context) {
        if self.toasts.is_empty() {
            return;
        }
        egui::Area::new(egui::Id::unique("toasts"))
            .anchor(egui::Align2::CENTER_BOTTOM, [0.0, -24.0])
            .order(egui::Order::Tooltip)
            .interactable(false)
            .show(ctx, |ui| {
                for t in &self.toasts {
                    egui::Frame::new()
                        .fill(self.t.panel2)
                        .stroke((1.0, if t.error { self.t.err } else { self.t.line }))
                        .corner_radius(8)
                        .inner_margin(egui::Margin::symmetric(16, 10))
                        .show(ui, |ui| ui.label(RichText::new(&t.text).color(self.t.text)));
                    ui.add_space(6.0);
                }
            });
        ctx.request_repaint_after(Duration::from_millis(250));
    }

    fn draw_settings(&mut self, ctx: &egui::Context) {
        let mut open = self.show_settings;
        let mut reopen = false;
        egui::Window::new("Settings")
            .open(&mut open)
            .collapsible(false)
            .resizable(false)
            .default_width(520.0)
            .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
            .show(ctx, |ui| {
                ui.spacing_mut().item_spacing.y = 10.0;
                ui.heading("Sound");
                let current = self
                    .settings
                    .output_device
                    .as_ref()
                    .and_then(|id| self.outputs.iter().find(|d| &d.id == id).map(|d| d.name.clone()))
                    .unwrap_or_else(|| format!("System default ({})", self.engine.output_name));
                ui.horizontal(|ui| {
                    ui.label("Output");
                    egui::ComboBox::from_id_salt("out-dev").width(360.0).selected_text(current).show_ui(ui, |ui| {
                        if ui.selectable_label(self.settings.output_device.is_none(), "System default").clicked() {
                            self.settings.output_device = None;
                            reopen = true;
                        }
                        for d in &self.outputs {
                            let sel = self.settings.output_device.as_deref() == Some(d.id.as_str());
                            if ui.selectable_label(sel, &d.name).clicked() {
                                self.settings.output_device = Some(d.id.clone());
                                reopen = true;
                            }
                        }
                    });
                });
                if ui
                    .checkbox(&mut self.settings.low_latency, "Low-latency audio (for a mic through the computer)")
                    .changed()
                {
                    reopen = true;
                }
                ui.label(
                    RichText::new(format!(
                        "{} Hz · {:.0} ms output delay{}",
                        self.engine.rate,
                        self.engine.latency_ms(),
                        if cfg!(feature = "pipewire") { " · PipeWire" } else { "" }
                    ))
                    .color(self.t.muted),
                );
                ui.checkbox(&mut self.settings.fullscreen_when_singing, "Go full screen when a song starts");

                ui.separator();
                ui.heading("Vocal separation");
                if self.sep.available() {
                    ui.label(RichText::new(format!("Demucs is ready (model {}).", self.sep.model)).color(self.t.ok));
                } else {
                    ui.label(
                        RichText::new("Demucs is not installed. Songs use the basic in-app vocal cut.").color(self.t.warn),
                    );
                    ui.label(RichText::new("Install it with scripts/install-demucs.sh, then check again.").color(self.t.muted));
                }
                if ui.button("Check again").clicked() {
                    self.sep.recheck();
                }

                ui.separator();
                ui.heading("Library");
                ui.label(RichText::new(self.lib.root.display().to_string()).monospace().color(self.t.muted));
                if ui.button("Open library folder").clicked() {
                    let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
                    let _ = std::process::Command::new(opener).arg(&self.lib.root).spawn();
                }
                ui.label(RichText::new(format!("Colours: {}", self.t.source)).color(self.t.muted));
            });
        if reopen {
            let id = self.settings.output_device.clone();
            if !self.engine.open_output(id.as_deref(), self.settings.low_latency) {
                let e = self.engine.output_error.clone().unwrap_or_default();
                self.toast_err(e);
            }
            self.save_settings();
        }
        if !open {
            self.save_settings();
        }
        self.show_settings = open;
    }

    pub fn open_settings(&mut self) {
        self.outputs = Engine::output_devices();
        self.show_settings = true;
    }

    pub fn open_cd(&mut self, ctx: &egui::Context) {
        let (tx, rx) = channel();
        let ctx = ctx.clone();
        std::thread::spawn(move || {
            let _ = tx.send(crate::cd::read_disc());
            ctx.request_repaint();
        });
        self.cd = Some(CdWindow { rx: Some(rx), disc: None, selected: Vec::new(), artist: String::new() });
    }

    fn draw_cd(&mut self, ctx: &egui::Context) {
        let t = self.t.clone();
        let Some(w) = self.cd.as_mut() else { return };
        if let Some(rx) = &w.rx {
            if let Ok(r) = rx.try_recv() {
                if let Ok(d) = &r {
                    w.selected = vec![true; d.tracks.len()];
                    if d.name != "Audio CD" {
                        w.artist = d.name.clone();
                    }
                }
                w.disc = Some(r);
                w.rx = None;
            }
        }
        let mut open = true;
        let mut rip: Option<Vec<crate::cd::Track>> = None;
        let mut retry = false;
        egui::Window::new("Add songs from a CD")
            .open(&mut open)
            .collapsible(false)
            .default_width(460.0)
            .anchor(egui::Align2::CENTER_CENTER, [0.0, 0.0])
            .show(ctx, |ui| match &w.disc {
                None => {
                    ui.horizontal(|ui| {
                        ui.spinner();
                        ui.label("Reading the disc…");
                    });
                }
                Some(Err(e)) => {
                    ui.label(RichText::new(e).color(t.warn));
                    if ui.button("Try again").clicked() {
                        retry = true;
                    }
                }
                Some(Ok(disc)) => {
                    ui.label(RichText::new(format!("{} · {} tracks", disc.name, disc.tracks.len())).color(t.muted));
                    ui.horizontal(|ui| {
                        ui.label("Artist");
                        ui.add(egui::TextEdit::singleline(&mut w.artist).hint_text("Optional").desired_width(260.0));
                    });
                    ui.horizontal(|ui| {
                        if ui.small_button("All").clicked() {
                            w.selected.iter_mut().for_each(|s| *s = true);
                        }
                        if ui.small_button("None").clicked() {
                            w.selected.iter_mut().for_each(|s| *s = false);
                        }
                    });
                    egui::ScrollArea::vertical().max_height(320.0).show(ui, |ui| {
                        for (i, tr) in disc.tracks.iter().enumerate() {
                            let label = format!("Track {:02}    {}", tr.number, crate::ui_library::fmt_time(tr.seconds));
                            ui.checkbox(&mut w.selected[i], RichText::new(label).monospace());
                        }
                    });
                    ui.add_space(6.0);
                    ui.label(
                        RichText::new("Tracks are named \"Track 01\" and so on; rename them in the lyrics editor.")
                            .size(12.0)
                            .color(t.muted),
                    );
                    let n = w.selected.iter().filter(|s| **s).count();
                    let button = egui::Button::new(RichText::new(format!("Rip {n} track(s)")).strong().color(t.accent_ink)).fill(t.accent);
                    if ui.add_enabled(n > 0, button).clicked() {
                        rip = Some(disc.tracks.iter().zip(&w.selected).filter(|(_, s)| **s).map(|(t, _)| t.clone()).collect());
                    }
                }
            });
        let artist = w.artist.clone();
        if retry {
            self.open_cd(ctx);
            return;
        }
        if let Some(tracks) = rip {
            self.importing += tracks.len();
            let (lib, tx) = (self.lib.clone(), self.import_tx.clone());
            std::thread::spawn(move || {
                for tr in tracks {
                    let title = format!("Track {:02}", tr.number);
                    let r = lib.import_cd_track(&tr, &title, &artist).map_err(|e| format!("Track {}: {e}", tr.number));
                    let _ = tx.send(r);
                }
            });
            self.toast("Ripping from the CD. This takes about a minute per track.");
            open = false;
        }
        if !open {
            self.cd = None;
        }
    }

    /// A small rounded status tag.
    pub fn tag(&self, ui: &mut egui::Ui, text: &str, color: Color32) {
        egui::Frame::new()
            .fill(color.gamma_multiply(0.14))
            .corner_radius(10)
            .inner_margin(egui::Margin::symmetric(8, 2))
            .show(ui, |ui| ui.label(RichText::new(text).size(12.0).color(color)));
    }
}

impl eframe::App for KaraokeApp {
    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        self.poll(&ctx);

        let mut view = std::mem::replace(&mut self.view, View::Library);
        match &mut view {
            View::Library => self.library_ui(ui),
            View::Sing(s) => self.sing_ui(ui, s),
            View::Edit(e) => self.edit_ui(ui, e),
        }
        // A view may have been replaced during drawing only through `self.nav`.
        self.view = view;
        if let Some(nav) = self.nav.take() {
            self.navigate(&ctx, nav);
        }
        if self.show_settings {
            self.draw_settings(&ctx);
        }
        if self.cd.is_some() {
            self.draw_cd(&ctx);
        }
        self.draw_toasts(&ctx);
    }

    fn on_exit(&mut self) {
        if let View::Edit(e) = std::mem::replace(&mut self.view, View::Library) {
            if e.dirty {
                self.save_edit(&e);
            }
        }
        self.save_settings();
    }
}

/// The rounded font of the web app, built in: heavy for lyrics and titles, medium for the rest. A
/// Korean font is added behind every font when one is installed, so Hangul (chosen instead of
/// romanized lyrics, or in titles) shows as letters rather than boxes.
fn install_fonts(ctx: &egui::Context) -> FontFamily {
    // (path, face index): Noto Sans CJK collections hold JP, KR, SC, TC, HK in that order.
    let korean = [
        ("/usr/share/fonts/noto-cjk/NotoSansCJK-Bold.ttc", 1),
        ("/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc", 1),
        ("/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc", 1),
        ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", 1),
        ("/usr/share/fonts/TTF/NanumGothicBold.ttf", 0),
        ("/usr/share/fonts/nanum/NanumGothicBold.ttf", 0),
        ("/usr/share/fonts/truetype/nanum/NanumGothicBold.ttf", 0),
        ("/System/Library/Fonts/Supplemental/AppleGothic.ttf", 0),
    ];
    let mut fonts = egui::FontDefinitions::default();
    let heavy = FontFamily::Name("lyrics".into());
    let rounded: [(&str, &'static [u8]); 2] =
        [("rounded", include_bytes!("../assets/rounded-500.ttf")), ("rounded-heavy", include_bytes!("../assets/rounded-800.ttf"))];
    for (name, bytes) in rounded {
        fonts.font_data.insert(name.into(), std::sync::Arc::new(egui::FontData::from_static(bytes)));
    }
    // egui's own fonts stay behind them, for symbols and other scripts.
    let fallback = fonts.families.get(&FontFamily::Proportional).cloned().unwrap_or_default();
    for (family, name) in [(FontFamily::Proportional, "rounded"), (heavy.clone(), "rounded-heavy")] {
        fonts.families.insert(family, std::iter::once(name.to_string()).chain(fallback.clone()).collect());
    }
    if let Some((bytes, index)) = korean.iter().find_map(|(p, i)| std::fs::read(p).ok().map(|b| (b, *i))) {
        let mut data = egui::FontData::from_owned(bytes);
        data.index = index;
        fonts.font_data.insert("korean".into(), std::sync::Arc::new(data));
        for fam in fonts.families.values_mut() {
            fam.push("korean".into());
        }
    }
    ctx.set_fonts(fonts);
    heavy
}

fn apply_style(ctx: &egui::Context, t: &Theme) {
    let mut v = egui::Visuals::dark();
    v.panel_fill = t.bg;
    v.window_fill = t.panel;
    v.extreme_bg_color = t.panel;
    v.faint_bg_color = t.panel;
    v.override_text_color = Some(t.text);
    v.widgets.active.fg_stroke.color = t.text; // strong text
    v.hyperlink_color = t.accent;
    v.selection.bg_fill = t.accent.gamma_multiply(0.35);
    v.selection.stroke.color = t.accent;
    v.window_stroke.color = t.line;
    v.widgets.noninteractive.bg_stroke.color = t.line;
    v.widgets.inactive.weak_bg_fill = t.panel2;
    v.widgets.inactive.bg_fill = t.panel2;
    v.widgets.hovered.weak_bg_fill = t.line;
    v.widgets.hovered.bg_fill = t.line;
    v.widgets.active.weak_bg_fill = t.line;
    v.slider_trailing_fill = true;
    for w in [&mut v.widgets.inactive, &mut v.widgets.hovered, &mut v.widgets.active, &mut v.widgets.open] {
        w.corner_radius = egui::CornerRadius::same(8);
    }
    ctx.set_visuals(v);
    ctx.all_styles_mut(|s| {
        s.spacing.button_padding = egui::vec2(12.0, 6.0);
        s.spacing.item_spacing = egui::vec2(8.0, 6.0);
        s.spacing.interact_size.y = 30.0;
        s.text_styles.insert(egui::TextStyle::Body, FontId::proportional(15.0));
        s.text_styles.insert(egui::TextStyle::Button, FontId::proportional(15.0));
        s.text_styles.insert(egui::TextStyle::Heading, FontId::proportional(20.0));
    });
}
