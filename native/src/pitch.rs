//! Pitch detection (YIN) and reference-melody extraction. Mirrors web/js/pitch.js, and writes
//! the same melody.json, so a melody found by either app is reused by the other.

use serde::{Deserialize, Serialize};

pub const RATE: u32 = 16_000;
pub const HOP: f64 = 0.02;
pub const WINDOW: usize = 512;
pub const TAU_MIN: usize = 16; // 1000 Hz
pub const TAU_MAX: usize = 229; // ~70 Hz
pub const NEEDED: usize = WINDOW + TAU_MAX;
/// Bump when extraction changes, so melodies saved by an older version are redone.
pub const MELODY_ALGO: u32 = 2;
/// Human singing range kept in a reference melody (MIDI 43 = G2, 84 = C6).
const VOICE: std::ops::RangeInclusive<f32> = 43.0..=84.0;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Melody {
    pub version: u32,
    #[serde(default = "algo_one")]
    pub algo: u32,
    pub source: String, // "stems" (isolated vocals) or "mix" (rough estimate)
    pub hop: f64,
    pub f0: Vec<f32>, // MIDI note per frame, 0 = silence
}

fn algo_one() -> u32 {
    1
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Note {
    pub start: f64,
    pub end: f64,
    pub note: i32,
}

fn midi_from_hz(f: f64) -> f32 {
    (69.0 + 12.0 * (f / 440.0).log2()) as f32
}

/// Linear resample with a box pre-filter.
pub fn resample_to_16k(input: &[f32], rate: u32) -> Vec<f32> {
    if rate == RATE {
        return input.to_vec();
    }
    let ratio = rate as f64 / RATE as f64;
    let n = (input.len() as f64 / ratio).floor() as usize;
    let boxw = (ratio.floor() as usize).max(1);
    (0..n)
        .map(|i| {
            let k = (i as f64 * ratio).floor() as usize;
            let mut acc = 0.0;
            for b in 0..boxw {
                acc += input[(k + b).min(input.len() - 1)];
            }
            acc / boxw as f32
        })
        .collect()
}

/// YIN pitch of buf[offset..offset+NEEDED] as a MIDI note, or None if quiet / unpitched.
pub fn yin(buf: &[f32], offset: usize, threshold: f32, gate: f32) -> Option<f32> {
    if offset + NEEDED > buf.len() {
        return None;
    }
    let x = &buf[offset..offset + NEEDED];
    let energy: f32 = x[..WINDOW].iter().map(|v| v * v).sum();
    if (energy / WINDOW as f32).sqrt() < gate {
        return None;
    }
    let mut d = [0f32; TAU_MAX + 1];
    for (tau, slot) in d.iter_mut().enumerate().skip(1) {
        let mut sum = 0.0;
        for j in 0..WINDOW {
            let diff = x[j] - x[j + tau];
            sum += diff * diff;
        }
        *slot = sum;
    }
    let mut c = [1f32; TAU_MAX + 1];
    let mut running = 0.0;
    for tau in 1..=TAU_MAX {
        running += d[tau];
        c[tau] = if running > 0.0 { d[tau] * tau as f32 / running } else { 1.0 };
    }
    let mut found = None;
    let mut t = TAU_MIN;
    while t <= TAU_MAX {
        if c[t] < threshold {
            while t < TAU_MAX && c[t + 1] < c[t] {
                t += 1;
            }
            found = Some(t);
            break;
        }
        t += 1;
    }
    let tau = found?;
    let mut better = tau as f64;
    if tau > 1 && tau < TAU_MAX {
        let (a, b, g) = (c[tau - 1] as f64, c[tau] as f64, c[tau + 1] as f64);
        let den = a - 2.0 * b + g;
        let shift = if den != 0.0 { (a - g) / (2.0 * den) } else { 0.0 };
        // A flat or noisy dip can throw the fit far off (even to infinity): trust it only nearby.
        if shift.abs() < 1.0 {
            better = tau as f64 + shift;
        }
    }
    Some(midi_from_hz(RATE as f64 / better)).filter(|m| m.is_finite())
}

/// Reference melody from mono audio already at 16 kHz.
pub fn extract_melody(x: &[f32], source: &str) -> Melody {
    let hop = (HOP * RATE as f64).round() as usize;
    let frames = x.len() / hop;
    let (threshold, gate) = match source {
        "mix" => (0.1, 0.02),
        "split" => (0.2, 0.008),
        _ => (0.15, 0.01),
    };
    let raw: Vec<Option<f32>> = (0..frames)
        .map(|i| {
            (i * hop).checked_sub(NEEDED / 2).and_then(|off| yin(x, off, threshold, gate)).filter(|m| VOICE.contains(m))
        })
        .collect();
    // Estimated vocals still carry drum hits: those are short, so demand longer notes (120 ms).
    let min_run = if source == "stems" { 4 } else { 6 };
    let f0 = clean_melody(&raw, min_run).into_iter().map(|v| v.map_or(0.0, |m| (m * 100.0).round() / 100.0)).collect();
    Melody { version: 1, algo: MELODY_ALGO, source: source.to_string(), hop: HOP, f0 }
}

/// Keep the melody only where lyrics are sung: windows are (start, end) in seconds. Pitch found
/// between lines (intros, solos, beats) is not the singer's melody.
pub fn gate_melody(f0: &[f32], hop: f64, windows: &[(f64, f64)]) -> Vec<f32> {
    if windows.is_empty() {
        return f0.to_vec();
    }
    let mut keep = vec![false; f0.len()];
    for &(start, end) in windows {
        let a = ((start - 0.3) / hop).floor().max(0.0) as usize;
        let b = (((end + 0.5) / hop).ceil().max(0.0) as usize).min(f0.len());
        for k in keep.iter_mut().take(b).skip(a) {
            *k = true;
        }
    }
    f0.iter().zip(keep).map(|(v, k)| if k { *v } else { 0.0 }).collect()
}

/// Median-smooth, fix lone octave jumps and drop blips shorter than `min_run` frames.
pub fn clean_melody(raw: &[Option<f32>], min_run: usize) -> Vec<Option<f32>> {
    let n = raw.len();
    let mut out = raw.to_vec();
    for i in 0..n {
        let Some(v0) = raw[i] else { continue };
        let mut win: Vec<f32> = (i.saturating_sub(2)..(i + 3).min(n)).filter_map(|k| raw[k]).collect();
        win.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let med = win[win.len() / 2];
        let mut v = v0;
        if (v - med).abs() > 9.0 {
            v -= 12.0 * ((v - med) / 12.0).round(); // fix octave jumps
        }
        out[i] = Some(if win.len() >= 3 { (v + med) / 2.0 } else { v });
    }
    let mut i = 0;
    while i < n {
        if out[i].is_none() {
            i += 1;
            continue;
        }
        let mut j = i;
        while j < n && out[j].is_some() {
            j += 1;
        }
        if j - i < min_run {
            out[i..j].iter_mut().for_each(|v| *v = None);
        }
        i = j;
    }
    out
}

/// Group a melody into note bars for the pitch lane.
pub fn notes_from_melody(f0: &[f32], hop: f64) -> Vec<Note> {
    let mut notes = Vec::new();
    let mut cur: Option<Note> = None;
    for i in 0..=f0.len() {
        let v = f0.get(i).filter(|v| **v > 0.0).map(|v| v.round() as i32);
        if let (Some(c), Some(v)) = (cur.as_mut(), v) {
            if c.note == v {
                c.end = (i + 1) as f64 * hop;
                continue;
            }
        }
        if let Some(c) = cur.take() {
            if c.end - c.start >= 0.06 {
                notes.push(c);
            }
        }
        cur = v.map(|note| Note { start: i as f64 * hop, end: (i + 1) as f64 * hop, note });
    }
    notes
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(hz: f64, secs: f64, rate: u32) -> Vec<f32> {
        (0..(secs * rate as f64) as usize)
            .map(|i| (0.3 * (2.0 * std::f64::consts::PI * hz * i as f64 / rate as f64).sin()) as f32)
            .collect()
    }

    #[test]
    fn finds_pitches_across_the_range() {
        for hz in [82.0, 147.0, 220.0, 330.0, 587.0, 880.0] {
            let x = resample_to_16k(&sine(hz, 0.1, 48_000), 48_000);
            let want = 69.0 + 12.0 * (hz / 440.0).log2();
            let got = yin(&x, 0, 0.15, 0.01).unwrap() as f64;
            assert!((got - want).abs() < 0.2, "{hz} Hz: {got} vs {want}");
        }
        assert_eq!(yin(&vec![0.0; NEEDED], 0, 0.15, 0.01), None);
    }

    #[test]
    fn extracts_one_note() {
        let mut x = vec![0.0f32; RATE as usize * 2];
        let tone = sine(329.63, 1.0, RATE);
        x[RATE as usize / 2..RATE as usize / 2 + tone.len()].copy_from_slice(&tone);
        let m = extract_melody(&x, "stems");
        let voiced: Vec<f32> = m.f0.iter().copied().filter(|v| *v > 0.0).collect();
        assert!(voiced.len() > 40 && voiced.len() < 55, "{}", voiced.len());
        assert!(voiced.iter().all(|v| (v - 64.0).abs() < 0.3));
        let notes = notes_from_melody(&m.f0, m.hop);
        assert_eq!(notes.len(), 1);
        assert_eq!(notes[0].note, 64);
    }

    #[test]
    fn gates_to_lyrics() {
        let f0 = vec![50.0f32; 500];
        let g = gate_melody(&f0, 0.02, &[(4.0, 6.0)]);
        assert_eq!((g[100], g[250], g[400]), (0.0, 50.0, 0.0));
        assert_eq!(gate_melody(&f0, 0.02, &[]), f0);
    }
}
