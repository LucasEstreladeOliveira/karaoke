//! Persistent preferences (~/.config/karaoke/settings.json on Linux).

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Settings {
    /// Guide vocal level, the gain itself (0.03 = 3%). Older files stored a slider position as
    /// "vocal"; that key is ignored so they start at the new default.
    pub vocal_level: f32,
    pub music: f32,
    pub output_device: Option<String>,
    pub low_latency: bool,
    pub mic_enabled: bool,
    pub mic_device: Option<String>,
    /// Listen to two mics and score two singers.
    pub duet: bool,
    /// The second mic: another input, or None for the right channel of the first one.
    pub mic_second: Option<String>,
    pub duet_names: [String; 2],
    pub mic_volume: f32,
    pub mic_reverb: f32,
    pub fullscreen_when_singing: bool,
    /// "home": mics go into the home theater, whose mic out reaches the computer for scoring.
    /// "computer": no home theater; a USB mic straight into the computer.
    pub setup: String,
    pub mic_monitor: bool,
    pub scoring: bool,
    pub lane: bool,
    /// Difficulty: easy, medium, hard or expert.
    pub level: String,
    pub delay_ms: f32,
    /// Korean lyrics in Hangul instead of romanized (Latin letters, the default).
    pub korean_hangul: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            vocal_level: 0.03,
            music: 1.0,
            output_device: None,
            low_latency: false,
            mic_enabled: false,
            mic_device: None,
            duet: false,
            mic_second: None,
            duet_names: ["Singer 1".into(), "Singer 2".into()],
            mic_volume: 0.9,
            mic_reverb: 0.25,
            fullscreen_when_singing: false,
            setup: "computer".into(),
            mic_monitor: false,
            scoring: true,
            lane: true,
            level: "medium".into(),
            delay_ms: 0.0,
            korean_hangul: false,
        }
    }
}

impl Settings {
    fn path() -> std::path::PathBuf {
        crate::library::config_dir().join("settings.json")
    }

    pub fn load() -> Self {
        std::fs::read_to_string(Self::path())
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default()
    }

    pub fn save(&self) {
        let p = Self::path();
        if let Some(d) = p.parent() {
            let _ = std::fs::create_dir_all(d);
        }
        if let Ok(s) = serde_json::to_string_pretty(self) {
            let _ = std::fs::write(p, s);
        }
    }
}
