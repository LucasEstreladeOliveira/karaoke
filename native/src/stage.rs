//! The look shared with the web app: outlined karaoke lettering, the two-row lyric layout, stage
//! lights, the logo, and album covers.

use crate::app::KaraokeApp;
use crate::library::{Library, Song};
use crate::theme::{Lettering, Theme};
use egui::text::{CCursor, LayoutJob, TextFormat};
use egui::{Align, Align2, Color32, Mesh, Pos2, Rect, Shape, TextureHandle, pos2, vec2};
use std::collections::HashMap;
use std::sync::Arc;

/// Smallest size, as a share of the full one, before a long line wraps instead of shrinking.
const MIN_FIT: f32 = 0.62;
/// Width of the outline around lyrics, as a share of the text size.
const OUTLINE: f32 = 0.07;

// ---------------------------------------------------------------- lettering

/// Draw text with an outline: the text in `edge` all around, then in `fill` on top.
pub fn outlined(p: &egui::Painter, pos: Pos2, g: &Arc<egui::Galley>, width: f32, fill: Color32, edge: Color32) {
    let steps = (width * 4.0).clamp(12.0, 28.0) as usize;
    for k in 0..steps {
        let a = k as f32 / steps as f32 * std::f32::consts::TAU;
        p.galley_with_override_text_color(pos + vec2(a.cos(), a.sin()) * width, g.clone(), edge);
    }
    p.galley_with_override_text_color(pos, g.clone(), fill);
}

/// Mix two opaque colours.
pub fn mix(a: Color32, b: Color32, t: f32) -> Color32 {
    let l = |x: u8, y: u8| (x as f32 + (y as f32 - x as f32) * t).round() as u8;
    Color32::from_rgb(l(a.r(), b.r()), l(a.g(), b.g()), l(a.b(), b.b()))
}

impl KaraokeApp {
    pub fn lay(&self, p: &egui::Painter, text: &str, size: f32, wrap: f32, align: Align) -> Arc<egui::Galley> {
        let format = TextFormat { font_id: self.lyric_font(size), color: Color32::WHITE, ..Default::default() };
        let mut job = LayoutJob::single_section(text.to_string(), format);
        job.wrap.max_width = wrap;
        job.halign = align;
        p.layout_job(job)
    }

    /// Lay out a line at `size`, shrunk to fit `room`; one that would get too small wraps.
    /// Returns the size used too.
    pub fn lay_fit(&self, p: &egui::Painter, text: &str, size: f32, room: f32, align: Align) -> (Arc<egui::Galley>, f32) {
        let g = self.lay(p, text, size, f32::INFINITY, align);
        if g.size().x <= room {
            return (g, size);
        }
        let fit = room / g.size().x * 0.98;
        if fit >= MIN_FIT {
            (self.lay(p, text, size * fit, f32::INFINITY, align), size * fit)
        } else {
            (self.lay(p, text, size * MIN_FIT, room, align), size * MIN_FIT)
        }
    }

    /// Outlined text centred on a point.
    pub fn outlined_text(&self, p: &egui::Painter, center: Pos2, text: &str, size: f32, fill: Color32, alpha: f32) {
        let g = self.lay(p, text, size, f32::INFINITY, Align::LEFT);
        let pos = center - g.size() / 2.0;
        outlined(p, pos, &g, size * OUTLINE, fill.gamma_multiply(alpha), self.t.ink.gamma_multiply(alpha));
    }

