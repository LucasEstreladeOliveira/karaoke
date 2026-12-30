// Singers and high scores: every finished performance, saved to <library>/scores.json.
//
//   { version: 1, current: "Ana",
//     singers: [{ name, added }],
//     performances: [{ id, singer, songId, title, artist, level, score, grade,
//                      pitch, timing, coverage, words, at }] }
//
// Boards are per song and per difficulty: a Hard score never competes with an Easy one. Each
// performance keeps the song's title and artist, so a deleted song still shows on a singer page.

import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const LEVELS = ['easy', 'medium', 'hard', 'expert'];
export const NAME_MAX = 30;
export const TOP = 5;
const MAX_PERFORMANCES = 20000;

/** A singer's name, tidied: one line, single spaces, at most NAME_MAX characters. */
export function cleanName(name) {
  return String(name ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NAME_MAX).trim();
}

/** Names match whatever their case or accents ("Zé" and "ze" are the same singer). */
export const nameKey = (name) => cleanName(name).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const part = (x) => (typeof x === 'number' && Number.isFinite(x) ? Math.round(Math.max(0, Math.min(1, x)) * 1000) / 1000 : null);

/** Better first: higher score, then the earlier performance (it got there first). */
const better = (a, b) => b.score - a.score || (a.at < b.at ? -1 : a.at > b.at ? 1 : 0);

export class Scores {
  constructor(file) {
    this.file = file;
    this.data = { version: 1, current: null, second: null, singers: [], performances: [] };
    this.writing = Promise.resolve();
  }

  async load() {
    try {
      const d = JSON.parse(await fs.readFile(this.file, 'utf8'));
      this.data = {
        version: 1,
        current: typeof d.current === 'string' ? cleanName(d.current) || null : null,
        second: typeof d.second === 'string' ? cleanName(d.second) || null : null,
        singers: Array.isArray(d.singers) ? d.singers.filter((s) => cleanName(s?.name)) : [],
        performances: Array.isArray(d.performances) ? d.performances.filter((p) => p && typeof p.score === 'number' && cleanName(p.singer)) : [],
      };
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn(`[scores] could not read ${this.file}: ${e.message}`);
    }
    return this;
  }

