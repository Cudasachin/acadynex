#!/usr/bin/env node
'use strict';
/**
 * verify_brand_exports.cjs — read-only proof for the Acadynex brand kit.
 *
 * What it checks
 *   1. The 9 supplied originals are byte-identical to their pinned SHA-256.
 *   2. The 8 logo masters in frontend/public/brand are Acadynex: supplied mark
 *      paths, lockups with the recovered wordmark outlines + no live <text>,
 *      the supplied app icon, and byte-identical supplied PNGs where expected.
 *   3. The exports folder holds exactly 19 rasters + catalog, the motion folder
 *      exactly 2 HTML stings, and every PNG has the expected dimensions, alpha
 *      coverage and ink geometry (native mark/lockup aspect, not clipped).
 *   4. Brand_design/brand_exports + both 00_brand_identity folders are
 *      byte-identical mirrors / 8-file sets.
 *   5. The motion HTML embeds the real Acadynex lockup + wordmark outline,
 *      the domain and tagline, and no previous-brand artwork or strings.
 *   6. All generated text is free of previous-brand names, the old domain and
 *      the old mark path signature.
 *   7. The independent wordmark proof (_verify-wordmark.cjs) still PASSES.
 *
 * Run from the repository root:
 *   node Acadynex/scripts/verify_brand_exports.cjs
 *
 * Exit code 0 = every check passed. Read-only; writes nothing.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const os = require('os');
const { spawnSync } = require('child_process');

const SCRIPT_DIR = __dirname;
const ROOT = path.resolve(SCRIPT_DIR, '..'); // Acadynex/
const BRAND = path.join(ROOT, 'frontend', 'public', 'brand');
const OUT = path.join(BRAND, 'exports');
const MOTION = path.join(BRAND, 'motion');
const BD = path.join(ROOT, 'Brand_design');
const BDE = path.join(BD, 'brand_exports');
const BDM = path.join(BDE, 'motion');
const IDENTITY_SERVED = path.join(ROOT, 'frontend', 'public', 'motion_graphics_assets', '00_brand_identity');
const IDENTITY_BD = path.join(BD, 'motion_graphics_assets', '00_brand_identity');

let passed = 0;
const failures = [];
function check(label, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  [ok]   ${label}`);
  } else {
    failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
    console.log(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const listFiles = (dir) => fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
const sameSet = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// ── 0. pinned inputs ─────────────────────────────────────────────────────────
const SUPPLIED_HASHES = {
  'Acadynex brand design.pdf': 'dda2de73707ebb414ff7aac102a65405e3ab5f2eb3edfe1105abd1fceddff131',
  'Asset 2acadynexlogo.png': 'f307eeeb724122396badf84eaab98149ddf6f10c072a106bc9e6fb7dee16aa39',
  'Asset 2acadynexlogo.svg': '9ea11de6b4f58fee4e861bbb2ee41e6c558ce1b5d49ea0c405c5095583465603',
  'Asset 3acadynexlogo.svg': '16e1a266d0ada332f038c1894874af4c6437fff529818e95afcc6bc2ab351bac',
  'Asset 3acadynext.png': '236077cde29e7ab4c04d31640d73c72eccdde984d3d6d970270f8e285448ea47',
  'Asset 4acadynexlogo.svg': 'b121f437b4c1679946b3e87b7655760c9ba1747858c5a81c855d67fe03cf67c2',
  'Asset 5acadynexlogo.png': 'e4e057df478bbce100e9d5bb608ecac732f0ec52ae6166cfd5cef7732d0fb993',
  'Asset 5acadynexlogo.svg': 'cc44f6556ada0fbbe2525b9bca88a201254f7fe626f1dd9fee5a882b1e0f0143',
  'glyphs.json': 'f82d641898e6441cd6da93336d263f69c7121ede91141d5f8d34a886cacfc514',
};

// ── 1. expected generated inventory ─────────────────────────────────────────
const BRAND_MASTERS = [
  'acadynex-appicon.svg',
  'acadynex-lockup-light.png',
  'acadynex-lockup-light.svg',
  'acadynex-lockup-navy.svg',
  'acadynex-mark-light.png',
  'acadynex-mark-light.svg',
  'acadynex-mark-navy.png',
  'acadynex-mark-navy.svg',
];

const EXPORTS = {
  // transparent marks — native 604.4 × 398.49 aspect
  'acadynex-mark-primary-navy-1024.png': { w: 1024, h: 675, kind: 'mark' },
  'acadynex-mark-primary-navy-2048.png': { w: 2048, h: 1350, kind: 'mark' },
  'acadynex-mark-primary-navy-4096.png': { w: 4096, h: 2701, kind: 'mark' },
  'acadynex-mark-primary-light-1024.png': { w: 1024, h: 675, kind: 'mark' },
  'acadynex-mark-primary-light-2048.png': { w: 2048, h: 1350, kind: 'mark' },
  'acadynex-mark-primary-light-4096.png': { w: 4096, h: 2701, kind: 'mark' },
  // transparent lockups — native 1831.28 × 398.49 aspect
  'acadynex-lockup-horizontal-primary-navy-1920w.png': { w: 1920, h: 418, kind: 'lockup' },
  'acadynex-lockup-horizontal-primary-navy-3840w.png': { w: 3840, h: 836, kind: 'lockup' },
  'acadynex-lockup-horizontal-primary-light-1920w.png': { w: 1920, h: 418, kind: 'lockup' },
  'acadynex-lockup-horizontal-primary-light-3840w.png': { w: 3840, h: 836, kind: 'lockup' },
  // app icon — light mark on navy rounded tile, transparent corners
  'acadynex-appicon-primary-navy-512.png': { w: 512, h: 512, kind: 'appicon' },
  'acadynex-appicon-primary-navy-1024.png': { w: 1024, h: 1024, kind: 'appicon' },
  // social / OG
  'acadynex-og-social-primary-navy-2400x1260.png': { w: 2400, h: 1260, kind: 'opaque' },
  'acadynex-social-square-primary-navy-2160x2160.png': { w: 2160, h: 2160, kind: 'opaque' },
  'acadynex-social-story-primary-navy-2160x3840.png': { w: 2160, h: 3840, kind: 'opaque' },
  // video plates
  'acadynex-video-lowerthird-primary-navy-3840x2160.png': { w: 3840, h: 2160, kind: 'overlay' },
  'acadynex-video-endcard-primary-navy-3840x2160.png': { w: 3840, h: 2160, kind: 'opaque' },
  'acadynex-video-logo-sting-poster-primary-navy-3840x2160.png': { w: 3840, h: 2160, kind: 'opaque' },
  // watermark
  'acadynex-watermark-monogram-primary-light-1024.png': { w: 1024, h: 675, kind: 'watermark' },
};
const EXPORT_NAMES = Object.keys(EXPORTS).sort();
const MOTION_NAMES = ['acadynex-logo-sting-navy.html', 'acadynex-logo-sting-transparent.html'];
const CATALOG = 'BRAND_EXPORTS_CATALOG.md';

// ── 2. PNG decode (8-bit RGB/RGBA, no interlace — exactly what resvg writes) ─
function decodePng(file) {
  const b = fs.readFileSync(file);
  if (b.length < 8 || b.readUInt32BE(0) !== 0x89504e47 || b.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error(`not a PNG: ${file}`);
  }
  let off = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idat = [];
  while (off < b.length) {
    const len = b.readUInt32BE(off);
    const type = b.toString('latin1', off + 4, off + 8);
    const data = b.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      if (data[12] !== 0) throw new Error(`interlaced PNG unsupported: ${file}`);
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (bitDepth !== 8 || ![2, 6].includes(colorType)) throw new Error(`unsupported PNG format (${bitDepth}/${colorType}): ${file}`);
  const ch = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * ch;
  const pixels = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    const line = raw.subarray(pos, pos + stride);
    pos += stride;
    const cur = pixels.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? pixels.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= ch ? cur[x - ch] : 0;
      const bb = prev ? prev[x] : 0;
      const c = prev && x >= ch ? prev[x - ch] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += bb;
      else if (filter === 3) v += Math.floor((a + bb) / 2);
      else if (filter === 4) {
        const p = a + bb - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - bb);
        const pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? bb : c;
      } else if (filter !== 0) {
        throw new Error(`unknown PNG filter ${filter}: ${file}`);
      }
      cur[x] = v & 0xff;
    }
  }
  return { width, height, ch, pixels };
}

function alphaInfo(png) {
  const { width: w, height: h, ch, pixels } = png;
  let minA = 255;
  let maxA = 0;
  let zero = 0;
  let ink = 0;
  let x0 = w;
  let y0 = h;
  let x1 = -1;
  let y1 = -1;
  if (ch === 4) {
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const a = pixels[(y * w + x) * 4 + 3];
        if (a < minA) minA = a;
        if (a > maxA) maxA = a;
        if (a === 0) zero += 1;
        if (a > 8) {
          ink += 1;
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
  } else {
    ink = w * h;
    x0 = 0;
    y0 = 0;
    x1 = w - 1;
    y1 = h - 1;
  }
  return { minA, maxA, zeroPct: (zero / (w * h)) * 100, ink, bbox: { x0, y0, x1, y1 } };
}

function alphaAt(png, x, y) {
  if (png.ch === 3) return 255;
  return png.pixels[(y * png.width + x) * 4 + 3];
}

// ── 3. text scanning ─────────────────────────────────────────────────────────
function readTextIfText(file) {
  const buf = fs.readFileSync(file);
  if (buf.includes(0)) return null;
  return buf.toString('utf8');
}
function walkTextFiles(target) {
  const out = [];
  const walk = (p) => {
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      for (const name of fs.readdirSync(p)) {
        if (name === 'node_modules' || name === 'fonts') continue;
        walk(path.join(p, name));
      }
    } else if (st.isFile()) {
      const ext = path.extname(p).toLowerCase();
      if (['.png', '.pdf', '.ttf', '.woff', '.woff2'].includes(ext)) return;
      out.push(p);
    }
  };
  walk(target);
  return out;
}

// ── main ─────────────────────────────────────────────────────────────────────
(function main() {
  console.log('Acadynex brand export verification\n');

  // 0. supplied originals untouched ─────────────────────────────────────────
  console.log('Supplied originals (SHA-256 pinned):');
  for (const [name, expected] of Object.entries(SUPPLIED_HASHES)) {
    const file = path.join(BD, name);
    const actual = fs.existsSync(file) ? sha256(file) : null;
    check(`${name} untouched`, actual === expected, actual ? `hash ${actual.slice(0, 12)}…` : 'missing');
  }

  // 1. master set ────────────────────────────────────────────────────────────
  console.log('\nServed logo masters (frontend/public/brand):');
  const brandFiles = listFiles(BRAND);
  check('exactly the 8 master files (plus exports/ and motion/ dirs)', sameSet(brandFiles, BRAND_MASTERS.slice().sort()), brandFiles.join(', '));
  const readB = (name) => fs.readFileSync(path.join(BRAND, name), 'utf8');
  const pathsOf = (svg) => [...svg.matchAll(/<path[^>]*\bd="([^"]+)"/g)].map((m) => m[1]);

  for (const [name, fill] of [
    ['acadynex-mark-navy.svg', '#2b4162'],
    ['acadynex-mark-light.svg', '#f5f0f6'],
  ]) {
    const svg = readB(name);
    check(`${name}: viewBox 0 0 604.4 398.49`, svg.includes('viewBox="0 0 604.4 398.49"'));
    check(`${name}: 3 supplied mark paths`, pathsOf(svg).length === 3, `got ${pathsOf(svg).length}`);
    check(`${name}: fill ${fill}`, svg.toLowerCase().includes(fill));
    check(`${name}: no live <text>`, !/<text\b/i.test(svg));
  }
  for (const [name, fill] of [
    ['acadynex-lockup-navy.svg', '#2b4162'],
    ['acadynex-lockup-light.svg', '#f5f0f6'],
  ]) {
    const svg = readB(name);
    check(`${name}: viewBox 0 0 1831.28 398.49`, svg.includes('viewBox="0 0 1831.28 398.49"'));
    check(`${name}: 4 paths (3 mark + wordmark outlines)`, pathsOf(svg).length === 4, `got ${pathsOf(svg).length}`);
    check(`${name}: fill ${fill}`, svg.toLowerCase().includes(fill));
    check(`${name}: no live <text>`, !/<text\b/i.test(svg));
    const { buildWordmark } = require(path.join(BD, '_build-lockup.cjs'));
    const wm = buildWordmark(JSON.parse(fs.readFileSync(path.join(BD, 'glyphs.json'), 'utf8')));
    check(`${name}: contains the recovered wordmark outline`, svg.includes(wm.path));
  }
  const iconSvg = readB('acadynex-appicon.svg');
  check('acadynex-appicon.svg: navy rounded tile rx=14', iconSvg.includes('rx="14"') && iconSvg.toLowerCase().includes('#2b4162'));
  check('acadynex-appicon.svg: light mark (3 paths)', pathsOf(iconSvg).length === 3 && iconSvg.toLowerCase().includes('#f5f0f6'));

  check('acadynex-mark-navy.png === supplied Asset 2 PNG', sha256(path.join(BRAND, 'acadynex-mark-navy.png')) === SUPPLIED_HASHES['Asset 2acadynexlogo.png']);
  check('acadynex-mark-light.png === supplied Asset 3 PNG', sha256(path.join(BRAND, 'acadynex-mark-light.png')) === SUPPLIED_HASHES['Asset 3acadynext.png']);
  check('acadynex-lockup-light.png === supplied Asset 5 PNG', sha256(path.join(BRAND, 'acadynex-lockup-light.png')) === SUPPLIED_HASHES['Asset 5acadynexlogo.png']);

  // 2. export inventory + PNG geometry ───────────────────────────────────────
  console.log('\nExports (frontend/public/brand/exports):');
  const outFiles = listFiles(OUT);
  check('exactly 19 rasters + catalog', sameSet(outFiles, [...EXPORT_NAMES, CATALOG].sort()), `${outFiles.length} files`);
  const motionFiles = listFiles(MOTION);
  check('exactly 2 motion HTML files', sameSet(motionFiles, MOTION_NAMES), motionFiles.join(', '));

  const pngCache = new Map();
  for (const name of EXPORT_NAMES) {
    const spec = EXPORTS[name];
    const file = path.join(OUT, name);
    if (!fs.existsSync(file)) {
      check(`${name}: exists`, false, 'missing');
      continue;
    }
    let png;
    try {
      png = decodePng(file);
    } catch (err) {
      check(`${name}: decodes`, false, err.message);
      continue;
    }
    pngCache.set(name, png);
    check(`${name}: ${spec.w}×${spec.h}`, png.width === spec.w && png.height === spec.h, `${png.width}×${png.height}`);
    const a = alphaInfo(png);
    if (spec.kind === 'mark') {
      const aspect = (a.bbox.x1 - a.bbox.x0 + 1) / (a.bbox.y1 - a.bbox.y0 + 1);
      check(`${name}: transparent (min alpha 0)`, a.minA === 0 && a.zeroPct > 60, `zero%=${a.zeroPct.toFixed(1)} minA=${a.minA}`);
      check(`${name}: ink spans the supplied mark (aspect 1.5167, not clipped)`, Math.abs(aspect - 1.5167) < 0.01 && a.bbox.x0 <= 1 && a.bbox.x1 >= spec.w - 2 && a.bbox.y0 <= 1 && a.bbox.y1 >= spec.h - 2, `aspect=${aspect.toFixed(4)} bbox=${a.bbox.x0},${a.bbox.y0}..${a.bbox.x1},${a.bbox.y1}`);
      check(`${name}: opaque ink present`, a.maxA === 255 && a.ink > spec.w * spec.h * 0.05);
    } else if (spec.kind === 'lockup') {
      const aspect = (a.bbox.x1 - a.bbox.x0 + 1) / (a.bbox.y1 - a.bbox.y0 + 1);
      check(`${name}: transparent (min alpha 0)`, a.minA === 0 && a.zeroPct > 70, `zero%=${a.zeroPct.toFixed(1)} minA=${a.minA}`);
      check(`${name}: ink spans the supplied lockup (aspect ≈4.584, not clipped)`, Math.abs(aspect - 4.5842) < 0.02 && a.bbox.x0 <= 1 && a.bbox.x1 >= spec.w - 10 && a.bbox.y0 <= 1 && a.bbox.y1 >= spec.h - 2, `aspect=${aspect.toFixed(4)} bbox=${a.bbox.x0},${a.bbox.y0}..${a.bbox.x1},${a.bbox.y1}`);
      check(`${name}: opaque ink present`, a.maxA === 255 && a.ink > spec.w * spec.h * 0.05);
    } else if (spec.kind === 'appicon') {
      const corners = [alphaAt(png, 0, 0), alphaAt(png, spec.w - 1, 0), alphaAt(png, 0, spec.h - 1), alphaAt(png, spec.w - 1, spec.h - 1)];
      check(`${name}: transparent rounded corners`, corners.every((v) => v === 0), `corner alpha ${corners.join(',')}`);
      check(`${name}: opaque navy tile centre`, alphaAt(png, Math.floor(spec.w / 2), Math.floor(spec.h / 2)) === 255);
      check(`${name}: ink covers full tile`, a.bbox.x0 === 0 && a.bbox.y0 === 0 && a.bbox.x1 === spec.w - 1 && a.bbox.y1 === spec.h - 1);
    } else if (spec.kind === 'opaque') {
      check(`${name}: fully opaque (alpha 255 everywhere)`, a.minA === 255 && a.maxA === 255, `alpha ${a.minA}..${a.maxA}`);
    } else if (spec.kind === 'overlay') {
      const iw = a.bbox.x1 - a.bbox.x0 + 1;
      const ih = a.bbox.y1 - a.bbox.y0 + 1;
      check(`${name}: transparent overlay (min alpha 0, most pixels clear)`, a.minA === 0 && a.zeroPct > 80, `zero%=${a.zeroPct.toFixed(1)}`);
      check(`${name}: alpha only inside the lower-third bar (no stray ink)`, a.bbox.x0 >= 90 && a.bbox.x1 <= 2300 && a.bbox.y0 >= 1550 && a.bbox.y1 <= 2120, `bbox=${a.bbox.x0},${a.bbox.y0}..${a.bbox.x1},${a.bbox.y1}`);
      check(`${name}: lower-third bar has expected footprint`, iw >= 1800 && iw <= 2100 && ih >= 380 && ih <= 560, `${iw}×${ih}`);
    } else if (spec.kind === 'watermark') {
      const aspect = (a.bbox.x1 - a.bbox.x0 + 1) / (a.bbox.y1 - a.bbox.y0 + 1);
      check(`${name}: transparent (min alpha 0)`, a.minA === 0 && a.zeroPct > 60, `zero%=${a.zeroPct.toFixed(1)}`);
      check(`${name}: baked at ≈55% opacity`, a.maxA >= 130 && a.maxA <= 150, `max alpha ${a.maxA}`);
      check(`${name}: mark aspect 1.5167, full frame`, Math.abs(aspect - 1.5167) < 0.01 && a.bbox.x0 === 0 && a.bbox.x1 === spec.w - 1 && a.bbox.y0 === 0 && a.bbox.y1 === spec.h - 1, `aspect=${aspect.toFixed(4)}`);
    }
  }

  // 3. mirrors ───────────────────────────────────────────────────────────────
  console.log('\nMirrors (Brand_design/brand_exports + 00_brand_identity):');
  const bdeFiles = listFiles(BDE);
  check('Brand_design/brand_exports: 19 rasters + catalog', sameSet(bdeFiles, [...EXPORT_NAMES, CATALOG].sort()), `${bdeFiles.length} files`);
  for (const name of EXPORT_NAMES) {
    const a = path.join(OUT, name);
    const b = path.join(BDE, name);
    if (!fs.existsSync(b)) {
      check(`mirror ${name}`, false, 'missing');
      continue;
    }
    if (sha256(a) !== sha256(b)) check(`mirror ${name}`, false, 'bytes differ');
  }
  check('all 19 exports are byte-identical in brand_exports', EXPORT_NAMES.every((n) => fs.existsSync(path.join(BDE, n)) && sha256(path.join(OUT, n)) === sha256(path.join(BDE, n))));
  check('BRAND_EXPORTS_CATALOG.md identical in exports/ and brand_exports/', fs.existsSync(path.join(BDE, CATALOG)) && sha256(path.join(OUT, CATALOG)) === sha256(path.join(BDE, CATALOG)));
  check('brand_exports/motion: exactly 2 byte-identical stings', sameSet(listFiles(BDM), MOTION_NAMES) && MOTION_NAMES.every((n) => sha256(path.join(MOTION, n)) === sha256(path.join(BDM, n))));

  for (const [label, dir] of [
    ['frontend/public/motion_graphics_assets/00_brand_identity', IDENTITY_SERVED],
    ['Brand_design/motion_graphics_assets/00_brand_identity', IDENTITY_BD],
  ]) {
    const files = fs.existsSync(dir) ? listFiles(dir) : [];
    check(`${label}: exactly the 8-file Acadynex brand set`, sameSet(files, BRAND_MASTERS.slice().sort()), files.join(', '));
    check(
      `${label}: byte-identical to the served masters`,
      BRAND_MASTERS.every((n) => fs.existsSync(path.join(dir, n)) && sha256(path.join(BRAND, n)) === sha256(path.join(dir, n)))
    );
  }

  // 4. motion HTML + content checks ─────────────────────────────────────────
  console.log('\nMotion stings + generated text:');
  const { buildWordmark } = require(path.join(BD, '_build-lockup.cjs'));
  const wm = buildWordmark(JSON.parse(fs.readFileSync(path.join(BD, 'glyphs.json'), 'utf8')));
  const lockupPaths = pathsOf(fs.readFileSync(path.join(BRAND, 'acadynex-lockup-light.svg'), 'utf8'));
  const markSig = lockupPaths[0].slice(0, 70);
  const wordSig = wm.path.slice(0, 70);
  const OLD_MARK_SIG = ['M96 150', 'L96 330', 'L180 330'].join(''); // previous identity's 480×480 symbol
  const oldDomain = ['menty', 'nex.hyper', 'codex.uk'].join('');
  const oldName = ['menty', 'nex'].join('');
  const FORBIDDEN = [oldName, 'hyper' + 'codex'];

  for (const name of MOTION_NAMES) {
    const file = path.join(MOTION, name);
    const html = fs.readFileSync(file, 'utf8');
    const transparent = name.includes('transparent');
    check(`${name}: is an HTML document with the Acadynex sting title`, /^<!doctype html>/i.test(html) && html.includes('<title>Acadynex — logo sting</title>'));
    check(`${name}: embeds the real Acadynex lockup path`, html.includes(markSig));
    check(`${name}: embeds the recovered acadynex wordmark outline`, html.includes(wordSig));
    check(`${name}: has no old mark path`, !html.includes(OLD_MARK_SIG) && !html.includes('0 0 480 480'));
    check(`${name}: embeds self-hosted Inter (base64 WOFF2)`, html.includes('data:font/woff2;base64,') && html.includes("font-family:'Inter'"));
    check(`${name}: tagline + domain present`, html.includes('EVERY LEARNING SPHERE. ONE PLATFORM.') && html.includes('ACADYNEX.VITA-M.COM'));
    check(`${name}: reduced-motion fallback`, html.includes('prefers-reduced-motion'));
    check(`${name}: ${transparent ? 'transparent backdrop' : 'navy backdrop'}`, transparent ? !html.includes('class="glow"') && !html.includes('class="sting-rings"') && html.includes('background: transparent') : html.includes('class="glow"') && html.includes('class="sting-rings"') && html.includes('background: #0D1119'));
  }

  // catalog presence / contents
  const catalog = fs.readFileSync(path.join(OUT, CATALOG), 'utf8');
  check('catalog: lists all 19 rasters + 2 motion stings', EXPORT_NAMES.every((n) => catalog.includes('`' + n + '`')) && MOTION_NAMES.every((n) => catalog.includes('`' + n + '`')));
  check('catalog: Acadynex palette + domain + tagline', catalog.includes('#2B4162') && catalog.includes('#F5F0F6') && catalog.includes('acadynex.vita-m.com') && catalog.includes('Every learning sphere. One platform.'));

  // text scan of everything generated/owned by this kit
  const scanTargets = [
    BRAND,
    BDE,
    IDENTITY_SERVED,
    IDENTITY_BD,
    path.join(BD, 'README.md'),
    path.join(SCRIPT_DIR, 'generate_brand_exports.cjs'),
    path.join(SCRIPT_DIR, 'verify_brand_exports.cjs'),
    path.join(SCRIPT_DIR, 'fonts'),
    path.join(SCRIPT_DIR, 'package.json'),
  ];
  const scanned = [];
  for (const target of scanTargets) {
    if (!fs.existsSync(target)) continue;
    for (const file of walkTextFiles(target)) scanned.push(file);
  }
  const hits = [];
  for (const file of new Set(scanned)) {
    const text = readTextIfText(file);
    if (text === null) continue;
    const lower = text.toLowerCase();
    for (const token of FORBIDDEN) if (lower.includes(token)) hits.push(`${path.relative(ROOT, file)} :: ${token}`);
    if (text.includes(oldDomain)) hits.push(`${path.relative(ROOT, file)} :: old domain`);
    if (text.includes(OLD_MARK_SIG)) hits.push(`${path.relative(ROOT, file)} :: old mark path`);
  }
  check(`no previous-brand names / old domain / old mark path in ${new Set(scanned).size} generated text files`, hits.length === 0, hits.slice(0, 6).join('; '));
  check('generated text files scanned > 20', new Set(scanned).size >= 20, `${new Set(scanned).size}`);

  // 5. independent wordmark proof ───────────────────────────────────────────
  console.log('\nWordmark proof (_verify-wordmark.cjs):');
  // Spawn with file-redirected stdio (no pipes): the restricted Windows sandbox
  // denies pipe creation, so spawnSync({encoding}) would fail with EPERM here.
  const proofLog = path.join(os.tmpdir(), `acadynex-wordmark-proof-${process.pid}.log`);
  const proofFd = fs.openSync(proofLog, 'w');
  const proof = spawnSync(process.execPath, [path.join(BD, '_verify-wordmark.cjs')], {
    cwd: ROOT,
    stdio: ['ignore', proofFd, proofFd],
    timeout: 180000,
  });
  fs.closeSync(proofFd);
  const proofOut = fs.existsSync(proofLog) ? fs.readFileSync(proofLog, 'utf8') : '';
  try {
    fs.unlinkSync(proofLog);
  } catch {
    /* best-effort temp cleanup */
  }
  const iouMatches = [...proofOut.matchAll(/IoU = ([\d.]+)%/g)];
  const iou = iouMatches.length ? Number(iouMatches[iouMatches.length - 1][1]) : NaN;
  check('wordmark proof exits 0', proof.status === 0, proof.status === null ? 'timed out / not run' : `exit ${proof.status}`);
  check('wordmark proof whole-lockup IoU ≥ 90%', Number.isFinite(iou) && iou >= 90, Number.isFinite(iou) ? `${iou}%` : 'not found in output');
  const dil = proofOut.match(/IoU with a 1px dilation[^=]*= ([\d.]+)%/);
  check('wordmark proof edge-tolerant IoU ≥ 90%', !!dil && Number(dil[1]) >= 90, dil ? `${dil[1]}%` : 'not found');

  // ── report ────────────────────────────────────────────────────────────────
  console.log(`\n${failures.length === 0 ? 'PASS' : 'FAIL'} — ${passed} checks passed, ${failures.length} failed`);
  if (failures.length) {
    console.log('\nFailures:');
    for (const msg of failures) console.log(`  ✗ ${msg}`);
    process.exit(1);
  }
  console.log('Acadynex brand kit verified: supplies intact, real Acadynex artwork, correct sizes/alpha, mirrors identical, no previous-brand remnants.\n');
})();
