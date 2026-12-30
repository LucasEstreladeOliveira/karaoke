//! LRC lyrics: parse and serialise. Mirrors web/js/lrc.js.
//!   [mm:ss.xx]line            line timing
//!   [mm:ss.xx][mm:ss.xx]line  repeated lines
//!   <mm:ss.xx>word            enhanced word timing
//!   [offset:+/-ms]            global offset tag

#[derive(Clone, Debug, PartialEq)]
pub struct Word {
    pub time: f64,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Line {
    pub time: Option<f64>,
    pub text: String,
    pub words: Option<Vec<Word>>,
}

#[derive(Clone, Debug, Default)]
pub struct Lyrics {
    pub lines: Vec<Line>,
    pub synced: bool,
}

/// Find `[m:ss.xx]`-style stamps at the start of `s`. Returns (seconds, consumed bytes).
fn stamp_at(s: &str, open: char, close: char) -> Option<(f64, usize)> {
    let mut it = s.char_indices();
    if it.next()?.1 != open {
        return None;
    }
    let end = s.find(close)?;
    let inner = &s[1..end];
    let (m, rest) = inner.split_once(':')?;
    if m.is_empty() || m.len() > 3 || !m.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let rest = rest.replacen(':', ".", 1);
    if rest.is_empty() || !rest.chars().all(|c| c.is_ascii_digit() || c == '.') {
        return None;
    }
    let secs: f64 = rest.parse().ok()?;
    let mins: f64 = m.parse().ok()?;
    Some((mins * 60.0 + secs, end + close.len_utf8()))
}

fn parse_words(body: &str, line_time: f64) -> (String, Option<Vec<Word>>) {
    // Split on <mm:ss.xx> marks.
    let mut words = Vec::new();
    let mut clean = String::new();
    let mut cur_time = line_time;
    let mut cur_text = String::new();
    let mut had_mark = false;
    let mut i = 0;
    while i < body.len() {
        let rest = &body[i..];
        if let Some((t, used)) = stamp_at(rest, '<', '>') {
            if !cur_text.trim().is_empty() {
                words.push(Word { time: cur_time, text: std::mem::take(&mut cur_text) });
            }
            cur_text.clear();
            cur_time = t;
            had_mark = true;
            i += used;
            continue;
        }
        let ch = rest.chars().next().unwrap();
        cur_text.push(ch);
        clean.push(ch);
        i += ch.len_utf8();
    }
    if !cur_text.trim().is_empty() {
        words.push(Word { time: cur_time, text: cur_text });
    }
    let clean = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if had_mark && !words.is_empty() {
        if let Some(first) = words.first_mut() {
            first.text = first.text.trim_start().to_string();
        }
        (clean, Some(words))
    } else {
        (clean, None)
    }
}

/// Parse lyrics. With `keep_unsynced`, keeps written order and unstamped lines (editor view).
pub fn parse(text: &str, keep_unsynced: bool) -> Lyrics {
    let mut offset_ms = 0.0;
    let mut lines: Vec<Line> = Vec::new();
    for raw in text.replace('\r', "").split('\n') {
        let line = raw.trim();
        // Metadata tags like [ar:Artist], [offset:+200]
        if line.starts_with('[') && line.ends_with(']') {
            if let Some((k, v)) = line[1..line.len() - 1].split_once(':') {
                if !k.is_empty() && k.chars().all(|c| c.is_ascii_alphabetic()) {
                    if k.eq_ignore_ascii_case("offset") {
                        offset_ms = v.trim().parse().unwrap_or(0.0);
                    }
                    continue;
                }
            }
        }
        let mut stamps = Vec::new();
        let mut rest = line;
        while let Some((t, used)) = stamp_at(rest, '[', ']') {
            stamps.push(t);
            rest = rest[used..].trim_start();
        }
        if stamps.is_empty() {
            if !line.is_empty() {
                let (clean, _) = parse_words(line, 0.0);
                lines.push(Line { time: None, text: clean, words: None });
            } else if !keep_unsynced && lines.last().is_some_and(|l| l.time.is_none()) {
                lines.push(Line { time: None, text: String::new(), words: None });
            }
            continue;
        }
        for t in stamps {
            let (clean, words) = parse_words(rest, t);
            lines.push(Line { time: Some(t), text: clean, words });
        }
    }
    let offset = offset_ms / 1000.0;
    let shift = |l: Line| Line {
        time: l.time.map(|t| t - offset),
        words: l.words.map(|ws| ws.into_iter().map(|w| Word { time: w.time - offset, ..w }).collect()),
        ..l
    };
    let synced = lines.iter().any(|l| l.time.is_some());
    if keep_unsynced {
        let lines = lines.into_iter().filter(|l| !l.text.is_empty() || l.time.is_some()).map(shift).collect();
        return Lyrics { lines, synced };
    }
    if synced {
        let mut timed: Vec<Line> = lines.into_iter().filter(|l| l.time.is_some()).map(shift).collect();
        timed.sort_by(|a, b| a.time.partial_cmp(&b.time).unwrap_or(std::cmp::Ordering::Equal));
        return Lyrics { lines: timed, synced: true };
    }
    while lines.first().is_some_and(|l| l.text.is_empty()) {
        lines.remove(0);
    }
    while lines.last().is_some_and(|l| l.text.is_empty()) {
        lines.pop();
    }
    Lyrics { lines, synced: false }
}

pub fn format_stamp(t: f64) -> String {
    let t = t.max(0.0);
    let m = (t / 60.0).floor();
    let s = t - m * 60.0;
    format!("{:02}:{:05.2}", m as u32, s)
}

pub fn to_lrc(lines: &[Line]) -> String {
    let mut out = String::new();
    for l in lines {
        match l.time {
            Some(t) => out.push_str(&format!("[{}]{}", format_stamp(t), l.text)),
            None => out.push_str(&l.text),
        }
        out.push('\n');
    }
    out
}

/// Index of the line playing at time t, or None before the first line.
pub fn line_at(lines: &[Line], t: f64) -> Option<usize> {
    let idx = lines.partition_point(|l| l.time.unwrap_or(f64::MAX) <= t);
    idx.checked_sub(1)
}

/// When the current line counts as sung through (for the wipe and break detection).
pub fn line_end(lines: &[Line], i: usize) -> f64 {
    let l = &lines[i];
    let start = l.time.unwrap_or(0.0);
    let next = lines.get(i + 1).and_then(|n| n.time);
    let end = if let Some(words) = l.words.as_ref().filter(|w| !w.is_empty()) {
        let last = words.last().unwrap();
        last.time + (last.text.chars().count() as f64 * 0.12).max(0.4)
    } else {
        start + (l.text.chars().count() as f64 * 0.11).max(2.0)
    };
    next.map_or(end, |n| n.min(end))
}

/// Fraction (0..1) of line i that has been sung at time t, by characters.
pub fn progress(lines: &[Line], i: usize, t: f64) -> f64 {
    let l = &lines[i];
    let start = l.time.unwrap_or(0.0);
    let end = line_end(lines, i);
    if let Some(words) = l.words.as_ref().filter(|w| !w.is_empty()) {
        let total: usize = words.iter().map(|w| w.text.chars().count()).sum::<usize>().max(1);
        let mut done = 0.0;
        for (k, w) in words.iter().enumerate() {
            let len = w.text.chars().count() as f64;
            let w_end = words.get(k + 1).map_or(end, |n| n.time);
            if t >= w_end {
                done += len;
                continue;
            }
            if t > w.time {
                done += len * ((t - w.time) / (w_end - w.time).max(0.05)).min(1.0);
            }
            break;
        }
        return (done / total as f64).min(1.0);
    }
    ((t - start) / (end - start).max(0.2)).clamp(0.0, 1.0)
}

/// Silence this long before a line is an instrumental break.
pub const BREAK: f64 = 6.0;

/// Is there an instrumental break right before line k?
pub fn is_break(lines: &[Line], k: usize) -> bool {
    let from = match k.checked_sub(1) {
        Some(b) if lines[b].text.is_empty() => lines[b].time.unwrap_or(0.0),
        Some(b) => line_end(lines, b),
        None => 0.0,
    };
    lines[k].time.unwrap_or(0.0) - from >= BREAK
}

/// The row each line is sung on (0 upper, 1 lower): they alternate, and restart after a break.
pub fn rows_for(lines: &[Line]) -> Vec<Option<usize>> {
    let mut last = 1;
    (0..lines.len())
        .map(|k| {
            if lines[k].text.is_empty() {
                return None;
            }
            last = if is_break(lines, k) { 0 } else { 1 - last };
            Some(last)
        })
        .collect()
}

/// The lines on the upper and lower row: the one being sung (or, in a pause, the one to come) and
/// the one after it. When that one restarts the rows after a break, the line before stays instead.
pub fn on_screen(lines: &[Line], at: Option<usize>, pause: bool) -> [Option<usize>; 2] {
    let rows = rows_for(lines);
    let mut out = [None, None];
    let text_from = |k: usize| (k..lines.len()).find(|&k| rows[k].is_some());
    let first = at.map_or(0, |i| if pause { i + 1 } else { i });
    // After the last line, it stays up.
    let (k, pause) = match text_from(first) {
        Some(k) => (k, pause),
        None => match rows.iter().rposition(|r| r.is_some()) {
            Some(k) => (k, false),
            None => return out,
        },
    };
    let row = rows[k].unwrap();
    out[row] = Some(k);
    out[1 - row] = match text_from(k + 1) {
        Some(n) if rows[n] != Some(row) => Some(n),
        _ if pause => None,
        _ => (0..k).rev().find(|&m| rows[m].is_some()).filter(|&m| rows[m] != Some(row) && !is_break(lines, k)),
    };
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_lines_words_and_repeats() {
        let l = parse("[ti:X]\n[00:01.00]a\n[00:03.00]b <00:03.50>c\n[00:16.00][00:20.00]Chorus\n[offset:500]", false);
        assert!(l.synced);
        let times: Vec<_> = l.lines.iter().map(|x| x.time.unwrap()).collect();
        assert_eq!(times, vec![0.5, 2.5, 15.5, 19.5]);
        assert_eq!(l.lines[1].text, "b c");
        let w = l.lines[1].words.as_ref().unwrap();
        assert_eq!(w.len(), 2);
        assert_eq!(w[0].text, "b ");
        assert_eq!(line_at(&l.lines, 0.2), None);
        assert_eq!(line_at(&l.lines, 16.0), Some(2));
    }

    #[test]
    fn keeps_unsynced_in_editor_mode() {
        let l = parse("one\n[00:02.00]two\nthree", true);
        let v: Vec<_> = l.lines.iter().map(|x| (x.time, x.text.as_str())).collect();
        assert_eq!(v, vec![(None, "one"), (Some(2.0), "two"), (None, "three")]);
        assert_eq!(to_lrc(&l.lines), "one\n[00:02.00]two\nthree\n");
    }

    #[test]
    fn plain_lyrics_keep_stanza_gaps() {
        let l = parse("\nplain a\n\nplain b\n", false);
        assert!(!l.synced);
        assert_eq!(l.lines.len(), 3);
        assert_eq!(l.lines[1].text, "");
    }

    #[test]
    fn lines_take_turns_on_two_rows() {
        let rows = |t: &str| rows_for(&parse(t, false).lines);
        assert_eq!(rows("[00:01]a\n[00:04]b\n[00:07]c"), [Some(0), Some(1), Some(0)]);
        assert_eq!(rows("[00:01]a\n[00:04]b\n[00:07]c\n[00:30]d"), [Some(0), Some(1), Some(0), Some(0)]);
        assert_eq!(rows("[00:01]a\n[00:04]\n[00:06]b"), [Some(0), None, Some(1)]);

        let l = parse("[00:01]a\n[00:04]b\n[00:07]c\n[00:30]d\n[00:33]e", false).lines;
        assert_eq!(on_screen(&l, None, true), [Some(0), Some(1)]);
        assert_eq!(on_screen(&l, Some(1), false), [Some(2), Some(1)]);
        assert_eq!(on_screen(&l, Some(2), false), [Some(2), Some(1)], "d waits for the break");
        assert_eq!(on_screen(&l, Some(2), true), [Some(3), Some(4)]);
        assert_eq!(on_screen(&l, Some(4), false), [Some(3), Some(4)]);
        assert_eq!(on_screen(&l, Some(4), true), [Some(3), Some(4)], "the end");
        assert_eq!(on_screen(&[], None, true), [None, None]);
    }

    #[test]
    fn stamp_format() {
        assert_eq!(format_stamp(83.456), "01:23.46");
        assert_eq!(format_stamp(5.0), "00:05.00");
    }
}
