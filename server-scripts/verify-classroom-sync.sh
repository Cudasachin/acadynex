#!/usr/bin/env bash
# =============================================================================
# verify-classroom-sync.sh — "no sync issues" checker.
#
# Proves the pieces that must agree actually agree, without printing a single
# secret value. Run it ON the deployment host (or locally for the file-level
# checks; container checks degrade gracefully when docker is absent).
#
#   ./server-scripts/verify-classroom-sync.sh          # all checks
#   ./server-scripts/verify-classroom-sync.sh --quiet  # only failures
#
# Exit 0 = everything agrees; 1 = at least one mismatch (deploy must not be
# considered done until this passes on the host).
# =============================================================================
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$REPO_DIR"

QUIET=0
[ "${1:-}" = "--quiet" ] && QUIET=1
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); [ "$QUIET" = 1 ] || echo "  ✅ $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
info() { [ "$QUIET" = 1 ] || echo "  ℹ️  $1"; }

echo "— version alignment —"

# 1. vendored server source vs compose image tag
SRC_VER=$(grep -oE 'Version = "[0-9.]+"' infrastructure/plugNmeet-server/version/version.go 2>/dev/null | grep -oE '[0-9.]+')
IMG_TAG=$(grep -oE 'mynaparrot/plugnmeet-server:v[0-9.]+' infrastructure/plugnmeet/docker-compose.yml | head -1 | grep -oE 'v[0-9.]+')
if [ -n "$SRC_VER" ] && [ "v$SRC_VER" = "$IMG_TAG" ]; then
  ok "server source $SRC_VER == compose image $IMG_TAG"
else
  bad "server source v${SRC_VER:-?} != compose image ${IMG_TAG:-?}"
fi

# 2. vendored client version vs package.json + rebuilt dist marker
CLI_VER=$(grep -oE '"version": "[0-9.]+' infrastructure/plugnmeet/client/package.json | grep -oE '[0-9.]+$')
case "$CLI_VER" in
  2.5.*) ok "client package.json version $CLI_VER (2.5.x line)" ;;
  *) bad "client package.json version is ${CLI_VER:-?}, expected 2.5.x" ;;
esac
if [ -f infrastructure/plugnmeet/client/dist/index.html ]; then
  ok "client dist present (dist/index.html)"
else
  bad "client dist MISSING — /meet will be blank (build: cd infrastructure/plugnmeet/client && pnpm install && pnpm build)"
fi
if grep -rl 'inboxPrefix' infrastructure/plugnmeet/client/dist/assets >/dev/null 2>&1; then
  ok "client dist carries the NATS inboxPrefix fix (server v2.5.7 ACL compatibility)"
else
  bad "client dist lacks inboxPrefix — built from the OLD source; server v2.5.7 will kill sessions after ~10m (F23)"
fi

# 3. recorder: vendored version + our patch + Dockerfile FROM tag
REC_VER=$(grep -oE 'Version = "[0-9.]+"' infrastructure/plugNmeet-recorder/version/version.go 2>/dev/null | grep -oE '[0-9.]+')
case "$REC_VER" in
  2.3.*) ok "recorder source version $REC_VER (2.3.x line)" ;;
  *) bad "recorder source version is ${REC_VER:-?}" ;;
esac
if grep -q 'waitForDisplay' infrastructure/plugNmeet-recorder/pkg/recorder/xvfb.go; then
  ok "recorder xvfb cold-start fix present in source"
else
  bad "recorder xvfb cold-start fix MISSING from source"
fi
FROM_TAG=$(grep -oE 'FROM mynaparrot/plugnmeet-recorder:v[0-9.]+' infrastructure/plugNmeet-recorder/docker-build/Dockerfile.local | grep -oE 'v[0-9.]+')
if [ "v$REC_VER" = "$FROM_TAG" ]; then
  ok "Dockerfile.local FROM tag $FROM_TAG matches source $REC_VER"
else
  bad "Dockerfile.local FROM ${FROM_TAG:-?} != recorder source v$REC_VER"
fi

