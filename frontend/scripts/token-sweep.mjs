#!/usr/bin/env node
/**
 * One-pass token-discipline sweep over the frontend JSX.
 *
 * The audit found ~1,900 arbitrary utility values and 144 raw palette classes
 * written into class strings across 44 pages and 76 components. Each one is a
 * place where the product's own scale was overridden by hand, which is why no
 * two panels read as the same density and why the dark theme misses whole
 * surfaces. This script rewrites the value, not the layout: every rule maps an
 * existing utility onto the token that already means the same thing.
 *
 * Run from frontend/: node scripts/token-sweep.mjs --dry
 */
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DRY = process.argv.includes('--dry');

// scripts/ -> frontend/
const FRONTEND = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (entry.isDirectory()) walk(path, found);
    else if (entry.name.endsWith('.jsx')) found.push(path);
  }
  return found;
}

const TYPE = {
  'text-[9px]': 'text-micro',
  'text-[9.5px]': 'text-micro',
  'text-[10px]': 'text-micro',
  'text-[10.5px]': 'text-micro',
  'text-[11px]': 'text-micro',
  'text-[11.5px]': 'text-micro',
  'text-[12px]': 'text-fine',
  'text-[12.5px]': 'text-fine',
  'text-[13px]': 'text-label-sm',
  'text-[14px]': 'text-body-sm',
  'text-[15px]': 'text-body-lg',
  'text-[16px]': 'text-h5',
  'text-[18px]': 'text-h4',
  'text-[20px]': 'text-h3',
  'text-[22px]': 'text-h2',
  'text-[24px]': 'text-h2',
  'text-[26px]': 'text-stat',
  'text-[28px]': 'text-stat',
  'text-[30px]': 'text-stat',
  'text-[32px]': 'text-page-title',
};

const RADIUS = {
  'rounded-sm': 'rounded-seg',
  'rounded-md': 'rounded-seg',
  'rounded-lg': 'rounded-ctrl',
  'rounded-xl': 'rounded-inner',
  'rounded-2xl': 'rounded-card',
  'rounded-3xl': 'rounded-modal',
  'rounded-[4px]': 'rounded-seg',
  'rounded-[5px]': 'rounded-seg',
  'rounded-[6px]': 'rounded-seg',
  'rounded-[8px]': 'rounded-chip',
  'rounded-[10px]': 'rounded-ctrl',
  'rounded-[12px]': 'rounded-inner',
  'rounded-[14px]': 'rounded-inner',
  'rounded-[16px]': 'rounded-inner',
  'rounded-[20px]': 'rounded-card',
  'rounded-[24px]': 'rounded-modal',
  'rounded-[28px]': 'rounded-slab',
};

const SHADOW = {
  'shadow-xs': 'shadow-e-card',
  'shadow-sm': 'shadow-e-card',
  'shadow': 'shadow-e-card',
  'shadow-md': 'shadow-e-pill',
  'shadow-lg': 'shadow-e-float',
  'shadow-xl': 'shadow-e-float',
  'shadow-2xl': 'shadow-e-slab',
};

const ZINDEX = {
  'z-[99]': 'z-toast',
  'z-[999]': 'z-toast',
  'z-[100]': 'z-toast',
  'fixed inset-0 z-50': 'fixed inset-0 z-modal',
  'z-50': 'z-popover',
  'z-40': 'z-drawer',
  'z-30': 'z-sticky',
  'z-20': 'z-sticky',
  'z-10': 'z-card-inner',
};

const TRACKING = {
  'tracking-[0.08em]': 'tracking-[0.12em]',
  'tracking-[0.1em]': 'tracking-[0.12em]',
  'tracking-[0.14em]': 'tracking-[0.12em]',
  'tracking-[0.16em]': 'tracking-[0.12em]',
};

const SEMANTIC = ['ok', 'warn', 'bad', 'info', 'lilac', 'lilac', 'lilac', 'lilac', 'info'];
const PALETTE = {
  emerald: 'ok',
  green: 'ok',
  teal: 'ok',
  lime: 'ok',
  amber: 'warn',
  yellow: 'warn',
  orange: 'warn',
  red: 'bad',
  rose: 'bad',
  sky: 'info',
  cyan: 'info',
  blue: 'info',
  violet: 'lilac',
  purple: 'lilac',
  fuchsia: 'lilac',
  pink: 'lilac',
  indigo: 'lilac',
};

