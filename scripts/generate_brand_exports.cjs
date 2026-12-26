'use strict';
/**
 * generate_brand_exports.cjs — the Acadynex high-resolution brand export pack.
 *
 * Every raster is rendered from an SVG composition built out of the supplied
 * Acadynex vector masters (mark paths and lockup paths, byte for byte), the
 * recovered Neulis Sans wordmark outlines, and the self-hosted Inter fallback.
 * Rendering uses resvg (@resvg/resvg-js): deterministic, browser-free, and it
 * runs in the restricted Windows sandbox where Chromium cannot start (its
 * Mojo IPC needs named pipes, which the sandbox denies). No artwork is redrawn
 * by hand; the only live <text> is supporting copy — the wordmark is always
 * the real vector outlines.
 *
 * Inputs (read-only):
 *   frontend/public/brand/acadynex-mark-{navy,light}.svg     supplied mark, 604.4 x 398.49
 *   frontend/public/brand/acadynex-lockup-{navy,light}.svg   supplied lockup, 1831.28 x 398.49
 *   frontend/public/brand/acadynex-appicon.svg               light mark on a navy tile
 *   Brand_design/glyphs.json                                 recovered wordmark outlines
 *   scripts/fonts/inter-v12-latin-*.ttf                      Inter fallback (SIL OFL 1.1)
 *
 * Outputs:
 *   frontend/public/brand/exports/   served rasters + BRAND_EXPORTS_CATALOG.md
 *   frontend/public/brand/motion/    served animated sting HTML
 *   Brand_design/brand_exports/      byte-identical mirror of the above
 *   frontend/public/motion_graphics_assets/00_brand_identity/   8-file brand set
 *   Brand_design/motion_graphics_assets/00_brand_identity/      mirror of the 8-file set
 *
 * Setup / run from the repository root:
 *   npm install --prefix Acadynex/scripts
 *   node Acadynex/scripts/generate_brand_exports.cjs
 */
const fs = require('fs');
const path = require('path');
const { Resvg } = require('@resvg/resvg-js');

const ROOT = path.resolve(__dirname, '..');
const BRAND = path.join(ROOT, 'frontend', 'public', 'brand');
const OUT = path.join(BRAND, 'exports');
const MOTION = path.join(BRAND, 'motion');
const BD = path.join(ROOT, 'Brand_design', 'brand_exports');
const MOTION_BRAND = path.join(ROOT, 'frontend', 'public', 'motion_graphics_assets', '00_brand_identity');
const MOTION_BD = path.join(ROOT, 'Brand_design', 'motion_graphics_assets', '00_brand_identity');
const FONT_DIR = path.join(__dirname, 'fonts');
const WOFF_DIR = path.join(ROOT, 'frontend', 'public', 'fonts');

// ── Acadynex palette ─────────────────────────────────────────────────────────
const NAVY = '#2B4162'; // Acadynex Navy — primary
const LIGHT = '#F5F0F6'; // Acadynex Light — wordmark / light artwork
const CANVAS = '#0D1119'; // dark canvas token
const SLAB = '#121722'; // dark slab token
const ACCENT = '#A9BFE2'; // dark-theme accent
const ACCENT_SOFT = '#C9DAF2'; // dark-theme acc-ink
const INK_LIGHT = '#DCE5F3';

const DOMAIN = 'acadynex.vita-m.com';
const KICKER = 'The Operating System for Modern Learning Institutes';
const TAGLINE = 'Every learning sphere. One platform.';
const PILLARS = ['Live classrooms', 'Fee ledger', 'CBT assessment', 'Learning analytics'];

const LOCKUP_W = 1831.28;
const LOCKUP_H = 398.49;
const MARK_W = 604.4;
const MARK_H = 398.49;

// Inter v12 metrics (OS/2 + hhea): cap 2048/2816, x-height 1536/2816.
const CAP = 2048 / 2816;
const DESC = 680 / 2816;

// The 8 files that make up the motion-graphics brand identity set.
const BRAND_MASTERS = [
  'acadynex-appicon.svg',
  'acadynex-lockup-light.png',
  'acadynex-lockup-light.svg',
  'acadynex-lockup-navy.svg',
  'acadynex-mark-light.png',
  'acadynex-mark-light.svg',
  'acadynex-mark-navy.svg',
  'acadynex-mark-navy.png',
];

const readBrand = (file) => fs.readFileSync(path.join(BRAND, file), 'utf8');
const markNavy = readBrand('acadynex-mark-navy.svg');
const markLight = readBrand('acadynex-mark-light.svg');
const lockNavy = readBrand('acadynex-lockup-navy.svg');
const lockLight = readBrand('acadynex-lockup-light.svg');
const appicon = readBrand('acadynex-appicon.svg');

// ── vector sources ───────────────────────────────────────────────────────────
const extractPaths = (svg) => [...svg.matchAll(/<path[^>]*\bd="([^"]+)"/g)].map((m) => m[1]);
const markPaths = extractPaths(markNavy);
const lockupPaths = extractPaths(lockNavy);
if (markPaths.length !== 3) throw new Error(`expected 3 mark paths, got ${markPaths.length}`);
if (lockupPaths.length !== 4) throw new Error(`expected 4 lockup paths (3 mark + 1 wordmark), got ${lockupPaths.length}`);
for (const raw of [markLight, lockLight]) {
  if (/<text\b/i.test(raw)) throw new Error('a supplied mark/lockup unexpectedly contains live <text>');
}

