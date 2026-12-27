# plugNmeet Infrastructure for Acadynex LMS

This directory contains the Docker Compose stack and configuration files for running plugNmeet alongside the Acadynex LMS.

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                     Acadynex Backend                        │
│                    (Node.js, port 5001)                     │
│                                                             │
│  liveClassController  ──→  plugnmeetAdapter  ──→  SDK call  │
│  webhookController    ←──  POST /api/webhooks/plugnmeet     │
└─────────────┬──────────────────────────────────┬────────────┘
              │ HTTP API                         │ Webhook
              ▼                                  │
┌─────────────────────────────────┐              │
│      plugNmeet Server           │──────────────┘
│      (Go, port 7880)            │
│  ┌────────┐  ┌──────┐  ┌─────┐ │
│  │ LiveKit│  │ NATS │  │Redis│ │
│  │ (SFU)  │  │(msg) │  │(kv) │ │
│  └────────┘  └──────┘  └─────┘ │
│  ┌─────────┐  ┌───────────────┐│
│  │ MariaDB │  │   Recorder    ││
│  │ (state) │  │(Chrome+FFmpeg)││
│  └─────────┘  └───────────────┘│
└─────────────────────────────────┘
```

## Quick Start

```bash
# 1. Copy and edit environment variables
cp .env.example .env
# Edit .env with your actual values (especially VPS_PUBLIC_IP, passwords)

# 2. (First install only) Generate NATS keys.
#    ⚠️  tools/gen-nats-keys.cjs produces INVALID nkeys (wrong prefix/CRC).
#    Use the OFFICIAL nsc tooling instead (this is what plugNmeet's installer uses):
#
#      docker run --rm natsio/nats-box:latest nsc generate nkey --account
#      docker run --rm natsio/nats-box:latest nsc generate nkey --user
#      docker run --rm natsio/nats-box:latest nsc generate nkey --curve
#
#    Then update nats_info (nkey / auth_callout_issuer_private /
#    auth_callout_xkey_private) in config.yaml AND the matching PUBLIC keys in
#    nats-server.conf (user nkey / auth_callout issuer / auth_callout xkey).
#    Key roles: auth_callout issuer = ACCOUNT key (S/SA), nkey = USER key (U/SU),
#    xkey = CURVE key (X/SX).

# 3. Update config files
# - config.yaml: Set api_key/secret (must match backend/.env), webhook URL
# - config.yaml: `auto_client_download.from_release` MUST be pinned to a real
#   release tag (e.g. "v2.4.0"). The literal "latest" tag does not exist on
#   GitHub and causes the server to crash-loop on a 404.
# - livekit.yaml: set the LiveKit key/secret; rtc.use_external_ip for the VPS
# - recorder-config.yaml: plugNmeet_info api key/secret

# 4. Start the stack
docker compose up -d

# 5. Verify all services are healthy
docker compose ps
docker compose logs -f plugnmeet-server

