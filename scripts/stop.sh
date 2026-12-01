#!/usr/bin/env bash
# Stop the workbench.
#
# The terminal's way of doing what the app's Quit does — the app runs this exact
# script on its way out, so there is one thing that knows how the workbench is
# stopped rather than two that disagree.
set -uo pipefail

PORT="${PORT:-8420}"
pids=$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t 2>/dev/null || true)

if [ -z "$pids" ]; then
  echo "  nothing is serving on $PORT"
  exit 0
fi

for pid in $pids; do
  echo "  stopping $(ps -o comm= -p "$pid" 2>/dev/null || echo process) ($pid)"
  kill "$pid" 2>/dev/null || true
done

for _ in $(seq 1 20); do
  lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t >/dev/null 2>&1 || break
  sleep 0.25
done

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN -t >/dev/null 2>&1; then
  echo "  it would not go quietly; sending SIGKILL"
  for pid in $pids; do kill -9 "$pid" 2>/dev/null || true; done
fi

echo "  stopped"
