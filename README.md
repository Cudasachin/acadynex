# Acadynex — The Operating System for Modern Learning Institutes

Acadynex is the academic operating system for universities, coaching
institutes, corporate upskilling, STEM bootcamps and professional academies:
live classrooms, interactive courseware, CBT assessment, a fee ledger that
doubles as classroom access, and built-in learning analytics — in one platform
you own.

This repository is the Acadynex platform: web app, API, Android app, brand kit,
design reference and tooling.

## Brand at a glance

| Token | Value |
|---|---|
| Acadynex Navy | `#2B4162` — primary actions, headings, active states, launcher tile |
| Acadynex Light | `#F5F0F6` — page field, light surfaces, light artwork on navy |
| Symbol | the supplied Acadynex rising-path / angular "N" mark (not redrawn) |
| Lockup | supplied mark + `acadynex` wordmark, Neulis Sans Medium outlines recovered from the brand PDF |
| Brand typeface | **Neulis Sans Medium** (licensed — not included in the pack); self-hosted **Inter** is the first fallback and what renders in practice |
| Product name | **Acadynex** |
| Website & company | **VITA-M** — [vita-m.com](https://vita-m.com) · `business@vita-m.com` |
| Product domain | `acadynex.vita-m.com` |
| Demo accounts | `*@acadynex.com` / `Acadynex@2026!` |
| Android package | `com.acadynex.android` |

Full reference: [`docs/design/acadynex-brand.md`](docs/design/acadynex-brand.md).
How the identity was restored and verified:
[`docs/BRAND_MIGRATION.md`](docs/BRAND_MIGRATION.md).

## What is in this repository

```
├─ frontend/            React + Vite SPA (Acadynex palette, typography, copy, assets)
│  ├─ src/              application source
│  ├─ public/           Acadynex brand art, icons, fonts, product imagery
│  ├─ scripts/          QA and codemod tooling
│  └─ index.html        Acadynex metadata, OG card, pre-paint theme
├─ backend/             Express API + PostgreSQL migrations, seeds and email templates
│  └─ src/              auth, courses, batches, payments, assessments, classrooms, analytics …
├─ android_acadynex/    Android WebView app (com.acadynex.android, Acadynex launcher art)
├─ Brand_design/        supplied Acadynex brand pack + generated Acadynex assets + asset catalog
├─ docs/                brand reference + identity-restoration report
├─ scripts/             Acadynex brand export generator, verifiers, screenshot capture suite
├─ .env.example         local-stack environment template (no secrets)
└─ .gitignore
```

`frontend` and `backend` are a matched pair: the API contract, database
migrations, permission catalogue and role model ship together. The Android app
talks to the same API.

## Running it

Requirements: Node 20+, PostgreSQL 14+ (optional plugNmeet stack for live
classrooms; the LMS runs without it).

```powershell
# 1. Frontend
cd frontend
npm ci
npm run dev        # Vite dev server  (set VITE_API_URL in frontend\.env.local to your API)
npm run build      # production bundle -> frontend\dist

# 2. Backend
cd ..\backend
npm ci
copy .env.example .env        # fill in DB / JWT / Razorpay / mail / plugNmeet values
npm start                      # or: npm run dev  (see backend\package.json)

# 3. Database
#    Run backend/src/migrations in order, then optionally:
#    node backend/src/seeds/seed_demo_data.js   (Acadynex demo accounts)
```

`.env.example` is the local-stack template (DB `acadynex`, mail portal name
`Acadynex`, `ACADYNEX_*` plugNmeet defaults). `backend/.env.example` documents
every server variable. `frontend` uses a same-origin `/api` URL by default, so
a production bundle works on any hostname. No real secrets are committed.

## Verification

Run from the repository root (PowerShell):

```powershell
# brand artwork proof (supplied wordmark vs recovered outlines)
node Brand_design\_verify-wordmark.cjs

# export-pack proof + copy-level brand audit
node scripts\verify_brand_exports.cjs
node scripts\verify-acadynex.cjs

# Android static check
node android_acadynex\scripts\android-static-check.mjs

# backend syntax
Get-ChildItem backend\src,backend\scripts,backend\tests -Recurse -Include *.js,*.cjs,*.mjs |
  ForEach-Object { node --check $_.FullName; if ($LASTEXITCODE) { throw "syntax: $($_.FullName)" } }

# DB-free backend tests
cd backend
node tests\plugnmeet-adapter.test.cjs
node tests\plugnmeet-webhook.test.cjs
node tests\whitelabel.test.cjs
node scripts\validate-migrations.mjs --flows

# frontend production build
cd ..\frontend
npm run build
```

`scripts/package.json` declares the one build-time helper dependency
(`@resvg/resvg-js`) used to regenerate the raster export pack:
`npm install --prefix scripts` then `node scripts/generate_brand_exports.cjs`.
The verification scripts need no dependencies.

Full results and current limitations are in
[`docs/BRAND_MIGRATION.md`](docs/BRAND_MIGRATION.md).

## Product imagery

The UI screenshots under `frontend/public/images/` carry the Acadynex lockup in
their top-left corner; the stock education photos are unchanged. Fresh captures
can be taken against a deployed Acadynex stack with
[`scripts/capture_screens_4k.js`](scripts/capture_screens_4k.js) (already
Acadynex-named, demo accounts `*@acadynex.com` / `Acadynex@2026!`).

## Deployment

`acadynex.vita-m.com` is the Acadynex product host used as the default in
config, seeds and links. Before going live, provision a dedicated Acadynex
stack — its own PostgreSQL database `acadynex`, own `.env`/secrets, own
recordings bucket, own plugNmeet classroom instance and TLS host — and point the
frontend/backend environment at it. Production hosts, keys and certificates are
deployment configuration, not committed values.

The classroom is a separate plugNmeet client served in an iframe on the same
origin. Its theming (light/dark accents, logos, custom stylesheet) is sent from
`backend/src/services/plugnmeetAdapter.js` and `frontend/public/plugnmeet-theme.css`.
