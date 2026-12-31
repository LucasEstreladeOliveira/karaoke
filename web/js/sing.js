// Sing view: full-screen lyrics, transport, guide-vocal and music levels, lyric offset,
// microphone setup and scoring.

import { api, esc, fmtTime, toast, prefs, syncProgress, jobLabel } from './api.js';
import { parseLrc } from './lrc.js';
import { Stage, lineEnd } from './stage.js';
import { Mic, SETUPS } from './mic.js';
import { Scorer, pitchCredit, LEVELS, pitchlessRef } from './score.js';
import { notesFromMelody, gateMelody, MELODY_ALGO } from './pitch.js';
import { revealScore, CHEERS } from './reveal.js';
import { LineRecorder, wav16k } from './listen.js';
import { wordCredit } from './words.js';
import { NextUp, takeAutoplay } from './party.js';
import { romanizeLyrics, hasHangul } from './romanize.js';
import { readMarks, quickSplit, sings, partMelody, partPitchless } from './duet.js';
import { SingerPicker, boardHtml, boardNews } from './singers.js';

const WORDS_TAIL = 0.6;    // keep recording this long after a line ends (singers run late)
const WORDS_BACKLOG = 3;   // lines waiting for Whisper before new ones are skipped

const LANE_PAST = 2.5;    // seconds of history in the pitch lane
const LANE_FUTURE = 4;    // seconds of upcoming notes

