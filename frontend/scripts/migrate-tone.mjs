/**
 * S4 tone sweep — collapse legacy neutral/gray/semantic utility pairs into §3 tokens.
 * Scoped to className attribute values only ("..." and `...` forms).
 * Order matters: dark-pairs first, then singles, then dark-only leftovers removal.
 */
import { readFileSync, writeFileSync } from 'fs';
import { execSync } from 'child_process';

const files = execSync("grep -rl 'neutral-\\|gray-' src --include='*.jsx' --include='*.js'", { encoding: 'utf8' })
  .trim().split('\n').filter(Boolean);

const pairs = [
  // surfaces
  [/bg-white dark:bg-neutral-900\b/g, 'bg-card'],
  [/bg-white dark:bg-neutral-800\b/g, 'bg-card'],
  [/bg-white dark:bg-neutral-950\b/g, 'bg-card'],
  [/bg-neutral-50 dark:bg-neutral-900\b/g, 'bg-inset'],
  [/bg-neutral-50 dark:bg-neutral-800\b/g, 'bg-inset'],
  [/bg-neutral-100 dark:bg-neutral-800\b/g, 'bg-tile'],
  [/bg-neutral-100 dark:bg-neutral-700\b/g, 'bg-tile'],
  [/bg-neutral-200 dark:bg-neutral-700\b/g, 'bg-tiledeep'],
  // text
  [/text-neutral-900 dark:text-white\b/g, 'text-ink'],
  [/text-neutral-900 dark:text-neutral-100\b/g, 'text-ink'],
  [/text-neutral-900 dark:text-neutral-200\b/g, 'text-ink'],
  [/text-neutral-800 dark:text-neutral-100\b/g, 'text-ink'],
  [/text-neutral-800 dark:text-neutral-200\b/g, 'text-ink'],
  [/text-neutral-700 dark:text-neutral-200\b/g, 'text-ink-2'],
  [/text-neutral-700 dark:text-neutral-300\b/g, 'text-ink-2'],
  [/text-neutral-600 dark:text-neutral-300\b/g, 'text-ink-2'],
  [/text-neutral-600 dark:text-neutral-400\b/g, 'text-ink-2'],
  [/text-neutral-500 dark:text-neutral-400\b/g, 'text-ink-3'],
  [/text-neutral-500 dark:text-neutral-300\b/g, 'text-ink-3'],
  [/text-neutral-400 dark:text-neutral-500\b/g, 'text-ink-4'],
  [/text-neutral-400 dark:text-neutral-600\b/g, 'text-ink-4'],
  // borders
  [/border-neutral-200\/80 dark:border-neutral-800\/80/g, 'border-hair'],
  [/border-neutral-100 dark:border-neutral-800\/80/g, 'border-hair'],
  [/border-neutral-100 dark:border-neutral-800\b/g, 'border-hair'],
  [/border-neutral-200 dark:border-neutral-800\b/g, 'border-hair'],
  [/border-neutral-200 dark:border-neutral-700\b/g, 'border-hairS'],
  [/border-neutral-300 dark:border-neutral-600\b/g, 'border-hairS'],
  [/border-neutral-300 dark:border-neutral-700\b/g, 'border-hairS'],
  // semantic: emerald→ok, amber/yellow→warn, red/rose→bad, sky/blue→info
  [/bg-emerald-50 dark:bg-emerald-950\/40/g, 'bg-ok-tint'],
  [/bg-amber-50 dark:bg-amber-950\/40/g, 'bg-warn-tint'],
  [/bg-red-50 dark:bg-red-950\/40/g, 'bg-bad-tint'],
  [/bg-sky-50 dark:bg-sky-950\/40/g, 'bg-info-tint'],
  [/bg-blue-50 dark:bg-blue-950\/40/g, 'bg-info-tint'],
  [/text-emerald-700 dark:text-emerald-300/g, 'text-ok-ink'],
  [/text-amber-700 dark:text-amber-300/g, 'text-warn-ink'],
  [/text-red-700 dark:text-red-300/g, 'text-bad-ink'],
  [/text-sky-700 dark:text-sky-300/g, 'text-info-ink'],
  [/text-blue-700 dark:text-blue-300/g, 'text-info-ink'],
  [/border-emerald-200\/60 dark:border-emerald-800\/40/g, 'border-ok/20'],
  [/border-amber-200\/60 dark:border-amber-800\/40/g, 'border-warn/20'],
  [/border-red-200\/60 dark:border-red-800\/40/g, 'border-bad/20'],
  [/border-sky-200\/60 dark:border-sky-800\/40/g, 'border-info/20'],
  [/border-blue-200\/60 dark:border-blue-800\/40/g, 'border-info/20'],
];