    /// A lyric line, filled up to `prog` (0-1) in reading order, also across wrapped rows.
    /// `pos` is the top of the text at its aligned edge. `dim` (0-1) fades the unsung letters.
    pub fn paint_line(&self, p: &egui::Painter, pos: Pos2, g: &Arc<egui::Galley>, size: f32, prog: f64, dim: f32, c: Lettering) {
        let t = &self.t;
        let edge = size * OUTLINE;
        outlined(p, pos, g, edge, mix(t.stage[1], c.ahead, dim), t.ink);
        if prog <= 0.0 {
            return;
        }
        let n = g.text().chars().count();
        let exact = prog.min(1.0) * n as f64;
        let k = exact.floor() as usize;
        let a = g.pos_from_cursor(CCursor::new(k.min(n)));
        let b = g.pos_from_cursor(CCursor::new((k + 1).min(n)));
        let same_row = (b.min.y - a.min.y).abs() < 1.0;
        let x = if same_row { a.min.x + (b.min.x - a.min.x) * (exact - k as f64) as f32 } else { a.min.x };
        let area = p.clip_rect();
        let right = if prog >= 1.0 { area.right() } else { pos.x + x };
        let above = Rect::from_min_max(area.min, pos2(area.right(), pos.y + a.min.y));
        let row = Rect::from_min_max(pos2(area.left(), pos.y + a.min.y), pos2(right, if prog >= 1.0 { area.bottom() } else { pos.y + a.max.y + edge }));
        for clip in [above, row] {
            if a.min.y <= 1.0 && clip == above {
                // The first row's outline reaches above its box: draw it with the row itself.
                let top = Rect::from_min_max(area.min, pos2(right, pos.y + a.min.y));
                outlined(&p.with_clip_rect(top), pos, g, edge, c.sung, c.edge);
                continue;
            }
            outlined(&p.with_clip_rect(clip.intersect(area)), pos, g, edge, c.sung, c.edge);
        }
    }

    /// The logo: its own name, half sung.
    pub fn wordmark(&self, ui: &mut egui::Ui, size: f32) {
        let g = self.lay(ui.painter(), "KARAOKE", size, f32::INFINITY, Align::LEFT);
        let edge = size * OUTLINE;
        let (rect, r) = ui.allocate_exact_size(g.size() + vec2(edge * 2.0, edge * 2.0), egui::Sense::hover());
        r.widget_info(|| egui::WidgetInfo::labeled(egui::Role::Label, true, "Karaoke"));
        self.paint_line(ui.painter(), rect.min + vec2(edge, edge), &g, size, 4.0 / 7.0, 1.0, self.t.lettering());
    }

    // ------------------------------------------------------------ the stage

    /// Spotlights over a lit floor, with the album cover glowing behind. The lights follow the
    /// song's clock, so they stop when it pauses.
    pub fn paint_stage(&self, p: &egui::Painter, rect: Rect, song_t: f64, glow: Option<&TextureHandle>) {
        let [top, horizon, floor] = self.t.stage;
        let at = |fx: f32, fy: f32| pos2(rect.left() + rect.width() * fx, rect.top() + rect.height() * fy);
        bands(p, rect, &[(0.0, top), (0.56, horizon), (0.68, mix(horizon, floor, 0.5)), (1.0, floor)]);
        if let Some(tex) = glow {
            let mut m = Mesh::with_texture(tex.id());
            for (fy, a) in [(0.0, 0.5), (0.4, 0.5), (0.75, 0.0)] {
                for fx in [0.0, 1.0] {
                    m.vertices.push(egui::epaint::Vertex { pos: at(fx, fy), uv: pos2(fx, fy), color: Color32::WHITE.gamma_multiply(a) });
                }
            }
            for k in [0, 2] {
                m.add_triangle(k, k + 1, k + 2);
                m.add_triangle(k + 1, k + 3, k + 2);
            }
            p.add(Shape::mesh(m));
        }
        // (across, from angle, to angle, seconds each way, strength)
        let beams = [(0.12, 34.0, 8.0, 9.0, 0.5), (0.38, -14.0, 14.0, 12.0, 0.5), (0.62, 12.0, -16.0, 11.0, 0.32), (0.88, -32.0, -8.0, 8.0, 0.5)];
        for (i, (x, a, b, secs, strength)) in beams.into_iter().enumerate() {
            let swing = 0.5 - 0.5 * (song_t / secs * std::f64::consts::PI).cos() as f32;
            let angle = (a + (b - a) * swing as f64 as f32) as f32;
            beam(p, at(x, -0.06), angle.to_radians(), rect.height() * 1.05, rect.width() * 0.17, light(self.t.beams[i], strength));
        }
        for (x, y, r, c, s) in [(0.24, 0.68, 0.3, 0, 0.36), (0.54, 0.7, 0.34, 1, 0.32), (0.8, 0.66, 0.26, 2, 0.22)] {
            pool(p, at(x, y), vec2(rect.width() * r, rect.height() * 0.16), light(self.t.beams[c], s));
        }
    }
}

