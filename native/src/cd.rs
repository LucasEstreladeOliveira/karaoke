//! Audio CDs.
//!
//! A `.cda` file is not audio: it is a 44-byte pointer Windows shows for each track of an audio
//! CD (track number, start and length on the disc). To import one we read which track it points
//! to and rip that track from the disc in the drive.
//!
//! Linux: tracks are listed and ripped with `cdparanoia` (pacman -S cdparanoia).
//! macOS: the system mounts audio CDs under /Volumes as AIFF files; ripping is reading those.

use std::path::{Path, PathBuf};
use std::process::Command;

/// Audio CDs play 75 sectors per second.
const SECTORS_PER_SEC: f64 = 75.0;

#[derive(Clone, Debug, PartialEq)]
pub struct CdaInfo {
    pub track: u32,
    pub start_sector: u32,
    pub length_sectors: u32,
}

impl CdaInfo {
    pub fn seconds(&self) -> f64 {
        self.length_sectors as f64 / SECTORS_PER_SEC
    }
}

/// Parse a Windows `.cda` track file (RIFF "CDDA").
pub fn parse_cda(b: &[u8]) -> Option<CdaInfo> {
    if b.len() < 36 || &b[0..4] != b"RIFF" || &b[8..12] != b"CDDA" || &b[12..16] != b"fmt " {
        return None;
    }
    let u16le = |o: usize| u16::from_le_bytes([b[o], b[o + 1]]) as u32;
    let u32le = |o: usize| u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]]);
    let track = u16le(22);
    (track > 0 && track < 100).then(|| CdaInfo { track, start_sector: u32le(28), length_sectors: u32le(32) })
}

#[derive(Clone, Debug)]
pub enum Source {
    /// Track number on the drive, ripped with cdparanoia.
    Drive(u32),
    /// An AIFF file the OS exposes for the track (macOS).
    File(PathBuf),
}

#[derive(Clone, Debug)]
pub struct Track {
    pub number: u32,
    pub seconds: f64,
    pub source: Source,
}

#[derive(Clone, Debug)]
pub struct Disc {
    pub name: String,
    pub tracks: Vec<Track>,
}

/// Find the audio CD in the drive and list its tracks.
pub fn read_disc() -> Result<Disc, String> {
    if cfg!(target_os = "macos") || std::env::var_os("KARAOKE_CD_ROOT").is_some() {
        read_mounted_disc()
    } else {
        read_drive()
    }
}

fn cd_device_args() -> Vec<String> {
    std::env::var("KARAOKE_CD_DEVICE").map(|d| vec!["-d".into(), d]).unwrap_or_default()
}

fn read_drive() -> Result<Disc, String> {
    let out = Command::new("cdparanoia")
        .args(cd_device_args())
        .arg("-Q")
        .output()
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                "Ripping CDs needs cdparanoia. Install it with: sudo pacman -S cdparanoia".to_string()
            } else {
                format!("Could not run cdparanoia: {e}")
            }
        })?;
    // cdparanoia prints its table of contents on stderr.
    let text = String::from_utf8_lossy(&out.stderr);
    let tracks = parse_toc(&text);
    if tracks.is_empty() {
        return Err("No audio CD found. Put a disc in the drive and try again.".into());
    }
    Ok(Disc { name: "Audio CD".into(), tracks })
}

/// Parse `cdparanoia -Q` output lines like "  3.    16503 [03:40.03]    33006 [07:20.06]    no   no  2".
fn parse_toc(text: &str) -> Vec<Track> {
    text.lines()
        .filter_map(|line| {
            let mut it = line.split_whitespace();
            let number: u32 = it.next()?.strip_suffix('.')?.parse().ok()?;
            let length: u32 = it.next()?.parse().ok()?;
            it.next().filter(|s| s.starts_with('['))?;
            Some(Track { number, seconds: length as f64 / SECTORS_PER_SEC, source: Source::Drive(number) })
        })
        .collect()
}

