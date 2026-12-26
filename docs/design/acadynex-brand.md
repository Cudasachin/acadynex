# Acadynex — Brand & Design System

> The reference for the Acadynex identity as implemented in this copy of the
> platform. Restored from the legacy Acadynex brand pack (`Brand_design.zip`,
> extracted to `Acadynex/Brand_design/`): the supplied
> `Acadynex brand design.pdf`, supplied marks `Asset 2` / `Asset 3`, supplied
> lockups `Asset 4` / `Asset 5`, `glyphs.json` and the legacy build scripts.
>
> **Where the rules live:** `frontend/src/index.css` (CSS custom properties) and
> `frontend/tailwind.config.js` (the Tailwind mapping). Nothing else should
> hard-code a brand hex or font stack in new work.
>
> **History:** Acadynex is the platform's original identity (the "Academics"
> brand). This repository restores the Acadynex brand design "as it was" — same
> supplied artwork, palette, typeface stack and naming — on top of the current
> application features and platform architecture. See `../BRAND_MIGRATION.md`.

---

## 1. Colour

### The brand pair

| Token | Value | Role |
|---|---|---|
| Acadynex Navy | `#2B4162` | Primary actions, headings, active states, brand emphasis, launcher tile |
| Acadynex Light | `#F5F0F6` | Page background, light surfaces, the wordmark on navy |

Navy is the accent; Light is the page field. The palette is deliberately
narrow — a restrained brand reads as more trustworthy than a colourful one, and
the product is an education ERP that parents and principals look at.

### Implemented tokens — light theme

| Token | Value | Role |
|---|---|---|
| `--brand` | `#2B4162` | Acadynex Navy |
| `--brand-light` | `#F5F0F6` | Acadynex Light |
| `--canvas` | `#F5F0F6` | Page field |
| `--slab` | `#FAF7FB` | Banded background (sidebar, sub-panels) |
| `--card` | `#FFFFFF` | Cards, modals, tables |
| `--inset` | `#F7F3F9` | Recessed areas inside a card |
| `--tile` | `#F1EBF5` | Chips, inactive tabs, subtle fills |
| `--tiledeep` | `#E9E1EF` | Deeper fill |
| `--hair` | `rgba(43,65,98,.10)` | Hairline borders |
| `--hairS` | `rgba(43,65,98,.17)` | Stronger borders, inputs |
| `--blur-band` | `rgba(245,240,246,.86)` | Sticky header blur |
| `--scrim` | `rgba(22,34,58,.42)` | Modal scrim |
| `--ink` | `#17202F` | Primary text |
| `--ink-2` | `#3F4B60` | Secondary text |
| `--ink-3` | `#66728A` | Tertiary text |
| `--ink-4` | `#8F99AC` | Disabled / caption text |
| `--acc` | `#2B4162` | Accent (Navy) |
| `--acc-ink` | `#1D2E48` | Accent ink |
| `--on-acc` | `#FFFFFF` | Text on an accent fill |
| `--acc-tint` | `rgba(43,65,98,.07)` | Accent tint |
| `--acc-hair` | `rgba(43,65,98,.28)` | Accent border |

Navy-tinted neutrals keep the greys in the brand's family. The marketing
`--stage` ramp is the navy-black bookend (`#16223A` → `#1D2E48` → `#26395E`,
stage ink `#F5F0F6`, frame `#0C1220`, washes `rgba(43,65,98,.11)` /
`rgba(116,88,168,.10)` / `rgba(43,65,98,.05)`). The landing page is pinned to
the Acadynex-light stage (`.landing-stage` re-declares the light tokens even
when the app is in dark mode).

Status colours (`ok`, `warn`, `bad`, `info`, plus the `lilac` metric tone) are
deliberately held outside the navy ramp so they never compete with the brand
for attention. They keep the platform's current accessible light/dark ramps.

### Implemented tokens — dark theme

