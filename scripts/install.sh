#!/usr/bin/env bash
# Everything a machine needs, then the workbench — for someone who has none of it.
#
# `quickstart.sh` assumes Node and a Python (or uv) are already installed and
# tells you what to go and get when they are not. This is the step before it,
# for a friend's laptop: whatever is missing is fetched into `.tools/` inside
# this folder — a private Node, a private uv (which brings its own Python) —
# with no sudo, no Homebrew, and nothing written to shell profiles. Delete the
# folder and it is all gone.
#
# Node's download is checked against the SHA-256 that nodejs.org publishes;
# uv comes from its own official installer, told to install into `.tools/uv`
# rather than anywhere on the system.
#
# Then it hands over to quickstart.sh, so every flag of that works here too.
set -euo pipefail

cd "$(dirname "$0")/.."
REPO="$(pwd -P)"
TOOLS="$REPO/.tools"
NODE_VERSION="v22.17.1"

export PATH="$TOOLS/node/bin:$TOOLS/uv:$HOME/.local/bin:$PATH"
# And the Python uv fetches lives here too, so deleting the folder removes it.
export UV_PYTHON_INSTALL_DIR="${UV_PYTHON_INSTALL_DIR:-$TOOLS/python}"

say()  { printf '\033[1;36m  →\033[0m %s\n' "$1"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }
fail() { printf '\n  \033[31m✗\033[0m %s\n\n' "$1" >&2; exit 1; }

command -v curl >/dev/null 2>&1 || fail "curl is needed to download the tools, and it is not on this machine."

# --- Node ----------------------------------------------------------------------
if command -v npm >/dev/null 2>&1; then
  ok "Node $(node --version)"
else
  case "$(uname -s)" in
    Darwin) os=darwin; ext=tar.gz ;;
    Linux)  os=linux;  ext=tar.xz ;;
    *) fail "This installer is for macOS and Linux. On Windows, see TESTERS.md (Docker)." ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64)  arch=x64 ;;
    *) fail "No Node build for this processor ($(uname -m)). Install Node from https://nodejs.org and run this again." ;;
  esac
  name="node-$NODE_VERSION-$os-$arch"
  base="https://nodejs.org/dist/$NODE_VERSION"
  say "downloading Node $NODE_VERSION (about 50 MB, into this folder only)"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fL --progress-bar "$base/$name.$ext" -o "$tmp/$name.$ext"
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  want="$(grep " $name.$ext\$" "$tmp/SHASUMS256.txt" | cut -d' ' -f1)"
  if command -v shasum >/dev/null 2>&1; then got="$(shasum -a 256 "$tmp/$name.$ext" | cut -d' ' -f1)"
  else got="$(sha256sum "$tmp/$name.$ext" | cut -d' ' -f1)"; fi
  [ -n "$want" ] && [ "$want" = "$got" ] || fail "The Node download did not match its published checksum. Nothing was installed; try again."
  mkdir -p "$TOOLS"
  rm -rf "$TOOLS/node"
  tar -xf "$tmp/$name.$ext" -C "$tmp"
  mv "$tmp/$name" "$TOOLS/node"
  ok "Node $(node --version)"
fi

# --- Python, by way of uv -------------------------------------------------------
# uv fetches the Python it is asked for, so a machine with only Apple's 3.9 (or
# none) still ends up with 3.12, and never touches the system one.
if command -v uv >/dev/null 2>&1; then
  ok "uv $(uv --version | cut -d' ' -f2)"
else
  say "downloading uv, which brings its own Python (into this folder only)"
  curl -LsSf https://astral.sh/uv/install.sh | env UV_UNMANAGED_INSTALL="$TOOLS/uv" sh >/dev/null
  command -v uv >/dev/null 2>&1 || fail "uv did not install. Check the connection and run this again."
  ok "uv $(uv --version | cut -d' ' -f2)"
fi

echo
exec "$REPO/scripts/quickstart.sh" "$@"