fn read_mounted_disc() -> Result<Disc, String> {
    let root = std::env::var_os("KARAOKE_CD_ROOT").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/Volumes"));
    let vols = std::fs::read_dir(&root).map_err(|e| format!("{}: {e}", root.display()))?;
    for vol in vols.flatten() {
        let Ok(files) = std::fs::read_dir(vol.path()) else { continue };
        let mut tracks: Vec<Track> = files
            .flatten()
            .filter_map(|f| {
                let name = f.file_name().to_string_lossy().to_string();
                let lower = name.to_lowercase();
                if !(lower.ends_with(".aiff") || lower.ends_with(".aif")) {
                    return None;
                }
                // Finder names them "1 Audio Track.aiff", "2 Audio Track.aiff", …
                let number: u32 = name.split(|c: char| !c.is_ascii_digit()).next()?.parse().ok()?;
                let seconds = aiff_seconds(&f.path()).unwrap_or(0.0);
                Some(Track { number, seconds, source: Source::File(f.path()) })
            })
            .collect();
        if !tracks.is_empty() {
            tracks.sort_by_key(|t| t.number);
            return Ok(Disc { name: vol.file_name().to_string_lossy().to_string(), tracks });
        }
    }
    Err("No audio CD found. Put a disc in the drive and try again.".into())
}

/// Find the disc track a `.cda` file points to, checking that the disc in the drive is the right one.
pub fn track_for_cda(info: &CdaInfo) -> Result<Track, String> {
    let disc = read_disc()?;
    let track = disc
        .tracks
        .into_iter()
        .find(|t| t.number == info.track)
        .ok_or_else(|| format!("The CD in the drive has no track {}.", info.track))?;
    if track.seconds > 0.0 && (track.seconds - info.seconds()).abs() > 2.0 {
        return Err(format!(
            "The CD in the drive doesn't match this .cda file: track {} is {} on the disc but {} in the file.",
            info.track,
            mmss(track.seconds),
            mmss(info.seconds())
        ));
    }
    Ok(track)
}

/// Rip one track to a WAV file.
pub fn rip(track: &Track, out: &Path) -> Result<(), String> {
    match &track.source {
        Source::Drive(n) => {
            let status = Command::new("cdparanoia")
                .args(cd_device_args())
                .args(["-q", "-w", &n.to_string()])
                .arg(out)
                .status()
                .map_err(|e| format!("Could not run cdparanoia: {e}"))?;
            if !status.success() || !out.exists() {
                return Err(format!("Ripping track {n} failed. Is the disc scratched or still spinning up?"));
            }
            Ok(())
        }
        Source::File(p) => aiff_to_wav(p, out),
    }
}

fn mmss(s: f64) -> String {
    let s = s.round() as u64;
    format!("{}:{:02}", s / 60, s % 60)
}

// ---------------------------------------------------------------- AIFF

struct Aiff<'a> {
    channels: u16,
    bits: u16,
    rate: f64,
    little_endian: bool,
    data: &'a [u8],
}

