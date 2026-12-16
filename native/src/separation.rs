//! Vocal separation with Demucs, run as an external command one song at a time.
//! Progress is written to meta.json, which the UI re-reads.

use crate::library::Library;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub struct Separator {
    tx: Sender<String>,
    pub demucs: Arc<Mutex<Option<String>>>,
    pub model: String,
}

impl Separator {
    pub fn start(lib: Library) -> Self {
        let model = std::env::var("KARAOKE_DEMUCS_MODEL").unwrap_or_else(|_| "htdemucs".into());
        let demucs = Arc::new(Mutex::new(None));
        let (tx, rx) = channel::<String>();
        {
            let demucs = demucs.clone();
            let model = model.clone();
            let lib = lib.clone();
            let tx = tx.clone();
            std::thread::spawn(move || {
                *demucs.lock().unwrap() = find_demucs();
                // Resume jobs that were cut short when the app last closed.
                for e in lib.list() {
                    if matches!(e.song.stems.state.as_str(), "queued" | "running") {
                        let _ = lib.update(&e.song.id, |s| {
                            s.stems.state = "queued".into();
                            s.stems.progress = Some(0);
                        });
                        let _ = tx.send(e.song.id);
                    }
                }
                for id in rx {
                    let bin = demucs.lock().unwrap().clone().or_else(find_demucs);
                    if let Err(e) = run(&lib, &id, bin.as_deref(), &model) {
                        let _ = lib.update(&id, |s| {
                            s.stems.state = "error".into();
                            s.stems.error = Some(e);
                        });
                    }
                }
            });
        }
        Self { tx, demucs, model }
    }

    pub fn available(&self) -> bool {
        self.demucs.lock().unwrap().is_some()
    }

    pub fn recheck(&self) {
        let d = self.demucs.clone();
        std::thread::spawn(move || *d.lock().unwrap() = find_demucs());
    }

    pub fn enqueue(&self, lib: &Library, id: &str) {
        let _ = lib.update(id, |s| {
            s.stems.state = "queued".into();
            s.stems.progress = Some(0);
            s.stems.error = None;
        });
        let _ = self.tx.send(id.to_string());
    }
}

fn find_demucs() -> Option<String> {
    let home = std::env::var("HOME").unwrap_or_default();
    let candidates = [
        std::env::var("KARAOKE_DEMUCS").ok(),
        Some("demucs".to_string()),
        Some(format!("{home}/.local/bin/demucs")),
    ];
    candidates.into_iter().flatten().find(|c| {
        Command::new(c)
            .arg("--help")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
    })
}

fn run(lib: &Library, id: &str, bin: Option<&str>, model: &str) -> Result<(), String> {
    let bin = bin.ok_or("Demucs is not installed. Run scripts/install-demucs.sh.")?;
    let song = lib.read(id).map_err(|e| e.to_string())?;
    let dir = lib.dir(id);
    let input = dir.join(&song.original);
    let out_root = dir.join(".stems-tmp");
    let _ = std::fs::remove_dir_all(&out_root);
    lib.update(id, |s| {
        s.stems.state = "running".into();
        s.stems.progress = Some(0);
        s.stems.error = None;
        s.stems.model = Some(model.to_string());
    })
    .map_err(|e| e.to_string())?;

    let mut cmd = Command::new(bin);
    cmd.args(["--two-stems=vocals", "-n", model, "--mp3", "--mp3-bitrate", "256", "-o"])
        .arg(&out_root);
    if let Ok(dev) = std::env::var("KARAOKE_DEMUCS_DEVICE") {
        cmd.args(["-d", &dev]);
    }
    cmd.arg(&input).stdout(Stdio::null()).stderr(Stdio::piped());
    let started = Instant::now();
    let mut child = cmd.spawn().map_err(|e| format!("Could not start Demucs: {e}"))?;

    // tqdm writes "45%|████" with carriage returns; scan raw chunks.
    let mut stderr = child.stderr.take().unwrap();
    let mut tail = String::new();
    let mut last = Instant::now() - Duration::from_secs(5);
    let mut buf = [0u8; 4096];
    while let Ok(n) = stderr.read(&mut buf) {
        if n == 0 {
            break;
        }
        let text = String::from_utf8_lossy(&buf[..n]);
        tail.push_str(&text);
        if tail.len() > 4000 {
            tail = tail[tail.len() - 4000..].to_string();
            while !tail.is_char_boundary(0) {
                tail.remove(0);
            }
        }
        if let Some(p) = last_percent(&text) {
            if last.elapsed() > Duration::from_secs(1) {
                last = Instant::now();
                let _ = lib.update(id, |s| s.stems.progress = Some(p.min(99)));
            }
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    if !status.success() {
        let _ = std::fs::remove_dir_all(&out_root);
        let lines: Vec<&str> = tail.trim().lines().collect();
        let last_lines = lines[lines.len().saturating_sub(4)..].join("\n");
        return Err(format!("Demucs failed ({status}):\n{last_lines}"));
    }
    let stem_dir: PathBuf = out_root.join(model).join(Path::new(&song.original).file_stem().unwrap_or_default());
    std::fs::rename(stem_dir.join("no_vocals.mp3"), dir.join("instrumental.mp3")).map_err(|e| e.to_string())?;
    std::fs::rename(stem_dir.join("vocals.mp3"), dir.join("vocals.mp3")).map_err(|e| e.to_string())?;
    let _ = std::fs::remove_dir_all(&out_root);
    let _ = std::fs::remove_file(dir.join("melody.json")); // re-extract from the clean vocals
    lib.update(id, |s| {
        s.stems.state = "done".into();
        s.stems.progress = Some(100);
        s.stems.seconds = Some(started.elapsed().as_secs());
    })
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn last_percent(text: &str) -> Option<u32> {
    let b = text.as_bytes();
    let mut found = None;
    for i in 0..b.len().saturating_sub(1) {
        if b[i] == b'%' && b[i + 1] == b'|' {
            let mut j = i;
            while j > 0 && b[j - 1].is_ascii_digit() && i - j < 3 {
                j -= 1;
            }
            if j < i {
                found = text[j..i].parse().ok();
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_tqdm() {
        assert_eq!(super::last_percent(" 12%|██   | 3/20\r 45%|████ | 9/20"), Some(45));
        assert_eq!(super::last_percent("no progress"), None);
    }
}