/** shade → the role of the semantic token it belongs to. */
function paletteRules() {
  const rules = {};
  for (const [palette, tone] of Object.entries(PALETTE)) {
    for (const shade of ['50', '100']) {
      rules[`bg-${palette}-${shade}`] = `bg-${tone}-tint`;
      rules[`border-${palette}-${shade}`] = `border-${tone}-hair`;
    }
    for (const shade of ['200', '300']) {
      rules[`border-${palette}-${shade}`] = `border-${tone}-hair`;
      rules[`bg-${palette}-${shade}`] = `bg-${tone}-tint`;
      rules[`text-${palette}-${shade}`] = `text-${tone}`;
    }
    for (const shade of ['400', '500']) {
      rules[`text-${palette}-${shade}`] = `text-${tone}`;
      rules[`bg-${palette}-${shade}`] = `bg-${tone}`;
      rules[`border-${palette}-${shade}`] = `border-${tone}`;
    }
    for (const shade of ['600', '700', '800', '900']) {
      rules[`text-${palette}-${shade}`] = `text-${tone}-ink`;
      rules[`bg-${palette}-${shade}`] = `bg-${tone}`;
    }
  }
  return Object.fromEntries(Object.entries(rules).filter(([, v]) => v));
}

const NEUTRALS = {
  'bg-gray-50': 'bg-slab',
  'bg-gray-100': 'bg-inset',
  'bg-gray-200': 'bg-tile',
  'bg-gray-300': 'bg-tiledeep',
  'bg-gray-800': 'bg-acc',
  'bg-gray-900': 'bg-acc',
  'text-gray-400': 'text-ink-4',
  'text-gray-500': 'text-ink-3',
  'text-gray-600': 'text-ink-2',
  'text-gray-700': 'text-ink-2',
  'text-gray-800': 'text-ink',
  'text-gray-900': 'text-ink',
  'border-gray-200': 'border-hair',
  'border-gray-300': 'border-hairS',
  'divide-gray-200': 'divide-hair',
};

const MISC = {
  'accent-[var(--acc,#2B4162)]': 'accent-acc',
  'accent-[var(--acc)]': 'accent-acc',
  'accent-emerald-500': 'accent-acc',
  'accent-purple-500': 'accent-acc',
  'bg-black/50': 'bg-scrim',
  'bg-black/60': 'bg-scrim',
  'bg-black/70': 'bg-scrim',
  'max-w-[1600px]': 'max-w-7xl',
  'max-h-[90vh]': 'max-h-[90dvh]',
  'max-h-[85vh]': 'max-h-[85dvh]',
  'max-h-[80vh]': 'max-h-[80dvh]',
  'max-h-[70vh]': 'max-h-[70dvh]',
  'max-h-[60vh]': 'max-h-[60dvh]',
  'max-h-[600px]': 'max-h-[45dvh]',
  'h-[60vh]': 'h-[60dvh]',
  'h-[70vh]': 'h-[70dvh]',
};

const ALL = {
  ...TYPE,
  ...RADIUS,
  ...SHADOW,
  ...ZINDEX,
  ...TRACKING,
  ...paletteRules(),
  ...NEUTRALS,
  ...MISC,
};

/** Longest key first, so `text-[12.5px]` wins over `text-[12px]`. */
const KEYS = Object.keys(ALL).sort((a, b) => b.length - a.length);

const files = [`${FRONTEND}/src/pages`, `${FRONTEND}/src/components`].flatMap((dir) => walk(dir));

const counts = new Map();
let touched = 0;

for (const absolute of files) {
  let source = readFileSync(absolute, 'utf8');
  const before = source;

  for (const key of KEYS) {
    const pattern = new RegExp(`(?<![\\w.-])${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'g');
    source = source.replace(pattern, (match) => {
      counts.set(key, (counts.get(key) || 0) + 1);
      return ALL[match];
    });
  }

  if (source !== before) {
    touched += 1;
    if (!DRY) writeFileSync(absolute, source);
  }
}

const total = [...counts.values()].reduce((a, b) => a + b, 0);
console.log(`${DRY ? 'would rewrite' : 'rewrote'} ${total} utilities across ${touched} files`);
for (const [key, n] of [...counts].sort((a, b) => b[1] - a[1]).slice(0, 24)) {
  console.log(`  ${String(n).padStart(5)}  ${key} -> ${ALL[key]}`);
}