The dark theme is the same brand in low light, not a different product: the
surfaces are a navy-black family and the ink is the Acadynex Light family. The
theme class on `<html>` is unchanged (`darkMode: "class"`).

| Token | Value |
|---|---|
| `--canvas` | `#0D1119` |
| `--slab` | `#121722` |
| `--card` | `#161C28` |
| `--claycard` | `#1A2132` |
| `--inset` | `#1E2533` |
| `--tile` | `#232B3B` |
| `--tiledeep` | `#293144` |
| `--hair` / `--hairS` | `rgba(255,255,255,.10)` / `rgba(255,255,255,.18)` |
| `--ink` | `#F2EFF5` |
| `--ink-2` | `#C3C0CD` |
| `--ink-3` | `#94919F` |
| `--ink-4` | `#6D6A78` |
| `--acc` | `#A9BFE2` (lightened Navy) |
| `--acc-ink` | `#C9DAF2` |
| `--on-acc` | `#0D1119` |
| `--acc-tint` | `rgba(169,191,226,.12)` |
| `--acc-hair` | `rgba(169,191,226,.36)` |
| `--stage` / `--stage-2` / `--stage-3` | `#0B1220` / `#111A2B` / `#17223A` |
| `--frame` | `#05080F` |

The dark `.app-shell` deep-surface ramp keeps the legacy navy values
(`#070C15` / `#0A1220` / `#0F1728` / `#111A2C` / `#141E32` / `#182338` /
`#1C2940`).

**Why the accent changes in dark mode:** navy on a dark field cannot carry a
fill — it disappears against the surface. The dark theme lightens the navy
ramp instead. A lightened fill needs DARK text, which is what `--on-acc`
provides. The rule on accent fills is `text-on-acc`, never `text-white`.

---

## 2. Typography

### The brand typeface, and the honest status of the font

The brand specifies **Neulis Sans Medium**. It is a licensed typeface (The Type
Founders) and **no font file was supplied with the brand pack** — it is not
installed on the build machines and it is not in this repository.

So the stack asks for it first and falls through to a visually compatible face:

```css
--font-sans: 'Neulis Sans', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, …;
```

**Inter is self-hosted** from `frontend/public/fonts/` (SIL Open Font License
1.1, weights 300–800, `font-display: swap`). The Google Fonts CDN dependency
was removed: it was a third-party request on every page load of a self-hosted
product and broke deployments on offline boxes.

The product therefore renders in Inter everywhere in practice. The **TT Commons
Pro** font from the later monochrome identity is **not** part of this
repository: its files, `@font-face` blocks, preload hints and Tailwind family
entries were removed.

**To switch the whole product onto the real typeface:** obtain the licensed
`NeulisSans-Medium.woff2` from the Type Founders, drop it in
`frontend/public/fonts/`, uncomment the `@font-face` block in
`frontend/src/index.css`, and uncomment the `--font-sans` family in
`frontend/tailwind.config.js`. Nothing else changes — every family in the stack
already asks for `'Neulis Sans'` first.

### The scale

The type scale is declared in `frontend/tailwind.config.js` (Tailwind v4
ignores `theme.extend.fontSize` from CSS `@theme` when a JS config is loaded).
One family, so hierarchy comes from size, weight and colour. The full token
list is in the config (`text-display-*`, `text-page-title`, `text-h2` …
`text-micro`). The mono role uses the platform's own monospace stack.

---

## 3. The logo

### The supplied assets

The identity is the SUPPLIED Acadynex artwork — it is **not redrawn** and not
approximated:

| File | What it is | Use |
|---|---|---|
| `Brand_design/Asset 2acadynexlogo.svg` / `.png` | The supplied symbol, Acadynex Navy (`604.4 × 398.49`) | Light surfaces |
| `Brand_design/Asset 3acadynexlogo.svg` / `Asset 3acadynext.png` | The supplied symbol, Acadynex Light | Dark surfaces |
| `Brand_design/Asset 4acadynexlogo.svg` | Supplied lockup, navy (live `<text>` wordmark in Neulis Sans Medium) | Reference |
| `Brand_design/Asset 5acadynexlogo.png` | Supplied lockup raster (3664×798 = 2× the SVG) | Reference / verification |
| `Brand_design/Acadynex brand design.pdf` | The supplied brand PDF (embeds the Neulis Sans subset) | Source of the recovered glyph outlines |
| `Brand_design/glyphs.json` | Recovered wordmark glyph outlines + advances | Lockup builder input |