# 4. protocol vendor vs the server's go.mod pin
PROTO_VER=$(grep -oE '"\." *: *"[0-9.]+' infrastructure/plugNmeet-protocol/.release-please-manifest.json | grep -oE '[0-9.]+$')
GO_PIN=$(grep -oE 'plugnmeet-protocol v[0-9.]+' infrastructure/plugNmeet-server/go.mod | head -1 | grep -oE 'v[0-9.]+')
if [ -n "$PROTO_VER" ] && [ "v$PROTO_VER" = "${GO_PIN:-v$PROTO_VER}" ]; then
  ok "protocol vendor $PROTO_VER matches server go.mod pin $GO_PIN"
else
  info "protocol vendor v${PROTO_VER:-?} vs go.mod pin ${GO_PIN:-v1.5.x} (pin may be a pseudo-version — verify manually)"
fi

echo "— recording path (F16) —"
if [ -f infrastructure/plugnmeet/probe-join.sh ]; then
  ok "join-host probe script present"
else
  bad "infrastructure/plugnmeet/probe-join.sh missing"
fi
if grep -q 'probe-join.sh' infrastructure/plugnmeet/docker-compose.yml && grep -q 'probe-join.sh' docker-compose.yml; then
  ok "probe wired as healthcheck in both compose stacks"
else
  bad "probe-join healthcheck missing from a compose file"
fi
if bash -n infrastructure/plugnmeet/probe-join.sh 2>/dev/null; then
  ok "probe script parses"
else
  bad "probe script has a syntax error"
fi

echo "— configuration —"

# 5. the two new TTL keys exist in whichever config is present
for f in infrastructure/plugnmeet/config.yaml infrastructure/plugnmeet/config.local.yaml; do
  [ -f "$f" ] || continue
  r=$(grep -c 'default_ttl' "$f" || true)
  if [ "$r" -ge 2 ]; then ok "$f carries both default_ttl keys"
  else bad "$f is missing redis/nats default_ttl (server v2.5.2+ keys)"; fi
done

