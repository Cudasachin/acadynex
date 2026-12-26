#!/usr/bin/env node
/**
 * Badge / Button / StatBand variant vocabulary sweep.
 *
 * Badge's variants were renamed to the semantic token names (ok/warn/bad/info/
 * lilac/neutral/accent) so that one colour has one name across the product.
 * That makes every call site that still says `variant="success"` render the
 * neutral fallback — a silent colour regression, which is precisely the class
 * of bug this file exists to avoid. So the call sites are moved over here,
 * scoped to the element they belong to: `<Button variant="danger">` is correct
 * and stays, `<Badge variant="danger">` becomes `<Badge variant="bad">`.
 *
 * Run: node scripts/variant-sweep.mjs [--dry]
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DRY = process.argv.includes('--dry');
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src');

const BADGE = {
  default: 'neutral',
  primary: 'accent',
  success: 'ok',
  warning: 'warn',
  danger: 'bad',
  info: 'info',
};

/** `variant="amber"` on a Button is the warn tone under a colour name. */
const BUTTON = { amber: 'warn' };

/** StatBand already used token-ish names; `acc` was the odd one out. */
const STATBAND = { acc: 'accent' };

/** Metric tone keys renamed in data/tones.js. */
const TONE_WORDS = { mint: 'ok', sky: 'info', amber: 'warn' };

function walk(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) walk(path, found);
    else if (entry.name.endsWith('.jsx') || entry.name.endsWith('.js')) found.push(path);
  }
  return found;
}

/**
 * Yield the [start, end) span of every `<Name ...>` opening tag, walking past
 * braces and quotes so a `>` inside an expression does not end the tag early.
 */
function* openTags(source, name) {
  const needle = `<${name}`;
  let from = 0;
  for (;;) {
    const start = source.indexOf(needle, from);
    if (start < 0) return;
    const next = source[start + needle.length];
    if (!/[\s/>]/.test(next ?? ' ')) {
      from = start + needle.length;
      continue;
    }
    let i = start + needle.length;
    let depth = 0;
    let quote = null;
    for (; i < source.length; i += 1) {
      const ch = source[i];
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === '`') quote = ch;
      else if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      else if (ch === '>' && depth === 0) break;
    }
    yield [start, i + 1];
    from = i + 1;
  }
}

/**
 * Rewrite only the words that name a variant *inside* the attribute they
 * belong to. A global `'default'` → `'neutral'` would also reach
 * `useState('default')` and half a dozen unrelated fallbacks.
 */
function applyMap(source, map) {
  let out = source;
  for (const [from, to] of Object.entries(map)) {
    if (from === to) continue;
    out = out
      .replace(new RegExp(`variant="${from}"`, 'g'), `variant="${to}"`)
      .replace(new RegExp(`variant="${from}(?=[^"]*")`, 'g'), `variant="${to}`)
      .replace(new RegExp(`'${from}'`, 'g'), `'${to}'`)
      .replace(new RegExp(`"${from}"`, 'g'), `"${to}"`);
  }
  return out;
}

/**
 * Metric tone words. Scoped line by line to lines that already talk about a
 * tone, which covers `tone: 'mint'`, `tone={x ? 'mint' : 'amber'}` and
 * `tone="sky"` without reaching into unrelated `'amber'` strings elsewhere.
 */
function applyToneWords(source) {
  const words = { mint: 'ok', sky: 'info', amber: 'warn' };
  let changed = 0;
  const out = source
    .split('\n')
    .map((line) => {
      if (!/\btone\b|\bTone\b/.test(line)) return line;
      let next = line;
      for (const [from, to] of Object.entries(words)) {
        next = next.replace(new RegExp(`(['"])${from}\\1`, 'g'), `$1${to}$1`);
      }
      if (next !== line) changed += 1;
      return next;
    })
    .join('\n');
  return [out, changed];
}

const counts = new Map();
let touched = 0;

for (const file of walk(SRC)) {
  const original = readFileSync(file, 'utf8');
  let source = original;

  // Scope each element's own opening tag, so a Button's `danger` is never
  // mistaken for a Badge's.
  const plan = [
    ['Badge', BADGE],
    ['Button', BUTTON],
    ['StatBand', STATBAND],
  ];
  for (const [tag, map] of plan) {
    const spans = [...openTags(source, tag)];
    if (!spans.length) continue;
    let shift = 0;
    for (const [start, end] of spans) {
      const slice = source.slice(start + shift, end + shift);
      const rewritten = applyMap(slice, map);
      if (rewritten !== slice) {
        counts.set(tag, (counts.get(tag) || 0) + 1);
        source =
          source.slice(0, start + shift) + rewritten + source.slice(end + shift);
        shift += rewritten.length - slice.length;
      }
    }
  }

  const [withTones, toneChanges] = applyToneWords(source);
  if (toneChanges) counts.set('tone', (counts.get('tone') || 0) + toneChanges);
  source = withTones;

  if (source !== original && !DRY) writeFileSync(file, source);
  if (source !== original) touched += 1;
}

console.log(
  `${DRY ? 'would rewrite' : 'rewrote'} ${[...counts].map(([k, v]) => `${k}:${v}`).join(' ')} across ${touched} files`,
);
