//! Karaoke for Linux (made for Omarchy / Hyprland), also runs on macOS.

mod app;
mod audio;
mod dsp;
mod library;
mod lrc;
mod lyrics_search;
mod separation;
mod settings;
mod theme;
mod ui_edit;
mod ui_library;
mod ui_sing;

fn main() -> eframe::Result {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!(
            "karaoke [--fullscreen]\n\n\
             Songs live in {}\n\
             Env: KARAOKE_LIBRARY, KARAOKE_DEMUCS, KARAOKE_DEMUCS_MODEL, KARAOKE_DEMUCS_DEVICE",
            library::Library::open().map(|l| l.root.display().to_string()).unwrap_or_default()
        );
        return Ok(());
    }
    let fullscreen = args.iter().any(|a| a == "--fullscreen");
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("Karaoke")
            .with_app_id("karaoke") // Hyprland: windowrule = ..., class:^(karaoke)$
            .with_inner_size([1280.0, 800.0])
            .with_min_inner_size([760.0, 500.0])
            .with_fullscreen(fullscreen)
            .with_drag_and_drop(true),
        ..Default::default()
    };
    eframe::run_native(
        "Karaoke",
        options,
        Box::new(move |cc| Ok(Box::new(app::KaraokeApp::new(cc, fullscreen)))),
    )
}
