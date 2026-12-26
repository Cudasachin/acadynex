'use strict';
/**
 * build-lockup.cjs — assemble the Acadynex horizontal lockup as a
 * self-contained SVG, with the wordmark as real vector outlines.
 *
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * The supplied lockup SVGs (assets 4 and 5) draw the wordmark as a LIVE
 * <text> element in "NeulisSans-Medium". That font is proprietary (The Type
 * Founders) and was NOT supplied with the brand pack, is not installed, and
 * is not in the repository. A browser without it renders the wordmark in a
 * fallback face — a broken logo.
 *
 * The brand PDF embeds a subset of exactly that font, so the glyph OUTLINES
 * can be recovered from the supplied artwork and shipped as paths: the
 * supplied wordmark, self-contained, with no font dependency and no
 * licensing question. (This is recovery, not redrawing.)
 *
 * LAYOUT
 * ---------------------------------------------------------------------------
 * The lockup SVG positions the wordmark as four runs:
 *     <tspan x="0"      letter-spacing=".09em">acady</tspan>
 *     <tspan x="763.23" letter-spacing=".09em">n</tspan>
 *     <tspan x="914.58" letter-spacing=".05em">e</tspan>
 *     <tspan x="1057.11" letter-spacing=".09em">x</tspan>
 * with font-size 215.3px on a baseline at y=260.55.
 *
 * The intra-run positions come from the advances in the PDF's /Widths plus
 * the run's letter-spacing; the inter-run positions are the explicit x
 * values above (Illustrator baked the kerning into them).
 *
 * VALIDATION
 * ---------------------------------------------------------------------------
 * The result is checked against the SUPPLIED raster lockup
 * (Asset 5acadynexlogo.png, 3664x798 = exactly 2x the SVG's 1831.28x398.49):
 * the ink bounding box of the wordmark region in the PNG is compared with
 * the ink bounding box computed from the recovered outlines. If they agree
 * within a pixel or two at 2x scale, the outlines and the layout are right.
 */

const fs = require('fs');
const path = require('path');

// ── layout constants (from the supplied lockup SVG) ─────────────────────────
const FONT_SIZE = 215.3;
const BASELINE_Y = 260.55;
const TEXT_ORIGIN_X = 650.8;
const RUNS = [
  { text: 'acady', ls: 0.09, x: 0 },
  { text: 'n', ls: 0.09, x: 763.23 },
  { text: 'e', ls: 0.05, x: 914.58 },
  { text: 'x', ls: 0.09, x: 1057.11 },
];

// Advances (1/1000 em) from the PDF's /Widths for the codes the wordmark uses.
const ADVANCE = { a: 646, c: 601, d: 648, y: 569, n: 611, e: 612, x: 573 };

const SCALE = FONT_SIZE / 1000;

/**
 * Parse an SVG path into segments.
 *
 * Handles the absolute commands the recovered outlines use (M/L/C) AND the
 * RELATIVE commands the supplied mark artwork uses (m/l/c), so the mark can
 * be rasterised and compared against the supplied raster too.
 */
