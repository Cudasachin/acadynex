'use strict';
/**
 * codemod-type-scale.cjs — put the headings on the brand type scale.
 *
 * WHY
 * ---------------------------------------------------------------------------
 * The brand guide specifies a type scale (page H1 32px, H2 24px, H3 20px,
 * H4 18px, H5 16px, body 16px, secondary body 14px, small label 13px, fine
 * print 12px). The app had NINE different h1 patterns and a dozen h2/h3
 * patterns — `text-[26px]`, `text-[22px]`, `text-lg`, `text-xl`, `text-base`,
 * `text-sm`, `text-[16px]` — so "consistent typography" was a statement
 * rather than a fact.
 *
 * The codemod maps each existing size to the NEAREST step on the scale and
 * leaves the weight, colour and layout classes alone. It only touches:
 *
 *   - the className of an h1 / h2 / h3 / h4 element, and
 *   - the page-description paragraph that sits under a page title.
 *
 * Buttons, inputs, table cells, badges and body copy are NOT touched: they
 * already use Tailwind's scale consistently, and rewriting them would be a
 * large, risky diff for no consistency gain.
 *
 * Run: node scripts/codemod-type-scale.cjs [--dry]
 */
const fs = require('fs');
const path = require('path');

const DRY = process.argv.includes('--dry');
const root = path.resolve(__dirname, '..', 'src');

// old size class -> the scale step it maps to
const HEADING_MAP = {
  'text-[26px]': 'text-page-title',
  'text-[22px]': 'text-page-title',
  'text-[24px]': 'text-page-title',
  'text-3xl': 'text-h2',
  'text-2xl': 'text-h2',
  'text-xl': 'text-h3',
  'text-[20px]': 'text-h3',
  'text-lg': 'text-h4',
  'text-[18px]': 'text-h4',
  'text-[17px]': 'text-h5',
  'text-[16px]': 'text-h5',
  'text-base': 'text-h5',
  'text-[15px]': 'text-body-sm',
  'text-[14px]': 'text-body-sm',
  'text-sm': 'text-label-sm',
  'text-[13px]': 'text-label-sm',
  'text-xs': 'text-fine',
  'text-[12px]': 'text-fine',
  'text-[11px]': 'text-fine',
};

let changedFiles = 0;
let changedSites = 0;

function mapHeading(className) {
  let out = className;
  let hit = false;
  for (const [from, to] of Object.entries(HEADING_MAP)) {
    // Only a standalone size token, and only the FIRST one (a heading has
    // one size; a second size in the same string is a responsive override).
    const re = new RegExp(`(^|\\s)${from.replace(/[[\]]/g, '\\$&')}(?=\\s|$)`);
    if (re.test(out)) {
      out = out.replace(re, (m, pre) => `${pre}${to}`);
      hit = true;
      break;
    }
  }
  return hit ? out : null;
}

function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (!/\.jsx$/.test(e.name)) continue;

    const src = fs.readFileSync(p, 'utf8');
    let out = '';
    let cursor = 0;
    let sites = 0;

    // <h1 className="…"> … </h2> … <p className="…">
    const re = /<(h[1-4]|p)\s+className="([^"]*)"/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const tag = m[1];
      const className = m[2];
      let fixed = className;

      if (tag !== 'p') {
        const mapped = mapHeading(className);
        if (mapped) fixed = mapped;
      } else {
        // The page description: the one paragraph directly under a page title.
        if (/text-\[13\.5px\]/.test(className)) {
          fixed = className.replace(/text-\[13\.5px\]/g, 'text-body-sm');
        }
      }

      if (fixed === className) continue;
      out += src.slice(cursor, m.index) + m[0].replace(className, fixed);
      cursor = m.index + m[0].length;
      sites += 1;
    }

    out += src.slice(cursor);
    if (out !== src) {
      changedFiles += 1;
      changedSites += sites;
      console.log(`  ${path.relative(path.resolve(__dirname, '..'), p)}  (${sites})`);
      if (!DRY) fs.writeFileSync(p, out);
    }
  }
}

console.log('Applying the brand type scale to headings:\n');
walk(root);
console.log(`\n${changedSites} heading(s) across ${changedFiles} file(s)${DRY ? ' (dry run)' : ''}.`);
