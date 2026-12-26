import { useState, useId } from 'react';

const TONE_FILL_CLASS = {
  acc: 'bg-acc',
  ok: 'bg-ok',
  warn: 'bg-warn',
  bad: 'bg-bad',
  lime: 'bg-ok',
};

const TONE_STROKE_VAR = {
  acc: 'var(--acc)',
  ok: '#12B76A',
  warn: '#F79009',
  bad: '#F04438',
  lime: '#7CB342',
};

/**
 * C14 · SlotBarChart — Soft Precision v3.0 slot-bar visualization.
 * Full-height rounded slots (`bg-tiledeep rounded-inner`) with bottom-anchored
 * bars (`rounded-inner`), head percentage/value readout, and pill x-labels.
 */
export function SlotBarChart({
  data = [],
  maxValue,
  height = 210,
  unit = '',
  showPercent = true,
  className = '',
}) {
  const [hoveredIdx, setHoveredIdx] = useState(null);

  if (!data || data.length === 0) {
    return (
      <div className="py-10 text-center text-xs text-ink-4 font-mono">
        No slot bar series data available
      </div>
    );
  }

  const computedMax =
    maxValue ||
    Math.max(
      1,
      ...data.map((d) => Number(d.max || d.value || 0))
    );

  return (
    <div className={`w-full overflow-x-auto pb-1 ${className}`}>
      <div className="flex items-end justify-between gap-3 min-w-max px-1">
        {data.map((item, idx) => {
          const val = Number(item.value || 0);
          const itemMax = Number(item.max || computedMax || 1);
          const pct =
            item.pct !== undefined
              ? Math.round(Number(item.pct))
              : Math.min(100, Math.max(0, Math.round((val / itemMax) * 100)));
          const barHeightPct = Math.max(8, Math.min(100, pct));
          const toneKey =
            item.tone ||
            (pct >= 75 ? 'acc' : pct >= 45 ? 'ok' : pct >= 25 ? 'warn' : 'bad');
          const fillClass = TONE_FILL_CLASS[toneKey] || TONE_FILL_CLASS.acc;
          const isHovered = hoveredIdx === idx;

          return (
            <div
              key={item.label || idx}
              onMouseEnter={() => setHoveredIdx(idx)}
              onMouseLeave={() => setHoveredIdx(null)}
              // §9 chart grow, stage by stage: a 20ms stagger down the
              // series. Opacity only, never geometry — the bars paint at
              // their final heights on the first frame and only fade in, so
              // the chart never shifts the page while it "arrives".
              style={{ animationDelay: `${idx * 20}ms` }}
              className="flex flex-col items-center gap-2 group relative motion-safe:animate-[fadeIn_240ms_var(--ease-soft)]"
            >
              {/* Hover Black Tooltip (C24) */}
              {isHovered && (
                <div className="absolute -top-8 z-sticky px-2.5 py-1 rounded-ctrl bg-ink text-card font-mono text-micro tabular-nums whitespace-nowrap shadow-e-pill pointer-events-none">
                  {item.label}: {val.toLocaleString('en-IN')}
                  {unit} ({pct}%)
                </div>
              )}

              {/* Slot Track */}
              <div
                style={{ height: `${height}px` }}
                className={`w-14 sm:w-16 rounded-inner bg-tiledeep p-1.5 flex flex-col justify-between items-center border transition-all duration-160 ${
                  isHovered ? 'border-hairS shadow-e-card' : 'border-transparent'
                }`}
              >
                {/* Head readout */}
                <span className="text-micro font-semibold font-mono tabular-nums text-ink pt-1">
                  {showPercent ? `${pct}%` : `${val}${unit}`}
                </span>

                {/* Bottom-anchored bar */}
                <div className="w-full flex-1 flex items-end pt-2">
                  <div
                    style={{ height: `${barHeightPct}%` }}
                    className={`w-full rounded-inner transition-all duration-240 ease-soft ${fillClass}`}
                  />
                </div>
              </div>

              {/* Pill X-Axis Label */}
              <span className="h-6 px-2.5 rounded-full bg-inset border border-hair text-micro font-mono text-ink-3 inline-flex items-center justify-center">
                {item.label}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * C16 · HalfDonutGauge — 5-segment arched half-donut gauge with rounded caps
 * and central tabular display readout.
 */
export function HalfDonutGauge({
  value = 75,
  label = '75%',
  caption = 'Of target achieved',
  segments = 5,
  tone = 'acc',
  size = 168,
  legend = [],
  className = '',
}) {
  const clamped = Math.max(0, Math.min(100, Number(value) || 0));
  const totalSegments = Math.max(3, Math.min(8, Number(segments) || 5));
  const filledSegments = Math.round((clamped / 100) * totalSegments);

  const strokeWidth = 20;
  const radius = (size - strokeWidth) / 2;
  const cx = size / 2;
  const cy = size / 2 + 6;

  // Semi-circle from 180deg (left) to 0deg (right)
  const gapDeg = 6;
  const totalSpan = 180;
  const segSpan = (totalSpan - gapDeg * (totalSegments - 1)) / totalSegments;

  const polarToCartesian = (centerX, centerY, r, angleInDegrees) => {
    const angleInRadians = ((angleInDegrees - 180) * Math.PI) / 180.0;
    return {
      x: centerX + r * Math.cos(angleInRadians),
      y: centerY + r * Math.sin(angleInRadians),
    };
  };

  const describeArc = (x, y, r, startAngle, endAngle) => {
    const start = polarToCartesian(x, y, r, startAngle);
    const end = polarToCartesian(x, y, r, endAngle);
    const largeArcFlag = endAngle - startAngle <= 180 ? '0' : '1';
    return [
      'M',
      start.x.toFixed(2),
      start.y.toFixed(2),
      'A',
      r,
      r,
      0,
      largeArcFlag,
      1,
      end.x.toFixed(2),
      end.y.toFixed(2),
    ].join(' ');
  };

  const activeColor = TONE_STROKE_VAR[tone] || TONE_STROKE_VAR.acc;

  return (
    <div className={`flex flex-col items-center ${className}`}>
      <div className="relative" style={{ width: size, height: Math.round(size * 0.62) }}>
        <svg
          width={size}
          height={Math.round(size * 0.62)}
          viewBox={`0 0 ${size} ${Math.round(size * 0.62)}`}
          className="overflow-visible"
        >
          {Array.from({ length: totalSegments }, (_, i) => {
            const startDeg = i * (segSpan + gapDeg);
            const endDeg = startDeg + segSpan;
            const isFilled = i < filledSegments;
            const opacity = isFilled
              ? 0.55 + ((i + 1) / totalSegments) * 0.45
              : 1;

            return (
              <path
                key={i}
                d={describeArc(cx, cy, radius, startDeg, endDeg)}
                fill="none"
                stroke={isFilled ? activeColor : 'var(--tiledeep)'}
                strokeOpacity={opacity}
                strokeWidth={strokeWidth}
                strokeLinecap="round"
              />
            );
          })}
        </svg>

        {/* Center Readout */}
        <div className="absolute inset-x-0 bottom-0 text-center">
          <p className="text-stat font-bold font-display text-ink tabular-nums leading-none">
            {label ?? `${clamped}%`}
          </p>
          {caption && (
            <p className="text-fine text-ink-3 mt-1 truncate px-2">
              {caption}
            </p>
          )}
        </div>
      </div>

      {legend.length > 0 && (
        <div className="flex flex-wrap items-center justify-center gap-4 mt-3">
          {legend.map((item, idx) => (
            <div key={idx} className="flex items-center gap-1.5 text-xs text-ink-2">
              <span
                className="w-2 h-2 rounded-full shrink-0"
                style={{ backgroundColor: item.color || activeColor }}
              />
              <span>{item.label}</span>
              {item.value !== undefined && (
                <span className="font-mono font-semibold text-ink tabular-nums">
                  {item.value}
                </span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * C20 · AreaLineChart — Smooth SVG area + line chart with optional dashed
 * comparison series, horizontal hairline grid, and hover crosshair tooltip.
 */
export function AreaLineChart({
  data = [],
  height = 180,
  prefix = '',
  unit = '',
  tone = 'acc',
  className = '',
}) {
  const gradId = useId();
  const [hoverIdx, setHoverIdx] = useState(null);

  if (!data || data.length === 0) {
    return (
      <div className="py-10 text-center text-xs text-ink-4 font-mono">
        No time-series data available
      </div>
    );
  }

  const width = 560;
  const padX = 24;
  const padTop = 20;
  const padBot = 28;
  const plotW = width - padX * 2;
  const plotH = height - padTop - padBot;

  const allValues = data.flatMap((d) =>
    [Number(d.value || 0), d.compare !== undefined ? Number(d.compare) : null].filter(
      (v) => v !== null && Number.isFinite(v)
    )
  );
  const maxVal = Math.max(1, ...allValues);
  const minVal = Math.min(0, ...allValues);
  const span = Math.max(1, maxVal - minVal);

  const getX = (i) =>
    data.length === 1 ? width / 2 : padX + (i / (data.length - 1)) * plotW;
  const getY = (val) =>
    padTop + plotH - ((Number(val || 0) - minVal) / span) * plotH;

  const points = data.map((d, i) => ({
    x: getX(i),
    y: getY(d.value),
    compareY: d.compare !== undefined ? getY(d.compare) : null,
    raw: d,
  }));

  const linePath = points
    .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`)
    .join(' ');

  const areaPath = `${linePath} L ${points[points.length - 1].x.toFixed(1)} ${(
    padTop + plotH
  ).toFixed(1)} L ${points[0].x.toFixed(1)} ${(padTop + plotH).toFixed(1)} Z`;

  const hasCompare = points.some((p) => p.compareY !== null);
  const comparePath = hasCompare
    ? points
        .filter((p) => p.compareY !== null)
        .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.compareY.toFixed(1)}`)
        .join(' ')
    : '';

  const strokeColor = TONE_STROKE_VAR[tone] || TONE_STROKE_VAR.acc;

  return (
    <div className={`w-full ${className}`}>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full h-auto overflow-visible"
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={strokeColor} stopOpacity="0.18" />
            <stop offset="100%" stopColor={strokeColor} stopOpacity="0.0" />
          </linearGradient>
        </defs>

        {/* Horizontal hairline grid */}
        {[0, 0.5, 1].map((step, i) => {
          const y = padTop + step * plotH;
          return (
            <line
              key={i}
              x1={padX}
              y1={y}
              x2={width - padX}
              y2={y}
              stroke="var(--hair)"
              strokeWidth="1"
            />
          );
        })}

        {/* Area gradient fill */}
        <path d={areaPath} fill={`url(#${gradId})`} />

        {/* Optional dashed comparison line */}
        {hasCompare && (
          <path
            d={comparePath}
            fill="none"
            stroke="var(--ink-3)"
            strokeWidth="1.5"
            strokeDasharray="4 4"
          />
        )}

        {/* Primary series line */}
        <path
          d={linePath}
          fill="none"
          stroke={strokeColor}
          strokeWidth="2.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        />

        {/* Interactive points & crosshair */}
        {points.map((p, idx) => {
          const isHovered = hoverIdx === idx;
          return (
            <g
              key={idx}
              onMouseEnter={() => setHoverIdx(idx)}
              onMouseLeave={() => setHoverIdx(null)}
              className="cursor-pointer"
            >
              {isHovered && (
                <line
                  x1={p.x}
                  y1={padTop}
                  x2={p.x}
                  y2={padTop + plotH}
                  stroke="var(--hairS)"
                  strokeWidth="1"
                />
              )}
              <circle
                cx={p.x}
                cy={p.y}
                r={isHovered ? 5 : 3}
                fill={strokeColor}
                stroke="var(--card)"
                strokeWidth="1.5"
              />
              {/* Invisible hit target */}
              <rect
                x={p.x - plotW / Math.max(2, data.length * 2)}
                y={padTop}
                width={plotW / Math.max(1, data.length)}
                height={plotH}
                fill="transparent"
              />
              {/* X-axis label */}
              <text
                x={p.x}
                y={height - 6}
                textAnchor="middle"
                className="fill-ink-4 font-mono text-micro"
              >
                {p.raw.label}
              </text>
            </g>
          );
        })}

        {/* Floating Black Tooltip (C24) */}
        {hoverIdx !== null && points[hoverIdx] && (
          <g
            transform={`translate(${Math.min(
              width - 110,
              Math.max(16, points[hoverIdx].x - 45)
            )}, ${Math.max(4, points[hoverIdx].y - 34)})`}
          >
            <rect
              width="92"
              height="24"
              rx="8"
              fill="var(--ink)"
            />
            <text
              x="46"
              y="15.5"
              textAnchor="middle"
              fill="var(--card)"
              className="font-mono text-micro font-semibold"
            >
              {prefix}
              {Number(points[hoverIdx].raw.value || 0).toLocaleString('en-IN')}
              {unit}
            </text>
          </g>
        )}
      </svg>
    </div>
  );
}

/**
 * C21 · SparkBar — Compact micro vertical bar sparkline (4px bars, R2, h40).
 */
export function SparkBar({
  values = [],
  height = 40,
  tone = 'acc',
  className = '',
}) {
  if (!values || values.length === 0) return null;

  const nums = values.map((v) =>
    typeof v === 'object' && v !== null ? Number(v.value || 0) : Number(v || 0)
  );
  const max = Math.max(1, ...nums);
  const fillClass = TONE_FILL_CLASS[tone] || TONE_FILL_CLASS.acc;

  return (
    <div
      style={{ height: `${height}px` }}
      className={`inline-flex items-end gap-1 ${className}`}
      aria-hidden="true"
    >
      {values.map((item, idx) => {
        const val = nums[idx];
        const isActive =
          typeof item === 'object' && item !== null
            ? Boolean(item.active)
            : idx >= values.length - 2 || val === max;
        const pct = Math.max(15, Math.min(100, Math.round((val / max) * 100)));

        return (
          <span
            key={idx}
            style={{ height: `${pct}%` }}
            className={`w-1.5 rounded-[2px] transition-all duration-160 ${
              isActive ? fillClass : 'bg-tiledeep'
            }`}
          />
        );
      })}
    </div>
  );
}

export default {
  SlotBarChart,
  HalfDonutGauge,
  AreaLineChart,
  SparkBar,
};
