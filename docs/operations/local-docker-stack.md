# Running Acadynex locally with Docker

This is the local development stack: the LMS (PostgreSQL + Node API + React SPA
behind nginx) and, optionally, the classroom (plugNmeet + LiveKit + NATS +
Redis + MariaDB + recorder).

Everything is served from **one origin — <http://localhost:8080>** — because the
classroom is framed in an iframe and the app's CSP allows only `'self'` for
`frame-src`. A classroom on a second origin renders as a blank rectangle.

---

## 1. Prerequisites

| Requirement | Version used | Notes |
|---|---|---|
| Docker Desktop | 29.9.1 / Compose v5.6.0 | Compose ≥ 2.30 is required: the recorder uses a `post_start` hook. |
| Git / Bash | any | The commands below are plain `docker compose` invocations. |
| Free RAM | ~3.5 GB for the LMS, ~5 GB with the classroom | The classroom stack asks for 5.4 GiB of limits in total. |

## 2. First-time setup

```bash
cd <repo-root>
cp .env.example .env
```

`.env` already carries safe **local-only** defaults:

- `PLUGNMEET_API_SECRET` and the other secrets are the documented
  `CHANGE_ME_…` placeholders. They are consistent across `.env`,
  `infrastructure/plugnmeet/config.local.yaml` and
  `infrastructure/plugnmeet/recorder-config.local.yaml`, so the classroom
  works out of the box. **Rotate all three together** before exposing the
  stack to anything other than your own machine.
- `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` are **empty on purpose** — a local
  checkout can never charge a real card. The payment routes refuse to create
  an order without a key and the manual-payment path is used instead.
- `AI_API_KEY` is empty, so every AI endpoint answers `503 AI_NOT_CONFIGURED`
  and no request leaves the machine.

Override any port that is already taken on your machine:

```bash
FRONTEND_HOST_PORT=8080 BACKEND_HOST_PORT=5001 POSTGRES_HOST_PORT=54320
```

## 3. Start the stack

```bash
# Everything: LMS + classroom (~5 GB; the classroom is always included)
docker compose up -d --build

# LMS only (fast, ~1.5 GB) — there is no `classroom` profile, so name the
# services you want (docs/upgrade/04 F17)
docker compose up -d --build postgres backend frontend
```

Wait for the health checks, then open <http://localhost:8080>.

```bash
docker compose ps        # every service must read "healthy" or "Up"
curl -s localhost:8080/api/health
```

`/api/health` returns 503 until the boot sequence has applied all migrations,
then 200 with the database-backed body.

## 4. Seeded accounts

All seeded accounts share one published password — the point of a demo
dataset. **The student account is locked to a device id**: the first login
locks it, and a later login from a different `device_id` is refused with
`403 DEVICE_LOCKED`.

| Role | Email | Password |
|---|---|---|
| Admin | `admin@acadynex.com` | `Acadynex@2026!` |
| Manager (sub-admin) | `coordinator@acadynex.com` | `Acadynex@2026!` |
| Teacher (Physics) | `physics.faculty@acadynex.com` | `Acadynex@2026!` |
| Teacher (Biology) | `biology.faculty@acadynex.com` | `Acadynex@2026!` |
| Student | `aarav.sharma@student.acadynex.com` | `Acadynex@2026!` |
| Channel partner | `partner@acadynex.com` | `Acadynex@2026!` |

The student account is already locked to `device_id: "e2e-device-001"` (set by
the E2E suite). Other accounts accept any device id.

The web app generates a random device id per browser and stores it in
`localStorage`, so **the first browser login takes the lock** and a second
browser is refused with `403 DEVICE_LOCKED`. That is the production behaviour
and it is what the E2E suite asserts. To hand the lock to another browser:

```bash
# as admin
curl -X POST localhost:8080/api/admin/users/6/reset-device -H "Authorization: Bearer $ADMIN_TOKEN"
```

The E2E suite resets the lock itself before its device-lock tests, so it can
be run in any order relative to a browser session.

### Seeded course and batch

The local stack ships one extra course + batch so there is something to test
with immediately:

| | |
|---|---|
| Course | id `10` — "Docker Local Verification — Physics" (English, Senior Secondary) |
| Batch | id `6` — "Docker Verification Batch — Physics", 12 classes, 30 seats |
| Teacher | `physics.faculty@acadynex.com` (id 3), assigned through `POST /api/batches/6/teachers` |
| Student | `aarav.sharma@student.acadynex.com` (id 6), enrolled with 12 class credits |

## 5. Run the tests

```bash
# Unit suite (27 files, ~1,850 assertions) — needs Postgres
docker compose --profile test run --rm backend-test

# Live end-to-end suite against the running stack, from the host
cd backend && node tests/live-e2e.test.cjs

# Live end-to-end suite through nginx, from inside the network
docker compose --profile e2e run --rm backend-e2e

# Live plugNmeet adapter test against the classroom (classroom profile only)
docker exec acadynex-backend node tests/e2e-plugnmeet-live.cjs
```

`E2E_MUTATIONS=0` makes the E2E suite read-only.

## 6. Restart / stop

```bash
docker compose restart                     # restart everything
docker compose restart nats redis mariadb livekit plugnmeet-server plugnmeet-recorder
                                            # restart only the classroom
docker compose down                        # stop (volumes survive)
docker compose down -v                     # stop and delete the data
```