fn parse_aiff(b: &[u8]) -> Result<Aiff<'_>, String> {
    if b.len() < 12 || &b[0..4] != b"FORM" || !(&b[8..12] == b"AIFF" || &b[8..12] == b"AIFC") {
        return Err("Not an AIFF file".into());
    }
    let aifc = &b[8..12] == b"AIFC";
    let (mut comm, mut ssnd) = (None, None);
    let mut o = 12;
    while o + 8 <= b.len() {
        let id = &b[o..o + 4];
        let size = u32::from_be_bytes([b[o + 4], b[o + 5], b[o + 6], b[o + 7]]) as usize;
        let body = &b[o + 8..(o + 8 + size).min(b.len())];
        match id {
            b"COMM" => comm = Some(body),
            b"SSND" => ssnd = Some(body),
            _ => {}
        }
        o += 8 + size + (size & 1);
    }
    let comm = comm.filter(|c| c.len() >= 18).ok_or("AIFF file has no format chunk")?;
    let ssnd = ssnd.filter(|s| s.len() >= 8).ok_or("AIFF file has no sound data")?;
    let channels = u16::from_be_bytes([comm[0], comm[1]]);
    let bits = u16::from_be_bytes([comm[6], comm[7]]);
    let rate = extended_to_f64(&comm[8..18]);
    let little_endian = match (aifc, comm.get(18..22)) {
        (true, Some(b"sowt")) => true,
        (true, Some(b"NONE")) | (true, Some(b"twos")) | (false, _) => false,
        (true, Some(other)) => return Err(format!("Compressed AIFF ({}) is not supported", String::from_utf8_lossy(other))),
        (true, None) => false,
    };
    if !matches!(bits, 16 | 24 | 32) || channels == 0 || !(rate > 0.0) {
        return Err(format!("Unsupported AIFF: {bits}-bit, {channels} channels"));
    }
    let offset = u32::from_be_bytes([ssnd[0], ssnd[1], ssnd[2], ssnd[3]]) as usize;
    let data = ssnd.get(8 + offset..).ok_or("AIFF sound data is cut short")?;
    Ok(Aiff { channels, bits, rate, little_endian, data })
}

/// 80-bit IEEE extended (AIFF sample rate) to f64.
fn extended_to_f64(b: &[u8]) -> f64 {
    let exp = (((b[0] & 0x7f) as i32) << 8) | b[1] as i32;
    let mant = u64::from_be_bytes([b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9]]);
    if exp == 0 && mant == 0 {
        return 0.0;
    }
    let v = mant as f64 * 2f64.powi(exp - 16383 - 63);
    if b[0] & 0x80 != 0 { -v } else { v }
}

fn aiff_seconds(path: &Path) -> Option<f64> {
    // Only the header is needed: COMM sits near the start.
    use std::io::Read;
    let mut head = vec![0u8; 4096];
    let n = std::fs::File::open(path).ok()?.read(&mut head).ok()?;
    let b = &head[..n];
    let mut o = 12;
    while o + 26 <= b.len() {
        let size = u32::from_be_bytes([b[o + 4], b[o + 5], b[o + 6], b[o + 7]]) as usize;
        if &b[o..o + 4] == b"COMM" {
            let c = &b[o + 8..];
            let frames = u32::from_be_bytes([c[2], c[3], c[4], c[5]]) as f64;
            let rate = extended_to_f64(&c[8..18]);
            return (rate > 0.0).then(|| frames / rate);
        }
        o += 8 + size + (size & 1);
    }
    None
}

/// Convert AIFF/AIFC PCM to a WAV file (WAV plays everywhere, including in browsers).
pub fn aiff_to_wav(src: &Path, dst: &Path) -> Result<(), String> {
    let bytes = std::fs::read(src).map_err(|e| format!("{}: {e}", src.display()))?;
    let a = parse_aiff(&bytes)?;
    let width = (a.bits / 8) as usize;
    let frame = width * a.channels as usize;
    let len = a.data.len() / frame * frame;
    let rate = a.rate.round() as u32;
    let mut wav = Vec::with_capacity(44 + len);
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + len as u32).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&a.channels.to_le_bytes());
    wav.extend_from_slice(&rate.to_le_bytes());
    wav.extend_from_slice(&(rate * frame as u32).to_le_bytes());
    wav.extend_from_slice(&(frame as u16).to_le_bytes());
    wav.extend_from_slice(&a.bits.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&(len as u32).to_le_bytes());
    if a.little_endian {
        wav.extend_from_slice(&a.data[..len]);
    } else {
        for s in a.data[..len].chunks_exact(width) {
            wav.extend(s.iter().rev());
        }
    }
    std::fs::write(dst, wav).map_err(|e| format!("{}: {e}", dst.display()))
}

