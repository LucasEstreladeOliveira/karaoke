// Runs the vocal separator off the main thread.
import { separate } from './separate.js';

self.onmessage = (e) => {
  const { L, R, rate } = e.data;
  try {
    const { instL, instR } = separate(L, R, rate, (p) => self.postMessage({ progress: p }));
    self.postMessage({ ok: true, instL, instR, vocL: L, vocR: R }, [instL.buffer, instR.buffer, L.buffer, R.buffer]);
  } catch (err) {
    self.postMessage({ ok: false, error: String(err?.message || err) });
  }
};
