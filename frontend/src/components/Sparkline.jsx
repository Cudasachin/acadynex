import { useMemo } from 'react';

const STRINGS = {
  empty: 'No trend data yet',
};

function toNumber(point) {
  if (typeof point === 'number') return point;
  if (point && typeof point.value !== 'undefined') return Number(point.value);
  return Number(point);
}

/**
 * Sparkline — hand-rolled SVG polyline, no chart dependency.
 * Accepts numbers or { bucket, value } points (analytics overview shape).
 */
export default function Sparkline({
  data = [],
  width = 120,
  height = 32,
  stroke = 'currentColor',
  strokeWidth = 1.5,
  className = '',
}) {
  const values = useMemo(
    () => (Array.isArray(data) ? data.map(toNumber).filter(Number.isFinite) : []),
    [data],
  );

  const points = useMemo(() => {
    if (values.length === 0) return '';
    if (values.length === 1) return `0,${height / 2} ${width},${height / 2}`;
    const min = Math.min(...values);
    const span = Math.max(...values) - min || 1;
    return values
      .map((v, i) => {
        const x = (i / (values.length - 1)) * width;
        const y = height - 2 - ((v - min) / span) * (height - 4);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');
  }, [values, width, height]);

  if (values.length === 0) {
    return (
      <span role="img" aria-label={STRINGS.empty} className={`text-micro text-ink-4 ${className}`.trim()}>
        {STRINGS.empty}
      </span>
    );
  }
  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`Trend: ${values[0]} to ${values[values.length - 1]}`}
      className={className}
    >
      <polyline points={points} fill="none" stroke={stroke} strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}