# 6. Test the API (the client dist is bind-mounted; auto_client_download is off)
curl http://localhost:7880/
```

## Configuration Files

| File | Purpose |
|:---|:---|
| `docker-compose.yml` | Service orchestration (nats, redis, mariadb, livekit, plugnmeet-server, plugnmeet-recorder) |
| `config.yaml` | plugNmeet server settings (API keys, DB, NATS, webhooks, room defaults) |
| `livekit.yaml` | LiveKit SFU settings (WebRTC ports, codecs, webhook) |
| `recorder-config.yaml` | Recorder settings (720p, ffmpeg, plugNmeet_info) |
| `nats-server.conf` | NATS server (websocket 8222, JetStream, auth callout) |
| `sql/install.sql` | Official plugNmeet schema (loaded by MariaDB on first boot) |
| `tools/gen-nats-keys.cjs` | ⚠️ BROKEN — produces invalid nkeys. Use `nsc` via `natsio/nats-box` (see Quick Start) |
| `.env` | Environment variables (passwords, ports, IPs) |

## Important Production Notes

### 1. API Keys
Update ALL of these before deploying:
- `config.yaml` → `api_key` and `api_secret` (plugNmeet ↔ Acadynex)
- `config.yaml` → `livekit_info.api_key` and `api_secret` (plugNmeet ↔ LiveKit)
- `livekit.yaml` → `keys` section (must match config.yaml livekit_info)

### 2. VPS Public IP
LiveKit discovers the public IP itself (`livekit.yaml` → `rtc.use_external_ip: true`).
If the host sits behind 1:1 NAT where discovery fails, pin `rtc.node_ip` instead.

Your firewall must allow UDP 41000–41999 for WebRTC media. That range must be
identical in three places: `livekit.yaml` → `rtc.port_range_start/end`, the
published `ports:` range in `docker-compose.yml`, and the cloud security group —
a range declared but not published silently pushes every client onto the TCP
fallback on 7881. On GCP the VPC firewall is a separate layer from the host:
opening the ports with `iptables`/`ufw` is not enough. coturn relays sit at
51000–51999/udp so they never collide.

### 3. Webhook URL
Update `config.yaml` → `webhook.url`. In the deployed stack the backend runs on
**the host** (pm2, port 5001) so the URL uses the Docker host gateway:

```yaml
url: "http://host.docker.internal:5001/api/webhooks/plugnmeet"
```

(`extra_hosts: host.docker.internal:host-gateway` is already in docker-compose.yml.)

The backend verifies every webhook with a LiveKit-style HS256 JWT (issuer =
api_key, `sha256` claim = base64(sha256(rawBody))). Events sent by plugNmeet
v2.4.0 (verified against the server source):

| Event | When | LMS action |
|:---|:---|:---|
| `room_created` | room created via API | ack (LMS already created it) |
| `room_started` | first participant joins (LiveKit) | class → live |
| `room_finished` | room ended in LiveKit | class completion |
| `session_ended` | plugNmeet teardown (before room_finished) | class completion |
| `participant_joined` / `participant_left` | user joins/leaves | attendance |
| `start_recording` | recorder started | recording upsert |
| `recording_proceeded` | raw file produced | recording upsert |
| `recording_transcoding_finished` | final MP4 ready | recording → completed |
| `end_recording` | capture finished | recording ended_at |
| `recording_failed` | recording error | recording → failed |

### 4. Recording Storage
There is no `recording-data` volume: the host folder `backend/class-recordings`
is bind-mounted at `/recordings` on BOTH plugnmeet-server and the recorder
(see docker-compose.yml), so the recorder writes `node_01/…` there and the
Acadynex backend serves the very same tree over `/class-recordings`. Nothing
extra is needed to access recordings from the backend.

### 5. Resource Limits
The recorder container is CPU-limited to 0.80 cores (of 2 available) and 2 GB of
memory — the compose file's `deploy.resources.limits`, which is what the
container actually gets.
Monitor with `docker stats` during classes.
If CPU is consistently above 80%, consider a dedicated recorder VPS.

## Production verification checklist

Apply these checks against your Acadynex deployment (replace `YOUR_SERVER_IP`):

- **TLS:** serve `acadynex.vita-m.com` with a valid certificate (for example
  `sudo certbot --nginx -d acadynex.vita-m.com`) and redirect HTTP to HTTPS.
- **Live E2E (backend adapter against the live server):**
  `cd backend && node tests/e2e-plugnmeet-live.cjs` — creates a room, mints
  teacher/student tokens, checks `isRoomActive`, ends the room. All pass.
- **Public paths behind nginx:** `/meet/` to plugNmeet server (7880),
  `/ws` to NATS websocket (8222), `/livekit/` to LiveKit (7883),
  `/api/` to the LMS backend (5001).
- **Ports:** 80/443 public (nginx terminates TLS); `7881/tcp` and
  `41000–41999/udp` for LiveKit media; `3478/udp+tcp` and
  `51000–51999/udp` for TURN when enabled. `7880`/`7883` stay bound to the
  host and are reached through nginx, not the public internet.
- **`isRoomActive`:** returns `{status, isActive}` — check `isActive`, not
  `status` (status is only "API call succeeded"). Room teardown is async (~4 s).
- **Classroom CSP:** `/meet/` must allow `'wasm-unsafe-eval'` for plugNmeet's
  TFLite/GTCRN WASM (background blur / noise suppression); the LMS SPA keeps the
  stricter policy without it.

### Media firewall (TCP fallback + UDP)

Verify media reachability from **outside** the host with
`./infrastructure/plugnmeet/verify-media.sh acadynex.vita-m.com 7881 YOUR_SERVER_IP`
(`MEDIA_HOST` overrides the target; the third argument is the origin IP when the
hostname is behind a proxy/CDN that does not pass port 7881). A green `/meet/`
plus a failed TCP `7881` connect means the firewall is dropping media while
signalling over 443 still works.

Open the media ports at every network layer (host firewall AND the cloud
security group / VPC firewall). Minimum rule for a GCP-style setup:

```bash
gcloud compute firewall-rules create acadynex-media \
  --network=default \
  --direction=INGRESS \
  --action=ALLOW \
  --allow=tcp:7881,udp:41000-41999 \
  --source-ranges=0.0.0.0/0 \
  --target-tags=https-server \
  --description="LiveKit WebRTC media (plugNmeet)"
```

`--target-tags` must match a tag actually attached to the VM. Split TCP/UDP
rules are fine; `tcp:7881` alone is the minimum that restores a usable
classroom because `livekit.yaml` sets `allow_tcp_fallback: true`; UDP only
improves latency.

After opening the ports, re-run `verify-media.sh` and join a real call.
Record the result: signalling (`wss://…/livekit`), the classroom client and the
API can all be healthy while media is blocked — they use port 443.

## Troubleshooting

```bash
# Check service health
docker compose ps

# View logs for a specific service
docker compose logs -f plugnmeet-server
docker compose logs -f livekit
docker compose logs -f plugnmeet-recorder

# Restart a service
docker compose restart plugnmeet-server

# Full reset (WARNING: deletes data)
docker compose down -v
docker compose up -d
```

## Firewall Requirements

