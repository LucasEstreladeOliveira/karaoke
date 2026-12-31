# Karaoke

Add any song and its lyrics, then sing along. The original vocals are turned way down (you choose how far) and the lyrics fill in on screen as the song goes.

There are two apps that share one song library:

| | What it is | Status |
|---|---|---|
| **`native/`** | Rust desktop app (egui + cpal). Made for **Linux / Omarchy** (Hyprland, PipeWire, follows your Omarchy theme). Also builds and runs on macOS. | Main version |
| **`server/` + `web/`** | Node server plus a browser UI. No install beyond Node. | For testing in any browser |

A separate macOS edition is planned. The Rust app already runs on macOS as it is, so that work is mostly packaging: an `.app` bundle and a menu bar.

## Adding a song: karaoke versions from YouTube (web app)

Click **Add a song**, type the song's name (and the artist if you know it), and press **Find karaoke**.

1. **Which song.** Apple's iTunes catalogue says which song you mean: its real title, artist, album and length. When the name fits several songs (*Evidências*), pick the right one from the chips.
2. **Which video.** [yt-dlp](https://github.com/yt-dlp/yt-dlp) searches YouTube for karaoke versions, and they're ranked by: the word *karaoke* (or *karaokê*, *instrumental*, *playback*…), the song's own words, a length close to the original, known karaoke channels (KaraFun, Sing King, Zoom, Videokê…) and views. Covers, live versions, tutorials and tracks *with guide vocals* drop down. The best one is marked; **Watch** opens any of them on YouTube first.
3. **Add** downloads only the audio, as MP3 (about 30 seconds). There is nothing to separate: a karaoke track has no lead vocal, so the guide-vocal slider is hidden for it.
4. **Lyrics.** Taken from the same song if it's already in your library (keeping your corrections), otherwise from LRCLIB, preferring synced lyrics of the original's length.
5. **Timing.** Those lyrics are timed to the original recording, and karaoke versions are often re-recordings that start earlier or later and run a little faster or slower. So the app compares the karaoke track with the original (your library's copy, or the official audio downloaded for this and deleted afterwards), matching their harmony moment by moment, and moves every timestamp to fit (`server/align.mjs`). Either may start up to 30 s into the other, and the karaoke version may stop early (a chorus left out, an early fade). It only does so when the two clearly match; hover the *Karaoke track* tag to see what was done, e.g. "earlier by 3.7 s, 2.2% faster". The lyrics as they were before are kept in `lyrics.before-align.lrc`.

6. **Whisper timing, from the original.** Lyric sites are often a little off, and a karaoke track has no singer for Whisper to listen to. The original recording does, so in the background the app takes its singer out (your library's Demucs stems if you have the song, otherwise Demucs on the official audio, ~5 minutes), has Whisper time every line and word to that singer (`scripts/sync-lyrics.mjs`), and moves the times onto the karaoke track with the alignment above. This also times lyrics that came without timestamps. The lyric offset goes back to 0, since the times now fit the track; the lyrics before are kept in `lyrics.before-whisper.lrc`. If Whisper recognises fewer than 40% of the lines, the old timing is kept. **Sync to recording** in the lyrics editor runs it again (say, after fixing words), and pasting different lyrics there does too.

The library shows *Downloading NN%*, then *Timing the lyrics…*, then *Karaoke track* with what the background job is doing (*Separating the singer*, *Timing lyrics (Whisper)*, *Finding the melody*); hover *Karaoke track* to see what was done. A song open in the sing view picks up the new lyrics by itself.

**Pitch lane and scoring.** The same job takes the melody from the original's singer and moves it onto the karaoke track. Opening the song to sing puts the job first in line. Once it's there, the pitch lane and pitch scoring work as for any song (it's also used by the Linux app). Until then, or if no original can be found, the lane shows only your own voice and the score is Coverage 65% (singing through each line) and Timing 35% (with Whisper: Words 50%, Coverage 30%, Timing 20%).

**A track that starts late.** Some karaoke videos have a few seconds of silence or a title card before the music. In the sing view, move all the lyrics with **«** / **»** (1 s) and **‹** / **›** (0.1 s), type the offset in the box (below 0 shows the lyrics later), or play to where a line should begin and press **Line starts now** (**N**): the nearest line is moved to that moment and every other line with it. The offset is saved per song.

**Korean songs are shown romanized.** Lyrics in Hangul are shown in Latin letters (Revised Romanization, the way singers pronounce it: 색을 → *saegeul*, 입니다 → *imnida*), on the big lyrics, the pitch lane and the score card. English lines stay as they are. The **한글** button in the sing view switches to Hangul (and **Romanized** back); the choice is remembered. Only the display changes: the saved lyrics, Whisper's word check and the editor keep the Hangul. The Linux app uses a Korean font (Noto Sans CJK or Nanum Gothic) when Hangul is chosen; install one with `sudo pacman -S noto-fonts-cjk`.

Install yt-dlp with `scripts/install-ytdlp.sh` (Homebrew or pacman; YouTube needs a recent yt-dlp, so update it if searches start failing). Adding your own audio files still works: **Or add an audio file**, or drop files on the library. The Linux app plays and scores karaoke tracks added in the web app (they share the library); finding them from the Linux app itself is still to do.

Downloading from YouTube is for your personal use; YouTube's terms don't allow it in general, so it's on you to use it within the rules where you live.

## How the vocals get removed

1. **Studio stems (best).** [Demucs](https://github.com/facebookresearch/demucs) splits each song into an instrumental track and a vocal track once, right after you add it. While singing you hear the instrumental at full level and the original singer as a quiet guide, 3% by default. The percentage on the **Guide vocal** slider is the real level of the voice; ↑ / ↓ change it in 1% steps up to 10%, then 5%. Set it to 0% for no voice at all.
2. **Basic vocal cut (fallback).** For songs that have not been split yet, the app removes the centre of the stereo mix, where lead vocals usually sit. It keeps the bass, the cymbals and anything panned left or right. It is instant but not as clean as stems.

Install Demucs with `scripts/install-demucs.sh` (Arch/Omarchy or macOS). Both apps detect it automatically and split new songs as you add them. The web server also splits, in the background and at low priority, every song that has lyrics, plus any song as soon as it gets lyrics or you open it to sing (that one goes first, and the sing view switches to the clean instrumental by itself, at the next pause if it's playing). About 4–5 minutes a song on an M1 CPU; Demucs on the M1's GPU (`mps`) was twice as slow, so the default is the CPU.

**Lyric timing on new songs.** Every song you add gets its lyrics timed to the singer by Whisper, by itself. For your own audio files that happens as soon as the song has lyrics and Demucs has separated the singer, because line starts are checked against the voice alone. Karaoke tracks use the original recording's singer (above). Without Demucs, Whisper listens to the full mix.

## Hooking up the home theater

```
 computer ──audio L/R out──▶ home theater AUX in ──▶ speakers
                               ▲
              mic 1, mic 2 ────┘   (the amplifier mixes the mics itself)
```

Keep the mics on the home theater. Its amplifier mixes them with zero delay, and the computer only plays the music. If the unit has a separate **mic out** and you want reverb from the app (or future pitch scoring), connect that out to a USB audio interface or line-in. Then in the app:

* Linux app: *Settings → Low-latency audio*, then **Mic** in the sing view.
* Web app: **Mic** in the sing view.

Expect a little delay going through the computer. On PipeWire, `pw-metadata -n settings 0 clock.force-quantum 128` brings it down while you sing.

## The sing screen

Lyrics are laid out like on a karaoke machine: two big outlined lines low on the screen, the upper one to the left and the lower one to the right. They take turns. The line being sung fills with pink, and the other row already shows the line after it. After a solo, three dots count down and the lyrics start again on the upper row. Long lines shrink to fit, then wrap. Both apps look the same here.

![Singing: two lines taking turns over the stage lights](docs/screenshots/sing.jpg)
![The library, as a wall of songs](docs/screenshots/library.jpg)

## Scoring

Open **Mic & score** in the sing view and pick your setup:

* **Home theater.** The mics plug into the home theater, so you hear yourself through its amplifier with no delay. Connect its *mic out* to the computer (a USB audio interface) and choose that input. The computer only listens.
* **Home theater, mixed output.** (Web app only.) For a home theater whose only output has the music and the mics together. Connect its line, REC or headphone output to the computer, never the speaker terminals. The app knows the music it plays, so it takes it out and scores what is left ([below](#scoring-from-a-mixed-output)).
* **This computer.** No home theater: a USB mic straight into the computer, with music on its speakers or headphones. In the browser, echo cancellation keeps the music out of the mic; in the Linux app, headphones work best. You can also turn on *Hear my voice through the speakers* (with echo).

| Part | Weight | How it's measured |
|---|---|---|
| Pitch | 65% | Several times a second your note is compared with the original singer's. Within half a semitone gets full credit, fading to none at one semitone. Any octave counts. |
| Timing | 20% | Starting each phrase within 0.15 s of the original gets full credit, fading to none at 0.4 s. |
| Coverage | 15% | How much of the sung part you actually sang. |

**Words (with Whisper installed).** Each line you sing is recorded from the mic and sent to Whisper on this computer (`whisper-server`, started on first use and stopped after 10 idle minutes), which says what words it heard. They're compared with the lyric line, forgiving accents and near misses. Words then count for 20% (Pitch 50%, Timing 15%, Coverage 15%), once at least 40% of the lines have been checked. Each line takes Whisper a few seconds; if it falls behind, lines are skipped rather than delaying the score. Turn it off with *Check the words I sing* in Mic & score. With the *This computer* setup, echo cancellation keeps the singer on the speakers out of the mic. With the home theater, keep the guide vocal low, or its words could count for you.

Pauses never count, and parts you skip aren't held against you. Only the melody inside the lyric lines is scored, so intros, solos and beats between lines never count against you.

Pick a difficulty in **Mic & score**. The note bars in the pitch lane get thinner on harder levels, showing how close you must sing:

| Level | Spot on within | Phrase starts within | Notes |
|---|---|---|---|
| Easy | 2 semitones | 0.4 s | For people who don't sing: any key counts, and most of the score is joining in (below) |
| Medium | ½ semitone | 0.15 s | |
| Hard | ⅓ semitone | 0.1 s | |
| Expert | ⅙ semitone | 0.06 s | Pitch-perfect |

**Easy is about joining in.** Coverage is 70% of the score, Pitch 20% and Timing 10%. Singing 80% of the melody counts as all of it, so breaths cost nothing. Singing every line gets a good grade even when it's out of tune; being near the notes and roughly on time makes it perfect. (With Whisper: Coverage 60%, Pitch 15%, Words 15%, Timing 10%. Without a melody: Coverage 85%, Timing 15%.) Because Coverage only asks if you're singing, use headphones or keep the music low, so that the mic doesn't hear the song and count it as you.

While you sing, each lyric line gets a rating (Perfect, Great, Good, Miss), but the score stays secret until the end. Then comes the reveal: a drumroll, the three parts filling up, the number spinning to a stop, your grade (S ≥ 90, A ≥ 80, B ≥ 65, C ≥ 50, D) and confetti for the best results. Click or press any key to skip it. The best score (and its level) shows in the library. Raise *Delay correction* if your dots in the pitch lane trail the notes.

### Scoring from a mixed output

With *Home theater, mixed output*, an adaptive filter learns how the music changes on its way through the home theater (delay, volume, tone, each stereo channel) and subtracts it from the input, guide vocal included. Pitch, coverage, timing and the word check then hear only the voice (`web/js/cancel.js`).

1. Pick the setup and the input in **Mic & score**, and press **Check the music removal** with nobody singing. It plays 6 seconds of noise and says how much can be taken out.
2. Sing. The filter keeps adjusting during the song, and the panel says if too much music is still getting through. Nothing is scored for the first 3 seconds or so if the delay isn't known yet.

* The delay is measured, so there is no *Delay correction* to set.
* Turn off surround modes, karaoke effects and automatic volume: they change the music in ways that can't be subtracted. Fixed bass and treble are fine.
* If you can, use one USB audio interface for both the music out and the mixed signal in. Two devices have slightly different clocks, and the music is then taken out less well.
* Both mics come mixed together, so there are no duets.

### Duets: two mics, two scores

Two people sing one song, each with their own lines, pitch lane and score.

1. **Plug in two mics.** Either both into one USB audio interface (the first singer on the **left** channel, input 1, and the second on the **right**, input 2), or as two separate inputs, such as two USB mics. With a home theater, its *mic out* carries both voices mixed, so for a duet connect the mics (or a separate output per mic) to the interface instead.
2. **Turn on *Duet: two mics, two scores*** in **Mic & score** and choose the second mic: *Same input: left and right channel*, or another input. The two meters show which mic is which.
3. **Name both singers.** In the web app the second one gets a **🎤 name** button too (or **Shift+S**). In the Linux app, type the two names next to the meters.

Each lyric line has its singer's colour and name: pink for the first, blue for the second, green for both. Each singer has a pitch lane, and gets ratings and a score only for their own lines and the shared ones, so staying silent while the other sings costs nothing. Both scores are revealed side by side. The web app saves them under each name (marked *duet* on the song's top 5); the Linux app has no singer list, so the song keeps the higher of the two.

**Who sings what** is set in the lyrics editor: click a line's mark, or press **1**, **2** or **3** (both) for the highlighted line. **Quick split** shares out the whole song: verses take turns, everyone sings the chorus. Songs without marks use the same split. The marks are kept in the song's `meta.json` (`"duet": "AABB++"`, one letter per sung line), so `lyrics.lrc` stays a standard LRC file, and both apps read the same marks.

With only one mic plugged in, or if the second one is unplugged, duets turn off with a short note and the song is scored for one singer. With two mics on one input, the browser's echo cancellation is off, so in the *This computer* setup use headphones or keep the music low. In the Linux app that setup always needs headphones or low music. Duets need timed lyrics.

![A duet: each line in its singer's colour, and a pitch lane each](docs/screenshots/duet.jpg)
![Both scores revealed side by side](docs/screenshots/duet-reveal.gif)

The reference melody is read from the separated vocal track and cached in the song's `melody.json`.

### Singers and high scores (web app)

Scores are kept per singer, so they mean something across a night and across parties.

1. **Who's singing?** With the mic and scoring on, opening a song asks who sings it: tap a name, or type a **New singer**. Picking someone starts the song. The last singer is remembered, so **Keep Ana** (or Enter) is enough when the same person sings again. Change it any time with the **🎤 name** button at the top, or **S**.
2. **Every finished performance is saved** to `scores.json` in the library: singer, song, date, difficulty, the total and its parts (pitch, timing, coverage, and words when Whisper checked them).
3. **The score reveal shows the song's top 5** at that difficulty, with this performance highlighted (or its place, like *#7*, below the five). Beating the song's record (the old #1) gets a **🏆 New record!** moment with a fanfare and extra confetti; otherwise it says if it's a first, a personal best, or what the record is.
4. **Singer pages:** **Singers** in the library lists everyone; tap a name (there, or on the reveal's top 5) for their best scores and their place on each song's board, the songs they've sung, and their average by difficulty. Singers can be renamed (a typo merges into the right name) or deleted with their scores.
5. **With the party queue,** a song started from the queue is sung by the guest who added it: their name is used, with no question.

Boards are per difficulty: a Hard score never competes with an Easy one. Names match whatever their case or accents (*Zé* and *ze* are the same singer). Songs sung with no singer picked are saved as *Guest*.

![The score reveal with the song's top 5](docs/screenshots/score-reveal-top5.jpg)
![A singer page](docs/screenshots/singer-page.jpg)

### Without Demucs

Demucs gives clean stems and exact scoring. Without it:

* **Web app:** when a song loads, the browser separates the vocals itself (a few seconds). It looks at each frequency and moment for sound that sits in the centre of the stereo mix, in the voice range, and is sustained like singing rather than short like a drum hit. That removes much more of the voice than a simple filter, and gives a usable melody, though echo and backing vocals can remain. Scores are approximate.
* **Linux app:** a live centre-cut filter lowers the vocals, and the melody is guessed from the full mix, so scores are rough. The Omarchy installer sets up Demucs.

## Syncing lyrics automatically

Lyrics from LRCLIB are often timed for a different release of the song. `scripts/sync-lyrics.mjs` re-times them against your recording:

```sh
scripts/install-whisper.sh                 # once: whisper.cpp + speech model (~574 MB)
npm run sync -- "capim"                    # a library song, by title or id
npm run sync -- "capim" --lang pt --dry-run   # preview without saving
node scripts/sync-lyrics.mjs --audio song.mp3 --lyrics song.lrc --out synced.lrc
```

1. **Vocals.** It uses the Demucs vocal stem when the song has one; otherwise it separates the vocals itself.
2. **Words.** Whisper transcribes the singing with a time for every word, using the lyrics as a hint.
3. **Matching.** The lyric text is lined up with what Whisper heard, tolerating mishearings, missing words, ad-libs and repeated choruses. Lines get the time of their first sung word, and every word gets its own time, so the highlight follows each word.
4. **Waveform.** Each line start is snapped onto the moment the voice comes in.
5. Lines Whisper missed keep their old timing, moved along with their neighbours, or are spread between them.

Whisper's word times come from DTW (aligning each word to the audio through the model's attention), which is precise to about a tenth of a second; its plain timestamps can drift by seconds on music. A 4-minute song takes a few minutes on an M1.

**In the app it happens by itself:** when you add lyrics to a song (or swap them for different ones), the server syncs them to the recording in the background, and the library shows "Syncing lyrics…". The sing view and the editor pick up the new timing when it's done. Timing tweaks and small corrections don't start a new sync, and if you edit the lyrics while it runs, your version wins. The lyrics editor also has a **Sync to recording** button for songs that already had lyrics. The previous version is kept as `lyrics.before-autosync.lrc`.

Without Whisper (`--no-whisper`, or when it isn't installed), lyrics that already have timestamps are fitted to the vocal onsets: the overall shift and tempo first, then small per-line corrections. This only fixes small errors and can be fooled by a lead instrument, so check the result. The previous lyrics are always kept as `lyrics.backup-<date>.lrc` in the song's folder.

## Example: "Break of Dawn" (Michael Jackson)

Songs and lyrics are not bundled. Use your own copy of the track.

1. Name the file `Michael Jackson - Break of Dawn.mp3` and drop it on the library, or use **Add songs**. Title and artist fill themselves in from the filename.
2. If Demucs is installed, the song shows *Separating NN%* and then *Studio stems* (about 1–5 minutes on a CPU). Until then the voice is only reduced in the browser and some of it can still be heard.
3. Click **Lyrics**. Because the song has no lyrics yet, *Find lyrics online* opens already searching for "Michael Jackson Break of Dawn". Pick a result marked **timed** whose length matches your file. The album version is about 5:30, and results are sorted with the closest match first. Click **Use**, then **Save**.
4. Click **Sing**. Press **F** for full screen on the TV. If the lyrics run a little ahead of or behind the singer, nudge them with **[** / **]** (0.1 s) or **{** / **}** (1 s), type the offset, or press **N** (*Line starts now*) when a line should begin. The offset is saved per song.

If no timed version matches your file, paste plain lyrics instead. In the editor, press **Space** to play and **Enter** at the start of each line to time it. **Backspace** undoes the last tap.

## Songs from a CD (Linux app)

Click **From CD** in the library to rip tracks straight from the disc in the drive. On Linux this uses `cdparanoia`, which the Omarchy installer adds; on macOS it reads the AIFF files the system shows for an audio CD. You can also drop the `.cda` files Windows shows for a CD: a `.cda` is only a pointer to a track, so the app rips that track from the disc, after checking that the disc in the drive matches. AIFF files are converted to WAV on import. From a terminal: `karaoke --import FILE...`.

## Linux (Omarchy)

```sh
git clone <this repo> && cd Karaoke
./native/omarchy/install.sh          # builds with the native PipeWire backend
```

This installs build dependencies with pacman, builds a release binary to `~/.local/bin/karaoke`, adds a launcher entry (Super + Space → "Karaoke", plus a "full screen on the TV" action) and offers to install Demucs. It does not change your Hyprland config. The window class is `karaoke`, and `karaoke --fullscreen` starts straight in full screen.

Colours come from the active Omarchy theme (`~/.config/omarchy/current/theme`), so the app follows `omarchy-theme-next`: the sung lyrics take the theme's magenta (deepened if it is too pale to stand out) and the spotlights its accent. The stage itself stays dark, also with a light theme. Without Omarchy, it uses the colours of the web app. The lettering is built in (M PLUS Rounded 1c).

## Web version (try it on any machine)

```sh
node server/server.js        # needs Node 20+, no npm install
open http://localhost:7777
```

## Run the Rust app on macOS (development)

```sh
cd native && cargo run --release
```

## Where things are stored

One library, shared by both apps:

* Linux: `~/.local/share/karaoke/library/` (settings in `~/.config/karaoke/`)
* macOS: `~/Library/Application Support/Karaoke/library/`

Each song is a folder with `meta.json`, `original.*`, `instrumental.mp3`, `vocals.mp3` and `lyrics.lrc` (standard LRC, so you can drop in `.lrc` files from elsewhere). Override the location with `KARAOKE_LIBRARY`.

Environment knobs: `KARAOKE_DEMUCS` (path to the binary), `KARAOKE_DEMUCS_MODEL` (default `htdemucs`; `htdemucs_ft` is cleaner and four times slower), `KARAOKE_DEMUCS_DEVICE` (`cpu`, `cuda`, `mps`), `KARAOKE_PORT` (web, default 7777).

## Keys while singing

| Key | Action |
|---|---|
| Space | Play / pause |
| ← / → | Back / forward 5 s |
| ↑ / ↓ | Guide vocal louder / quieter |
| [ / ] | Lyrics 0.1 s earlier / later |
| { / } | Lyrics 1 s earlier / later |
| N | The nearest lyric line starts now (moves all the lyrics) |
| S | Change who's singing |
| F | Full screen |
| Esc | Back to the library |

## Party queue: guests add songs from their phones (web app)

So nobody has to take over the computer between songs.

1. In the library, click **Party**, then **Turn on party mode**. A QR code and an address (like `http://192.168.1.20:7778`) appear.
2. Guests on the same Wi-Fi scan the code (or type the address), type their name once, and tap **Add** next to a song. They see the queue and their place in it ("You're #3"), and can **Take back** their own songs. Up to 3 songs per phone can wait at a time. Only songs ready to sing are offered (with lyrics, and downloaded if they're karaoke tracks).
3. **Not in the library?** Guests can find any song on YouTube exactly as the library's **Add a song** does: type the name, **Find karaoke**, pick the right song if several share the name, then **Add** a video (with **Best match**, **Watch** and the same ranking). The karaoke track is downloaded to this computer, gets its lyrics, Whisper timing and melody as usual, and is queued under the guest's name right away, showing *Downloading NN%* until it can be sung. Songs that aren't ready yet are passed over: the next ready song plays first. Typing a song that isn't in the library shows a **Find “…” on YouTube** button. (Limits, so a party can't swamp the computer: 15 searches a minute per phone, 2 searches at once, 5 guest downloads at once.)
4. The library shows **Up next** with **Sing now**. In the party panel the host can move songs up or down, remove them, or start any of them.
5. When a song ends, the sing view shows **Next: song · name** with a countdown (20 s while a score is revealed, 10 s otherwise), then opens and plays it. **Sing now** skips the wait, **Skip** takes the song off the queue, and **Wait** stops the countdown. With party mode on, the QR code shows there too, so new guests can join between songs.

The queue is saved to `<library>/.party.json`, so it survives a restart, and party mode turns itself back on.

**Who can do what.** The app itself still only listens on this computer. Party mode opens a second, small server on the network (port 7778, or `KARAOKE_PARTY_PORT`) that serves only the guest page, the song list with covers, the queue, and the karaoke search. Guests can add songs (from the library or YouTube) and take back their own, and that's all: there is no way from a phone to delete songs, edit lyrics, play anything or change settings. Turning party mode off closes it. The first time, macOS may ask whether Node can accept incoming connections: allow it, or phones can't connect. On Linux, open the port in the firewall if one is on (`sudo ufw allow 7778/tcp`).

The Linux app doesn't show the queue yet; run the web app for parties.

## Ideas for later

* Key change (pitch shift without changing tempo), via Rubber Band.
* Automatic lyric timing from the separated vocal track (WhisperX forced alignment).
* macOS `.app` bundle.

## Duplicates

Adding a song that is already in the library (the same audio file, or the same title and artist) is refused with a note saying where it is. When the server or the Linux app starts, duplicates that got in some other way are merged: the copy with lyrics, stems and scores is kept (with the best score of all copies), and the others are moved to `<library>/.trash`, from where they can be restored by moving the folder back.

## Song details and covers

Each song's album, year, genre, track number and cover come from the file's own tags first. Whatever they lack is looked up online, using only the title and artist: Apple's iTunes Search API, then MusicBrainz with the Cover Art Archive. This happens in the background for new songs, and again when a song's title or artist is changed. Covers are saved as `cover.jpg` next to the song. The library shows covers, album and year, and can be searched by title, artist, album, genre or year (accents don't matter). The artist buttons show one artist's songs in album order. The sing view shows the cover in its title card, in the top bar, and blurred in the background.

The lyric sync shows its progress (percentage and time left) in the library, the editor and the sing view.
