// Sing view: full-screen lyrics, transport, guide-vocal and music levels, lyric offset, mic.

import { api, esc, fmtTime, toast, prefs } from './api.js';
import { parseLrc } from './lrc.js';
import { Stage } from './stage.js';
import { Mic } from './mic.js';

export class SingView {
  constructor(root, engine) {
    this.root = root;
    this.engine = engine;
    this.mic = new Mic(engine.ctx);
    this.song = null;
    this.raf = 0;
    this.idleTimer = 0;
    this.saveTimer = 0;

    root.innerHTML = `
      <div class="sing-bg" aria-hidden="true"></div>
      <div class="sing-top">
        <button class="btn icon back" title="Back to library (Esc)" aria-label="Back to library">←</button>
        <div class="now"><b class="now-title"></b><span class="now-artist"></span></div>
        <span class="mode-tag"></span>
        <button class="btn ghost to-edit">Edit lyrics</button>
      </div>
      <div class="stage"></div>
      <div class="loading"><div class="loading-box"><p>Loading song…</p><progress max="1" value="0"></progress></div></div>
      <div class="sing-bottom">
        <div class="seekrow">
          <span class="t-cur">0:00</span>
          <input class="seek" type="range" min="0" max="1" step="0.01" value="0" aria-label="Position">
          <span class="t-dur">0:00</span>
        </div>
        <div class="controls">
          <button class="btn icon play" aria-label="Play (Space)" title="Play / pause (Space)">▶</button>
          <label class="slider" title="Guide vocal level (↑ ↓)">
            <span>Guide vocal</span>
            <input class="vocal" type="range" min="0" max="1" step="0.01">
            <output class="vocal-out"></output>
          </label>
          <label class="slider" title="Music level">
            <span>Music</span>
            <input class="music" type="range" min="0" max="1.5" step="0.01">
            <output class="music-out"></output>
          </label>
          <div class="offset" title="Move the lyrics if they run ahead of or behind the singer">
            <span>Lyrics</span>
            <button class="btn ghost off-earlier" title="Show lyrics earlier ( [ )">earlier</button>
            <output class="off-out">0.0s</output>
            <button class="btn ghost off-later" title="Show lyrics later ( ] )">later</button>
          </div>
          <button class="btn ghost mic-btn" aria-expanded="false">Mic</button>
          <button class="btn icon fs" title="Full screen (F)" aria-label="Full screen">⛶</button>
        </div>
        <div class="mic-panel" hidden>
          <p class="hint">If your mics plug into the home theater, leave this off: the amplifier mixes them with no delay.
          Use this only when the mic signal comes into the computer.</p>
          <div class="mic-row">
            <select class="mic-dev" aria-label="Microphone input"></select>
            <button class="btn mic-toggle">Turn mic on</button>
          </div>
          <label class="slider"><span>Mic volume</span><input class="mic-vol" type="range" min="0" max="2" step="0.01"></label>
          <label class="slider"><span>Echo</span><input class="mic-rev" type="range" min="0" max="1" step="0.01"></label>
          <p class="mic-lat"></p>
        </div>
      </div>`;

    const $ = (s) => root.querySelector(s);
    this.$ = $;
    this.stage = new Stage($('.stage'));

    $('.back').onclick = () => { location.hash = '#/'; };
    $('.to-edit').onclick = () => { location.hash = `#/edit/${this.song.id}`; };
    $('.play').onclick = () => engine.toggle();
    $('.fs').onclick = () => toggleFullscreen();

    const seek = $('.seek');
    seek.addEventListener('input', () => { this.seeking = true; $('.t-cur').textContent = fmtTime(Number(seek.value)); });
    seek.addEventListener('change', () => { engine.seek(Number(seek.value)); this.seeking = false; });

    const vocal = $('.vocal');
    vocal.value = engine.vocal = prefs.get('vocal', 0.1);
    vocal.addEventListener('input', () => this.setVocal(Number(vocal.value)));
    const music = $('.music');
    music.value = engine.music = prefs.get('music', 1);
    music.addEventListener('input', () => { engine.music = Number(music.value); prefs.set('music', engine.music); this.paintLevels(); });

    $('.off-earlier').onclick = () => this.nudgeOffset(0.1);
    $('.off-later').onclick = () => this.nudgeOffset(-0.1);

    $('.mic-btn').onclick = () => this.toggleMicPanel();
    $('.mic-toggle').onclick = () => this.toggleMic();
    $('.mic-dev').onchange = (e) => { if (this.mic.stream) this.toggleMic(e.target.value); };
    $('.mic-vol').value = this.mic.volume;
    $('.mic-vol').oninput = (e) => { this.mic.volume = Number(e.target.value); };
    $('.mic-rev').value = this.mic.reverbMix;
    $('.mic-rev').oninput = (e) => { this.mic.reverbMix = Number(e.target.value); };

    engine.addEventListener('statechange', () => this.paintPlay());
    engine.addEventListener('ended', () => { this.root.classList.add('ended'); this.wake(); });

    this.onKey = (e) => this.key(e);
    this.onMove = () => this.wake();
    this.paintLevels();
  }

