#!/usr/bin/env bash
# =============================================================================
# configure-classroom.sh
# =============================================================================
# Re-apply the DEPLOYED classroom configuration after every deploy.
#
# Why this exists
# ---------------
# The classroom files are tracked in git, but the values they need in
# production are not the values a laptop needs:
#
#   infrastructure/plugnmeet/config.local.yaml            -> livekit host, ws url
#   infrastructure/plugnmeet/recorder-config.local.yaml   -> join_host
#   infrastructure/plugnmeet/livekit.yaml                 -> key secret
#   infrastructure/plugnmeet/docker-compose.yml           -> extra_hosts
#
# A redeploy restores the laptop values (localhost / host.docker.internal /
# CHANGE_ME), the API secret in these files drifts away from the one the
# backend signs with, and every join starts failing with
#   INVALID_TOKEN_OR_SIGNATURE  -> HTTP 502 on /api/live-classes/:id/join
#   (toast: "The classroom server did not accept the room ...")
#
# This script is the post-deploy repair. It is idempotent: on an already-correct
# deployment it prints "no changes" and restarts nothing.
#
# What it does
# ------------
#   1. Reads the real secret from the deployment's .env (never prints it).
#   2. Points config.local.yaml and recorder-config.local.yaml at the public
#      origin, and aligns both API secrets with the backend's.
#   3. Keeps the LiveKit key secret identical in config.local.yaml and
#      livekit.yaml. It COPIES an existing secret; it never generates one.
#      Precedence: LIVEKIT_API_SECRET in root .env (the durable, redeploy-safe
#      location) -> a real value in config.local.yaml -> a real value in
#      livekit.yaml -> a matching placeholder pair. A secret that only lives in
#      the tracked YAML is the bug this script exists for: `git checkout` during
#      a deploy reverts it, so put the real value in root .env.
#      If both files still hold the SAME repository placeholder, it keeps that
#      pair in sync and prints a SECURITY warning instead of failing: the
#      classroom works, but the secret is public and must be rotated.
#      LIVEKIT_API_KEY in root .env, when set, overrides the key name from
#      config.local.yaml (LiveKit rewrites keys only when the name changes, so
#      livekit.yaml is really the source of truth for the key name).
#   4. Makes sure <domain>:host-gateway is in extra_hosts, so the server and
#      the recorder can reach the host nginx over HTTPS.
#   5. Makes sure acadynex/plugnmeet-recorder:local exists.
#   6. Recreates only the classroom services whose files changed, then checks
#      /meet/ and the container states.
#
# It never edits .env or backend/.env, and never generates a secret. It only
# copies an existing value between the files that must agree (or keeps a
# matching placeholder pair in sync, with a warning).
#
# Usage (on the deployment host, from anywhere):
#   ./server-scripts/configure-classroom.sh
#   ./server-scripts/configure-classroom.sh --check        # report, write nothing
#   ./server-scripts/configure-classroom.sh --no-restart   # write, don't restart
#   PUBLIC_URL=https://acadynex.vita-m.com ./server-scripts/configure-classroom.sh
#
# Exit codes: 0 healthy/configured, 1 drift or unhealthy, 2 usage/precondition.
#
# After it runs, the ONLY thing left outside the host is the cloud firewall:
# inbound udp 41000-41999 and tcp 7881 for LiveKit media. Do not publish
# 7880/7883; they stay behind nginx on 443.
# =============================================================================
set -euo pipefail
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

# Fresh hosts track only *.example templates; create the real files if absent.
bash "$SCRIPT_DIR/bootstrap-classroom-configs.sh"

ROOT_ENV="$APP_DIR/.env"
BACKEND_ENV="$APP_DIR/backend/.env"
CONFIG="$APP_DIR/infrastructure/plugnmeet/config.local.yaml"
RECORDER_CONFIG="$APP_DIR/infrastructure/plugnmeet/recorder-config.local.yaml"
LIVEKIT="$APP_DIR/infrastructure/plugnmeet/livekit.yaml"
INFRA_COMPOSE="$APP_DIR/infrastructure/plugnmeet/docker-compose.yml"
ROOT_COMPOSE="$APP_DIR/docker-compose.yml"
CLIENT_DIST="$APP_DIR/infrastructure/plugnmeet/client/dist"

MODE=apply
NO_RESTART=0
CHANGES=0

if [ -t 1 ]; then
  C_RED=$'\033[31m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'
  C_BLUE=$'\033[34m'; C_RESET=$'\033[0m'
else
  C_RED=""; C_GREEN=""; C_YELLOW=""; C_BLUE=""; C_RESET=""
fi

red()    { printf '%s%s%s\n' "$C_RED" "$*" "$C_RESET"; }
green()  { printf '%s%s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
warn()   { printf '%s%s%s\n' "$C_YELLOW" "$*" "$C_RESET"; }
info()   { printf '%s%s%s\n' "$C_BLUE" "$*" "$C_RESET"; }
die()    { red "ERROR: $*"; exit 2; }

usage() {
  awk 'NR > 1 { if ($0 !~ /^#/) exit; sub(/^# ?/, ""); print }' "${BASH_SOURCE[0]}"
  exit 0
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --check|--dry-run) MODE=check ;;
    --no-restart)      NO_RESTART=1 ;;
    -h|--help)         usage ;;
    *) die "unknown argument: $1 (try --help)" ;;
  esac
  shift
done

# -----------------------------------------------------------------------------
# Small helpers
# -----------------------------------------------------------------------------

# Read KEY=value from a dotenv file, stripping quotes. Never fails the script.
env_get() {
  local file="$1" key="$2" value=""
  if [ -f "$file" ]; then
    value=$(grep -E "^[[:space:]]*${key}=" "$file" 2>/dev/null \
      | tail -1 \
      | sed -E "s/^[[:space:]]*${key}=//" \
      | sed -E 's/^["'\'']//; s/["'\'']$//' \
      || true)
  fi
  printf '%s' "$value"
}

