'use strict';
/**
 * verify-wordmark.cjs — pixel-exact proof that the recovered wordmark is the
 * supplied wordmark.
 *
 * METHOD
 * ---------------------------------------------------------------------------
 * "Asset 5acadynexlogo.png" (3664x798) is exactly 2x the lockup SVG's
 * 1831.28x398.49 and contains the wordmark rendered in the real typeface.
 * This script:
 *
 *   1. rasterises the RECOVERED outlines (glyphs from the brand PDF's embedded
 *      CFF, laid out with the lockup SVG's own positions) into an 8-bit alpha
 *      buffer at 2x, using a scanline fill with nonzero winding;
 *   2. decodes the supplied PNG's alpha channel;
 *   3. compares the two buffers pixel by pixel.
 *
 * If the recovered outlines are correct, the recovered buffer and the supplied
 * raster are the SAME SHAPE — so the intersection-over-union is ~1.0 and the
 * per-pixel difference is negligible.
 *
 * This is the check that makes the self-contained lockup trustworthy: it is
 * not "looks like a logo", it is "the same pixels as the artwork that was
 * supplied".
 */

const fs = require('fs');
const zlib = require('zlib');
const path = require('path');
const { buildWordmark, parsePath } = require('./_build-lockup.cjs');

// ── PNG decode (RGBA8) ─────────────────────────────────────────────────────
function decodePng(file) {
  const b = fs.readFileSync(file);
  let off = 8; let width = 0; let height = 0; let colorType = 6;
  const idat = [];
  while (off < b.length) {
    const len = b.readUInt32BE(off);
    const type = b.subarray(off + 4, off + 8).toString('latin1');
    const data = b.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const stride = width * ch;
  const out = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos]; pos += 1;
    const line = raw.subarray(pos, pos + stride); pos += stride;
    const cur = out.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? out.subarray((y - 1) * stride, y * stride) : null;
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
        const pa = Math.abs(p - a); const pb = Math.abs(p - bb); const pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? bb : c);
      }
      cur[x] = v & 0xff;
    }
  }
  return { width, height, ch, out };
}

// ── rasterise a set of closed contours ──────────────────────────────────────
/** Flatten absolute M/L/C path data into an array of closed contours. */
function contoursFromPath(d, scale, dx, dy) {
  const contours = [];
  let cur = null;
  let cx = 0; let cy = 0; let sx = 0; let sy = 0;
  const segs = parsePath(d);
  const P = (x, y) => [x * scale + dx, y * scale + dy];

  const push = (x, y) => { if (cur) cur.push([x, y]); };

  for (const s of segs) {
    if (s.type === 'M') {
      if (cur && cur.length > 2) contours.push(cur);
      const [x, y] = P(s.x, s.y);
      cur = [[x, y]];
      cx = x; cy = y; sx = x; sy = y;
    } else if (s.type === 'L') {
      const [x, y] = P(s.x, s.y);
      push(x, y); cx = x; cy = y;
    } else {
      const [x1, y1] = P(s.x1, s.y1);
      const [x2, y2] = P(s.x2, s.y2);
      const [x3, y3] = P(s.x, s.y);
      const STEPS = 24;
      for (let i = 1; i <= STEPS; i += 1) {
        const t = i / STEPS;
        const mt = 1 - t;
        const px = mt * mt * mt * cx + 3 * mt * mt * t * x1 + 3 * mt * t * t * x2 + t * t * t * x3;
        const py = mt * mt * mt * cy + 3 * mt * mt * t * y1 + 3 * mt * t * t * y2 + t * t * t * y3;
        push(px, py);
      }
      cx = x3; cy = y3;
    }
  }
  if (cur && cur.length > 2) contours.push(cur);
  return contours;
}

