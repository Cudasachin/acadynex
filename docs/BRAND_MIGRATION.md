# Acadynex brand restoration — migration report

**Date:** 2026-12-26 → 2026-12-27 (IST)
**Scope:** restore the Acadynex brand design — supplied in `Brand_design.zip` —
across the Acadynex application (React/Vite frontend, Express/PostgreSQL
backend, Android app, brand pack, docs and tooling), while keeping the source
platform's files outside this repository untouched.

**Result:** this repository is the complete, separately buildable Acadynex
platform, restored to the Acadynex identity, with no previous-brand files,
assets or names carried into it.

---

## 1. Repository scope

| Included | Notes |
|---|---|
| `frontend/` | React/Vite SPA: source, public assets, configs, scripts. Build output and `node_modules` are git-ignored. |
| `backend/` | Express API: source, tests, scripts, H5P, migrations, seeds, Dockerfile, `.env.example`. `node_modules` and runtime uploads are git-ignored. |
| `android_acadynex/` | Android app; Gradle caches and build output excluded. |
| `docker-compose.yml`, `infrastructure/`, `coturn/` | Live classroom (plugNmeet): full local stack compose, plugNmeet/LiveKit/NATS/recorder stack + vendored web client, TURN config. `node_modules`/logs excluded. |
| `server-scripts/` | Classroom bootstrap, secret rotation, config convergence, sync verification, image pinning and recording-backup setup scripts. |
| `Brand_design/` | Supplied Acadynex pack extracted verbatim (PDF, Asset 2–5, `glyphs.json`, legacy build scripts) plus generated Acadynex exports and catalog. |
| `docs/`, `scripts/` | Brand/design reference, this report, local-Docker runbook, export generator, verifiers and screenshot capture suite. |

Excluded from version control: `node_modules/`, build caches (`frontend/dist/`,
Android build dirs), `.env` files/secrets, uploads and runtime recording data.
Production host provisioning, TLS vhosts and the marketing/video/research
libraries are not part of this repository; the live classroom itself is.

---

## 2. Step 1 — name sweep and cleanup

A brand-name sweep ran over the application:

- **178 text files** changed, **1,079** brand occurrences replaced,
- **157 paths** renamed (directories and files),
- case-preserving mapping of the previous brand name to `Acadynex` /
  `ACADYNEX` / `acadynex` (title, upper and lower case forms).

It covered the full application: frontend source and public metadata, backend
source/migrations/seeds/tests, Android resources, the Android readme, and the
historical frontend/backend rebrand scripts. The no-op previous-brand sweep
scripts (`frontend/scripts/rebrand-acadynex-frontend.cjs`,
`backend/scripts/rebrand-acadynex-backend.cjs`) were removed.

**Miss found and fixed:** the sweep's text-extension list omitted `.kt`, so the
10 Kotlin files were renamed in path but still declared the previous package
name (`com.<previous>.android`) and imported it (the Android static checker
missed it because it only checked bindings). Every package/import declaration
was fixed and `android_acadynex/scripts/android-static-check.mjs` now fails on
a package↔path mismatch. A later full-tree scan (all extensions, including
`.kt`, `.php`, `.scss`, `.production`, extension-less files) confirms no
unintended previous brand or parent-company name remains. This is exactly the
kind of silent sweep artefact the repository guard
(`scripts/verify-acadynex.cjs`) and the Android checker now catch.

Typical sweep artefacts were then cleaned by hand:
`acadynex → acadynex → edusuite` fallback chains, duplicated `acadynex_*`
`extraData` keys, `LEGACY_VERIFY_PREFIX = '_acadynex-verify'`, duplicated
`ROOM_PREFIX` entries, `acadynex:meeting-left || acadynex:meeting-left`, and
self-referential no-op migration names.

---

## 3. Step 2 — restore the Acadynex brand

### 3.1 Artwork (supplied pack — not redrawn)

The supplied pack in `Acadynex/Brand_design/` is the exact source. Legacy
scripts run against it reproduce the old Acadynex outputs byte-for-byte for the
lockups (`_build-lockup.cjs`) and favicon/app icon/Apple touch icon
(`_make-favicon.cjs`); `_verify-wordmark.cjs` proves the recovered wordmark
against `Asset 5acadynexlogo.png` (IoU **90.60 %**, ink boxes agree within
1–2 px; the residual is antialiasing of the hard-edged rasteriser).