mask() {
  local v="$1"
  if [ -z "$v" ]; then printf '(unset)'; return; fi
  local len=${#v}
  if [ "$len" -le 12 ]; then
    printf '%s…(%s chars)' "${v:0:4}" "$len"
  else
    printf '%s…%s (%s chars)' "${v:0:6}" "${v: -4}" "$len"
  fi
}

is_placeholder() {
  case "$1" in
    ""|CHANGE_ME*|changeme*|CHANGEME*|REPLACE_WITH*|REPLACE_ME*|replace_with*) return 0 ;;
    *) return 1 ;;
  esac
}

valid_secret() {
  [ "${#1}" -ge 32 ] && ! is_placeholder "$1"
}

# Escape a value for a YAML double-quoted scalar.
yaml_dq() {
  local v="$1"
  v=${v//\\/\\\\}
  v=${v//\"/\\\"}
  printf '%s' "$v"
}

# --- section-aware YAML access ------------------------------------------------
# All of these track the current TOP-LEVEL key (column 0), so the `secret:` in
# `client:` is never confused with the `secret:` in `livekit_info:`.

has_top_key() {
  local file="$1" section="$2" key="$3"
  awk -v section="$section" -v key="$key" '
    BEGIN { in_sec = 0; found = 0 }
    {
      if ($0 ~ /^[A-Za-z_][A-Za-z0-9_]*:/) {
        name = $0; sub(/:.*/, "", name)
        in_sec = ($0 ~ ("^" name ":[[:space:]]*$") && name == section)
        next
      }
      if (in_sec) {
        match($0, /^[[:space:]]*/)
        rest = substr($0, RLENGTH + 1)
        if (index(rest, key ":") == 1) { found = 1; exit 0 }
      }
    }
    END { exit(found ? 0 : 1) }
  ' "$file"
}

yaml_get_top_scalar() {
  local file="$1" section="$2" key="$3"
  awk -v section="$section" -v key="$key" -v sq="'" '
    BEGIN { in_sec = 0; done = 0 }
    function clean(line) {
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", line)
      sub(/[[:space:]]+#.*$/, "", line)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", line)
      if (substr(line, 1, 1) == "\"" && substr(line, length(line), 1) == "\"")
        line = substr(line, 2, length(line) - 2)
      else if (substr(line, 1, 1) == sq && substr(line, length(line), 1) == sq)
        line = substr(line, 2, length(line) - 2)
      return line
    }
    {
      if ($0 ~ /^[A-Za-z_][A-Za-z0-9_]*:/) {
        name = $0; sub(/:.*/, "", name)
        in_sec = ($0 ~ ("^" name ":[[:space:]]*$") && name == section)
        next
      }
      if (in_sec) {
        match($0, /^[[:space:]]*/)
        rest = substr($0, RLENGTH + 1)
        if (index(rest, key ":") == 1) {
          value = substr(rest, length(key) + 2)
          print clean(value)
          done = 1
          exit 0
        }
      }
    }
    END { exit(done ? 0 : 1) }
  ' "$file"
}

set_top_scalar() {
  # $6 = raw (1 = write the value unquoted). Booleans and numbers must NOT be
  # quoted: gopkg.in/yaml.v3 only coerces the 1.1 bool words (y/yes/on/…), so
  # `enabled: "true"` is a type error and the meeting server refuses to boot.
  local file="$1" section="$2" key="$3" value="$4" raw="${5:-0}" tmp
  tmp=$(mktemp)
  NEW_VALUE="$value" awk -v section="$section" -v key="$key" -v raw="$raw" '
    BEGIN { in_sec = 0; done = 0 }
    {
      if ($0 ~ /^[A-Za-z_][A-Za-z0-9_]*:/) {
        name = $0; sub(/:.*/, "", name)
        print
        in_sec = ($0 ~ ("^" name ":[[:space:]]*$") && name == section)
        next
      }
      if (in_sec) {
        match($0, /^[[:space:]]*/)
        indent = substr($0, 1, RLENGTH)
        rest = substr($0, RLENGTH + 1)
        if (index(rest, key ":") == 1) {
          if (raw == "1") print indent key ": " ENVIRON["NEW_VALUE"]
          else            print indent key ": \"" ENVIRON["NEW_VALUE"] "\""
          done = 1
          next
        }
      }
      print
    }
    END { exit(done ? 0 : 42) }
  ' "$file" > "$tmp" || { rm -f "$tmp"; return 1; }
  cat "$tmp" > "$file"
  rm -f "$tmp"
}

insert_top_key() {
  local file="$1" section="$2" key="$3" value="$4" raw="${5:-0}" tmp
  tmp=$(mktemp)
  NEW_VALUE="$value" awk -v section="$section" -v key="$key" -v raw="$raw" '
    BEGIN { done = 0 }
    {
      if ($0 ~ /^[A-Za-z_][A-Za-z0-9_]*:/) {
        name = $0; sub(/:.*/, "", name)
        if (name == section && $0 ~ ("^" name ":[[:space:]]*$")) {
          print
          if (raw == "1") print "  " key ": " ENVIRON["NEW_VALUE"]
          else            print "  " key ": \"" ENVIRON["NEW_VALUE"] "\""
          done = 1
          next
        }
      }
      print
    }
    END { exit(done ? 0 : 42) }
  ' "$file" > "$tmp" || { rm -f "$tmp"; return 1; }
  cat "$tmp" > "$file"
  rm -f "$tmp"
}

yaml_get_list_first() {
  local file="$1" section="$2" key="$3"
  awk -v section="$section" -v key="$key" -v sq="'" '
    BEGIN { in_sec = 0; in_list = 0; done = 0 }
    function clean(line) {
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", line)
      sub(/[[:space:]]+#.*$/, "", line)
      gsub(/^[[:space:]]+|[[:space:]]+$/, "", line)
      if (substr(line, 1, 1) == "\"" && substr(line, length(line), 1) == "\"")
        line = substr(line, 2, length(line) - 2)
      else if (substr(line, 1, 1) == sq && substr(line, length(line), 1) == sq)
        line = substr(line, 2, length(line) - 2)
      return line
    }
    {
      if ($0 ~ /^[A-Za-z_][A-Za-z0-9_]*:/) {
        name = $0; sub(/:.*/, "", name)
        in_sec = ($0 ~ ("^" name ":[[:space:]]*$") && name == section)
        in_list = 0
        next
      }
      if (in_sec) {
        match($0, /^[[:space:]]*/)
        rest = substr($0, RLENGTH + 1)
        if (!in_list && index(rest, key ":") == 1 && rest ~ ("^" key ":[[:space:]]*$")) {
          in_list = 1
          next
        }
        if (in_list) {
          if (rest ~ /^-[[:space:]]*/) {
            value = rest; sub(/^-[[:space:]]*/, "", value)
            print clean(value)
            done = 1
            exit 0
          }
          if (rest ~ /^[A-Za-z_]/) in_list = 0
        }
      }
    }
    END { exit(done ? 0 : 1) }
  ' "$file"
}

set_list_first() {
  local file="$1" section="$2" key="$3" value="$4" tmp
  tmp=$(mktemp)
  NEW_VALUE="$value" awk -v section="$section" -v key="$key" '
    BEGIN { in_sec = 0; in_list = 0; done = 0 }
    {
      if ($0 ~ /^[A-Za-z_][A-Za-z0-9_]*:/) {
        name = $0; sub(/:.*/, "", name)
        print
        in_sec = ($0 ~ ("^" name ":[[:space:]]*$") && name == section)
        in_list = 0
        next
      }
      if (in_sec) {
        match($0, /^[[:space:]]*/)
        indent = substr($0, 1, RLENGTH)
        rest = substr($0, RLENGTH + 1)

        if (!in_list && index(rest, key ":") == 1) {
          if (rest ~ ("^" key ":[[:space:]]*\\[\\][[:space:]]*$")) {
            print indent key ":"
            print indent "  - \"" ENVIRON["NEW_VALUE"] "\""
            done = 1
            next
          }
          if (rest ~ ("^" key ":[[:space:]]*$")) {
            print
            in_list = 1
            next
          }
        }
        if (in_list && !done && rest ~ /^-[[:space:]]*/) {
          print indent "- \"" ENVIRON["NEW_VALUE"] "\""
          done = 1
          in_list = 0
          next
        }
        if (in_list && rest ~ /^[A-Za-z_]/) in_list = 0
      }
      print
    }
    END { exit(done ? 0 : 42) }
  ' "$file" > "$tmp" || { rm -f "$tmp"; return 1; }
  cat "$tmp" > "$file"
  rm -f "$tmp"
}

# --- compose extra_hosts -----------------------------------------------------

has_extra_host() {
  local file="$1" service="$2" needle="$3"
  # The needle is "domain:host-gateway" but the file uses map form
  # ("domain: host-gateway", with a space). Match the domain either way, or
  # every deploy appends a duplicate — and a list-form line next to map-form
  # lines is invalid YAML that breaks ALL compose commands (2026-11-17).
  awk -v service="$service" -v needle="$needle" '
    BEGIN { in_service = 0; found = 0; dom = needle; sub(/:host-gateway$/, "", dom) }
    {
      if ($0 ~ /^[A-Za-z_][A-Za-z0-9_]*:/) { in_service = 0 }
      if ($0 ~ /^  [A-Za-z0-9_-]+:[[:space:]]*$/) {
        name = $0; sub(/^  /, "", name); sub(/:.*/, "", name)
        in_service = (name == service)
      }
      if (in_service && (index($0, needle) > 0 || index($0, dom) > 0)) { found = 1; exit 0 }
    }
    END { exit(found ? 0 : 1) }
  ' "$file"
}

add_extra_host() {
  local file="$1" service="$2" needle="$3" tmp
  tmp=$(mktemp)
  # Map form, matching the file (Compose v5 requires it; a list-form line next
  # to map-form lines is a YAML syntax error — see has_extra_host).
  NEW_DOMAIN="${needle%%:*}" awk -v service="$service" '
    BEGIN { in_service = 0; done = 0 }
    {
      if ($0 ~ /^[A-Za-z_][A-Za-z0-9_]*:/) { in_service = 0; print; next }
      if ($0 ~ /^  [A-Za-z0-9_-]+:[[:space:]]*$/) {
        name = $0; sub(/^  /, "", name); sub(/:.*/, "", name)
        in_service = (name == service)
        print; next
      }
      if (in_service && !done && $0 ~ /^    extra_hosts:[[:space:]]*$/) {
        print
        print "      " ENVIRON["NEW_DOMAIN"] ": host-gateway"
        done = 1
        next
      }
      print
    }
    END { exit(done ? 0 : 42) }
  ' "$file" > "$tmp" || { rm -f "$tmp"; return 1; }
  cat "$tmp" > "$file"
  rm -f "$tmp"
}

# -----------------------------------------------------------------------------
# Docker access
# -----------------------------------------------------------------------------

DOCKER=()
if docker info >/dev/null 2>&1; then
  DOCKER=(docker)
elif command -v sudo >/dev/null 2>&1 && sudo -n docker info >/dev/null 2>&1; then
  DOCKER=(sudo -n docker)
else
  if [ "$MODE" = apply ]; then
    die "cannot talk to Docker (tried docker and sudo -n docker)"
  fi
  warn "Docker is not accessible; --check will only inspect files."
fi

docker_available() { [ "${#DOCKER[@]}" -gt 0 ]; }

# ── Detect WHICH deployment is actually running (docs/upgrade/04 F28) ────────
# The repo carries two compose projects: the root one (mounts
# config.local.yaml) and infrastructure/plugnmeet (mounts config.yaml). This
# script used to repair the LOCAL files and drive the ROOT project even when
# the RUNNING stack was the infra one — the repairs never reached the
# containers, and the drift warning below (which only greps file content)
# stayed silent. Ask the running container what it actually mounted, repair
# THAT file, and drive ITS project.
RUNNING_PROJECT_DIR=""
RUNNING_CONFIG_SRC=""
if docker_available; then
  RUNNING_PROJECT_DIR="$("${DOCKER[@]}" inspect plugnmeet-server     --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' 2>/dev/null || true)"
  RUNNING_CONFIG_SRC="$("${DOCKER[@]}" inspect plugnmeet-server     --format '{{range .Mounts}}{{if eq .Destination "/app/config.yaml"}}{{.Source}}{{end}}{{end}}' 2>/dev/null || true)"
fi
PROJECT_DIR="$APP_DIR"
if [ -n "$RUNNING_CONFIG_SRC" ] && [ -f "$RUNNING_CONFIG_SRC" ]; then
  case "$RUNNING_CONFIG_SRC" in
    */config.local.yaml)
      CONFIG="$RUNNING_CONFIG_SRC"
      RECORDER_CONFIG="${RUNNING_CONFIG_SRC%config.local.yaml}recorder-config.local.yaml" ;;
    */config.yaml)
      CONFIG="$RUNNING_CONFIG_SRC"
      RECORDER_CONFIG="${RUNNING_CONFIG_SRC%config.yaml}recorder-config.yaml" ;;
  esac
  info "running classroom mounts $(basename "$CONFIG") — repairing that file"
fi
if [ -n "$RUNNING_PROJECT_DIR" ] && [ -d "$RUNNING_PROJECT_DIR" ]; then
  PROJECT_DIR="$RUNNING_PROJECT_DIR"
  info "driving the running compose project: $PROJECT_DIR"
fi

run_compose() {
  ( cd "$PROJECT_DIR" && "${DOCKER[@]}" compose "$@" )
}

image_exists() {
  docker_available && "${DOCKER[@]}" image inspect "$1" >/dev/null 2>&1
}

container_running() {
  local name="$1" state
  docker_available || return 1
  state=$("${DOCKER[@]}" inspect -f '{{.State.Status}}' "$name" 2>/dev/null || true)
  [ "$state" = "running" ]
}

# -----------------------------------------------------------------------------
# Apply one scalar and log it
# -----------------------------------------------------------------------------

apply_scalar() {
  # $6 = secret (mask it), $7 = raw (write unquoted — booleans/numbers).
  local file="$1" section="$2" key="$3" value="$4" label="$5" secret="${6:-0}" raw="${7:-0}"
  local old display
  if has_top_key "$file" "$section" "$key"; then
    old=$(yaml_get_top_scalar "$file" "$section" "$key" || true)
    if [ "$old" = "$value" ]; then
      return 0
    fi
    set_top_scalar "$file" "$section" "$key" "$value" "$raw" \
      || die "could not update $section.$key ($label)"
    if [ "$secret" -eq 1 ]; then
      display="$(mask "$old") -> $(mask "$value")"
    else
      display="$value"
    fi
  else
    insert_top_key "$file" "$section" "$key" "$value" "$raw" \
      || die "could not insert $section.$key ($label)"
    if [ "$secret" -eq 1 ]; then
      display="(missing) -> $(mask "$value")"
    else
      display="(missing) -> $value"
    fi
  fi

  printf '  %-11s %s: %s\n' "$VERB" "$label" "$display"
  CHANGES=$((CHANGES + 1))
}

apply_list_first() {
  local file="$1" section="$2" key="$3" value="$4" label="$5"
  local old
  old=$(yaml_get_list_first "$file" "$section" "$key" || true)
  if [ "$old" = "$value" ]; then
    return 0
  fi
  set_list_first "$file" "$section" "$key" "$value" \
    || die "could not update $section.$key ($label)"
  printf '  %-11s %s: %s\n' "$VERB" "$label" "$value"
  CHANGES=$((CHANGES + 1))
}

apply_extra_host() {
  local file="$1" service="$2" entry="$3"
  if has_extra_host "$file" "$service" "$entry"; then
    return 0
  fi
  add_extra_host "$file" "$service" "$entry" \
    || die "could not add $entry to $service.extra_hosts in infrastructure/plugnmeet/docker-compose.yml"
  printf '  %-11s docker-compose.yml: %s.extra_hosts += %s\n' "$VERB" "$service" "$entry"
  CHANGES=$((CHANGES + 1))
}

# -----------------------------------------------------------------------------
# Preconditions
# -----------------------------------------------------------------------------

for f in "$CONFIG" "$RECORDER_CONFIG" "$LIVEKIT" "$INFRA_COMPOSE" "$ROOT_COMPOSE"; do
  [ -f "$f" ] || die "missing required file: $f"
done

PUBLIC_URL="${PUBLIC_URL:-$(env_get "$ROOT_ENV" LMS_PUBLIC_URL)}"
if [ -z "$PUBLIC_URL" ]; then
  PUBLIC_URL="$(env_get "$ROOT_ENV" FRONTEND_URL)"
fi
if [ -z "$PUBLIC_URL" ]; then
  die "cannot determine the public origin; set LMS_PUBLIC_URL in $ROOT_ENV or pass PUBLIC_URL=..."
fi
PUBLIC_URL="${PUBLIC_URL%/}"

case "$PUBLIC_URL" in
  http://*|https://*) ;;
  *) die "PUBLIC_URL must start with http:// or https:// (got: $PUBLIC_URL)" ;;
esac

AUTHORITY="${PUBLIC_URL#*://}"
AUTHORITY="${AUTHORITY%%/*}"
HOST_ONLY="${AUTHORITY%%:*}"
case "$HOST_ONLY" in
  localhost|127.*|0.0.0.0|::1|host.docker.internal|*.local)
    if [ "$MODE" = apply ]; then
      die "refusing to write deployment settings for a local origin ($PUBLIC_URL).