export class SingView {
  constructor(root, engine) {
    this.root = root;
    this.engine = engine;
    this.mic = new Mic(engine.ctx, engine.master);
    this.song = null;
    this.raf = 0;
    this.idleTimer = 0;
    this.saveTimer = 0;
    this.melody = null;
    this.voices = [];          // who is scored: one singer, or two in a duet (see resetScore)
    this.parts = null;         // a duet: who sings each lyric line
    this.recorders = [];       // mic recordings for the word check (Whisper), one per mic
    this.wordJobs = new Set();
    this.wordsAvailable = false;

    root.innerHTML = `
      <div class="sing-bg" aria-hidden="true"><i class="beam"></i><i class="beam"></i><i class="beam"></i><i class="beam"></i><i class="floor"></i></div>
      <div class="stage"></div>
      <canvas class="lane" aria-hidden="true"></canvas>
      <div class="rating-pop" aria-live="polite"></div>
      <div class="rating-pop two" aria-live="polite"></div>
      <div class="sing-top">
        <button class="btn icon back" title="Back to library (Esc)" aria-label="Back to library">←</button>
        <img class="now-cover" alt="" hidden>
        <div class="now"><b class="now-title"></b><span class="now-artist"></span></div>
        <button class="btn ghost singer-btn" type="button"></button>
        <button class="btn ghost singer-btn two" type="button" hidden></button>
        <span class="mode-tag"></span>
        <span class="sync-tag" hidden title="Whisper is timing the lyrics to this recording. They will update by themselves.">Syncing lyrics…</span>
        <button class="btn ghost script-btn" hidden></button>
        <button class="btn ghost to-edit">Edit lyrics</button>
      </div>
      <div class="loading"><div class="loading-box"><p>Loading song…</p><progress max="1" value="0"></progress></div></div>
      <div class="score-card" hidden></div>
      <div class="singer-pick" hidden></div>
      <div class="singer-pick two" hidden></div>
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
          <div class="offset" title="Move all the lyrics if they run ahead of or behind the music">
            <span>Lyrics</span>
            <button class="btn ghost off-earlier1" title="Show lyrics 1 second earlier ( { )">«</button>
            <button class="btn ghost off-earlier" title="Show lyrics 0.1 s earlier ( [ )">‹</button>
            <input class="off-in" type="number" step="0.1" min="-30" max="30" inputmode="decimal"
              title="Lyrics offset in seconds: below 0 shows them later (for a track that starts late), above 0 earlier" aria-label="Lyrics offset in seconds">
            <button class="btn ghost off-later" title="Show lyrics 0.1 s later ( ] )">›</button>
            <button class="btn ghost off-later1" title="Show lyrics 1 second later ( } )">»</button>
            <button class="btn ghost off-now" title="Press when a line should start: moves all the lyrics so the nearest line starts now ( N )">Line starts now</button>
          </div>
          <button class="btn ghost mic-btn" aria-expanded="false">Mic &amp; score</button>
          <button class="btn icon fs" title="Full screen (F)" aria-label="Full screen">⛶</button>
        </div>
        <div class="mic-panel" hidden>
          <div class="setup-pick" role="radiogroup" aria-label="Audio setup">
            <button class="setup-opt" data-setup="home" role="radio">
              <b>Home theater</b>
              <span>Mics plug into the home theater. Its mic out goes to the computer for scoring.</span>
            </button>
            <button class="setup-opt" data-setup="mixed" role="radio">
              <b>Home theater, mixed output</b>
              <span>Its only output has the music and the mics together. The music is taken out before scoring.</span>
            </button>
            <button class="setup-opt" data-setup="computer" role="radio">
              <b>This computer</b>
              <span>No home theater: a USB mic into the computer, music on its speakers or headphones.</span>
            </button>
          </div>
          <div class="mic-row">
            <select class="mic-dev" aria-label="Microphone input"></select>
            <button class="btn mic-toggle">Turn mic on</button>
            <div class="meter" title="Input level"><i></i></div>
          </div>
          <p class="hint setup-hint"></p>
          <div class="unmix" hidden>
            <button class="btn unmix-check" type="button">Check the music removal</button>
            <p class="hint unmix-note" aria-live="polite"></p>
          </div>
          <label class="check duet-check"><input type="checkbox" class="opt-duet"> Duet: two mics, two scores</label>
          <div class="mic-row duet-row">
            <select class="mic-dev2" aria-label="Second mic"></select>
            <div class="meter" title="Level of the first mic"><i></i></div>
            <div class="meter two" title="Level of the second mic"><i></i></div>
          </div>
          <p class="hint duet-hint"></p>
          <div class="mic-opts">
            <label class="check"><input type="checkbox" class="opt-scoring"> Score my singing</label>
            <label class="check"><input type="checkbox" class="opt-lane"> Show the pitch lane</label>
            <label class="check opt-words-wrap" hidden title="Each line you sing is sent to Whisper on this computer, which checks the words. They count for 20% of the score."><input type="checkbox" class="opt-words"> Check the words I sing (Whisper)</label>
            <label class="check opt-monitor-wrap"><input type="checkbox" class="opt-monitor"> Hear my voice through the speakers</label>
          </div>
          <div class="level-row">
            <span>Difficulty</span>
            <div class="level-pick" role="radiogroup" aria-label="Difficulty">
              ${Object.entries(LEVELS).map(([k, l]) => `<button type="button" role="radio" data-level="${k}">${l.name}</button>`).join('')}
            </div>
          </div>
          <p class="hint level-hint"></p>
          <div class="monitor-opts">
            <label class="slider"><span>Mic volume</span><input class="mic-vol" type="range" min="0" max="2" step="0.01"></label>
            <label class="slider"><span>Echo</span><input class="mic-rev" type="range" min="0" max="1" step="0.01"></label>
          </div>
          <label class="slider delay-row" title="If your notes show up late in the pitch lane, raise this (sound systems with their own delay need it)">
            <span>Delay correction</span>
            <input class="opt-delay" type="range" min="0" max="400" step="10">
            <output class="opt-delay-out"></output>
          </label>
          <p class="hint melody-note"></p>
        </div>
      </div>`;

    const $ = (s) => root.querySelector(s);
    this.$ = $;
    this.stage = new Stage($('.stage'));
    this.lane = $('.lane');

    $('.back').onclick = () => { location.hash = '#/'; };
    $('.to-edit').onclick = () => { location.hash = `#/edit/${this.song.id}`; };
    $('.script-btn').onclick = () => this.toggleScript();
    $('.play').onclick = () => engine.toggle();
    $('.fs').onclick = () => toggleFullscreen();

    const seek = $('.seek');
    seek.addEventListener('input', () => { this.seeking = true; $('.t-cur').textContent = fmtTime(Number(seek.value)); });
    seek.addEventListener('change', () => { engine.seek(Number(seek.value)); this.seeking = false; });

    // The slider is on a square-root scale so the quiet end (1-10%) gets most of its travel;
    // the number shown is the real level.
    const vocal = $('.vocal');
    engine.vocal = prefs.get('vocalLevel', 0.03);
    vocal.value = Math.sqrt(engine.vocal);
    vocal.addEventListener('input', () => this.setVocal(Number(vocal.value) ** 2));
    const music = $('.music');
    music.value = engine.music = prefs.get('music', 1);
    music.addEventListener('input', () => { engine.music = Number(music.value); prefs.set('music', engine.music); this.paintLevels(); });

    $('.off-earlier').onclick = () => this.nudgeOffset(0.1);
    $('.off-later').onclick = () => this.nudgeOffset(-0.1);
    $('.off-earlier1').onclick = () => this.nudgeOffset(1);
    $('.off-later1').onclick = () => this.nudgeOffset(-1);
    $('.off-now').onclick = () => this.lineStartsNow();
    const offIn = $('.off-in');
    offIn.addEventListener('change', () => {
      const v = Number(offIn.value);
      if (Number.isFinite(v) && offIn.value.trim() !== '') this.setOffset(v);
      else this.paintOffset();
    });
    offIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === 'Escape') offIn.blur(); });

    // Mic & score panel
    $('.mic-btn').onclick = () => this.toggleMicPanel();
    $('.mic-toggle').onclick = () => this.toggleMic();
    $('.mic-dev').onchange = (e) => { if (this.mic.on) this.toggleMic(e.target.value); else this.mic.set('deviceId', e.target.value); };
    root.querySelectorAll('.setup-opt').forEach((b) => {
      b.onclick = async () => {
        if (b.dataset.setup === this.mic.settings.setup || this.checking) return;
        try { await this.mic.setSetup(b.dataset.setup); } catch (err) { toast(`Microphone: ${err.message}`, 'error'); }
        this.unmixResult = null;
        this.resetScore();
        this.sizeLane();
        this.paintMicPanel();
      };
    });
    $('.unmix-check').onclick = () => this.checkUnmix();
    this.mic.onUnmix = () => this.onUnmix();
    const bind = (sel, key, after) => {
      const el = $(sel);
      el.onchange = () => { this.mic.set(key, el.type === 'checkbox' ? el.checked : Number(el.value)); after?.(); this.paintMicPanel(); };
    };
    $('.opt-duet').onchange = (e) => this.setDuet(e.target.checked);
    $('.mic-dev2').onchange = (e) => this.setDuet(true, e.target.value);
    this.mic.onDuetOff = (note) => {
      toast(note);
      if (this.song) { this.resetScore(); this.paintMicPanel(); }
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (this.song && !$('.mic-panel').hidden) this.fillDevices().then(() => this.paintMicPanel()); });
    bind('.opt-scoring', 'scoring', () => this.resetScore());
    bind('.opt-lane', 'lane');
    bind('.opt-words', 'words');
    this.root.querySelectorAll('[data-level]').forEach((b) => {
      b.onclick = () => { this.mic.set('level', b.dataset.level); this.resetScore(); this.paintMicPanel(); };
    });
    bind('.opt-monitor', 'monitor');
    $('.mic-vol').oninput = (e) => this.mic.set('volume', Number(e.target.value));
    $('.mic-rev').oninput = (e) => this.mic.set('reverb', Number(e.target.value));
    $('.opt-delay').oninput = (e) => { this.mic.set('delayMs', Number(e.target.value)); this.paintMicPanel(); };

    $('.score-card').addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]')?.dataset.act;
      if (act === 'again') { this.hideScoreCard(); this.resetScore(); engine.seek(0); engine.play(); }
      if (act === 'library') location.hash = '#/';
      if (act === 'close') this.hideScoreCard();
    });

    engine.addEventListener('statechange', () => {
      this.paintPlay();
      if (this.stemsReady && !engine.playing && !this.swapping) this.useStems();
    });
    this.nextUp = new NextUp(root);
    this.picker = new SingerPicker(root, { onChange: () => this.paintNames() });
    this.partner = new SingerPicker(root, { second: true, onChange: () => this.paintNames() });
    engine.addEventListener('ended', () => {
      const scoring = this.scoringActive;
      this.root.classList.add('ended');
      this.finishScore();
      this.wake();
      this.nextUp.songEnded({ scoring }); // party queue: the next song, with a countdown
    });

    this.onKey = (e) => this.key(e);
    this.onMove = () => this.wake();
    this.onResize = () => this.sizeLane();
    this.paintLevels();
  }

  async show(id) {
    this.root.classList.remove('ended');
    this.hideScoreCard();
    this.picker.close();
    this.partner.close();
    this.nextUp.cancel();
    this.$('.loading').classList.add('on');
    document.addEventListener('keydown', this.onKey);
    document.addEventListener('pointermove', this.onMove);
    window.addEventListener('resize', this.onResize);
    this.melody = null;
    this.voices = [];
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
    this.parsed = parseLrc(s.lyrics);
    this.showLyrics();
    this.paintOffset();
    // The album cover: small in the top bar, and blurred behind everything.
    this.$('.now-cover').hidden = !s.coverUrl;
    if (s.coverUrl) this.$('.now-cover').src = s.coverUrl;
    this.$('.sing-bg').style.setProperty('--cover', s.coverUrl ? `url("${s.coverUrl}")` : 'none');
    this.root.classList.toggle('has-cover', !!s.coverUrl);
    this.offsetDirty = false;
    this.watchSync();

    try {
      await this.engine.load(s, {
        split: true,
        onProgress: (p) => { this.$('.loading progress').value = p; },
        onStage: () => { this.$('.loading p').textContent = 'Separating the vocals from the music…'; },
      });
    } catch (e) {
      toast(`Could not play this file: ${e.message}`, 'error');
      location.hash = '#/';
      return;
    }
    this.stage.duration = this.engine.duration;
    if (!s.duration || Math.abs(s.duration - this.engine.duration) > 1) {
      api.update(s.id, { duration: Math.round(this.engine.duration) }).catch(() => {});
    }
    this.paintQuality();
    this.$('.seek').max = this.engine.duration;
    this.$('.t-dur').textContent = fmtTime(this.engine.duration);
    this.$('.loading').classList.remove('on');
    this.sizeLane();
    this.paintPlay();
    this.loop();
    if (this.mic.settings.enabled) await this.toggleMic(this.mic.settings.deviceId, true);
    if (this.song?.id !== id) return;
    const auto = takeAutoplay(id);
    await this.partner.load();
    if (auto) {
      // Started from the party queue: the guest who asked for it sings, and it plays by itself.
      if (auto.singer) await this.picker.choose(auto.singer);
      else await this.picker.load();
      this.engine.play().catch(() => {});
    } else {
      await this.picker.load();
      // Scoring: who's singing? Picking someone starts the song.
      if (this.mic.settings.enabled && this.mic.settings.scoring && !this.engine.playing) {
        const play = () => { if (!this.engine.playing && this.song?.id === id) this.engine.play().catch(() => {}); };
        this.picker.open({ then: () => { if (this.parts) this.partner.open({ then: play }); else play(); } });
      }
    }
    this.paintMicPanel();
    this.wake();
    this.prepareMelody(s.id);
    api.status().then((st) => {
      if (this.song?.id !== id) return;
      this.wordsAvailable = !!st.words;
      this.paintMicPanel();
      // Not split by Demucs yet: ask for it now, ahead of the background queue.
      if (st.demucs && !['demucs', 'karaoke'].includes(this.engine.quality)) {
        api.separate(id, true).then(() => this.watchStems()).catch(() => {});
      }
      // A karaoke track waiting for its lyric timing or melody: hurry the job that finds them.
      if (this.engine.quality === 'karaoke' && ['queued', 'running'].includes(this.song.melodyJob?.state)) {
        api.separate(id, true).then(() => this.watchMelody()).catch(() => {});
      }
    }).catch(() => {});
  }

  paintQuality() {
    const tag = this.$('.mode-tag');
    const q = this.engine.quality;
    const st = this.song?.stems || {};
    const busy = q !== 'demucs' && (st.state === 'queued' || st.state === 'running');
    this.$('.vocal').closest('.slider').hidden = q === 'karaoke'; // no guide vocal in a karaoke track
    if (q === 'karaoke') {
      const v = this.song?.source || {};
      tag.textContent = 'Karaoke track';
      tag.className = 'mode-tag stems';
      tag.title = v.videoTitle ? `From the YouTube video “${v.videoTitle}”${v.channel ? ` by ${v.channel}` : ''}.` : 'A karaoke version of the song: no lead vocal.';
      tag.onclick = null;
      return;
    }
    tag.textContent = this.stemsReady ? 'Studio stems ready: click to switch'
      : busy ? (st.state === 'running' ? `Removing the voice ${st.progress || 0}%` : 'Removing the voice: waiting')
      : { demucs: 'Studio stems', split: 'Vocals reduced', filter: 'Basic vocal cut' }[q];
    tag.className = `mode-tag ${q === 'demucs' ? 'stems' : 'fallback'}${this.stemsReady ? ' ready' : ''}`;
    tag.title = this.stemsReady ? 'Demucs finished separating this song. It switches by itself when you pause.'
      : busy ? 'Demucs is separating the voice from the instruments. Until it finishes, the voice is only reduced in the browser and some of it can still be heard. The clean instrumental loads by itself.'
      : {
        demucs: 'Vocals and instruments were separated with Demucs.',
        split: 'The vocals were separated in the browser. Some echo of the voice can remain: separate the song with Demucs for studio-clean results.',
        filter: 'The centre of the stereo mix is filtered out in the browser. Separate the song with Demucs for a much cleaner result.',
      }[q];
    tag.onclick = this.stemsReady ? () => this.useStems() : null;
  }

  /** Poll Demucs progress for the open song; load the clean stems once they exist. */
  watchStems() {
    clearTimeout(this.stemsTimer);
    const id = this.song?.id;
    if (!id || this.engine.quality === 'demucs') return;
    this.stemsTimer = setTimeout(async () => {
      const fresh = await api.song(id).catch(() => null);
      if (!fresh || this.song?.id !== id) return;
      this.song.stems = fresh.stems;
      if (fresh.stems?.state === 'done' && fresh.audio?.instrumental) {
        this.song.audio = fresh.audio;
        if (!this.engine.playing) return this.useStems();
        this.stemsReady = true; // switch at the next pause, or when the tag is clicked
        this.paintQuality();
        return;
      }
      this.paintQuality();
      if (['queued', 'running'].includes(fresh.stems?.state)) this.watchStems();
    }, 4000);
  }

  /** Swap the browser-reduced audio for the Demucs stems, keeping the position. */
  async useStems() {
    if (this.swapping || !this.song?.audio?.instrumental) return;
    this.swapping = true;
    const id = this.song.id;
    const at = this.engine.currentTime;
    const wasPlaying = this.engine.playing;
    try {
      await this.engine.load(this.song);
      if (this.song?.id !== id) return;
      this.stemsReady = false;
      this.engine.seek(at);
      if (wasPlaying) await this.engine.play();
      this.paintQuality();
      // The melody can now come from the clean vocals; not in the middle of a scored run.
      if (!wasPlaying && at < 1) this.prepareMelody(id);
      toast('Clean instrumental loaded');
    } catch (e) {
      toast(`Could not load the separated tracks: ${e.message}`, 'error');
    } finally {
      this.swapping = false;
    }
  }

  hide() {
    cancelAnimationFrame(this.raf);
    this.nextUp.cancel();
    this.picker.close();
    this.partner.close();
    for (const r of this.recorders) r?.stop();
    this.wordJobs.clear();
    this.wordsWarm = false;
    clearTimeout(this.syncTimer);
    clearTimeout(this.stemsTimer);
    clearTimeout(this.melodyTimer);
    this.stemsReady = false;
    this.engine._splitWorker?.terminate();
    this.engine.stop();
    this.mic.disable(false);
    this.melodyWorker?.terminate();
    this.melodyWorker = null;
    document.removeEventListener('keydown', this.onKey);
    document.removeEventListener('pointermove', this.onMove);
    window.removeEventListener('resize', this.onResize);
    clearTimeout(this.idleTimer);
    this.flushOffset();
    document.title = 'Karaoke';
  }

  // ------------------------------------------------------------ melody & scoring

  /** Load the reference melody, or extract it (once) from the vocals or the mix. */
  async prepareMelody(id) {
    // A karaoke track has no singer: its melody comes from the original recording, found by the
    // server (melodyJob). Until it's there, score without pitch.
    if (this.engine.quality === 'karaoke') {
      const saved = await api.melody(id).catch(() => null);
      if (this.song?.id !== id) return;
      if (saved?.f0?.length) return this.useMelody(saved);
      this.useMelody({ source: 'karaoke', pitchless: true });
      this.watchMelody();
      return;
    }
    // Best melody source available now: Demucs vocals > browser-separated vocals > full mix.
    const RANK = { mix: 0, split: 1, stems: 2 };
    const source = { demucs: 'stems', split: 'split', filter: 'mix' }[this.engine.quality];
    const saved = await api.melody(id).catch(() => null);
    if (this.song?.id !== id) return;
    const current = saved && (saved.algo ?? 1) >= MELODY_ALGO;
    if (saved && (RANK[saved.source] ?? 0) >= RANK[source] && (current || saved.source === 'stems')) return this.useMelody(saved);

    this.melodyNote('Preparing scoring: finding the melody…');
    const buf = this.engine.mode === 'stems' ? this.engine.buffers.voc : this.engine.buffers.orig;
    const channels = [];
    for (let c = 0; c < Math.min(2, buf.numberOfChannels); c++) channels.push(buf.getChannelData(c).slice());
    this.melodyWorker?.terminate();
    const worker = new Worker(new URL('./melody-worker.js', import.meta.url), { type: 'module' });
    this.melodyWorker = worker;
    worker.onmessage = (e) => {
      worker.terminate();
      if (this.melodyWorker !== worker || this.song?.id !== id) return;
      this.melodyWorker = null;
      if (!e.data.ok) { this.melodyNote(`Scoring unavailable: ${e.data.error}`); return; }
      api.saveMelody(id, e.data.melody).catch(() => {});
      this.useMelody(e.data.melody);
    };
    worker.postMessage({ channels, rate: buf.sampleRate, source }, channels.map((c) => c.buffer));
  }

  useMelody(m) {
    this.melody = m;
    this.resetScore();
    if (m.pitchless) this.paintMelodyJob();
    else if (!this.notes.length) this.melodyNote('No singing found in this song, so there is nothing to score.');
    else if (m.source === 'mix') this.melodyNote('Scores are rough for this song: the melody was guessed from the full mix. Split it with Demucs for accurate scoring.');
    else if (m.source === 'split') this.melodyNote('Scores are approximate: the melody comes from vocals separated in the browser. Demucs makes them exact.');
    else this.melodyNote('');
  }

  /** What the server is doing to find a karaoke track's melody, while there is none. */
  paintMelodyJob() {
    if (!this.melody?.pitchless) return;
    const j = this.song?.melodyJob || {};
    const busy = j.state === 'queued' || j.state === 'running';
    this.melodyNote(!this.scorer ? 'Karaoke track: scoring needs synced lyrics.'
      : busy ? `Finding the melody in the original recording${j.stage ? `: ${j.stage.toLowerCase()}` : ''}${j.progress ? ` ${j.progress}%` : ''}… Until then the score is your timing and singing every line, and the lane shows only your voice.`
      : j.state === 'error' ? `No melody for this karaoke track (${j.error}), so the score is your timing and singing every line.`
      : 'Karaoke track: the score is your timing and singing every line.');
  }

  /**
   * Poll a karaoke track's original-recording job (meta.melodyJob): it times the lyrics with
   * Whisper and finds the melody. New lyric times are used as soon as they're there; the melody
   * between runs, not mid-song.
   */
  watchMelody() {
    clearTimeout(this.melodyTimer);
    const id = this.song?.id;
    if (!id || this.song.kind !== 'karaoke') return;
    this.paintJobTag();
    this.melodyTimer = setTimeout(async () => {
      const fresh = await api.song(id).catch(() => null);
      if (!fresh || this.song?.id !== id) return;
      this.song.melodyJob = fresh.melodyJob;
      this.song.timing = fresh.timing;
      this.paintMelodyJob();
      if (fresh.lyrics !== this.song.lyrics && fresh.timing?.state === 'done') {
        this.song.lyrics = fresh.lyrics;
        this.song.offset = fresh.offset || 0;
        this.offsetDirty = false;
        this.parsed = parseLrc(fresh.lyrics);
        this.showLyrics();
        this.paintOffset();
        if (this.melody && !this.engine.playing) this.resetScore();
        toast(`Lyrics timed by Whisper on the original recording (${fresh.timing.heard} of ${fresh.timing.lines} lines heard)`);
      }
      const st = fresh.melodyJob?.state;
      if (st === 'done' && this.melody?.pitchless) {
        if (this.engine.playing) return this.watchMelody(); // wait for a pause
        await this.prepareMelody(id);
        if (!this.melody?.pitchless) toast('Melody found: the pitch lane is on');
      }
      if (st === 'queued' || st === 'running') this.watchMelody();
      else this.paintJobTag();
    }, 4000);
  }

  /** The top-bar tag while the original-recording job runs ("Timing lyrics 40%"). */
  paintJobTag() {
    if (this.song?.kind !== 'karaoke') return;
    const j = this.song.melodyJob || {};
    const busy = j.state === 'queued' || j.state === 'running';
    const tag = this.$('.sync-tag');
    tag.hidden = !busy;
    if (!busy) return;
    const label = jobLabel(j);
    tag.textContent = `${label}${j.progress && j.state === 'running' ? ` ${j.progress}%` : '…'}`;
    tag.title = 'Working from the original recording: Whisper times the lyrics to its singer, and its melody becomes the pitch lane. Both are moved onto this karaoke track, and update by themselves.';
    tag.style.setProperty('--p', `${j.state === 'running' ? j.progress || 0 : 0}%`);
  }

  melodyNote(text) {
    this.$('.melody-note').textContent = text;
  }

  get scoringActive() {
    return !!(this.mic.on && this.mic.settings.scoring && this.melody && this.scorer);
  }

  /** The first voice with something to sing; its level and kind of scoring hold for both. */
  get scorer() { return this.voices.find((v) => v.scorer)?.scorer ?? null; }
  get notes() { return this.voices.flatMap((v) => v.notes); }

  // ------------------------------------------------------------ duets

  /** Who sings which line, when two mics are on: the song's marks, or a quick split. */
  paintParts() {
    const lines = this.parsed?.synced ? this.parsed.lines : null;
    // The saved marks also cover lines without a time, which are not sung here.
    const all = parseLrc(this.song?.lyrics, { keepUnsynced: true }).lines;
    const marks = lines && readMarks(this.song.duet, all) ? this.song.duet.slice(0, lines.filter((l) => l.text).length) : null;
    this.parts = this.mic.duet && lines?.some((l) => l.text) ? readMarks(marks, lines) ?? quickSplit(lines) : null;
    this.marked = !!marks;
    this.root.classList.toggle('duet', !!this.parts);
    this.partner.chip.hidden = !this.parts;
    this.paintNames();
  }

  /** The two singers' names; two different people, even if nobody was picked. */
  get names() {
    const a = this.picker.singer, b = this.partner.singer;
    return [a, a === b ? 'Guest 2' : b];
  }

  paintNames() {
    if (!this.partner) return; // still being built
    this.stage.setParts(this.parts, this.names);
    this.voices.forEach((v) => { v.name = this.names[v.k]; });
  }

  async setDuet(on, second) {
    try {
      await this.mic.setDuet(on, second);
      await this.fillDevices();
    } catch (e) { toast(`Microphone: ${e.message}`, 'error'); }
    this.resetScore();
    this.paintMicPanel();
    this.sizeLane();
  }

  /**
   * Build the reference for this session: the melody limited to where lyrics are sung (in audio
   * time, so it follows the lyric offset), the lane's note bars, and a fresh scorer. In a duet each
   * singer gets their own, from their own lines and the shared ones.
   */
  resetScore() {
    this.voices = [];
    this.laneLines = [];
    this.paintParts();
    if (!this.melody) return;
    const off = this.song.offset || 0;
    if (this.parsed.synced) {
      this.parsed.lines.forEach((l, i) => {
        if (l.text) this.laneLines.push({ start: l.time - off, end: lineEnd(this.parsed.lines, i) - off, text: l.text, show: this.shown?.lines[i]?.text ?? l.text, index: i, part: this.parts?.[i] });
      });
    }
    this.voices = (this.parts ? [0, 1] : [0]).map((k) => this.makeVoice(k));
    if (!this.parts) this.recorders[1]?.stop();
    this.armWords();
  }

  makeVoice(k) {
    const duet = !!this.parts, all = this.laneLines, m = this.melody;
    const lines = duet ? all.filter((l) => sings(l.part, k)) : all;
    const v = { k, name: this.names[k], lines, notes: [], scorer: null, center: 57, lastT: null, sent: new Set(), heard: false };
    const opts = { level: this.mic.settings.level };
    if (m.pitchless) { // no melody to centre on: the voice is folded around A3
      const hop = 0.02;
      const ref = duet ? partPitchless(all, this.engine.duration, hop, k) : pitchlessRef(lines, this.engine.duration, hop);
      if (lines.length) v.scorer = new Scorer(ref, hop, lines, { ...opts, pitch: false });
      return v;
    }
    const ref = duet ? partMelody(m.f0, m.hop, all, k) : gateMelody(m.f0, m.hop, lines);
    v.notes = notesFromMelody(ref, m.hop);
    const voiced = v.notes.map((n) => n.note).sort((a, b) => a - b);
    v.center = voiced.length ? voiced[voiced.length >> 1] : 60;
    if (v.notes.length) v.scorer = new Scorer(ref, m.hop, lines, opts);
    return v;
  }

  tickScore(t) {
    const active = this.scoringActive && this.engine.playing;
    const panelOpen = !this.$('.mic-panel').hidden;
    if (!active) {
      for (const v of this.voices) v.lastT = null;
      if (panelOpen && this.mic.on) { this.mic.read(); this.paintMeter(); }
      return;
    }
    const sung = this.mic.read(); // may find the second mic gone, and start over with one voice
    if (panelOpen) this.paintMeter();
    for (const v of this.voices) {
      if (!v.scorer) continue;
      const songT = t - this.mic.scoreDelay(v.k);
      if (sung[v.k] != null) v.heard = true;
      v.scorer.push(songT, sung[v.k] ?? null);
      this.checkWords(v, songT);
      if (v.lastT != null) {
        for (const ev of v.scorer.advance(v.lastT, songT)) this.popRating(ev, v.k);
      }
      v.lastT = songT; // the score itself stays secret until the end
    }
  }

  popRating(ev, k = 0) {
    const el = this.root.querySelectorAll('.rating-pop')[k];
    const base = `rating-pop${k ? ' two' : ''}`;
    el.className = `${base} show r-${ev.rating.toLowerCase()}`;
    el.innerHTML = `${esc(ev.rating)}${ev.streak >= 3 ? `<small>×${ev.streak}</small>` : ''}`;
    void el.offsetWidth; // restart the animation
    el.classList.add('anim');
    clearTimeout(el.timer);
    el.timer = setTimeout(() => { el.className = base; }, 1400);
  }

  // ------------------------------------------------------------ word check (Whisper)

  /** Record the mic for the word check when it is wanted and possible. */
  armWords() {
    const on = this.wordsAvailable && this.mic.settings.words !== false && this.mic.on && this.scoringActive;
    if (!on) { for (const r of this.recorders) r?.stop(); return; }
    if (!this.wordsWarm) { this.wordsWarm = true; api.warmWords().catch(() => {}); }
    const ctx = this.engine.ctx;
    for (const { k } of this.voices) {
      this.recorders[k] ??= new LineRecorder(ctx, this.mic.ears[k].tap,
        (ctxT) => (this.engine.playing ? this.engine.currentTime - (ctx.currentTime - ctxT) - this.mic.inputDelay(k) : null));
      this.recorders[k].start().catch((e) => { console.warn('Word check unavailable:', e); this.wordsAvailable = false; });
    }
  }

  /** Send each line this singer has just sung to Whisper, and score its words. */
  checkWords(v, songT) {
    const recorder = this.recorders[v.k], scorer = v.scorer;
    if (!recorder?.node || !scorer) return;
    v.lines.forEach((l, k) => {
      if (v.sent.has(k) || songT < l.end + WORDS_TAIL) return;
      v.sent.add(k);
      if (!scorer.lineHeard(k)) return; // skipped by seeking: not judged
      if (scorer.lineSung(k) < 0.15) { scorer.setWords(k, 0); return; } // nothing sung
      if (this.wordJobs.size >= WORDS_BACKLOG * this.voices.length) return; // Whisper is behind: skip, don't lag
      // A little before and after the line, but not into its neighbours (Whisper may follow them).
      const at = this.laneLines.indexOf(l);
      const prev = this.laneLines[at - 1], next = this.laneLines[at + 1];
      const a = Math.max(l.start - 0.3, prev ? prev.end - 0.1 : -Infinity);
      const b = Math.min(l.end + WORDS_TAIL, next ? next.start + 0.15 : Infinity, a + 10);
      const x = recorder.slice(a, b);
      if (!x) return;
      const job = api.hear(this.song.id, wav16k(x))
        .then((r) => scorer.setWords(k, wordCredit(l.text, r.text).credit))
        .catch(() => {})
        .finally(() => this.wordJobs.delete(job));
      this.wordJobs.add(job);
    });
  }

  async finishScore() {
    if (!this.scoringActive) return;
    const voices = this.voices;
    const card = this.$('.score-card');
    for (const v of voices) v.scorer?.advance(v.lastT ?? 0, this.engine.duration + 1);
    if (this.recorders.some((r) => r?.node)) {
      for (const v of voices) this.checkWords(v, this.engine.duration + 10); // the last lines
      if (this.wordJobs.size) {
        // Give Whisper a few seconds for the last lines, behind the opening of the score card.
        card.innerHTML = '<div class="sc-box" data-stage="tease"><p class="sc-tease">And your score is<span class="dots"><i>.</i><i>.</i><i>.</i></span></p></div>';
        card.hidden = false;
        await Promise.race([Promise.allSettled([...this.wordJobs]), new Promise((r) => setTimeout(r, 8000))]);
        if (this.voices !== voices) { card.hidden = true; return; }
      }
    }
    // Only voices with ~2 s of melody played; a duet partner never heard at all isn't judged.
    const sung = voices.map((v) => ({ ...v, r: v.scorer?.result() })).filter((v) => v.r?.frames >= 100);
    const heard = sung.length > 1 && sung.some((v) => v.heard) ? sung.filter((v) => v.heard) : sung;
    for (const v of voices) v.lastT = null;
    if (!heard.length) { card.hidden = true; return; }
    const duet = !!this.parts;
    const level = this.mic.settings.level;
    const best = heard.reduce((a, b) => (b.r.score > a.r.score ? b : a)).r;
    api.update(this.song.id, { lastScore: { score: best.score, grade: best.grade, level } })
      .then((u) => { this.song.bestScore = u.bestScore; })
      .catch(() => {});
    // Save each performance under its singer's name; the answer is the song's top 5.
    const save = async () => {
      for (const v of heard) {
        const { r, k } = v;
        v.board = await api.saveScore({
          songId: this.song.id, singer: v.name, level, score: r.score, grade: r.grade, pitch: r.pitch, timing: r.timing, coverage: r.coverage, words: r.words,
          ...(duet ? { duetWith: voices[1 - k].name, second: k === 1 } : {}),
        });
      }
    };
    await Promise.race([save(), new Promise((res) => setTimeout(res, 4000))])
      .catch((e) => toast(`Could not save the score: ${e.message}`, 'error'));
    if (this.voices !== voices) return; // another song or a restart meanwhile
    const board = heard[0].board;
    const record = heard.some((v) => v.board?.record);
    const title = `${esc(this.song.title)} · ${this.scorer.level.name}`;
    const missing = duet ? voices.filter((v) => !heard.some((x) => x.k === v.k)) : [];
    card.innerHTML = `
      <canvas class="sc-confetti"></canvas>
      <div class="sc-box${duet ? ' is-duet' : board ? ' has-board' : ''}${record ? ' is-record' : ''}" data-stage="tease">
        ${duet ? `<p class="sc-song">${title}</p>
        <p class="sc-tease">And your scores are<span class="dots"><i>.</i><i>.</i><i>.</i></span></p>
        <div class="sc-sides">${voices.map((v) => {
          const x = heard.find((h) => h.k === v.k);
          return `<div class="sc-left ${v.k ? 'p-b' : 'p-a'}"><h3 class="sc-name">${esc(v.name)}</h3>${x ? this.scoreHtml(x) : ''}</div>`;
        }).join('')}</div>
        ${missing.length ? `<p class="hint sc-missing">${missing.map((v) => (!v.scorer ? `${esc(v.name)} has no lines in this song.` : v.heard ? `Too little of ${esc(v.name)}’s part was played to score it.` : `Nothing was heard from ${esc(v.name)}’s mic, so there is no score for it.`)).join(' ')}</p>` : ''}`
        : `<div class="sc-left">
        <p class="sc-song">${board ? `<b>${esc(board.entry.singer)}</b> · ` : ''}${title}</p>
        <p class="sc-tease">And your score is<span class="dots"><i>.</i><i>.</i><i>.</i></span></p>
        ${this.scoreHtml(heard[0])}
        </div>
        ${boardHtml(board)}`}
        <div class="sc-actions">
          <button class="btn primary" data-act="again">Sing again</button>
          <button class="btn" data-act="library">Library</button>
          <button class="btn ghost" data-act="close">Close</button>
        </div>
      </div>`;
    card.hidden = false;
    this.skipReveal = revealScore(card, heard.map((v) => v.r), {
      ctx: this.engine.ctx,
      newBest: heard.some((v) => (v.board ? v.board.record || v.board.first || v.board.personalBest : true)),
      record,
    });
  }

  /** One singer's number, grade and bars on the score card. */
  scoreHtml({ r, board, lines }) {
    const lineText = (res) => esc((this.shown || this.parsed).lines[lines[res.index].index]?.text ?? '');
    const pct = (x) => `${Math.round(x * 100)}%`;
    const bar = (label, x, weight) => `
      <div class="sc-bar" data-raw="${x}" data-value="${pct(x)}"><span>${label} <small>${weight}</small></span><div><i style="width:0"></i></div><b>0%</b></div>`;
    return `
        <div class="sc-main"><span class="sc-grade g-${r.grade}">${r.grade}</span><span class="sc-score">0</span></div>
        <p class="sc-cheer g-${r.grade}">${CHEERS[r.grade]}</p>
        ${board ? boardNews(board) : ''}
        ${r.pitch != null ? bar('Pitch', r.pitch, pct(r.weights.pitch)) : ''}
        ${r.words != null ? bar('Words', r.words, pct(r.weights.words)) : ''}
        ${bar('Timing', r.timing, pct(r.weights.timing))}
        ${bar('Coverage', r.coverage, pct(r.weights.coverage))}
        <div class="sc-more">
        <p class="sc-facts">
          ${r.bestStreak >= 2 ? `Longest streak: ${r.bestStreak} lines` : ''}
          ${r.keyShift ? ` · Sung ${Math.abs(r.keyShift)} semitone${Math.abs(r.keyShift) > 1 ? 's' : ''} ${r.keyShift > 0 ? 'higher' : 'lower'}` : ''}
        </p>
        ${r.bestLine ? `<p class="sc-line"><span>Best line</span>${lineText(r.bestLine)}</p>` : ''}
        ${r.worstLine ? `<p class="sc-line"><span>Practise</span>${lineText(r.worstLine)}</p>` : ''}
        ${!['stems', 'karaoke'].includes(this.melody.source) ? '<p class="hint">Approximate score: this song has not been split with Demucs yet.</p>' : ''}
        </div>`;
  }

  hideScoreCard() {
    this.skipReveal?.();
    this.skipReveal = null;
    this.$('.score-card').hidden = true;
  }

  // ------------------------------------------------------------ pitch lane

  sizeLane() {
    const c = this.lane;
    const dpr = window.devicePixelRatio || 1;
    const w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) return;
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
    this.laneCtx = c.getContext('2d');
    this.laneCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.laneCtx.height = h; // to notice when the lane's size changes
  }

  drawLane(t) {
    // Without a melody (a karaoke track whose melody isn't found yet) the lane shows your voice only.
    const show = this.scoringActive && this.mic.settings.lane && (this.notes.length > 0 || this.scorer?.pitched === false);
    this.lane.hidden = !show;
    this.root.classList.toggle('with-lane', show);
    if (!show) return;
    // A duet has one lane above the other.
    if (this.laneCtx?.height !== this.lane.clientHeight) this.sizeLane();
    const g = this.laneCtx;
    if (!g) return;
    const w = this.lane.clientWidth, h = this.lane.clientHeight / this.voices.length;
    g.clearRect(0, 0, w, h * this.voices.length);
    this.voices.forEach((v, k) => {
      g.save();
      g.translate(0, k * h);
      this.drawVoice(g, v, t, w, h);
      g.restore();
    });
  }

  drawVoice(g, v, t, w, h) {
    const duet = this.voices.length > 1;
    if (duet && v.k) { g.fillStyle = 'rgba(255,255,255,0.25)'; g.fillRect(0, -1, w, 2); }
    const span = LANE_PAST + LANE_FUTURE;
    const x0 = t - LANE_PAST;
    const X = (time) => ((time - x0) / span) * w;
    const range = 12; // semitones visible above and below the song's middle note
    const Y = (note) => h / 2 - ((note - v.center) / range) * (h / 2 - 8);
    const css = getComputedStyle(document.documentElement);
    const accent = css.getPropertyValue(duet ? (v.k ? '--part-b-lead' : '--part-a-lead') : '--accent').trim() || '#ffd91a';

    // Lyric lines under their notes, so words and bars line up.
    g.font = '800 13px "M PLUS Rounded 1c", system-ui, sans-serif';
    g.textBaseline = 'bottom';
    for (const l of v.lines) {
      if (l.end < x0 || l.start > x0 + span) continue;
      const xa = X(l.start), xb = X(l.end);
      g.fillStyle = 'rgba(255,255,255,0.07)';
      g.fillRect(xa, h - 20, Math.max(2, xb - xa), 1);
      g.save();
      g.beginPath();
      g.rect(xa, 0, Math.max(0, xb - xa), h);
      g.clip();
      g.fillStyle = l.start <= t && t < l.end ? 'rgba(255,255,255,0.75)' : 'rgba(255,255,255,0.35)';
      g.fillText(l.show ?? l.text, xa + 2, h - 4);
      g.restore();
    }
    // Reference notes; their thickness shows how close you must sing on this difficulty.
    const level = v.scorer?.level ?? LEVELS[this.mic.settings.level] ?? LEVELS.medium;
    const perSemi = (h / 2 - 8) / range;
    const core = Math.max(3, level.full * perSemi), halo = Math.max(core + 1, level.zero * perSemi);
    for (const n of v.notes) {
      if (n.end < x0 || n.start > x0 + span) continue;
      const y = Y(n.note), xa = X(n.start), wd = Math.max(4, X(n.end) - xa);
      g.fillStyle = 'rgba(255,255,255,0.06)';
      roundRect(g, xa, y - halo, wd, halo * 2, Math.min(halo, 6));
      g.fillStyle = n.start < t ? 'rgba(255,255,255,0.34)' : 'rgba(255,255,255,0.2)';
      roundRect(g, xa, y - core, wd, core * 2, Math.min(core, 5));
    }
    // Singer's trail, folded to the octave of the reference
    const s = v.scorer;
    if (s) {
      const hop = s.hop;
      const a = Math.max(0, Math.floor(x0 / hop));
      const b = Math.min(s.n - 1, Math.floor((v.lastT ?? t) / hop));
      for (let i = a; i <= b; i++) {
        const midi = s.sung[i];
        if (!(midi > 0)) continue;
        const hasRef = s.pitched && s.ref[i] > 0;
        const target = hasRef ? s.ref[i] : v.center;
        let f = midi - s.keyShift;
        f -= 12 * Math.round((f - target) / 12);
        const good = !s.pitched || (hasRef && pitchCredit(midi, s.ref[i], s.keyShift, s.level) >= 0.5);
        g.fillStyle = good ? accent : 'rgba(255,120,120,0.85)';
        g.beginPath();
        g.arc(X(i * hop), Y(f), 3.2, 0, Math.PI * 2);
        g.fill();
      }
    }
    // Playhead
    g.fillStyle = 'rgba(255,255,255,0.5)';
    g.fillRect(X(t) - 1, 6, 2, h - 12);
    if (duet) { // whose lane this is
      g.textBaseline = 'top';
      g.fillStyle = accent;
      g.fillText(v.name, 12, 8);
    }
  }

  // ------------------------------------------------------------ loop & controls

  loop() {
    cancelAnimationFrame(this.raf);
    const tick = () => {
      const t = this.engine.currentTime;
      this.stage.update(t + (this.song.offset || 0));
      if (!this.seeking) {
        this.$('.seek').value = t;
        this.$('.t-cur').textContent = fmtTime(t);
      }
      this.tickScore(t);
      this.drawLane(t);
      this.raf = requestAnimationFrame(tick);
    };
    tick();
  }

  setVocal(level) {
    this.engine.vocal = Math.round(Math.max(0, Math.min(1, level)) * 1000) / 1000;
    this.$('.vocal').value = Math.sqrt(this.engine.vocal);
    prefs.set('vocalLevel', this.engine.vocal);
    this.paintLevels();
  }

  /** Arrow keys: 1% steps up to 10%, 5% steps above. */
  stepVocal(dir) {
    const v = this.engine.vocal;
    const step = (dir > 0 ? v < 0.095 : v <= 0.105) ? 0.01 : 0.05;
    this.setVocal(Math.round((v + dir * step) * 100) / 100);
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
    if (this.engine.playing) { this.root.classList.remove('ended'); this.hideScoreCard(); this.nextUp.cancel(); }
    this.wake();
  }

  /**
   * Put the lyrics on screen. Korean (Hangul) is shown romanized unless chosen otherwise; scoring
   * and Whisper's word check keep using the lyrics as written.
   */
  showLyrics() {
    const korean = !!this.parsed?.lines.some((l) => hasHangul(l.text));
    const hangul = prefs.get('koreanScript', 'roman') === 'hangul';
    this.shown = korean && !hangul ? romanizeLyrics(this.parsed) : this.parsed;
    this.stage.setLyrics(this.shown, this.songCard());
    this.paintParts();
    const b = this.$('.script-btn');
    b.hidden = !korean;
    b.textContent = hangul ? 'Romanized' : '한글';
    b.title = hangul ? 'Show the Korean lyrics romanized (in Latin letters)' : 'Show the Korean lyrics in Hangul';
    b.setAttribute('aria-label', b.title);
  }

  toggleScript() {
    prefs.set('koreanScript', prefs.get('koreanScript', 'roman') === 'hangul' ? 'roman' : 'hangul');
    this.showLyrics();
    if (!this.engine.playing) this.resetScore(); // the lane's words too
    else this.laneLines.forEach((l) => { l.show = this.shown.lines[l.index]?.text ?? l.text; });
  }

  songCard() {
    const s = this.song;
    return { title: s.title, artist: s.artist, album: s.album, year: s.year, cover: s.coverUrl };
  }

  /** While the lyrics are being synced in the background, show it and swap them in when done. */
  watchSync() {
    clearTimeout(this.syncTimer);
    if (this.song?.kind === 'karaoke') return this.watchMelody(); // timed from the original instead
    const s = this.song?.sync || {};
    const busy = s.state === 'queued' || s.state === 'running';
    const tag = this.$('.sync-tag');
    tag.hidden = !busy;
    const prog = syncProgress(s);
    tag.textContent = prog ? `Syncing lyrics ${prog.pct}%` : 'Syncing lyrics…';
    tag.title = `Whisper is timing the lyrics to this recording${prog?.left ? ` (${prog.left})` : ''}. They will update by themselves.`;
    tag.style.setProperty('--p', `${prog?.pct ?? 0}%`);
    if (!busy) return;
    const id = this.song.id;
    this.syncTimer = setTimeout(async () => {
      const fresh = await api.song(id).catch(() => null);
      if (!fresh || this.song?.id !== id) return;
      this.song.sync = fresh.sync;
      if (fresh.sync?.state === 'done' && fresh.lyrics !== this.song.lyrics) {
        this.song.lyrics = fresh.lyrics;
        this.song.offset = fresh.offset || 0;
        this.offsetDirty = false;
        this.parsed = parseLrc(fresh.lyrics);
        this.showLyrics();
        this.paintOffset();
        if (this.melody && !this.engine.playing) this.resetScore();
        toast('Lyrics synced to this recording');
      }
      this.watchSync();
    }, 3000);
  }

  nudgeOffset(d) {
    this.setOffset((this.song.offset || 0) + d);
  }

  /** Move all the lyrics: positive shows them earlier, negative later (a track that starts late). */
  setOffset(v) {
    if (!this.song) return;
    this.offsetDirty = true;
    this.song.offset = Math.round(Math.max(-30, Math.min(30, v)) * 10) / 10;
    this.paintOffset();
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.flushOffset(), 800);
  }

  /**
   * "This line starts now": shift every lyric so the line nearest the current lyric time (within
   * 15 s) starts at this moment of the track. Handy for a karaoke video with a long silent lead-in.
   */
  lineStartsNow() {
    if (!this.parsed?.synced) { toast('These lyrics have no timing to move'); return; }
    const t = this.engine.currentTime;
    const lyricT = t + (this.song.offset || 0);
    let best = null;
    for (const l of this.parsed.lines) {
      if (!l.text || l.time == null) continue;
      if (best == null || Math.abs(l.time - lyricT) < Math.abs(best.time - lyricT)) best = l;
    }
    if (!best || Math.abs(best.time - lyricT) > 15) { toast('No lyric line near here: play to where a line starts'); return; }
    this.setOffset(best.time - t);
    const shown = this.shown?.lines[this.parsed.lines.indexOf(best)]?.text || best.text;
    toast(`“${shown.length > 40 ? shown.slice(0, 40) + '…' : shown}” now starts here`);
  }

  flushOffset() {
    clearTimeout(this.saveTimer);
    // Move the lane and the scored lines with the lyrics. While playing, only before the first
    // sung line, so a score already under way is not thrown away.
    const firstLyric = this.parsed?.lines.find((l) => l.text && l.time != null)?.time;
    const firstNew = firstLyric == null ? Infinity : firstLyric - (this.song.offset || 0);
    const firstOld = this.laneLines?.[0]?.start ?? Infinity;
    const early = this.engine.currentTime < Math.min(firstNew, firstOld) - 0.5;
    if (this.melody && (!this.engine.playing || early)) this.resetScore();
    // Only when changed here, so an offset reset by a background sync is not undone.
    if (this.song && this.offsetDirty) api.update(this.song.id, { offset: this.song.offset || 0 }).catch(() => {});
    this.offsetDirty = false;
  }

  paintOffset() {
    const o = this.song?.offset || 0;
    const input = this.$('.off-in');
    if (document.activeElement !== input) input.value = o.toFixed(1);
    input.classList.toggle('moved', o !== 0);
  }

  async toggleMicPanel() {
    const panel = this.$('.mic-panel');
    panel.hidden = !panel.hidden;
    this.$('.mic-btn').setAttribute('aria-expanded', String(!panel.hidden));
    if (!panel.hidden) { await this.fillDevices(); this.paintMicPanel(); }
  }

  /** Mixed output: play noise with nobody singing, and say how well it can be taken out. */
  async checkUnmix() {
    if (this.checking) return;
    this.checking = true;
    this.unmixResult = null;
    this.engine.pause();
    this.paintMicPanel();
    try {
      if (!this.mic.on) await this.toggleMic();
      const unmixer = this.mic.unmixer;
      if (unmixer) {
        const result = await unmixer.check();
        if (unmixer === this.mic.unmixer) this.unmixResult = result;
      }
    } catch (e) { toast(`Microphone: ${e.message}`, 'error'); }
    this.checking = false;
    this.paintMicPanel();
  }

  /** How well the music is being taken out has changed. */
  onUnmix() {
    if (!this.song || this.checking) return;
    const state = this.mic.unmixer?.state;
    if (this.engine.playing) this.unmixResult = null; // the song says more than the check did
    if (state === 'poor' && !this.warnedPoor) {
      this.warnedPoor = true;
      toast('Some music is still getting into the score. See Mic & score.');
    }
    this.paintMicPanel();
  }

  unmixText() {
    if (this.checking) return 'Listening… you should hear a few seconds of noise. Nobody sing, please.';
    const r = this.unmixResult;
    const fix = 'Turn off surround modes, sound effects and automatic volume on the home theater.';
    const loud = 'The input is too loud and distorts. Turn it down (the home theater\'s volume, or the input level on this computer).';
    if (r) {
      return {
        good: `Works well: the music comes back after ${r.ms} ms and is turned down by ${Math.round(r.removed)} dB.`,
        poor: `Only ${Math.round(r.removed)} dB of the music can be taken out, so it may still score. ${fix}`,
        loud,
        missing: 'The noise was not found in this input. Check the cable, the chosen input and the volume.',
      }[r.state];
    }
    if (!this.mic.unmixer) return 'Turn the mic on, then check it once with nobody singing.';
    return {
      waiting: 'Waiting for music to recognise it in this input.',
      learning: 'Music recognised. Learning how it sounds through the home theater…',
      good: 'The music is being taken out.',
      poor: `Some music is still getting through, so it may score. ${fix}`,
      loud,
      clean: 'No music was found in this input, so it is scored as it is. If you can hear music in it, run the check.',
    }[this.mic.unmixer.state];
  }

  paintMicPanel() {
    const s = this.mic.settings;
    const mixed = !!SETUPS[s.setup]?.mixed;
    const home = s.setup === 'home' || mixed;
    this.$('.unmix').hidden = !mixed;
    this.$('.duet-check').hidden = mixed;
    this.$('.delay-row').hidden = mixed; // measured
    this.$('.unmix-check').disabled = !!this.checking;
    this.$('.unmix-note').textContent = mixed ? this.unmixText() : '';
    this.root.querySelectorAll('.setup-opt').forEach((b) => {
      const on = b.dataset.setup === s.setup;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
    this.$('.setup-hint').textContent = mixed
      ? 'Pick the input the home theater\'s line, REC or headphone output is connected to (never its speaker terminals). Both mics count as one singer.'
      : home
      ? 'Pick the input the home theater\'s mic out is connected to (for example a USB audio interface). You already hear yourself through the amplifier, so the computer only listens.'
      : this.mic.duet && this.mic.split ? 'Pick the input both mics are plugged into. Echo cancellation is off, or it would mix the two mics: use headphones, or keep the music low.'
      : 'Pick your USB mic. Music from the speakers is filtered out of the mic. With headphones you can also hear yourself with echo.';
    this.$('.opt-duet').checked = s.duet;
    this.$('.duet-row').hidden = !s.duet;
    this.$('.mic-toggle').parentElement.querySelector('.meter').hidden = s.duet;
    this.$('.duet-hint').textContent = this.mic.duetNote
      || (!s.duet ? '' : !this.mic.on ? 'Turn the mic on to use both mics.'
        : !this.parsed?.synced ? 'This song has no timed lyrics, so it is scored for one singer. Time them in Edit lyrics.'
        : `${this.marked ? 'The lines are shared out as marked in Edit lyrics.' : 'No lines are marked for this song: verses take turns and everyone sings the chorus. Change it in Edit lyrics.'}`);
    this.$('.opt-scoring').checked = s.scoring;
    this.$('.opt-lane').checked = s.lane;
    this.$('.opt-words').checked = s.words !== false;
    this.$('.opt-words-wrap').hidden = !this.wordsAvailable;
    this.armWords();
    this.root.querySelectorAll('[data-level]').forEach((b) => {
      const on = b.dataset.level === s.level;
      b.classList.toggle('on', on);
      b.setAttribute('aria-checked', String(on));
    });
    this.$('.level-hint').textContent = {
      easy: 'Just sing along! Most of the score is singing every line, in any key. Being near the notes and roughly on time adds the rest.',
      medium: 'Within half a semitone counts as spot on.',
      hard: 'Within a third of a semitone, and phrases must start on time.',
      expert: 'Pitch-perfect: within a sixth of a semitone, with very tight timing.',
    }[s.level];
    this.$('.opt-monitor').checked = s.monitor;
    this.$('.opt-monitor').disabled = home;
    this.$('.opt-monitor-wrap').classList.toggle('disabled', home);
    this.$('.monitor-opts').hidden = !s.monitor || home;
    this.$('.mic-vol').value = s.volume;
    this.$('.mic-rev').value = s.reverb;
    this.$('.opt-delay').value = s.delayMs;
    this.$('.opt-delay-out').textContent = `${s.delayMs} ms`;
    this.$('.mic-toggle').textContent = this.mic.on ? 'Turn mic off' : 'Turn mic on';
    this.$('.mic-btn').classList.toggle('on', this.mic.on);
  }

  paintMeter() {
    const width = (k) => `${Math.round(this.mic.ears[k].level * 100)}%`;
    this.root.querySelectorAll('.meter').forEach((m) => { m.firstElementChild.style.width = width(m.classList.contains('two') ? 1 : 0); });
  }

  async fillDevices() {
    try {
      const devs = await Mic.devices();
      const sel = this.$('.mic-dev');
      sel.innerHTML = devs.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Input ${i + 1}`)}</option>`).join('');
      if (this.mic.settings.deviceId) sel.value = this.mic.settings.deviceId;
      const others = await this.mic.otherDevices();
      const sel2 = this.$('.mic-dev2');
      sel2.innerHTML = '<option value="split">Same input: left and right channel</option>'
        + others.map((d, i) => `<option value="${esc(d.deviceId)}">${esc(d.label || `Input ${i + 2}`)}</option>`).join('');
      const used = this.mic.duet && !this.mic.split ? this.mic.ears[1].track?.getSettings?.().deviceId : 'split';
      if (used) sel2.value = used;
    } catch { /* permissions not granted yet */ }
  }

  async toggleMic(deviceId, quiet = false) {
    if (this.mic.on && deviceId === undefined) {
      this.mic.disable();
      this.paintMicPanel();
      return;
    }
    try {
      await this.mic.enable(deviceId ?? this.$('.mic-dev').value);
      await this.fillDevices(); // labels appear once permission is granted
      this.resetScore();
    } catch (e) {
      if (!quiet) toast(`Microphone: ${e.message}`, 'error');
    }
    this.paintMicPanel();
  }

  wake() {
    this.root.classList.add('awake');
    clearTimeout(this.idleTimer);
    if (this.engine.playing) this.idleTimer = setTimeout(() => {
      if (this.$('.mic-panel').hidden) this.root.classList.remove('awake');
    }, 3000);
  }

  key(e) {
    if (e.target.closest('input[type="text"], input[type="search"], input[type="number"], textarea, select')) return;
    if (this.picker.isOpen || this.partner.isOpen) return; // its own keys (Esc closes it)
    const k = e.key;
    if (k === ' ' || k === 'k') { e.preventDefault(); this.engine.toggle(); }
    else if (k === 'ArrowLeft') { e.preventDefault(); this.engine.seek(this.engine.currentTime - 5); }
    else if (k === 'ArrowRight') { e.preventDefault(); this.engine.seek(this.engine.currentTime + 5); }
    else if (k === 'ArrowUp') { e.preventDefault(); this.stepVocal(1); }
    else if (k === 'ArrowDown') { e.preventDefault(); this.stepVocal(-1); }
    else if (k === '[') this.nudgeOffset(0.1);
    else if (k === ']') this.nudgeOffset(-0.1);
    else if (k === '{') this.nudgeOffset(1);
    else if (k === '}') this.nudgeOffset(-1);
    else if (k === 'n' || k === 'N') this.lineStartsNow();
    else if (k === 'f' || k === 'F') toggleFullscreen();
    else if (k === 's') { e.preventDefault(); this.picker.open(); }
    else if (k === 'S') { e.preventDefault(); (this.parts ? this.partner : this.picker).open(); }
    else if (k === 'Home') { this.engine.seek(0); this.resetScore(); }
    else if (k === 'Escape' && !this.$('.score-card').hidden) this.hideScoreCard();
    else if (k === 'Escape' && !document.fullscreenElement) location.hash = '#/';
    else return;
    this.wake();
  }
}

function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r);
  g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r);
  g.arcTo(x, y, x + w, y, r);
  g.fill();
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => {});
}

