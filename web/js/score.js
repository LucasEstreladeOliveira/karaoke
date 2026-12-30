// Scoring: compares the singer's pitch with the reference melody, frame by frame.
//   Pitch    65%  close enough to the reference note = full credit, fading to none further off.
//                 Any octave counts. Easy also forgives singing the whole song in another key.
//   Timing   20%  phrase starts close to the original = full credit, fading to none later.
//   How close is "close" depends on the difficulty level (LEVELS).
//   Coverage 15%  share of the sung part where you were singing at all.
// Easy is for people who don't sing: Coverage 70% · Pitch 20% · Timing 10%, with wide limits.
// With Whisper on the server, the words sung are checked line by line too, and the weights become
//   Pitch 50% · Words 20% · Timing 15% · Coverage 15%.
// Karaoke tracks have no lead vocal to take a melody from, so they are scored without pitch
// (pitchlessRef): the reference is "singing" during every lyric line, and the weights become
//   Coverage 65% · Timing 35%, or with Whisper Words 50% · Coverage 30% · Timing 20%.
// Only parts of the song you actually played through are scored; pauses never count.
// Mirrors native/src/score.rs (which has no word check yet).

const W_PITCH = 0.65, W_TIMING = 0.2, W_COVER = 0.15;
export const WEIGHTS = { pitch: W_PITCH, timing: W_TIMING, coverage: W_COVER, words: 0 };
export const WEIGHTS_WITH_WORDS = { pitch: 0.5, timing: 0.15, coverage: 0.15, words: 0.2 };
export const WEIGHTS_NO_PITCH = { pitch: 0, timing: 0.35, coverage: 0.65, words: 0 };
export const WEIGHTS_NO_PITCH_WORDS = { pitch: 0, timing: 0.2, coverage: 0.3, words: 0.5 };
// Easy: joining in is what counts; the rest is what a perfect score needs on top.
const EASY = {
  plain: { pitch: 0.2, timing: 0.1, coverage: 0.7, words: 0 },
  words: { pitch: 0.15, timing: 0.1, coverage: 0.6, words: 0.15 },
  noPitch: { pitch: 0, timing: 0.15, coverage: 0.85, words: 0 },
  noPitchWords: { pitch: 0, timing: 0.1, coverage: 0.7, words: 0.2 },
};
const NORMAL = { plain: WEIGHTS, words: WEIGHTS_WITH_WORDS, noPitch: WEIGHTS_NO_PITCH, noPitchWords: WEIGHTS_NO_PITCH_WORDS };
// A singer is silent for breaths and held-back gaps inside a line: singing this share of a line
// counts as covering all of it, when the reference is whole lines rather than a melody.
const LINE_SINGING = 0.7;

/** Reference for scoring without a melody: 1 during each lyric line, 0 elsewhere. */
export function pitchlessRef(lines, duration, hop = 0.02) {
  const ref = new Float32Array(Math.ceil(duration / hop) + 1);
  for (const l of lines) {
    const a = Math.max(0, Math.floor(l.start / hop)), b = Math.min(ref.length, Math.ceil(l.end / hop));
    for (let i = a; i < b; i++) ref[i] = 1;
  }
  return ref;
}
const ONSET_GAP = 8;       // frames of silence before a phrase start (160 ms)
const ONSET_WINDOW = 20;   // look ±400 ms for the singer's start (further if the level forgives more)

export const RATINGS = ['Miss', 'Good', 'Great', 'Perfect'];

// Pitch: full credit within `full` semitones, none beyond `zero`.
// Timing: full credit for phrase starts within `onFull` seconds, none beyond `onZero`.
// Singing the share `enough` of the melody counts as singing all of it.
export const LEVELS = {
  easy:   { name: 'Easy',   full: 2.0,  zero: 4.0, onFull: 0.4,  onZero: 0.8, enough: 0.8, anyKey: true,  weights: EASY },
  medium: { name: 'Medium', full: 0.5,  zero: 1.0, onFull: 0.15, onZero: 0.4, enough: 1,   anyKey: false, weights: NORMAL },
  hard:   { name: 'Hard',   full: 0.3,  zero: 0.7, onFull: 0.1,  onZero: 0.3, enough: 1,   anyKey: false, weights: NORMAL },
  expert: { name: 'Expert', full: 0.15, zero: 0.4, onFull: 0.06, onZero: 0.2, enough: 1,   anyKey: false, weights: NORMAL },
};

