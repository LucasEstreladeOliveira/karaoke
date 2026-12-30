// End-of-song score reveal: a little suspense, then the big number.
//   1. "And your score is…"
//   2. Pitch, timing and coverage bars fill one by one, ticking.
//   3. Drumroll while the number spins like a slot machine and slows down.
//   4. Crash: the number lands, the grade stamps in, cheer, confetti for great results.
// Any click or key skips straight to the result.

export const CHEERS = { S: 'Superstar!', A: 'Amazing!', B: 'Great singing!', C: 'Nice effort!', D: 'Keep practising!' };

/** Small synthesized sound effects, so nothing needs to be downloaded. */
function sounds(ctx) {
  if (!ctx || ctx.state !== 'running') return null;
  const out = ctx.createGain();
  out.gain.value = 0.55;
  out.connect(ctx.destination);
  const noise = ctx.createBuffer(1, ctx.sampleRate, ctx.sampleRate);
  const d = noise.getChannelData(0);
  for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
  const env = (node, t, peak, attack, decay) => {
    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(peak, t + attack);
    g.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
    node.connect(g);
    g.connect(out);
    return g;
  };
  const burst = (t, peak, type, freq, decay) => {
    const s = ctx.createBufferSource();
    s.buffer = noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    s.connect(f);
    env(f, t, peak, 0.002, decay);
    s.start(t, Math.random() * 0.5, decay + 0.05);
  };
  const tone = (t, hz, peak, decay, type = 'triangle', slideTo) => {
    const o = ctx.createOscillator();
    o.type = type;
    o.frequency.setValueAtTime(hz, t);
    if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + decay);
    env(o, t, peak, 0.01, decay);
    o.start(t);
    o.stop(t + decay + 0.05);
  };
  return {
    tick() { tone(ctx.currentTime, 1500, 0.05, 0.03, 'square'); },
    roll(secs) {
      const t0 = ctx.currentTime;
      for (let t = 0; t < secs; t += 0.042) {
        const p = t / secs;
        burst(t0 + t, 0.05 + 0.3 * p * p, 'bandpass', 1800, 0.07);
      }
    },
    finale(good) {
      const t = ctx.currentTime;
      burst(t, 0.6, 'highpass', 4500, 1.8); // cymbal
      tone(t, 130, 0.7, 0.45, 'sine', 45);  // boom
      const notes = good ? [523, 659, 784, 1047] : [392, 370, 349, 311]; // ta-da, or a sad trombone
      notes.forEach((hz, i) => tone(t + 0.12 + i * (good ? 0.11 : 0.32), hz, 0.16, good ? (i === 3 ? 0.9 : 0.2) : 0.35));
    },
    // A song's record beaten: a bright fanfare on top of the ta-da.
    fanfare() {
      const t = ctx.currentTime + 0.75;
      [523, 523, 523, 698, 880, 1047].forEach((hz, i) => tone(t + [0, 0.12, 0.24, 0.36, 0.6, 0.84][i], hz, 0.14, i === 5 ? 1.1 : 0.14, 'square'));
    },
    stop() { out.gain.setTargetAtTime(0, ctx.currentTime, 0.05); setTimeout(() => out.disconnect(), 500); },
  };
}

/** A burst of confetti; a second burst while one is falling joins the same animation. */
function confetti(canvas, colors) {
  const c = canvas.getContext('2d');
  if (!canvas.bits) {
    canvas.width = canvas.clientWidth * devicePixelRatio;
    canvas.height = canvas.clientHeight * devicePixelRatio;
  }
  const W = canvas.width, H = canvas.height;
  const t0 = performance.now();
  const bits = Array.from({ length: 160 }, () => ({
    t0,
    x: W / 2 + (Math.random() - 0.5) * W * 0.2,
    y: H * 0.42,
    vx: (Math.random() - 0.5) * W * 0.022,
    vy: -(Math.random() * 0.024 + 0.008) * H,
    r: Math.random() * Math.PI,
    vr: (Math.random() - 0.5) * 0.3,
    s: (Math.random() * 6 + 5) * devicePixelRatio,
    color: colors[Math.floor(Math.random() * colors.length)],
  }));
  if (canvas.bits) { canvas.bits.push(...bits); return; }
  canvas.bits = bits;
  const frame = (now) => {
    c.clearRect(0, 0, W, H);
    canvas.bits = canvas.bits.filter((b) => (now - b.t0) / 1000 < 3);
    for (const b of canvas.bits) {
      const age = (now - b.t0) / 1000;
      b.vy += H * 0.0009;
      b.vx *= 0.99;
      b.x += b.vx;
      b.y += b.vy;
      b.r += b.vr;
      c.globalAlpha = Math.max(0, 1 - Math.max(0, age - 2.2) / 0.8);
      c.save();
      c.translate(b.x, b.y);
      c.rotate(b.r);
      c.fillStyle = b.color;
      c.fillRect(-b.s / 2, -b.s / 4, b.s, b.s / 2);
      c.restore();
    }
    if (canvas.bits.length && canvas.isConnected) requestAnimationFrame(frame);
    else { c.clearRect(0, 0, W, H); canvas.bits = null; }
  };
  requestAnimationFrame(frame);
}

