// Song details from the internet when the file's own tags lack them: album, year, genre, track
// and cover art. Apple's iTunes Search API first (good covers, fast), then MusicBrainz with the
// Cover Art Archive. Both are free public APIs; only the song title and artist are sent.

import { normName } from './library-tools.mjs';

const UA = 'LocalKaraoke/0.1';
const TIMEOUT = 10_000;

async function getJson(url) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
  return r.json();
}

/** Same words, ignoring "(Remastered)", "- Live", "feat." and the like on either side. */
function core(s) {
  return normName(String(s || '').replace(/\s*[([].*?[)\]]/g, '').replace(/\s+-\s+.*$/, '').replace(/\bfeat\..*$/i, ''));
}

/** "the cast of high school musical" ~ "high school musical cast": the same main words. */
function sameWords(x, y) {
  const minor = new Set(['the', 'of', 'and', 'a', 'de', 'e', 'o', 'feat', 'ft']);
  const wx = new Set(x.split(' ').filter((w) => !minor.has(w))), wy = y.split(' ').filter((w) => !minor.has(w));
  return wy.length > 0 && wy.every((w) => wx.has(w));
}

function pick(candidates, { title, artist, album, duration }) {
  const t = core(title), a = core(artist), al = core(album);
  let best = null;
  for (const c of candidates) {
    let score = 0;
    const ct = core(c.title), ca = core(c.artist);
    if (ct === t) score += 4; else if (ct.startsWith(t) || t.startsWith(ct)) score += 2; else continue;
    if (!a) score += 1; else if (ca === a) score += 4; else if (ca.includes(a) || a.includes(ca) || sameWords(ca, a)) score += 2; else continue;
    if (al && core(c.album) === al) score += 2;
    if (duration && c.duration && Math.abs(c.duration - duration) < 4) score += 1;
    if (/live|ao vivo|karaoke|instrumental/i.test(c.album || '') && !/live|ao vivo/i.test(album || '')) score -= 1;
    if (!best || score > best.score) best = { ...c, score };
  }
  return best && best.score >= 5 ? best : null; // the title and something more must agree
}

/** The cover of a known album (when the file's tags name it): matches the tags better. */
async function fromItunesAlbum(song) {
  if (!song.album) return null;
  const term = [song.artist, core(song.album)].filter(Boolean).join(' ');
  const { results = [] } = await getJson(`https://itunes.apple.com/search?media=music&entity=album&limit=10&term=${encodeURIComponent(term)}`);
  const al = core(song.album), a = core(song.artist);
  const hit = results.find((x) => core(x.collectionName) === al && (!a || core(x.artistName) === a || core(x.artistName).includes(a)));
  return hit && {
    album: hit.collectionName, year: hit.releaseDate?.slice(0, 4), genre: hit.primaryGenreName,
    coverUrl: hit.artworkUrl100?.replace(/\/\d+x\d+bb\./, '/600x600bb.'), source: 'itunes',
  };
}

async function fromItunes(song) {
  const term = [song.artist, song.title].filter(Boolean).join(' ');
  const url = `https://itunes.apple.com/search?media=music&entity=song&limit=15&term=${encodeURIComponent(term)}`;
  const { results = [] } = await getJson(url);
  const best = pick(results.map((x) => ({
    title: x.trackName, artist: x.artistName, album: x.collectionName,
    year: x.releaseDate?.slice(0, 4), genre: x.primaryGenreName, track: x.trackNumber ? String(x.trackNumber) : undefined,
    duration: x.trackTimeMillis ? x.trackTimeMillis / 1000 : undefined,
    coverUrl: x.artworkUrl100?.replace(/\/\d+x\d+bb\./, '/600x600bb.'),
  })), song);
  return best && { ...best, source: 'itunes' };
}

async function fromMusicBrainz(song) {
  const q = `recording:"${song.title.replace(/"/g, '')}"${song.artist ? ` AND artist:"${song.artist.replace(/"/g, '')}"` : ''}`;
  const { recordings = [] } = await getJson(`https://musicbrainz.org/ws/2/recording?fmt=json&limit=10&query=${encodeURIComponent(q)}`);
  const candidates = [];
  for (const r of recordings) {
    for (const rel of r.releases || []) {
      candidates.push({
        title: r.title, artist: (r['artist-credit'] || []).map((c) => c.name).join(' '),
        album: rel.title, year: (rel.date || r['first-release-date'] || '').slice(0, 4) || undefined,
        duration: r.length ? r.length / 1000 : undefined, releaseId: rel.id,
        official: rel.status === 'Official',
      });
    }
  }
  candidates.sort((x, y) => (y.official ? 1 : 0) - (x.official ? 1 : 0) || String(x.year || 9999).localeCompare(String(y.year || 9999)));
  const best = pick(candidates, song);
  if (!best) return null;
  best.coverUrl = `https://coverartarchive.org/release/${best.releaseId}/front-500`;
  return { ...best, source: 'musicbrainz' };
}

/** Best match for { title, artist, album?, duration? }, or null. Never throws. */
export async function lookupSong(song, log = () => {}) {
  if (!song.title || /^track \d+$/i.test(song.title) || song.title === 'Untitled') return null;
  for (const source of [fromItunesAlbum, fromItunes, fromMusicBrainz]) {
    try {
      const hit = await source(song);
      if (hit) return hit;
    } catch (e) {
      log(`${source.name}: ${e.message}`);
    }
  }
  return null;
}

/** Download an image; → { mime, data } or null. */
export async function fetchImage(url) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': UA }, redirect: 'follow', signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return null;
    const data = Buffer.from(await r.arrayBuffer());
    const mime = (r.headers.get('content-type') || '').split(';')[0];
    if (!mime.startsWith('image/') || data.length < 500 || data.length > 10_000_000) return null;
    return { mime, data };
  } catch {
    return null;
  }
}