/// A colour that adds light to what is behind it.
fn light(c: Color32, strength: f32) -> Color32 {
    let f = |v: u8| (v as f32 * strength) as u8;
    Color32::from_rgba_premultiplied(f(c.r()), f(c.g()), f(c.b()), 0)
}

/// A vertical gradient through the given (height, colour) stops.
fn bands(p: &egui::Painter, rect: Rect, stops: &[(f32, Color32)]) {
    let mut m = Mesh::default();
    for (i, (f, c)) in stops.iter().enumerate() {
        let y = rect.top() + rect.height() * f;
        m.colored_vertex(pos2(rect.left(), y), *c);
        m.colored_vertex(pos2(rect.right(), y), *c);
        if i > 0 {
            let k = i as u32 * 2;
            m.add_triangle(k - 2, k - 1, k);
            m.add_triangle(k - 1, k + 1, k);
        }
    }
    p.add(Shape::mesh(m));
}

/// A spotlight from `lamp`, `angle` from straight down, fading out along its length.
fn beam(p: &egui::Painter, lamp: Pos2, angle: f32, len: f32, half: f32, c: Color32) {
    let (s, co) = angle.sin_cos();
    let to = |along: f32, across: f32| lamp + vec2(along * s + across * co, along * co - across * s);
    let mut m = Mesh::default();
    m.colored_vertex(to(0.0, -half * 0.05), c);
    m.colored_vertex(to(0.0, half * 0.05), c);
    m.colored_vertex(to(len, half), Color32::TRANSPARENT);
    m.colored_vertex(to(len, -half), Color32::TRANSPARENT);
    m.add_triangle(0, 1, 2);
    m.add_triangle(0, 2, 3);
    p.add(Shape::mesh(m));
}

/// A soft pool of light on the floor.
fn pool(p: &egui::Painter, center: Pos2, r: egui::Vec2, c: Color32) {
    const N: u32 = 40;
    let mut m = Mesh::default();
    m.colored_vertex(center, c);
    for k in 0..=N {
        let a = k as f32 / N as f32 * std::f32::consts::TAU;
        m.colored_vertex(center + vec2(a.cos() * r.x, a.sin() * r.y), Color32::TRANSPARENT);
        if k > 0 {
            m.add_triangle(0, k, k + 1);
        }
    }
    p.add(Shape::mesh(m));
}

/// A string of bulbs, every other one lit in turn.
pub fn bulbs(ui: &mut egui::Ui, t: &Theme) {
    let (rect, _) = ui.allocate_exact_size(vec2(ui.available_width(), 14.0), egui::Sense::hover());
    let n = (rect.width() / 22.0).floor().max(1.0);
    let beat = (ui.input(|i| i.time) / 0.8) as u64;
    for k in 0..=n as u64 {
        let c = pos2(rect.left() + 4.0 + (rect.width() - 8.0) * k as f32 / n as f32, rect.center().y);
        if (k + beat) % 2 == 0 {
            ui.painter().circle_filled(c, 6.5, t.accent.gamma_multiply(0.25));
            ui.painter().circle_filled(c, 4.0, t.accent);
            ui.painter().circle_filled(c, 2.0, mix(t.accent, Color32::WHITE, 0.7));
        } else {
            ui.painter().circle_filled(c, 4.0, mix(t.bg, t.accent, 0.3));
        }
    }
    ui.ctx().request_repaint_after(std::time::Duration::from_millis(800));
}

// ---------------------------------------------------------------- covers