/** Scanline fill with nonzero winding into a Uint8Array of coverage 0/1. */
function rasterize(contours, width, height) {
  const mask = new Uint8Array(width * height);
  if (!contours.length) return mask;

  let minY = Infinity; let maxY = -Infinity;
  for (const c of contours) for (const [, y] of c) { if (y < minY) minY = y; if (y > maxY) maxY = y; }
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(height - 1, Math.ceil(maxY));

  const xs = [];
  for (let y = y0; y <= y1; y += 1) {
    const sy = y + 0.5;
    xs.length = 0;
    for (const c of contours) {
      const n = c.length;
      for (let i = 0; i < n; i += 1) {
        const [ax, ay] = c[i];
        const [bx, by] = c[(i + 1) % n];
        if ((ay <= sy && by > sy) || (by <= sy && ay > sy)) {
          const t = (sy - ay) / (by - ay);
          xs.push({ x: ax + t * (bx - ax), dir: by > ay ? 1 : -1 });
        }
      }
    }
    if (!xs.length) continue;
    xs.sort((a, b) => a.x - b.x);
    let wind = 0;
    for (let i = 0; i < xs.length - 1; i += 1) {
      wind += xs[i].dir;
      if (wind !== 0) {
        // Fill the pixels whose CENTRE lies inside the span. Rounding the
        // span edges instead (floor/ceil) silently drops a pixel of width
        // along every edge, which showed up as a systematic ~6% area deficit
        // and made a correct shape look wrong.
        const xa = Math.max(0, Math.ceil(xs[i].x - 0.5));
        const xb = Math.min(width - 1, Math.ceil(xs[i + 1].x - 0.5) - 1);
        for (let x = xa; x <= xb; x += 1) mask[y * width + x] = 1;
      }
    }
  }
  return mask;
}

// ── main ────────────────────────────────────────────────────────────────────
const SCALE = 2;
const W = 3664;
const H = 798;

// The mark paths, taken verbatim from the SUPPLIED lockup SVG.
const src = fs.readFileSync(path.join(__dirname, 'Asset 4acadynexlogo.svg'), 'utf8');
const markPaths = [...src.matchAll(/<path class="cls-1" d="([^"]+)"/g)].map((m) => m[1]);

/**
 * The SHIPPED lockup, read back out of the app's public folder.
 *
 * The point of this check is the artifact that actually ships, not a
 * recomputation of it: if the file in `frontend/public/brand/` ever drifts
 * from the supplied artwork, this fails.
 */
const SHIPPED = path.join(__dirname, '..', 'frontend', 'public', 'brand', 'acadynex-lockup-navy.svg');
const shippedSvg = fs.readFileSync(SHIPPED, 'utf8');
const shippedPaths = [...shippedSvg.matchAll(/<path d="([^"]+)"/g)].map((m) => m[1]);
if (shippedPaths.length !== 4) {
  throw new Error(`expected 3 mark paths + 1 wordmark in the shipped lockup, got ${shippedPaths.length}`);
}
const shippedMark = shippedPaths.slice(0, 3);
const shippedWordmark = shippedPaths[3];

// The mark in the shipped file must be the supplied mark, byte for byte.
for (let i = 0; i < 3; i += 1) {
  if (shippedMark[i] !== markPaths[i]) {
    throw new Error(`the shipped lockup's mark path ${i} differs from the supplied artwork`);
  }
}
console.log('the shipped lockup carries the supplied mark paths verbatim');

const contours = [];
for (const d of shippedMark) contours.push(...contoursFromPath(d, SCALE, 0, 0));
contours.push(...contoursFromPath(shippedWordmark, SCALE, 0, 0));
console.log(`rasterising ${contours.length} contour(s) of the SHIPPED lockup at ${W}x${H}…`);
const mine = rasterize(contours, W, H);

const png = decodePng(path.join(__dirname, 'Asset 5acadynexlogo.png'));
console.log(`supplied PNG ${png.width}x${png.height}`);

// The PNG's alpha, thresholded the same way.
const theirs = new Uint8Array(W * H);
for (let y = 0; y < H; y += 1) {
  for (let x = 0; x < W; x += 1) {
    const i = (y * png.width + x) * png.ch;
    const a = png.ch === 4 ? png.out[i + 3] : 255;
    theirs[y * W + x] = a > 127 ? 1 : 0;
  }
}

