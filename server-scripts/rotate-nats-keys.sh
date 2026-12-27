#!/usr/bin/env bash
# =============================================================================
# rotate-nats-keys.sh — regenerate the NATS nkey/xkey pair on BOTH sides.
#
# The seeds and their public counterparts live in these committed files that
# MUST agree or nats-server refuses every connection at boot with
# "authorization error" (docs/upgrade/04 F18/F24/F25):
#
#   infrastructure/plugnmeet/config.yaml
#       nats_info.nkey                          (SU… seed, user)
#       nats_info.auth_callout_issuer_private   (SO… seed, operator)
#       nats_info.auth_callout_xkey_private     (SX… seed, xkey)
#   infrastructure/plugnmeet/config.local.yaml
#       (same three keys — THIS is the file the running GCP host mounts as
#       /app/config.yaml; rotating config.yaml alone on the host would desync
#       the server's seeds from nats-server.conf's publics and brick auth)
#   infrastructure/plugnmeet/nats-server.conf
#       users[].nkey                            (U… public)
#       auth_callout.issuer                     (O… public)
#       auth_callout.xkey                       (X… public)
#       auth_users                              (U… public — MUST equal
#                                               users[].nkey; nats-server
#                                               rejects the pair otherwise)
#
# Usage (from the repo root):
#   ./server-scripts/rotate-nats-keys.sh --show        # report, print nothing secret
#   ./server-scripts/rotate-nats-keys.sh --dry-run     # show the diff, write nothing
#   ./server-scripts/rotate-nats-keys.sh               # generate + apply both files
#
# After applying, restart the classroom (both files are read at boot):
#   sudo docker compose -f infrastructure/plugnmeet/docker-compose.yml up -d
#
# Production/long-lived installs should prefer `nsc` (see
# infrastructure/plugnmeet/README.md); this script keeps the quick local
# generator honest by verifying every key it writes the way nats-server does.
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
CONFIG_YAML="$APP_DIR/infrastructure/plugnmeet/config.yaml"
CONFIG_LOCAL="$APP_DIR/infrastructure/plugnmeet/config.local.yaml"
NATS_CONF="$APP_DIR/infrastructure/plugnmeet/nats-server.conf"
KEYGEN="$APP_DIR/infrastructure/plugnmeet/tools/gen-nats-keys.cjs"

MODE=apply
case "${1:-}" in
  --show)    MODE=show ;;
  --dry-run) MODE=dryrun ;;
  "") ;;
  -h|--help) grep '^#' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
  *) echo "unknown option: $1" >&2; exit 2 ;;
esac

[ -f "$CONFIG_YAML" ] || { echo "missing $CONFIG_YAML" >&2; exit 2; }
[ -f "$NATS_CONF" ]   || { echo "missing $NATS_CONF" >&2; exit 2; }
[ -f "$KEYGEN" ]      || { echo "missing $KEYGEN" >&2; exit 2; }

# Current public keys — shown by --show, used to prove the files agree today.
current_publics() {
  grep -oE '\b[AUXOS][A-Z2-7]{20,}\b' "$NATS_CONF" | sort -u
}
current_seed_count() {
  grep -cE '^\s*(nkey|auth_callout_issuer_private|auth_callout_xkey_private):' "$CONFIG_YAML" || true
}

if [ "$MODE" = show ]; then
  echo "config.yaml seeds present     : $(current_seed_count) (expect 3)"
  if [ -f "$CONFIG_LOCAL" ]; then
    echo "config.local.yaml seeds present: $(grep -cE '^\s*(nkey|auth_callout_issuer_private|auth_callout_xkey_private):' "$CONFIG_LOCAL" || true) (expect 3)"
  fi
  echo "nats-server.conf publics      :"
  current_publics | sed 's/^/  /'
  # The invariant a rotation must preserve: auth_users == users[].nkey.
  uk=$(grep -m1 -A1 '^\s*nkey:' "$NATS_CONF" | grep -oE '[A-Z0-9]{40,}' | head -1)
  au=$(grep -m1 'auth_users:' "$NATS_CONF" | grep -oE '[A-Z0-9]{40,}' | head -1)
  if [ -n "$uk" ] && [ "$uk" = "$au" ]; then
    echo "auth_users == users[].nkey    : yes"
  else
    echo "auth_users == users[].nkey    : NO — rotation would brick auth_callout"
  fi
  echo
  echo "Seed VALUES are not printed. Verify agreement by restarting the"
  echo "classroom and checking: docker logs plugnmeet-nats | grep -i authoriz"
  exit 0
fi

# Generate a fresh set (the tool self-verifies CRC/encoding and cross-checks
# the committed publics, so a broken generator fails here, not at cluster boot).
NEW_KEYS="$(node "$KEYGEN" 2>/dev/null)"
[ -n "$NEW_KEYS" ] || { echo "key generator produced no output" >&2; exit 1; }