Set LMS_PUBLIC_URL to the deployed origin, or use --check to inspect a laptop."
    fi
    warn "Local origin detected ($PUBLIC_URL); reporting deployment drift only."
    ;;
esac

SCHEME="${PUBLIC_URL%%:*}"
case "$SCHEME" in
  https) WS_SCHEME=wss ;;
  http)  WS_SCHEME=ws ;;
  *) die "unsupported scheme: $SCHEME" ;;
esac

DOMAIN="${AUTHORITY%%:*}"
LIVEKIT_PUBLIC_URL="$PUBLIC_URL/livekit"
NATS_WS_URL="$WS_SCHEME://$AUTHORITY/ws"
MEET_PUBLIC_URL="$PUBLIC_URL/meet/"
RECORDER_JOIN_HOST="$PUBLIC_URL/meet/?access_token="
EXTRA_HOST_ENTRY="$DOMAIN:host-gateway"

# --- backend api key + secret ------------------------------------------------

PNM_KEY="$(env_get "$ROOT_ENV" PLUGNMEET_API_KEY)"
if [ -z "$PNM_KEY" ]; then
  PNM_KEY="$(env_get "$BACKEND_ENV" PLUGNMEET_API_KEY)"
fi
if [ -z "$PNM_KEY" ] || is_placeholder "$PNM_KEY"; then
  PNM_KEY="ACADYNEX_PLUGNMEET_KEY"