/** Pitch credit for a sung note vs the reference, after octave folding. */
export function pitchCredit(sung, ref, keyShift = 0, level = LEVELS.medium) {
  let d = (sung - keyShift - ref) % 12;
  if (d > 6) d -= 12;
  if (d < -6) d += 12;
  d = Math.abs(d);
  if (d <= level.full) return 1;
  if (d >= level.zero) return 0;
  return (level.zero - d) / (level.zero - level.full);
}

export function grade(score) {
  return score >= 90 ? 'S' : score >= 80 ? 'A' : score >= 65 ? 'B' : score >= 50 ? 'C' : 'D';
}

export class Scorer {
  /**
   * @param ref    array of MIDI notes per frame (0 = silence)
   * @param hop    seconds per frame
   * @param lines  [{ start, end }] lyric lines in song (audio) time, for per-line ratings
   * @param level  'easy' | 'medium' | 'hard' | 'expert' (easy: true is the same as 'easy')
   */
  constructor(ref, hop, lines = [], { level = 'medium', easy = false, pitch = true } = {}) {
    this.ref = ref;
    this.pitched = pitch; // false: ref only marks where to sing (see pitchlessRef)
    this.hop = hop;
    this.level = LEVELS[easy ? 'easy' : level] ?? LEVELS.medium;
    this.easy = this.level.anyKey;
    this.n = ref.length;
    this.window = Math.max(ONSET_WINDOW, Math.round(this.level.onZero / hop)); // frames
    this.enough = pitch ? this.level.enough : LINE_SINGING;
    this.sung = new Float32Array(this.n);     // 0 = not singing
    this.heard = new Uint8Array(this.n);      // 1 = playback passed this frame
    this.lines = lines.map((l, i) => ({ ...l, i, rated: false }));
    this.onsets = [];
    for (let i = 1; i < this.n; i++) {
      if (!(ref[i] > 0)) continue;
      let quiet = true;
      for (let k = 1; k <= ONSET_GAP; k++) if (i - k < 0 || ref[i - k] > 0) { quiet = false; break; }
      if (quiet) this.onsets.push({ i, done: false, credit: 0 });
    }
    this.diffs = [];   // folded pitch differences, for easy-mode key detection
    this.keyShift = 0;
    this.streak = 0;
    this.bestStreak = 0;
    this.lineResults = [];
    this.wordCredits = new Map(); // line index → 0..1, from Whisper
  }

  /** Words credit for a line (0..1), when Whisper has listened to it. */
  setWords(index, credit) {
    if (index >= 0 && index < this.lines.length && Number.isFinite(credit)) this.wordCredits.set(index, Math.max(0, Math.min(1, credit)));
  }

  /** Share of this line's melody where the singer was singing at all (0..1). */
  lineSung(index) {
    const l = this.lines[index];
    if (!l) return 0;
    const a = Math.max(0, Math.floor(l.start / this.hop)), b = Math.min(this.n, Math.ceil(l.end / this.hop));
    let ref = 0, sung = 0;
    for (let i = a; i < b; i++) if (this.ref[i] > 0) { ref++; if (this.sung[i] > 0) sung++; }
    return ref ? sung / ref : 0;
  }

  /** Did playback pass most of this line (so it is fair to judge it)? */
  lineHeard(index) {
    const l = this.lines[index];
    if (!l) return false;
    const a = Math.max(0, Math.floor(l.start / this.hop)), b = Math.min(this.n, Math.ceil(l.end / this.hop));
    let h = 0;
    for (let i = a; i < b; i++) h += this.heard[i];
    return b > a && h >= (b - a) * 0.8;
  }

  /** Record what the singer was doing at song time t (midi or null). */
  push(t, midi) {
    const i = Math.round(t / this.hop);
    if (i < 0 || i >= this.n) return;
    this.sung[i] = midi ?? 0;
    if (this.pitched && midi != null && this.ref[i] > 0) {
      let d = (midi - this.ref[i]) % 12;
      if (d > 6) d -= 12;
      if (d < -6) d += 12;
      this.diffs.push(d);
      if (this.easy && this.diffs.length % 25 === 0) this.keyShift = median(this.diffs.slice(-1500));
    }
  }

