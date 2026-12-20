#!/usr/bin/env bash
# Installs yt-dlp (finds karaoke versions on YouTube and downloads their audio) and ffmpeg
# (converts the audio to MP3). Works on Arch/Omarchy and macOS.
set -euo pipefail

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }

if command -v pacman >/dev/null; then
  say "Installing yt-dlp, ffmpeg and deno with pacman"
  sudo pacman -S --needed --noconfirm yt-dlp ffmpeg deno
elif command -v brew >/dev/null; then
  say "Installing yt-dlp and ffmpeg with Homebrew"
  brew install yt-dlp ffmpeg
else
  echo "Please install yt-dlp and ffmpeg, then run this again." >&2
  exit 1
fi

say "yt-dlp $(yt-dlp --version) is ready"
echo "YouTube changes often: if searches or downloads start failing, update yt-dlp"
echo "(brew upgrade yt-dlp, or sudo pacman -Syu yt-dlp)."
