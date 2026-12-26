import { tone } from '../data/tones';

/**
 * Pure SVG progress ring. `tone` feeds the existing metric tone registry
 * (mint | sky | amber | lilac), so the ring follows the same colour rules as
 * the rest of the product. The ring is a `meter` — a value on a known scale —
 * because `role="img"` cannot carry `aria-valuenow` at all: the number was in
 * the tree and announced as nothing. The SVG itself is decorative and the
 * visible percentage sits inside it.
 *
 * Props: value (0-100), size, stroke, tone, label, ariaLabel, className.
 */
export default function ProgressRing({
  value = 0,
  size = 96,
  stroke = 10,
  tone: toneName = 'ok',
  label,
  ariaLabel,
  className = '',
}) {
  const numericValue = Number(value);
  const percent = Math.min(100, Math.max(0, Number.isFinite(numericValue) ? numericValue : 0));
  const diameter = Math.max(24, Number(size) || 96);
  const ringStroke = Math.min(Math.max(1, Number(stroke) || 10), diameter / 2);
  const radius = (diameter - ringStroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference - (percent / 100) * circumference;
  const metric = tone(toneName);
  const rounded = Math.round(percent);
  const textLabel = label ?? `${rounded}%`;

  return (
    <div
      role="meter"
      aria-label={ariaLabel || `Progress: ${rounded} percent`}
      aria-valuenow={rounded}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuetext={`${rounded} percent`}
      className={`relative inline-flex shrink-0 items-center justify-center ${className}`.trim()}
      style={{ width: diameter, height: diameter }}
    >
      <svg
        width={diameter}
        height={diameter}
        viewBox={`0 0 ${diameter} ${diameter}`}
        className="-rotate-90"
        aria-hidden="true"
        focusable="false"
      >
        <circle
          cx={diameter / 2}
          cy={diameter / 2}
          r={radius}
          fill="none"
          strokeWidth={ringStroke}
          className="stroke-tiledeep"
        />
        <circle
          cx={diameter / 2}
          cy={diameter / 2}
          r={radius}
          fill="none"
          strokeWidth={ringStroke}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          className={`${metric.stroke} transition-[stroke-dashoffset] duration-400 ease-soft motion-reduce:transition-none`}
        />
      </svg>
      <span className="absolute inset-0 flex flex-col items-center justify-center text-center">
        <span
          className="font-bold text-ink tabular-nums leading-none"
          style={{ fontSize: Math.max(13, Math.round(diameter * 0.2)) }}
        >
          {textLabel}
        </span>
      </span>
    </div>
  );
}
