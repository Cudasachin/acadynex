#!/usr/bin/env bash
# =============================================================================
# rotate-plugnmeet-secret.sh
# =============================================================================
# Set the plugNmeet api_secret to the SAME random value in both places it is
# read, or every join token will be rejected:
#
#   1. backend/.env                -> PLUGNMEET_API_SECRET
#   2. infrastructure/plugnmeet/config.yaml -> plugnmeet api.secret
#
# A mismatch between the two is the single hardest plugNmeet failure to
# diagnose: plugNmeet answers with an opaque "unauthorised" screen and the
# backend logs nothing, because from the LMS's point of view it did its job
# correctly — it signed the token, plugNmeet just could not verify it.
#
# Usage (from the repo root, on the server):
#   ./server-scripts/rotate-plugnmeet-secret.sh              # generate + apply
#   ./server-scripts/rotate-plugnmeet-secret.sh --show        # print current
#   ./server-scripts/rotate-plugnmeet-secret.sh --apply VALUE # set a specific
#   ./server-scripts/rotate-plugnmeet-secret.sh --rotate-turn # TURN shared secret
#
# --rotate-turn is the same class of bug for coturn: the Time-Based Restricted
# Key a client presents is HMAC'd by plugNmeet with
#   infrastructure/plugnmeet/config.yaml -> turn_server...coturn.shared_secret
# and verified by coturn with
#   coturn/turnserver.conf              -> static-auth-secret
# Two different values = every Allocate answers 401 = TURN silently never works,
# and the only symptom is students on Jio/Airtel CGNAT failing to connect.
#
# After applying you MUST restart both sides:
#   sudo docker compose -f infrastructure/plugnmeet/docker-compose.yml up -d
#   pm2 restart acadynex-backend --update-env
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

ENV_FILE="$APP_DIR/backend/.env"
CONFIG_YAML="$APP_DIR/infrastructure/plugnmeet/config.yaml"
LIVEKIT_YAML="$APP_DIR/infrastructure/plugnmeet/livekit.yaml"
COTURN_CONF="$APP_DIR/coturn/turnserver.conf"

red()   { printf '\033[31m%s\033[0m\n' "$*"; }
green() { printf '\033[32m%s\033[0m\n' "$*"; }
warn()  { printf '\033[33m%s\033[0m\n' "$*"; }

# Read a top-level-ish YAML scalar like `  secret: "value"` for a given key.
read_yaml() {
  # $1 = file, $2 = key
  grep -E "^[[:space:]]*${2}:" "$1" 2>/dev/null \
    | head -1 \
    | sed -E "s/^[[:space:]]*${2}:[[:space:]]*//; s/^[\"']//; s/[\"']$//"
}

mask() {
  # Show only a short fingerprint so the value is confirmable but not leaked
  # into terminal scrollback / CI logs.
  local v="$1"
  if [ -z "$v" ]; then echo "(unset)"; return; fi
  local len=${#v}
  if [ "$len" -le 12 ]; then echo "${v:0:4}…(${len} chars)"; else echo "${v:0:6}…${v: -4} (${len} chars)"; fi
}

is_placeholder() {
  case "$1" in
    ""|CHANGE_ME*|changeme*|CHANGEME*|REPLACE_WITH*|REPLACE_ME*|replace_with*) return 0 ;;
    *) return 1 ;;
  esac
}

show_status() {
  local env_secret yaml_secret livekit_secret
  env_secret=$(grep -E '^PLUGNMEET_API_SECRET=' "$ENV_FILE" 2>/dev/null | head -1 \
    | sed -E 's/^PLUGNMEET_API_SECRET=//; s/^["'\'']//; s/["'\'']$//')
  yaml_secret=$(read_yaml "$CONFIG_YAML" 'secret')
  livekit_secret=$(read_yaml "$LIVEKIT_YAML" 'secret')

  echo "plugNmeet credential status"
  echo "---------------------------"
  printf "  api_key (config.yaml)     : %s\n" "$(read_yaml "$CONFIG_YAML" 'api_key')"
  printf "  api_key (backend/.env)    : %s\n" "$(grep -E '^PLUGNMEET_API_KEY=' "$ENV_FILE" | sed 's/^PLUGNMEET_API_KEY=//')"
  printf "  secret  (config.yaml)     : %s\n" "$(mask "$yaml_secret")"
  printf "  secret  (backend/.env)    : %s\n" "$(mask "$env_secret")"
  printf "  livekit secret (optional) : %s\n" "$(mask "$livekit_secret")"
  echo

  local problems=0
  if [ "$yaml_secret" != "$env_secret" ]; then
    red "  ✗ MISMATCH — plugNmeet will reject every join token."
    problems=1
  fi
  if is_placeholder "$env_secret"; then
    warn "  ! backend secret is the CHANGE_ME placeholder."
    problems=1
  fi
  if is_placeholder "$yaml_secret"; then
    warn "  ! config.yaml secret is the CHANGE_ME placeholder."
    problems=1
  fi
  if [ "$problems" -eq 0 ]; then
    green "  ✓ keys match and are not placeholders."
  fi
  return $problems
}