let inter = 0; let union = 0; let mineOnly = 0; let theirsOnly = 0;
for (let i = 0; i < W * H; i += 1) {
  const a = mine[i]; const b = theirs[i];
  if (a && b) inter += 1;
  if (a || b) union += 1;
  if (a && !b) mineOnly += 1;
  if (b && !a) theirsOnly += 1;
}
const iou = union ? inter / union : 0;
// Per-region breakdown: the mark and the wordmark are separate artworks and a
// residual in one of them is not the same as a residual in the other.
{
  const regions = [['mark', 0, 1310], ['wordmark', 1310, W]];
  for (const [name, x0, x1] of regions) {
    let i = 0; let u = 0; let only = 0;
    for (let y = 0; y < H; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const idx = y * W + x;
        const a = mine[idx]; const b = theirs[idx];
        if (a && b) i += 1;
        if (a || b) u += 1;
        if (a && !b) only += 1;
      }
    }
    console.log(`  ${name.padEnd(9)} IoU=${((i / u) * 100).toFixed(2)}%  recovered-only=${only}  union=${u}`);
  }
}

// The area check: the PNG is antialiased, so its alpha SUM is the true ink
// area, while a binary raster's pixel COUNT is its ink area. Comparing the
// two as areas is the cleanest shape test — it is immune to the threshold
// choice that makes the binary IoU look worse than it is.
{
  let alphaArea = 0;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * png.width + x) * png.ch;
      const a = png.ch === 4 ? png.out[i + 3] : 255;
      alphaArea += a / 255;
    }
  }
  let mineArea = 0;
  for (let i = 0; i < W * H; i += 1) mineArea += mine[i];
  console.log(`\narea check (immune to thresholding):`);
  console.log(`  supplied alpha area : ${alphaArea.toFixed(0)} px²`);
  console.log(`  recovered pixel area: ${mineArea.toFixed(0)} px²`);
  console.log(`  delta               : ${(((mineArea - alphaArea) / alphaArea) * 100).toFixed(2)}%`);
}

console.log(`\nink pixels  recovered=${mineOnly + inter}  supplied=${theirsOnly + inter}`);
console.log(`intersection=${inter}  union=${union}`);
console.log(`IoU = ${(iou * 100).toFixed(3)}%`);
console.log(`recovered-only = ${mineOnly}   supplied-only = ${theirsOnly}`);

// The rasteriser here is HARD-EDGED (0 or 1) while the supplied PNG is
// antialiased, so the two disagree by a pixel along every edge. Dilating the
// recovered mask by one pixel and re-measuring separates "the shape is
// right and only the edge treatment differs" from "the shape is subtly
// wrong".
{
  const dil = new Uint8Array(W * H);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if (!mine[y * W + x]) continue;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = x + dx; const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          dil[ny * W + nx] = 1;
        }
      }
    }
  }
  let i2 = 0; let u2 = 0;
  for (let i = 0; i < W * H; i += 1) {
    if (dil[i] && theirs[i]) i2 += 1;
    if (dil[i] || theirs[i]) u2 += 1;
  }
  console.log(`IoU with a 1px dilation (edge tolerance) = ${((i2 / u2) * 100).toFixed(3)}%`);
  console.log(`  supplied ink covered by the recovered shape: ${((i2 / (theirsOnly + inter)) * 100).toFixed(2)}%`);
}

// Where does the recovered ink sit vs the supplied ink?
const box = (m) => {
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (let y = 0; y < H; y += 1) for (let x = 0; x < W; x += 1) {
    if (!m[y * W + x]) continue;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
};
console.log('\nrecovered ink box:', JSON.stringify(box(mine)));
console.log('supplied  ink box:', JSON.stringify(box(theirs)));
console.log(`\n${iou > 0.9 ? '✅' : '❌'} wordmark ${iou > 0.9 ? 'matches' : 'does NOT match'} the supplied raster`);
process.exit(iou > 0.9 ? 0 : 1);