fi

SECRET_SOURCE="root .env"
PNM_SECRET="$(env_get "$ROOT_ENV" PLUGNMEET_API_SECRET)"
if ! valid_secret "$PNM_SECRET"; then
  PNM_SECRET="$(env_get "$BACKEND_ENV" PLUGNMEET_API_SECRET)"
  SECRET_SOURCE="backend/.env"
fi
if ! valid_secret "$PNM_SECRET" && docker_available && container_running acadynex-backend; then
  PNM_SECRET=$("${DOCKER[@]}" exec acadynex-backend printenv PLUGNMEET_API_SECRET 2>/dev/null | tr -d '\r\n' || true)
  SECRET_SOURCE="the running backend container"
fi
if ! valid_secret "$PNM_SECRET"; then
  die "no usable PLUGNMEET_API_SECRET (>=32 chars, not a placeholder) in $ROOT_ENV, $BACKEND_ENV, or the backend container.
Refusing to invent one: it must also be what the backend signs with."
fi
if [ "$SECRET_SOURCE" != "root .env" ]; then
  warn "PLUGNMEET_API_SECRET in root .env is missing/placeholder; using $SECRET_SOURCE."
  warn "Fix root .env too, or the backend will drift back on its next recreate."
fi

if docker_available && container_running acadynex-backend; then
  BACKEND_EFFECTIVE_SECRET=$("${DOCKER[@]}" exec acadynex-backend printenv PLUGNMEET_API_SECRET 2>/dev/null | tr -d '\r\n' || true)
  if [ -n "$BACKEND_EFFECTIVE_SECRET" ] && [ "$BACKEND_EFFECTIVE_SECRET" != "$PNM_SECRET" ]; then
    warn "The RUNNING backend signs with a different secret than $SECRET_SOURCE."
    warn "After this script, recreate it so both sides agree:"
    warn "  docker compose up -d --no-deps --force-recreate backend"
  fi
