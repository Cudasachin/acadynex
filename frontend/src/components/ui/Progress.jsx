/**
 * Progress — C13. The one bar, with the arithmetic guarded.
 *
 * 19 files drew their own: a `bg-tile` track with a `div` whose width came
 * from `style={{ width: `${n}%` }}`, and nothing checked what `n` was. A
 * missing `ttl_seconds`, a `completed / 0` cohort or a backend field that
 * arrives as a string all produce `NaN%`, and a `NaN%` width is an invalid
 * declaration — the fill silently keeps its previous width or collapses. So
 * the clamp lives here, and a caller that has no number to show gets the
 * indeterminate rule rather than a bar that lies about being empty.
 */
const TONE_BAR = {
  ok: 'bg-ok',
  warn: 'bg-warn',
  bad: 'bg-bad',
  info: 'bg-info',
  lilac: 'bg-lilac',
  accent: 'bg-acc',
  neutral: 'bg-ink-4',
};

const SIZE = {
  xs: 'h-1',
  sm: 'h-2',
  md: 'h-2.5',
  lg: 'h-4',
};

export default function Progress({
  // No default for `value`. A bar with nothing to show must not render 0%:
  // "0 of 100" and "we have no number" are different statements, and a caller
  // that passes `undefined` because the field is missing was being answered
  // with an empty bar that looked like a real, measured zero.
  value,
  max = 100,
  tone = 'accent',
  size = 'sm',
  hatch = false,
  label,
  current,
  total,
  showValue = false,
  formatValue,
  indeterminate = false,
  className = '',
  ...props
}) {
  const numeric = Number(value);
  const limit = Number(max);
  const safe =
    indeterminate || !Number.isFinite(numeric) || !Number.isFinite(limit) || limit <= 0
      ? null
      : Math.min(100, Math.max(0, (numeric / limit) * 100));

  const barClass = TONE_BAR[tone] || TONE_BAR.accent;
  const pctText =
    formatValue?.(safe) ?? (safe === null ? '—' : `${Math.round(safe)}%`);

  return (
    <div className={`min-w-0 ${className}`}>
      {(label || showValue) && (
        <div className="mb-1.5 flex items-baseline justify-between gap-3">
          {label && <span className="min-w-0 truncate text-fine text-ink-3">{label}</span>}
          {showValue && (
            <span className="shrink-0 text-fine font-semibold tabular-nums text-ink">
              {current ?? pctText}
              {total != null && (
                <span className="font-normal text-ink-4"> / {total}</span>
              )}
            </span>
          )}
        </div>
      )}

      <div
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={Math.max(1, Number(max) || 100)}
        aria-valuenow={safe === null ? undefined : Math.round(numeric)}
        aria-valuetext={safe === null ? undefined : pctText}
        aria-label={typeof label === 'string' ? label : undefined}
        className={`w-full overflow-hidden rounded-full bg-tiledeep ${SIZE[size] || SIZE.sm}`}
        {...props}
      >
        <div
          className={`h-full rounded-full transition-[width] duration-240 ease-soft ${barClass} ${
            hatch
              ? '[background-image:repeating-linear-gradient(45deg,rgba(255,255,255,.35)_0_4px,transparent_4px_8px)]'
              : ''
          } ${indeterminate ? 'w-2/5 animate-pulse' : ''}`}
          style={indeterminate ? undefined : { width: `${safe ?? 0}%` }}
        />
      </div>
    </div>
  );
}
