// Finding a karaoke version on YouTube: the results list ("Which song?", the song, the ranked
// videos with Best match, Watch and Add) and the request that adds one. Shared by the library
// (web/js/library.js) and the party guest page (web/guest/guest.js), so both work the same way.
// No imports: the guest page loads this file on its own.

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const fold = (s) => String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
export const fmtTime = (t) => {
  if (!Number.isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60), s = Math.floor(t % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
};
export const fmtViews = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));

/** Under this score a video may well not be a karaoke track (server/karaoke.mjs GOOD_ENOUGH). */
const WEAK = 8;

export const LOOKING = '<p class="find-note">Looking for karaoke versions…</p>';
export const noteHtml = (text, err = false) => `<p class="find-note${err ? ' err' : ''}">${esc(text)}</p>`;

/**
 * The results of a search ({ songs, song, videos, best, loading, error }, as /api/find returns
 * them) as HTML. Buttons: [data-song=i] picks another song of the same name, [data-video=id] adds.
 */
export function renderFound(found) {
  const { songs = [], song, videos = [], best, loading, error } = found;
  const same = (a, b) => fold(a.title) === fold(b.title) && fold(a.artist) === fold(b.artist);
  const which = songs.length > 1 ? `
    <div class="find-which"><span>Which song?</span>${songs.map((s, i) => `
      <button class="chip${same(s, song) ? ' on' : ''}" data-song="${i}" aria-pressed="${same(s, song)}">${esc(s.title)} <small>${esc(s.artist)}${s.year ? ` · ${esc(s.year)}` : ''}</small></button>`).join('')}
    </div>` : '';
  const head = `<p class="find-song">${song.cover ? `<img src="${esc(song.cover)}" alt="">` : ''}<span><b>${esc(song.title)}</b>${song.artist ? ` · ${esc(song.artist)}` : ''}${song.duration ? ` · ${fmtTime(song.duration)}` : ''}</span></p>`;
  const list = loading ? LOOKING
    : error ? noteHtml(error, true)
    : !videos.length ? noteHtml('No karaoke versions found. Try other words.')
    : `<ul class="videos">${videos.map((v) => `
      <li class="video${v.id === best ? ' best' : ''}${v.score < WEAK ? ' weak' : ''}">
        <img src="${esc(v.thumb)}" alt="" loading="lazy">
        <span class="v-text">
          <span class="v-title">${esc(v.title)}</span>
          <span class="v-meta">${esc(v.channel)} · ${fmtTime(v.duration)}${v.views ? ` · ${fmtViews(v.views)} views` : ''}</span>
          ${v.id === best ? '<span class="tag ok">Best match</span>' : v.score < WEAK ? '<span class="tag warn">May not be a karaoke track</span>' : ''}
        </span>
        <a class="btn ghost" href="${esc(v.url)}" target="_blank" rel="noopener">Watch</a>
        <button class="btn${v.id === best ? ' primary' : ''}" data-video="${esc(v.id)}">Add</button>
      </li>`).join('')}</ul>`;
  return which + head + list;
}

/** The body of POST /api/songs/karaoke for a video of a song. */
export function karaokeBody(song, v) {
  return {
    videoId: v.id, videoTitle: v.title, channel: v.channel, videoDuration: v.duration,
    title: song.title, artist: song.artist, album: song.album, year: song.year, originalDuration: song.duration,
  };
}