#[cfg(test)]
mod tests {
    use super::*;

    pub fn fake_cda(track: u16, length_sectors: u32) -> Vec<u8> {
        let mut b = Vec::new();
        b.extend_from_slice(b"RIFF");
        b.extend_from_slice(&36u32.to_le_bytes());
        b.extend_from_slice(b"CDDAfmt ");
        b.extend_from_slice(&24u32.to_le_bytes());
        b.extend_from_slice(&1u16.to_le_bytes());
        b.extend_from_slice(&track.to_le_bytes());
        b.extend_from_slice(&0x1234_5678u32.to_le_bytes());
        b.extend_from_slice(&150u32.to_le_bytes());
        b.extend_from_slice(&length_sectors.to_le_bytes());
        b.extend_from_slice(&[0u8; 8]);
        b
    }

    #[test]
    fn parses_cda() {
        let info = parse_cda(&fake_cda(3, 75 * 200)).unwrap();
        assert_eq!(info.track, 3);
        assert_eq!(info.seconds(), 200.0);
        assert!(parse_cda(b"RIFF....WAVEfmt ").is_none());
    }

    #[test]
    fn parses_cdparanoia_toc() {
        let toc = "Table of contents (audio tracks only):\n\
            track        length               begin        copy pre ch\n\
            ===========================================================\n\
              1.    16503 [03:40.03]        0 [00:00.00]    no   no  2\n\
             12.    24900 [05:32.00]   190000 [42:13.25]    no   no  2\n\
            TOTAL  41403 [09:12.03]    (audio only)\n";
        let t = parse_toc(toc);
        assert_eq!(t.len(), 2);
        assert_eq!(t[1].number, 12);
        assert_eq!(t[1].seconds, 332.0);
    }

    #[test]
    fn converts_aiff_to_wav() {
        // 44.1 kHz stereo 16-bit big-endian AIFF, 4 frames.
        let mut comm = Vec::new();
        comm.extend_from_slice(&2u16.to_be_bytes());
        comm.extend_from_slice(&4u32.to_be_bytes());
        comm.extend_from_slice(&16u16.to_be_bytes());
        comm.extend_from_slice(&[0x40, 0x0E, 0xAC, 0x44, 0, 0, 0, 0, 0, 0]); // 44100.0
        let samples: Vec<i16> = vec![1000, -1000, 2000, -2000, 3000, -3000, 4000, -4000];
        let mut ssnd = vec![0u8; 8];
        for s in &samples {
            ssnd.extend_from_slice(&s.to_be_bytes());
        }
        let mut b = Vec::new();
        b.extend_from_slice(b"FORM");
        b.extend_from_slice(&((4 + 8 + comm.len() + 8 + ssnd.len()) as u32).to_be_bytes());
        b.extend_from_slice(b"AIFF");
        b.extend_from_slice(b"COMM");
        b.extend_from_slice(&(comm.len() as u32).to_be_bytes());
        b.extend_from_slice(&comm);
        b.extend_from_slice(b"SSND");
        b.extend_from_slice(&(ssnd.len() as u32).to_be_bytes());
        b.extend_from_slice(&ssnd);

        let dir = std::env::temp_dir().join(format!("karaoke-aiff-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let (src, dst) = (dir.join("1 Audio Track.aiff"), dir.join("out.wav"));
        std::fs::write(&src, &b).unwrap();
        assert!((aiff_seconds(&src).unwrap() - 4.0 / 44_100.0).abs() < 1e-9);
        aiff_to_wav(&src, &dst).unwrap();
        let w = std::fs::read(&dst).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(&w[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes([w[24], w[25], w[26], w[27]]), 44_100);
        let first = i16::from_le_bytes([w[44], w[45]]);
        let second = i16::from_le_bytes([w[46], w[47]]);
        assert_eq!((first, second), (1000, -1000));
    }
}
