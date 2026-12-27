#!/usr/bin/env bash
# Port rotated API/LiveKit secrets into the MOUNTED local configs. Idempotent.
set -euo pipefail
cd /home/ubuntu/acadynex
PNM=$(grep -m1 -E '^PLUGNMEET_API_SECRET=' .env | cut -d= -f2-)
PNM_KEY=$(grep -m1 -E '^[[:space:]]*api_key:' infrastructure/plugnmeet/config.yaml | sed -E 's/^[^:]*:[[:space:]]*//;s/^"//;s/"$//')
[ "${#PNM}" -ge 32 ] || { echo FATAL: bad PNM len ${#PNM}; exit 1; }
LK=$(grep -m1 'ACADYNEX_LIVEKIT_KEY:' infrastructure/plugnmeet/livekit.yaml \
  | sed -E 's/^.*ACADYNEX_LIVEKIT_KEY:[[:space:]]*"?//;s/"?$//')
[ "${#LK}" -ge 32 ] || { echo FATAL: bad LK len ${#LK}; exit 1; }
MDB=$(grep -m1 -E '^MARIADB_PASSWORD=' .env | cut -d= -f2-)
echo "lengths: pnm=${#PNM} lk=${#LK} mdb=${#MDB}"

echo '== recorder mount =='
REC_MOUNT=$(sudo docker inspect plugnmeet-recorder --format '{{range .Mounts}}{{if and (eq .Type "bind") (eq .Destination "/app/config.yaml")}}{{.Source}}{{end}}{{end}}' 2>/dev/null || true)
[ -z "$REC_MOUNT" ] && REC_MOUNT=$(sudo docker inspect plugnmeet-recorder --format '{{range .Mounts}}{{if eq .Destination "/app/config.yaml"}}{{.Source}}{{end}}{{end}}' 2>/dev/null || true)
echo "recorder config: ${REC_MOUNT:-UNKNOWN (container stopped?)}"

export PNM LK MDB
python3 - <<'PYEOF'
import os, re
edits = [
    ('infrastructure/plugnmeet/config.local.yaml', 'client', 'secret', os.environ['PNM']),
    ('infrastructure/plugnmeet/config.local.yaml', 'livekit_info', 'secret', os.environ['LK']),
    ('infrastructure/plugnmeet/config.yaml', 'client', 'secret', os.environ['PNM']),
    ('infrastructure/plugnmeet/config.yaml', 'livekit_info', 'secret', os.environ['LK']),
    ('infrastructure/plugnmeet/config.yaml', 'database_info', 'password', os.environ['MDB']),
]
for path, section, key, val in edits:
    assert len(val) >= 32, (path, section)
    lines = open(path).read().split('\n')
    out, insec, n = [], False, 0
    for ln in lines:
        if re.match(r'^[a-z_0-9]+:', ln):
            insec = ln.startswith(section + ':')
        if insec and re.match(r'^\s*%s:' % re.escape(key), ln):
            indent = re.match(r'^\s*', ln).group(0)
            out.append('%s%s: "%s"' % (indent, key, val))
            n += 1
        else:
            out.append(ln)
    assert n == 1, (path, section, key, n)
    open(path, 'w').write('\n'.join(out))
    print('wrote %s [%s.%s]' % (path, section, key))
PYEOF

if [ -n "$REC_MOUNT" ] && [ -f "$REC_MOUNT" ]; then
  echo "== recorder $REC_MOUNT =="
  PNM="$PNM" REC_MOUNT="$REC_MOUNT" python3 - <<'PYEOF'
import os, re
p, v = os.environ['REC_MOUNT'], os.environ['PNM']
lines = open(p).read().split('\n')
out, n = [], 0
for ln in lines:
    if re.match(r'^\s*api_secret:', ln):
        indent = re.match(r'^\s*', ln).group(0)
        out.append('%sapi_secret: "%s"' % (indent, v))
        n += 1
    else:
        out.append(ln)
assert n == 1, ('recorder api_secret matches=%d' % n)
open(p, 'w').write('\n'.join(out))
print('wrote recorder api_secret')
PYEOF
else
  echo 'recorder mount unknown (container stopped?) — will set after start'
fi

echo '== recreate server + recorder, wait healthy =='
sudo docker compose up -d --force-recreate plugnmeet-server plugnmeet-recorder >/dev/null
for i in $(seq 1 24); do
  S=$(sudo docker inspect plugnmeet-server --format '{{.State.Health.Status}}' 2>/dev/null)
  R=$(sudo docker inspect plugnmeet-recorder --format '{{.State.Health.Status}}' 2>/dev/null)
  echo "try $i: server=$S recorder=$R"
  [ "$S" = healthy ] && [ "$R" = healthy ] && break
  sleep 10
done
[ "$S" = healthy ] && [ "$R" = healthy ] || { echo FATAL: unhealthy; exit 1; }

echo '== server API HMAC probe (must be non-401 now) =='
BODY='{"room_id":"rotation-probe-nonexistent"}'
SIG=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac "$PNM" | sed 's/^.* //')
CODE=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST http://127.0.0.1:7880/auth/room/isRoomActive \
  -H 'Content-Type: application/json' -H "API-KEY: $PNM_KEY" -H "HASH-SIGNATURE: $SIG" -d "$BODY")
echo "probe HTTP $CODE"
[ "$CODE" != 401 ] || { echo FATAL: pair rejected; exit 1; }
echo ROTATION-AND-REPAIR-COMPLETE
