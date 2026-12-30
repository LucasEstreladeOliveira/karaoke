//! Audio engine: decodes songs into memory, plays them through cpal (PipeWire/ALSA on Linux,
//! CoreAudio on macOS), mixes the instrumental and vocal stems with independent levels, and can
//! pass a microphone through with reverb.

use crate::dsp::{Biquad, CentreCut, Reverb, Smooth};
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{FromSample, SampleFormat, SizedSample, Stream, StreamConfig};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};

// ---------------------------------------------------------------- decoding

/// Decode a file to interleaved stereo f32 at `rate`. `progress` receives 0..=1000.
pub fn decode(path: &Path, rate: u32, progress: &AtomicU32) -> Result<Vec<f32>, String> {
    use symphonia::core::audio::SampleBuffer;
    use symphonia::core::codecs::{DecoderOptions, CODEC_TYPE_NULL};
    use symphonia::core::errors::Error as SErr;
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    let file = std::fs::File::open(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let mss = MediaSourceStream::new(Box::new(file), Default::default());
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }
    let probed = symphonia::default::get_probe()
        .format(&hint, mss, &FormatOptions::default(), &MetadataOptions::default())
        .map_err(|e| format!("Unsupported audio file: {e}"))?;
    let mut format = probed.format;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or("No audio track in file")?;
    let track_id = track.id;
    let total = track.codec_params.n_frames.unwrap_or(0);
    let src_rate = track.codec_params.sample_rate.unwrap_or(44_100);
    let mut decoder = symphonia::default::get_codecs()
        .make(&track.codec_params, &DecoderOptions::default())
        .map_err(|e| format!("Unsupported codec: {e}"))?;

    let mut out: Vec<f32> = Vec::with_capacity(total as usize * 2);
    let mut buf: Option<SampleBuffer<f32>> = None;
    loop {
        let packet = match format.next_packet() {
            Ok(p) => p,
            Err(SErr::IoError(e)) if e.kind() == std::io::ErrorKind::UnexpectedEof => break,
            Err(SErr::ResetRequired) => break,
            Err(e) => return Err(format!("Read error: {e}")),
        };
        if packet.track_id() != track_id {
            continue;
        }
        let decoded = match decoder.decode(&packet) {
            Ok(d) => d,
            Err(SErr::DecodeError(_)) => continue, // skip a corrupt frame
            Err(e) => return Err(format!("Decode error: {e}")),
        };
        let spec = *decoded.spec();
        let ch = spec.channels.count().max(1);
        if buf.as_ref().is_none_or(|b| b.capacity() < decoded.capacity() * ch) {
            buf = Some(SampleBuffer::new(decoded.capacity() as u64, spec));
        }
        let b = buf.as_mut().unwrap();
        b.copy_interleaved_ref(decoded);
        for frame in b.samples().chunks_exact(ch) {
            let (l, r) = if ch == 1 { (frame[0], frame[0]) } else { (frame[0], frame[1]) };
            out.push(l);
            out.push(r);
        }
        if total > 0 {
            progress.store(((out.len() / 2) as u64 * 900 / total).min(900) as u32, Relaxed);
        }
    }
    if out.is_empty() {
        return Err("The file decoded to silence".into());
    }
    let out = if src_rate != rate { resample(&out, src_rate, rate) } else { out };
    progress.store(1000, Relaxed);
    Ok(out)
}

/// Catmull-Rom resampling of interleaved stereo.
fn resample(input: &[f32], from: u32, to: u32) -> Vec<f32> {
    let frames = input.len() / 2;
    let ratio = from as f64 / to as f64;
    let out_frames = ((frames as f64) / ratio).floor() as usize;
    let mut out = Vec::with_capacity(out_frames * 2);
    let at = |i: isize, c: usize| -> f32 {
        let i = i.clamp(0, frames as isize - 1) as usize;
        input[i * 2 + c]
    };
    for n in 0..out_frames {
        let pos = n as f64 * ratio;
        let i = pos.floor() as isize;
        let t = (pos - i as f64) as f32;
        for c in 0..2 {
            let (p0, p1, p2, p3) = (at(i - 1, c), at(i, c), at(i + 1, c), at(i + 2, c));
            let v = p1
                + 0.5 * t * (p2 - p0 + t * (2.0 * p0 - 5.0 * p1 + 4.0 * p2 - p3 + t * (3.0 * (p1 - p2) + p3 - p0)));
            out.push(v);
        }
    }
    out
}