fi

# --- livekit key name + secret ------------------------------------------------

LIVEKIT_KEY_NAME="$(yaml_get_top_scalar "$CONFIG" livekit_info api_key || true)"
if [ -z "$LIVEKIT_KEY_NAME" ] || is_placeholder "$LIVEKIT_KEY_NAME"; then
  LIVEKIT_KEY_NAME="ACADYNEX_LIVEKIT_KEY"
fi

ENV_LIVEKIT_KEY="$(env_get "$ROOT_ENV" LIVEKIT_API_KEY)"
if valid_secret "$ENV_LIVEKIT_KEY" && [ "$ENV_LIVEKIT_KEY" != "$LIVEKIT_KEY_NAME" ]; then
  warn "LIVEKIT_API_KEY in root .env ($ENV_LIVEKIT_KEY) differs from config.local.yaml's"
  warn "livekit_info.api_key ($LIVEKIT_KEY_NAME); keeping $LIVEKIT_KEY_NAME."
fi

ENV_LIVEKIT_SECRET="$(env_get "$ROOT_ENV" LIVEKIT_API_SECRET)"
CONFIG_LK_SECRET="$(yaml_get_top_scalar "$CONFIG" livekit_info secret || true)"
LIVEKIT_YAML_SECRET="$(yaml_get_top_scalar "$LIVEKIT" keys "$LIVEKIT_KEY_NAME" || true)"

LIVEKIT_SECRET_SOURCE=""
LIVEKIT_PLACEHOLDER=0
if valid_secret "$ENV_LIVEKIT_SECRET"; then
  # The durable location. The tracked YAML is reverted by every deploy, so a
  # secret that lives only there comes back as a placeholder.
  LIVEKIT_SECRET="$ENV_LIVEKIT_SECRET"
  LIVEKIT_SECRET_SOURCE="root .env (LIVEKIT_API_SECRET)"
elif [ -n "$ENV_LIVEKIT_SECRET" ]; then
  warn "LIVEKIT_API_SECRET in root .env is not usable (placeholder or shorter than 32 chars); ignoring it."
fi

