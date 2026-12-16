# Karaoke

Add any song and its lyrics, then sing along. The original vocals are turned way down (you choose how far) and the lyrics fill in on screen as the song goes.

There are two apps that share one song library:

| | What it is | Status |
|---|---|---|
| **`native/`** | Rust desktop app (egui + cpal). Made for **Linux / Omarchy** (Hyprland, PipeWire, follows your Omarchy theme). Also builds and runs on macOS. | Main version |
| **`server/` + `web/`** | Node server plus a browser UI. No install beyond Node. | For testing in any browser |

A separate macOS edition is planned. The Rust app already runs on macOS as it is, so that work is mostly packaging: an `.app` bundle and a menu bar.

## How the vocals get removed

1. **Studio stems (best).** [Demucs](https://github.com/facebookresearch/demucs) splits each song into an instrumental track and a vocal track once, right after you add it. While singing you hear the instrumental at full level and the original singer as a quiet guide, 10% by default. Use the **Guide vocal** slider (or ↑ / ↓) to change it.
2. **Basic vocal cut (fallback).** For songs that have not been split yet, the app removes the centre of the stereo mix, where lead vocals usually sit. It keeps the bass, the cymbals and anything panned left or right. It is instant but not as clean as stems.

Install Demucs with `scripts/install-demucs.sh` (Arch/Omarchy or macOS). Both apps detect it automatically and split new songs as you add them.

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

## Example: "Break of Dawn" (Michael Jackson)

Songs and lyrics are not bundled. Use your own copy of the track.

1. Name the file `Michael Jackson - Break of Dawn.mp3` and drop it on the library, or use **Add songs**. Title and artist fill themselves in from the filename.
2. If Demucs is installed, the song shows *Separating NN%* and then *Studio stems* (about 1–3 minutes on a CPU). Until then it plays with the basic vocal cut.
3. Click **Lyrics**. Because the song has no lyrics yet, *Find lyrics online* opens already searching for "Michael Jackson Break of Dawn". Pick a result marked **timed** whose length matches your file. The album version is about 5:30, and results are sorted with the closest match first. Click **Use**, then **Save**.
4. Click **Sing**. Press **F** for full screen on the TV. If the lyrics run a little ahead of or behind the singer, nudge them with **[** / **]**. The offset is saved per song.

If no timed version matches your file, paste plain lyrics instead. In the editor, press **Space** to play and **Enter** at the start of each line to time it. **Backspace** undoes the last tap.

## Songs from a CD (Linux app)

Click **From CD** in the library to rip tracks straight from the disc in the drive. On Linux this uses `cdparanoia`, which the Omarchy installer adds; on macOS it reads the AIFF files the system shows for an audio CD. You can also drop the `.cda` files Windows shows for a CD: a `.cda` is only a pointer to a track, so the app rips that track from the disc, after checking that the disc in the drive matches. AIFF files are converted to WAV on import. From a terminal: `karaoke --import FILE...`.

## Linux (Omarchy)

```sh
git clone <this repo> && cd Karaoke
./native/omarchy/install.sh          # builds with the native PipeWire backend
```

This installs build dependencies with pacman, builds a release binary to `~/.local/bin/karaoke`, adds a launcher entry (Super + Space → "Karaoke", plus a "full screen on the TV" action) and offers to install Demucs. It does not change your Hyprland config. The window class is `karaoke`, and `karaoke --fullscreen` starts straight in full screen.

Colours come from the active Omarchy theme (`~/.config/omarchy/current/theme`), so the app follows `omarchy-theme-next`.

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
| [ / ] | Lyrics earlier / later |
| F | Full screen |
| Esc | Back to the library |

## Ideas for later

* Key change (pitch shift without changing tempo), via Rubber Band.
* Automatic lyric timing from the separated vocal track (WhisperX forced alignment).
* A queue, and adding songs from a phone on the same Wi-Fi.
* Pitch scoring from the mic.
* macOS `.app` bundle.