Restored/shipped:

- `frontend/public/brand/acadynex-mark-{navy,light}.{svg,png}` — supplied
  symbols; navy is the supplied Asset 2 paths, light the supplied Asset 3.
- `frontend/public/brand/acadynex-lockup-{navy,light}.svg` — supplied mark
  paths from Asset 4 + the `acadynex` wordmark outlines recovered from the
  brand PDF's embedded Neulis Sans subset (`_build-lockup.cjs` + `glyphs.json`).
- `brand/acadynex-lockup-light.png`, `brand/acadynex-appicon.svg`,
  `favicon.svg`, `apple-touch-icon.png`, `icons/icon-192.png`, `logo.png` —
  legacy Acadynex outputs (`_make-favicon.cjs`, legacy master reference).
- `brand/exports/` — **19** freshly rendered PNGs from the Acadynex vector
  masters and real wordmark outlines: 6 marks (1024/2048/4096 × navy/light),
  4 lockups (1920w/3840w × navy/light), 2 app tiles, OG 2400×1260, square
  2160×2160, story 2160×3840, lower-third, end-card, logo-sting poster and
  watermark. `brand/motion/` — 2 self-contained animated logo-sting HTMLs.
  Mirrored byte-identically into `Brand_design/brand_exports/` and listed in
  `BRAND_EXPORTS_CATALOG.md`.
- `motion_graphics_assets/00_brand_identity/` — the 8-file Acadynex identity
  set mirrored in `frontend/public` and `Brand_design`.
- `_make-android-assets.cjs` (path adapted to `android_acadynex`) rebuilt the
  Android adaptive launcher foreground/background, `drawable/logo.png` and all
  mipmap densities from the supplied mark.

The export generator was rewritten to compose SVG and rasterise with
`@resvg/resvg-js` (no Chrome/Puppeteer dependency; see `scripts/package.json`).
Rebuild: `npm install --prefix Acadynex/scripts` then
`node Acadynex/scripts/generate_brand_exports.cjs`. Verify:
`node Acadynex/scripts/verify_brand_exports.cjs` — **132 checks, 0 failed**.

### 3.2 Frontend identity

`frontend/src/index.css` + `tailwind.config.js` now implement the Acadynex
brand system:

- Navy `#2B4162`, Light `#F5F0F6`; light surfaces `#F5F0F6 / #FAF7FB / #FFFFFF /
  #F7F3F9 / #F1EBF5 / #E9E1EF`; navy-tinted ink `#17202F / #3F4B60 / #66728A /
  #8F99AC`; accent/on-accent pair; dark navy-black surfaces
  `#0D1119 / #121722 / #161C28 / #1E2533 / #232B3B`; dark accent `#A9BFE2`.
- Typography: `Neulis Sans` first everywhere with self-hosted **Inter**
  fallback; the later **TT Commons Pro** identity (font files, `@font-face`,
  preloads, Tailwind families, CSS token) removed. The licensed Neulis Sans
  Medium is not in the pack, so its `@font-face` stays commented exactly as in
  the legacy system; dropping `NeulisSans-Medium.woff2` into
  `frontend/public/fonts/` and uncommenting it is the only step to switch.
- `Logo.jsx` → supplied `acadynex-mark-*` / `acadynex-lockup-*` assets at the
  supplied dimensions (`604.4 × 398.49` mark, `1831.28 × 398.49` lockup).
  `brand/markPath.js` → the three supplied Asset-2 paths; `AcadynexLoader.jsx`
  renders them. The loader and meeting-room components were renamed to
  `AcadynexLoader.jsx` / `AcadynexMeetingRoom.jsx` by the sweep.
- `index.html`, `manifest.webmanifest`, `offline.html`, `sw.js`
  (`acadynex-shell-v4`), `theme-init.js`: Acadynex title/meta/OG, Navy theme
  colour, Acadynex light/dark backgrounds, Inter preloads, canonical
  `acadynex_*` keys with a clean `edusuite_*` fallback chain. Fixes made here:
  the sweep had left `theme-init.js` deleting the key it just wrote that same
  instruction; `storageKeys.js` had duplicated fallback chains. Both cleaned.
