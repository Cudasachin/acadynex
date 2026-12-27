#!/usr/bin/env bash
# ============================================================================
# pin-image-digests.sh — resolve compose image tags to sha256 digests.
#
# Plan §16.12. Tags are mutable upstream; digests are not. Digests differ per
# CPU architecture, so this MUST run on the deploy host (or a same-arch box),
# never on a laptop of a different arch than production.
#
# Prints `image:tag  ->  image:tag@sha256:<digest>` lines for every image in
#   - docker-compose.yml
#   - infrastructure/plugnmeet/docker-compose.yml
# Paste the pinned references back into the compose files and redeploy.
#
# USAGE (on the host, from the repo root):
#   ./server-scripts/pin-image-digests.sh
# ============================================================================
set -euo pipefail

cd "$(dirname "$0")/.."

if ! command -v docker >/dev/null 2>&1; then
  echo "docker is not available here. Run this on the deploy host." >&2
  exit 1
fi

files="docker-compose.yml infrastructure/plugnmeet/docker-compose.yml"

# Collect image: lines, ignoring locally-built images (no registry digest).
images="$(grep -hE '^\s*image:\s*[^ ]+' $files | sed -E 's/^\s*image:\s*//' | sort -u | grep -v ':local' || true)"

if [ -z "$images" ]; then
  echo "No registry images found." >&2
  exit 1
fi

echo "-- Resolving digests on $(docker info --format '{{.Architecture}}' 2>/dev/null || echo unknown-arch) --"
echo "$images" | while read -r img; do
  [ -z "$img" ] && continue
  digest="$(docker buildx imagetools inspect "$img" --format '{{json .Manifest}}' 2>/dev/null | grep -o '"digest":"[^"]*"' | head -1 | cut -d'"' -f4 || true)"
  if [ -z "$digest" ]; then
    # Fallback for hosts without buildx: pull then inspect the repo digest.
    docker pull -q "$img" >/dev/null 2>&1 || { echo "$img  ->  RESOLVE FAILED" >&2; continue; }
    digest="$(docker inspect --format '{{index .RepoDigests 0}}' "$img" 2>/dev/null | sed -E 's/^.*@(sha256:.*)$/\1/' || true)"
  fi
  if [ -n "$digest" ]; then
    echo "$img  ->  $img@$digest"
  else
    echo "$img  ->  RESOLVE FAILED" >&2
  fi
done

cat <<'NOTE'

-- Next step --
Replace each `image:` line above with its pinned form, e.g.
  image: redis:7-alpine@sha256:<digest>
then `docker compose up -d` and re-run the backend suite. Re-pin only on a
deliberate upgrade: a scheduled re-pin is an unattended upgrade.
NOTE
