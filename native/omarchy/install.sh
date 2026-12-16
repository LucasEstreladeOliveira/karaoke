#!/usr/bin/env bash
# Build and install Karaoke on Omarchy (Arch + Hyprland).
#   ./native/omarchy/install.sh            build with the native PipeWire backend
#   ./native/omarchy/install.sh --no-pipewire
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
crate="$(cd "$here/.." && pwd)"
repo="$(cd "$crate/.." && pwd)"
say() { printf '\033[1m==> %s\033[0m\n' "$*"; }

if ! command -v pacman >/dev/null; then
  echo "This installer is for Arch-based systems such as Omarchy." >&2
  exit 1
fi

features=(--features pipewire)
[[ "${1:-}" == "--no-pipewire" ]] && features=()

say "Installing build dependencies"
pkgs=(clang pkgconf pipewire libxkbcommon wayland mesa cdparanoia)
command -v cargo >/dev/null || pkgs+=(rust)
sudo pacman -S --needed --noconfirm "${pkgs[@]}"

say "Building (release)"
cd "$crate"
if ! cargo build --release "${features[@]}"; then
  if [[ ${#features[@]} -gt 0 ]]; then
    say "PipeWire backend failed to build; falling back to ALSA (works through pipewire-alsa)"
    cargo build --release
  else
    exit 1
  fi
fi

say "Installing to ~/.local"
install -Dm755 "$crate/target/release/karaoke" "$HOME/.local/bin/karaoke"
install -Dm644 "$here/karaoke.desktop" "$HOME/.local/share/applications/karaoke.desktop"
install -Dm644 "$here/karaoke.svg" "$HOME/.local/share/icons/hicolor/scalable/apps/karaoke.svg"
update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true

if ! command -v demucs >/dev/null && [[ ! -x "$HOME/.local/bin/demucs" ]]; then
  read -rp "Install Demucs for clean vocal separation (downloads a few hundred MB)? [y/N] " yn
  [[ "$yn" =~ ^[Yy]$ ]] && "$repo/scripts/install-demucs.sh"
fi

cat <<MSG

Karaoke is installed. Open it from the app launcher (Super + Space, type "Karaoke"),
or run: karaoke --fullscreen

Optional extras for ~/.config/hypr/ (not changed by this script):
  bindings.conf   bindd = SUPER SHIFT, K, Karaoke, exec, karaoke
  The window's class is "karaoke" if you want your own window rules for it.

Mic through the computer: turn on "Low-latency audio" in Settings, and lower the
PipeWire quantum while singing:   pw-metadata -n settings 0 clock.force-quantum 128
Reset it afterwards with:         pw-metadata -n settings 0 clock.force-quantum 0
MSG