if [ -z "$LIVEKIT_SECRET_SOURCE" ]; then
  if valid_secret "$CONFIG_LK_SECRET"; then
    LIVEKIT_SECRET="$CONFIG_LK_SECRET"
    LIVEKIT_SECRET_SOURCE="config.local.yaml"
    warn "The LiveKit secret only exists in tracked YAML, which the next deploy will revert."
    warn "Make it durable: add LIVEKIT_API_SECRET=<value> to root .env."
  elif valid_secret "$LIVEKIT_YAML_SECRET"; then
    LIVEKIT_SECRET="$LIVEKIT_YAML_SECRET"
    LIVEKIT_SECRET_SOURCE="livekit.yaml"
    warn "The LiveKit secret only exists in tracked YAML, which the next deploy will revert."
    warn "Make it durable: add LIVEKIT_API_SECRET=<value> to root .env."
  elif [ -n "$CONFIG_LK_SECRET" ] && [ "$CONFIG_LK_SECRET" = "$LIVEKIT_YAML_SECRET" ]; then
    # Both sides still hold the same repository placeholder. They authenticate
    # against each other, so leaving them alone keeps the classroom working;
    # inventing or generating a value here would be worse.
    LIVEKIT_SECRET="$CONFIG_LK_SECRET"
    LIVEKIT_SECRET_SOURCE="matching placeholder in both files"
    LIVEKIT_PLACEHOLDER=1
  else
    die "no usable LiveKit secret in root .env (LIVEKIT_API_SECRET), config.local.yaml
(livekit_info.secret) or livekit.yaml (keys.$LIVEKIT_KEY_NAME), and the two files do not match.
Set LIVEKIT_API_SECRET in root .env first; this script refuses to generate one."
  fi
fi

if [ "$LIVEKIT_SECRET_SOURCE" != "matching placeholder in both files" ] \
   && valid_secret "$CONFIG_LK_SECRET" && valid_secret "$LIVEKIT_YAML_SECRET" \
   && [ "$CONFIG_LK_SECRET" != "$LIVEKIT_YAML_SECRET" ]; then
  warn "LiveKit secrets differ; using the one in $LIVEKIT_SECRET_SOURCE and syncing both YAML files."
fi

if [ "$LIVEKIT_PLACEHOLDER" -eq 1 ]; then
  warn "SECURITY: the LiveKit API secret is the repository placeholder in BOTH files."
  warn "It matches, so LiveKit authentication works, but the value is public in git."
  warn "Before production use, generate a secret and store it in root .env:"
  warn "  LIVEKIT_API_SECRET=<openssl rand -base64 32>"
  warn "then re-run this script; it copies that value into both YAML files."
fi

# -----------------------------------------------------------------------------
# Work on copies; write only when something actually changed
# -----------------------------------------------------------------------------

WORKDIR="$(mktemp -d)"
trap 'rm -rf "$WORKDIR"' EXIT

cp "$CONFIG"          "$WORKDIR/config.yaml"
cp "$RECORDER_CONFIG" "$WORKDIR/recorder-config.yaml"
cp "$LIVEKIT"         "$WORKDIR/livekit.yaml"
cp "$INFRA_COMPOSE"   "$WORKDIR/docker-compose.yml"

STAMP="$(date +%Y%m%d%H%M%S)"
if [ "$MODE" = check ]; then VERB="would"; else VERB="updated"; fi

info "Classroom deployment configuration"
printf '  origin          : %s\n' "$PUBLIC_URL"
printf '  api secret      : %s from %s\n' "$(mask "$PNM_SECRET")" "$SECRET_SOURCE"
if [ "$LIVEKIT_PLACEHOLDER" -eq 1 ]; then
  printf '  livekit secret  : PLACEHOLDER (matching; rotate before production)\n'
else
  printf '  livekit secret  : %s from %s\n' "$(mask "$LIVEKIT_SECRET")" "$LIVEKIT_SECRET_SOURCE"
fi
echo

apply_scalar "$WORKDIR/config.yaml" client api_key "$PNM_KEY" \
  "config.local.yaml: client.api_key"
apply_scalar "$WORKDIR/config.yaml" client secret "$PNM_SECRET" \
  "config.local.yaml: client.secret" 1
apply_scalar "$WORKDIR/config.yaml" livekit_info host "$LIVEKIT_PUBLIC_URL" \
  "config.local.yaml: livekit_info.host"
apply_scalar "$WORKDIR/config.yaml" livekit_info api_key "$LIVEKIT_KEY_NAME" \
  "config.local.yaml: livekit_info.api_key"
apply_scalar "$WORKDIR/config.yaml" livekit_info secret "$LIVEKIT_SECRET" \
  "config.local.yaml: livekit_info.secret" 1
apply_list_first "$WORKDIR/config.yaml" nats_info nats_ws_urls "$NATS_WS_URL" \
  "config.local.yaml: nats_info.nats_ws_urls[0]"

# Phase 8 #3: the host's config.local.yaml is restored from the pre-deploy
# backup on every extract, so a repo-side `analytics_settings.enabled: true`
# never reaches it. Enforce it here (idempotent: no change, no restart) or the
# meeting server silently keeps skipping the room-end export.
# (insert_top_key can only fill in a key under a section header that is
# already there, so a config with no analytics_settings block gets it first.)
if ! grep -q '^analytics_settings:' "$WORKDIR/config.yaml"; then
  printf '\nanalytics_settings:\n  enabled: true\n' >> "$WORKDIR/config.yaml"
  printf '  %-11s %s\n' "$VERB" "config.local.yaml: analytics_settings (added)"
  CHANGES=$((CHANGES + 1))
fi
apply_scalar "$WORKDIR/config.yaml" analytics_settings enabled "true" \
  "config.local.yaml: analytics_settings.enabled" 0 1

apply_scalar "$WORKDIR/recorder-config.yaml" plugNmeet_info api_key "$PNM_KEY" \
  "recorder-config.local.yaml: plugNmeet_info.api_key"
apply_scalar "$WORKDIR/recorder-config.yaml" plugNmeet_info api_secret "$PNM_SECRET" \
  "recorder-config.local.yaml: plugNmeet_info.api_secret" 1