| Port | Protocol | Service | Direction |
|:---|:---|:---|:---|
| 7880 | TCP | plugNmeet Server | Host only (proxied by nginx `/meet/`) |
| 7881 | TCP | LiveKit TCP fallback | Inbound (from clients) |
| 41000–41999 | UDP | LiveKit WebRTC media | Inbound (from clients) |
| 3478 | UDP/TCP | TURN (coturn) — see below | Inbound (from clients) |
| 51000–51999 | UDP | coturn relay allocations | Inbound (from clients) |

TURN is wired through plugNmeet's `turn_server` block in `config.yaml` (it mints a
Time-Based Restricted Key per joining user), NOT through the `turn:` block of
`livekit.yaml` — that block starts LiveKit's own embedded TURN server. Both sides
must hold the same shared secret; `./server-scripts/rotate-plugnmeet-secret.sh
--rotate-turn` writes them together. `turn_server.enabled` ships `false` because
with a placeholder secret coturn would reject every allocation, so TURN is
genuinely off until you rotate it: students on CGNAT mobile links (Jio/Airtel) and
proxy-only networks then have no path other than LiveKit's TCP fallback on 7881.

### Cloud firewall (GCP) — host UFW is not enough

On this deployment the host UFW rules are correct but the GCP VPC firewall is a
second, independent layer. Verify from **outside** with
`./infrastructure/plugnmeet/verify-media.sh`; a green `/meet/` plus a failed TCP
`7881` connect means the VPC is dropping media while signalling over 443 still
works.

**Check the origin IP when behind Cloudflare.** `acadynex.vita-m.com`
resolves to Cloudflare edge IPs (and `301`-redirects to `acadynex.vita-m.com`),
and Cloudflare does not proxy port `7881`, so a TCP check against a Cloudflare-proxied
hostname fails even when the origin is open. Pass the instance IP as the third
argument (or set `MEDIA_HOST`):

```bash
./infrastructure/plugnmeet/verify-media.sh acadynex.vita-m.com 7881 YOUR_SERVER_IP
```

**Status 2026-12-06: applied.** The owner created the `acadynex-media` rule in the
Console UI (the instance service account cannot manage VPC rules). TCP `7881` now
connects from this workstation and three of four external check-host nodes
(NL/SI/US; the Iran node filters it locally); UDP `41000-41999` is still not
independently verified open. `allow_tcp_fallback: true` makes TCP `7881`
sufficient for usable media.

Minimum rule to restore classroom media (TCP fallback is enough because
`livekit.yaml` sets `allow_tcp_fallback: true`; UDP only improves latency):

```bash
gcloud compute firewall-rules create acadynex-media \
  --network=default \
  --direction=INGRESS \
  --action=ALLOW \
  --allow=tcp:7881,udp:41000-41999 \
  --source-ranges=0.0.0.0/0 \
  --target-tags=https-server \
  --description="LiveKit WebRTC media (plugNmeet)"
```

`--target-tags` must match a tag actually attached to the VM. This instance's tags
are `http-server`, `https-server`, `lb-health-check`; `https-server` is the tag
that already opens 443, so reusing it keeps the media rule next to the web rule.
If you run split TCP/UDP rules, `tcp:7881` alone is the minimum that restores a
usable classroom.

After applying (done 2026-12-06), re-run `verify-media.sh` and join a real call.
Record the result: signalling (`wss://…/livekit`), the classroom client and the
API can all be healthy while media is blocked — they use port 443.

The **recorder** is affected by the same rule because its deployed `join_host` is
the public classroom URL and its headless Chrome pulls media from the host's
public IP. With `tcp:7881` now open it joins successfully. **Verified end-to-end
on 2026-12-06:** a headless moderator joined a throwaway `autoRecord=true` room,
the recorder started Xvfb + Chrome + ffmpeg, captured for 84 s, stopped,
transcoded and reported `RECORDING_PROCEEDED`. Final MP4: 1280×720 H.264 (18 fps)
+ AAC 48 kHz stereo, 2.43 MB, `moov`/faststart; the backend reads it from
`/app/class-recordings/node_01/…`. The preconditions remain: NATS registration,
`PLUGNMEET_AUTO_RECORD=true`, shared writable `/recordings`, `ffprobe` in the
image. `localproxy.py` is only for the local stack; production uses the public
`join_host`.

### Capacity and image pinning (read before quoting a number to a customer)

- Images are pinned (`plugnmeet-server:v2.4.0`, `plugnmeet-recorder:v2.3.0`,
  `livekit-server:v1.13.4`) so `docker compose pull` cannot change the classroom.
- `config.yaml` `room_default_settings.max_participants: 150` is a CLAMPING
  CEILING, not measured capacity. The per-room value comes from the backend
  (per-batch > `PLUGNMEET_MAX_PARTICIPANTS` > 150). Nothing here has been
  load-tested on the 8 GB / 2-core shape the compose file budgets for.
- `recorder-config.yaml` `max_limit: 2` = the number of simultaneous recordings
  this box's CPU share (0.8 vCPU / 2 GB) can plausibly carry. plugNmeet uses it
  for scoring only and does not reject a 3rd recording, so the LMS must count
  slots itself (`PLUGNMEET_AUTO_RECORD=false` admits classes without recording).
