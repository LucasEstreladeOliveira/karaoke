//! Colours. On Omarchy, picks up the active theme from ~/.config/omarchy/current/theme so the
//! app matches the desktop; otherwise uses a built-in dark palette.

use egui::Color32;

#[derive(Clone, Debug)]
pub struct Theme {
    pub bg: Color32,
    pub panel: Color32,
    pub panel2: Color32,
    pub line: Color32,
    pub text: Color32,
    pub muted: Color32,
    pub accent: Color32,
    pub accent_ink: Color32,
    pub ok: Color32,
    pub warn: Color32,
    pub err: Color32,
    pub glow: [Color32; 3],
    pub source: String,
}

impl Default for Theme {
    fn default() -> Self {
        Self::from_base(hex("#0d0e12").unwrap(), hex("#eef0f4").unwrap(), hex("#ffc94a").unwrap(), "built-in")
    }
}

impl Theme {
    fn from_base(bg: Color32, text: Color32, accent: Color32, source: &str) -> Self {
        let mix = |a: Color32, b: Color32, t: f32| {
            let l = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t).round() as u8;
            Color32::from_rgb(l(a.r(), b.r()), l(a.g(), b.g()), l(a.b(), b.b()))
        };
        let luminance = |c: Color32| 0.2126 * c.r() as f32 + 0.7152 * c.g() as f32 + 0.0722 * c.b() as f32;
        Self {
            bg,
            panel: mix(bg, text, 0.05),
            panel2: mix(bg, text, 0.09),
            line: mix(bg, text, 0.15),
            text,
            muted: mix(bg, text, 0.58),
            accent,
            accent_ink: if luminance(accent) > 140.0 { mix(accent, Color32::BLACK, 0.88) } else { Color32::WHITE },
            ok: Color32::from_rgb(0x5f, 0xd3, 0x9a),
            warn: Color32::from_rgb(0xf0, 0xa7, 0x5a),
            err: Color32::from_rgb(0xff, 0x6b, 0x6b),
            glow: [
                mix(bg, Color32::from_rgb(0x7a, 0x3c, 0xb8), 0.35),
                mix(bg, Color32::from_rgb(0x1c, 0x6e, 0x94), 0.35),
                mix(bg, accent, 0.18),
            ],
            source: source.to_string(),
        }
    }

    pub fn detect() -> Self {
        Self::from_omarchy().unwrap_or_default()
    }

    fn from_omarchy() -> Option<Self> {
        let home = std::env::var("HOME").ok()?;
        let dir = std::path::Path::new(&home).join(".config/omarchy/current/theme");
        let name = std::fs::read_link(&dir)
            .ok()
            .and_then(|p| p.file_name().map(|n| n.to_string_lossy().to_string()))
            .unwrap_or_else(|| "omarchy".into());
        // Newer themes ship colors.toml; every theme ships alacritty.toml.
        if let Some(v) = read_toml(&dir.join("colors.toml")) {
            let get = |k: &str| v.get(k).and_then(|x| x.as_str()).and_then(hex);
            if let (Some(bg), Some(fg)) = (get("background"), get("foreground")) {
                let accent = get("accent").or_else(|| get("color3")).unwrap_or(Color32::from_rgb(0xff, 0xc9, 0x4a));
                return Some(Self::from_base(bg, fg, accent, &format!("Omarchy theme: {name}")));
            }
        }
        let v = read_toml(&dir.join("alacritty.toml"))?;
        let colors = v.get("colors")?;
        let get = |section: &str, k: &str| colors.get(section)?.get(k)?.as_str().and_then(hex);
        let bg = get("primary", "background")?;
        let fg = get("primary", "foreground")?;
        let accent = get("normal", "yellow").or_else(|| get("normal", "blue")).unwrap_or(fg);
        Some(Self::from_base(bg, fg, accent, &format!("Omarchy theme: {name}")))
    }
}

fn read_toml(path: &std::path::Path) -> Option<toml::Table> {
    toml::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

/// Parse "#rrggbb", "0xrrggbb" or "rrggbb".
pub fn hex(s: &str) -> Option<Color32> {
    let s = s.trim().trim_start_matches('#').trim_start_matches("0x");
    if s.len() < 6 {
        return None;
    }
    let n = u32::from_str_radix(&s[..6], 16).ok()?;
    Some(Color32::from_rgb((n >> 16) as u8, (n >> 8) as u8, n as u8))
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_hex_forms() {
        assert_eq!(super::hex("#1a1b26"), super::hex("0x1a1b26"));
        assert!(super::hex("nope").is_none());
    }
}
