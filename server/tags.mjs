// Read the tags embedded in an audio file: title, artist, album, year, genre, track and cover
// picture. ID3v2 (MP3, also v2.2), with ID3v1 as a fallback, and FLAC. No dependencies.

import fs from 'node:fs';

/** → { title, artist, album, year, genre, track, cover: { mime, data } } (fields may be missing). */
export function readTags(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(10);
    fs.readSync(fd, head, 0, 10, 0);
    if (head.toString('latin1', 0, 3) === 'ID3') {
      const size = synchsafe(head, 6);
      const body = Buffer.alloc(size);
      fs.readSync(fd, body, 0, size, 10);
      const tags = parseId3v2(head[3], head[5], body);
      if (tags.title || tags.album) return tags;
    }
    if (head.toString('latin1', 0, 4) === 'fLaC') return parseFlac(fd);
    return parseId3v1(fd);
  } catch {
    return {};
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const synchsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);

function unsync(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i++) { out.push(buf[i]); if (buf[i] === 0xff && buf[i + 1] === 0) i++; }
  return Buffer.from(out);
}

function decodeText(enc, buf) {
  let s;
  if (enc === 0) s = buf.toString('latin1');
  else if (enc === 3) s = buf.toString('utf8');
  else if (enc === 1) { // UTF-16 with BOM
    if (buf[0] === 0xfe && buf[1] === 0xff) s = swap16(buf.subarray(2)).toString('utf16le');
    else s = buf.subarray(buf[0] === 0xff && buf[1] === 0xfe ? 2 : 0).toString('utf16le');
  } else if (enc === 2) s = swap16(buf).toString('utf16le'); // UTF-16BE
  else s = buf.toString('latin1');
  return s.replace(/\0+$/, '').split('\0')[0].trim();
}

function swap16(buf) {
  const b = Buffer.from(buf.subarray(0, buf.length & ~1));
  for (let i = 0; i < b.length; i += 2) { const t = b[i]; b[i] = b[i + 1]; b[i + 1] = t; }
  return b;
}

/** End of a null-terminated string in `enc` starting at `from`; returns the index after the null. */
function skipString(buf, from, enc) {
  if (enc === 1 || enc === 2) {
    for (let i = from; i + 1 < buf.length; i += 2) if (buf[i] === 0 && buf[i + 1] === 0) return i + 2;
    return buf.length;
  }
  const i = buf.indexOf(0, from);
  return i < 0 ? buf.length : i + 1;
}

function parseId3v2(version, flags, body) {
  if (flags & 0x80 && version < 4) body = unsync(body);
  let pos = 0;
  if (flags & 0x40) pos += version === 4 ? synchsafe(body, 0) : body.readUInt32BE(0) + 4; // extended header
  const v22 = version === 2;
  const idLen = v22 ? 3 : 4, hdrLen = v22 ? 6 : 10;
  const t = {};
  const names = v22
    ? { TT2: 'title', TP1: 'artist', TAL: 'album', TYE: 'year', TCO: 'genre', TRK: 'track' }
    : { TIT2: 'title', TPE1: 'artist', TALB: 'album', TYER: 'year', TDRC: 'year', TCON: 'genre', TRCK: 'track', TPE2: 'albumArtist' };
  while (pos + hdrLen <= body.length) {
    const id = body.toString('latin1', pos, pos + idLen);
    if (!/^[A-Z0-9]+$/.test(id)) break; // padding
    const size = v22 ? body.readUIntBE(pos + 3, 3) : version === 4 ? synchsafe(body, pos + 4) : body.readUInt32BE(pos + 4);
    let data = body.subarray(pos + hdrLen, pos + hdrLen + size);
    if (!v22 && version === 4 && body[pos + 9] & 0x02) data = unsync(data); // frame-level unsync
    pos += hdrLen + size;
    if (!size) continue;
    if (names[id]) {
      const value = decodeText(data[0], data.subarray(1));
      if (value && !t[names[id]]) t[names[id]] = value;
    } else if ((id === 'APIC' || id === 'PIC') && !t.cover) {
      const enc = data[0];
      let p = 1, mime;
      if (v22) { mime = { JPG: 'image/jpeg', PNG: 'image/png' }[data.toString('latin1', 1, 4).toUpperCase()] || 'image/jpeg'; p = 4; }
      else { const e = data.indexOf(0, 1); mime = data.toString('latin1', 1, e) || 'image/jpeg'; p = e + 1; }
      p += 1; // picture type
      p = skipString(data, p, enc); // description
      const img = data.subarray(p);
      if (img.length > 100) t.cover = { mime: sniffImage(img) || mime, data: Buffer.from(img) };
    }
  }
  return clean(t);
}

function parseId3v1(fd) {
  const size = fs.fstatSync(fd).size;
  if (size < 128) return {};
  const b = Buffer.alloc(128);
  fs.readSync(fd, b, 0, 128, size - 128);
  if (b.toString('latin1', 0, 3) !== 'TAG') return {};
  const s = (a, n) => b.toString('latin1', a, a + n).replace(/\0.*$/, '').trim();
  return clean({ title: s(3, 30), artist: s(33, 30), album: s(63, 30), year: s(93, 4) });
}

function parseFlac(fd) {
  const t = {};
  let pos = 4;
  for (let last = false; !last;) {
    const h = Buffer.alloc(4);
    if (fs.readSync(fd, h, 0, 4, pos) < 4) break;
    last = !!(h[0] & 0x80);
    const type = h[0] & 0x7f, len = h.readUIntBE(1, 3);
    if (type === 4 || type === 6) {
      const d = Buffer.alloc(len);
      fs.readSync(fd, d, 0, len, pos + 4);
      if (type === 4) { // Vorbis comments
        let p = 4 + d.readUInt32LE(0);
        const n = d.readUInt32LE(p); p += 4;
        const keys = { TITLE: 'title', ARTIST: 'artist', ALBUM: 'album', DATE: 'year', GENRE: 'genre', TRACKNUMBER: 'track' };
        for (let i = 0; i < n && p < d.length; i++) {
          const l = d.readUInt32LE(p); p += 4;
          const [k, ...v] = d.toString('utf8', p, p + l).split('='); p += l;
          const key = keys[k.toUpperCase()];
          if (key && !t[key]) t[key] = v.join('=').trim();
        }
      } else if (!t.cover) { // PICTURE
        let p = 4;
        const ml = d.readUInt32BE(p); p += 4;
        const mime = d.toString('latin1', p, p + ml); p += ml;
        const dl = d.readUInt32BE(p); p += 4 + dl + 16;
        const il = d.readUInt32BE(p); p += 4;
        t.cover = { mime, data: d.subarray(p, p + il) };
      }
    }
    pos += 4 + len;
  }
  return clean(t);
}

export function sniffImage(b) {
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b[0] === 0x89 && b.toString('latin1', 1, 4) === 'PNG') return 'image/png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function clean(t) {
  if (t.year) t.year = (String(t.year).match(/\d{4}/) || [])[0];
  if (t.track) t.track = String(t.track).split('/')[0].replace(/^0+/, '') || undefined;
  if (t.genre) t.genre = t.genre.replace(/^\((\d+)\)$/, '').replace(/^\(\d+\)/, '').trim() || undefined; // "(13)" numeric genres
  for (const k of Object.keys(t)) if (t[k] === undefined || t[k] === '') delete t[k];
  return t;
}