apply_secret() {
  local secret="$1"
  if [ "${#secret}" -lt 32 ]; then
    red "Refusing to set a secret shorter than 32 characters (got ${#secret})."
    exit 1
  fi
  if is_placeholder "$secret"; then
    red "Refusing to set a placeholder value."
    exit 1
  fi

  for f in "$ENV_FILE" "$CONFIG_YAML"; do
    [ -f "$f" ] || { red "Missing $f"; exit 1; }
  done

  # Backups before touching anything.
  cp "$ENV_FILE" "$ENV_FILE.bak.$(date +%Y%m%d%H%M%S)"
  cp "$CONFIG_YAML" "$CONFIG_YAML.bak.$(date +%Y%m%d%H%M%S)"

  # --- backend/.env (preserve any quoting already present) ---
  if grep -qE '^PLUGNMEET_API_SECRET=' "$ENV_FILE"; then
    # BSD/GNU-portable in-place edit via a temp file (no `sed -i` differences).
    tmp=$(mktemp)
    awk -v s="$secret" '
      /^PLUGNMEET_API_SECRET=/ { print "PLUGNMEET_API_SECRET=" s; next }
      { print }
    ' "$ENV_FILE" > "$tmp"
    cat "$tmp" > "$ENV_FILE"
    rm -f "$tmp"
  else
    printf '\nPLUGNMEET_API_SECRET=%s\n' "$secret" >> "$ENV_FILE"
  fi

  # --- plugnmeet config.yaml (the api secret, not livekit's) ---
  # config.yaml has two `secret:` keys: plugnmeet api and livekit. Only the
  # FIRST one (under `api:`) is the plugNmeet api secret, so replace once.
  tmp=$(mktemp)
  awk -v s="$secret" '
    BEGIN { done = 0 }
    {
      if (!done && $0 ~ /^[[:space:]]*secret:/) {
        match($0, /^[[:space:]]*/)
        indent = substr($0, 1, RLENGTH)
        print indent "secret: \"" s "\""
        done = 1
        next
      }
      print
    }
  ' "$CONFIG_YAML" > "$tmp"
  cat "$tmp" > "$CONFIG_YAML"
  rm -f "$tmp"

  green "✓ Applied to:"
  echo "    $ENV_FILE"
  echo "    $CONFIG_YAML"
  echo "    (previous values saved as *.bak.<timestamp>)"
  echo
  warn "Now restart both sides or tokens will not verify:"
  echo "    sudo docker compose -f infrastructure/plugnmeet/docker-compose.yml up -d"
  echo "    pm2 restart acadynex-backend --update-env"
}