// ---------------------------------------------------------------- engine

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// Separated instrumental + vocals.
    Stems,
    /// Original mix through the centre-cut filter.
    Fallback,
    /// A karaoke track (no lead vocal), played as it is.
    Plain,
}

struct Tracks {
    mode: Mode,
    a: Vec<f32>,         // instrumental, or the original mix
    b: Option<Vec<f32>>, // vocals
    frames: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum LoadStatus {
    Idle,
    Loading(f32),
    Ready,
    Failed(String),
}

/// State shared between the UI thread and the audio callback.
struct Shared {
    tracks: Mutex<Option<Arc<Tracks>>>,
    pos: AtomicU64, // frames
    playing: AtomicBool,
    ended: AtomicBool,
    seek_to: AtomicU64, // u64::MAX = no request
    vocal: AtomicU32,   // f32 bits
    music: AtomicU32,
    latency_us: AtomicU64,
    /// Mic samples to play through the speakers, one queue per input.
    mic: [Mutex<VecDeque<f32>>; 2],
    mic_on: AtomicBool,
    /// Play the mic through the speakers (off when the home theater already does it).
    mic_monitor: AtomicBool,
    /// Mono mic samples for pitch analysis, one queue per singer, drained by the UI thread.
    analysis: [Mutex<VecDeque<f32>>; 2],
    input_latency_us: [AtomicU64; 2],
    /// The input was unplugged.
    input_lost: [AtomicBool; 2],
    mic_volume: AtomicU32,
    mic_reverb: AtomicU32,
    load_progress: AtomicU32,
    load_status: Mutex<LoadStatus>,
    load_generation: AtomicU64,
}

fn f(a: &AtomicU32) -> f32 {
    f32::from_bits(a.load(Relaxed))
}
fn set_f(a: &AtomicU32, v: f32) {
    a.store(v.to_bits(), Relaxed)
}

pub struct DeviceInfo {
    pub id: String,
    pub name: String,
}

/// Which singer an input stream carries.
#[derive(Clone, Copy, PartialEq)]
enum Route {
    /// All its channels are singer k's mic.
    One(usize),
    /// Two mics on one input: left is the first singer, right the second.
    Split,
}

/// Where the second mic of a duet is.
pub enum Second<'a> {
    /// The right channel of the first input.
    RightChannel,
    Device(&'a str),
}

pub struct Engine {
    shared: Arc<Shared>,
    output: Option<Stream>,
    inputs: Vec<Stream>,
    route: Route,
    /// Dropped when the inputs close, which ends the thread watching the second mic.
    watching: Option<Arc<()>>,
    pub rate: u32,
    pub output_name: String,
    pub output_error: Option<String>,
    mode: Option<Mode>,
    duration: f64,
}

impl Engine {
    pub fn new(output_device: Option<&str>, low_latency: bool) -> Self {
        let shared = Arc::new(Shared {
            tracks: Mutex::new(None),
            pos: AtomicU64::new(0),
            playing: AtomicBool::new(false),
            ended: AtomicBool::new(false),
            seek_to: AtomicU64::new(u64::MAX),
            vocal: AtomicU32::new(0.03f32.to_bits()),
            music: AtomicU32::new(1.0f32.to_bits()),
            latency_us: AtomicU64::new(0),
            mic: Default::default(),
            mic_on: AtomicBool::new(false),
            mic_monitor: AtomicBool::new(false),
            analysis: Default::default(),
            input_latency_us: [AtomicU64::new(10_000), AtomicU64::new(10_000)],
            input_lost: Default::default(),
            mic_volume: AtomicU32::new(0.9f32.to_bits()),
            mic_reverb: AtomicU32::new(0.25f32.to_bits()),
            load_progress: AtomicU32::new(0),
            load_status: Mutex::new(LoadStatus::Idle),
            load_generation: AtomicU64::new(0),
        });
        let mut e = Self {
            shared,
            output: None,
            inputs: Vec::new(),
            route: Route::One(0),
            watching: None,
            rate: 48_000,
            output_name: String::new(),
            output_error: None,
            mode: None,
            duration: 0.0,
        };
        e.open_output(output_device, low_latency);
        e
    }