Recreating the classroom services:

```bash
docker compose up -d --force-recreate plugnmeet-server plugnmeet-recorder
```

## 7. What is where

| Path | What it is |
|---|---|
| `docker-compose.yml` | The whole local stack; includes the production classroom compose file. |
| `.env` / `.env.example` | Local configuration. Secrets are local-only placeholders. |
| `frontend/nginx.conf` | The single origin: SPA + `/api`, `/socket.io`, `/uploads`, `/class-recordings`, and (classroom profile) `/meet`, `/ws`, `/livekit`. |
| `infrastructure/plugnmeet/config.local.yaml` | plugNmeet server config for the local stack (same schema as the production `config.yaml`). |
| `infrastructure/plugnmeet/recorder-config.local.yaml` | Recorder config; the only difference from production is `join_host`. |
| `infrastructure/plugnmeet/client/local/config.js` | The classroom client's local config, mounted over the vendored build. |
| `infrastructure/plugnmeet/localproxy.py` | The forwarder that gives the recorder's "localhost" a meaning (see §8.3). |
| `backend/tests/live-e2e.test.cjs` | Live E2E suite. |
| `backend/tests/e2e-plugnmeet-live.cjs` | Live plugNmeet adapter test. |

## 8. Notes on the local stack

### 8.1 One origin

`/api`, `/socket.io`, `/uploads` and `/class-recordings` are proxied to the
backend; `/meet`, `/ws` and `/livekit` are proxied to the classroom. The
websocket locations use a `map` for the `Connection` header — hardcoding
`Connection "upgrade"` breaks Socket.IO's long-polling fallback.

`proxy_pass` must not carry a URI when the upstream is a variable: nginx
replaces the whole request URI with it, which turned every `/api` route into
`{"error":"Route not found"}`.

The `Host` header is forwarded as `$http_host`, not `$host`. `$host` drops the
port, so the backend did not know the app was served on `:8080` and built the
classroom join URL as `http://localhost/meet/…` — a port where nothing listens.

### 8.2 The plugNmeet client is served with relative URLs

`client/local/config.js` sets `serverUrl: '/meet'` and
`staticAssetsPath: '/meet/assets'`. A relative path resolves against the
page's own origin, so the same build works for the user's browser (on the
host) and for the recorder's headless Chrome (inside the container).

### 8.3 The recorder needs a "localhost" that means something

The classroom client is given two `localhost` URLs: the LiveKit signalling
host (the plugNmeet server rewrites `host.docker.internal` → `localhost`) and
the NATS websocket (`nats_info.nats_ws_urls`, delivered verbatim). For the
user's browser that is the Windows host, where both are published. For the
recorder's headless Chrome it is the recorder *container's* loopback, where
neither is listening — so the recording never joined the room and every
recording failed with `websocket url timeout reached`.

`infrastructure/plugnmeet/localproxy.py` runs inside the recorder container and
forwards:

```
127.0.0.1:8080 -> frontend:80    nginx: the classroom AND /ws (NATS)
127.0.0.1:7883 -> livekit:7880   LiveKit signalling (SFU)
```

It is started as a Compose `post_start` hook so the image's own entrypoint
(pulseaudio, then the recorder binary) still runs unchanged.

### 8.4 The recorder waits for its X server

The published recorder launched Chrome in the same instant it spawned Xvfb.
The X server is not usable until the keymap has been compiled, so on a cold
container Chrome died with `Missing X server or $DISPLAY` and the recording
was aborted before it began.

The local stack therefore builds the recorder from the vendored source with
that wait added:

```bash
docker build -f infrastructure/plugnmeet-recorder/docker-build/Dockerfile.local \
  -t acadynex/plugnmeet-recorder:local infrastructure/plugnmeet-recorder
```

The compose file uses that image instead of the published one.

### 8.5 The classroom needs more RAM than the LMS

The classroom stack asks for 5.4 GiB of container limits. On a 8 GB machine
that leaves room for exactly one concurrent recording; the LMS counts the
slots itself (`backend/src/services/mediaAdmission.js`) and tells the teacher
when a class will run without a replay.

## 9. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `/api/...` answers `{"error":"Route not found"}` | nginx's `proxy_pass` carries a URI next to a variable. Remove the URI. |
| The classroom frame is blank | The classroom is on another origin, or the join URL lost the port. Check `curl -sI localhost:8080/meet/`. |
| `nats could not be resolved` in the nginx log | The classroom service is not on the app network. `nats` must be attached to `appnet`. |
| Every recording fails with `websocket url timeout reached` | The recorder's forwarder is not running. Check `docker exec plugnmeet-recorder ps aux \| grep localproxy`. |
| `Missing X server or $DISPLAY` | The recorder image is the published one instead of the patched local build. Rebuild it (§8.4). |
| `PLUGNMEET_API_SECRET is missing or still the CHANGE_ME placeholder` | Expected on a local stack — the placeholder is used consistently in all three places. Rotate it (in all three) before exposing the stack. |
| The student login returns `403 DEVICE_LOCKED` | The account is locked to a device id. Use the one recorded in `users.locked_device_id`, or clear the lock as admin. |
