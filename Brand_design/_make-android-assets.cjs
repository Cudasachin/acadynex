'use strict';
/**
 * _make-android-assets.cjs — the Acadynex launcher icon and the in-app logo.
 *
 * The artwork is the SUPPLIED Acadynex mark, used verbatim:
 *
 *   - the adaptive launcher icon (API 26+) is a VectorDrawable whose paths are
 *     the supplied SVG's own path data, placed by a <group> transform. The path
 *     data is not rewritten, so the mark in the launcher is the mark.
 *   - the legacy mipmaps are rasterised from the same paths.
 *   - the in-app logo (splash + login) is the mark on its own, because both
 *     screens already set the wordmark as a text label underneath it.
 *
 * Colours: Acadynex Navy #2B4162 as the launcher background, Acadynex Light
 * #F5F0F6 as the mark on it — the app shell is a dark canvas in both themes.
 */

const fs = require('fs');
const path = require('path');
const { parsePath, toPolylines, inkBox, fill, encodePng, downsample } = require('./_rasterize.cjs');

const BRAND = path.resolve(__dirname, '..');
const ANDROID = path.join(BRAND, 'android_acadynex', 'app', 'src', 'main', 'res');

const NAVY = [0x2b, 0x41, 0x62];
const LIGHT = [0xf5, 0xf0, 0xf6];

// The supplied mark: the LIGHT variant (for the dark app shell and the
// navy launcher background).
const svg = fs.readFileSync(path.join(__dirname, 'Asset 3acadynexlogo.svg'), 'utf8');
const paths = [...svg.matchAll(/<path class="cls-1" d="([^"]+)"/g)].map((m) => m[1]);
if (paths.length !== 3) throw new Error(`expected 3 mark paths, got ${paths.length}`);

// ── 1. the adaptive launcher foreground (VectorDrawable) ─────────────────────
// The 108x108 adaptive canvas has a 66x66 safe zone (the middle 61%), so the
// mark is fitted to that and centred.
{
  const box = paths.map((d) => inkBox(d));
  const minX = Math.min(...box.map((b) => b.minX));
  const minY = Math.min(...box.map((b) => b.minY));
  const maxX = Math.max(...box.map((b) => b.maxX));
  const maxY = Math.max(...box.map((b) => b.maxY));
  const w = maxX - minX;
  const h = maxY - minY;

  const SAFE = 60;                 // inside the 66dp safe zone
  const scale = SAFE / Math.max(w, h);
  const tx = (108 - w * scale) / 2 - minX * scale;
  const ty = (108 - h * scale) / 2 - minY * scale;

  const body = paths.map((d) => `    <path
        android:fillColor="#F5F0F6"
        android:pathData="${d}" />`).join('\n');

  const xml = `<?xml version="1.0" encoding="utf-8"?>
<!--
  Acadynex launcher foreground.

  The paths are the SUPPLIED Acadynex mark, used verbatim - they are not
  redrawn, approximated or scaled by hand. A <group> transform places them in
  the adaptive-icon safe zone, so the artwork itself is untouched.
-->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
  <group
      android:pivotX="54"
      android:pivotY="54"
      android:scaleX="${scale.toFixed(6)}"
      android:scaleY="${scale.toFixed(6)}"
      android:translateX="${tx.toFixed(4)}"
      android:translateY="${ty.toFixed(4)}">
${body}
  </group>
</vector>
`;
  fs.writeFileSync(path.join(ANDROID, 'drawable', 'ic_launcher_foreground.xml'), xml);
  console.log('wrote drawable/ic_launcher_foreground.xml');
}

