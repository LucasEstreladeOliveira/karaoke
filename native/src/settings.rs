//! Persistent preferences (~/.config/karaoke/settings.json on Linux).

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Settings {
    pub vocal: f32,
    pub music: f32,
    pub output_device: Option<String>,
    pub low_latency: bool,
    pub mic_enabled: bool,
    pub mic_device: Option<String>,
    pub mic_volume: f32,
    pub mic_reverb: f32,
    pub fullscreen_when_singing: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            vocal: 0.1,
            music: 1.0,
            output_device: None,
            low_latency: false,
            mic_enabled: false,
            mic_device: None,
            mic_volume: 0.9,
            mic_reverb: 0.25,
            fullscreen_when_singing: false,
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