const singles = [
  [/\bbg-white\b(?!\/)/g, 'bg-card'],
  [/\bbg-neutral-50\b/g, 'bg-inset'],
  [/\bbg-neutral-100\b/g, 'bg-tile'],
  [/\bbg-neutral-200\b/g, 'bg-tiledeep'],
  [/\bbg-gray-50\b/g, 'bg-inset'],
  [/\bbg-gray-100\b/g, 'bg-tile'],
  [/\bbg-gray-200\b/g, 'bg-tiledeep'],
  [/\btext-neutral-900\b/g, 'text-ink'],
  [/\btext-neutral-800\b/g, 'text-ink'],
  [/\btext-neutral-700\b/g, 'text-ink-2'],
  [/\btext-neutral-600\b/g, 'text-ink-2'],
  [/\btext-neutral-500\b/g, 'text-ink-3'],
  [/\btext-neutral-400\b/g, 'text-ink-4'],
  [/\btext-neutral-300\b/g, 'text-ink-4'],
  [/\btext-gray-900\b/g, 'text-ink'],
  [/\btext-gray-800\b/g, 'text-ink'],
  [/\btext-gray-700\b/g, 'text-ink-2'],
  [/\btext-gray-600\b/g, 'text-ink-2'],
  [/\btext-gray-500\b/g, 'text-ink-3'],
  [/\btext-gray-400\b/g, 'text-ink-4'],
  [/\bborder-neutral-200\/80\b/g, 'border-hair'],
  [/\bborder-neutral-200\b/g, 'border-hair'],
  [/\bborder-neutral-100\b/g, 'border-hair'],
  [/\bborder-neutral-300\b/g, 'border-hairS'],
  [/\bborder-neutral-700\b/g, 'border-hairS'],
  [/\bborder-gray-200\b/g, 'border-hair'],
  [/\bborder-gray-100\b/g, 'border-hair'],
  [/\bborder-gray-300\b/g, 'border-hairS'],
  [/\bdivide-neutral-200\b/g, 'divide-hair'],
  [/\bdivide-neutral-100\b/g, 'divide-hair'],
  [/\bdivide-gray-200\b/g, 'divide-hair'],
  // semantic singles
  [/\bbg-emerald-50\b/g, 'bg-ok-tint'],
  [/\bbg-emerald-100\b/g, 'bg-ok-tint'],
  [/\bbg-emerald-500\b/g, 'bg-ok'],
  [/\bbg-emerald-600\b/g, 'bg-ok'],
  [/\btext-emerald-700\b/g, 'text-ok-ink'],
  [/\btext-emerald-600\b/g, 'text-ok-ink'],
  [/\btext-emerald-500\b/g, 'text-ok'],
  [/\bbg-amber-50\b/g, 'bg-warn-tint'],
  [/\bbg-amber-100\b/g, 'bg-warn-tint'],
  [/\bbg-amber-400\b/g, 'bg-warn'],
  [/\bbg-amber-500\b/g, 'bg-warn'],
  [/\btext-amber-700\b/g, 'text-warn-ink'],
  [/\btext-amber-600\b/g, 'text-warn-ink'],
  [/\btext-amber-500\b/g, 'text-warn'],
  [/\bbg-red-50\b/g, 'bg-bad-tint'],
  [/\bbg-red-100\b/g, 'bg-bad-tint'],
  [/\bbg-red-500\b/g, 'bg-bad'],
  [/\bbg-red-600\b/g, 'bg-bad'],
  [/\btext-red-700\b/g, 'text-bad-ink'],
  [/\btext-red-600\b/g, 'text-bad-ink'],
  [/\btext-red-500\b/g, 'text-bad'],
  [/\btext-sky-700\b/g, 'text-info-ink'],
  [/\btext-sky-600\b/g, 'text-info-ink'],
  [/\btext-sky-500\b/g, 'text-info'],
  [/\bbg-sky-500\b/g, 'bg-info'],
  [/\bbg-blue-500\b/g, 'bg-info'],
  [/\bbg-blue-600\b/g, 'bg-info'],
  [/\btext-blue-700\b/g, 'text-info-ink'],
  [/\btext-blue-600\b/g, 'text-info-ink'],
  [/\btext-blue-500\b/g, 'text-info'],
];

// Dark-only leftovers referencing neutral/gray ramp — redundant once tokens flip.
const leftovers = [
  /\bdark:(?:hover:|active:|focus:|group-hover:)?(?:bg|text|border|divide)-(?:neutral|gray)-\d+(?:\/\d+)?\b/g,
];

const toks = (s) => s.replace(/\/\d+$/, '');

function transform(inner) {
  let s = inner;
  for (const [re, to] of pairs) s = s.replace(re, to);
  for (const [re, to] of singles) s = s.replace(re, to);
  for (const re of leftovers) s = s.replace(re, '');
  // residual dark pair for semantic tokens (e.g. "bg-ok bg-ok-tint") — drop duplicated light dup
  s = s.replace(/\bbg-(ok|warn|bad|info)-tint\b(?=.*\bdark:bg-)/g, (m) => m);
  return s.replace(/ {2,}/g, ' ').trim();
}

let filesChanged = 0, total = 0;
for (const f of files) {
  let src = readFileSync(f, 'utf8');
  const before = src;
  src = src.replace(/className="([^"]*)"/g, (m, inner) => {
    const out = transform(inner);
    if (out !== inner) total++;
    return `className="${out}"`;
  });
  src = src.replace(/className=\{`([^`]*)`\}/g, (m, inner) => {
    const out = transform(inner);
    if (out !== inner) total++;
    return `className={\`${out}\`}`;
  });
  if (src !== before) { writeFileSync(f, src); filesChanged++; }
}
console.log(`tone sweep: ${total} className blocks in ${filesChanged} files`);

// residual report
try {
  const left = execSync("grep -roh 'neutral-[0-9]*\\|gray-[0-9]*' src --include='*.jsx' --include='*.js' | sort | uniq -c | sort -rn | head -12", { encoding: 'utf8' });
  console.log('residual (non-className or dynamic):\n' + left);
} catch { console.log('residual: none'); }
void toks;