- Landing/marketing (13 files): removed the old coral/secondary accent
  (`#E94B36`), coral wash, monochrome `#171719` fills and old ink shadows;
  selected indicators and decorative rings use the Acadynex accent/lightened
  navy; landing stage pinned to the Acadynex-light stage. `Navbar`,
  `StudentIDCardModal`, `PayLinkPage`, `useRazorpay`, `PollComposer` brand
  colors fixed to Navy. `nginx.conf` wording fixed. No previous-brand wordplay
  or claims remained in copy.
- `plugnmeet-theme.css`: classroom palette moved from the later
  charcoal/cool-white theme to the Acadynex navy ramp in light and dark
  (semantic reds kept).

26 frontend files changed in this pass in addition to the sweep.

### 3.3 Backend defaults, emails, seeds and contracts

- `plugnmeetAdapter.js` `custom_design` accents: `primary_color '#2B4162'`,
  `dark_primary_color '#A9BFE2'`, `secondary_color '#3F4B60'`,
  `dark_secondary_color '#C9D3E4'`; logos `acadynex-mark-light.svg` /
  `acadynex-mark-navy.svg`; custom CSS URL kept.
- Email `_layout.js` + `brandRules`: accent `#2B4162`, accentDeep `#1D2E48`,
  canvas `#F5F0F6`, slab `#FAF7FB`, logo `acadynex-lockup-light.png`,
  `portalName` defaults `Acadynex`.
- Domain/contact defaults: `acadynex.vita-m.com` (runtime, socket/CORS,
  recordings, WhatsApp, cron, email links, JWT defaults `acadynex-api` /
  `acadynex-app`), branch seed emails `delhi@acadynex.vita-m.com` etc.
- Seeds: demo accounts `*@acadynex.com`; the demo password is
  `Acadynex@2026!` and `demo_data.sql`'s bcrypt hashes were re-generated and
  verified for that password (the inherited hashes matched neither Acadynex
  password). `seed_demo_data.js` / `seed_rich_showcase.js` updated.
- Migrations `069_acadynex_brand_repair`, `070_acadynex_host_repair`,
  `074_acadynex_primary_in_domain` now repair stored brand literals/hosts to
  Acadynex; append-only migration history (000–068) preserved.
- `Acadynex/.env.example` and `backend/.env.example`: `DB_NAME=acadynex`,
  `MAIL_PORTAL_NAME=Acadynex`, `MAIL_FROM=no-reply@acadynex.com`,
  `ACADYNEX_*` placeholders, `BACKEND_URL=https://acadynex.vita-m.com`,
  `E2E_PASSWORD=Acadynex@2026!`. No real secrets copied.
- Clean-up: verification prefixes `_acadynex-verify` (canonical) vs
  `_edusuite-verify` (legacy) are distinct again; room/user id prefixes
  canonical `acadynex-*` vs legacy `edusuite-*`; `extraData` emits unique
  Acadynex + legacy keys; webhook/recording/GCS purge parse both generations
  without duplicates. Backend production code contains no previous-brand or
  parent-company references; frontend company/contact references are VITA-M
  only (`business@vita-m.com`, `vita-m.com`).
- Company/contact references in the Acadynex frontend (landing, navbar, demo
  request, programme modal, login, settings, student support) were switched
  from the parent-brand contact to **VITA-M**: `business@vita-m.com`,
  `https://vita-m.com`, displayed as `VITA-M` (and `vita-m.com →` in link
  text). The existing WhatsApp / phone number is kept. The built `dist`
  chunks were updated to match the source.
- 24 backend files modified, 1 no-op script deleted; 328 JS/CJS/MJS files
  syntax-checked; DB-free suites pass (see §5).

**Intentionally preserved legacy identifiers (EduSuite generation):**
`edusuite-class-*` / `edusuite-user-*` room/user prefixes and
`edusuite_class_id` / `edusuite_batch_id` extraData keys; `_edusuite-verify` /
`edusuite-verify=` DNS verification; `edusuite-class-{id}` recording/GCS purge
key; GCS/S3 bucket defaults (`edusuite-recordings`, `edusuite-salt`); historical
migrations 000–068. They are technical contracts/data facts, not brand.

