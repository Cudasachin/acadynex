/**
 * Acadynex brand marks.
 *
 * The artwork is the SUPPLIED Acadynex identity — the zigzag symbol from
 * `Brand_design/Asset 2acadynexlogo.svg` and the horizontal lockup from
 * `Brand_design/Asset 4acadynexlogo.svg` / `Asset 5acadynexlogo.svg` — it is
 * NOT redrawn here and NOT approximated. Two variants exist, and each is used
 * only on the background it was drawn for:
 *
 *   acadynex-mark-navy.svg    the symbol, Acadynex Navy  — for LIGHT surfaces
 *   acadynex-mark-light.svg   the symbol, Acadynex Light — for DARK surfaces
 *
 * The supplied artwork dimensions are fixed:
 *   symbol   604.4 × 398.49   (viewBox `0 0 604.4 398.49`)
 *   lockup  1831.28 × 398.49  (viewBox `0 0 1831.28 398.49`)
 *
 * The symbol is used for the collapsed sidebar rail, the mobile header, the
 * favicon and the app icon, where the horizontal lockup would be illegible.
 *
 * The horizontal lockup (symbol + wordmark) is a SEPARATE supplied file,
 * because the wordmark is not the same artwork scaled down — it is the
 * wordmark set in Neulis Sans Medium. A scale-down of the symbol would be a
 * different logo.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * WHY THE WORDMARK IS A SEPARATE ASSET AND NOT LIVE TEXT
 *
 * The supplied lockup SVGs draw the wordmark as a <text> element in
 * "NeulisSans-Medium". That typeface is licensed (The Type Founders) and NO
 * font file was supplied with the brand pack, so a browser without it renders
 * the wordmark in a fallback face — a broken logo.
 *
 * The brand PDF embeds a subset of exactly that font, so the glyph OUTLINES
 * were recovered from the supplied artwork and shipped as paths in
 * `public/brand/acadynex-lockup-{navy,light}.svg`. The result is self-contained:
 * no font dependency, no licence question, and the wordmark is the real thing
 * rather than a lookalike. It was verified against the supplied raster lockup
 * by rasterising both and comparing them (see Brand_design/_verify-wordmark.cjs).
 * ─────────────────────────────────────────────────────────────────────────────
 */

const MARK_SRC = {
  light: '/brand/acadynex-mark-navy.svg',   // navy mark, for light surfaces
  dark: '/brand/acadynex-mark-light.svg',   // light mark, for dark surfaces
};

const LOCKUP_SRC = {
  light: '/brand/acadynex-lockup-navy.svg',
  dark: '/brand/acadynex-lockup-light.svg',
};

const MARK_W = 604.4;
const MARK_H = 398.49;
const LOCKUP_W = 1831.28;
const LOCKUP_H = 398.49;

/**
 * Which artwork to use for the current surface.
 *
 * `dark` is the variant for DARK surfaces. It is passed in explicitly rather
 * than read from the theme store, because a component in a modal, a tooltip
 * or the meeting chrome can sit on a dark surface inside a light page (and
 * vice versa), and the artwork has to follow the SURFACE, not the page.
 *
 * Deliberately NOT exported: a module that exports both components and a
 * plain function breaks React Fast Refresh (the `react-refresh/only-export-
 * components` rule), which would force a full reload on every edit.
 */
function brandVariant(variant) {
  return variant === 'dark' ? 'dark' : 'light';
}

/**
 * The Acadynex symbol.
 *
 * Rendered as an <img> of the supplied SVG: the artwork stays exactly as
 * designed (vector, crisp at any size), and the browser caches it.
 */
export function LogoMark({ className = 'w-8 h-8', variant = 'light', title = 'Acadynex' }) {
  return (
    <img
      src={MARK_SRC[brandVariant(variant)]}
      alt={title}
      width={MARK_W}
      height={MARK_H}
      className={className}
      style={{ objectFit: 'contain' }}
      decoding="async"
    />
  );
}

/**
 * The full Acadynex lockup — symbol plus the wordmark.
 *
 * Use where there is horizontal space: the expanded sidebar, the public
 * navigation, the authentication screens and the branded headers.
 */
export function LogoFull({
  className = '',
  variant = 'light',
  width = 148,
  title = 'Acadynex',
}) {
  return (
    <img
      src={LOCKUP_SRC[brandVariant(variant)]}
      alt={title}
      width={width}
      height={Math.round((width * LOCKUP_H) / LOCKUP_W)}
      className={className}
      style={{ height: 'auto' }}
      decoding="async"
    />
  );
}

export default LogoMark;
