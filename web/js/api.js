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
  separate: (id) => fetch(`/api/songs/${id}/separate`, { method: 'POST' }).then(json),
  searchLyrics: (params) => fetch(`/api/lyrics/search?${new URLSearchParams(params)}`).then(json),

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