// Wordmark outlines recovered from the supplied brand PDF (see _build-lockup.cjs).
const { buildWordmark } = require(path.join(ROOT, 'Brand_design', '_build-lockup.cjs'));
const glyphs = JSON.parse(fs.readFileSync(path.join(ROOT, 'Brand_design', 'glyphs.json'), 'utf8'));
const wm = buildWordmark(glyphs);
const wmW = wm.bbox.maxX - wm.bbox.minX;
const wmH = wm.bbox.maxY - wm.bbox.minY;
const wmViewBox = [wm.bbox.minX, wm.bbox.minY, wmW, wmH].map((v) => Number(v.toFixed(3))).join(' ');

// ── fonts ────────────────────────────────────────────────────────────────────
const FONT_FILES = fs
  .readdirSync(FONT_DIR)
  .filter((f) => f.endsWith('.ttf'))
  .sort()
  .map((f) => path.join(FONT_DIR, f));
if (FONT_FILES.length === 0) throw new Error(`no Inter TTF files found in ${FONT_DIR}`);

function woff2FontCss() {
  const files = [
    [400, 'inter-v12-latin-regular.woff2'],
    [500, 'inter-v12-latin-500.woff2'],
    [600, 'inter-v12-latin-600.woff2'],
    [700, 'inter-v12-latin-700.woff2'],
    [800, 'inter-v12-latin-800.woff2'],
  ];
  const faces = [];
  for (const [weight, file] of files) {
    const fp = path.join(WOFF_DIR, file);
    if (!fs.existsSync(fp)) continue;
    const data = fs.readFileSync(fp).toString('base64');
    faces.push(`@font-face{font-family:'Inter';font-style:normal;font-weight:${weight};font-display:block;src:url(data:font/woff2;base64,${data}) format('woff2')}`);
  }
  return faces.join('\n');
}

// ── tiny SVG helpers ─────────────────────────────────────────────────────────
const f = (n) => String(Math.round(n * 1000) / 1000);
const escapeXml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function svgDoc({ width, height, viewBox, title, defs = '', body }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewBox || `0 0 ${width} ${height}`}">${
    title ? `<title>${escapeXml(title)}</title>` : ''
  }${defs ? `<defs>${defs}</defs>` : ''}${body}</svg>`;
}

function renderPng(svg, { width, height }) {
  const resvg = new Resvg(svg, {
    fitTo: { mode: 'original' },
    font: {
      fontFiles: FONT_FILES,
      loadSystemFonts: false,
      defaultFontFamily: 'Inter',
      defaultFontSize: 16,
    },
    background: 'rgba(0,0,0,0)',
  });
  const image = resvg.render();
  if (image.width !== width || image.height !== height) {
    throw new Error(`render size mismatch: wanted ${width}x${height}, got ${image.width}x${image.height}`);
  }
  return image.asPng();
}

function textEl({ x, y, size, weight = 400, fill = LIGHT, ls = 0, anchor = 'start', text }) {
  return `<text x="${f(x)}" y="${f(y)}" font-family="Inter" font-size="${size}" font-weight="${weight}" fill="${fill}" letter-spacing="${f(
    ls
  )}"${anchor !== 'start' ? ` text-anchor="${anchor}"` : ''}>${escapeXml(text)}</text>`;
}

/** Full Acadynex lockup (supplied mark paths + real wordmark outlines), left-top at (x, y). */
function lockupEl({ x, y, width, fill = LIGHT }) {
  const s = width / LOCKUP_W;
  return `<g fill="${fill}" transform="translate(${f(x)} ${f(y)}) scale(${s})">${lockupPaths
    .map((d) => `<path d="${d}"/>`)
    .join('')}</g>`;
}

/** Supplied Acadynex symbol alone, left-top at (x, y). */
function markEl({ x, y, width, fill = LIGHT }) {
  const s = width / MARK_W;
  return `<g fill="${fill}" transform="translate(${f(x)} ${f(y)}) scale(${s})">${markPaths
    .map((d) => `<path d="${d}"/>`)
    .join('')}</g>`;
}

/** Standalone "acadynex" wordmark (recovered outlines), ink top-left at (x, y). */
function wordmarkEl({ x, y, height, fill = LIGHT }) {
  const s = height / wmH;
  return `<g fill="${fill}" transform="translate(${f(x - wm.bbox.minX * s)} ${f(y - wm.bbox.minY * s)}) scale(${s})"><path d="${
    wm.path
  }"/></g>`;
}

function ringGroup({ cx, cy, radii, opacity = 0.16, strokeWidth = 1.2 }) {
  return `<g fill="none" stroke="${ACCENT}" stroke-width="${strokeWidth}" opacity="${opacity}">${radii
    .map((r) => `<circle cx="${f(cx)}" cy="${f(cy)}" r="${r}"/>`)
    .join('')}</g>`;
}

/**
 * Dark Acadynex field: 155deg linear field + soft accent / navy glows + orbit
 * rings. `uid` namespaces the gradient ids so several SVGs never collide.
 */
