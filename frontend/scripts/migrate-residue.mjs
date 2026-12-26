#!/usr/bin/env node
/**
 * migrate-residue.mjs — final DESIGN.md §3 token sweep.
 *
 * Everything here is residue the earlier `migrate-accent*.mjs` / `migrate-tone.mjs`
 * passes could not reach, plus the `dark:` variants they left behind. DESIGN.md
 * tokens are CSS variables that flip automatically in `.dark`, so a `dark:`
 * companion is redundant; where the value is NOT a token, the `dark:` half is
 * the only half that exists and the class silently does nothing in light mode.
 *
 * This script only rewrites text inside `className` values, then reports
 * whatever it could not classify so nothing is silently swallowed.
 *
 * Run: node scripts/migrate-residue.mjs
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'src');

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (/\.(jsx?|css)$/.test(entry.name)) out.push(p);
  }
  return out;
}

// ── Ordered rules. First match wins, so put the specific ones first. ──────────
const RULES = [
  // legacy `primary` / `background` tokens, retired in favour of acc / surface
  [/border-primary\/30/g, 'border-acc-hair'],
  [/border-primary\/10/g, 'border-acc-hair'],
  [/border-primary\b/g, 'border-acc'],
  [/bg-primary\/5/g, 'bg-acc-tint'],
  [/bg-primary\/10/g, 'bg-acc-tint'],
  [/bg-primary\b/g, 'bg-acc'],
  [/text-primary\b/g, 'text-acc-ink'],
  [/bg-background\b/g, 'bg-card'],

  // success
  [/bg-emerald-950\/60/g, 'bg-ok-tint'],
  [/bg-emerald-900/g, 'bg-ok-tint'],
  [/bg-emerald-100/g, 'bg-ok-tint'],
  [/border-emerald-800\/60/g, 'border-ok-hair'],
  [/border-emerald-800\b/g, 'border-ok-hair'],
  [/border-emerald-200\b/g, 'border-ok-hair'],
  [/border-emerald-100\b/g, 'border-ok-hair'],
  [/text-emerald-800/g, 'text-ok-ink'],
  [/text-emerald-700/g, 'text-ok-ink'],
  [/text-emerald-400/g, 'text-ok-ink'],
  [/text-emerald-300/g, 'text-ok-ink'],
  [/text-emerald-200/g, 'text-ok-ink'],
  [/bg-green-700/g, 'bg-ok-ink'],
  [/bg-green-600/g, 'bg-ok'],
  [/border-green-400/g, 'border-ok'],
  [/border-green-300/g, 'border-ok-hair'],

  // danger
  [/bg-red-950\/60/g, 'bg-bad-tint'],
  [/bg-red-950\/40/g, 'bg-bad-tint'],
  [/bg-red-950\/30/g, 'bg-bad-tint'],
  [/bg-red-950\/20/g, 'bg-bad-tint'],
  [/bg-red-700/g, 'bg-bad-ink'],
  [/bg-red-400/g, 'bg-bad'],
  [/bg-red-50/g, 'bg-bad-tint'],
  [/bg-rose-50/g, 'bg-bad-tint'],
  [/border-red-800\/60/g, 'border-bad-hair'],
  [/border-red-900\/50/g, 'border-bad-hair'],
  [/border-red-800\b/g, 'border-bad-hair'],
  [/border-red-500\b/g, 'border-bad'],
  [/border-red-400\b/g, 'border-bad'],
  [/border-red-300\b/g, 'border-bad-hair'],
  [/border-red-200\/80/g, 'border-bad-hair'],
  [/border-red-200\b/g, 'border-bad-hair'],
  [/border-red-100\b/g, 'border-bad-hair'],
  [/text-red-800/g, 'text-bad-ink'],
  [/text-red-600/g, 'text-bad'],
  [/text-red-500/g, 'text-bad'],
  [/text-red-400/g, 'text-bad-ink'],
  [/text-red-300/g, 'text-bad-ink'],
  [/text-rose-500/g, 'text-bad'],

  // warning
  [/bg-amber-950\/60/g, 'bg-warn-tint'],
  [/bg-amber-600/g, 'bg-warn-ink'],
  [/border-amber-500\/20/g, 'border-warn-hair'],
  [/border-amber-500\b/g, 'border-warn'],
  [/border-amber-200\b/g, 'border-warn-hair'],
  [/text-amber-800/g, 'text-warn-ink'],
  [/text-amber-400/g, 'text-warn-ink'],
  [/text-yellow-500/g, 'text-warn-ink'],

  // info
  [/bg-blue-200/g, 'bg-info-tint'],
  [/border-blue-200\b/g, 'border-info-hair'],
  [/text-blue-400/g, 'text-info-ink'],
  [/text-blue-300/g, 'text-info-ink'],

  // neutrals that never got mapped (Button legacy variants + LandingPage)
  [/bg-neutral-900/g, 'bg-clay'],
  [/bg-neutral-800/g, 'bg-clay-2'],
  [/bg-neutral-200/g, 'bg-tile'],
  [/bg-neutral-100/g, 'bg-inset'],
  [/text-neutral-950/g, 'text-ink'],

  // invalid utilities that Tailwind cannot generate
  [/\bborder-3\b/g, 'border-[3px]'],
  [/\bborder-4\b/g, 'border-4'], // valid, kept explicit so it is not confused above
];

// `dark:` variants are redundant: every §3 token flips via CSS vars in .dark.
const DARK_DARK_PAIR = /(?:^|\s)dark:(bg|text|border|ring|divide|from|via|to)-(acc|ok|warn|bad|info|ink|ink-2|ink-3|ink-4|canvas|slab|card|claycard|inset|tile|tiledeep|hair|hairS|clay|clay-2)(-\w+)?(\/\d+)?/g;

const stats = { files: 0, replacements: 0 };
const leftovers = new Map();

function migrateClassValue(value, file) {
  let out = value;
  for (const [re, rep] of RULES) {
    out = out.replace(re, rep);
  }
  // drop redundant dark: token pairs
  out = out.replace(DARK_DARK_PAIR, ' $1-$2$3$4');
  // tidy whitespace artefacts left by deletions
  out = out.replace(/ {2,}/g, ' ').replace(/\s+"/g, '"').replace(/"\s+/g, '"');
  return out;
}

function processFile(file) {
  const src = fs.readFileSync(file, 'utf8');
  let before = src;

  // className="…" and className={`…`} (and class= for completeness)
  const re = /className=(["'`])([\s\S]*?)\1/g;
  before = before.replace(re, (full, q, body) => {
    const next = migrateClassValue(body, file);
    if (next !== body) {
      stats.replacements += (body.match(/dark:|neutral-|gray-|emerald|red-|amber|blue-|yellow-|rose-|green-|primary|border-3/g) || []).length;
    }
    return `className=${q}${next}${q}`;
  });

  if (before !== src) {
    fs.writeFileSync(file, before);
    stats.files++;
  }

  // Report anything still raw so it can be reviewed by hand.
  const after = fs.readFileSync(file, 'utf8');
  for (const m of after.matchAll(/(?:^|["'\s])(?:dark:)?(?:bg|text|border|ring|divide|from|via|to|fill|stroke|placeholder)-(neutral|gray|slate|zinc|stone|emerald|green|red|rose|orange|amber|yellow|violet|purple|indigo|blue|sky|teal|cyan|primary|background|on-surface|surface)-\d{0,3}/g)) {
    const token = m[0].trim();
    if (!leftovers.has(token)) leftovers.set(token, []);
    leftovers.get(token).push(path.relative(SRC, file));
  }
}

for (const file of walk(SRC)) processFile(file);

console.log(`replaced across ${stats.files} file(s)\n`);
if (leftovers.size === 0) {
  console.log('✅ no raw-palette or legacy token classes remain in src/');
} else {
  console.log('⚠️  still present (review manually):');
  for (const [token, files] of [...leftovers.entries()].sort((a, b) => b[1].length - a[1].length)) {
    console.log(`   ${String(files.length).padStart(3)}x  ${token}   e.g. ${files[0]}`);
  }
}