apply_scalar "$WORKDIR/recorder-config.yaml" plugNmeet_info join_host "$RECORDER_JOIN_HOST" \
  "recorder-config.local.yaml: plugNmeet_info.join_host"

apply_scalar "$WORKDIR/livekit.yaml" keys "$LIVEKIT_KEY_NAME" "$LIVEKIT_SECRET" \
  "livekit.yaml: keys.$LIVEKIT_KEY_NAME" 1
apply_scalar "$WORKDIR/livekit.yaml" webhook api_key "$LIVEKIT_KEY_NAME" \
  "livekit.yaml: webhook.api_key"

apply_extra_host "$WORKDIR/docker-compose.yml" plugnmeet-server "$EXTRA_HOST_ENTRY"
apply_extra_host "$WORKDIR/docker-compose.yml" plugnmeet-recorder "$EXTRA_HOST_ENTRY"

commit_file() {
  local work="$1" real="$2" backup
  if cmp -s "$work" "$real"; then
    return 1
  fi
  if [ "$MODE" = apply ]; then
    backup="$real.bak.$STAMP"
    cp -p "$real" "$backup" 2>/dev/null || cp "$real" "$backup"
    chmod 600 "$backup" 2>/dev/null || true
    cat "$work" > "$real"
    info "Wrote $(basename "$real") (backup: $(basename "$backup"))"
  fi
  return 0
}

SERVER_CHANGED=0
RECORDER_CHANGED=0
LIVEKIT_CHANGED=0
COMPOSE_CHANGED=0

if commit_file "$WORKDIR/config.yaml" "$CONFIG"; then SERVER_CHANGED=1; fi
if commit_file "$WORKDIR/recorder-config.yaml" "$RECORDER_CONFIG"; then RECORDER_CHANGED=1; fi
if commit_file "$WORKDIR/livekit.yaml" "$LIVEKIT"; then LIVEKIT_CHANGED=1; fi
if commit_file "$WORKDIR/docker-compose.yml" "$INFRA_COMPOSE"; then COMPOSE_CHANGED=1; fi

if [ "$CHANGES" -eq 0 ]; then
  green "No classroom configuration changes needed."
elif [ "$MODE" = check ]; then
  warn "$CHANGES drift(s) detected."
else
  green "Applied $CHANGES configuration change(s)."
fi
echo

# -----------------------------------------------------------------------------
# Recorder image used by the root compose override
# -----------------------------------------------------------------------------

IMAGE_CHANGED=0
LOCAL_RECORDER_IMAGE="acadynex/plugnmeet-recorder:local"
if docker_available && ! image_exists "$LOCAL_RECORDER_IMAGE"; then
  # BUILD from the vendored source (v2.3.2 + the xvfb cold-start fix). The old
  # behaviour pulled the published image and retagged it as :local — shipping
  # the UNFIXED recorder (cold-start "Missing X server" aborts) under the tag
  # that is supposed to carry the patch (docs/upgrade/04 F15).
  if [ "$MODE" = check ]; then
    warn "$LOCAL_RECORDER_IMAGE is missing (would build it from infrastructure/plugNmeet-recorder)."
    CHANGES=$((CHANGES + 1))
  else
    info "Building $LOCAL_RECORDER_IMAGE from the vendored recorder source"
    ( cd "$APP_DIR" && "${DOCKER[@]}" build         -f infrastructure/plugNmeet-recorder/docker-build/Dockerfile.local         -t "$LOCAL_RECORDER_IMAGE" infrastructure/plugNmeet-recorder )
    green "Built $LOCAL_RECORDER_IMAGE"
    IMAGE_CHANGED=1
  fi
fi

# -----------------------------------------------------------------------------
# A vendored client must be present; config alone cannot serve /meet/
# -----------------------------------------------------------------------------

if [ ! -f "$CLIENT_DIST/index.html" ]; then
  warn "The vendored classroom client is missing: $CLIENT_DIST/index.html"
  warn "Upload infrastructure/plugnmeet/client/dist from the repo (it is the"
  warn "read-only /app/client/dist mount). /meet/ will not work without it."
fi

if ! grep -q 'config.local.yaml:/app/config.yaml' "$ROOT_COMPOSE" 2>/dev/null; then
  warn "The root docker-compose.yml does not mount config.local.yaml."
  warn "The deployment is not using the file this script repaired."
fi

# -----------------------------------------------------------------------------
# Restart / start only what is needed
# -----------------------------------------------------------------------------

NEED_START=0
for c in plugnmeet-server plugnmeet-recorder plugnmeet-livekit \
         plugnmeet-nats plugnmeet-redis plugnmeet-mariadb; do
  if ! container_running "$c"; then NEED_START=1; fi
done

RESTARTED=0
if [ "$MODE" = apply ] && [ "$NO_RESTART" -eq 0 ] && docker_available; then
  if [ "$NEED_START" -eq 1 ]; then
    info "Classroom stack is not fully running; starting it."
    run_compose up -d --force-recreate plugnmeet-server plugnmeet-recorder livekit
    RESTARTED=1
  elif [ "$SERVER_CHANGED" -eq 1 ] || [ "$RECORDER_CHANGED" -eq 1 ] \
       || [ "$LIVEKIT_CHANGED" -eq 1 ] || [ "$COMPOSE_CHANGED" -eq 1 ] \
       || [ "$IMAGE_CHANGED" -eq 1 ]; then
    SERVICES=()
    add_service() {
      local s
      for s in ${SERVICES[@]+"${SERVICES[@]}"}; do
        [ "$s" = "$1" ] && return 0
      done
      SERVICES+=("$1")
    }
    if [ "$SERVER_CHANGED" -eq 1 ] || [ "$COMPOSE_CHANGED" -eq 1 ]; then
      add_service plugnmeet-server
    fi
    if [ "$RECORDER_CHANGED" -eq 1 ] || [ "$COMPOSE_CHANGED" -eq 1 ] || [ "$IMAGE_CHANGED" -eq 1 ]; then
      add_service plugnmeet-recorder
    fi
    if [ "$LIVEKIT_CHANGED" -eq 1 ]; then
      add_service livekit
    fi
    info "Recreating: ${SERVICES[*]}"
    run_compose up -d --no-deps --force-recreate "${SERVICES[@]}"
    RESTARTED=1
  fi