### Shipped files (`frontend/public/`)

| File | What it is | Use |
|---|---|---|
| `brand/acadynex-mark-navy.svg` | Supplied symbol, Navy (`604.4 × 398.49`) | Light surfaces |
| `brand/acadynex-mark-light.svg` | Supplied symbol, Light | Dark surfaces |
| `brand/acadynex-lockup-navy.svg` | Mark + `acadynex` wordmark outlines, Navy (`1831.28 × 398.49`) | Light surfaces, wide placements |
| `brand/acadynex-lockup-light.svg` | Lockup, Light | Dark surfaces, wide placements |
| `brand/acadynex-mark-navy.png` / `-light.png` | Symbol, 1210×798 raster | Where a raster is better (docs, embeds) |
| `brand/acadynex-lockup-light.png` | Lockup, 3664×798 raster (transparent) | Dark surfaces; mail header (`backend/src/email/templates/_layout.js`) |
| `brand/acadynex-appicon.svg` | Light symbol on a Navy rounded tile | Application icon |
| `favicon.svg` | Supplied symbol, Navy on transparent | Browser tab |
| `apple-touch-icon.png` | 180×180 Navy tile with the Light symbol | iOS home screen |
| `icons/icon-192.png` | 192×192 PWA tile | Installable app |
| `logo.png` | Lockup raster (legacy default `/logo.png`) | Legacy paths |
| `brand/exports/*` | High-resolution Acadynex export pack (marks, lockups, app tiles, OG/social cards, video plates, watermark, sting poster) | Marketing / video / OG |
| `brand/motion/*` | Self-contained Acadynex animated logo-sting HTML | Screen-record for video |
| `motion_graphics_assets/00_brand_identity/*` | Mirrored Acadynex mark/lockup/appicon set | Motion graphics library |

### Why the wordmark is outlines, not live text

The supplied lockup SVGs draw the wordmark as a live `<text>` element in
`NeulisSans-Medium`. That font is proprietary and was not supplied, so a
browser without it renders a fallback face — a broken logo.

The brand PDF embeds a subset of exactly that font as a CFF program containing
the glyphs the wordmark needs. The legacy pipeline recovers those outlines into
`glyphs.json` and `_build-lockup.cjs` lays them out using the supplied
positions/advances, emitting self-contained SVGs. The mark paths are copied
verbatim from the supplied SVGs. `_verify-wordmark.cjs` proves the recovered
lockup against the supplied raster (`Asset 5acadynexlogo.png`, 3664×798):
IoU ≈ 90.6 % with the residual being edge antialiasing; the ink boxes agree
within a pixel. This is recovery of the brand's own glyphs, not a redraw.

### Which variant where

| Placement | Variant |
|---|---|
| Expanded sidebar, desktop nav, login, reset-password | Horizontal lockup |
| Collapsed sidebar rail, mobile header, favicon, app icon | Symbol |
| Dark surfaces (meeting chrome, dark modal, dark sidebar) | Light artwork |
| Light surfaces | Navy artwork |

`Logo.jsx` takes a `variant` prop (`'light' | 'dark'`) that names the
**surface**, not the theme — a component inside a dark modal on a light page
still needs the light artwork. `LogoMark` renders the `604.4 × 398.49` symbol;
`LogoFull` renders the `1831.28 × 398.49` lockup. The in-app loader
(`AcadynexLoader.jsx`, `brand/markPath.js`) draws the supplied symbol's three
paths inline with `currentColor`.

---

## 4. The live classroom

