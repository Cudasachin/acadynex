#!/usr/bin/env bash
# ============================================================================
# bootstrap-classroom-configs.sh — create the real classroom configs from the
# sanitised *.example templates on a host that does not have them yet.
#
# The repository tracks only *.example files (see security/secrets-audit.md).
# Existing host configs are never overwritten. A bootstrapped config contains
# CHANGE_ME placeholders and MUST be filled by the rotation/convergence scripts
# before the classroom stack starts.
# ============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

FILES=(
  infrastructure/plugnmeet/config.yaml
  infrastructure/plugnmeet/config.local.yaml
  infrastructure/plugnmeet/nats-server.conf
  infrastructure/plugnmeet/livekit.yaml
  infrastructure/plugnmeet/recorder-config.yaml
  infrastructure/plugnmeet/recorder-config.local.yaml
  coturn/turnserver.conf
)

bootstrapped=0
for f in "${FILES[@]}"; do
  [ -f "$f" ] && continue
  if [ ! -f "$f.example" ]; then
    echo "FATAL: $f is missing and $f.example does not exist" >&2
    exit 1
  fi
  cp "$f.example" "$f"
  echo "bootstrapped $f from $f.example"
  bootstrapped=$((bootstrapped + 1))
done

if [ "$bootstrapped" -gt 0 ]; then
  cat >&2 <<'EOF'

WARNING: bootstrapped configs contain CHANGE_ME placeholders.
Before starting the classroom stack, run:
  server-scripts/rotate-nats-keys.sh
  server-scripts/rotate-plugnmeet-secret.sh
  server-scripts/converge-classroom-creds.sh
(or the equivalent steps in the deploy runbook).
EOF
fi
