#!/usr/bin/env bash
# make bootstrap (WSL, Linux, macOS, CI). Installs every tool this project needs, pinned, per-user.
# Official sources only: Homebrew, the fnm GitHub release, the npm registry. Never `curl | bash`.
set -euo pipefail
NODE_VERSION="$(cat .node-version)"
PNPM_VERSION="$(node -p "require('./package.json').packageManager.split('@')[1]" 2>/dev/null || echo 12.25.1)"
FNM_VERSION="1.39.0"
BIN="$HOME/.local/bin"
mkdir -p "$BIN"
export PATH="$BIN:$PATH"

echo "Charge Success Platform: bootstrap ($(uname -s))"

if ! command -v fnm >/dev/null; then
  if [[ "$(uname -s)" == "Darwin" ]]; then
    brew install fnm
  else
    tmp="$(mktemp -d)"
    curl -fsSL -o "$tmp/fnm.zip" "https://github.com/Schniz/fnm/releases/download/v${FNM_VERSION}/fnm-linux.zip"
    unzip -q "$tmp/fnm.zip" -d "$BIN" && chmod +x "$BIN/fnm" && rm -rf "$tmp"
  fi
fi
eval "$(fnm env --shell bash)"
fnm install "$NODE_VERSION"
fnm use "$NODE_VERSION"

# Corepack is not bundled with Node 25+: pin pnpm through npm with install scripts off.
npm install --global --ignore-scripts "pnpm@${PNPM_VERSION}"

command -v make >/dev/null || echo "warning: GNU Make is missing (apt install make / xcode-select --install)"
command -v docker >/dev/null || echo "warning: Docker is missing: install Docker Engine or Docker Desktop"

pnpm install --frozen-lockfile
node scripts/doctor.mjs