pub struct Cover {
    /// The cover, cropped to a square.
    pub image: TextureHandle,
    /// A few pixels of it: stretched over the stage, it is a soft glow of its colours.
    pub glow: TextureHandle,
}

/// Album covers saved by the web app (`cover` in meta.json), loaded as they come on screen.
#[derive(Default)]
pub struct Covers {
    loaded: HashMap<String, Option<Arc<Cover>>>,
    frame: u64,
}

impl Covers {
    /// The song's cover, or None if it has none (yet). Reads at most one file per frame.
    pub fn get(&mut self, ctx: &egui::Context, lib: &Library, song: &Song) -> Option<Arc<Cover>> {
        let file = song.extra.get("cover")?.as_str()?;
        let version = song.extra.get("detailsAt").and_then(|v| v.as_str()).unwrap_or("");
        let key = format!("{}/{file}?{version}", song.id);
        if let Some(c) = self.loaded.get(&key) {
            return c.clone();
        }
        let now = ctx.cumulative_frame_nr();
        if self.frame == now {
            ctx.request_repaint();
            return None;
        }
        self.frame = now;
        let plain = std::path::Path::new(file).file_name().is_some_and(|n| n == file); // a name, not a path
        let c = plain.then(|| load_cover(ctx, &lib.dir(&song.id).join(file), &key)).flatten().map(Arc::new);
        self.loaded.insert(key, c.clone());
        c
    }
}

fn load_cover(ctx: &egui::Context, path: &std::path::Path, key: &str) -> Option<Cover> {
    let img = image::ImageReader::open(path).ok()?.with_guessed_format().ok()?.decode().ok()?;
    let side = |n: u32| {
        let i = img.resize_to_fill(n, n, image::imageops::FilterType::Triangle).to_rgba8();
        egui::ColorImage::from_rgba_unmultiplied([n as usize, n as usize], i.as_raw())
    };
    Some(Cover {
        image: ctx.load_texture(key, side(420), egui::TextureOptions::LINEAR),
        glow: ctx.load_texture(format!("{key}#glow"), side(6), egui::TextureOptions::LINEAR),
    })
}

/// The sleeve of a song without a cover: a record and the first letter, in one of four colours.
pub fn sleeve(app: &KaraokeApp, p: &egui::Painter, rect: Rect, title: &str) {
    let colors = [Color32::from_rgb(0xd8, 0x1b, 0x60), Color32::from_rgb(0x00, 0x77, 0xd9), Color32::from_rgb(0xe2, 0x62, 0x2b), Color32::from_rgb(0x0b, 0x8a, 0x7a)];
    let n: u32 = title.chars().fold(0u32, |n, c| n.wrapping_add(c as u32));
    p.rect_filled(rect, 14.0, colors[n as usize % 4]);
    let record = p.with_clip_rect(rect.shrink(4.0).intersect(p.clip_rect()));
    let c = rect.min + rect.size() * 1.1;
    let r = rect.width() * 0.75;
    record.circle_filled(c, r, Color32::from_white_alpha(28));
    for k in 1..12 {
        record.circle_stroke(c, r * k as f32 / 12.0, (1.0, Color32::from_black_alpha(34)));
    }
    let first = title.chars().next().unwrap_or('♪').to_uppercase().to_string();
    app.outlined_text(p, rect.center(), &first, rect.width() * 0.48, Color32::WHITE, 1.0);
}

/// A texture filling `rect`, with rounded corners.
pub fn rounded(tex: &TextureHandle, rect: Rect, radius: u8) -> Shape {
    let uv = Rect::from_min_max(pos2(0.0, 0.0), pos2(1.0, 1.0));
    egui::epaint::RectShape::filled(rect, radius, Color32::WHITE).with_texture(tex.id(), uv).into()
}

/// Text on one line, cut with "…" when it doesn't fit.
pub fn clipped_label(ui: &mut egui::Ui, text: egui::RichText) {
    ui.add(egui::Label::new(text).truncate().selectable(false));
}

pub const CENTER: Align2 = Align2::CENTER_CENTER;
