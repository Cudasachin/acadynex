#!/usr/bin/env bash
# =============================================================================
# probe-join.sh — recorder healthcheck for docs/upgrade/04 F16.
#
# The recorder's headless Chrome opens `<join_host><access_token>`; in prod
# join_host is the PUBLIC classroom URL, which only works if this host can
# hairpin back to its own nginx (there is no localproxy in prod — see F16).
# When that path breaks, users join fine and EVERY recording dies with
# "websocket url timeout reached" — invisible until a class is recorded.
#
# This probe parses join_host out of the mounted config and refuses health
# until the host answers, so `docker ps` shows the problem BEFORE class one.
#
# Mounted read-only at /app/probe-join.sh and run by the compose healthcheck:
#   test: ["CMD", "bash", "/app/probe-join.sh"]
# Exit 0 = reachable (healthy); non-zero = unreachable (unhealthy).
# =============================================================================
set -u

CFG="${PROBE_CONFIG:-/app/config.yaml}"
[ -f "$CFG" ] || exit 0            # no config mounted: nothing to judge

url=$(sed -n 's/^[[:space:]]*join_host:[[:space:]]*"\([^"]*\)".*/\1/p' "$CFG" | head -1)
[ -n "$url" ] || exit 0            # key absent: older config, don't fail health

host=$(printf '%s' "$url" | sed -E 's|^[A-Za-z]+://([^/:]+).*|\1|')
[ -n "$host" ] || exit 0

# Explicit port wins (http://localhost:8080/...), else scheme default.
port=$(printf '%s' "$url" | sed -nE 's|^[A-Za-z]+://[^/:]+:([0-9]+).*|\1|p')
if [ -z "$port" ]; then
  port=443
  case "$url" in http://*) port=80 ;; esac
fi

# /dev/tcp is a bash feature; the recorder image ships bash (ubuntu base).
# timeout keeps a blackholed host from hanging the healthcheck.
if timeout 5 bash -c "exec 3<>/dev/tcp/${host}/${port}" 2>/dev/null; then
  exit 0
fi
echo "unreachable: join_host ${host}:${port} (recording would fail)" >&2
exit 1
