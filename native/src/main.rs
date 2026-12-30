//! Karaoke for Linux (made for Omarchy / Hyprland), also runs on macOS.

mod app;
mod audio;
mod cd;
mod dsp;
mod duet;
mod library;
mod lrc;
mod lyrics_search;
mod pitch;
mod romanize;
mod score;
mod separation;
mod settings;
mod stage;
mod theme;
mod ui_edit;
mod ui_library;
mod ui_score;
mod ui_sing;

fn main() -> eframe::Result {
    let args: Vec<String> = std::env::args().collect();
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!(
            "karaoke [--fullscreen]\nkaraoke --import FILE...   (audio files, AIFF, or .cda tracks from a CD in the drive)\n\n\
             Songs live in {}\n\
             Env: KARAOKE_LIBRARY, KARAOKE_CD_DEVICE, KARAOKE_DEMUCS, KARAOKE_DEMUCS_MODEL, KARAOKE_DEMUCS_DEVICE",
            library::Library::open().map(|l| l.root.display().to_string()).unwrap_or_default()
        );
        return Ok(());
    }
    // karaoke --import FILE...   add songs (or rip .cda tracks) without opening the window
    if let Some(i) = args.iter().position(|a| a == "--import") {
        let lib = library::Library::open().expect("could not open the library");
        let mut failed = false;
        for f in &args[i + 1..] {
            match lib.import(std::path::Path::new(f)) {
                Ok(s) => println!("added  {}  ({})", s.title, s.id),
                Err(e) => {
                    eprintln!("failed {f}: {e}");
                    failed = true;
                }
            }
        }
        std::process::exit(i32::from(failed));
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