function backdrop({ uid, W, H, glows, rings }) {
  const defs = [
    `<linearGradient id="${uid}-bg" x1="0" y1="0" x2="0.42" y2="0.91"><stop offset="0" stop-color="${SLAB}"/><stop offset="0.56" stop-color="${CANVAS}"/><stop offset="1" stop-color="#0A0E15"/></linearGradient>`,
    ...glows.map(
      (g, i) =>
        `<radialGradient id="${uid}-g${i}" cx="50%" cy="50%" r="50%"><stop offset="0" stop-color="${g.color}" stop-opacity="${g.opacity}"/><stop offset="${g.stop}" stop-color="${g.color}" stop-opacity="0"/></radialGradient>`
    ),
  ].join('');
  let body = `<rect width="${W}" height="${H}" fill="url(#${uid}-bg)"/>`;
  body += glows
    .map((g, i) => `<ellipse cx="${f(g.cx)}" cy="${f(g.cy)}" rx="${f(g.rx)}" ry="${f(g.ry)}" fill="url(#${uid}-g${i})"/>`)
    .join('');
  if (rings) body += ringGroup(rings);
  return { defs, body };
}

// ── brand card compositions (OG / square / story) ───────────────────────────
const CARDS = [
  {
    key: 'og',
    W: 1200,
    H: 630,
    scale: 2,
    padX: 96,
    padTop: 44,
    padBottom: 46,
    lockupW: 564,
    kickerSize: 15,
    kickerLS: 4.5,
    rule: { w: 64, h: 3, mt: 18, mb: 22 },
    titleSize: 60,
    titleLH: 1.02,
    domainSize: 15,
    domainLS: 2.7,
    features: false,
    glows: [
      { cx: 1056, cy: -76, rx: 1100, ry: 760, color: ACCENT, opacity: 0.17, stop: 0.62 },
      { cx: 24, cy: 706, rx: 960, ry: 760, color: NAVY, opacity: 0.9, stop: 0.68 },
    ],
    rings: { cx: 1030, cy: 40, radii: [170, 270, 370, 470, 570], opacity: 0.16 },
    file: 'acadynex-og-social-primary-navy-2400x1260.png',
    purpose:
      'Open Graph / social share card (1200×630 at 2x). Referenced by frontend/index.html og:image and twitter:image.',
  },
  {
    key: 'square',
    W: 1080,
    H: 1080,
    scale: 2,
    padX: 92,
    padTop: 86,
    padBottom: 80,
    lockupW: 556,
    kickerSize: 15,
    kickerLS: 4.5,
    rule: { w: 64, h: 3, mt: 18, mb: 22 },
    titleSize: 80,
    titleLH: 1.02,
    domainSize: 15,
    domainLS: 2.7,
    features: false,
    glows: [
      { cx: 950, cy: -130, rx: 1000, ry: 820, color: ACCENT, opacity: 0.17, stop: 0.62 },
      { cx: 22, cy: 1210, rx: 900, ry: 800, color: NAVY, opacity: 0.9, stop: 0.68 },
    ],
    rings: { cx: 990, cy: 70, radii: [190, 300, 410, 520, 630], opacity: 0.16 },
    file: 'acadynex-social-square-primary-navy-2160x2160.png',
    purpose: 'Square social post (1080×1080 at 2x).',
  },
  {
    key: 'story',
    W: 1080,
    H: 1920,
    scale: 2,
    padX: 96,
    padTop: 170,
    padBottom: 160,
    lockupW: 764,
    kickerSize: 17,
    kickerLS: 4.59,
    rule: { w: 72, h: 4, mt: 22, mb: 30 },
    titleSize: 102,
    titleLH: 1.02,
    domainSize: 19,
    domainLS: 3.8,
    features: true,
    glows: [
      { cx: 950, cy: -230, rx: 1000, ry: 900, color: ACCENT, opacity: 0.17, stop: 0.62 },
      { cx: 22, cy: 2150, rx: 960, ry: 900, color: NAVY, opacity: 0.9, stop: 0.68 },
    ],
    rings: { cx: 1010, cy: 360, radii: [220, 370, 520, 670, 820, 970], opacity: 0.16 },
    file: 'acadynex-social-story-primary-navy-2160x3840.png',
    purpose: 'Vertical story / reel cover (1080×1920 at 2x) with the four product pillars.',
  },
];