    pub fn host() -> cpal::Host {
        #[cfg(all(target_os = "linux", feature = "pipewire"))]
        if let Ok(h) = cpal::host_from_id(cpal::HostId::PipeWire) {
            return h;
        }
        cpal::default_host()
    }

    pub fn output_devices() -> Vec<DeviceInfo> {
        list_devices(Self::host().output_devices().ok())
    }

    pub fn input_devices() -> Vec<DeviceInfo> {
        list_devices(Self::host().input_devices().ok())
    }

    /// (Re)open the output stream. A song in memory at a different rate must be reloaded.
    pub fn open_output(&mut self, device_id: Option<&str>, low_latency: bool) -> bool {
        self.output = None;
        let host = Self::host();
        let device = device_id
            .and_then(|id| id.parse().ok())
            .and_then(|id| host.device_by_id(&id))
            .or_else(|| host.default_output_device());
        let Some(device) = device else {
            self.output_error = Some("No audio output device found".into());
            return false;
        };
        self.output_name = device.to_string();
        let supported = match device.default_output_config() {
            Ok(c) => c,
            Err(e) => {
                self.output_error = Some(format!("Output device: {e}"));
                return false;
            }
        };
        let rate = supported.sample_rate();
        let format = supported.sample_format();
        let mut config: StreamConfig = supported.config();
        if low_latency {
            if let cpal::SupportedBufferSize::Range { min, max } = supported.buffer_size() {
                config.buffer_size = cpal::BufferSize::Fixed(256.clamp(*min, *max));
            }
        }
        let rate_changed = rate != self.rate;
        self.rate = rate;
        let built = match format {
            SampleFormat::F32 => build_output::<f32>(&device, &config, self.shared.clone()),
            SampleFormat::I16 => build_output::<i16>(&device, &config, self.shared.clone()),
            SampleFormat::I32 => build_output::<i32>(&device, &config, self.shared.clone()),
            SampleFormat::U16 => build_output::<u16>(&device, &config, self.shared.clone()),
            SampleFormat::F64 => build_output::<f64>(&device, &config, self.shared.clone()),
            other => Err(format!("Unsupported output sample format {other}")),
        };
        // Low-latency buffers can be refused; fall back to the device default.
        let built = match built {
            Err(_) if low_latency => {
                config.buffer_size = cpal::BufferSize::Default;
                match format {
                    SampleFormat::F32 => build_output::<f32>(&device, &config, self.shared.clone()),
                    SampleFormat::I16 => build_output::<i16>(&device, &config, self.shared.clone()),
                    _ => Err("Could not open output".into()),
                }
            }
            b => b,
        };
        match built {
            Ok(s) => {
                if let Err(e) = s.play() {
                    self.output_error = Some(format!("Could not start audio: {e}"));
                    return false;
                }
                self.output = Some(s);
                self.output_error = None;
                if rate_changed {
                    // Decoded audio is at the old rate.
                    self.unload();
                }
                true
            }
            Err(e) => {
                self.output_error = Some(e);
                false
            }
        }
    }

    /// Start decoding a song in the background. Poll `status()`.
    pub fn load(&mut self, original: PathBuf, stems: Option<(PathBuf, PathBuf)>, plain: bool) {
        self.stop();
        *self.shared.tracks.lock().unwrap() = None;
        self.mode = None;
        self.duration = 0.0;
        let generation = self.shared.load_generation.fetch_add(1, Relaxed) + 1;
        self.shared.load_progress.store(0, Relaxed);
        *self.shared.load_status.lock().unwrap() = LoadStatus::Loading(0.0);
        let shared = self.shared.clone();
        let rate = self.rate;
        std::thread::spawn(move || {
            let result = (|| -> Result<Tracks, String> {
                if let Some((inst, voc)) = stems {
                    let p2 = AtomicU32::new(0);
                    let (a, b) = std::thread::scope(|s| {
                        let h = s.spawn(|| decode(&voc, rate, &p2));
                        let a = decode(&inst, rate, &shared.load_progress);
                        (a, h.join().unwrap_or_else(|_| Err("decoder crashed".into())))
                    });
                    let (a, b) = (a?, b?);
                    let frames = (a.len().min(b.len()) / 2) as u64;
                    Ok(Tracks { mode: Mode::Stems, a, b: Some(b), frames })
                } else {
                    let a = decode(&original, rate, &shared.load_progress)?;
                    let frames = (a.len() / 2) as u64;
                    Ok(Tracks { mode: if plain { Mode::Plain } else { Mode::Fallback }, a, b: None, frames })
                }
            })();
            if shared.load_generation.load(Relaxed) != generation {
                return; // a newer load replaced this one
            }
            match result {
                Ok(t) => {
                    *shared.tracks.lock().unwrap() = Some(Arc::new(t));
                    shared.pos.store(0, Relaxed);
                    *shared.load_status.lock().unwrap() = LoadStatus::Ready;
                }
                Err(e) => *shared.load_status.lock().unwrap() = LoadStatus::Failed(e),
            }
        });
    }

