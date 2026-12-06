#!/usr/bin/env bash
# One command, one desktop: a fresh clone to a workbench you are looking at.
#
# `make setup && make serve` already does this in two steps, and this script is
# not a replacement for them — it is the path for the machine that has never
# run either. It checks what is missing before it starts, does only the work
# that is actually out of date, and opens the window when the server answers.
#
# The single-process shape is the deliberate part. `make dev` runs two servers
# because editing the frontend wants Vite's reload; a desktop that is *using*
# the workbench wants one port, one origin, one thing to stop. So this builds
# the bundle and serves everything from :8420, the same way the Mac app does.
#
# Everything it creates is inside the checkout (.venv, node_modules,
# frontend/dist) or in ~/.research-workbench. Running it twice is safe, and
# running it against an already-running workbench just raises the window.
set -euo pipefail

cd "$(dirname "$0")/.."
REPO="$(pwd -P)"

# Tools that scripts/install.sh put inside this folder, and uv's usual home.
# Said here as well as there because the Mac app starts this script directly,
# from the Finder, with almost no PATH of its own.
export PATH="$REPO/.tools/node/bin:$REPO/.tools/uv:$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
# A uv installed with conda or elsewhere is not on that PATH either: the
# login shell knows where it is.
if ! command -v uv >/dev/null 2>&1; then
  UV_AT="$("${SHELL:-/bin/zsh}" -lic 'command -v uv' 2>/dev/null | tail -n 1)"
  [ -x "$UV_AT" ] && export PATH="$(dirname "$UV_AT"):$PATH"
fi

PORT="${PORT:-8420}"
DETACH=0
OPEN=1
REBUILD=0

while [ $# -gt 0 ]; do
  case "$1" in
    --detach|-d)  DETACH=1 ;;
    --no-open)    OPEN=0 ;;
    --rebuild)    REBUILD=1 ;;
    --port)       PORT="$2"; shift ;;
    -h|--help)
      awk 'NR>1 && /^#/ {sub(/^# ?/, ""); print; next} NR>1 {exit}' "$0"
      echo
      echo "usage: scripts/quickstart.sh [--detach] [--no-open] [--rebuild] [--port N]"
      echo
      echo "  --detach    leave the server running after this exits; stop it with 'make stop'"
      echo "  --no-open   start it, open nothing"
      echo "  --rebuild   rebuild the frontend bundle even if it looks current"
      exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

URL="http://127.0.0.1:$PORT"
PY="$REPO/.venv/bin/python"

# `make stop` reads PORT from the environment, so a non-default port has to be
# carried into the advice or the advice is wrong.
STOP="make stop"
[ "$PORT" = "8420" ] || STOP="PORT=$PORT make stop"

bold() { printf '\033[1m%s\033[0m\n' "$1"; }
dim()  { printf '\033[2m%s\033[0m\n' "$1"; }
step() { printf '\033[1;36m  %s\033[0m %s\n' "→" "$1"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }

up() { curl -fsS -m 2 "$URL/api/health" >/dev/null 2>&1; }

open_ui() {
  [ "$OPEN" -eq 1 ] || return 0
  # The app bundle hands the whole cold start to this script, so the env var it
  # documents has to be honoured here too or `WORKBENCH_BROWSER=none` quietly
  # stops meaning anything the moment you launch from the icon.
  [ "${WORKBENCH_BROWSER:-}" = "none" ] && return 0
  # Same window the Mac app gives you: Chrome's app mode if Chrome is here,
  # the default browser otherwise. The binary rather than `open -na`, because
  # `open` hands its arguments to a Chrome that is already running and that
  # instance quietly drops `--app` — you get an ordinary tab and no error.
  local chrome="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
  if [ -x "$chrome" ] && [ "${WORKBENCH_BROWSER:-}" != "default" ]; then
    ( "$chrome" --app="$URL" >/dev/null 2>&1 & )
  elif command -v open >/dev/null 2>&1; then
    open "$URL" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$URL" >/dev/null 2>&1 || true
  fi
}

echo
bold "  Research Workbench"
dim  "  $REPO"
echo

# --- is it already up? ------------------------------------------------------
# The most common second run. Nothing to build, nothing to start.
if up; then
  ok "already serving on $PORT"
  open_ui
  echo
  dim "  stop it with:  $STOP"
  echo
  exit 0
fi

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t >/dev/null 2>&1; then
  echo "  Port $PORT is taken by something that is not the workbench." >&2
  echo "  Free it with '$STOP', or pick another:  scripts/quickstart.sh --port 8421" >&2
  exit 1
fi

# --- what is missing ---------------------------------------------------------
# Checked together and reported together. Being told about node only after
# spending four minutes building a venv is the failure this avoids.
missing=()

if ! command -v npm >/dev/null 2>&1; then
  missing+=("node + npm    →  https://nodejs.org  (or: brew install node)")