  /** Write the whole file (tmp + rename), one write at a time. */
  save() {
    const text = JSON.stringify(this.data, null, 1);
    this.writing = this.writing.then(async () => {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, text);
      await fs.rename(tmp, this.file);
    }).catch((e) => console.warn(`[scores] could not save: ${e.message}`));
    return this.writing;
  }

  /** The singer with this name (any case or accents), or null. */
  singer(name) {
    const k = nameKey(name);
    return k ? this.data.singers.find((s) => nameKey(s.name) === k) ?? null : null;
  }

  /** Add a singer if new; returns the stored one (its first spelling wins). */
  ensureSinger(name) {
    const clean = cleanName(name);
    if (!clean) throw Object.assign(new Error('Type a name for the singer'), { status: 400 });
    let s = this.singer(clean);
    if (!s) {
      s = { name: clean, added: new Date().toISOString() };
      this.data.singers.push(s);
    }
    return s;
  }

  /**
   * Pick who sings next (remembered across songs and restarts). `second` is the second singer of a
   * duet, remembered apart.
   */
  async choose(name, { second = false } = {}) {
    const s = this.ensureSinger(name);
    this.data[second ? 'second' : 'current'] = s.name;
    await this.save();
    return this.singers();
  }

  /** Every singer, the one who sang last first, with a few numbers for the picker. */
  singers() {
    const stats = new Map();
    for (const p of this.data.performances) {
      const k = nameKey(p.singer);
      const st = stats.get(k) ?? { sung: 0, best: null, last: null };
      st.sung++;
      if (!st.best || p.score > st.best) st.best = p.score;
      if (!st.last || p.at > st.last) st.last = p.at;
      stats.set(k, st);
    }
    const list = this.data.singers.map((s) => ({ name: s.name, ...(stats.get(nameKey(s.name)) ?? { sung: 0, best: null, last: null }), added: s.added }));
    list.sort((a, b) => (b.last ?? b.added ?? '').localeCompare(a.last ?? a.added ?? '') || a.name.localeCompare(b.name));
    const current = this.singer(this.data.current)?.name ?? null;
    const second = this.singer(this.data.second)?.name ?? null;
    return { current, second, singers: list };
  }

  /** Top performances of a song at one difficulty. */
  top(songId, level, n = TOP) {
    return this.data.performances.filter((p) => p.songId === songId && p.level === level).sort(better).slice(0, n);
  }

  /**
   * Save a finished performance. Returns the song's top 5 at that difficulty with this one
   * marked, its place, and whether it beat the record (the old #1) or the singer's own best.
   */
  async add(p) {
    const level = LEVELS.includes(p.level) ? p.level : null;
    if (!level) throw Object.assign(new Error('Unknown difficulty'), { status: 400 });
    if (typeof p.songId !== 'string' || !p.songId) throw Object.assign(new Error('Which song?'), { status: 400 });
    if (typeof p.score !== 'number' || !Number.isFinite(p.score)) throw Object.assign(new Error('No score'), { status: 400 });
    const singer = this.ensureSinger(p.singer);
    const before = this.top(p.songId, level, 1)[0] ?? null;
    const mineBefore = this.data.performances
      .filter((x) => x.songId === p.songId && x.level === level && nameKey(x.singer) === nameKey(singer.name))
      .sort(better)[0] ?? null;
    const entry = {
      id: crypto.randomBytes(6).toString('hex'),
      singer: singer.name,
      songId: p.songId,
      title: String(p.title ?? '').slice(0, 200),
      artist: String(p.artist ?? '').slice(0, 200),
      level,
      score: Math.round(Math.max(0, Math.min(100, p.score))),
      grade: String(p.grade ?? '').slice(0, 2),
      pitch: part(p.pitch),
      timing: part(p.timing),
      coverage: part(p.coverage),
      words: part(p.words),
      at: new Date().toISOString(),
    };
    // A duet: the score is for this singer's own lines and the shared ones.
    if (p.duetWith) entry.duetWith = this.ensureSinger(p.duetWith).name;
    this.data.performances.push(entry);
    if (this.data.performances.length > MAX_PERFORMANCES) this.data.performances.splice(0, this.data.performances.length - MAX_PERFORMANCES);
    this.data[p.second ? 'second' : 'current'] = singer.name;
    await this.save();
    const all = this.data.performances.filter((x) => x.songId === p.songId && x.level === level).sort(better);
    const rank = all.findIndex((x) => x.id === entry.id) + 1;
    return {
      entry,
      rank,
      of: all.length,
      top: all.slice(0, TOP),
      // A record needs someone to beat: the first score on a song is a "first", not a record.
      record: !!before && entry.score > before.score,
      first: !before,
      previousRecord: before,
      personalBest: !mineBefore || entry.score > mineBefore.score,
      previousBest: mineBefore?.score ?? null,
    };
  }

  /** A singer's page: best scores, songs sung, the average by difficulty, recent singing. */
  page(name) {
    const s = this.singer(name);
    if (!s) return null;
    const k = nameKey(s.name);
    const mine = this.data.performances.filter((p) => nameKey(p.singer) === k);
    // One best per song and difficulty, best first.
    const bestBy = new Map();
    for (const p of mine) {
      const key = `${p.songId}\n${p.level}`;
      const cur = bestBy.get(key);
      if (!cur || better(p, cur) < 0) bestBy.set(key, p);
    }
    const best = [...bestBy.values()].sort(better).slice(0, 10).map((p) => ({ ...p, rank: this.rankOf(p) }));
    const songs = new Map();
    for (const p of mine) {
      const cur = songs.get(p.songId) ?? { songId: p.songId, title: p.title, artist: p.artist, times: 0, best: null, bestLevel: null, last: null };
      cur.times++;
      if (cur.best == null || p.score > cur.best) { cur.best = p.score; cur.bestLevel = p.level; }
      if (!cur.last || p.at > cur.last) { cur.last = p.at; cur.title = p.title || cur.title; cur.artist = p.artist || cur.artist; }
      songs.set(p.songId, cur);
    }
    const byLevel = LEVELS.map((level) => {
      const at = mine.filter((p) => p.level === level);
      const avg = (f) => {
        const v = at.map(f).filter((x) => typeof x === 'number');
        return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
      };
      return {
        level,
        count: at.length,
        average: at.length ? Math.round(avg((p) => p.score) * 10) / 10 : null,
        best: at.length ? Math.max(...at.map((p) => p.score)) : null,
        pitch: avg((p) => p.pitch),
        timing: avg((p) => p.timing),
        coverage: avg((p) => p.coverage),
      };
    });
    const records = [...bestBy.values()].filter((p) => this.rankOf(p) === 1).length;
    return {
      name: s.name,
      added: s.added,
      performances: mine.length,
      records,
      best,
      songs: [...songs.values()].sort((a, b) => b.times - a.times || b.last.localeCompare(a.last)),
      byLevel,
      recent: [...mine].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 10),
    };
  }

  /** The place of a performance on its song's board at its difficulty. */
  rankOf(p) {
    return this.data.performances.filter((x) => x.songId === p.songId && x.level === p.level).sort(better).findIndex((x) => x.id === p.id) + 1;
  }

  /** Rename a singer everywhere (or merge into an existing one with that name). */
  async rename(from, to) {
    const s = this.singer(from);
    if (!s) throw Object.assign(new Error('No such singer'), { status: 404 });
    const clean = cleanName(to);
    if (!clean) throw Object.assign(new Error('Type a name for the singer'), { status: 400 });
    const target = this.singer(clean);
    const name = target && target !== s ? target.name : clean;
    if (target && target !== s) this.data.singers = this.data.singers.filter((x) => x !== s);
    else s.name = clean;
    const k = nameKey(from);
    for (const p of this.data.performances) {
      if (nameKey(p.singer) === k) p.singer = name;
      if (p.duetWith && nameKey(p.duetWith) === k) p.duetWith = name;
    }
    if (nameKey(this.data.current) === k) this.data.current = name;
    if (this.data.second && nameKey(this.data.second) === k) this.data.second = name;
    await this.save();
    return name;
  }

  /** Take a singer off the list; with `scores`, their performances too. */
  async remove(name, { scores = false } = {}) {
    const s = this.singer(name);
    if (!s) throw Object.assign(new Error('No such singer'), { status: 404 });
    const k = nameKey(s.name);
    this.data.singers = this.data.singers.filter((x) => x !== s);
    if (scores) this.data.performances = this.data.performances.filter((p) => nameKey(p.singer) !== k);
    if (nameKey(this.data.current) === k) this.data.current = null;
    if (this.data.second && nameKey(this.data.second) === k) this.data.second = null;
    await this.save();
  }
}