USER_SEED=$(printf '%s' "$NEW_KEYS" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);process.stdout.write(j.user.seed)})')
USER_PUB=$(printf '%s' "$NEW_KEYS" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);process.stdout.write(j.user.public)})')
OP_SEED=$(printf '%s' "$NEW_KEYS" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);process.stdout.write(j.account.seed)})')
OP_PUB=$(printf '%s' "$NEW_KEYS" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);process.stdout.write(j.account.public)})')
SX_SEED=$(printf '%s' "$NEW_KEYS" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);process.stdout.write(j.curve.seed)})')
SX_PUB=$(printf '%s' "$NEW_KEYS" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const j=JSON.parse(d);process.stdout.write(j.curve.public)})')

for v in "$USER_SEED" "$OP_SEED" "$SX_SEED" "$USER_PUB" "$OP_PUB" "$SX_PUB"; do
  [ -n "$v" ] || { echo "failed to extract a generated key" >&2; exit 1; }
done

if [ "$MODE" = dryrun ]; then
  echo "dry run — files NOT modified. New keys would be:"
  echo "  config.yaml       nkey                        -> ${USER_SEED:0:4}…"
  echo "  config.yaml       auth_callout_issuer_private -> ${OP_SEED:0:4}…"
  echo "  config.yaml       auth_callout_xkey_private   -> ${SX_SEED:0:4}…"
  echo "  nats-server.conf  users[].nkey                -> ${USER_PUB:0:4}…"
  echo "  nats-server.conf  auth_callout.issuer         -> ${OP_PUB:0:4}…"
  echo "  nats-server.conf  auth_callout.xkey           -> ${SX_PUB:0:4}…"
  exit 0
fi

python - "$CONFIG_YAML" "$NATS_CONF" "$USER_SEED" "$OP_SEED" "$SX_SEED" "$USER_PUB" "$OP_PUB" "$SX_PUB" "$CONFIG_LOCAL" <<'PY'
import io, re, sys
cfg, nats, us, osx, xs, up, op, xp, cfg_local = sys.argv[1:10]

c = io.open(cfg, encoding='utf-8', newline=None).read()
for key, val in (('nkey', us),
                 ('auth_callout_issuer_private', osx),
                 ('auth_callout_xkey_private', xs)):
    new, n = re.subn(r'(?m)^(\s*%s:\s*)"?[^"\s]*"?' % re.escape(key), lambda m: m.group(1) + '"%s"' % val, c, count=1)
    if n != 1:
        sys.exit('config.yaml: could not locate %s' % key)
    c = new
io.open(cfg, 'w', encoding='utf-8', newline='\n').write(c)

# config.local.yaml carries the same three seeds and is what the running GCP
# host actually mounts (/app/config.yaml). Rotate it too, or the server keeps
# signing with the OLD seeds while nats-server trusts only the NEW publics.
if cfg_local and cfg_local != 'SKIP':
    try:
        cl = io.open(cfg_local, encoding='utf-8', newline=None).read()
    except FileNotFoundError:
        cl = None
    if cl is not None:
        for key, val in (('nkey', us),
                         ('auth_callout_issuer_private', osx),
                         ('auth_callout_xkey_private', xs)):
            new, n = re.subn(r'(?m)^(\s*%s:\s*)"?[^"\s]*"?' % re.escape(key), lambda m: m.group(1) + '"%s"' % val, cl, count=1)
            if n != 1:
                sys.exit('config.local.yaml: could not locate %s' % key)
            cl = new
        io.open(cfg_local, 'w', encoding='utf-8', newline='\n').write(cl)
        print('config.local.yaml updated (3 values)')

n = io.open(nats, encoding='utf-8', newline=None).read()
# users[].nkey (the U… line), auth_callout.issuer (O…), auth_callout.xkey (X…)
subs = ((r'(?m)^(\s*nkey:\s*)"?[^"\s]*"?', up, 'users nkey'),
        (r'(?m)^(\s*issuer:\s*)"?[^"\s]*"?', op, 'auth_callout issuer'),
        (r'(?m)^(\s*xkey:\s*)"?[^"\s]*"?', xp, 'auth_callout xkey'))
for pat, val, label in subs:
    new, cnt = re.subn(pat, lambda m: m.group(1) + '"%s"' % val, n, count=1)
    if cnt != 1:
        sys.exit('nats-server.conf: could not locate %s' % label)
    n = new

# auth_users must equal users[].nkey (they are the same U… value today; a
# rotation that updates one but not the other fails auth_callout at boot).
new, cnt = re.subn(r'(?m)^(\s*auth_users:\s*\[\s*)[A-Z0-9_]+(\s*\])',
                   lambda m: m.group(1) + up + m.group(2), n, count=1)
if cnt != 1:
    sys.exit('nats-server.conf: could not locate auth_users')
n = new

io.open(nats, 'w', encoding='utf-8', newline='\n').write(n)
print('config.yaml + nats-server.conf updated (7 values)')
PY

echo "✅ keys rotated in all config files."
echo "   Restart the classroom to apply:"
echo "     docker compose restart nats plugnmeet-server plugnmeet-recorder"
echo "   Then confirm: docker logs plugnmeet-nats 2>&1 | grep -i authoriz"
