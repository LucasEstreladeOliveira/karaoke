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
    /// "karaoke": a karaoke version (no lead vocal), added from YouTube by the web app.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    /// Fields written by other versions of the app are kept as they are.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl Song {
    pub fn is_karaoke(&self) -> bool {
        self.kind.as_deref() == Some("karaoke")
    }

    /// Download state of a karaoke song ("running", "done", "error"); None for other songs.
    pub fn fetch_state(&self) -> Option<&str> {
        self.extra.get("fetch").and_then(|f| f.get("state")).and_then(|v| v.as_str())
    }

    /// Can it be played now? (A karaoke song is playable once its download finished.)
    pub fn playable(&self) -> bool {
        !self.is_karaoke() || self.fetch_state() == Some("done")
    }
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
        // The same file, or a song with the same title and artist, is already there.
        let same_bytes = AUDIO_EXT.contains(&ext.as_str()).then_some(src);
        if let Some(d) = self.find_duplicate(&title, &artist, same_bytes) {
            return Err(already_there(&d));
        }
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
        if let Some(d) = self.find_duplicate(title, artist, None) {
            return Err(already_there(&d));
        }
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
            kind: None,
            extra: Default::default(),
        };
        self.write(&song)?;
        Ok(song)
    }

    /// The song already in the library that a new one (this title and artist, and optionally this
    /// exact audio file) would duplicate.
    pub fn find_duplicate(&self, title: &str, artist: &str, file: Option<&Path>) -> Option<Song> {
        let size = file.and_then(|f| std::fs::metadata(f).ok()).map(|m| m.len());
        self.list().into_iter().map(|e| e.song).filter(|s| !s.is_karaoke()).find(|s| {
            same_name(title, artist, &s.title, &s.artist)
                || matches!((file, size), (Some(f), Some(n)) if file_size(&self.original_path(s)) == Some(n) && same_file(f, &self.original_path(s)))
        })
    }

    /// Merge duplicate songs (same title and artist, or the same audio file): keep the most
    /// complete copy, carry over the best score, and move the others to `<library>/.trash`.
    /// Returns (moved, kept) titles. The web server does the same at startup.
    pub fn dedupe(&self) -> Vec<(String, String)> {
        let songs: Vec<Entry> = self.list();
        let n = songs.len();
        let sizes: Vec<Option<u64>> = songs.iter().map(|e| file_size(&self.original_path(&e.song))).collect();
        let mut parent: Vec<usize> = (0..n).collect();
        fn root(p: &mut [usize], mut i: usize) -> usize {
            while p[i] != i {
                p[i] = p[p[i]];
                i = p[i];
            }
            i
        }
        for i in 0..n {
            for j in i + 1..n {
                let (a, b) = (&songs[i].song, &songs[j].song);
                // A karaoke version and the original recording are different songs.
                let dup = a.is_karaoke() == b.is_karaoke()
                    && (same_name(&a.title, &a.artist, &b.title, &b.artist)
                        || (sizes[i].is_some() && sizes[i] == sizes[j] && same_file(&self.original_path(a), &self.original_path(b))));
                if dup {
                    let (ri, rj) = (root(&mut parent, i), root(&mut parent, j));
                    parent[rj] = ri;
                }
            }
        }
        let mut groups: std::collections::BTreeMap<usize, Vec<usize>> = Default::default();
        for i in 0..n {
            let r = root(&mut parent, i);
            groups.entry(r).or_default().push(i);
        }
        let mut moved = Vec::new();
        let trash = self.root.join(".trash");
        for g in groups.into_values().filter(|g| g.len() > 1) {
            if g.iter().any(|&i| songs[i].song.stems.state == "running") {
                continue;
            }
            let worth = |i: usize| self.keep_score(&songs[i]);
            let mut order = g.clone();
            order.sort_by(|&a, &b| worth(b).cmp(&worth(a)).then(songs[a].song.created_at.cmp(&songs[b].song.created_at)));
            let keep = &songs[order[0]].song;
            for &i in &order[1..] {
                let d = &songs[i].song;
                let _ = self.update(&keep.id, |k| {
                    if k.artist.is_empty() && !d.artist.is_empty() {
                        k.artist = d.artist.clone();
                    }
                    let score = |s: &serde_json::Map<String, serde_json::Value>| s.get("bestScore").and_then(|b| b.get("score")).and_then(|v| v.as_f64());
                    if let Some(ds) = score(&d.extra) {
                        if score(&k.extra).is_none_or(|ks| ds > ks) {
                            k.extra.insert("bestScore".into(), d.extra["bestScore"].clone());
                        }
                    }
                });
                if std::fs::create_dir_all(&trash).is_ok() && std::fs::rename(self.dir(&d.id), trash.join(&d.id)).is_ok() {
                    moved.push((d.title.clone(), keep.title.clone()));
                }
            }
        }
        moved
    }

    fn keep_score(&self, e: &Entry) -> u32 {
        let lyrics = self.lyrics(&e.song.id);
        let mut n = match e.lyrics {
            LyricsState::Synced => 4,
            LyricsState::Plain => 2,
            LyricsState::None => 0,
        };
        if lyrics.contains('<') && lyrics.contains(">") {
            n += 1; // word-by-word timing
        }
        if e.song.stems.state == "done" {
            n += 3;
        }
        if e.song.extra.contains_key("bestScore") {
            n += 2;
        }
        if self.dir(&e.song.id).join("melody.json").exists() {
            n += 1;
        }
        n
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

fn already_there(s: &Song) -> std::io::Error {
    let who = if s.artist.is_empty() { String::new() } else { format!(" · {}", s.artist) };
    std::io::Error::other(format!("already in your library as “{}{who}”", s.title))
}

fn file_size(p: &Path) -> Option<u64> {
    std::fs::metadata(p).ok().map(|m| m.len())
}

fn same_file(a: &Path, b: &Path) -> bool {
    file_size(a) == file_size(b) && matches!((std::fs::read(a), std::fs::read(b)), (Ok(x), Ok(y)) if x == y)
}

/// Title or artist reduced to letters and digits, without accents or case: "Se..." → "se".
/// Same rule as the web server's normName.
pub fn norm_name(s: &str) -> String {
    let mut out = String::new();
    for c in s.chars().flat_map(char::to_lowercase).map(plain) {
        if c == '&' {
            out.push_str(" and ");
        } else if c.is_ascii_alphanumeric() {
            out.push(c);
        } else {
            out.push(' ');
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Only the letters and digits of any script, without accents or case: to tell if two lines have
/// the same words.
pub fn letters(s: &str) -> String {
    s.chars().flat_map(char::to_lowercase).map(plain).filter(|c| c.is_alphanumeric()).collect()
}

/// A lower-case letter without its accent.
fn plain(c: char) -> char {
    match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' => 'a',
        'ç' | 'ć' | 'č' => 'c',
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ę' | 'ě' => 'e',
        'ì' | 'í' | 'î' | 'ï' | 'ī' => 'i',
        'ñ' | 'ń' | 'ň' => 'n',
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ō' => 'o',
        'ù' | 'ú' | 'û' | 'ü' | 'ū' | 'ů' => 'u',
        'ý' | 'ÿ' => 'y',
        'š' | 'ś' => 's',
        'ž' | 'ź' | 'ż' => 'z',
        c => c,
    }
}

/// Same song by name: same title, and the same artist unless one of them has none.
pub fn same_name(title_a: &str, artist_a: &str, title_b: &str, artist_b: &str) -> bool {
    let (ta, tb) = (norm_name(title_a), norm_name(title_b));
    let generic = ta.is_empty() || ta == "untitled" || (ta.starts_with("track ") && ta[6..].chars().all(|c| c.is_ascii_digit()));
    if generic || ta != tb {
        return false;
    }
    let (aa, ab) = (norm_name(artist_a), norm_name(artist_b));
    aa.is_empty() || ab.is_empty() || aa == ab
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
    fn duplicate_names() {
        assert_eq!(norm_name("Se..."), "se");
        assert_eq!(norm_name("Lilás"), "lilas");
        assert!(same_name("Se...", "Djavan", "Se", "DJAVAN"));
        assert!(same_name("Break of Dawn", "", "break of dawn", "Michael Jackson"));
        assert!(!same_name("Capim", "Djavan", "Capim", "Someone Else"));
        assert!(!same_name("Track 01", "", "Track 01", ""));
        assert!(!same_name("Numb", "Linkin Park", "Numb (Live)", "Linkin Park"));
    }

    #[test]
    fn dedupe_keeps_the_complete_copy() {
        let root = std::env::temp_dir().join(format!("karaoke-dedupe-{}", new_id()));
        std::fs::create_dir_all(&root).unwrap();
        let lib = Library { root: root.clone() };
        let src = root.join("Djavan - Capim.mp3");
        std::fs::write(&src, b"same audio bytes").unwrap();
        let first = lib.import(&src).unwrap();
        lib.save_lyrics(&first.id, "[00:30.00]Capim do vale").unwrap();
        // Same bytes under another name, and the same name with other bytes: both refused.
        let copy = root.join("copy.mp3");
        std::fs::copy(&src, &copy).unwrap();
        assert!(lib.import(&copy).unwrap_err().to_string().contains("already in your library"));
        let other = root.join("Djavan - Capim.wav");
        std::fs::write(&other, b"different rip").unwrap();
        assert!(lib.import(&other).is_err());
        // A duplicate that got in anyway (older app version) is merged away on dedupe.
        let dup = lib.create_song("Capim", "Djavan", "mp3", |d| std::fs::write(d, b"x").map_err(|e| e.to_string())).unwrap();
        lib.update(&dup.id, |s| { s.extra.insert("bestScore".into(), serde_json::json!({"score": 88, "grade": "A"})); }).unwrap();
        let moved = lib.dedupe();
        assert_eq!(moved.len(), 1);
        let left = lib.list();
        assert_eq!(left.len(), 1);
        assert_eq!(left[0].song.id, first.id, "the copy with lyrics is kept");
        assert_eq!(left[0].song.extra["bestScore"]["score"], 88, "the best score is carried over");
        assert!(root.join(".trash").join(&dup.id).exists());
        std::fs::remove_dir_all(&root).unwrap();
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
