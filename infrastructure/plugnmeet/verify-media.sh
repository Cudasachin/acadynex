#!/usr/bin/env bash
# =============================================================================
# verify-media.sh — verify the plugNmeet/LiveKit media path FROM OUTSIDE.
#
# Run this on a machine that is NOT the classroom host (a laptop, CI runner or
# another VPC), because the failure mode it detects is a cloud firewall that
# drops inbound media while the host itself looks healthy.
#
#   ./infrastructure/plugnmeet/verify-media.sh                 # uses the production host
#   ./infrastructure/plugnmeet/verify-media.sh <host> [port] [media-host]
#
# Checks:
#   1. The classroom client is served over HTTPS (`/meet/` -> 200).
#   2. LiveKit's TCP media fallback accepts a connection (port 7881).
#   3. Prints the UDP range to validate separately (a TCP-only path still
#      carries media because livekit.yaml sets allow_tcp_fallback: true).
#
# `media-host` is the ORIGIN instance IP. When the site is behind Cloudflare
# (e.g. acadynex.vita-m.com, which 301-redirects to acadynex.vita-m.com)
# the A record may resolve to Cloudflare edge IPs, which do NOT proxy port 7881.
# Check the origin IP directly:
#   ./infrastructure/plugnmeet/verify-media.sh acadynex.vita-m.com 7881 YOUR_SERVER_IP
# or export MEDIA_HOST.
#
# Exit code: 0 = client + TCP media reachable, 1 = media blocked (cloud firewall).
# =============================================================================
set -uo pipefail

HOST="${1:-acadynex.vita-m.com}"
PORT="${2:-7881}"
MEDIA_HOST="${3:-${MEDIA_HOST:-}}"
BASE="https://${HOST}"

fail=0

echo "== classroom client =="
if command -v curl >/dev/null 2>&1; then
  code=$(curl -fsS -o /dev/null -w '%{http_code}' --max-time 20 "$BASE/meet/" 2>/dev/null || true)
  if [ "$code" = "200" ]; then
    echo "PASS  GET $BASE/meet/ -> 200"
  else
    echo "FAIL  GET $BASE/meet/ -> ${code:-no response}"
    fail=1
  fi
else
  echo "SKIP  curl not installed"
fi

echo
echo "== LiveKit TCP media fallback =="
MEDIA="${MEDIA_HOST:-$HOST}"
if [ -z "$MEDIA_HOST" ]; then
  echo "NOTE  no media host given; checking $HOST directly."
  echo "      If this site is behind Cloudflare, pass the origin IP as the 3rd"
  echo "      argument: Cloudflare does not proxy tcp/${PORT}."
fi
# Bash /dev/tcp with a timeout: no nc dependency, works on macOS/Linux/Git Bash.
if command -v timeout >/dev/null 2>&1; then
  if timeout 8 bash -c "exec 3<>/dev/tcp/${MEDIA}/${PORT}" 2>/dev/null; then
    echo "PASS  TCP ${MEDIA}:${PORT} connected"
  else
    echo "FAIL  TCP ${MEDIA}:${PORT} timed out or refused"
    if [ "$MEDIA" = "$HOST" ]; then
      echo "      -> if $HOST is behind Cloudflare, retry with the origin IP as the 3rd argument;"
    fi
    echo "      -> GCP VPC firewall is not allowing tcp:${PORT} (host UFW alone is not enough)."
    fail=1
  fi
else
  echo "SKIP  'timeout' not installed; run: nc -vz ${MEDIA} ${PORT}"
fi

echo
echo "== UDP media range (validate separately) =="
echo "Range: ${MEDIA} udp/41000-41999"
echo "A closed UDP range lowers quality but is not fatal while tcp/${PORT} is open,"
echo "because livekit.yaml sets allow_tcp_fallback: true. Verify quality in a real"
echo "call via chrome://webrtc-internals (look for a connected candidate pair)."

echo
if [ "$fail" -eq 0 ]; then
  echo "RESULT: media path reachable (at least over TCP fallback)."
else
  echo "RESULT: media path BLOCKED. Add the cloud firewall rule; see"
  echo "        infrastructure/plugnmeet/README.md (Firewall Requirements)."
fi
exit "$fail"