  async show(id) {
    this.root.classList.remove('ended');
    this.$('.loading').classList.add('on');
    document.addEventListener('keydown', this.onKey);
    document.addEventListener('pointermove', this.onMove);
    try {
      this.song = await api.song(id);
    } catch (e) {
      toast(e.message, 'error');
      location.hash = '#/';
      return;
    }
    const s = this.song;
    this.$('.now-title').textContent = s.title;
    this.$('.now-artist').textContent = s.artist ? ` · ${s.artist}` : '';
    document.title = `${s.title} · Karaoke`;
    const parsed = parseLrc(s.lyrics);
    this.stage.setLyrics(parsed, { title: s.title, artist: s.artist });
    this.paintOffset();

    try {
      await this.engine.load(s, { onProgress: (p) => { this.$('.loading progress').value = p; } });
    } catch (e) {
      toast(`Could not play this file: ${e.message}`, 'error');
      location.hash = '#/';
      return;
    }
    this.stage.duration = this.engine.duration;
    if (!s.duration || Math.abs(s.duration - this.engine.duration) > 1) {
      api.update(s.id, { duration: Math.round(this.engine.duration) }).catch(() => {});
    }
    const tag = this.$('.mode-tag');
    tag.textContent = this.engine.mode === 'stems' ? 'Studio stems' : 'Basic vocal cut';
    tag.className = `mode-tag ${this.engine.mode}`;
    tag.title = this.engine.mode === 'stems'
      ? 'Vocals and instruments were separated with Demucs.'
      : 'The centre of the stereo mix is filtered out in the browser. Separate the song with Demucs for a much cleaner result.';
    this.$('.seek').max = this.engine.duration;
    this.$('.t-dur').textContent = fmtTime(this.engine.duration);
    this.$('.loading').classList.remove('on');
    this.paintPlay();
    this.loop();
    if (this.mic.settings.enabled) this.toggleMic(this.mic.settings.deviceId, true);
    this.wake();
  }

  hide() {
    cancelAnimationFrame(this.raf);
    this.engine.stop();
    this.mic.disable(false);
    document.removeEventListener('keydown', this.onKey);
    document.removeEventListener('pointermove', this.onMove);
    clearTimeout(this.idleTimer);
    this.flushOffset();
    document.title = 'Karaoke';
  }

  loop() {
    cancelAnimationFrame(this.raf);
    const tick = () => {
      const t = this.engine.currentTime;
      this.stage.update(t + (this.song.offset || 0));
      if (!this.seeking) {
        this.$('.seek').value = t;
        this.$('.t-cur').textContent = fmtTime(t);
      }
      this.raf = requestAnimationFrame(tick);
    };
    tick();
  }

  setVocal(v) {
    this.engine.vocal = v;
    this.$('.vocal').value = v;
    prefs.set('vocal', v);
    this.paintLevels();
  }

