/**
 * Report-card metric tones.
 *
 * A component's colour encodes its KIND, never its value — the same rule the
 * shared grid uses (see components/data/tones.js), so attendance is ok on
 * the register, the grid and the printed sheet alike. The keys here are the
 * same semantic token names: passing anything else into MetricCell or
 * StatusCell falls through their registry to neutral and silently unpaints
 * the cell.
 *
 * Every class string is written out in full. Tailwind's scanner cannot see
 * names composed at runtime, so `bg-${x}` would silently render nothing.
 */

export const COMPONENT_TONES = {
  tests: 'lilac',
  assignments: 'info',
  attendance: 'ok',
  h5p: 'warn',
  participation: 'neutral',
};

const BAR = {
  lilac: 'bg-lilac',
  info: 'bg-info',
  ok: 'bg-ok',
  warn: 'bg-warn',
  neutral: 'bg-ink-4',
};

const INK = {
  lilac: 'text-lilac-ink',
  info: 'text-info-ink',
  ok: 'text-ok-ink',
  warn: 'text-warn-ink',
  neutral: 'text-ink-3',
};

const DOT = {
  lilac: 'bg-lilac',
  info: 'bg-info',
  ok: 'bg-ok',
  warn: 'bg-warn',
  neutral: 'bg-ink-4',
};

export function toneFor(componentKey) {
  return COMPONENT_TONES[componentKey] || 'neutral';
}

export function barClass(toneName) {
  return BAR[toneName] || 'bg-ink-4';
}

export function inkClass(toneName) {
  return INK[toneName] || 'text-ink-3';
}

export function dotClass(toneName) {
  return DOT[toneName] || 'bg-ink-4';
}

/**
 * Grade bands are teacher-authored, so the tone must follow the band's
 * threshold, not its letter. Anything under 40 reads as a fail.
 */
export function toneForGrade(grade, minPercent) {
  if (grade === null || grade === undefined) return 'neutral';
  const threshold = Number(minPercent);
  if (!Number.isFinite(threshold)) return 'neutral';
  if (threshold >= 80) return 'ok';
  if (threshold >= 60) return 'info';
  if (threshold >= 50) return 'warn';
  if (threshold >= 40) return 'warn';
  // A fail is a fail: the old code returned a fourth metric hue here, so a
  // student who failed a component saw the same calm colour as a distinction.
  return 'bad';
}

/** Percentage -> grade, mirroring the server's descending-band lookup. */
export function gradeFor(gradeBands, percentage) {
  const value = Number(percentage);
  if (!Number.isFinite(value) || !Array.isArray(gradeBands)) return null;
  const sorted = [...gradeBands].sort(
    (a, b) => Number(b.min_percent) - Number(a.min_percent)
  );
  const match = sorted.find((band) => value >= Number(band.min_percent));
  return match ? match.grade : null;
}

/** Trim a display number without inventing precision the data does not have. */
export function pctText(value, digits = 1) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return number.toFixed(digits);
}