    pub fn unload(&mut self) {
        self.stop();
        self.shared.load_generation.fetch_add(1, Relaxed);
        *self.shared.tracks.lock().unwrap() = None;
        *self.shared.load_status.lock().unwrap() = LoadStatus::Idle;
        self.mode = None;
        self.duration = 0.0;
    }

    pub fn status(&mut self) -> LoadStatus {
        let st = self.shared.load_status.lock().unwrap().clone();
        match st {
            LoadStatus::Loading(_) => LoadStatus::Loading(self.shared.load_progress.load(Relaxed) as f32 / 1000.0),
            LoadStatus::Ready => {
                if self.mode.is_none() {
                    if let Some(t) = self.shared.tracks.lock().unwrap().as_ref() {
                        self.mode = Some(t.mode);
                        self.duration = t.frames as f64 / self.rate as f64;
                    }
                }
                LoadStatus::Ready
            }
            s => s,
        }
    }

    pub fn mode(&self) -> Option<Mode> {
        self.mode
    }
    pub fn duration(&self) -> f64 {
        self.duration
    }
    pub fn is_playing(&self) -> bool {
        self.shared.playing.load(Relaxed)
    }
    /// True once after the song reaches its end.
    pub fn take_ended(&self) -> bool {
        self.shared.ended.swap(false, Relaxed)
    }

    /// Position as heard through the speakers, in seconds.
    pub fn position(&self) -> f64 {
        let req = self.shared.seek_to.load(Relaxed);
        let frames = if req != u64::MAX { req } else { self.shared.pos.load(Relaxed) };
        let t = frames as f64 / self.rate as f64;
        if self.is_playing() {
            (t - self.shared.latency_us.load(Relaxed) as f64 / 1e6).max(0.0)
        } else {
            t
        }
    }

    pub fn latency_ms(&self) -> f64 {
        self.shared.latency_us.load(Relaxed) as f64 / 1000.0
    }

    pub fn play(&self) {
        if self.mode.is_none() {
            return;
        }
        if self.position() >= self.duration - 0.05 {
            self.seek(0.0);
        }
        self.shared.ended.store(false, Relaxed);
        self.shared.playing.store(true, Relaxed);
    }
    pub fn pause(&self) {
        self.shared.playing.store(false, Relaxed);
    }
    pub fn toggle(&self) {
        if self.is_playing() { self.pause() } else { self.play() }
    }
    pub fn stop(&self) {
        self.pause();
        self.shared.seek_to.store(u64::MAX, Relaxed);
        self.shared.pos.store(0, Relaxed);
    }
    pub fn seek(&self, secs: f64) {
        let secs = secs.clamp(0.0, self.duration.max(0.0));
        let frame = (secs * self.rate as f64) as u64;
        self.shared.seek_to.store(frame, Relaxed);
        if !self.is_playing() {
            // No callback is consuming requests while paused: apply directly.
            self.shared.pos.store(frame, Relaxed);
            self.shared.seek_to.store(u64::MAX, Relaxed);
        }
    }

    pub fn set_vocal(&self, v: f32) {
        set_f(&self.shared.vocal, v.clamp(0.0, 1.0));
    }
    pub fn vocal(&self) -> f32 {
        f(&self.shared.vocal)
    }
    pub fn set_music(&self, v: f32) {
        set_f(&self.shared.music, v.clamp(0.0, 1.5));
    }
    pub fn music(&self) -> f32 {
        f(&self.shared.music)
    }