  paintLevels() {
    this.$('.vocal-out').textContent = `${Math.round(this.engine.vocal * 100)}%`;
    this.$('.music-out').textContent = `${Math.round(this.engine.music * 100)}%`;
  }

  paintPlay() {
    const b = this.$('.play');
    b.textContent = this.engine.playing ? '❚❚' : '▶';
    b.setAttribute('aria-label', this.engine.playing ? 'Pause (Space)' : 'Play (Space)');
    this.root.classList.toggle('playing', this.engine.playing);
    if (this.engine.playing) this.root.classList.remove('ended');
    this.wake();
  }

  nudgeOffset(d) {
    this.song.offset = Math.round(((this.song.offset || 0) + d) * 10) / 10;
    this.paintOffset();
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flushOffset(), 800);
  }

  flushOffset() {
    clearTimeout(this.saveTimer);
    if (this.song) api.update(this.song.id, { offset: this.song.offset || 0 }).catch(() => {});
  }

  paintOffset() {
    const o = this.song?.offset || 0;
    this.$('.off-out').textContent = `${o > 0 ? '+' : ''}${o.toFixed(1)}s`;
  }

  async toggleMicPanel() {
    const panel = this.$('.mic-panel');
    panel.hidden = !panel.hidden;
    this.$('.mic-btn').setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) await this.fillDevices();
  }

  async fillDevices() {
    try {
      const devs = await Mic.devices();
      const sel = this.$('.mic-dev');
      sel.innerHTML = devs.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Input ${i + 1}`)}</option>`).join('');
      if (this.mic.settings.deviceId) sel.value = this.mic.settings.deviceId;
    } catch { /* permissions not granted yet */ }
  }

  async toggleMic(deviceId, quiet = false) {
    const btn = this.$('.mic-toggle');
    if (this.mic.stream && deviceId === undefined) {
      this.mic.disable();
      btn.textContent = 'Turn mic on';
      this.$('.mic-btn').classList.remove('on');
      this.$('.mic-lat').textContent = '';
      return;
    }
    try {
      await this.mic.enable(deviceId ?? this.$('.mic-dev').value);
      btn.textContent = 'Turn mic off';
      this.$('.mic-btn').classList.add('on');
      await this.fillDevices();
      this.$('.mic-lat').textContent = `Estimated delay ${this.mic.latencyMs} ms. Above about 20 ms singers notice an echo.`;
    } catch (e) {
      if (!quiet) toast(`Microphone: ${e.message}`, 'error');
    }
  }

  wake() {
    this.root.classList.add('awake');
    clearTimeout(this.idleTimer);
    if (this.engine.playing) this.idleTimer = setTimeout(() => {
      if (this.$('.mic-panel').hidden) this.root.classList.remove('awake');
    }, 3000);
  }

  key(e) {
    if (e.target.closest('input[type="text"], input[type="search"], textarea, select')) return;
    const k = e.key;
    if (k === ' ' || k === 'k') { e.preventDefault(); this.engine.toggle(); }
    else if (k === 'ArrowLeft') { e.preventDefault(); this.engine.seek(this.engine.currentTime - 5); }
    else if (k === 'ArrowRight') { e.preventDefault(); this.engine.seek(this.engine.currentTime + 5); }
    else if (k === 'ArrowUp') { e.preventDefault(); this.setVocal(Math.min(1, +(this.engine.vocal + 0.05).toFixed(2))); }
    else if (k === 'ArrowDown') { e.preventDefault(); this.setVocal(Math.max(0, +(this.engine.vocal - 0.05).toFixed(2))); }
    else if (k === '[') this.nudgeOffset(0.1);
    else if (k === ']') this.nudgeOffset(-0.1);
    else if (k === 'f' || k === 'F') toggleFullscreen();
    else if (k === 'Home') this.engine.seek(0);
    else if (k === 'Escape' && !document.fullscreenElement) location.hash = '#/';
    else return;
    this.wake();
  }
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
}