/**
 * Play the reveal inside a card built by the sing view.
 * results = scorer.result() per singer: one, or two side by side for a duet. newBest = a first or a personal best; record = beat the song's record.
 */
export function revealScore(card, results, { ctx, newBest, record = false }) {
  const box = card.querySelector('.sc-box');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const sfx = reduced ? null : sounds(ctx);
  const timers = new Set();
  let skipped = false;
  let wake = null;
  const wait = (ms) => new Promise((res) => {
    if (skipped) return res();
    const id = setTimeout(() => { timers.delete(id); wake = null; res(); }, ms);
    timers.add(id);
    wake = () => { clearTimeout(id); timers.delete(id); res(); };
  });
  const stage = (name) => { box.dataset.stage = name; };
  const scoreEls = [...box.querySelectorAll('.sc-score')];
  const top = Math.max(...results.map((r) => r.score));
  const bars = [...box.querySelectorAll('.sc-bar')];
  const pct = (x) => `${Math.round(x * 100)}%`;

  const finish = () => {
    for (const b of bars) {
      b.querySelector('i').style.width = b.dataset.value;
      b.querySelector('b').textContent = b.dataset.value;
    }
    scoreEls.forEach((el, k) => { el.textContent = String(results[k].score); });
    stage('done');
    if (!skipped && (top >= 80 || newBest || record)) {
      const css = getComputedStyle(document.documentElement);
      const colors = ['--accent', '--ok', '--err'].map((v) => css.getPropertyValue(v).trim()).filter(Boolean);
      const burst = () => confetti(card.querySelector('.sc-confetti'), [...colors, '#8fb8ff', '#ffffff', '#c792ea']);
      burst();
      if (record) setTimeout(burst, 900); // a second burst as the record stamps in
    }
    box.querySelector('[data-act="again"]')?.focus({ preventScroll: true });
  };

  const skip = (e) => {
    if (box.dataset.stage === 'done') return;
    e?.preventDefault?.();
    e?.stopPropagation?.();
    skipped = true;
    for (const id of timers) clearTimeout(id);
    timers.clear();
    wake?.();
    sfx?.stop();
  };
  const onKey = (e) => {
    if (box.dataset.stage === 'done') return document.removeEventListener('keydown', onKey, true);
    skip(e);
  };
  card.addEventListener('click', skip, { capture: true });
  document.addEventListener('keydown', onKey, true);

  (async () => {
    if (reduced) { skipped = true; return finish(); }
    stage('tease');
    await wait(1500);
    stage('bars');
    // Bar by bar; in a duet, the same bar of both singers together.
    const sets = scoreEls.map((el) => [...el.closest('.sc-left').querySelectorAll('.sc-bar')]);
    for (let n = 0; n < Math.max(...sets.map((s) => s.length)); n++) {
      if (skipped) break;
      const now = sets.map((s) => s[n]).filter(Boolean);
      const t0 = performance.now(), D = 650;
      let lastTick = 0;
      while (!skipped) {
        const p = Math.min(1, (performance.now() - t0) / D);
        for (const b of now) {
          const v = Number(b.dataset.raw) * (1 - (1 - p) ** 3);
          b.querySelector('i').style.width = pct(v);
          b.querySelector('b').textContent = pct(v);
        }
        if (performance.now() - lastTick > 70 && p < 1) { sfx?.tick(); lastTick = performance.now(); }
        if (p >= 1) break;
        await new Promise((res) => requestAnimationFrame(res));
      }
      await wait(280);
    }
    if (skipped) return finish();
    stage('roll');
    const ROLL = 2600;
    sfx?.roll(ROLL / 1000);
    const t0 = performance.now();
    while (!skipped) {
      const p = (performance.now() - t0) / ROLL;
      if (p >= 1) break;
      // Wild at first, then closing in on the real score.
      const spread = p < 0.55 ? 100 : Math.max(2, 45 * (1 - p) ** 1.5);
      scoreEls.forEach((el, k) => {
        const v = p < 0.55 ? Math.floor(Math.random() * 101) : results[k].score + Math.round((Math.random() * 2 - 1) * spread);
        el.textContent = String(Math.max(0, Math.min(100, v)));
      });
      await wait(45 + 230 * p * p);
    }
    if (skipped) return finish();
    sfx?.finale(top >= 65 || record);
    if (record) sfx?.fanfare();
    finish();
  })();

  return () => skip();
}