    // ------------------------------------------------------------ microphone

    /// Open the mic, or the two mics of a duet. If there is no second mic it opens the first one
    /// alone, and the answer says why.
    pub fn mic_enable(&mut self, device_id: Option<&str>, duet: Option<Second>) -> Result<Option<String>, String> {
        self.mic_disable();
        let host = Self::host();
        let first = device_id
            .and_then(|id| id.parse().ok())
            .and_then(|id| host.device_by_id(&id))
            .or_else(|| host.default_input_device())
            .ok_or("No microphone input found")?;
        let mut note = None;
        let mut inputs = Vec::new();
        let mut route = Route::One(0);
        match duet {
            None => {}
            Some(Second::RightChannel) => match self.open_input(&first, Route::Split) {
                Ok(s) => {
                    inputs.push(s);
                    route = Route::Split;
                }
                Err(_) => note = Some("Duet is off: this input has only one channel. Choose the second mic's input.".to_string()),
            },
            Some(Second::Device(id)) => {
                let same = first.id().is_ok_and(|x| x.to_string() == id);
                match id.parse().ok().and_then(|id| host.device_by_id(&id)).filter(|_| !same) {
                    None => note = Some("Duet is off: the second mic isn't plugged in.".to_string()),
                    Some(d) => match self.open_input(&d, Route::One(1)) {
                        Ok(s) => {
                            inputs.push(s);
                            self.watch_second(id.to_string());
                        }
                        Err(e) => note = Some(format!("Duet is off: {e}")),
                    },
                }
            }
        }
        if route != Route::Split {
            inputs.insert(0, self.open_input(&first, Route::One(0))?);
        }
        self.route = route;
        self.inputs = inputs;
        self.shared.mic_on.store(true, Relaxed);
        Ok(note)
    }

    /// Notice when the second mic is unplugged. PipeWire and PulseAudio don't always report it: they
    /// may move the stream to another mic, which would then sing for both.
    fn watch_second(&mut self, id: String) {
        let alive = Arc::new(());
        let watch = Arc::downgrade(&alive);
        self.watching = Some(alive);
        let shared = self.shared.clone();
        std::thread::spawn(move || {
            let mut missing = 0;
            loop {
                std::thread::sleep(std::time::Duration::from_secs(1));
                if watch.strong_count() == 0 {
                    return;
                }
                // An empty list says nothing about the mic: the sound system may be busy.
                let ids: Vec<String> = Self::input_devices().into_iter().map(|d| d.id).collect();
                missing = if ids.is_empty() || ids.contains(&id) { 0 } else { missing + 1 };
                // Twice in a row, in case the list was read while it changed.
                if missing >= 2 && watch.strong_count() > 0 {
                    shared.input_lost[1].store(true, Relaxed);
                    return;
                }
            }
        });
    }

    fn open_input(&self, device: &cpal::Device, route: Route) -> Result<Stream, String> {
        let name = device.to_string();
        let least = if route == Route::Split { 2 } else { 1 };
        let configs: Vec<_> = device.supported_input_configs().map_err(|e| e.to_string())?.collect();
        // The mic must run at the output rate; there is no resampler on this path.
        let range = configs
            .iter()
            .filter(|c| c.min_sample_rate() <= self.rate && c.max_sample_rate() >= self.rate && c.channels() >= least)
            .min_by_key(|c| (c.sample_format() != SampleFormat::F32, c.channels()))
            .ok_or_else(|| format!("{name} cannot run at {} Hz like the output", self.rate))?;
        let supported = range.with_sample_rate(self.rate);
        let format = supported.sample_format();
        let mut config: StreamConfig = supported.config();
        if let cpal::SupportedBufferSize::Range { min, max } = supported.buffer_size() {
            config.buffer_size = cpal::BufferSize::Fixed(128.clamp(*min, *max));
        }
        let build = |config: &StreamConfig| match format {
            SampleFormat::F32 => build_input::<f32>(device, config, self.shared.clone(), route),
            SampleFormat::I16 => build_input::<i16>(device, config, self.shared.clone(), route),
            SampleFormat::I32 => build_input::<i32>(device, config, self.shared.clone(), route),
            other => Err(format!("Unsupported mic sample format {other}")),
        };
        let stream = build(&config).or_else(|_| {
            config.buffer_size = cpal::BufferSize::Default;
            build(&config)
        })?;
        stream.play().map_err(|e| e.to_string())?;
        Ok(stream)
    }