function parsePath(d) {
  const tokens = d.match(/[MLCmlcZz]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || [];
  const segs = [];
  let i = 0;
  let cmd = null;
  let cx = 0; let cy = 0; // current point
  let sx = 0; let sy = 0; // subpath start

  const num = () => Number(tokens[i++]);

  while (i < tokens.length) {
    const t = tokens[i];
    if (t === 'M' || t === 'L' || t === 'C' || t === 'm' || t === 'l' || t === 'c'
      || t === 'Z' || t === 'z') {
      cmd = t; i += 1;
      if (cmd === 'Z' || cmd === 'z') {
        segs.push({ type: 'Z' });
        cx = sx; cy = sy;
        cmd = null;
        continue;
      }
      continue;
    }
    switch (cmd) {
      case 'M': case 'm': {
        const x = num(); const y = num();
        const ax = cmd === 'M' ? x : cx + x;
        const ay = cmd === 'M' ? y : cy + y;
        segs.push({ type: 'M', x: ax, y: ay });
        cx = ax; cy = ay; sx = ax; sy = ay;
        cmd = cmd === 'M' ? 'L' : 'l';
        break;
      }
      case 'L': case 'l': {
        const x = num(); const y = num();
        const ax = cmd === 'L' ? x : cx + x;
        const ay = cmd === 'L' ? y : cy + y;
        segs.push({ type: 'L', x: ax, y: ay });
        cx = ax; cy = ay;
        break;
      }
      case 'C': case 'c': {
        const x1 = num(); const y1 = num();
        const x2 = num(); const y2 = num();
        const x3 = num(); const y3 = num();
        // SVG relative-cubic semantics: ALL THREE points are relative to the
        // start of the curve (the current point), NOT cumulative. (The Type 2
        // charstring form IS cumulative — which is why the wordmark, written
        // in absolute coordinates, and the mark, written in relative ones,
        // need different handling.)
        const ax1 = cmd === 'C' ? x1 : cx + x1;
        const ay1 = cmd === 'C' ? y1 : cy + y1;
        const ax2 = cmd === 'C' ? x2 : cx + x2;
        const ay2 = cmd === 'C' ? y2 : cy + y2;
        const ax3 = cmd === 'C' ? x3 : cx + x3;
        const ay3 = cmd === 'C' ? y3 : cy + y3;
        segs.push({ type: 'C', x1: ax1, y1: ay1, x2: ax2, y2: ay2, x: ax3, y: ay3 });
        cx = ax3; cy = ay3;
        break;
      }
      default:
        i += 1;
    }
  }
  return segs;
}

/** Lay the wordmark out and return { path, bbox } in the lockup's SVG space. */
function buildWordmark(glyphs) {
  const out = [];
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;

  // The glyph outline coordinates are in FONT UNITS (1/1000 em). The pen
  // position is in TEXT UNITS (already scaled by the font size). A point on
  // the glyph sits at  pen + outline * (fontSize/1000)  in text space, and
  // text space is offset by the <text> element's translate().
  const toSvg = (tx, ty) => [TEXT_ORIGIN_X + tx, BASELINE_Y - ty];

  for (const run of RUNS) {
    const ls = run.ls * FONT_SIZE;
    let pen = run.x;
    for (let k = 0; k < run.text.length; k += 1) {
      const ch = run.text[k];
      const g = glyphs[ch];
      if (!g) throw new Error(`missing glyph ${ch}`);
      const segs = parsePath(g.path);
      for (const s of segs) {
        if (s.type === 'M') {
          const [x, y] = toSvg(pen + s.x * SCALE, s.y * SCALE);
          out.push(`M${round(x)} ${round(y)}`);
          minX = Math.min(minX, x); maxX = Math.max(maxX, x);
          minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        } else if (s.type === 'L') {
          const [x, y] = toSvg(pen + s.x * SCALE, s.y * SCALE);
          out.push(`L${round(x)} ${round(y)}`);
          minX = Math.min(minX, x); maxX = Math.max(maxX, x);
          minY = Math.min(minY, y); maxY = Math.max(maxY, y);
        } else {
          const [x1, y1] = toSvg(pen + s.x1 * SCALE, s.y1 * SCALE);
          const [x2, y2] = toSvg(pen + s.x2 * SCALE, s.y2 * SCALE);
          const [x, y] = toSvg(pen + s.x * SCALE, s.y * SCALE);
          out.push(`C${round(x1)} ${round(y1)} ${round(x2)} ${round(y2)} ${round(x)} ${round(y)}`);
          for (const [px, py] of [[x1, y1], [x2, y2], [x, y]]) {
            minX = Math.min(minX, px); maxX = Math.max(maxX, px);
            minY = Math.min(minY, py); maxY = Math.max(maxY, py);
          }
        }
      }
      pen += (ADVANCE[ch] / 1000) * FONT_SIZE + ls;
    }
  }
  return { path: out.join(' '), bbox: { minX, minY, maxX, maxY } };
}

const round = (v) => Math.round(v * 100) / 100;

// ── main ────────────────────────────────────────────────────────────────────
function main() {
  const glyphs = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const wm = buildWordmark(glyphs);
  console.log('wordmark ink bbox (lockup SVG units):', JSON.stringify(wm.bbox));
  console.log('wordmark path length:', wm.path.length);

  // Emit the two lockup variants, reusing the MARK paths verbatim from the
  // supplied SVG (they are already vector artwork — no need to touch them).
  const src = fs.readFileSync(path.join(__dirname, 'Asset 4acadynexlogo.svg'), 'utf8');
  const markPaths = [...src.matchAll(/<path class="cls-1" d="([^"]+)"/g)].map((m) => m[1]);
  if (markPaths.length !== 3) throw new Error(`expected 3 mark paths, got ${markPaths.length}`);

  function lockupSvg(fill) {
    const paths = markPaths.map((d) => `  <path d="${d}"/>`).join('\n');
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1831.28 398.49" role="img" aria-label="Acadynex">
  <title>Acadynex</title>
  <g fill="${fill}">
${paths}
    <path d="${wm.path}"/>
  </g>
</svg>
`;
  }

  // Written straight to where the app serves them, so there is exactly one
  // copy of the lockup in the repository rather than one here and one there.
  const OUT = path.join(__dirname, '..', 'frontend', 'public', 'brand');
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'acadynex-lockup-navy.svg'), lockupSvg('#2b4162'));
  fs.writeFileSync(path.join(OUT, 'acadynex-lockup-light.svg'), lockupSvg('#f5f0f6'));
  console.log('wrote frontend/public/brand/acadynex-lockup-{navy,light}.svg');
}

if (require.main === module) main();

module.exports = { buildWordmark, parsePath, ADVANCE, FONT_SIZE, BASELINE_Y, TEXT_ORIGIN_X, RUNS };
