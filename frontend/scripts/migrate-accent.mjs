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

// Ordered: dark-pair collapses first, then singles. Each entry [regex, replacement].
const rules = [
  // ── pairs (collapse light+dark into one var-backed token) ──
  [/\bbg-violet-50 dark:bg-violet-950\/\d+/g, 'bg-acc-tint'],
  [/\bbg-violet-100 dark:bg-violet-900\/\d+/g, 'bg-acc-tint'],
  [/\btext-violet-700 dark:text-violet-300/g, 'text-acc-ink'],
  [/\btext-violet-600 dark:text-violet-400/g, 'text-acc-ink'],
  [/\bborder-violet-200\/\d+ dark:border-violet-800\/\d+/g, 'border-acc-hair'],
  [/\bborder-violet-300\/\d+ dark:border-violet-700\/\d+/g, 'border-acc-hair'],
  [/\bbg-purple-100 dark:bg-purple-900\/\d+/g, 'bg-acc-tint'],
  // ── leftover dark-only ──
  [/\bdark:bg-violet-950\/\d+/g, 'bg-acc-tint'],
  [/\bdark:bg-violet-900\/\d+/g, 'bg-acc-tint'],
  [/\bdark:text-violet-300/g, 'text-acc-ink'],
  [/\bdark:text-violet-400/g, 'text-acc-ink'],
  [/\bdark:border-violet-800\/\d+/g, 'border-acc-hair'],
  [/\bdark:bg-purple-900\/\d+/g, 'bg-acc-tint'],
  // ── gradients (CTA-only per §8) ──
  [/from-violet-600 via-indigo-600 to-purple-600/g, 'from-acc to-acc-ink'],
  [/from-violet-600 via-violet-700 to-indigo-800/g, 'from-acc to-acc-ink'],
  [/from-violet-500\/5 via-indigo-500\/5 to-purple-500\/5/g, 'from-acc/5 via-acc/5 to-acc/5'],
  // ── hover/state ──
  [/\bhover:bg-violet-700\b/g, 'hover:bg-acc-ink'],
  [/\bhover:bg-violet-600\b/g, 'hover:bg-acc'],
  [/\bhover:bg-violet-500\b/g, 'hover:bg-acc'],
  [/\bhover:bg-violet-100\b/g, 'hover:bg-acc-tint'],
  [/\bhover:bg-violet-50\b/g, 'hover:bg-acc-tint'],
  [/\bhover:text-violet-700\b/g, 'hover:text-acc-ink'],
  [/\bhover:text-violet-600\b/g, 'hover:text-acc-ink'],
  [/\bhover:border-violet-500\/\d+/g, 'hover:border-acc/50'],
  [/\bhover:border-violet-300\b/g, 'hover:border-acc/40'],
  [/\bgroup-hover:text-violet-600\b/g, 'group-hover:text-acc-ink'],
  [/\bfocus:border-violet-500\b/g, 'focus:border-acc'],
  // ── base scale ──
  [/\bbg-violet-700\b/g, 'bg-acc-ink'],
  [/\bbg-violet-600\b/g, 'bg-acc'],
  [/\bbg-violet-500\b/g, 'bg-acc'],
  [/\bbg-violet-400\b/g, 'bg-acc-300'],
  [/\bbg-violet-100\b/g, 'bg-acc-tint'],
  [/\bbg-violet-50\b/g, 'bg-acc-tint'],
  [/\btext-violet-700\b/g, 'text-acc-ink'],
  [/\btext-violet-600\b/g, 'text-acc-ink'],
  [/\btext-violet-500\b/g, 'text-acc-ink'],
  [/\btext-violet-400\b/g, 'text-acc-ink'],
  [/\btext-violet-300\b/g, 'text-acc-ink'],
  [/\bborder-violet-500\/\d+/g, 'border-acc/50'],
  [/\bborder-violet-500\b/g, 'border-acc'],
  [/\bborder-violet-400\b/g, 'border-acc/50'],
  [/\bborder-violet-300\b/g, 'border-acc-hair'],
  [/\bborder-violet-200\b/g, 'border-acc-hair'],
  [/\bring-violet-500\/\d+/g, 'ring-acc/30'],
  [/\bring-violet-500\b/g, 'ring-acc'],
  [/\baccent-violet-600\b/g, 'accent-acc'],
  [/\bfile:bg-violet-50\b/g, 'file:bg-acc-tint'],
  [/\bfile:text-violet-700\b/g, 'file:text-acc-ink'],
  [/\bshadow-violet-500\/\d+/g, 'shadow-acc/20'],
  [/\bdivide-violet-\d+/g, 'divide-acc/20'],
  // ── purple family (accent-family decoration) ──
  [/\bbg-purple-50\b/g, 'bg-acc-tint'],
  [/\bbg-purple-100\b/g, 'bg-acc-tint'],
  [/\bbg-purple-500\b/g, 'bg-acc'],
  [/\bbg-purple-600\b/g, 'bg-acc'],
  [/\btext-purple-700\b/g, 'text-acc-ink'],
  [/\btext-purple-600\b/g, 'text-acc-ink'],
  [/\btext-purple-500\b/g, 'text-acc-ink'],
  [/\btext-purple-800\b/g, 'text-acc-ink'],
  [/\bborder-purple-100\b/g, 'border-acc-hair'],
  [/\bborder-purple-300\b/g, 'border-acc-hair'],
  [/\bborder-purple-600\b/g, 'border-acc'],
  // ── indigo family (accent-family decoration) ──
  [/\bbg-indigo-50\b/g, 'bg-acc-tint'],
  [/\bbg-indigo-100\b/g, 'bg-acc-tint'],
  [/\bbg-indigo-500\b/g, 'bg-acc'],
  [/\bbg-indigo-600\b/g, 'bg-acc'],
  [/\btext-indigo-600\b/g, 'text-acc-ink'],
  [/\btext-indigo-500\b/g, 'text-acc-ink'],
  [/\bborder-indigo-\d+\/\d+/g, 'border-acc-hair'],
  [/\bborder-indigo-100\b/g, 'border-acc-hair'],
  [/\bhover:bg-indigo-700\b/g, 'hover:bg-acc-ink'],
  // ── gradient stops inside longer gradient lists (skip /opacity variants) ──
  [/\bvia-violet-\d+\b(?!\/)/g, 'via-acc'],
  [/\bto-violet-\d+\b(?!\/)/g, 'to-acc-ink'],
  [/\bfrom-violet-\d+\b(?!\/)/g, 'from-acc'],
  [/\bvia-indigo-\d+\b(?!\/)/g, 'via-acc'],
  [/\bto-indigo-\d+\b(?!\/)/g, 'to-acc-ink'],
  [/\bfrom-indigo-\d+\b(?!\/)/g, 'from-acc'],
  [/\bto-purple-\d+\b(?!\/)/g, 'to-acc-ink'],
  [/\bfrom-purple-\d+\b(?!\/)/g, 'from-acc'],
  [/\bto-violet-\d+\/\d+\b/g, 'to-acc-tint'],
  [/\bvia-purple-\d+\b(?!\/)/g, 'via-acc'],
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
  if (src !== before) {
    writeFileSync(f, src);
    total += n;
    perFile.push(`${f}: ${n}`);
  }
}
console.log(`replaced ${total} occurrences in ${perFile.length} files`);
console.log(perFile.sort().join('\n'));