    pub fn mic_disable(&mut self) {
        self.shared.mic_on.store(false, Relaxed);
        self.inputs.clear();
        self.watching = None;
        self.route = Route::One(0);
        for q in self.shared.mic.iter().chain(&self.shared.analysis) {
            if let Ok(mut q) = q.lock() {
                q.clear();
            }
        }
        for lost in &self.shared.input_lost {
            lost.store(false, Relaxed);
        }
    }

    /// Two mics are being listened to.
    pub fn duet(&self) -> bool {
        self.route == Route::Split || self.inputs.len() == 2
    }
    /// …both on one input, left and right.
    pub fn duet_split(&self) -> bool {
        self.route == Route::Split
    }
    /// The second mic was unplugged.
    pub fn second_mic_lost(&self) -> bool {
        self.inputs.len() == 2 && self.shared.input_lost[1].load(Relaxed)
    }

    pub fn set_mic_monitor(&self, on: bool) {
        self.shared.mic_monitor.store(on, Relaxed);
        if !on {
            for q in &self.shared.mic {
                if let Ok(mut q) = q.lock() {
                    q.clear();
                }
            }
        }
    }

    /// Move the new mic samples (mono, at `self.rate`) of each singer into `out`. Both queues are
    /// held at once, so two channels of one input stay in step.
    pub fn drain_mics(&self, out: [&mut Vec<f32>; 2]) {
        let [a, b] = &self.shared.analysis;
        if let (Ok(mut a), Ok(mut b)) = (a.lock(), b.lock()) {
            out[0].extend(a.drain(..));
            out[1].extend(b.drain(..));
        }
    }

    /// Time from singer k's mic capturing sound to the app receiving it, in seconds.
    pub fn input_latency(&self, k: usize) -> f64 {
        let input = if self.route == Route::Split { 0 } else { k };
        self.shared.input_latency_us[input].load(Relaxed) as f64 / 1e6
    }

