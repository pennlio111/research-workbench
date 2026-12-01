#!/usr/bin/env bash
# Serve the workbench to your other devices — the iPad, mainly.
#
# Two ways in, and it prefers the first:
#
#   tailscale serve   an https:// address on your tailnet, reachable from any
#                     network, visible only to your own machines. Nothing is
#                     bound to the local network at all; Tailscale talks to
#                     loopback. https also matters more than it looks — the
#                     browser withholds a pile of APIs from plain-http origins.
#
#   plain bind        0.0.0.0 on this port, reached at the LAN address. Works
#                     with no extra software, only on the same Wi-Fi, and the
#                     address moves when the router feels like it.
#
# Either way the passcode is what is actually holding the door, so this refuses
# to start without one unless you say otherwise.
set -euo pipefail

cd "$(dirname "$0")/.."

PORT="${PORT:-8420}"
PY=".venv/bin/python"
MODE="auto"        # auto | tailscale | lan
BUILD=1
INSECURE=0

while [ $# -gt 0 ]; do
  case "$1" in
    --lan)        MODE="lan" ;;
    --tailscale)  MODE="tailscale" ;;
    --no-build)   BUILD=0 ;;
    --no-passcode) INSECURE=1 ;;
    --port)       PORT="$2"; shift ;;
    -h|--help)
      awk 'NR>1 && /^#/ {sub(/^# ?/, ""); print; next} NR>1 {exit}' "$0"
      echo
      echo "usage: scripts/remote.sh [--lan|--tailscale] [--no-build] [--no-passcode] [--port N]"
      exit 0 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

if [ ! -x "$PY" ]; then
  echo "No venv found. Run 'make setup' first." >&2
  exit 1
fi

bold() { printf '\033[1m%s\033[0m\n' "$1"; }
dim()  { printf '\033[2m%s\033[0m\n' "$1"; }

# --- the lock ---------------------------------------------------------------
locked=$("$PY" -c "from backend.services import auth; print('yes' if auth.is_locked() else 'no')")
if [ "$locked" = "no" ] && [ "$INSECURE" -eq 0 ]; then
  echo
  bold "  No passcode is set."
  cat <<'MSG'

  This is about to be reachable from another device, and right now anything
  that can route to it could read your library and rewrite your provider keys.

  Set one, either way round:

      make passcode                    from a terminal

      make serve                       or in the app, at Settings → Access
                                       — allowed without one, because it is
                                         being asked from this machine

  Or go without: scripts/remote.sh --no-passcode

MSG
  exit 1
fi

# --- the bundle -------------------------------------------------------------
# Remote devices are served the built bundle, not the dev server: one origin,
# one port to open, and the cookie stays first-party.
if [ "$BUILD" -eq 1 ]; then
  if [ ! -d frontend/node_modules ]; then
    echo "Frontend deps missing. Run 'make setup' first." >&2
    exit 1
  fi
  echo "  building the app bundle…"
  (cd frontend && npm run build >/dev/null) || { echo "build failed" >&2; exit 1; }
fi

# --- which door -------------------------------------------------------------
# Read out of `tailscale status` in one go: whether it is up, what this machine
# is called on the tailnet, and whether the tailnet can issue certificates —
# because `tailscale serve` is HTTPS-only and simply fails without them.
ts_name=""
ts_certs=""
if command -v tailscale >/dev/null 2>&1; then
  eval "$(tailscale status --json 2>/dev/null | "$PY" -c "
import json, sys
try:
    d = json.load(sys.stdin)
except Exception:
    raise SystemExit
if (d.get('BackendState') or '') != 'Running':
    raise SystemExit
print('ts_name=%s' % ((d.get('Self') or {}).get('DNSName', '').rstrip('.') or ''))
print('ts_certs=%s' % ('yes' if (d.get('CertDomains') or []) else ''))
" || true)"
fi

serving=0
if [ -n "$ts_name" ] && [ "$MODE" != "lan" ]; then
  if [ -z "$ts_certs" ]; then
    dim "  Tailscale is up, but this tailnet cannot issue certificates yet, and"
    dim "  \`tailscale serve\` is https-only. One switch fixes it, for good:"
    dim "    https://login.tailscale.com/admin/dns  →  Enable HTTPS"
    dim "  Until then, the tailnet address below is plain http and works fine."
    echo
  # Anything already served belongs to something else. Setting up over the top
  # of it would work and tearing it down afterwards would take that thing with
  # it, so a tailnet that is already in use is left exactly as it is.
  elif [ -n "$(tailscale serve status 2>/dev/null | grep -v '^No serve config')" ]; then
    dim "  Something is already published on this tailnet; leaving it alone."
    dim "  Reach the workbench at the address below instead."
    echo
  elif tailscale serve --bg "$PORT" >/dev/null 2>&1; then
    serving=1
    cleanup() {
      trap - INT TERM EXIT
      # Safe to reset wholesale: nothing was configured before we started.
      tailscale serve reset >/dev/null 2>&1 || true
    }
    trap cleanup INT TERM EXIT
  else
    dim "  tailscale serve was refused — falling back to a plain bind."
  fi
fi

if [ "$serving" -eq 1 ]; then
  HOST="127.0.0.1"     # Tailscale reaches us on loopback; nothing else needs to.
else
  HOST="0.0.0.0"
fi

# --- say where it is --------------------------------------------------------
lan_ip=$(ipconfig getifaddr en0 2>/dev/null || ipconfig getifaddr en1 2>/dev/null || true)

echo
bold "  Research Workbench — open this on the iPad"
echo
if [ "$serving" -eq 1 ]; then
  printf '    \033[1;36m%s\033[0m\n' "https://${ts_name}"
  dim   "    from anywhere, over https, only your own devices"
elif [ -n "$ts_name" ]; then
  printf '    \033[1;36m%s\033[0m\n' "http://${ts_name}:${PORT}"
  dim   "    tailnet — from anywhere, only your own devices"
fi
if [ "$serving" -eq 0 ] && [ -n "$lan_ip" ]; then
  printf '    \033[1;36m%s\033[0m\n' "http://${lan_ip}:${PORT}"
  dim   "    same Wi-Fi only, and this address moves"
fi
echo
dim   "    In Safari: Share → Add to Home Screen, and it opens as its own app."
echo

exec "$PY" -m uvicorn backend.main:app --host "$HOST" --port "$PORT" \
  --forwarded-allow-ips '127.0.0.1'