  /** Mark playback as having passed [from, to) and settle lines and phrase starts behind `to`. */
  advance(from, to) {
    const a = Math.max(0, Math.round(from / this.hop));
    const b = Math.min(this.n, Math.round(to / this.hop));
    if (b - a > 0 && b - a < 50) for (let i = a; i < b; i++) this.heard[i] = 1; // ignore seeks
    const events = [];
    const now = b;
    for (const o of this.onsets) {
      if (o.done || now < o.i + this.window || !this.heard[o.i]) continue;
      o.done = true;
      let best = Infinity;
      for (let k = -this.window; k <= this.window; k++) {
        const j = o.i + k;
        if (j < 0 || j >= this.n || !(this.sung[j] > 0)) continue;
        // first frame of a sung phrase near the reference start
        if (j > 0 && this.sung[j - 1] > 0 && k > -this.window) continue;
        best = Math.min(best, Math.abs(k) * this.hop);
      }
      // Easy: running on from the phrase before is no late start.
      if (this.easy && this.sung[o.i] > 0) best = 0;
      const { onFull, onZero } = this.level;
      o.credit = best <= onFull ? 1 : best >= onZero ? 0 : (onZero - best) / (onZero - onFull);
    }
    for (const l of this.lines) {
      if (l.rated || to < l.end + 0.1) continue;
      l.rated = true;
      const r = this._rate(l.start, l.end);
      if (!r) continue;
      this.lineResults.push({ index: l.i, ...r });
      this.streak = r.rating >= 2 ? this.streak + 1 : 0;
      this.bestStreak = Math.max(this.bestStreak, this.streak);
      events.push({ index: l.i, rating: RATINGS[r.rating], accuracy: r.accuracy, streak: this.streak });
    }
    return events;
  }

  _rate(start, end) {
    const a = Math.max(0, Math.floor(start / this.hop));
    const b = Math.min(this.n, Math.ceil(end / this.hop));
    let count = 0, credit = 0;
    for (let i = a; i < b; i++) {
      if (!(this.ref[i] > 0) || !this.heard[i]) continue;
      count++;
      if (this.sung[i] > 0) credit += pitchCredit(this.sung[i], this.ref[i], this.keyShift, this.level);
    }
    if (count < 10) return null; // too little melody in this line to judge
    const coverage = Math.min(1, this._sungIn(a, b) / count / this.enough);
    const pitch = Math.min(1, credit / count / this.enough);
    const w = this.level.weights.plain;
    const accuracy = !this.pitched ? coverage
      : this.easy ? (w.coverage * coverage + w.pitch * pitch) / (w.coverage + w.pitch) // rated like the score
        : pitch;
    const rating = accuracy >= 0.85 ? 3 : accuracy >= 0.65 ? 2 : accuracy >= 0.4 ? 1 : 0;
    return { accuracy, rating };
  }

  _sungIn(a, b) {
    let n = 0;
    for (let i = a; i < b; i++) if (this.ref[i] > 0 && this.heard[i] && this.sung[i] > 0) n++;
    return n;
  }

  /** Score so far (or final): { score, grade, pitch, timing, coverage, frames } — parts 0..1. */
  result() {
    let frames = 0, credit = 0, sung = 0;
    for (let i = 0; i < this.n; i++) {
      if (!(this.ref[i] > 0) || !this.heard[i]) continue;
      frames++;
      if (this.sung[i] > 0) { sung++; credit += pitchCredit(this.sung[i], this.ref[i], this.keyShift, this.level); }
    }
    const done = this.onsets.filter((o) => o.done);
    const pitch = !this.pitched ? null : frames ? Math.min(1, credit / frames / this.enough) : 0;
    const coverage = frames ? Math.min(1, sung / frames / this.enough) : 0;
    const timing = done.length ? done.reduce((s, o) => s + o.credit, 0) / done.length : coverage;
    // Words only count once enough lines were checked, so a few misheard lines can't swing it.
    const checked = [...this.wordCredits.values()];
    const judged = this.lines.filter((l, k) => this.lineHeard(k)).length;
    const words = checked.length >= Math.max(3, judged * 0.4) ? checked.reduce((s, x) => s + x, 0) / checked.length : null;
    const set = this.level.weights;
    const w = this.pitched ? (words == null ? set.plain : set.words) : (words == null ? set.noPitch : set.noPitchWords);
    const score = Math.round(100 * (w.pitch * (pitch ?? 0) + w.timing * timing + w.coverage * coverage + w.words * (words ?? 0)));
    const lines = [...this.lineResults].sort((x, y) => y.accuracy - x.accuracy);
    return {
      score, grade: grade(score), pitch, timing, coverage, frames, words, weights: w, wordsChecked: checked.length,
      keyShift: this.easy ? Math.round(this.keyShift) : 0,
      bestStreak: this.bestStreak,
      bestLine: lines[0] ?? null,
      worstLine: lines.length > 1 ? lines[lines.length - 1] : null,
    };
  }
}

function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[s.length >> 1];
}
