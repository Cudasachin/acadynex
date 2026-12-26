#!/usr/bin/env bash
# fetch-h5p-libraries.sh — clone the official H5P content libraries for seeding.
#
# Reads the pinned repo list from src/h5p/seedManifest.json and shallow-clones
# each repo (default branch HEAD) into a staging directory. That directory is
# then copied to the host and fed to scripts/seed-h5p-libraries.cjs running
# INSIDE the backend container, where the h5p-data volume is mounted:
#
#   ./scripts/fetch-h5p-libraries.sh /tmp/h5p-seed
#   tar -czf /tmp/h5p-seed.tgz -C /tmp h5p-seed
#   scp -i <key> /tmp/h5p-seed.tgz ubuntu@<host>:/tmp/
#   ssh ubuntu@<host> 'cd /home/ubuntu/acadynex \
#     && rm -rf /tmp/h5p-seed && mkdir -p /tmp/h5p-seed \
#     && tar -xzf /tmp/h5p-seed.tgz -C /tmp \
#     && docker cp /tmp/h5p-seed/. acadynex-backend:/tmp/h5p-seed/ \
#     && docker exec acadynex-backend node scripts/seed-h5p-libraries.cjs --source /tmp/h5p-seed'
#
# Repos are cloned fresh every run (shallow, blobless) so a re-run always
# reflects upstream HEAD; installation itself is idempotent and version-aware
# (see the seed script), so re-running the whole flow is safe.
set -euo pipefail

DEST="${1:-}"
if [ -z "$DEST" ]; then
  echo "usage: $0 <staging-dir>" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MANIFEST="$SCRIPT_DIR/../src/h5p/seedManifest.json"
if [ ! -f "$MANIFEST" ]; then
  echo "manifest not found: $MANIFEST" >&2
  exit 2
fi

mkdir -p "$DEST"

mapfile -t REPOS < <(node -e "console.log(require(process.argv[1]).repos.join('\n'))" "$MANIFEST")
echo "Fetching ${#REPOS[@]} H5P libraries into $DEST …"

ok=0
failed=0
for slug in "${REPOS[@]}"; do
  # Manifest entries are org/repo; the checkout dir is the bare repo name,
  # which is all the seed script looks at.
  repo="${slug##*/}"
  target="$DEST/$repo"
  if [ -d "$target/.git" ]; then
    # Refresh an existing checkout rather than re-cloning the world.
    if git -C "$target" fetch --depth 1 origin >/dev/null 2>&1 \
      && git -C "$target" reset --hard FETCH_HEAD >/dev/null 2>&1; then
      echo "  updated: $slug"
      ok=$((ok + 1))
    else
      echo "  FAILED (refresh): $slug"
      failed=$((failed + 1))
    fi
    continue
  fi
  if git clone --depth 1 "https://github.com/$slug.git" "$target" >/dev/null 2>&1 \
    && [ -f "$target/library.json" ]; then
    echo "  cloned:  $slug"
    ok=$((ok + 1))
  else
    echo "  FAILED (clone): $slug"
    rm -rf "$target"
    failed=$((failed + 1))
  fi
done

echo "Done. ok=$ok failed=$failed dest=$DEST"
[ "$failed" -eq 0 ]
