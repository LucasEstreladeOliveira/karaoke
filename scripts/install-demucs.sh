#!/usr/bin/env bash
# Installs Demucs (vocal separation) as an isolated command-line tool, using uv.
# Works on Arch/Omarchy and macOS. Both the Linux app and the web server find it automatically.
set -euo pipefail

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }

need() {
  local cmd=$1 pkg=${2:-$1}
  command -v "$cmd" >/dev/null && return
  if command -v pacman >/dev/null; then
    say "Installing $pkg with pacman"
    sudo pacman -S --needed --noconfirm "$pkg"
  elif command -v brew >/dev/null; then
    say "Installing $pkg with Homebrew"
    brew install "$pkg"
  else
    echo "Please install $pkg, then run this again." >&2
    exit 1
  fi
}

need uv
need ffmpeg

# Demucs 4.0.1 breaks with torchaudio 2.9+ (saving moved to torchcodec), so pin below it.
# numpy is listed explicitly: Demucs imports it but the CPU PyTorch index doesn't pull it in.
args=(tool install --force --python 3.11 demucs
      --with "torch>=2.1,<2.9" --with "torchaudio>=2.1,<2.9" --with numpy)

if [[ "$(uname)" == "Linux" ]] && ! command -v nvidia-smi >/dev/null; then
  # No NVIDIA GPU: the CPU build of PyTorch is ~200 MB instead of ~2.5 GB.
  say "No NVIDIA GPU found: using the CPU build of PyTorch"
  args+=(--index https://download.pytorch.org/whl/cpu --index-strategy unsafe-best-match)
fi

say "Installing Demucs (this downloads PyTorch, a few hundred MB)"
uv "${args[@]}"

bin="$(uv tool dir --bin 2>/dev/null || echo "$HOME/.local/bin")/demucs"
if "$bin" --help >/dev/null 2>&1; then
  say "Demucs is ready: $bin"
  echo "The model (~80 MB) downloads the first time a song is separated."
  echo "A 4-minute song takes about 1-3 minutes on a modern CPU."
else
  echo "Demucs installed but did not start. Try: $bin --help" >&2
  exit 1
fi