### 3.4 Android (`android_acadynex/`)

30 files changed. Package/imports/namespace/applicationId →
`com.acadynex.android`; app name `Acadynex`; default server
`https://acadynex.vita-m.com`; prefs `acadynex_session` (+ `_enc`) with
`edusuite_session` legacy; User-Agent `Acadynex-Android-Native/2.0`; JS hook
`__acadynexMute`. Palette moved from the old purple/slate to Acadynex navy
(`#2B4162`), light (`#F5F0F6`), dark surfaces `#0D1119/#161C28/#121722/#1E2533`
and lightened-navy accent `#A9BFE2` with `#0D1119` on-accent ink; semantic reds
kept. Launcher assets regenerated from the supplied mark (3/3 path strings
byte-identical to Asset 3, fills `#F5F0F6` on `#2B4162`); manifest now points
at `@mipmap/ic_launcher` / `ic_launcher_round` (it previously pointed at the
old `@drawable/logo`). Login server-override persistence bug fixed: the hidden
field no longer overwrites a saved custom host. Static checker extended with
identity checks and run: **exit 0, "no problems found"**; resources compiled
and linked offline with `aapt2` (application label `Acadynex`, `Theme.Acadynex`,
launcher resources resolve). Full Gradle build not run (no Gradle distribution
or dependency cache offline).

### 3.5 Product imagery

The shipped UI screenshots were navy-era platform captures carrying the
previous brand's lockup. They now carry Acadynex brand art:

- **24** desktop/mobile/tablet screenshots had the top-left lockup replaced by
  the supplied Acadynex lockup (navy on light, light on dark) with matching
  background; layout/ratios 136×30 desktop, 151–156×33 mobile, 105×23 tablet.