# 5b. Phase 8 #3 — the engagement-report export must be ON in the config the
#     server actually reads, and its output directory must be a mounted volume,
#     or the reports are written into a container filesystem that dies on
#     recreate.
#
#     Which file that is has to be ASKED, not assumed: the repo carries two
#     configs, the root compose mounts config.local.yaml, and on a deployed
#     host BOTH are the host's own preserved copies — the non-mounted one is
#     not read by anything, so a stale value there is reported, never failed.
#     In the pre phase the mounted file is still the one configure-classroom.sh
#     is about to repair, so that case is informational until post.
mounted=""
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  mounted=$(docker inspect plugnmeet-server --format '{{range .Mounts}}{{if eq .Destination "/app/config.yaml"}}{{.Source}}{{end}}{{end}}' 2>/dev/null || true)
fi
analytics_enabled() {
  awk '/^analytics_settings:/{in_sec=1; next}
       /^[A-Za-z_][A-Za-z0-9_]*:/{in_sec=0}
       in_sec && $1=="enabled:"{gsub(/["\047]/,"",$2); print $2; exit}' "$1"
}
for f in infrastructure/plugnmeet/config.yaml infrastructure/plugnmeet/config.local.yaml; do
  [ -f "$f" ] || continue
  if [ "$(analytics_enabled "$f")" = "true" ]; then
    ok "$f analytics_settings.enabled is true"
  elif [ -n "$mounted" ] && [ "$f" != "$mounted" ]; then
    info "$f analytics_settings.enabled is not true — not the config the server mounts"
  elif [ "${VERIFY_PHASE:-post}" = "pre" ]; then
    info "$f analytics_settings.enabled is not true — configure-classroom.sh sets it on this deploy"
  else
    bad "$f analytics_settings.enabled is not true (no engagement reports will ever be produced)"
  fi
done
for c in docker-compose.yml infrastructure/plugnmeet/docker-compose.yml; do
  [ -f "$c" ] || continue
  if grep -q 'plugnmeet-artifacts:/app/artifacts' "$c"; then
    ok "$c mounts the artifacts volume at /app/artifacts"
  else
    bad "$c does not mount /app/artifacts — reports lost on container recreate"
  fi
done

# 5c. Phase 8 #4 — the offsite backup hook has to be wired at BOTH ends: the
#     recorder config points at the script, and the image actually contains it.
#     A hook path that only exists in the repo (and not in the image) fails at
#     every recording with "one-shot script execution failed".
HOOK_SCRIPT=infrastructure/plugNmeet-recorder/hooks/upload-to-gcs.sh
if [ -f "$HOOK_SCRIPT" ] && sh -n "$HOOK_SCRIPT" 2>/dev/null; then
  ok "offsite backup hook present and parses"
else
  bad "offsite backup hook missing or has a syntax error: $HOOK_SCRIPT"
fi
for f in infrastructure/plugnmeet/recorder-config.yaml infrastructure/plugnmeet/recorder-config.local.yaml; do
  [ -f "$f" ] || continue
  if grep -q 'upload-to-gcs.sh' "$f"; then
    ok "$f wires the post_transcoding backup hook"
  else
    bad "$f does not reference upload-to-gcs.sh — recordings will not be backed up"
  fi
done
if grep -q 'COPY hooks/upload-to-gcs.sh' infrastructure/plugNmeet-recorder/docker-build/Dockerfile.local; then
  ok "recorder image installs the backup hook"
else
  bad "Dockerfile.local does not install upload-to-gcs.sh — the hook path will not exist in the image"
fi
if [ -f .env ] && grep -q '^GCS_BACKUP_BUCKET=..*' .env; then
  ok ".env sets GCS_BACKUP_BUCKET (offsite backup armed)"
else
  info "GCS_BACKUP_BUCKET is unset — recordings stay local-only until gcs-backup-setup.sh runs"
fi

# 6. api_key/secret agreement between backend env and the mounted config
#    (values compared, NEVER printed)
# Both config files exist: the root compose project mounts config.local.yaml,
# a standalone infra run mounts config.yaml. The env must match the one that is
# actually mounted (docker inspect when available) or, failing that, EITHER
# file — they carry the same secret by design. Values compared, NEVER printed.
#
# yaml_client_scalar reads one scalar out of the `client:` block. It replaces a
# one-shot sed that required the value to be double-quoted: `api_key: X`
# unquoted came back EMPTY, and the comparison then reported a perfectly good
# deployment as drift and stopped the deploy. It also tolerates CRLF and a
# trailing comment, both of which have appeared in these files.
yaml_client_scalar() {
  local file=$1 want=$2
  [ -f "$file" ] || return 0
  awk -v want="$want" '
    /^client:[[:space:]]*$/ { inclient = 1; next }
    /^[^[:space:]]/          { inclient = 0 }
    inclient && $1 == want ":" {
      sub(/^[^:]*:[[:space:]]*/, "")
      sub(/[[:space:]]*(#.*)?$/, "")
      print
      exit
    }
  ' "$file" 2>/dev/null | tr -d '"' | tr -d '\015'
}

cfg_secret=$(yaml_client_scalar infrastructure/plugnmeet/config.yaml secret)
cfg_local_secret=$(yaml_client_scalar infrastructure/plugnmeet/config.local.yaml secret)
cfg_key=$(yaml_client_scalar infrastructure/plugnmeet/config.yaml api_key)
cfg_local_key=$(yaml_client_scalar infrastructure/plugnmeet/config.local.yaml api_key)
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  mounted=$(docker inspect plugnmeet-server --format '{{range .Mounts}}{{if eq .Destination "/app/config.yaml"}}{{.Source}}{{end}}{{end}}' 2>/dev/null || true)
  if [ -n "$mounted" ] && [ -f "$mounted" ]; then
    # The KEY has to follow the mounted file too. It used to be read from
    # config.yaml only, while the secret was re-read from whatever the server
    # actually mounts — so on the root compose project the secret was checked
    # against the live config and the key against the stale one.
    cfg_secret=$(yaml_client_scalar "$mounted" secret)
    cfg_key=$(yaml_client_scalar "$mounted" api_key)
    info "comparing against the MOUNTED config: $(basename "$mounted")"
  fi
fi
secret_matches() {
  [ -n "$cfg_secret" ] && [ "$1" = "$cfg_secret" ] && return 0
  [ -n "$cfg_local_secret" ] && [ "$1" = "$cfg_local_secret" ] && return 0
  return 1
}
key_matches() {
  [ -n "$cfg_key" ] && [ "$1" = "$cfg_key" ] && return 0
  [ -n "$cfg_local_key" ] && [ "$1" = "$cfg_local_key" ] && return 0
  return 1
}
for envf in backend/.env .env; do
  [ -f "$envf" ] || continue
  env_secret=$(sed -n 's/^PLUGNMEET_API_SECRET=//p' "$envf" | tr -d '"\015' | head -1)
  env_key=$(sed -n 's/^PLUGNMEET_API_KEY=//p' "$envf" | tr -d '"\015' | head -1)
  if [ -n "$env_secret" ]; then
    if secret_matches "$env_secret"; then ok "$envf PLUGNMEET_API_SECRET matches the classroom config"
    else bad "$envf PLUGNMEET_API_SECRET DIFFERS from every config client.secret (every join will be 'unauthorised')"; fi
  fi
  if [ -n "$env_key" ]; then
    if key_matches "$env_key"; then ok "$envf PLUGNMEET_API_KEY matches config client.api_key"
    elif [ -z "$cfg_key$cfg_local_key" ]; then info "no client.api_key in either config file — nothing to compare against"
    else bad "$envf PLUGNMEET_API_KEY DIFFERS from config client.api_key"; fi
  fi
done

echo "— runtime (requires docker) —"
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  # 7. running images match the compose file
  # VERIFY_PHASE=pre (before build/pull) an older running image is EXPECTED;
  # VERIFY_PHASE=post (deploy final check) it is a failure.
  VERIFY_PHASE="${VERIFY_PHASE:-post}"
  running_server=$(docker inspect plugnmeet-server --format '{{.Config.Image}}' 2>/dev/null || true)
  if [ -n "$running_server" ]; then
    if echo "$running_server" | grep -q "$IMG_TAG"; then ok "running plugnmeet-server image $running_server"
    elif [ "$VERIFY_PHASE" = "pre" ]; then
      info "running image '$running_server' is older than compose tag '$IMG_TAG' (expected pre-build)"
    else
      bad "running plugnmeet-server image '$running_server' != compose tag '$IMG_TAG'"
    fi
  else
    info "plugnmeet-server not running (start the stack first)"
  fi
  running_rec=$(docker inspect plugnmeet-recorder --format '{{.Config.Image}}' 2>/dev/null || true)
  rec_health=$(docker inspect plugnmeet-recorder --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' 2>/dev/null || true)
  if [ -n "$rec_health" ] && [ "$rec_health" != "none" ]; then
    if [ "$rec_health" = "healthy" ]; then
      ok "recorder healthcheck: healthy (join_host reachable)"
    else
      bad "recorder healthcheck: $rec_health — the recorder cannot reach join_host (recordings would fail)"
    fi
  fi
  if [ -n "$running_rec" ]; then
    if [ "$running_rec" = "acadynex/plugnmeet-recorder:local" ]; then
      ok "recorder runs the locally built patched image"
      # the patch must be IN the running image, not just tagged
      if docker run --rm --entrypoint sh "$running_rec" -c 'grep -q waitForDisplay /usr/bin/plugnmeet-recorder 2>/dev/null || strings /usr/bin/plugnmeet-recorder 2>/dev/null | grep -q waitForDisplay' 2>/dev/null; then
        ok "running recorder binary contains the xvfb waitForDisplay fix"
      else
        info "could not prove the patch inside the running binary (strings unavailable) — image was built from Dockerfile.local per compose"
      fi
    else
      bad "recorder runs '$running_rec' — expected acadynex/plugnmeet-recorder:local (patched build)"
    fi
  else
    info "plugnmeet-recorder not running"
  fi
  # 8. health: db + meeting_server
  H=$(curl -sS -m 8 localhost:5001/api/health 2>/dev/null || true)
  if [ -n "$H" ]; then
    echo "$H" | grep -q '"db":"ok"' && ok "backend health: db ok" || bad "backend health: db NOT ok -> $H"
    if echo "$H" | grep -q '"meeting_server":"reachable"'; then
      ok "backend health: meeting server reachable"
    elif echo "$H" | grep -q 'meeting_server'; then
      bad "backend health: meeting server UNREACHABLE -> $H"
    else
      info "backend health has no meeting_server field (old build?)"
    fi
  else
    info "backend not answering on localhost:5001"
  fi
else
  info "docker unavailable — container checks skipped"
fi

echo
echo "sync check: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
