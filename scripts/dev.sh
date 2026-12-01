#!/usr/bin/env bash
# Run the API and the Vite dev server together; Ctrl+C stops both.
set -euo pipefail

cd "$(dirname "$0")/.."

PORT="${1:-8420}"
UI_PORT="${2:-5173}"
PY=".venv/bin/python"

# Loopback unless told otherwise. `HOST=0.0.0.0 make dev` opens both servers to
# the network so the layout can be worked on against an actual iPad; see
# `make remote` for the way you would actually *use* it from one.
HOST="${HOST:-127.0.0.1}"

if [ ! -x "$PY" ]; then
  echo "No venv found. Run 'make setup' first." >&2
  exit 1
fi

if [ ! -d frontend/node_modules ]; then
  echo "Frontend deps missing. Run 'make setup' first." >&2
  exit 1
fi

pids=()
cleanup() {
  trap - INT TERM EXIT
  for pid in "${pids[@]:-}"; do
    kill "$pid" 2>/dev/null || true
  done
  wait 2>/dev/null || true
}
trap cleanup INT TERM EXIT

where="localhost"
if [ "$HOST" != "127.0.0.1" ] && [ "$HOST" != "localhost" ]; then
  where=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || echo "$HOST")
fi

echo "api  → http://${where}:${PORT}"
"$PY" -m uvicorn backend.main:app --reload --host "$HOST" --port "$PORT" &
pids+=($!)

echo "app  → http://${where}:${UI_PORT}"
(cd frontend && HOST="$HOST" npm run dev -- --port "$UI_PORT") &
pids+=($!)

wait