- Both light CBT-runner captures had the old E2E watermark (a student email on
  the previous brand's domain and a session id) removed and the option row
  reconstructed from its identical neighbour row.
- Stock education photos are unchanged.
- The previous brand's 4K capture library (`motion_graphics_assets/01…08`) was
  not carried into this repository. Fresh captures can be produced with
  `Acadynex/scripts/capture_screens_4k.js` (already Acadynex-named/defaults).

---

## 4. Previous-brand references: none

The repository contains **no previous-brand name, mark, asset or parent-company
contact**. A full-tree scan (all text file types, including the built export
HTML and the tracked classroom client build in
`infrastructure/plugnmeet/client/dist`; only `node_modules` and the LMS's local
`frontend/dist` are excluded) returns zero matches for the previous brand name
or the retired parent-company name. No file or directory name in the
repository contains them either.

The only backward-compatible hooks are technical contracts from the EduSuite
generation: `edusuite_*` storage keys, `edusuite-*` room/user prefixes and
`_edusuite-verify` DNS verification, all accepted as fallbacks where listed in
`docs/design/acadynex-brand.md`. The classroom listener in
`AcadynexMeetingRoom.jsx` matches the Acadynex event suffix (`class-state`,
`meeting-left`, `open-poll`) regardless of the legacy prefix a pre-rename
classroom client may send; no previous-brand literal is needed for that.

**Contact details** throughout the landing, login, demo, programme, settings
and student-support flows are **VITA-M**: `business@vita-m.com`,
`https://vita-m.com`, with the existing WhatsApp / phone number kept. Brand
defaults and deployment references use `acadynex.vita-m.com`.

---

## 4a. Live classroom added (2026-12-27)

The initial brand-restoration commit shipped the LMS's live-class *code* but
not the classroom stack. The live classroom is now part of this repository so
the Live Classes feature is complete end to end:

- **Orchestration:** root `docker-compose.yml` (project `acadynex`, images
  `acadynex/*`, isolated `acadynex_*` volumes) includes
  `infrastructure/plugnmeet/docker-compose.yml`; the SPA proxies `/meet/`,
  `/ws` and `/livekit/` same-origin through `frontend/nginx.conf`.
- **Classroom stack:** `infrastructure/plugnmeet/` (compose, plugNmeet server /
  LiveKit / NATS / recorder configs, SQL, tools, README),
  `infrastructure/plugNmeet-recorder/` (local recorder build),
  upstream `plugNmeet-server/`, `plugNmeet-protocol/` and `plugNmeet-install/`
  reference sources, plus `coturn/turnserver.conf` (+ `.example`).
- **Vendored web client:** `infrastructure/plugnmeet/client/` (source + built
  `dist/`) — title `Acadynex Classroom`, Acadynex mark URLs
  (`https://acadynex.vita-m.com/brand/acadynex-mark-{navy,light}.svg`),
  `acadynex:open-poll` / `acadynex:meeting-left` lifecycle events, and
  Acadynex-palette defaults in `config.js` (Navy `#2B4162`, dark accent
  `#A9BFE2`). `AcadynexMeetingRoom.jsx` matches the event suffix, so classroom
  clients deployed before the rename still work.
- **Host/default mapping:** every classroom reference to the previous brand's
  domains and legacy EduSuite hostnames was mapped to `acadynex.vita-m.com`;
  previous-brand name references in configs, client, Dockerfiles, docs and
  scripts were swept to Acadynex. Production server IPs from the source docs
  were replaced with `YOUR_SERVER_IP` placeholders.
- **Ops scripts:** 8 classroom scripts copied into `server-scripts/` and
  rebranded: bootstrap configs, rotate NATS keys, rotate plugNmeet/TURN secret,
  converge classroom creds, configure classroom, verify sync, pin image
  digests, GCS backup setup.
- **Runbook:** `docs/operations/local-docker-stack.md` (rebranded) covers the
  local full-stack and LMS-only commands, seeded accounts and troubleshooting.
- **Local defaults:** `config.yaml`, `config.local.yaml`, `livekit.yaml`,
  `nats-server.conf` and `recorder-config*.yaml` are committed with
  local-development-only keys/placeholders consistent with `.env.example`
  (`ACADYNEX_PLUGNMEET_KEY`, `CHANGE_ME_acadynex_*` secrets, local NATS dev
  keys, `plugnmeet_db_pass`, TURN `REPLACE_WITH_…` placeholder). No production
  credential is committed; rotate all secrets before exposing a stack.
- **Verification:** both compose files and all classroom YAML configs parse;
  every compose-referenced host path exists (`missing refs: 0`); the recorder
  `Dockerfile.local` is present; touched client bundles pass `node --check`;
  `localproxy.py` compiles; and `scripts/verify-acadynex.cjs` now runs **118
  checks** including live-classroom file, compose, client-brand and config
  assertions.

---

## 5. Verification evidence

Run from the repository root unless noted.

| Check | Result |
|---|---|
| **Source repository untouched** — SHA-256 baseline of 2,277 files outside this project tree (frontend/backend sources, brand design, docs/design, Android tree, nginx, scripts, server-scripts, security, coturn, load, root config) before/after | **0 changed, 0 missing** |
| No new/modified files outside this project tree (mtime scan, excluding ignored trees) | none |
| `node scripts\verify-acadynex.cjs` | **118 passed, 0 failed** (includes the VITA-M contact, retired-parent-brand and live-classroom checks) |
| Company/contact layer | `business@vita-m.com`, `https://vita-m.com`, display name `VITA-M` in the 10 frontend files (and the verification-time `dist` chunks); full-tree scan for the retired parent-company name: **0 files** |
| `node Acadynex\scripts\verify_brand_exports.cjs` | **PASS — 132 checks, 0 failed** |
| `node Acadynex\Brand_design\_verify-wordmark.cjs` | exit 0 — IoU **90.596 %** whole lockup / 94.27 % wordmark; ink boxes within 1–2 px; "matches the supplied raster" |
| `node Acadynex\Brand_design\_build-lockup.cjs Acadynex\Brand_design\glyphs.json` | exit 0 — both lockup SVGs reproduced **byte-identically** |
| `node Acadynex\android_acadynex\scripts\android-static-check.mjs` | **exit 0 — no problems found**; 10 Kotlin files, 6 layouts, 81 binding refs, 49 text files scanned, 0 old-brand hits; packages ↔ paths ↔ namespace OK; launcher paths 3/3 identical to supplied Asset 3; 22 resource XML + manifest parse; `aapt2 compile`/`link` exit 0 (offline; test-only stubs for missing AAR attrs) |
| Backend syntax: `node --check` all `src/scripts/tests` JS/CJS/MJS | **328 files, 0 failed** |
| Backend DB-free unit suites (run in `Acadynex/backend`) | plugnmeet-adapter 111, plugnmeet-live-integration 37, plugnmeet-webhook 27, plugnmeet-webhook-secret 4, plugnmeet-recording-path 16, gcs-backup 20, socket-origin 8, whitelabel 16, csp-enforcement 16, jwt-cutoff 11, routes-load 66, migrate 18, migration-atomicity 21, email-service 252, hardening 154, media-admission 134, comms 225 — **0 failed** |
| `node scripts/validate-migrations.mjs` and `--flows` (in-process PGlite) | **0 failures**, including rewritten 069/070/074 |
| Frontend production build (`frontend/`) | **2221 modules transformed, built in 37.19 s**, exit 0 via an in-process `esbuild-wasm` config-loader shim; `dist/index.html` + `dist/assets/index-BFU60mhS.css` + `index-C8iF4UM5.js`; built CSS contains Acadynex palette and no old Ink/charcoal/TT Commons/`--coral` values; ESLint on 17 changed JS/JSX files exit 0. `dist/` is git-ignored and not part of the repository. See limitation below. |
| Screenshot spot checks | 24 re-branded UI captures visually reviewed (desktop light/dark, mobile light/dark, tablet light) — Acadynex lockup, no previous-brand logo; CBT light watermark removed and option row intact (zoomed review). |
| Brand export visual review | OG card, square, story, lower-third over black, end-card, sting poster, 1024 app icon, navy lockup, watermark reviewed via image tool; all real Acadynex artwork with `acadynex.vita-m.com`. |

### Limitations / notes

1. **`npm run build` under this DSH Windows sandbox.** Plain `npm run build`
   fails at Vite config load because esbuild cannot spawn its service process
   (`Error: spawn EPERM`; also hits Playwright/Chrome Mojo named-pipe access
   denied). This is an environment restriction, not a source error: the same
   build was validated through Vite's `--configLoader runner` with an
   in-process `esbuild-wasm` config-loader shim (2221 modules, exit 0), and the
   team's other tools that need child processes/Chrome (screenshot capture,
   HTML animation playback, full Gradle) are unavailable here. On a normal
   machine run `npm run build` in `frontend/` to reproduce. A validated build
   was produced during verification; `frontend/dist/` is git-ignored and not
   part of the repository.
