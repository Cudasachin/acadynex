/**
 * Metric tones.
 *
 * A metric's colour encodes its CATEGORY, not its value, so the eye can learn
 * the grid: attendance is always ok, money always accent, credits always
 * info, assessments always lilac. Status (pass/fail, active/locked) keeps the
 * ok/warn/bad meanings — the two systems never borrow from each other.
 *
 * The keys are the semantic TOKEN names now. They used to be `mint`, `sky`
 * and `amber` — a second vocabulary for the same four colours, spoken by no
 * other file in the product: Badge said `success`, Button said `danger`,
 * StatBand said `bad` and this file said `mint`. One name per colour.
 *
 * Every class here is written out literally (never composed at runtime) so
 * Tailwind's scanner can see it, and it resolves through a token, so the tones
 * follow the theme.
 */
const TONES = {
  ok: {
    tint: 'bg-ok-tint',
    ink: 'text-ok-ink',
    bar: 'bg-ok',
    dot: 'bg-ok',
    stroke: 'stroke-ok',
    fill: 'fill-ok',
    ring: 'ring-ok/25',
    badge: 'ok',
  },
  info: {
    tint: 'bg-info-tint',
    ink: 'text-info-ink',
    bar: 'bg-info',
    dot: 'bg-info',
    stroke: 'stroke-info',
    fill: 'fill-info',
    ring: 'ring-info/25',
    badge: 'info',
  },
  warn: {
    tint: 'bg-warn-tint',
    ink: 'text-warn-ink',
    bar: 'bg-warn',
    dot: 'bg-warn',
    stroke: 'stroke-warn',
    fill: 'fill-warn',
    ring: 'ring-warn/25',
    badge: 'warn',
  },
  bad: {
    tint: 'bg-bad-tint',
    ink: 'text-bad-ink',
    bar: 'bg-bad',
    dot: 'bg-bad',
    stroke: 'stroke-bad',
    fill: 'fill-bad',
    ring: 'ring-bad/25',
    badge: 'bad',
  },
  lilac: {
    tint: 'bg-lilac-tint',
    ink: 'text-lilac-ink',
    bar: 'bg-lilac',
    dot: 'bg-lilac',
    stroke: 'stroke-lilac',
    fill: 'fill-lilac',
    ring: 'ring-lilac/25',
    badge: 'lilac',
  },
  accent: {
    tint: 'bg-acc-tint',
    ink: 'text-acc-ink',
    bar: 'bg-acc',
    dot: 'bg-acc',
    stroke: 'stroke-acc',
    fill: 'fill-acc',
    ring: 'ring-acc/25',
    badge: 'accent',
  },
  neutral: {
    tint: 'bg-inset',
    ink: 'text-ink-3',
    bar: 'bg-ink-4',
    dot: 'bg-ink-4',
    stroke: 'stroke-ink-4',
    fill: 'fill-ink-4',
    ring: 'ring-hair',
    badge: 'neutral',
  },
};

export function tone(name) {
  return TONES[name] || TONES.neutral;
}

/** Threshold helpers so a value's colour is decided in one place. */
export function toneForPercent(value, { good = 75, warn = 50 } = {}) {
  if (value === null || value === undefined || value === '' || Number.isNaN(Number(value))) {
    return 'neutral';
  }
  const n = Number(value);
  // Both of the bottom two branches used to return 'amber', so a cohort at
  // 12% attendance was painted exactly like one at 55% — the colour carried
  // no information at all below the good line.
  if (n >= good) return 'ok';
  if (n >= warn) return 'warn';
  return 'bad';
}

export function toneForMoney(value) {
  return (Number(value) || 0) > 0 ? 'accent' : 'neutral';
}

/** Deterministic pastel for an avatar, so a person keeps the same colour. */
const AVATAR_TONES = [
  'bg-info-tint text-info-ink',
  'bg-ok-tint text-ok-ink',
  'bg-lilac-tint text-lilac-ink',
  'bg-warn-tint text-warn-ink',
  'bg-inset text-ink-2',
];

export function avatarTone(seed = '') {
  let hash = 0;
  const s = String(seed);
  for (let i = 0; i < s.length; i += 1) hash = (hash * 31 + s.charCodeAt(i)) % 997;
  return AVATAR_TONES[hash % AVATAR_TONES.length];
}

export function initials(name = '') {
  const parts = String(name).trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '—';
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
}
