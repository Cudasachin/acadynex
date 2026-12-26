'use strict';
/**
 * verify-tree.cjs — a static sanity pass over the backend tree.
 *
 *   1. every .js/.cjs file parses
 *   2. every relative `require(...)` resolves
 *
 * Run: node scripts/verify-tree.cjs
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.resolve(__dirname, '..');
let failed = 0;

// ── 1. every file parses ────────────────────────────────────────────────────
const files = [];
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (/\.(js|cjs|mjs)$/.test(entry.name)) files.push(p);
  }
})(path.join(root, 'src'));
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(p);
    else if (/\.(js|cjs|mjs)$/.test(entry.name)) files.push(p);
  }
})(path.join(root, 'tests'));

let parseFailures = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    console.error(`PARSE FAIL ${path.relative(root, file)}: ${String(err.stderr || err.message).split('\n')[0]}`);
    parseFailures += 1;
  }
}
console.log(`parsed ${files.length} file(s), ${parseFailures} failure(s)`);
if (parseFailures) failed += parseFailures;

// ── 2. every relative require resolves ──────────────────────────────────────
let checked = 0;
let missing = 0;

/**
 * Strip comments before scanning.
 *
 * The files under test document their own usage in doc comments — e.g.
 * `src/controllers/aiController.js` says `const ai =
 * require('./controllers/aiController')` — and those paths are relative to the
 * REPOSITORY ROOT, not to the file, so scanning them reported three missing
 * requires that do not exist.
 */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')   // block comments
    .replace(/(^|[^:])\/\/.*$/gm, '$1'); // line comments (keeping the protocol's `//`)
}

for (const file of files) {
  const src = stripComments(fs.readFileSync(file, 'utf8'));
  for (const m of src.matchAll(/require\(['"](\.[^'"]+)['"]\)/g)) {
    checked += 1;
    const target = path.resolve(path.dirname(file), m[1]);
    const ok = ['', '.js', '.json', '/index.js', '/index.cjs'].some((ext) => fs.existsSync(target + ext));
    if (!ok) {
      console.error(`MISSING require '${m[1]}' in ${path.relative(root, file)}`);
      missing += 1;
    }
  }
}
console.log(`checked ${checked} relative require(s), ${missing} missing`);
if (missing) failed += missing;

console.log(failed === 0 ? '\n✅ tree verified\n' : `\n❌ ${failed} problem(s)\n`);
process.exit(failed === 0 ? 0 : 1);
