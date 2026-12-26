'use strict';
/**
 * codemod-accent-text.cjs — swap `text-white` for `text-on-acc` where the
 * text sits on an ACCENT FILL.
 *
 * WHY
 * ---------------------------------------------------------------------------
 * In the Acadynex dark theme the accent is the navy ramp LIGHTENED
 * (#A9BFE2), because navy on a dark field cannot carry a fill — it would
 * disappear against the surface. A lightened fill needs DARK text, so every
 * `bg-acc … text-white` fails contrast in dark mode. The `on-acc` token
 * carries the right colour for each theme: white on navy in light, near-black
 * on lightened navy in dark.
 *
 * PRECISION
 * ---------------------------------------------------------------------------
 * The replacement only fires when a `bg-acc` / `bg-primary` (with NO opacity
 * suffix) appears in the SAME string as the `text-white`:
 *
 *   'bg-acc text-white'                  -> 'bg-acc text-on-acc'      (yes)
 *   'bg-acc hover:bg-acc-ink text-white' -> '… text-on-acc'            (yes)
 *   'bg-primary/10 text-primary'         -> untouched                (a tint,
 *                                                                not a fill)
 *   'bg-bad text-white'                  -> untouched                (a status
 *                                                                colour, not
 *                                                                the accent)
 *
 * The match never crosses a quote boundary, so the two halves of a ternary
 * are never confused with each other, and a variant MAP in a shared
 * component (Button.jsx) is covered as well as a className attribute.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * THE SPLICE — READ THIS BEFORE CHANGING IT
 *
 * The first version of this script computed the value's offset inside the
 * match as `match.index + match[0].length - value.length`, which is wrong:
 * `match[0]` is the WHOLE attribute, so subtracting the value's length leaves
 * the length of the PREFIX — and the prefix differs between a quoted
 * attribute (`className="`, 11 characters) and a template literal
 * (`className={` + a backtick, 12 characters).
 *
 * The off-by-one duplicated the value's first character and dropped its
 * closing delimiter at every site it rewrote, which broke the JSX.
 *
 * The fix: locate the value by SEARCHING FOR its closing delimiter from the
 * attribute's known prefix, never by arithmetic on the match length. And to
 * keep the whole thing simple, this version works on quoted string LITERALS
 * rather than on attributes, so one pass covers className attributes and
 * variant maps alike.
 *
 * Run: node scripts/codemod-accent-text.cjs [--dry]
 */
const fs = require('fs');
const path = require('path');

const DRY = process.argv.includes('--dry');
const root = path.resolve(__dirname, '..', 'src');

/**
 * Fill rules, applied to one string literal's CONTENTS.
 *
 * `[^"']*?` keeps the match inside the literal, so a `bg-acc` in one branch
 * can never pair with a `text-white` in another.
 */
function fixLiteral(value) {
  return value.replace(
    /(bg-(?:acc|primary)(?![\/\w-]))([^"']*?)text-white/g,
    (full, pre, mid) => `${pre}${mid}text-on-acc`
  );
}

let changedFiles = 0;
let changedSites = 0;

function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (!/\.(jsx|js)$/.test(e.name)) continue;

    const src = fs.readFileSync(p, 'utf8');
    let out = '';
    let cursor = 0;
    let sites = 0;

    // Every single- or double-quoted literal in the file.
    const re = /"([^"\\\n]*(?:\\.[^"\\\n]*)*)"|'([^'\\\n]*(?:\\.[^'\\\n]*)*)'/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const value = m[1] !== undefined ? m[1] : m[2];
      if (!/bg-(?:acc|primary)(?![\/\w-])/.test(value) || !value.includes('text-white')) continue;
      const fixed = fixLiteral(value);
      if (fixed === value) continue;
      out += src.slice(cursor, m.index) + m[0].replace(value, fixed);
      cursor = m.index + m[0].length;
      sites += 1;
    }

    out += src.slice(cursor);
    if (out !== src) {
      changedFiles += 1;
      changedSites += sites;
      console.log(`  ${path.relative(path.resolve(__dirname, '..'), p)}  (${sites} literal(s))`);
      if (!DRY) fs.writeFileSync(p, out);
    }
  }
}

console.log('Swapping text-white for text-on-acc on accent fills:\n');
walk(root);
console.log(`\n${changedSites} literal(s) across ${changedFiles} file(s)${DRY ? ' (dry run)' : ''}.`);