The meeting system is a separate application (the plugNmeet client, served in
an iframe), so rebranding it is its own job. Both supported mechanisms are
used:

1. **The SDK's theming API** — `custom_design` in
   `backend/src/services/plugnmeetAdapter.js`. The classroom ships a light and
   a dark theme, so both accents are sent: `primary_color: '#2B4162'` (Navy),
   `dark_primary_color: '#A9BFE2'` (lightened Navy), `secondary_color:
   '#3F4B60'`, `dark_secondary_color: '#C9D3E4'`, with the two supplied marks
   in `custom_logo` (light, on the light header) and `custom_logo_dark` (navy,
   on the dark header) and `custom_css_url` pointing at the stylesheet below.
2. **The custom stylesheet** — `frontend/public/plugnmeet-theme.css` is
   injected into the iframe. It carries the header, footer, participant tiles,
   chat panel, dialogs and whiteboard surfaces in the Acadynex navy ramp.

The client is third-party: the plugNmeet wordmark inside the room cannot be
removed by configuration; the stylesheet hides the copyright line and the
client's own logo, and the Acadynex mark is placed in the header via
`custom_logo`. That is the honest limit of rebranding a third-party app.

The plugNmeet client is a separate application served in the same-origin
iframe. Its meeting lifecycle events are delivered as window messages /
DOM events; `AcadynexMeetingRoom.jsx` listens for the canonical `acadynex:*`
events **and** accepts legacy-prefixed spellings (`edusuite:*` and the
previous brand's events) by matching the event suffix, so a classroom client
deployed before the rename cannot strand a student or a poll. The classroom
works against the same plugNmeet deployment when this app is given its own
Acadynex instance.

---

## 5. Naming, compatibility and what stays "edusuite"

This copy is a **full rename** to Acadynex — every user-facing occurrence of
the previous brand is Acadynex, and the default identifiers are Acadynex.

| What | In this copy |
|---|---|
| User-facing name / copy | **Acadynex** (landing, login, emails, certificates, receipts, meeting titles, export footers, seed labels, Android) |
| `localStorage` keys | `acadynex_*` / `acadynex.*` / `acadynex:*`, with the legacy `edusuite_*` / `edusuite.` / `edusuite:` fallback chain through `utils/storageKeys.js` and `index.html`'s pre-paint script. No logout or preference reset for older EduSuite sessions. |
| Meeting lifecycle events / watermark id | `acadynex:class-state`, `acadynex:celebrate`, `acadynex:meeting-left`, `acadynex:open-poll`, `acadynex-drm-watermark`; the LMS listener and watermark default use the Acadynex spellings. |
| Room / user ids | Mints `acadynex-class-*` / `acadynex-user-*`; parsers still accept the `edusuite-*` generation. `extraData` emits the Acadynex keys (plus the legacy generation). |
| Domain-verification tokens | `acadynex-verify=` / `_acadynex-verify`; verification accepts the legacy `_edusuite-verify` host/value where it existed. |
| Demo accounts | `admin@acadynex.com` / `Acadynex@2026!` (fresh seeds only; existing databases are untouched). |
| Default host / links | `acadynex.vita-m.com` in `LMS_PUBLIC_URL` and legacy docs/links. |
| Android | `applicationId com.acadynex.android`, package `com.acadynex.android`, `Theme.Acadynex`, `acadynex_session` preferences. A fresh Acadynex listing/install is required (installs under an older applicationId do not auto-update). |
| Environment placeholders | `ACADYNEX_*`, `CHANGE_ME_acadynex_*`. |
| Status / semantic colours | unchanged — they are not brand colours. |
| `edusuite` deployment paths / DB / buckets | Preserved where they are live infrastructure facts (a separate Acadynex deployment should still use its own DB/bucket/host; see README). |

No previous-brand name is used in this repository's brand surface, assets or
code. Historical technical contracts from the EduSuite generation
(`edusuite_*` keys, `edusuite-*` room ids, `_edusuite-verify`) are accepted
only as compatibility fallbacks where listed above.

---

## 6. The assets pipeline

The logo assets are generated from the supplied artwork by scripts in
`Brand_design/`. The supplied files themselves are never edited.

| Script | What it does |
|---|---|
| `_pdf-text.cjs` | Reads the brand PDF's text (custom-encoded Illustrator export). |
| `_cff-glyphs.cjs` | Parses the PDF's embedded CFF and extracts the wordmark glyph outlines into `glyphs.json`. |
| `_type2.cjs` | The Type 2 charstring interpreter used by the extractor. |
| `_build-lockup.cjs` | Lays out the recovered wordmark outlines and writes `frontend/public/brand/acadynex-lockup-{navy,light}.svg`. |
| `_verify-wordmark.cjs` | **The proof.** Reads the shipped lockup back out of `frontend/public/brand/`, checks the mark paths against the supplied artwork and compares the rendered wordmark with the supplied raster. |
| `_make-favicon.cjs` | Builds `frontend/public/favicon.svg`, `brand/acadynex-appicon.svg`, `apple-touch-icon.png`. |
| `_make-android-assets.cjs` | Builds the Android adaptive launcher foreground/background (supplied paths verbatim), `drawable/logo.png` and the legacy mipmaps under `android_acadynex/`. |
| `_rasterize.cjs` | Path flattener, scanline filler and PNG encoder shared by the generators. |

Export / capture tooling in `scripts/`:

| Script | What it does |
|---|---|
| `generate_brand_exports.cjs` | Composes the Acadynex vector masters + recovered wordmark outlines as SVG and renders the high-resolution export pack with **resvg** (`@resvg/resvg-js`, declared in `scripts/package.json`; no browser needed): marks, lockups, app tiles, OG/square/story cards, video lower-third/end-card/watermark/sting poster, and the animated logo-sting HTML. Writes `frontend/public/brand/exports/` + `brand/motion/`, mirrored to `Brand_design/brand_exports/` and the `00_brand_identity` folders. |
| `verify_brand_exports.cjs` | Read-only proof for the export pack: inventory, dimensions, alpha, byte-identical mirrors, embedded Acadynex lockup/wordmark, no previous-brand values (132 checks). |
| `verify-acadynex.cjs` | Copy-level brand guard: supplied path data, palette/typography, metadata, classroom/email/backend/Android defaults, previous-brand residue scan. |
| `capture_screens_4k.js` | Role/theme product-capture suite; already Acadynex-named (`acadynex-<role>-…`), demo accounts `*@acadynex.com` / `Acadynex@2026!`, default host `https://acadynex.vita-m.com`. Run against a deployed Acadynex stack to refresh product screenshots. |
| `fonts/` | Inter v12 TTF copies (converted from the self-hosted WOFF2, OFL 1.1) used only for rasterising exports. |

`Acadynex/scripts/package.json` declares the one build-time helper dependency
(`@resvg/resvg-js`). Install it with `npm install --prefix Acadynex/scripts`
before regenerating exports; the verification scripts need no dependencies.

### Running the checks

```powershell
# from the repository root
npm install --prefix Acadynex\scripts                    # only needed to regenerate exports
node Acadynex\scripts\generate_brand_exports.cjs         # rewrite the 19-rasters + 2-HTML pack
node Acadynex\Brand_design\_build-lockup.cjs Acadynex\Brand_design\glyphs.json
node Acadynex\Brand_design\_verify-wordmark.cjs          # the wordmark proof
node Acadynex\scripts\verify_brand_exports.cjs           # export-pack proof
node Acadynex\scripts\verify-acadynex.cjs                # brand + name audit (this copy)
node Acadynex\android_acadynex\scripts\android-static-check.mjs
```

`_verify-wordmark.cjs` is the one that matters for the logo: it is the proof
that the shipped wordmark is the supplied wordmark. `verify-acadynex.cjs` is
the copy-level guard: it fails if a previous-brand residue or a missing brand
asset slips back in.
