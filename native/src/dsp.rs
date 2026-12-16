//! Small DSP building blocks used in the audio callback.

use std::f32::consts::PI;

/// RBJ cookbook biquad (transposed direct form II).
#[derive(Clone, Copy, Default)]
pub struct Biquad {
    b0: f32,
    b1: f32,
    b2: f32,
    a1: f32,
    a2: f32,
    z1: f32,
    z2: f32,
}

impl Biquad {
    pub fn lowpass(rate: f32, freq: f32, q: f32) -> Self {
        let w = 2.0 * PI * freq / rate;
        let (sin, cos) = w.sin_cos();
        let alpha = sin / (2.0 * q);
        let a0 = 1.0 + alpha;
        Self::norm((1.0 - cos) / 2.0, 1.0 - cos, (1.0 - cos) / 2.0, a0, -2.0 * cos, 1.0 - alpha)
    }

    pub fn highpass(rate: f32, freq: f32, q: f32) -> Self {
        let w = 2.0 * PI * freq / rate;
        let (sin, cos) = w.sin_cos();
        let alpha = sin / (2.0 * q);
        let a0 = 1.0 + alpha;
        Self::norm((1.0 + cos) / 2.0, -(1.0 + cos), (1.0 + cos) / 2.0, a0, -2.0 * cos, 1.0 - alpha)
    }

    fn norm(b0: f32, b1: f32, b2: f32, a0: f32, a1: f32, a2: f32) -> Self {
        Self { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0, z1: 0.0, z2: 0.0 }
    }

    #[inline]
    pub fn process(&mut self, x: f32) -> f32 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }
}

/// Centre-channel vocal reducer for songs without separated stems.
/// Splits into mid/side; keeps the side (stereo instruments), the low end and the
/// top end of the mid, and scales the mid's voice band by `voice`.
pub struct CentreCut {
    lows: Biquad,
    highs: Biquad,
    v_hp: Biquad,
    v_lp: Biquad,
}

impl CentreCut {
    pub fn new(rate: f32) -> Self {
        let q = std::f32::consts::FRAC_1_SQRT_2;
        Self {
            lows: Biquad::lowpass(rate, 140.0, q),
            highs: Biquad::highpass(rate, 7500.0, q),
            v_hp: Biquad::highpass(rate, 140.0, q),
            v_lp: Biquad::lowpass(rate, 7500.0, q),
        }
    }

    #[inline]
    pub fn process(&mut self, l: f32, r: f32, voice: f32) -> (f32, f32) {
        let mid = 0.5 * (l + r);
        let side = 0.5 * (l - r);
        let keep = self.lows.process(mid) + self.highs.process(mid) + self.v_lp.process(self.v_hp.process(mid)) * voice;
        (keep + side, keep - side)
    }
}

/// Small Freeverb-style mono reverb for the microphone.
pub struct Reverb {
    combs: Vec<Comb>,
    allpasses: Vec<Allpass>,
}

struct Comb {
    buf: Vec<f32>,
    i: usize,
    store: f32,
}

struct Allpass {
    buf: Vec<f32>,
    i: usize,
}

impl Reverb {
    pub fn new(rate: f32) -> Self {
        let scale = rate / 44_100.0;
        let len = |n: f32| ((n * scale) as usize).max(1);
        Self {
            combs: [1116.0, 1188.0, 1277.0, 1356.0, 1422.0, 1491.0]
                .iter()
                .map(|&n| Comb { buf: vec![0.0; len(n)], i: 0, store: 0.0 })
                .collect(),
            allpasses: [556.0, 441.0, 341.0].iter().map(|&n| Allpass { buf: vec![0.0; len(n)], i: 0 }).collect(),
        }
    }

    #[inline]
    pub fn process(&mut self, x: f32) -> f32 {
        const FEEDBACK: f32 = 0.82;
        const DAMP: f32 = 0.3;
        let input = x * 0.05;
        let mut out = 0.0;
        for c in &mut self.combs {
            let y = c.buf[c.i];
            c.store = y * (1.0 - DAMP) + c.store * DAMP;
            c.buf[c.i] = input + c.store * FEEDBACK;
            c.i = (c.i + 1) % c.buf.len();
            out += y;
        }
        for a in &mut self.allpasses {
            let b = a.buf[a.i];
            a.buf[a.i] = out + b * 0.5;
            out = b - out;
            a.i = (a.i + 1) % a.buf.len();
        }
        out
    }
}

/// One-pole smoother so gain changes never click.
#[derive(Clone, Copy)]
pub struct Smooth {
    pub value: f32,
    coef: f32,
}

impl Smooth {
    pub fn new(value: f32, rate: f32, ms: f32) -> Self {
        Self { value, coef: (-1.0 / (rate * ms / 1000.0)).exp() }
    }

    #[inline]
    pub fn next(&mut self, target: f32) -> f32 {
        self.value = target + (self.value - target) * self.coef;
        self.value
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn centre_cut_passes_audio_through_at_full_voice() {
        // With voice = 1, low + voice band + high ≈ mid, so output ≈ input after settling.
        let mut c = CentreCut::new(48_000.0);
        let mut err = 0.0f32;
        for n in 0..48_000 {
            let t = n as f32 / 48_000.0;
            let l = (2.0 * PI * 1000.0 * t).sin();
            let (ol, _) = c.process(l, l, 1.0);
            if n > 4_000 {
                err = err.max((ol - l).abs());
            }
        }
        assert!(err < 0.35, "error {err}");
    }

    #[test]
    fn centre_cut_removes_centred_voice() {
        let mut c = CentreCut::new(48_000.0);
        let mut peak = 0.0f32;
        for n in 0..48_000 {
            let t = n as f32 / 48_000.0;
            let v = (2.0 * PI * 1000.0 * t).sin();
            let (ol, or) = c.process(v, v, 0.0);
            if n > 4_000 {
                peak = peak.max(ol.abs()).max(or.abs());
            }
        }
        assert!(peak < 0.05, "peak {peak}");
    }
}
