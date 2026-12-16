//! Song library on disk. Same layout as the web server, so both apps share one library:
//!   <library>/<id>/meta.json, original.<ext>, instrumental.mp3, vocals.mp3, lyrics.lrc

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Serialises read-modify-write of meta.json between the UI and the separation worker.
static META_LOCK: Mutex<()> = Mutex::new(());

/// Formats stored in the library as they are.
pub const AUDIO_EXT: &[&str] = &["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "webm"];
/// Everything the import accepts: the above, AIFF (converted to WAV) and CD track files (ripped).
pub const IMPORT_EXT: &[&str] = &["mp3", "wav", "flac", "ogg", "m4a", "aac", "opus", "webm", "aif", "aiff", "cda"];

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Stems {
    #[serde(default)]
    pub state: String, // none | queued | running | done | error
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seconds: Option<u64>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Song {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub artist: String,
    pub original: String,
    #[serde(default)]
    pub offset: f64,
    #[serde(default)]
    pub created_at: String,
    #[serde(default)]
    pub stems: Stems,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration: Option<f64>,
    /// Fields written by other versions of the app are kept as they are.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LyricsState {
    None,
    Plain,
    Synced,
}

#[derive(Clone, Debug)]
pub struct Entry {
    pub song: Song,
    pub lyrics: LyricsState,
}

pub fn data_dir() -> PathBuf {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    if cfg!(target_os = "macos") {
        home.join("Library/Application Support/Karaoke")
    } else {
        std::env::var_os("XDG_DATA_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".local/share"))
            .join("karaoke")
    }
}

pub fn config_dir() -> PathBuf {
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."));
    if cfg!(target_os = "macos") {
        home.join("Library/Application Support/Karaoke")
    } else {
        std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .unwrap_or_else(|| home.join(".config"))
            .join("karaoke")
    }
}

#[derive(Clone, Debug)]
pub struct Library {
    pub root: PathBuf,
}

impl Library {
    pub fn open() -> std::io::Result<Self> {
        let root = std::env::var_os("KARAOKE_LIBRARY")
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir().join("library"));
        std::fs::create_dir_all(&root)?;
        Ok(Self { root })
    }

    pub fn dir(&self, id: &str) -> PathBuf {
        self.root.join(id)
    }

    pub fn list(&self) -> Vec<Entry> {
        let mut out = Vec::new();
        let Ok(rd) = std::fs::read_dir(&self.root) else { return out };
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !valid_id(&name) || !e.path().is_dir() {
                continue;
            }
            if let Ok(song) = self.read(&name) {
                let lyrics = lyrics_state(&self.lyrics(&name));
                out.push(Entry { song, lyrics });
            }
        }
        out.sort_by_key(|e| e.song.title.to_lowercase());
        out
    }

    pub fn read(&self, id: &str) -> std::io::Result<Song> {
        let raw = std::fs::read_to_string(self.dir(id).join("meta.json"))?;
        serde_json::from_str(&raw).map_err(std::io::Error::other)
    }

    fn write(&self, song: &Song) -> std::io::Result<()> {
        let file = self.dir(&song.id).join("meta.json");
        let tmp = file.with_extension("json.tmp");
        std::fs::write(&tmp, serde_json::to_string_pretty(song).map_err(std::io::Error::other)?)?;
        std::fs::rename(tmp, file)
    }

    /// Read, change and write a song's meta.json atomically with respect to this process.
    pub fn update(&self, id: &str, f: impl FnOnce(&mut Song)) -> std::io::Result<Song> {
        let _guard = META_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let mut song = self.read(id)?;
        f(&mut song);
        self.write(&song)?;
        Ok(song)
    }

    pub fn lyrics(&self, id: &str) -> String {
        std::fs::read_to_string(self.dir(id).join("lyrics.lrc")).unwrap_or_default()
    }

    pub fn save_lyrics(&self, id: &str, text: &str) -> std::io::Result<()> {
        std::fs::write(self.dir(id).join("lyrics.lrc"), text)
    }

    pub fn original_path(&self, song: &Song) -> PathBuf {
        self.dir(&song.id).join(&song.original)
    }

    pub fn stem_paths(&self, song: &Song) -> Option<(PathBuf, PathBuf)> {
        if song.stems.state != "done" {
            return None;
        }
        let d = self.dir(&song.id);
        let (i, v) = (d.join("instrumental.mp3"), d.join("vocals.mp3"));
        (i.exists() && v.exists()).then_some((i, v))
    }

    /// Add a file to the library as a new song. Audio files are copied as they are; AIFF is
    /// converted to WAV; a `.cda` track file is ripped from the CD in the drive.
    pub fn import(&self, src: &Path) -> std::io::Result<Song> {
        let ext = src
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_lowercase())
            .unwrap_or_default();
        let stem = src.file_stem().and_then(|s| s.to_str()).unwrap_or("Untitled");
        let (artist, title) = guess_title(stem);
        match ext.as_str() {
            "cda" => {
                let bytes = std::fs::read(src)?;
                let info = crate::cd::parse_cda(&bytes)
                    .ok_or_else(|| std::io::Error::other("This .cda file is damaged or not a CD track file"))?;
                let track = crate::cd::track_for_cda(&info).map_err(std::io::Error::other)?;
                // "Track01.cda" says nothing useful: name it by track number.
                let title = if title.to_lowercase().starts_with("track") { format!("Track {:02}", info.track) } else { title };
                self.create_song(&title, &artist, "wav", |dest| crate::cd::rip(&track, dest))
            }
            "aif" | "aiff" => self.create_song(&title, &artist, "wav", |dest| crate::cd::aiff_to_wav(src, dest)),
            e if AUDIO_EXT.contains(&e) => {
                self.create_song(&title, &artist, e, |dest| std::fs::copy(src, dest).map(|_| ()).map_err(|x| x.to_string()))
            }
            _ => Err(std::io::Error::other(format!("Unsupported file type .{ext}"))),
        }
    }

    /// Rip one track of the CD in the drive into the library.
    pub fn import_cd_track(&self, track: &crate::cd::Track, title: &str, artist: &str) -> std::io::Result<Song> {
        self.create_song(title, artist, "wav", |dest| crate::cd::rip(track, dest))
    }

    /// Make a song folder, let `fill` write the audio file, then write meta.json.
    fn create_song(
        &self,
        title: &str,
        artist: &str,
        ext: &str,
        fill: impl FnOnce(&Path) -> Result<(), String>,
    ) -> std::io::Result<Song> {
        let id = new_id();
        let dir = self.dir(&id);
        std::fs::create_dir_all(&dir)?;
        let original = format!("original.{ext}");
        if let Err(e) = fill(&dir.join(&original)) {
            let _ = std::fs::remove_dir_all(&dir);
            return Err(std::io::Error::other(e));
        }
        let song = Song {
            id,
            title: if title.trim().is_empty() { "Untitled".into() } else { title.trim().to_string() },
            artist: artist.trim().to_string(),
            original,
            offset: 0.0,
            created_at: now_iso(),
            stems: Stems { state: "none".into(), ..Default::default() },
            duration: None,
            extra: Default::default(),
        };
        self.write(&song)?;
        Ok(song)
    }

    pub fn delete(&self, id: &str) -> std::io::Result<()> {
        if !valid_id(id) {
            return Err(std::io::Error::other("bad id"));
        }
        std::fs::remove_dir_all(self.dir(id))
    }
}