function cardSvg(spec) {
  const {
    key,
    W,
    H,
    scale,
    padX,
    padTop,
    padBottom,
    lockupW,
    kickerSize,
    kickerLS,
    rule,
    titleSize,
    titleLH,
    domainSize,
    domainLS,
    features,
    glows,
    rings,
  } = spec;
  const lockupH = (lockupW * LOCKUP_H) / LOCKUP_W;
  const titleLines = ['Every learning', 'sphere.', 'One platform.'];
  const titleStep = titleSize * titleLH;
  const chips = features ? { w: 400, h: 56, gapX: 16, gapY: 14, mt: 44, size: 19 } : null;
  const chipsH = chips ? chips.h * 2 + chips.gapY : 0;

  // Distribute the three blocks (logo / copy / domain) evenly down the card.
  const blockTopRel = -kickerSize * CAP;
  const blockBottomRel =
    rule.mt + rule.h + rule.mb + titleSize * CAP + (titleLines.length - 1) * titleStep + titleSize * DESC + (chips ? chips.mt + chipsH : 0);
  const blockH = blockBottomRel - blockTopRel;
  const domainTop = H - padBottom - domainSize * CAP;
  const gap = (domainTop - (padTop + lockupH) - blockH) / 2;
  const kickerBaseline = padTop + lockupH + gap + kickerSize * CAP;
  const ruleTop = kickerBaseline + rule.mt;
  const titleTop = ruleTop + rule.h + rule.mb;
  const titleBaselines = titleLines.map((_, i) => titleTop + titleSize * CAP + i * titleStep);
  const chipsTop = titleTop + titleSize * CAP + (titleLines.length - 1) * titleStep + titleSize * DESC + (chips ? chips.mt : 0);
  const domainBaseline = H - padBottom;

  const bd = backdrop({ uid: key, W, H, glows, rings });
  let body = bd.body;

  body += lockupEl({ x: padX, y: padTop, width: lockupW, fill: LIGHT });
  body += textEl({
    x: padX,
    y: kickerBaseline,
    size: kickerSize,
    weight: 700,
    fill: ACCENT,
    ls: kickerLS,
    text: KICKER.toUpperCase(),
  });
  body += `<rect x="${padX}" y="${f(ruleTop)}" width="${rule.w}" height="${rule.h}" rx="${rule.h / 2}" fill="${ACCENT}"/>`;
  titleBaselines.forEach((baseline, i) => {
    body += textEl({
      x: padX,
      y: baseline,
      size: titleSize,
      weight: 600,
      fill: LIGHT,
      ls: -0.025 * titleSize,
      text: titleLines[i],
    });
  });
  if (chips) {
    PILLARS.forEach((label, i) => {
      const col = i % 2;
      const row = Math.floor(i / 2);
      const cx = padX + col * (chips.w + chips.gapX);
      const cy = chipsTop + row * (chips.h + chips.gapY);
      body += `<rect x="${cx}" y="${f(cy)}" width="${chips.w}" height="${chips.h}" rx="${chips.h / 2}" fill="#161C28" fill-opacity="0.66" stroke="${ACCENT}" stroke-opacity="0.24" stroke-width="1"/>`;
      body += textEl({
        x: cx + chips.w / 2,
        y: cy + chips.h / 2 + (chips.size * CAP) / 2,
        size: chips.size,
        weight: 500,
        fill: INK_LIGHT,
        anchor: 'middle',
        text: label,
      });
    });
  }
  // Footer: accent dot + domain.
  const dotR = domainSize * 0.233;
  const dotCx = padX + dotR;
  const dotCy = domainBaseline - domainSize * 0.36;
  body += `<circle cx="${f(dotCx)}" cy="${f(dotCy)}" r="${f(dotR * 2.2)}" fill="${ACCENT}" opacity="0.16"/>`;
  body += `<circle cx="${f(dotCx)}" cy="${f(dotCy)}" r="${f(dotR)}" fill="${ACCENT}"/>`;
  body += textEl({
    x: padX + dotR * 2 + 12,
    y: domainBaseline,
    size: domainSize,
    weight: 600,
    fill: ACCENT_SOFT,
    ls: domainLS,
    text: DOMAIN.toUpperCase(),
  });

  return svgDoc({
    width: W * scale,
    height: H * scale,
    viewBox: `0 0 ${W} ${H}`,
    title: `Acadynex — ${TAGLINE}`,
    defs: bd.defs,
    body,
  });
}

// ── 4K end card ──────────────────────────────────────────────────────────────
function endcardSvg() {
  const W = 1920;
  const H = 1080;
  const bd = backdrop({
    uid: 'end',
    W,
    H,
    glows: [
      { cx: 1690, cy: -130, rx: 1700, ry: 1200, color: ACCENT, opacity: 0.16, stop: 0.62 },
      { cx: 38, cy: 1210, rx: 1600, ry: 1250, color: NAVY, opacity: 0.9, stop: 0.68 },
    ],
    rings: { cx: 1610, cy: 70, radii: [260, 420, 580, 740, 900], opacity: 0.18 },
  });
  const lockupW = 880;
  const lockupH = (lockupW * LOCKUP_H) / LOCKUP_W;
  const tagSize = 25;
  const tagLS = 0.26 * tagSize;
  const domainSize = 19;
  const domainLS = 0.2 * domainSize;
  const ruleW = 76;
  const ruleH = 3;
  const gap1 = 28;
  const gap2 = 34;
  const gap3 = 46;
  const total = lockupH + gap1 + ruleH + gap2 + tagSize * CAP + gap3;
  const top = H / 2 - total / 2;
  const ruleTop = top + lockupH + gap1;
  const tagBase = ruleTop + ruleH + gap2 + tagSize * CAP;
  const domainBase = tagBase + gap3;

  let body = bd.body;
  body += lockupEl({ x: (W - lockupW) / 2, y: top, width: lockupW, fill: LIGHT });
  body += `<rect x="${f((W - ruleW) / 2)}" y="${f(ruleTop)}" width="${ruleW}" height="${ruleH}" rx="${ruleH / 2}" fill="${ACCENT}"/>`;
  body += textEl({
    x: W / 2 + tagLS / 2,
    y: tagBase,
    size: tagSize,
    weight: 600,
    fill: ACCENT,
    ls: tagLS,
    anchor: 'middle',
    text: TAGLINE.toUpperCase(),
  });
  body += textEl({
    x: W / 2 + domainLS / 2,
    y: domainBase,
    size: domainSize,
    weight: 600,
    fill: ACCENT_SOFT,
    ls: domainLS,
    anchor: 'middle',
    text: DOMAIN.toUpperCase(),
  });

  return svgDoc({ width: W * 2, height: H * 2, viewBox: `0 0 ${W} ${H}`, title: 'Acadynex — end card', defs: bd.defs, body });
}

