import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

const ROOT = 'src';
const files = [];
(function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    const s = statSync(p);
    if (s.isDirectory()) walk(p);
    else if (['.js', '.jsx'].includes(extname(p))) files.push(p);
  }
})(ROOT);

const rules = [
  // pairs with 900/800/200/100 tones
  [/text-violet-900 dark:text-violet-200/g, 'text-acc-ink'],
  [/text-violet-800 dark:text-violet-200/g, 'text-acc-ink'],
  [/text-violet-100 dark:text-neutral-300/g, 'text-white/80'],
  // singles
  [/\btext-violet-900\b/g, 'text-acc-ink'],
  [/\btext-violet-800\b/g, 'text-acc-ink'],
  [/\btext-violet-200\b/g, 'text-acc-ink'],
  [/\bborder-violet-600\b/g, 'border-acc'],
  [/\bborder-violet-100\b/g, 'border-acc-hair'],
  [/\bhover:bg-violet-200\b/g, 'hover:bg-acc/20'],
  [/\bshadow-violet-600\/\d+/g, 'shadow-acc/30'],
  [/\bbg-violet-200\/20\b/g, 'bg-acc/10'],
  [/\bbg-indigo-200\/20\b/g, 'bg-acc/10'],
  [/\bborder-blue-200\/60\b/g, 'border-acc-hair'],
  // remove dark-only accent remnants (vars already flip)
  [/dark:bg-purple-950\/\d+/g, ''],
  [/dark:text-purple-300/g, ''],
  [/dark:text-purple-400/g, ''],
  [/dark:text-indigo-400/g, ''],
  [/dark:hover:bg-violet-\d+\/\d+/g, ''],
  [/dark:hover:bg-purple-\d+\/\d+/g, ''],
  [/dark:bg-violet-800\/10/g, ''],
  [/dark:bg-indigo-800\/10/g, ''],
  [/dark:file:bg-violet-\d+\/\d+/g, ''],
  [/dark:from-violet-950\/\d+ dark:via-indigo-950\/\d+ dark:to-purple-950\/\d+/g, ''],
  [/dark:to-violet-950\/\d+/g, ''],
  // duplicated-class artifacts from the first pass
  [/bg-acc-tint\/80 bg-acc-tint/g, 'bg-acc-tint'],
  [/bg-acc-tint\/70 bg-acc-tint/g, 'bg-acc-tint'],
  [/bg-acc\/20 bg-acc-tint/g, 'bg-acc-tint'],
  [/bg-acc-tint text-acc-ink text-acc-ink/g, 'bg-acc-tint text-acc-ink'],
  [/bg-acc-tint text-acc-ink bg-acc-tint text-acc-ink/g, 'bg-acc-tint text-acc-ink'],
];

let total = 0;
const perFile = [];
for (const f of files) {
  let src = readFileSync(f, 'utf8');
  const before = src;
  let n = 0;
  for (const [re, rep] of rules) {
    src = src.replace(re, () => { n++; return rep; });
  }
  // collapse double spaces only inside className="..." attribute values
  src = src.replace(/className="([^"]*)"/g, (m, inner) => `className="${inner.replace(/ {2,}/g, ' ').trim()}"`);
  if (src !== before) {
    writeFileSync(f, src);
    total += n;
    perFile.push(`${f}: ${n}`);
  }
}
console.log(`pass2: ${total} replacements in ${perFile.length} files`);
console.log(perFile.sort().join('\n'));
