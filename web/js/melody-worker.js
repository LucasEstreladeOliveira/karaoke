// Extracts the reference melody off the main thread.
import { extractMelody } from './pitch.js';

self.onmessage = (e) => {
  const { channels, rate, source } = e.data;
  try {
    self.postMessage({ ok: true, melody: extractMelody(channels, rate, source) });
  } catch (err) {
    self.postMessage({ ok: false, error: String(err?.message || err) });
  }
};