// ── logo-sting layout (shared by the poster and the animated HTML) ──────────
function stingLayout() {
  const W = 1920;
  const H = 1080;
  const lockupW = 780;
  const lockupH = (lockupW * LOCKUP_H) / LOCKUP_W;
  const gap1 = 26;
  const ruleW = 92;
  const ruleH = 2;
  const gap2 = 30;
  const tagSize = 20;
  const tagLS = 0.32 * tagSize;
  const gap3 = 46;
  const domainSize = 15;
  const domainLS = 0.22 * domainSize;
  const total = lockupH + gap1 + ruleH + gap2 + tagSize * CAP + gap3;
  const top = H / 2 - total / 2;
  const ruleTop = top + lockupH + gap1;
  const tagBase = ruleTop + ruleH + gap2 + tagSize * CAP;
  const domainBase = tagBase + gap3;
  return { W, H, lockupW, lockupH, top, ruleW, ruleH, ruleTop, tagSize, tagLS, tagBase, domainSize, domainLS, domainBase };
}

function stingSvg() {
  const L = stingLayout();
  const { W, H } = L;
  const bd = backdrop({
    uid: 'sting',
    W,
    H,
    glows: [
      { cx: 960, cy: 475, rx: 900, ry: 620, color: ACCENT, opacity: 0.13, stop: 0.68 },
      { cx: 1574, cy: 1134, rx: 1100, ry: 820, color: NAVY, opacity: 0.78, stop: 0.72 },
      { cx: 154, cy: -54, rx: 900, ry: 700, color: NAVY, opacity: 0.55, stop: 0.72 },
    ],
    rings: { cx: 960, cy: 468, radii: [300, 480, 660, 840, 1020], opacity: 0.13 },
  });
  let body = bd.body;
  body += lockupEl({ x: (W - L.lockupW) / 2, y: L.top, width: L.lockupW, fill: LIGHT });
  body += `<rect x="${f(W / 2 - L.ruleW / 2)}" y="${f(L.ruleTop)}" width="${L.ruleW}" height="${L.ruleH}" rx="${L.ruleH / 2}" fill="${ACCENT}"/>`;
  body += textEl({
    x: W / 2 + L.tagLS / 2,
    y: L.tagBase,
    size: L.tagSize,
    weight: 600,
    fill: ACCENT,
    ls: L.tagLS,
    anchor: 'middle',
    text: TAGLINE.toUpperCase(),
  });
  body += textEl({
    x: W / 2 + L.domainLS / 2,
    y: L.domainBase,
    size: L.domainSize,
    weight: 600,
    fill: ACCENT_SOFT,
    ls: L.domainLS,
    anchor: 'middle',
    text: DOMAIN.toUpperCase(),
  });
  return svgDoc({ width: W * 2, height: H * 2, viewBox: `0 0 ${W} ${H}`, title: 'Acadynex — logo sting poster', defs: bd.defs, body });
}

/** Inline lockup SVG used by the self-contained animated HTML sting. */
function lockupInlineSvg(fill = LIGHT) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${LOCKUP_W} ${LOCKUP_H}" role="img" aria-label="Acadynex"><title>Acadynex</title><g fill="${fill}">${lockupPaths
    .map((d) => `<path d="${d}"/>`)
    .join('')}</g></svg>`;
}

// ── animated logo sting (self-contained HTML; same layout as the poster) ────
function stingHtml({ transparent = false } = {}) {
  const bg = transparent ? 'transparent' : CANVAS;
  const backdrops = transparent
    ? ''
    : `<div class="glow" aria-hidden="true"></div>
  <svg class="sting-rings" viewBox="0 0 1920 1080" preserveAspectRatio="xMidYMid slice" aria-hidden="true"><g fill="none" stroke="${ACCENT}" stroke-width="1.2" opacity="0.13">${[
        300, 480, 660, 840, 1020,
      ]
        .map((r) => `<circle cx="960" cy="468" r="${r}"/>`)
        .join('')}</g></svg>`;
  const style = `
${woff2FontCss()}
* { box-sizing: border-box; }
html, body { height: 100%; margin: 0; background: ${bg}; overflow: hidden; }
body { font-family: 'Neulis Sans', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; color: ${LIGHT}; -webkit-font-smoothing: antialiased; }
.stage { position: fixed; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 24px; }
.glow { position: absolute; inset: 0; background:
    radial-gradient(900px 620px at 50% 44%, rgba(169,191,226,.13), transparent 68%),
    radial-gradient(1100px 820px at 82% 105%, rgba(43,65,98,.78), transparent 72%),
    radial-gradient(900px 700px at 8% -5%, rgba(43,65,98,.55), transparent 72%);
  z-index: 0; animation: glowIn 1.8s ease-out both; }
