/**
 * StatBand — C01 sliced band. One card, hairline-divided stat cells:
 * eyebrow (mono 10.5 up +.14em ink-4) → value (26/700 tabular) → optional sub (12 ink-4).
 * stats: [{ label, value, sub?, tone?, icon?, iconTone?, progress? }]
 *
 * `icon` is an existing lucide wrapper from components/Icon; it renders as a
 * small tonal chip so a director can scan the band without reading every label.
 * `progress` (0-100) adds a 3px ratio track beneath the number — a share, not a
 * gauge, so it stays quiet next to the value. It is the shared `Progress` bar,
 * because a band fed from `completed / 0` used to write `NaN%` into a width and
 * silently keep the previous fill.
 */
import Progress from './ui/Progress';
import AnimatedNumber from './gamify/AnimatedNumber';

const CHIP_TONES = {
  acc: 'bg-acc-tint text-acc',
  ok: 'bg-ok-tint text-ok-ink',
  warn: 'bg-warn-tint text-warn-ink',
  bad: 'bg-bad-tint text-bad-ink',
  neutral: 'bg-inset text-ink-3',
};

export default function StatBand({ stats = [], items = [], className = '' }) {
  const list = Array.isArray(stats) && stats.length > 0 ? stats : (Array.isArray(items) ? items : []);
  if (list.length === 0) return null;

  const gridCols =
    list.length === 1
      ? 'grid-cols-1'
      : list.length === 2
        ? 'grid-cols-1 sm:grid-cols-2'
        : list.length === 3
          ? 'grid-cols-1 sm:grid-cols-3'
          : 'grid-cols-2 lg:grid-cols-4';

  return (
    <section
      className={`bg-card rounded-card border border-hair shadow-e-card grid ${gridCols} divide-y sm:divide-y-0 sm:divide-x divide-hair overflow-hidden ${className}`.trim()}
    >
      {list.map((s) => {
        const StatIcon = s.icon;
        const chip = CHIP_TONES[s.iconTone] || CHIP_TONES.acc;
        const hasProgress = s.progress !== undefined && s.progress !== null && Number.isFinite(Number(s.progress));
        const valueText = typeof s.value === 'string' ? s.value : undefined;

        return (
          <div key={s.label} className="px-5 py-4 min-w-0 text-left">
            <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono truncate">
              {s.label}
            </p>
            <div className="mt-1.5 flex items-end justify-between gap-2">
              <p
                className={`min-w-0 truncate text-h2 sm:text-stat font-bold leading-none tabular-nums ${s.tone || 'text-ink'}`}
                title={valueText}
              >
                {/* §9: every KPI counts up. Formatted strings (₹1,25,000,
                    "9 of 12") render as-is; a raw number animates to itself
                    in the Indian grouping the rest of the page uses. */}
                {typeof s.value === 'number' ? (
                  <AnimatedNumber value={s.value} />
                ) : (
                  s.value
                )}
              </p>
              {StatIcon && (
                <span
                  className={`w-7 h-7 shrink-0 rounded-chip grid place-items-center ${chip}`}
                  aria-hidden="true"
                >
                  <StatIcon className="w-3.5 h-3.5" />
                </span>
              )}
            </div>
            {hasProgress && (
              <Progress
                value={Number(s.progress)}
                size="xs"
                tone="accent"
                label={typeof s.label === 'string' ? `${s.label} share` : undefined}
                className="mt-2 max-w-[120px]"
              />
            )}
            {s.sub && (
              <p className="mt-1.5 truncate text-fine text-ink-4" title={typeof s.sub === 'string' ? s.sub : undefined}>
                {s.sub}
              </p>
            )}
          </div>
        );
      })}
    </section>
  );
}