fi

# uv is how `make setup` builds the venv and it is worth having, but the venv
# it builds is an ordinary one — the stdlib can make the same thing, slower.
# So a missing uv is a fallback, not a blocker.
PYBIN=""
if command -v uv >/dev/null 2>&1; then
  PYBIN="uv"
else
  for cand in python3.12 python3.11 python3.13 python3; do
    command -v "$cand" >/dev/null 2>&1 || continue
    if "$cand" -c 'import sys; raise SystemExit(0 if sys.version_info[:2] >= (3, 10) else 1)'; then
      PYBIN="$cand"
      break
    fi
  done
  [ -n "$PYBIN" ] || missing+=("python 3.12   →  https://astral.sh/uv  (or: brew install python@3.12)")
fi

if [ "${#missing[@]}" -gt 0 ]; then
  echo "  This machine is missing:"
  echo
  for m in "${missing[@]}"; do echo "      $m"; done
  echo
  echo "  Install those and run this again."
  exit 1
fi

# --- python environment ------------------------------------------------------
# Rebuilt only when requirements.txt has moved on. The stamp is touched after
# a successful install, so an interrupted one is retried rather than skipped.
STAMP="$REPO/.venv/.deps-stamp"
if [ ! -x "$PY" ]; then
  step "creating the Python environment"
  if [ "$PYBIN" = "uv" ]; then
    uv venv --python 3.12 .venv
  else
    "$PYBIN" -m venv .venv
  fi
fi

if [ ! -f "$STAMP" ] || [ "$REPO/requirements.txt" -nt "$STAMP" ]; then
  step "installing backend dependencies (a minute or two the first time)"
  if [ "$PYBIN" = "uv" ]; then
    uv pip install --python "$PY" -r requirements.txt
  else
    # A venv uv made has no pip of its own; the stdlib can give it one.
    "$PY" -m pip --version >/dev/null 2>&1 || "$PY" -m ensurepip --upgrade
    "$PY" -m pip install --quiet --upgrade pip
    "$PY" -m pip install -r requirements.txt
  fi
  touch "$STAMP"
  ok "backend dependencies"
else
  ok "backend dependencies (current)"
fi

# --- frontend dependencies ---------------------------------------------------
if [ ! -d frontend/node_modules ] || [ frontend/package-lock.json -nt frontend/node_modules ]; then
  step "installing frontend dependencies"
  (cd frontend && npm install)
  ok "frontend dependencies"
else
  ok "frontend dependencies (current)"
fi

# --- the bundle --------------------------------------------------------------
# The API mounts frontend/dist at import time, so this has to happen before
# uvicorn starts, not after. Rebuilt when any source file is newer than the
# bundle — `-print -quit` stops at the first one rather than walking src twice.
needs_build=0
if [ "$REBUILD" -eq 1 ] || [ ! -f frontend/dist/index.html ]; then
  needs_build=1
elif [ -n "$(find frontend/src frontend/index.html frontend/package.json frontend/vite.config.ts \
              -newer frontend/dist/index.html -print -quit 2>/dev/null)" ]; then
  needs_build=1
fi

if [ "$needs_build" -eq 1 ]; then
  step "building the app bundle"
  (cd frontend && npm run build)
  ok "bundle"
else
  ok "bundle (current)"
fi

# --- go ----------------------------------------------------------------------
echo
bold "  $URL"
dim  "  library, PDFs and keys live in ${RESEARCH_WORKBENCH_HOME:-$HOME/.research-workbench}"
dim  "  add a provider key in Settings → Providers; nothing else is needed to start"
echo

if [ "$DETACH" -eq 1 ]; then
  LOG="${RESEARCH_WORKBENCH_HOME:-$HOME/.research-workbench}/app.log"
  mkdir -p "$(dirname "$LOG")"
  ( nohup "$PY" -m uvicorn backend.main:app --host 127.0.0.1 --port "$PORT" >>"$LOG" 2>&1 & )
  for _ in $(seq 1 80); do up && break; sleep 0.25; done
  if up; then
    ok "serving in the background"
    open_ui
    echo
    dim "  log   $LOG"
    dim "  stop  $STOP"
    echo
  else
    echo "  The server did not come up on $PORT. See $LOG" >&2
    exit 1
  fi
  exit 0
fi

# Foreground: Ctrl+C stops it, which is what someone watching a terminal
# expects. The window is opened from a subshell that waits for health, since
# this process is about to become uvicorn.
(
  for _ in $(seq 1 80); do up && break; sleep 0.25; done
  up && open_ui
) >/dev/null 2>&1 &

dim  "  Ctrl+C stops it. Leave it running instead with: scripts/quickstart.sh --detach"
echo
exec "$PY" -m uvicorn backend.main:app --host 127.0.0.1 --port "$PORT"