// ── 2. the launcher background ───────────────────────────────────────────────
{
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<!-- Acadynex Navy - the launcher tile background. -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
  <path
      android:fillColor="#2B4162"
      android:pathData="M0,0h108v108h-108z" />
</vector>
`;
  fs.writeFileSync(path.join(ANDROID, 'drawable', 'ic_launcher_background.xml'), xml);
  console.log('wrote drawable/ic_launcher_background.xml');
}

// ── 3. the in-app logo (mark only - the wordmark is a text label) ───────────
{
  const box = paths.map((d) => inkBox(d));
  const minX = Math.min(...box.map((b) => b.minX));
  const minY = Math.min(...box.map((b) => b.minY));
  const maxX = Math.max(...box.map((b) => b.maxX));
  const maxY = Math.max(...box.map((b) => b.maxY));
  const w = maxX - minX; const h = maxY - minY;

  const SIZE = 512;
  const scale = (SIZE * 0.88) / Math.max(w, h);
  const offX = (SIZE - w * scale) / 2 - minX * scale;
  const offY = (SIZE - h * scale) / 2 - minY * scale;

  const lines = paths.flatMap((d) => toPolylines(parsePath(d), 24));
  const mask = fill(lines, SIZE, SIZE, scale, offX, offY);

  const rgba = Buffer.alloc(SIZE * SIZE * 4);
  for (let i = 0; i < SIZE * SIZE; i += 1) {
    const a = mask[i];
    rgba[i * 4] = LIGHT[0]; rgba[i * 4 + 1] = LIGHT[1]; rgba[i * 4 + 2] = LIGHT[2];
    rgba[i * 4 + 3] = a;
  }
  fs.writeFileSync(path.join(ANDROID, 'drawable', 'logo.png'), encodePng(rgba, SIZE, SIZE));
  console.log(`wrote drawable/logo.png (${SIZE}x${SIZE})`);
}

// ── 4. the legacy launcher mipmaps ───────────────────────────────────────────
// Rasterised from the same paths: the mark on a navy rounded square.
{
  const box = paths.map((d) => inkBox(d));
  const minX = Math.min(...box.map((b) => b.minX));
  const minY = Math.min(...box.map((b) => b.minY));
  const maxX = Math.max(...box.map((b) => b.maxX));
  const maxY = Math.max(...box.map((b) => b.maxY));
  const w = maxX - minX; const h = maxY - minY;

  const MASTER = 512;
  const lines = paths.flatMap((d) => toPolylines(parsePath(d), 24));

  const DENSITIES = [
    { dir: 'mipmap-mdpi', size: 48 },
    { dir: 'mipmap-hdpi', size: 72 },
    { dir: 'mipmap-xhdpi', size: 96 },
    { dir: 'mipmap-xxhdpi', size: 144 },
    { dir: 'mipmap-xxxhdpi', size: 192 },
  ];

  for (const { dir, size } of DENSITIES) {
    const target = path.join(ANDROID, dir);
    if (!fs.existsSync(target)) continue;

    // Square: navy plate with the mark composited over it.
    const scale = (MASTER * 0.62) / Math.max(w, h);
    const offX = (MASTER - w * scale) / 2 - minX * scale;
    const offY = (MASTER - h * scale) / 2 - minY * scale;
    const mask = fill(lines, MASTER, MASTER, scale, offX, offY);

    // Downsample the COVERAGE, then composite over navy. Compositing after
    // the downsample keeps the mark's edge smooth at small sizes.
    const small = downsample(mask, MASTER, size);
    const out = Buffer.alloc(size * size * 4);
    for (let i = 0; i < size * size; i += 1) {
      const a = small[i] / 255;
      out[i * 4] = Math.round(LIGHT[0] * a + NAVY[0] * (1 - a));
      out[i * 4 + 1] = Math.round(LIGHT[1] * a + NAVY[1] * (1 - a));
      out[i * 4 + 2] = Math.round(LIGHT[2] * a + NAVY[2] * (1 - a));
      out[i * 4 + 3] = 255;
    }
    fs.writeFileSync(path.join(target, 'ic_launcher.png'), encodePng(out, size, size));
    fs.writeFileSync(path.join(target, 'ic_launcher_round.png'), encodePng(out, size, size));

    // The legacy WebP fallbacks are replaced by PNGs of the same name.
    for (const stale of ['ic_launcher.webp', 'ic_launcher_round.webp']) {
      const p = path.join(target, stale);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    console.log(`wrote ${dir}/ic_launcher.png + ic_launcher_round.png (${size}px)`);
  }
}