pub fn lyrics_state(text: &str) -> LyricsState {
    if text.trim().is_empty() {
        LyricsState::None
    } else if crate::lrc::parse(text, false).synced {
        LyricsState::Synced
    } else {
        LyricsState::Plain
    }
}

pub fn valid_id(id: &str) -> bool {
    (6..=40).contains(&id.len()) && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn new_id() -> String {
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let mut ms = now.as_millis() as u64;
    let mut b36 = Vec::new();
    while ms > 0 {
        b36.push(std::char::from_digit((ms % 36) as u32, 36).unwrap());
        ms /= 36;
    }
    b36.reverse();
    let rand = (now.subsec_nanos() ^ std::process::id().rotate_left(13)) & 0xff_ffff;
    format!("{}-{:06x}", b36.into_iter().collect::<String>(), rand)
}

fn guess_title(stem: &str) -> (String, String) {
    let base = stem.replace('_', " ");
    let base = base.trim();
    if let Some((a, t)) = base.split_once(" - ") {
        (a.trim().to_string(), t.trim().to_string())
    } else {
        (String::new(), if base.is_empty() { "Untitled".into() } else { base.to_string() })
    }
}

pub fn now_iso() -> String {
    // Minimal UTC ISO-8601 without a date crate.
    let secs = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs() as i64;
    let (days, rem) = (secs.div_euclid(86_400), secs.rem_euclid(86_400));
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    // Civil-from-days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mo = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(mo <= 2);
    format!("{y:04}-{mo:02}-{d:02}T{h:02}:{m:02}:{s:02}Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_from_filenames() {
        assert_eq!(guess_title("Queen - Bohemian Rhapsody"), ("Queen".into(), "Bohemian Rhapsody".into()));
        assert_eq!(guess_title("just_a_song"), (String::new(), "just a song".into()));
    }

    #[test]
    fn ids_are_valid() {
        assert!(valid_id(&new_id()));
        assert!(!valid_id("../etc"));
    }

    #[test]
    fn reads_web_server_meta() {
        let raw = r#"{"id":"mxq9la3b-f179ab","title":"Tone Song","artist":"Test Band","original":"original.wav",
            "offset":0,"createdAt":"2026-12-16T15:07:37.189Z","stems":{"state":"none"},"futureField":1}"#;
        let s: Song = serde_json::from_str(raw).unwrap();
        assert_eq!(s.title, "Tone Song");
        assert!(serde_json::to_string(&s).unwrap().contains("futureField"));
    }
}