turn_status() {
  local pnm coturn
  pnm=$(grep -E '^[[:space:]]*shared_secret:' "$CONFIG_YAML" 2>/dev/null | head -1 \
    | sed -E 's/^[[:space:]]*shared_secret:[[:space:]]*//; s/^["'\'']//; s/["'\'']$//')
  coturn=$(grep -E '^static-auth-secret=' "$COTURN_CONF" 2>/dev/null | head -1 \
    | sed -E 's/^static-auth-secret=//')

  echo "coturn TURN shared-secret status"
  echo "--------------------------------"
  printf "  plugNmeet config.yaml shared_secret : %s\n" "$(mask "$pnm")"
  printf "  coturn static-auth-secret          : %s\n" "$(mask "$coturn")"
  printf "  plugNmeet turn_server enabled      : %s\n" \
    "$(grep -A1 '^turn_server:' "$CONFIG_YAML" 2>/dev/null | grep -E '^[[:space:]]*enabled:' | sed -E 's/^[[:space:]]*enabled:[[:space:]]*//')"
  echo

  local problems=0
  if [ -z "$pnm" ] || [ -z "$coturn" ]; then
    red "  ✗ one of the two sides has no secret configured."
    problems=1
  elif [ "$pnm" != "$coturn" ]; then
    red "  ✗ MISMATCH — coturn will reject every TURN credential (401 on Allocate)."
    problems=1
  fi
  if is_placeholder "$pnm" || is_placeholder "$coturn"; then
    warn "  ! a side still holds a REPLACE_ME/CHANGE_ME placeholder."
    problems=1
  fi
  if [ "$problems" -eq 0 ]; then
    green "  ✓ both sides agree and are not placeholders."
    warn "  ! TURN is only live once turn_server.enabled is true in config.yaml."
  fi
  return $problems
}

apply_turn_secret() {
  local secret="$1"
  if [ "${#secret}" -lt 32 ]; then
    red "Refusing to set a TURN secret shorter than 32 characters (got ${#secret})."
    exit 1
  fi
  if is_placeholder "$secret"; then
    red "Refusing to set a placeholder value."
    exit 1
  fi
  for f in "$CONFIG_YAML" "$COTURN_CONF"; do
    [ -f "$f" ] || { red "Missing $f"; exit 1; }
  done
  grep -qE '^[[:space:]]*shared_secret:' "$CONFIG_YAML" || {
    red "No uncommented 'shared_secret:' under turn_server.providers.coturn.options in $CONFIG_YAML."
    red "Enable the turn_server block first (set enabled: true after this runs)."
    exit 1
  }

  cp "$CONFIG_YAML" "$CONFIG_YAML.bak.$(date +%Y%m%d%H%M%S)"
  cp "$COTURN_CONF" "$COTURN_CONF.bak.$(date +%Y%m%d%H%M%S)"

  tmp=$(mktemp)
  awk -v s="$secret" '
    {
      if ($0 ~ /^[[:space:]]*shared_secret:/) {
        match($0, /^[[:space:]]*/)
        indent = substr($0, 1, RLENGTH)
        print indent "shared_secret: \"" s "\""
        next
      }
      print
    }
  ' "$CONFIG_YAML" > "$tmp"
  cat "$tmp" > "$CONFIG_YAML"
  rm -f "$tmp"

  tmp=$(mktemp)
  awk -v s="$secret" '
    /^static-auth-secret=/ { print "static-auth-secret=" s; next }
    { print }
  ' "$COTURN_CONF" > "$tmp"
  cat "$tmp" > "$COTURN_CONF"
  rm -f "$tmp"

  green "✓ TURN secret applied to:"
  echo "    $CONFIG_YAML  (turn_server.providers.coturn.options.shared_secret)"
  echo "    $COTURN_CONF  (static-auth-secret)"
  echo "    (previous values saved as *.bak.<timestamp>)"
  echo
  warn "Now restart both sides:"
  echo "    sudo systemctl restart coturn"
  echo "    sudo docker compose -f infrastructure/plugnmeet/docker-compose.yml restart plugnmeet-server"
  warn "And set turn_server.enabled: true in $CONFIG_YAML — it ships disabled so that"
  warn "a half-configured deployment cannot advertise credentials coturn will reject."
}

case "${1:---show}" in
  --show)
    show_status || true
    echo
    turn_status || true
    ;;
  --rotate-turn)
    if [ -n "${2:-}" ]; then
      apply_turn_secret "$2"
    else
      secret=$(openssl rand -base64 32 | tr -d '\n')
      echo "Generated a new coturn shared secret (${#secret} chars)."
      echo "Applying to both sides…"
      echo
      apply_turn_secret "$secret"
    fi
    ;;
  --apply)
    if [ -z "${2:-}" ]; then
      red "--apply requires a value."
      exit 1
    fi
    apply_secret "$2"
    ;;
  *)
    secret=$(openssl rand -base64 48 | tr -d '\n')
    echo "Generated a new plugNmeet api_secret (${#secret} chars)."
    echo "Applying to both sides…"
    echo
    apply_secret "$secret"
    ;;
esac