    pub fn mic_active(&self) -> bool {
        !self.inputs.is_empty()
    }
    pub fn set_mic_volume(&self, v: f32) {
        set_f(&self.shared.mic_volume, v);
    }
    pub fn set_mic_reverb(&self, v: f32) {
        set_f(&self.shared.mic_reverb, v);
    }
}

fn list_devices<I: Iterator<Item = cpal::Device>>(devs: Option<I>) -> Vec<DeviceInfo> {
    devs.into_iter()
        .flatten()
        .filter_map(|d| Some(DeviceInfo { id: d.id().ok()?.to_string(), name: d.to_string() }))
        .collect()
}

fn build_output<T>(device: &cpal::Device, config: &StreamConfig, shared: Arc<Shared>) -> Result<Stream, String>
where
    T: SizedSample + FromSample<f32>,
{
    let channels = config.channels as usize;
    let rate = config.sample_rate as f32;
    let mut cut = CentreCut::new(rate);
    let mut reverb = Reverb::new(rate);
    let mut mic_hp = Biquad::highpass(rate, 90.0, 0.7);
    let mut g_music = Smooth::new(1.0, rate, 20.0);
    let mut g_vocal = Smooth::new(0.0, rate, 20.0);
    let mut g_mic = Smooth::new(0.0, rate, 20.0);
    let mut g_wet = Smooth::new(0.0, rate, 20.0);
    let mut fade = Smooth::new(0.0, rate, 4.0); // de-click on play/pause/seek
    let mut mic_buf: Vec<f32> = Vec::with_capacity(4096);
    let max_mic_backlog = (rate * 0.03) as usize; // keep at most 30 ms queued

    device
        .build_output_stream(
            config.clone(),
            move |data: &mut [T], info: &cpal::OutputCallbackInfo| {
                let ts = info.timestamp();
                if let Some(d) = ts.playback.checked_duration_since(ts.callback) {
                    shared.latency_us.store(d.as_micros() as u64, Relaxed);
                }
                let tracks = shared.tracks.try_lock().ok().and_then(|t| t.clone());
                let seek = shared.seek_to.swap(u64::MAX, Relaxed);
                if seek != u64::MAX {
                    shared.pos.store(seek, Relaxed);
                    fade.value = 0.0;
                }
                let mut pos = shared.pos.load(Relaxed);
                let playing = shared.playing.load(Relaxed) && tracks.is_some();
                let vocal_target = f(&shared.vocal);
                let music_target = f(&shared.music);

                // Pull the mic samples for this buffer.
                let frames = data.len() / channels;
                mic_buf.clear();
                let mic_on = shared.mic_on.load(Relaxed) && shared.mic_monitor.load(Relaxed);
                if mic_on {
                    for q in &shared.mic {
                        let Ok(mut q) = q.try_lock() else { continue };
                        while q.len() > max_mic_backlog + frames {
                            q.pop_front();
                        }
                        let n = frames.min(q.len());
                        if mic_buf.len() < n {
                            mic_buf.resize(n, 0.0);
                        }
                        for (out, v) in mic_buf.iter_mut().zip(q.drain(..n)) {
                            *out += v;
                        }
                    }
                }
                let mic_vol = if mic_on { f(&shared.mic_volume) } else { 0.0 };
                let wet = f(&shared.mic_reverb);

                for (n, frame) in data.chunks_mut(channels).enumerate() {
                    let mut l = 0.0f32;
                    let mut r = 0.0f32;
                    let fd = fade.next(if playing { 1.0 } else { 0.0 });
                    if let Some(t) = tracks.as_ref() {
                        if (playing || fd > 0.001) && pos < t.frames {
                            let i = pos as usize * 2;
                            let gm = g_music.next(music_target);
                            let gv = g_vocal.next(vocal_target);
                            match t.mode {
                                Mode::Stems => {
                                    let b = t.b.as_ref().unwrap();
                                    l = t.a[i] * gm + b[i] * gv;
                                    r = t.a[i + 1] * gm + b[i + 1] * gv;
                                }
                                Mode::Fallback => {
                                    let (cl, cr) = cut.process(t.a[i], t.a[i + 1], gv);
                                    l = cl * gm;
                                    r = cr * gm;
                                }
                                Mode::Plain => {
                                    l = t.a[i] * gm;
                                    r = t.a[i + 1] * gm;
                                }
                            }
                            l *= fd;
                            r *= fd;
                            if playing {
                                pos += 1;
                            }
                        }
                    }
                    // Microphone with reverb, mixed in whether or not a song plays.
                    let m = mic_buf.get(n).copied().unwrap_or(0.0);
                    let gmic = g_mic.next(mic_vol);
                    let gw = g_wet.next(wet);
                    if gmic > 0.0001 {
                        let x = mic_hp.process(m);
                        let y = x * (1.0 - gw * 0.5) + reverb.process(x) * gw * 3.0;
                        l += y * gmic;
                        r += y * gmic;
                    }
                    let (l, r) = (soft_clip(l), soft_clip(r));
                    if channels == 1 {
                        frame[0] = T::from_sample(0.5 * (l + r));
                    } else {
                        frame[0] = T::from_sample(l);
                        frame[1] = T::from_sample(r);
                        for s in frame.iter_mut().skip(2) {
                            *s = T::from_sample(0.0);
                        }
                    }
                }
                if let Some(t) = tracks.as_ref() {
                    if playing && pos >= t.frames {
                        shared.playing.store(false, Relaxed);
                        shared.ended.store(true, Relaxed);
                    }
                }
                // Don't clobber a seek that arrived while we were rendering.
                if shared.seek_to.load(Relaxed) == u64::MAX {
                    shared.pos.store(pos, Relaxed);
                }
            },
            |e| eprintln!("audio output: {e}"),
            None,
        )
        .map_err(|e| format!("Could not open audio output: {e}"))
}

fn build_input<T>(device: &cpal::Device, config: &StreamConfig, shared: Arc<Shared>, route: Route) -> Result<Stream, String>
where
    T: SizedSample,
    f32: FromSample<T>,
{
    let channels = config.channels as usize;
    let (input, split) = match route {
        Route::One(k) => (k, false),
        Route::Split => (0, true),
    };
    let lost = shared.clone();
    device
        .build_input_stream(
            config.clone(),
            move |data: &[T], info: &cpal::InputCallbackInfo| {
                let ts = info.timestamp();
                if let Some(d) = ts.callback.checked_duration_since(ts.capture) {
                    shared.input_latency_us[input].store(d.as_micros() as u64, Relaxed);
                }
                let monitor = shared.mic_monitor.load(Relaxed);
                let mut mq = if monitor { shared.mic[input].try_lock().ok() } else { None };
                let mut aq = [shared.analysis[input].try_lock().ok(), if split { shared.analysis[1].try_lock().ok() } else { None }];
                if split && aq.iter().any(Option::is_none) {
                    aq = [None, None]; // both or neither, or the channels would drift apart
                }
                for frame in data.chunks(channels) {
                    // Mix all input channels: a mono mic may arrive on either side.
                    let s: f32 = frame.iter().map(|&x| f32::from_sample_(x)).sum::<f32>();
                    if let Some(q) = mq.as_mut() {
                        q.push_back(s);
                    }
                    for (k, q) in aq.iter_mut().enumerate() {
                        if let Some(q) = q {
                            q.push_back(if split { f32::from_sample_(frame[k]) } else { s });
                        }
                    }
                }
                for q in mq.iter_mut().chain(aq.iter_mut().flatten()) {
                    while q.len() > 48_000 {
                        q.pop_front();
                    }
                }
            },
            move |e| {
                eprintln!("audio input: {e}");
                if matches!(e.kind(), cpal::ErrorKind::DeviceNotAvailable | cpal::ErrorKind::StreamInvalidated) {
                    lost.input_lost[input].store(true, Relaxed);
                }
            },
            None,
        )
        .map_err(|e| format!("Could not open microphone: {e}"))
}

#[inline]
fn soft_clip(x: f32) -> f32 {
    if x.abs() < 0.9 { x } else { x.signum() * (0.9 + 0.1 * ((x.abs() - 0.9) / 0.1).tanh()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resample_keeps_length_ratio_and_dc() {
        let input = vec![0.5f32; 44_100 * 2];
        let out = resample(&input, 44_100, 48_000);
        assert_eq!(out.len() / 2, 48_000);
        assert!(out.iter().all(|&v| (v - 0.5).abs() < 1e-5));
    }

    #[test]
    fn decodes_wav_and_resamples() {
        // 1 s of 44.1 kHz stereo 16-bit: left = +0.5, right = -0.25.
        let rate = 44_100u32;
        let mut wav = Vec::new();
        let data_len = rate * 4;
        wav.extend_from_slice(b"RIFF");
        wav.extend_from_slice(&(36 + data_len).to_le_bytes());
        wav.extend_from_slice(b"WAVEfmt ");
        wav.extend_from_slice(&16u32.to_le_bytes());
        wav.extend_from_slice(&1u16.to_le_bytes());
        wav.extend_from_slice(&2u16.to_le_bytes());
        wav.extend_from_slice(&rate.to_le_bytes());
        wav.extend_from_slice(&(rate * 4).to_le_bytes());
        wav.extend_from_slice(&4u16.to_le_bytes());
        wav.extend_from_slice(&16u16.to_le_bytes());
        wav.extend_from_slice(b"data");
        wav.extend_from_slice(&data_len.to_le_bytes());
        for _ in 0..rate {
            wav.extend_from_slice(&16_384i16.to_le_bytes());
            wav.extend_from_slice(&(-8_192i16).to_le_bytes());
        }
        let path = std::env::temp_dir().join(format!("karaoke-test-{}.wav", std::process::id()));
        std::fs::write(&path, wav).unwrap();
        let progress = AtomicU32::new(0);
        let out = decode(&path, 48_000, &progress).unwrap();
        let _ = std::fs::remove_file(&path);
        assert_eq!(out.len() / 2, 48_000);
        assert!((out[1000] - 0.5).abs() < 1e-3 && (out[1001] + 0.25).abs() < 1e-3);
        assert_eq!(progress.load(Relaxed), 1000);
    }
}
