# Acadynex — Brand Design & Asset Kit

Source of truth for the Acadynex identity: the supplied brand pack in this folder
(`Acadynex brand design.pdf`, Assets 2–5, `glyphs.json`), the self-contained
logo masters derived from it, and a reproducible pipeline that turns them into
web, social and video deliverables.

Everything in this kit is **Acadynex**: Navy `#2B4162`, Light `#F5F0F6`, the
supplied “N” symbol, and the real **acadynex** wordmark outlines recovered from
the supplied PDF. The supplied pack files are kept **verbatim** and are never
edited by the pipeline.

## At a glance

| What | Where | Count / result |
|---|---|---|
| Supplied pack (read-only) | `Acadynex/Brand_design/` | 9 files, SHA-256 pinned & unchanged |
| Served logo masters | `Acadynex/frontend/public/brand/` | 8 files (mark, lockup, app icon) |
| High-resolution exports | `Acadynex/frontend/public/brand/exports/` | 19 PNG rasters + catalog |
| Animated logo stings | `Acadynex/frontend/public/brand/motion/` | 2 self-contained HTML files |
| Archive mirror | `Acadynex/Brand_design/brand_exports/` | byte-identical copy of exports + motion + catalog |
| Motion-graphics brand set | `Acadynex/frontend/public/motion_graphics_assets/00_brand_identity/` | 8 files (byte-identical to the served masters) |
| Ledger export | `Acadynex/scripts/` | `generate_brand_exports.cjs`, `verify_brand_exports.cjs`, `fonts/`, `package.json` |
| Wordmark proof | `Acadynex/Brand_design/_verify-wordmark.cjs` | ✅ PASS — IoU 90.596% (hard-edged raster vs supplied raster) |
| Export verification | `Acadynex/scripts/verify_brand_exports.cjs` | ✅ PASS — see [Verification](#verification) |

## 1. Supplied pack — do not edit

The supplied inputs are byte-for-byte as delivered. The verification script
pins these SHA-256 hashes.

| File | What it is | Notes |
|---|---|---|
| `Acadynex brand design.pdf` | Supplied brand design PDF | Embeds the Neulis Sans Medium subset used to recover the wordmark outlines |
| `Asset 2acadynexlogo.svg` | Symbol, Acadynex Navy (`#2B4162`) | 3 vector paths, `viewBox="0 0 604.4 398.49"` |
| `Asset 2acadynexlogo.png` | Symbol, Navy, supplied raster | 1210×798 (2× the SVG) |
| `Asset 3acadynexlogo.svg` | Symbol, Acadynex Light (`#F5F0F6`) | Same artwork in light |
| `Asset 3acadynext.png` | Symbol, Light, supplied raster | 1210×798 (2× the SVG) |
| `Asset 4acadynexlogo.svg` | Supplied horizontal lockup, Navy | Wordmark is live `<text>` in the licensed font → not served; see below |
| `Asset 5acadynexlogo.svg` | Supplied horizontal lockup, Light | Wordmark is live `<text>` |
| `Asset 5acadynexlogo.png` | Supplied horizontal lockup, Light, raster | 3664×798 (2× the 1831.28×398.49 viewBox) |
| `glyphs.json` | Recovered wordmark glyph outlines + advances | Generated from the PDF by `_cff-glyphs.cjs`; treated as a supplied input |

<details>
<summary>SHA-256 of the supplied originals (as pinned in the verifier)</summary>

| File | SHA-256 |
|---|---|
| `Acadynex brand design.pdf` | `dda2de73707ebb414ff7aac102a65405e3ab5f2eb3edfe1105abd1fceddff131` |
| `Asset 2acadynexlogo.png` | `f307eeeb724122396badf84eaab98149ddf6f10c072a106bc9e6fb7dee16aa39` |
| `Asset 2acadynexlogo.svg` | `9ea11de6b4f58fee4e861bbb2ee41e6c558ce1b5d49ea0c405c5095583465603` |
| `Asset 3acadynexlogo.svg` | `16e1a266d0ada332f038c1894874af4c6437fff529818e95afcc6bc2ab351bac` |
| `Asset 3acadynext.png` | `236077cde29e7ab4c04d31640d73c72eccdde984d3d6d970270f8e285448ea47` |
| `Asset 4acadynexlogo.svg` | `b121f437b4c1679946b3e87b7655760c9ba1747858c5a81c855d67fe03cf67c2` |
| `Asset 5acadynexlogo.png` | `e4e057df478bbce100e9d5bb608ecac732f0ec52ae6166cfd5cef7732d0fb993` |
| `Asset 5acadynexlogo.svg` | `cc44f6556ada0fbbe2525b9bca88a201254f7fe626f1dd9fee5a882b1e0f0143` |
| `glyphs.json` | `f82d641898e6441cd6da93336d263f69c7121ede91141d5f8d34a886cacfc514` |

</details>

### Why the served lockups are rebuilt, not copied

Assets 4 and 5 draw the wordmark as live `<text>` in **Neulis Sans Medium**.
That font is licensed (The Type Founders) and no font file was supplied, so a
browser without it would render a fallback face — a broken logo. The PDF,
however, embeds a subset of that very font. `_cff-glyphs.cjs` + `_type2.cjs`
extract the true outlines into `glyphs.json`, and `_build-lockup.cjs` lays them
out using the supplied lockup's own run positions and letter-spacing. The
result is the supplied artwork made self-contained — not a redraw, and no font
licensing question. `_verify-wordmark.cjs` is the pixel proof.

## 2. Served logo masters — `frontend/public/brand/`

| File | Source | Details |
|---|---|---|
| `acadynex-mark-navy.svg` | Supplied Asset 2, verbatim paths | `fill #2B4162`, viewBox `0 0 604.4 398.49` |
| `acadynex-mark-light.svg` | Supplied Asset 3, verbatim paths | `fill #F5F0F6`, viewBox `0 0 604.4 398.49` |
| `acadynex-mark-navy.png` | Byte-identical copy of supplied Asset 2 PNG | 1210×798, transparent |
| `acadynex-mark-light.png` | Byte-identical copy of supplied Asset 3 PNG | 1210×798, transparent |
| `acadynex-lockup-navy.svg` | `_build-lockup.cjs` — supplied mark paths + recovered wordmark | `fill #2B4162`, viewBox `0 0 1831.28 398.49`, **no `<text>`** |
| `acadynex-lockup-light.svg` | `_build-lockup.cjs` — same, light | `fill #F5F0F6`, viewBox `0 0 1831.28 398.49`, **no `<text>`** |
| `acadynex-lockup-light.png` | Byte-identical copy of supplied Asset 5 PNG | 3664×798, transparent |
| `acadynex-appicon.svg` | `_make-favicon.cjs` | 64×64 viewBox: light mark on a navy rounded tile (`#2B4162`, `rx=14`) |

**Aspect ratios — never stretch:** lockup `1831.28 : 398.49` (≈ 4.5955 : 1);
symbol `604.4 : 398.49` (≈ 1.5167 : 1); app-icon tile `1 : 1`.

The same pipeline also owns these adjacent outputs (outside this folder):

| File | Owner script |
|---|---|
| `frontend/public/favicon.svg` | `_make-favicon.cjs` (symbol on transparent, square) |
| `frontend/public/apple-touch-icon.png` | `_make-favicon.cjs` (180×180 navy tile) |
| `android_acadynex/app/src/main/res/drawable/ic_launcher_{foreground,background}.xml`, `drawable/logo.png`, `mipmap-*/ic_launcher*.png` | `_make-android-assets.cjs` — note the Android project folder is **`android_acadynex`** |

### Which variant where

| Placement | Variant |
|---|---|
| Light surfaces (canvas, white cards, printed light) | **navy** artwork |
| Dark surfaces (dark canvas, video, OG cards) | **light** artwork |
| Collapsed rail, favicon, avatar/monogram, watermark | **symbol** |
| Sidebar, login, end-card, OG, lower-third | **lockup** (or symbol + wordmark as composed in the lower-third) |
| Home-screen / app tile | **appicon** |

Keep clear space around the lockup; do not recolour the mark outside the brand
pair, add effects to it, or re-typeset the wordmark. Supporting copy in the
generated cards uses the self-hosted Inter fallback (see §5).

## 3. Generated high-resolution exports

Full per-file table with output sizes and purposes:
**[`frontend/public/brand/exports/BRAND_EXPORTS_CATALOG.md`](../frontend/public/brand/exports/BRAND_EXPORTS_CATALOG.md)**
(identical copy at `Brand_design/brand_exports/BRAND_EXPORTS_CATALOG.md`).

| Group | Files | Output | Notes |
|---|---|---|---|
| Transparent marks | `acadynex-mark-primary-{navy,light}-{1024,2048,4096}.png` | 1024×675, 2048×1350, 4096×2701 | Native mark aspect; alpha |
| Transparent lockups | `acadynex-lockup-horizontal-primary-{navy,light}-{1920w,3840w}.png` | 1920×418, 3840×836 | Native lockup aspect; alpha |
| App icons | `acadynex-appicon-primary-navy-{512,1024}.png` | 512², 1024² | Light mark on navy rounded tile; transparent corners |
| Social / OG | `acadynex-og-social-primary-navy-2400x1260.png`, `acadynex-social-square-primary-navy-2160x2160.png`, `acadynex-social-story-primary-navy-2160x3840.png` | 2400×1260, 2160², 2160×3840 | 2× renders of 1200×630 / 1080² / 1080×1920; OG path is the one referenced by `frontend/index.html` |
| Video plates | `acadynex-video-lowerthird-primary-navy-3840x2160.png` (transparent), `acadynex-video-endcard-primary-navy-3840x2160.png`, `acadynex-video-logo-sting-poster-primary-navy-3840x2160.png` | 3840×2160 | 2× renders of 1920×1080 stages |
| Watermark | `acadynex-watermark-monogram-primary-light-1024.png` | 1024×675 | Transparent light symbol at 55% opacity for DRM overlays |
| Motion | `acadynex-logo-sting-navy.html`, `acadynex-logo-sting-transparent.html` | self-contained HTML | see below |

All rasters are sRGB; transparent assets carry an alpha channel. The OG path
matches the `<meta property="og:image">` / `twitter:image` entries in
`frontend/index.html` (`2400×1260`).

### Animated logo stings

Two self-contained HTML files (no network, no external assets; Inter is
embedded as base64 WOFF2):

- `motion/acadynex-logo-sting-navy.html` — dark Acadynex field, glow + orbit
  rings, lockup reveal, accent rule, “Every learning sphere. One platform.”,
  `acadynex.vita-m.com`.
- `motion/acadynex-logo-sting-transparent.html` — same four elements, no
  backdrop, for compositing over dark footage.

Both animate for ~3 seconds with a `prefers-reduced-motion` end-state fallback.
Open at 1920×1080 (browser zoom 100%) and screen-record, or capture frames.
The 4K `acadynex-video-logo-sting-poster` is the final frame of the navy sting.

### Mirrors

`Brand_design/brand_exports/` holds byte-identical copies of every export, the
catalog, and a `motion/` subfolder with both HTML stings — use it as the
archive/editable deliverable. `Brand_design/motion_graphics_assets/00_brand_identity/`
mirrors the 8-file motion-graphics brand set that is served from
`frontend/public/motion_graphics_assets/00_brand_identity/`.
Acadynex intentionally does **not** ship the previous screen-capture / icon
library: the motion-graphics folder contains only `00_brand_identity` (8 files:
appicon SVG, lockup light PNG + both lockup SVGs, mark PNGs + SVGs).

## 4. Rebuild — from supplied artwork to every output

Run from the repository root (`C:\Users\HP\Desktop\edusuite`). Ordered pipeline:

```bash
# 1. (optional) re-extract the wordmark outlines from the supplied PDF.
#    Reproduces Brand_design/glyphs.json; the supplied PDF is only read.
node Acadynex/Brand_design/_cff-glyphs.cjs "Acadynex/Brand_design/Acadynex brand design.pdf" "Acadynex/Brand_design/glyphs.json"

# 2. rebuild the self-contained lockups (supplied mark paths + glyphs.json)
node Acadynex/Brand_design/_build-lockup.cjs Acadynex/Brand_design/glyphs.json

# 3. favicon, app icon SVG, apple-touch-icon.png
node Acadynex/Brand_design/_make-favicon.cjs

# 4. Android launcher icons + in-app logo (writes under android_acadynex/)
node Acadynex/Brand_design/_make-android-assets.cjs

# 5. high-resolution exports, animated stings, catalog, mirrors, 8-file brand set
npm install --prefix Acadynex/scripts
node Acadynex/scripts/generate_brand_exports.cjs

# 6. proofs
node Acadynex/Brand_design/_verify-wordmark.cjs
node Acadynex/scripts/verify_brand_exports.cjs
```

Notes:

- Steps 1–4 keep the supplied originals untouched; step 3 also rewrites
  `frontend/public/favicon.svg` + `frontend/public/apple-touch-icon.png`, and
  step 4 writes under `Acadynex/android_acadynex/...` (the folder is
  `android_acadynex`, not the old `android_edusuite`).
- Step 5 needs only Node 24 + `@resvg/resvg-js` (declared in
  `Acadynex/scripts/package.json`, installed into the git-ignored
  `Acadynex/scripts/node_modules`). No browser, Chrome or network access is
  required at render time.
- The export script is idempotent: it rewrites all 19 rasters, 2 HTML stings,
  2 catalogs, both `brand_exports` mirrors and the 8-file identity sets.
- To refresh only the high-resolution pack, run step 5–6 alone.

## 5. How the exports are rendered

`Acadynex/scripts/generate_brand_exports.cjs` builds an SVG composition for
each deliverable and rasterises it with [resvg](https://github.com/RazrFalcon/resvg)
via `@resvg/resvg-js`:

- **Logo artwork** is injected as the supplied vector paths (mark → 3 paths,
  lockup → 4 paths, wordmark → recovered outlines from `glyphs.json`). No logo
  is ever redrawn or replaced with text.
- **Supporting copy** is the only live text, set in **Inter** (SIL OFL 1.1), the
  brand's documented fallback because the licensed Neulis Sans is not supplied.
  The HTML stings embed Inter v12 Latin WOFF2 from `frontend/public/fonts/`.
  resvg reads the same Inter v12 Latin outlines converted to TTF in
  `Acadynex/scripts/fonts/` (see `fonts/README.md`), so rasters and HTML share
  one typeface and metrics.
- **Colour** used by the compositions: Navy `#2B4162` (glow only), Light
  `#F5F0F6` (artwork/text), dark canvas `#0D1119`, dark slab `#121722`,
  on-dark accent `#A9BFE2`, accent-soft `#C9DAF2`; pill ink `#DCE5F3`.
- **Copy**: kicker “The Operating System for Modern Learning Institutes”;
  headline/tagline “Every learning sphere. One platform.”; four pillars on the
  story: Live classrooms · Fee ledger · CBT assessment · Learning analytics;
  domain `acadynex.vita-m.com`.

**Why resvg and not a headless browser?** The original export sketch used
Puppeteer + Chrome. In the restricted Windows sandbox this workspace runs in,
Chromium cannot start: its Mojo IPC needs Windows named pipes, which the
sandbox denies (`FATAL:mojo\public\cpp\platform\platform_channel.cc:112 Check
failed: Access is denied (0x5)`), and launching it with piped stdio also fails
with `spawn EPERM`. `chrome-headless-shell` hits the same Mojo wall. resvg is a
pure renderer that produces the same pixel dimensions from deterministic SVG —
so the pack builds reliably here and in CI. If a browser-rendered HTML/CSS
variant is ever needed, the SVG compositions in the script are the single
source of geometry and copy to port from.

## 6. Verification

Run both proofs from the repository root:

```bash
node Acadynex/Brand_design/_verify-wordmark.cjs
node Acadynex/scripts/verify_brand_exports.cjs
```

### Wordmark proof — `_verify-wordmark.cjs` (last run: PASS, exit 0)

The script reads the **shipped** `frontend/public/brand/acadynex-lockup-light.svg`,
confirms its mark paths are the supplied artwork, rasterises the whole lockup at
3664×798 and compares it with the supplied `Asset 5acadynexlogo.png`:

| Metric | Result |
|---|---|
| Mark paths verbatim from supplied artwork | yes |
| Wordmark IoU (hard-edged raster vs antialiased supplied PNG) | **94.27%** |
| Whole-lockup IoU | **90.596%** |
| IoU with 1 px dilation (edge tolerance) | **90.238%** |
| Supplied ink covered by recovered shape (1 px dilated) | 94.31% |
| Alpha-area delta (antialiasing-sensitive) | −5.59% |
| Recovered vs supplied ink box | within 1–2 px (0,0,3652,796 vs 0,1,3653,797) |
| Verdict | ✅ wordmark matches the supplied raster |

### Export verification — `verify_brand_exports.cjs`

Read-only check over the whole kit. It asserts:

- the 9 supplied originals still match their pinned SHA-256 hashes;
- the 8 served masters exist and contain the Acadynex viewBoxes, fills and
  vector paths (lockups have 4 paths and no `<text>`; mark has 3 paths);
- exactly the 19 expected rasters + 2 motion HTML + catalog exist (no leftovers);
- every PNG has the expected pixel dimensions; transparent assets actually carry
  alpha at the expected coverage; opaque cards are fully opaque;
- alpha ink bounding boxes preserve the supplied mark (1.5167) and lockup
  (4.5955) aspect ratios, and are not clipped; the watermark's max alpha is
  ≈ 55%; the app icon has transparent rounded corners;
- `Brand_design/brand_exports/` and `motion/` are byte-identical mirrors;
- both `motion_graphics_assets/00_brand_identity/` folders hold exactly the 8
  masters, byte-identical;
- motion HTML embeds the real Acadynex lockup path + the wordmark signature,
  has no legacy mark path and no previous-brand strings;
- scans all generated text (SVG/HTML/MD/scripts) for previous-brand strings,
  the old domain and the old mark path;
- re-runs the wordmark proof and requires PASS.

Last run: **PASS — 132 checks passed, 0 failed** (exit 0). Both proofs are
deterministic and read-only.

### Platform-wide copy / palette guard (lead-owned)

`node Acadynex/scripts/verify-acadynex.cjs` audits the whole Acadynex copy —
supplied artwork in the app, palette tokens, metadata, classroom/backend/Android
branding and the name sweep. Last run while this kit was being completed:
**74 passed, 0 failed**.

### Manual visual review (performed)

Viewed rendered outputs at full size: OG card, square post, story, lower-third
(composited over black), end-card, sting poster, app icon, navy lockup, and
watermark. Confirmed: real Acadynex mark + `acadynex` wordmark throughout, no
previous-identity artwork or text, no clipped glyphs, correct palette,
`acadynex.vita-m.com` domain, pill copy fully inside the story canvas.

**Known limits**

- The two animated HTML stings are static-validated (valid structure, embedded
  fonts, real lockup paths, no legacy artwork) and their final composition is
  raster-verified via the sting poster. Live browser playback could not be
  screen-checked in this sandbox because Chromium cannot start here; open the
  HTML in Chrome/Edge at 1920×1080 to record.
- Neulis Sans remains licensed/not supplied; the wordmark itself is real
  outlines, and supporting copy uses the Inter fallback as documented.
