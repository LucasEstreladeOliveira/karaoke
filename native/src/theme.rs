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
    /// Lyrics already sung, and the outline around them.
    pub sung: Color32,
    pub sung_edge: Color32,
    /// Outline of the lyrics still to sing.
    pub ink: Color32,
    /// Lyrics in a duet: the first singer's, the second's, and those for both.
    pub parts: [Lettering; 3],
    /// The stage behind the lyrics, always dark: top, horizon, floor.
    pub stage: [Color32; 3],
    /// The accent, light enough to read on the stage.
    pub stage_accent: Color32,
    /// Its spotlights, from left to right.
    pub beams: [Color32; 4],
    /// Behind the controls in the sing view.
    pub bar: Color32,
    pub source: String,
}

/// Colours of a lyric line.
#[derive(Clone, Copy, Debug)]
pub struct Lettering {
    /// Still to sing.
    pub ahead: Color32,
    pub sung: Color32,
    /// Outline of the sung letters.
    pub edge: Color32,
}

const PINK: Color32 = Color32::from_rgb(0xff, 0x24, 0x73);
const SKY: Color32 = Color32::from_rgb(0x2f, 0xb4, 0xff);

/// Pastel themes have a pink too close to the white of unsung lyrics: deepen it, same hue.
fn vivid(c: Color32) -> Color32 {
    let (hi, lo) = (c.r().max(c.g()).max(c.b()) as f32, c.r().min(c.g()).min(c.b()) as f32);
    let want = hi * 0.35;
    if lo <= want || hi - lo < 12.0 {
        return if hi - lo < 12.0 { PINK } else { c };
    }
    let k = (hi - want) / (hi - lo);
    let f = |v: u8| (hi - (hi - v as f32) * k).round() as u8;
    Color32::from_rgb(f(c.r()), f(c.g()), f(c.b()))
}

impl Default for Theme {
    fn default() -> Self {
        // The colours of the web app (web/app.css).
        let c = |s: &str| hex(s).unwrap();
        Self {
            panel: c("#131f5e"),
            panel2: c("#1d2c78"),
            line: c("#3447a0"),
            muted: c("#afbaf0"),
            ok: c("#4fe3a5"),
            warn: c("#ffb35c"),
            err: c("#ff7a7a"),
            stage: [c("#070d33"), c("#10207a"), c("#060b2e")],
            ..Self::from_base(c("#0a1445"), c("#f4f6ff"), c("#ffd91a"), None, "built-in")
        }
    }
}

impl Theme {
    /// Lyrics when one person sings.
    pub fn lettering(&self) -> Lettering {
        Lettering { ahead: Color32::WHITE, sung: self.sung, edge: self.sung_edge }
    }

    fn from_base(bg: Color32, text: Color32, accent: Color32, sung: Option<Color32>, source: &str) -> Self {
        let mix = |a: Color32, b: Color32, t: f32| {
            let l = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t).round() as u8;
            Color32::from_rgb(l(a.r(), b.r()), l(a.g(), b.g()), l(a.b(), b.b()))
        };
        let luminance = |c: Color32| 0.2126 * c.r() as f32 + 0.7152 * c.g() as f32 + 0.0722 * c.b() as f32;
        let sung = sung.map_or(PINK, vivid);
        let light = luminance(bg) > 128.0;
        let stage = if light { mix(bg, Color32::BLACK, 0.82) } else { bg };
        let ink = mix(stage, Color32::BLACK, 0.7);
        let sung_edge = if luminance(sung) < 150.0 { Color32::WHITE } else { ink };
        let duet = |r, g, b, ahead: (u8, u8, u8)| Lettering {
            ahead: Color32::from_rgb(ahead.0, ahead.1, ahead.2),
            sung: Color32::from_rgb(r, g, b),
            edge: Color32::WHITE,
        };
        Self {
            parts: [
                Lettering { ahead: mix(sung, Color32::WHITE, 0.65), sung, edge: sung_edge },
                duet(0x0a, 0x84, 0xff, (0x9f, 0xd6, 0xff)),
                duet(0x0b, 0x9e, 0x5b, (0xb4, 0xf2, 0xcd)),
            ],
            sung,
            sung_edge,
            ink,
            stage: [mix(stage, Color32::BLACK, 0.3), mix(stage, SKY, 0.16), mix(stage, Color32::BLACK, 0.45)],
            stage_accent: if luminance(accent) < 130.0 { mix(accent, Color32::WHITE, 0.55) } else { accent },
            beams: [sung, SKY, accent, SKY],
            bar: if light { bg.gamma_multiply(0.92) } else { Color32::from_black_alpha(165) },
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
                return Some(Self::from_base(bg, fg, accent, get("color5"), &format!("Omarchy theme: {name}")));
            }
        }
        let v = read_toml(&dir.join("alacritty.toml"))?;
        let colors = v.get("colors")?;
        let get = |section: &str, k: &str| colors.get(section)?.get(k)?.as_str().and_then(hex);
        let bg = get("primary", "background")?;
        let fg = get("primary", "foreground")?;
        let accent = get("normal", "yellow").or_else(|| get("normal", "blue")).unwrap_or(fg);
        Some(Self::from_base(bg, fg, accent, get("normal", "magenta"), &format!("Omarchy theme: {name}")))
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
    fn sung_lyrics_stand_out_from_white_ones() {
        // Catppuccin's pastel pink deepens; a strong pink stays; a grey "magenta" is replaced.
        let c = super::vivid(super::hex("#f5c2e7").unwrap());
        assert!(c.g() < 100 && c.r() == 0xf5, "{c:?}");
        assert_eq!(super::vivid(super::PINK), super::PINK);
        assert_eq!(super::vivid(super::hex("#cccccc").unwrap()), super::PINK);
    }

    #[test]
    fn parses_hex_forms() {
        assert_eq!(super::hex("#1a1b26"), super::hex("0x1a1b26"));
        assert!(super::hex("nope").is_none());
    }
}