2. **Android:** full Gradle `assembleDebug` not run (no Gradle distribution /
   dependency cache offline). Kotlin correctness is covered by the static
   checker (package↔path, imports, bindings) and resources by offline `aapt2`;
   this is short of a full compile.
3. **Screenshots** are rebranded navy-era captures, not fresh captures of the
   current code. Recapture after deploying with
   `Acadynex/scripts/capture_screens_4k.js`.
4. **Animated logo-sting HTML** files were structurally verified and their
   composition raster-checked via the sting poster, but not played in a
   browser in this sandbox. Play once at 1920×1080 before recording.
5. **No Acadynex deployment was provisioned or touched.** Production host
   provisioning and TLS vhosts are not part of this repository;
   `acadynex.vita-m.com` is the default host from the legacy docs. Provision a
   separate Acadynex stack (own DB/bucket/secrets/plugNmeet/TLS) before going
   live. The local full-stack compose (LMS + classroom) is included.
6. `frontend/node_modules`, `backend/node_modules` and `scripts/node_modules`
   exist locally (git-ignored) so the project can run/verify immediately;
   `npm ci` (or `npm install --prefix scripts`)
   reproduces them.
7. **Live classroom not booted in this environment.** Docker CLI/daemon and a
   POSIX shell are not available in the DSH Windows sandbox, so the classroom
   stack was validated statically — compose/YAML parse, every referenced host
   path exists, client bundle syntax, config/secret consistency, and the
   extended `verify-acadynex.cjs` checks. Run
   `docker compose up -d --build` on a Docker host (then
   `bash server-scripts/verify-classroom-sync.sh`) to exercise it end to end;
   follow `infrastructure/plugnmeet/README.md` and
   `docs/operations/local-docker-stack.md`.
