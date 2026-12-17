#!/usr/bin/env bash
# Install whisper.cpp and a speech model for automatic lyric syncing (scripts/sync-lyrics.mjs).
#
#   scripts/install-whisper.sh            whisper.cpp + large-v3-turbo (q5_0, ~574 MB): best for singing
#   MODEL=small scripts/install-whisper.sh   a smaller, faster, less accurate model (~488 MB)
#
# macOS: Homebrew (uses the GPU through Metal). Arch / Omarchy: the AUR package if an AUR helper
# is present, otherwise built from source into ~/.local (Vulkan GPU support when available).
set -euo pipefail

MODEL="${MODEL:-large-v3-turbo-q5_0}"
URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${MODEL}.bin"

if [[ "$(uname)" == "Darwin" ]]; then
  MODELS="${KARAOKE_WHISPER_MODELS:-$HOME/Library/Application Support/Karaoke/models}"
else
  MODELS="${KARAOKE_WHISPER_MODELS:-${XDG_DATA_HOME:-$HOME/.local/share}/karaoke/models}"
fi

have() { command -v "$1" >/dev/null 2>&1; }
find_bin() { for b in whisper-cli whisper-cpp whisper.cpp; do have "$b" && { command -v "$b"; return 0; }; done; return 1; }

if bin="$(find_bin)"; then
  echo "whisper.cpp already installed: $bin"
elif [[ "$(uname)" == "Darwin" ]]; then
  have brew || { echo "Install Homebrew first: https://brew.sh"; exit 1; }
  brew install whisper-cpp
elif have yay || have paru; then
  helper="$(have yay && echo yay || echo paru)"
  "$helper" -S --needed whisper.cpp
else
  echo "Building whisper.cpp from source into ~/.local …"
  have cmake && have git && have g++ || sudo pacman -S --needed --noconfirm cmake git base-devel
  src="${XDG_CACHE_HOME:-$HOME/.cache}/karaoke/whisper.cpp"
  rm -rf "$src" && git clone --depth 1 https://github.com/ggml-org/whisper.cpp "$src"
  flags=()
  if pacman -Qq vulkan-headers shaderc >/dev/null 2>&1; then flags+=(-DGGML_VULKAN=1); fi
  # The rpath lets whisper-cli find libwhisper/libggml in ~/.local/lib, which isn't on the loader path.
  cmake -S "$src" -B "$src/build" -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$HOME/.local" \
    -DCMAKE_INSTALL_RPATH="$HOME/.local/lib" "${flags[@]}"
  cmake --build "$src/build" -j"$(nproc)"
  cmake --install "$src/build"
  echo "Installed to ~/.local/bin (make sure it is on your PATH)"
fi

mkdir -p "$MODELS"
file="$MODELS/ggml-${MODEL}.bin"
if [[ -s "$file" ]]; then
  echo "Model already downloaded: $file"
else
  echo "Downloading the ${MODEL} model to $file …"
  curl -fL --progress-bar -o "$file.part" "$URL"
  mv "$file.part" "$file"
fi
echo "Ready. Sync a song with: node scripts/sync-lyrics.mjs \"song title\""
