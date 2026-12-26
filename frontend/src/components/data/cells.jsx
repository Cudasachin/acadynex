import { avatarTone, initials, tone } from './tones';

/**
 * Cells — the vocabulary of the grid.
 *
 * Each cell is deliberately quiet: one number, one bar, one dot. The colour
 * only says which KIND of metric it is, and the drawer carries the detail.
 */

/** Metric bar — a deeper track than the grid's default so the fill reads as
 *  a quantity rather than as a tinted rule. Purely decorative. */
function MetricBar({ value, max = 100, toneName = 'neutral', className = '' }) {
  const pct = Math.max(0, Math.min(100, max > 0 ? (Number(value) / max) * 100 : 0));
  const t = tone(toneName);
  return (
    <span
      className={`block h-1.5 w-full rounded-full bg-tiledeep overflow-hidden ${className}`}
      aria-hidden="true"
    >
      <span className={`block h-full rounded-full ${t.bar}`} style={{ width: `${pct}%` }} />
    </span>
  );
}

function formatMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0) return null;
  return `₹${Math.round(n).toLocaleString('en-IN')}`;
}

/** Identity — avatar + name + one secondary line. Always the leading column. */
export function IdentityCell({ name, secondary, seed, badge, compact = false }) {
  return (
    <div className="flex items-center gap-3 min-w-0">
      <span
        className={`shrink-0 rounded-full flex items-center justify-center font-semibold tracking-wide ring-1 ring-hair shadow-card-inner-hl ${avatarTone(
          seed || name
        )} ${compact ? 'w-7 h-7 text-micro' : 'w-9 h-9 text-micro'}`}
        aria-hidden="true"
      >
        {initials(name)}
      </span>
      <div className="min-w-0">
        <div className="flex items-center gap-2 min-w-0">
          <p className="text-label-sm font-semibold text-ink truncate">{name}</p>
          {badge}
        </div>
        {secondary && (
          <p className="text-micro text-ink-4 truncate">{secondary}</p>
        )}
      </div>
    </div>
  );
}

/** Status — a dot and a word. No filled pill: a grid of pills reads as noise. */
export function StatusCell({ label, toneName = 'neutral', className = '' }) {
  const t = tone(toneName);
  return (
    <span className={`inline-flex items-center gap-1.5 text-fine font-medium text-ink-2 ${className}`}>
      <span className={`w-1.5 h-1.5 rounded-full ${t.dot}`} aria-hidden="true" />
      {label}
    </span>
  );
}

/**
 * Metric — number, optional bar, optional delta. `value` may be null, which
 * renders an em dash rather than a misleading zero.
 */
export function MetricCell({
  value,
  unit = '',
  percent = false,
  bar = false,
  toneName = 'neutral',
  hint,
  delta,
  invertDelta = false,
}) {
  const hasValue = value !== null && value !== undefined && Number.isFinite(Number(value));
  const display = hasValue ? Math.round(Number(value) * 10) / 10 : null;

  return (
    <div className="min-w-0">
      <div className="flex items-baseline gap-1">
        <span className={`text-label-sm font-semibold tabular-nums ${hasValue ? 'text-ink' : 'text-ink-4'}`}>
          {hasValue ? display.toLocaleString('en-IN') : '—'}
        </span>
        {hasValue && unit && <span className="text-micro text-ink-4">{unit}</span>}
        {hasValue && delta !== undefined && delta !== null && (
          <span className={`ml-1 text-micro font-mono ${Number(delta) > 0 ? (invertDelta ? 'text-bad-ink' : 'text-ok-ink') : 'text-ink-4'}`}>
            {Number(delta) > 0 ? '▲' : '▼'}{Math.abs(Number(delta))}
          </span>
        )}
      </div>
      {bar && hasValue && (
        <MetricBar value={display} max={100} toneName={toneName} className="mt-1.5 w-16" />
      )}
      {!bar && hint && <p className="text-micro text-ink-4 truncate">{hint}</p>}
      {hasValue && percent && percent !== '%' && hint && (
        <p className="text-micro text-ink-4 truncate">{hint}</p>
      )}
    </div>
  );
}

export function MoneyCell({ value, outstanding = false }) {
  const text = formatMoney(value);
  if (!text) return <span className="text-label-sm text-ink-4">—</span>;
  return (
    <span className={`text-label-sm font-semibold tabular-nums ${outstanding ? 'text-warn-ink' : 'text-ink'}`}>
      {text}
    </span>
  );
}

/** Relative date: "2d ago" with the exact date on hover. */
export function DateCell({ value, empty = '—' }) {
  if (!value) return <span className="text-fine text-ink-4">{empty}</span>;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return <span className="text-fine text-ink-4">{empty}</span>;
  // Intentionally reads the clock: the label is defined as "relative to now"
  // and is recomputed whenever the grid re-renders (data, sort, page). A
  // frozen mount-time `now` would let "2m ago" sit stale for hours. This is a
  // client-only SPA, so there is no hydration mismatch to worry about — the
  // only cost is that React Compiler cannot memoise this leaf cell.
  // eslint-disable-next-line react-hooks/purity
  const diff = Date.now() - d.getTime();
  const mins = Math.round(diff / 60000);
  let label;
  if (mins < 1) label = 'just now';
  else if (mins < 60) label = `${mins}m ago`;
  else if (mins < 1440) label = `${Math.round(mins / 60)}h ago`;
  else if (mins < 43200) label = `${Math.round(mins / 1440)}d ago`;
  else label = d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
  return (
    <span className="text-fine text-ink-3" title={d.toLocaleString('en-IN')}>
      {label}
    </span>
  );
}

/** Date + time, for a scheduled class. */
export function ScheduleCell({ value }) {
  if (!value) return <span className="text-fine text-ink-4">Not scheduled</span>;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return <span className="text-fine text-ink-4">—</span>;
  return (
    <div>
      <p className="text-fine font-medium text-ink">
        {d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}
      </p>
      <p className="text-micro text-ink-4">
        {d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}
      </p>
    </div>
  );
}
