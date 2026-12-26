#!/usr/bin/env node
/**
 * Fill + label pairing sweep.
 *
 * `text-white` written next to a semantic fill is a contrast failure that
 * only shows up in one theme: white on the navy accent is fine, white on the
 * lightened navy the dark theme uses as its accent is 1.9:1, and white on
 * #12B76A was 2.6:1 in both. The `on-*` tokens carry the right ink for the
 * fill in each theme, so every fill/label pair is rewritten to the pair that
 * belongs together.
 *
 * Fixed-navy surfaces (`bg-clay`, `bg-stage*`) keep white text: those are a
 * constant dark colour in both themes and `--on-acc` is not.
 *
 * Run: node scripts/on-fill-sweep.mjs [--dry]
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DRY = process.argv.includes('--dry');
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');

/** fill token → the ink token that is legible on it. */
const PAIRS = [
  [/\b(?:bg|from|to|via)-(?:acc|primary)\b(?!-)/, 'text-on-acc'],
  [/\bbg-ok\b(?!-)/, 'text-on-ok'],
  [/\bbg-warn\b(?!-)/, 'text-on-warn'],
  [/\bbg-bad\b(?!-)/, 'text-on-bad'],
  [/\bbg-info\b(?!-)/, 'text-on-info'],
  [/\bbg-lilac\b(?!-)/, 'text-on-lilac'],
];

function walk(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) walk(path, found);
    else if (entry.name.endsWith('.jsx')) found.push(path);
  }
  return found;
}

/** Rewrite `text-white` inside one class string to the ink of its fill. */
function fixClassString(value) {
  if (!/text-white\b/.test(value)) return value;
  for (const [fill, ink] of PAIRS) {
    if (fill.test(value)) return value.replace(/\btext-white\b/g, ink);
  }
  return value;
}

let total = 0;
let files = 0;

for (const file of walk(SRC)) {
  const original = readFileSync(file, 'utf8');
  // Only look inside class="…" / className="…" / `…` template chunks, so a
  // `text-white` inside a sentence or a style object is left alone.
  const next = original.replace(
    /(className|class)=(?:"([^"]*)"|\{`([\s\S]*?)`\})/g,
    (match, attr, quoted, template) => {
      const value = quoted ?? template;
      const fixed = fixClassString(value);
      if (fixed === value) return match;
      const n = value.split(/\btext-white\b/).length - 1;
      total += n;
      return fixed === quoted
        ? `${attr}="${fixed}"`
        : `${attr}={\`${fixed}\`}`;
    },
  );

  if (next !== original) {
    files += 1;
    if (!DRY) writeFileSync(file, next);
  }
}

console.log(`${DRY ? 'would rewrite' : 'rewrote'} ${total} text-white labels across ${files} files`);
