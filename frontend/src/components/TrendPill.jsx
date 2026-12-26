import { Minus, TrendingDown, TrendingUp } from 'lucide-react';

const STRINGS = {
  up: 'Up',
  down: 'Down',
  flat: 'No change',
  unavailable: 'Not available',
};

/**
 * TrendPill — a signed delta rendered as an up/down/flat pill.
 * `value` is a signed number (e.g. +4.2). `invert` flips good/bad
 * (for metrics where down is good, like churn). Null renders neutral.
 */
export default function TrendPill({ value, suffix = '%', invert = false, className = '' }) {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded-full border border-hair bg-inset px-2 py-0.5 text-micro font-medium text-ink-4 ${className}`.trim()}
      >
        <Minus className="h-3 w-3" aria-hidden="true" />
        {STRINGS.unavailable}
      </span>
    );
  }
  const n = Number(value);
  const flat = n === 0;
  const up = n > 0;
  const good = flat ? null : invert ? !up : up;
  const tone = good === null ? 'text-ink-3' : good ? 'text-ok-ink' : 'text-bad-ink';
  const Icon = flat ? Minus : up ? TrendingUp : TrendingDown;
  const label = flat ? STRINGS.flat : up ? STRINGS.up : STRINGS.down;
  const text = `${up ? '+' : ''}${n.toLocaleString('en-IN', { maximumFractionDigits: 1 })}${suffix}`;
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border border-hair bg-inset px-2 py-0.5 text-micro font-semibold tabular-nums ${tone} ${className}`.trim()}
      aria-label={`${label} ${text}`}
    >
      <Icon className="h-3 w-3" aria-hidden="true" />
      {text}
    </span>
  );
}