.sting-rings { position: absolute; inset: 0; width: 100%; height: 100%; z-index: 0; }
.lock, .rule, .tag, .domain { position: relative; z-index: 2; }
.sting-rings circle { transform-box: fill-box; transform-origin: center; animation: ringIn 1.4s cubic-bezier(.16,1,.3,1) both; }
.sting-rings circle:nth-child(1) { animation-delay: .10s; }
.sting-rings circle:nth-child(2) { animation-delay: .20s; }
.sting-rings circle:nth-child(3) { animation-delay: .30s; }
.sting-rings circle:nth-child(4) { animation-delay: .40s; }
.sting-rings circle:nth-child(5) { animation-delay: .50s; }
.lock { width: 780px; animation: lockIn 1.15s cubic-bezier(.16,1,.3,1) .15s both; }
.lock svg { display: block; width: 100%; height: auto; }
.rule { width: 92px; height: 2px; border-radius: 2px; background: ${ACCENT}; animation: ruleIn .8s cubic-bezier(.16,1,.3,1) .82s both; }
.tag { font-size: 20px; font-weight: 600; letter-spacing: .32em; padding-left: .32em; text-transform: uppercase; color: ${ACCENT}; animation: rise .85s cubic-bezier(.16,1,.3,1) .98s both; }
.domain { display: inline-flex; align-items: center; gap: 12px; font-size: 15px; font-weight: 600; letter-spacing: .22em; text-transform: uppercase; color: ${ACCENT_SOFT}; animation: rise .85s cubic-bezier(.16,1,.3,1) 1.25s both; }
@keyframes glowIn { from { opacity: 0; } to { opacity: 1; } }
@keyframes ringIn { from { opacity: 0; transform: scale(.86); } to { opacity: 1; transform: none; } }
@keyframes lockIn { from { opacity: 0; transform: scale(.94) translateY(10px); filter: blur(14px); } to { opacity: 1; transform: none; filter: blur(0); } }
@keyframes ruleIn { from { opacity: 0; transform: scaleX(0); } to { opacity: 1; transform: scaleX(1); } }
@keyframes rise { from { opacity: 0; transform: translateY(12px); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { * { animation: none !important; } }
`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Acadynex — logo sting</title>
<style>${style}</style></head>
<body>
<div class="stage" role="img" aria-label="Acadynex — ${escapeXml(TAGLINE)}">
  ${backdrops}
  <div class="lock">${lockupInlineSvg(LIGHT).replace('<svg ', '<svg aria-hidden="true" ')}</div>
  <div class="rule" aria-hidden="true"></div>
  <div class="tag">${TAGLINE.toUpperCase()}</div>
  <div class="domain">${DOMAIN.toUpperCase()}</div>
</div>
</body></html>
`;
}

// ── 4K lower third ───────────────────────────────────────────────────────────
function lowerThirdSvg() {
  const W = 1920;
  const H = 1080;
  const panelW = 940;
  const panelH = 162;
  const panelX = 96;
  const panelY = H - 96 - panelH; // 822
  const padL = 30;
  const markW = 164;
  const markH = (markW * MARK_H) / MARK_W;
  const wordH = 52;
  const gapKicker = 12;
  const kickerSize = 15;
  const kickerLS = 0.17 * kickerSize;
  const contentH = wordH + gapKicker + 18; // wordmark ink + gap + kicker line box (15 * 1.21)
  const copyX = panelX + padL + markW + 28;
  const wordTop = panelY + (panelH - contentH) / 2;
  const kickerBase = wordTop + wordH + gapKicker + kickerSize * CAP; // cap-top aligned to the kicker line box
  const barW = 4;
  const barH = 86;
  const barX = panelX + panelW - 42 - barW;
  const barY = panelY + (panelH - barH) / 2;

  const defs = `<filter id="lt-shadow" x="-15%" y="-70%" width="130%" height="240%">
    <feGaussianBlur in="SourceAlpha" stdDeviation="22" result="blur"/>
    <feOffset in="blur" dx="0" dy="18" result="offsetBlur"/>
    <feComponentTransfer in="offsetBlur" result="shadow"><feFuncA type="linear" slope="0.5"/></feComponentTransfer>
    <feMerge><feMergeNode in="shadow"/><feMergeNode in="SourceGraphic"/></feMerge>
  </filter>`;

  let body = '';
  body += `<rect x="${panelX}" y="${panelY}" width="${panelW}" height="${panelH}" rx="22" fill="${CANVAS}" fill-opacity="0.94" stroke="${ACCENT}" stroke-opacity="0.24" stroke-width="1.5" filter="url(#lt-shadow)"/>`;
  body += markEl({ x: panelX + padL, y: panelY + (panelH - markH) / 2, width: markW, fill: LIGHT });
  body += wordmarkEl({ x: copyX, y: wordTop, height: wordH, fill: LIGHT });
  body += textEl({ x: copyX, y: kickerBase, size: kickerSize, weight: 600, fill: ACCENT, ls: kickerLS, text: KICKER.toUpperCase() });
  body += `<rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" rx="${barW / 2}" fill="${ACCENT}"/>`;

  return svgDoc({
    width: W * 2,
    height: H * 2,
    viewBox: `0 0 ${W} ${H}`,
    title: 'Acadynex — lower third',
    defs,
    body,
  });
}

// ── output bookkeeping ───────────────────────────────────────────────────────
const written = [];
function record(file, kind, output, purpose) {
  written.push({ file, kind, output, purpose });
}

// ── main ─────────────────────────────────────────────────────────────────────
(function main() {
  for (const dir of [OUT, MOTION, BD]) fs.mkdirSync(dir, { recursive: true });

  // 1. transparent marks (native 604.4 × 398.49 aspect) ───────────────────────
  for (const [name, fill] of [['navy', NAVY], ['light', LIGHT]]) {
    for (const outW of [1024, 2048, 4096]) {
      const outH = Math.round((outW * MARK_H) / MARK_W);
      const svg = svgDoc({
        width: outW,
        height: outH,
        viewBox: `0 0 ${MARK_W} ${MARK_H}`,
        title: 'Acadynex',
        body: `<g fill="${fill}">${markPaths.map((d) => `<path d="${d}"/>`).join('')}</g>`,
      });
      const file = path.join(OUT, `acadynex-mark-primary-${name}-${outW}.png`);
      fs.writeFileSync(file, renderPng(svg, { width: outW, height: outH }));
      record(
        file,
        'export',
        `${outW}×${outH}`,
        `Acadynex symbol, ${name} artwork, transparent. ${outW}px wide at the supplied mark's native aspect ratio (604.4:398.49).`
      );
    }
  }

  // 2. transparent lockups (native 1831.28 × 398.49 aspect) ──────────────────
  for (const [name, fill] of [['navy', NAVY], ['light', LIGHT]]) {
    for (const outW of [1920, 3840]) {
      const outH = Math.round((outW * LOCKUP_H) / LOCKUP_W);
      const svg = svgDoc({
        width: outW,
        height: outH,
        viewBox: `0 0 ${LOCKUP_W} ${LOCKUP_H}`,
        title: 'Acadynex',
        body: `<g fill="${fill}">${lockupPaths.map((d) => `<path d="${d}"/>`).join('')}</g>`,
      });
      const file = path.join(OUT, `acadynex-lockup-horizontal-primary-${name}-${outW}w.png`);
      fs.writeFileSync(file, renderPng(svg, { width: outW, height: outH }));
      record(
        file,
        'export',
        `${outW}×${outH}`,
        `Horizontal Acadynex lockup (symbol + real wordmark outlines), ${name} artwork, transparent. ${outW}px wide at the supplied lockup's native aspect ratio (1831.28:398.49).`
      );
    }
  }

  // 3. app icon (supplied appicon SVG; transparent outside the rounded tile) ──
  for (const size of [512, 1024]) {
    const svg = appicon.replace(
      /<svg\b[^>]*>/,
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${size}" height="${size}" role="img" aria-label="Acadynex">`
    );
    const file = path.join(OUT, `acadynex-appicon-primary-navy-${size}.png`);
    fs.writeFileSync(file, renderPng(svg, { width: size, height: size }));
    record(
      file,
      'export',
      `${size}×${size}`,
      `Application icon: light Acadynex symbol on a navy rounded tile, square ${size}×${size}; transparent outside the rounded corners.`
    );
  }

  // 4. social / OG cards ──────────────────────────────────────────────────────
  for (const spec of CARDS) {
    const file = path.join(OUT, spec.file);
    fs.writeFileSync(file, renderPng(cardSvg(spec), { width: spec.W * spec.scale, height: spec.H * spec.scale }));
    record(file, 'export', `${spec.W * spec.scale}×${spec.H * spec.scale}`, spec.purpose);
  }

  // 5. video plates ───────────────────────────────────────────────────────────
  {
    const file = path.join(OUT, 'acadynex-video-lowerthird-primary-navy-3840x2160.png');
    fs.writeFileSync(file, renderPng(lowerThirdSvg(), { width: 3840, height: 2160 }));
    record(
      file,
      'export',
      '3840×2160',
      'Transparent 4K lower-third overlay (1920×1080 at 2x): light Acadynex symbol + real wordmark outlines + kicker on a navy glass bar.'
    );
  }
  {
    const file = path.join(OUT, 'acadynex-video-endcard-primary-navy-3840x2160.png');
    fs.writeFileSync(file, renderPng(endcardSvg(), { width: 3840, height: 2160 }));
    record(file, 'export', '3840×2160', '4K end-card plate: light Acadynex lockup, tagline and domain on the dark brand field.');
  }
  {
    const w = 1024;
    const h = Math.round((w * MARK_H) / MARK_W);
    const svg = svgDoc({
      width: w,
      height: h,
      viewBox: `0 0 ${MARK_W} ${MARK_H}`,
      title: 'Acadynex',
      body: `<g fill="${LIGHT}" opacity="0.55">${markPaths.map((d) => `<path d="${d}"/>`).join('')}</g>`,
    });
    const file = path.join(OUT, 'acadynex-watermark-monogram-primary-light-1024.png');
    fs.writeFileSync(file, renderPng(svg, { width: w, height: h }));
    record(
      file,
      'export',
      `${w}×${h}`,
      "Transparent light Acadynex symbol watermark for DRM overlays, baked at 55% opacity; 1024px wide at the mark's native aspect ratio."
    );
  }
  {
    const file = path.join(OUT, 'acadynex-video-logo-sting-poster-primary-navy-3840x2160.png');
    fs.writeFileSync(file, renderPng(stingSvg(), { width: 3840, height: 2160 }));
    record(file, 'export', '3840×2160', '4K poster frame: the final state of the animated navy logo sting (same lockup, copy and layout).');
  }

  // 6. animated logo stings (self-contained HTML; fonts embedded) ────────────
  for (const [name, transparent] of [
    ['acadynex-logo-sting-navy.html', false],
    ['acadynex-logo-sting-transparent.html', true],
  ]) {
    const file = path.join(MOTION, name);
    fs.writeFileSync(file, stingHtml({ transparent }));
    record(
      file,
      'motion',
      'HTML',
      transparent
        ? 'Self-contained transparent-background animated logo sting (real lockup + wordmark; light artwork for dark footage). Screen-record at 1920×1080.'
        : 'Self-contained animated logo sting on the dark Acadynex field (real lockup + wordmark). Screen-record at 1920×1080 for ~3 seconds.'
    );
  }

  // 7. catalog + mirror ──────────────────────────────────────────────────────
  const exports = written.filter((w) => w.kind === 'export');
  const motions = written.filter((w) => w.kind === 'motion');
  const exportRows = exports.map(({ file, output, purpose }) => `| \`${path.basename(file)}\` | ${output} | ${purpose} |`).join('\n');
  const motionRows = motions.map(({ file, purpose }) => `| \`${path.basename(file)}\` | ${purpose} |`).join('\n');

  const catalog = `# Acadynex — High-Resolution Brand Export Pack

Generated by \`Acadynex/scripts/generate_brand_exports.cjs\` from the Acadynex vector masters in \`Acadynex/frontend/public/brand/\` and the recovered wordmark outlines in \`Acadynex/Brand_design/glyphs.json\`. Nothing here is redrawn by hand; the wordmark is always the real vector outline, never live text.

- **Palette:** Acadynex Navy \`${NAVY}\` · Acadynex Light \`${LIGHT}\` · dark canvas \`${CANVAS}\` · dark slab \`${SLAB}\` · on-dark accent \`${ACCENT}\`
- **Wordmark:** recovered Neulis Sans Medium outlines from the supplied Acadynex brand PDF (no live-font dependency)
- **Domain:** \`${DOMAIN}\`
- **Tagline:** ${TAGLINE}
- **Kicker:** ${KICKER}
- **Renderer:** resvg (\`@resvg/resvg-js\`) — deterministic, browser-free; figures use the self-hosted Inter fallback (\`scripts/fonts/\`, SIL OFL 1.1)

## Raster exports (${exports.length} files)

| File | Output | Purpose |
|---|---|---|
${exportRows}

## Motion (${motions.length} files)

| File | Purpose |
|---|---|
${motionRows}

## Where these files live

| Location | Role |
|---|---|
| \`Acadynex/frontend/public/brand/exports/\` | Served web copy (OG/social cards, rasters) |
| \`Acadynex/frontend/public/brand/motion/\` | Served copy of the animated logo-sting HTML |
| \`Acadynex/Brand_design/brand_exports/\` | Byte-identical archive mirror of every export + this catalog |
| \`Acadynex/Brand_design/brand_exports/motion/\` | Byte-identical archive mirror of the two sting HTML files |
| \`Acadynex/frontend/public/motion_graphics_assets/00_brand_identity/\` | Served 8-file Acadynex brand identity set |
| \`Acadynex/Brand_design/motion_graphics_assets/00_brand_identity/\` | Mirror of the 8-file Acadynex brand identity set |

## Video usage

- Import the 4K PNGs directly into Premiere / Resolve / After Effects. All rasters are sRGB; transparent ones carry an alpha channel.
- Screen-record \`motion/acadynex-logo-sting-navy.html\` at 1920×1080 (browser zoom 100%) for a ~3-second logo sting; the \`-transparent\` variant composites over footage (light artwork, so use it on dark footage).
- The lower-third and end-card plates are 2× renders of 1920×1080 stages, i.e. 3840×2160. The sting poster is the final frame of the navy sting.
- The mark and lockup rasters preserve the supplied artwork's native aspect ratios (mark 604.4:398.49, lockup 1831.28:398.49) — do not stretch them.

## Rebuild

From the repository root:

\`\`\`bash
npm install --prefix Acadynex/scripts
node Acadynex/scripts/generate_brand_exports.cjs
\`\`\`

Requires Node 24. \`@resvg/resvg-js\` is declared in \`Acadynex/scripts/package.json\`; the Inter fallback TTFs used by resvg live in \`Acadynex/scripts/fonts/\` (converted from the self-hosted WOFF2 in \`frontend/public/fonts/\`). No browser or Chrome is required. The script rewrites every file listed above, mirrors them into \`Brand_design/brand_exports/\`, and syncs the 8-file brand identity set into both \`motion_graphics_assets/00_brand_identity/\` folders.

## Verification

\`\`\`bash
node Acadynex/scripts/verify_brand_exports.cjs
node Acadynex/Brand_design/_verify-wordmark.cjs
\`\`\`

The first command checks file sets and dimensions, PNG alpha channels, ink aspect ratios, byte-identical mirrors, untouched supplied originals, the embedded Acadynex lockup/wordmark paths and the absence of previous-brand strings or artwork. The second is the original pixel proof that the recovered wordmark is the supplied wordmark. See \`Acadynex/Brand_design/README.md\` for the full asset catalog and rebuild pipeline.
`;

  fs.writeFileSync(path.join(OUT, 'BRAND_EXPORTS_CATALOG.md'), catalog);
  fs.writeFileSync(path.join(BD, 'BRAND_EXPORTS_CATALOG.md'), catalog);

  for (const { file } of written) {
    const rel = path.relative(OUT, file);
    if (rel.startsWith('..')) {
      const dest = path.join(BD, 'motion', path.relative(MOTION, file));
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(file, dest);
    } else {
      fs.copyFileSync(file, path.join(BD, rel));
    }
  }

  // 8. sync the 8-file brand identity set (served folder + Brand_design mirror)
  for (const dir of [MOTION_BRAND, MOTION_BD]) {
    fs.mkdirSync(dir, { recursive: true });
    for (const name of BRAND_MASTERS) {
      fs.copyFileSync(path.join(BRAND, name), path.join(dir, name));
    }
  }

  console.log(`wrote ${exports.length} rasters + ${motions.length} motion HTML`);
  console.log(`catalog: ${path.relative(ROOT, path.join(OUT, 'BRAND_EXPORTS_CATALOG.md'))}`);
  console.log(`mirror:  ${path.relative(ROOT, BD)} + ${path.relative(ROOT, MOTION_BRAND)} (${BRAND_MASTERS.length} files)`);
})();
