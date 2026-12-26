import { tone } from './tones';

/**
 * Sparkline — a hand-drawn SVG trend line. No charting dependency.
 *
 * The line is decorative (aria-hidden); the parent always renders the label
 * and the numbers, so a screen reader gets the value rather than a picture.
 */
export function Sparkline({
  points = [],
  width = 96,
  height = 26,
  toneName = 'ok',
  className = '',
}) {
  const values = points
    .map((p) => (p && typeof p === 'object' ? p.value : p))
    .map((v) => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v)));

  const known = values.filter((v) => v !== null);
  // One point cannot make a line — draw it as a dot so a single week of
  // history still reads as data rather than as a rendering bug.
  if (known.length === 1) {
    const i = values.indexOf(known[0]);
    const x = values.length > 1 ? i * (width / (values.length - 1)) : width / 2;
    return (
      <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} className={className} aria-hidden="true" focusable="false">
        <circle cx={x} cy={height / 2} r="3" className={tone(toneName).fill} />
      </svg>
    );
  }
  if (known.length === 0) {
    return (
      <span className={`inline-block rounded bg-inset ${className}`} style={{ width, height }} aria-hidden="true" />
    );
  }

  const min = Math.min(...known);
  const max = Math.max(...known);
  const span = max - min || 1;
  const stepX = values.length > 1 ? width / (values.length - 1) : width;

  // A missing week breaks the line rather than being drawn through zero.
  const segments = [];
  let current = [];
  values.forEach((v, i) => {
    if (v === null) {
      if (current.length > 1) segments.push(current);
      current = [];
      return;
    }
    const x = i * stepX;
    const y = height - 2 - ((v - min) / span) * (height - 4);
    current.push(`${x.toFixed(1)},${y.toFixed(1)}`);
  });
  if (current.length > 1) segments.push(current);

  const t = tone(toneName);

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={className}
      aria-hidden="true"
      focusable="false"
    >
      {segments.map((seg, i) => (
        <polyline
          key={i}
          points={seg.join(' ')}
          fill="none"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          className={t.stroke}
        />
      ))}
    </svg>
  );
}

/** MiniBar — a 3px progress track used inside grid cells. */
export function MiniBar({ value = 0, max = 100, toneName = 'ok', className = '' }) {
  const pct = Math.max(0, Math.min(100, max > 0 ? (Number(value) / max) * 100 : 0));
  const t = tone(toneName);
  return (
    <span className={`block h-1 w-full rounded-full bg-inset overflow-hidden ${className}`} aria-hidden="true">
      <span className={`block h-full rounded-full ${t.bar}`} style={{ width: `${pct}%` }} />
    </span>
  );
}

/** TrendPill — a delta with direction, e.g. "+4" for an improving metric. */
export function TrendPill({ value, unit = '', invert = false, className = '' }) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) {
    return <span className={`text-micro text-ink-4 ${className}`}>—</span>;
  }
  const n = Number(value);
  if (Math.abs(n) < 0.05) {
    return <span className={`text-micro font-mono text-ink-4 ${className}`}>±0{unit}</span>;
  }
  const positive = invert ? n < 0 : n > 0;
  return (
    <span
      className={`inline-flex items-center gap-0.5 text-micro font-mono font-semibold ${
        positive ? 'text-ok-ink' : 'text-bad-ink'
      } ${className}`}
    >
      <span aria-hidden="true">{n > 0 ? '▲' : '▼'}</span>
      {Math.abs(n)}{unit}
    </span>
  );
}