elif [ "$MODE" = apply ] && [ "$NO_RESTART" -eq 1 ] \
     && { [ "$CHANGES" -gt 0 ] || [ "$NEED_START" -eq 1 ] || [ "$IMAGE_CHANGED" -eq 1 ]; }; then
  warn "--no-restart requested. Apply it yourself with:"
  warn "  docker compose up -d plugnmeet-server plugnmeet-recorder livekit"
fi

# -----------------------------------------------------------------------------
# Verify
# -----------------------------------------------------------------------------

FAIL=0

# ── config.local.yaml on a box without the LMS (docs/upgrade/04 F29) ─────────
# The local config's webhook targets http://backend:5001, which only resolves
# when the LMS compose project runs on THIS host. On a classroom-only server
# that name never resolves and every recording/room event is silently lost —
# the server stack expects infrastructure/plugnmeet/config.yaml there.
if grep -q 'http://backend:5001' "$CONFIG" 2>/dev/null; then
  if ! "${DOCKER[@]}" ps --format '{{.Names}}' 2>/dev/null | grep -q 'acadynex-backend'; then
    warn "$CONFIG points its webhook at http://backend:5001 but no acadynex-backend"
    warn "container runs on this host — plugNmeet webhooks would be LOST."
    warn "This looks like the LOCAL config deployed to a server; the server stack"
    warn "uses infrastructure/plugnmeet/config.yaml (webhook via host.docker.internal)."
    FAIL=1
  fi
fi

PNM_HOST_PORT="$(env_get "$ROOT_ENV" PLUGNMEET_PORT)"
[ -n "$PNM_HOST_PORT" ] || PNM_HOST_PORT=7880
FRONT_PORT="$(env_get "$ROOT_ENV" FRONTEND_HOST_PORT)"
[ -n "$FRONT_PORT" ] || FRONT_PORT=8080

wait_http() {
  local url="$1" timeout="${2:-60}" start
  start=$(date +%s)
  while :; do
    if curl -fsS --max-time 3 -o /dev/null "$url" 2>/dev/null; then
      return 0
    fi
    if [ $(( $(date +%s) - start )) -ge "$timeout" ]; then
      return 1
    fi
    sleep 2
  done
}

echo "Verification"
if wait_http "http://127.0.0.1:$PNM_HOST_PORT/" 60; then
  green "  ✓ plugNmeet server responds on 127.0.0.1:$PNM_HOST_PORT"
else
  red "  ✗ plugNmeet server does not respond on 127.0.0.1:$PNM_HOST_PORT"
  FAIL=1
fi

if curl -fsS --max-time 10 -o /dev/null "http://127.0.0.1:$FRONT_PORT/meet/" 2>/dev/null; then
  green "  ✓ /meet/ is served through the frontend on 127.0.0.1:$FRONT_PORT"
else
  red "  ✗ /meet/ is not served through the frontend on 127.0.0.1:$FRONT_PORT"
  FAIL=1
fi

if curl -fsS --max-time 15 -o /dev/null "$MEET_PUBLIC_URL" 2>/dev/null; then
  green "  ✓ $MEET_PUBLIC_URL responds"
else
  warn "  ! $MEET_PUBLIC_URL is not reachable from this host (nginx/TLS/firewall)."
fi

if docker_available; then
  for c in plugnmeet-server plugnmeet-recorder plugnmeet-livekit \
           plugnmeet-nats plugnmeet-redis plugnmeet-mariadb; do
    state=$("${DOCKER[@]}" inspect -f '{{.State.Status}}' "$c" 2>/dev/null || true)
    if [ "$state" = "running" ]; then
      green "  ✓ $c running"
    else
      red "  ✗ $c is ${state:-missing}"
      FAIL=1
    fi
  done

  if container_running acadynex-backend; then
    EFF_SERVER=$("${DOCKER[@]}" exec acadynex-backend printenv PLUGNMEET_SERVER_URL 2>/dev/null | tr -d '\r\n' || true)
    if [ -n "$EFF_SERVER" ] && [ "$EFF_SERVER" != "http://plugnmeet-server:7880" ]; then
      warn "  ! backend PLUGNMEET_SERVER_URL is '$EFF_SERVER' (expected http://plugnmeet-server:7880)"
    fi
    EFF_CLIENT=$("${DOCKER[@]}" exec acadynex-backend printenv PLUGNMEET_CLIENT_URL 2>/dev/null | tr -d '\r\n' || true)
    if [ -n "$EFF_CLIENT" ] && [ "$EFF_CLIENT" != "$MEET_PUBLIC_URL" ]; then
      warn "  ! backend PLUGNMEET_CLIENT_URL is '$EFF_CLIENT' (expected $MEET_PUBLIC_URL)"
      warn "    Fix LMS_PUBLIC_URL / PLUGNMEET_CLIENT_URL in root .env, then recreate backend."
    fi
  fi
fi

cat <<'EOF'

Firewall reminder (outside this host, cannot be checked from here):
  allow inbound udp 41000-41999 and tcp 7881 for LiveKit media
  never publish 7880/7883; they stay behind nginx on 443
EOF

if [ "$MODE" = check ] && [ "$CHANGES" -gt 0 ]; then
  echo
  red "Deployment drift detected. Run this script without --check to repair."
  exit 1
fi

if [ "$FAIL" -ne 0 ]; then
  exit 1
fi

exit 0
