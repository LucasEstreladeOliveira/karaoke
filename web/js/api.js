// Thin wrapper around the local server API.

async function json(res) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

export const api = {
  status: () => fetch('/api/status').then(json),
  songs: () => fetch('/api/songs').then(json),
  song: (id) => fetch(`/api/songs/${id}`).then(json),
  update: (id, patch) => fetch(`/api/songs/${id}`, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
  }).then(json),
  remove: (id) => fetch(`/api/songs/${id}`, { method: 'DELETE' }).then(json),
  melody: (id) => fetch(`/api/songs/${id}/melody`).then((r) => (r.ok ? r.json() : null)),
  saveMelody: (id, m) => fetch(`/api/songs/${id}/melody`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(m),
  }).then(json),
  sync: (id) => fetch(`/api/songs/${id}/sync`, { method: 'POST' }).then(json),
  hear: (id, wav) => fetch(`/api/songs/${id}/hear`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav }).then(json),
  warmWords: () => fetch('/api/words/warm', { method: 'POST' }).then(json),
  findSong: (q) => fetch(`/api/find?${new URLSearchParams({ q })}`).then(json),
  findVideos: (song) => fetch(`/api/find/videos?${new URLSearchParams({ title: song.title, artist: song.artist || '', duration: song.duration || '' })}`).then(json),
  addKaraoke: (body) => fetch('/api/songs/karaoke', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(json),
  refetch: (id) => fetch(`/api/songs/${id}/fetch`, { method: 'POST' }).then(json),
  separate: (id, first = false) => fetch(`/api/songs/${id}/separate${first ? '?first=1' : ''}`, { method: 'POST' }).then(json),
  searchLyrics: (params) => fetch(`/api/lyrics/search?${new URLSearchParams(params)}`).then(json),
  party: () => fetch('/api/party').then(json),
  setParty: (on) => fetch('/api/party', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ on }) }).then(json),
  queueAdd: (songId, name) => fetch('/api/queue', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ songId, name }) }).then(json),
  queueRemove: (item) => fetch(`/api/queue/${item}`, { method: 'DELETE' }).then(json),
  queueMove: (item, index) => fetch(`/api/queue/${item}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ index }) }).then(json),
  queueStart: (item) => fetch(`/api/queue/${item}/start`, { method: 'POST' }).then(json),
  singers: () => fetch('/api/singers').then(json),
  chooseSinger: (name, second = false) => fetch('/api/singers', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, second }) }).then(json),
  singer: (name) => fetch(`/api/singers/${encodeURIComponent(name)}`).then(json),
  renameSinger: (name, to) => fetch(`/api/singers/${encodeURIComponent(name)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: to }) }).then(json),
  removeSinger: (name) => fetch(`/api/singers/${encodeURIComponent(name)}?scores=1`, { method: 'DELETE' }).then(json),
  saveScore: (body) => fetch('/api/scores', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(json),

  /** Upload one audio file with progress (fetch has no upload progress, so XHR). */
  upload(file, onProgress) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', `/api/songs?filename=${encodeURIComponent(file.name)}`);
      xhr.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
      xhr.onload = () => {
        let body = {};
        try { body = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status >= 200 && xhr.status < 300) resolve(body);
        else reject(new Error(body.error || `Upload failed (${xhr.status})`));
      };
      xhr.onerror = () => reject(new Error('Upload failed: server unreachable'));
      xhr.send(file);
    });
  },
};

export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * A background lyric sync's progress for display: { pct, left } or null when not running.
 * Whisper reports progress in steps of ~30 s of audio, so the figure moves on between reports at
 * the pace of the current step, and the time left comes from that pace too.
 */
export function syncProgress(sync, now = Date.now()) {
  if (sync?.state !== 'running') return null;
  const p = Number(sync.progress) || 0;
  const at = Date.parse(sync.progressAt) || now;
  const paceAt = Date.parse(sync.paceAt) || Date.parse(sync.stageAt) || Date.parse(sync.startedAt) || now;
  const from = Number(sync.paceFrom ?? sync.stageFrom) || 0;
  const rate = p - from > 0.01 && at > paceAt ? (p - from) / (at - paceAt) : 0; // per ms
  const shown = rate ? Math.min(p + rate * (now - at), p + 0.08, 0.99) : p;
  let left = '';
  // Only once Whisper (the long step, from 15%) is under way: the early steps are much faster.
  if (rate && shown >= 0.2 && shown < 0.99) {
    const secs = (1 - shown) / rate / 1000;
    left = secs < 45 ? 'less than a minute left' : `about ${Math.round(secs / 60)} min left`;
  }
  return { pct: Math.floor(shown * 100), left };
}

export function fmtTime(t) {
  if (!Number.isFinite(t)) return '0:00';
  t = Math.max(0, t);
  const m = Math.floor(t / 60);
  return `${m}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
}

export function toast(msg, kind = 'info') {
  const host = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  host.appendChild(el);
  setTimeout(() => el.classList.add('out'), kind === 'error' ? 6000 : 3000);
  setTimeout(() => el.remove(), kind === 'error' ? 6500 : 3500);
}

export const prefs = {
  get(key, fallback) {
    try { const v = JSON.parse(localStorage.getItem(`karaoke.${key}`)); return v ?? fallback; } catch { return fallback; }
  },
  set(key, v) { localStorage.setItem(`karaoke.${key}`, JSON.stringify(v)); },
};

/** A short name for what a karaoke track's original-recording job is doing. */
export function jobLabel(j) {
  if (j.state === 'queued') return 'Waiting to time lyrics';
  return {
    'Finding the original recording': 'Getting the original',
    'Matching it to the karaoke track': 'Matching the original',
    'Separating the singer (Demucs)': 'Separating the singer',
    'Timing the lyrics with Whisper': 'Timing lyrics (Whisper)',
    'Reading the melody': 'Finding the melody',
  }[j.stage] || 'Working on the original';
}
