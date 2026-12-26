import Card from '../Card';

const XP_PER_LEVEL = 250;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEKDAY = new Intl.DateTimeFormat('en-IN', {
  weekday: 'short',
  timeZone: 'Asia/Kolkata',
});

function lastSevenDayLabels() {
  const labels = [];
  const now = Date.now();
  for (let offset = 6; offset >= 0; offset -= 1) {
    labels.push(WEEKDAY.format(new Date(now - offset * DAY_MS)));
  }
  return labels;
}

/**
 * Compact XP / level / class-streak card.
 *
 * `activeDays` is ordered oldest → today (7 booleans). The level is derived
 * from cumulative XP with a flat 250 XP band, so the same XP always produces
 * the same level. A missing streak/activity array is omitted rather than
 * rendered as a fabricated zero.
 *
 * Props: xp, streakDays, activeDays, name.
 */
export default function StreakCard({ xp = 0, streakDays, activeDays, name = '' }) {
  const safeXp = Math.max(0, Number(xp) || 0);
  const level = Math.floor(safeXp / XP_PER_LEVEL) + 1;
  const xpIntoLevel = safeXp % XP_PER_LEVEL;
  const levelProgress = (xpIntoLevel / XP_PER_LEVEL) * 100;
  const firstName = String(name || '').trim().split(/\s+/)[0] || 'Student';

  const hasStreak = streakDays !== null
    && streakDays !== undefined
    && Number.isFinite(Number(streakDays));
  const safeStreak = hasStreak ? Math.max(0, Math.floor(Number(streakDays))) : 0;

  const hasActivity = Array.isArray(activeDays) && activeDays.length === 7;
  const dayLabels = lastSevenDayLabels();
  const activeCount = hasActivity ? activeDays.filter(Boolean).length : 0;

  return (
    <Card className="p-4 sm:p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <span className="w-10 h-10 rounded-inner bg-acc-tint text-acc-ink flex items-center justify-center shrink-0">
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 3c1.8 2.4 2.4 4.2 1.2 5.7-1 1.3-2.6 1.2-3.4 2.6-.8 1.4-.1 3 1.4 3.9 1.5.9 3.3.6 4.4-.7 1.2-1.4 1.3-3.4.4-5.1 2.4 1.7 4 4.2 4 7.1A7.8 7.8 0 0 1 12 21a7.8 7.8 0 0 1-8-7.5C4 9.4 7.6 5.9 12 3Z" />
            </svg>
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-micro font-semibold uppercase tracking-[0.12em] font-mono text-acc-ink bg-acc-tint border border-acc-hair rounded-full px-2 py-0.5">
                Level {level}
              </span>
              <span className="text-micro font-medium text-ink-4 tabular-nums">
                {safeXp.toLocaleString('en-IN')} XP
              </span>
            </div>
            <h3 className="text-h5 font-bold text-ink truncate mt-1">
              Keep going, {firstName}
            </h3>
            <p className="text-micro text-ink-3">
              {XP_PER_LEVEL - xpIntoLevel} XP to Level {level + 1}
            </p>
          </div>
        </div>

        {hasStreak && (
          <div className="text-right shrink-0">
            <p className="text-stat font-bold leading-none text-ink tabular-nums">
              {safeStreak}
            </p>
            <p className="mt-1 text-micro font-medium uppercase tracking-[0.12em] font-mono text-ink-4">
              day streak
            </p>
          </div>
        )}
      </div>

      <div className="mt-4">
        <div className="flex items-center justify-between gap-2 text-micro mb-1.5">
          <span className="font-semibold text-ink-2">XP progress</span>
          <span className="font-mono text-ink-4 tabular-nums">
            {xpIntoLevel} / {XP_PER_LEVEL}
          </span>
        </div>
        <div className="h-1.5 w-full rounded-full bg-tile overflow-hidden">
          <div
            className="h-full rounded-full bg-acc transition-all duration-500 ease-soft motion-reduce:transition-none"
            style={{ width: `${levelProgress}%` }}
          />
        </div>
      </div>

      {hasActivity && (
        <div className="mt-4 flex items-center justify-between gap-3">
          <span className="text-micro font-medium uppercase tracking-[0.12em] font-mono text-ink-4">
            Last 7 days
          </span>
          <div
            role="img"
            aria-label={`Class activity in the last 7 days: ${activeCount} of 7 days active`}
            className="flex items-end gap-2"
          >
            {activeDays.map((active, index) => (
              <span key={dayLabels[index]} className="flex flex-col items-center gap-1" aria-hidden="true">
                <span
                  className={`w-2.5 h-2.5 rounded-full ${active ? 'bg-acc' : 'bg-tiledeep border border-hair'}`}
                  title={`${dayLabels[index]}: ${active ? 'active' : 'no class'}`}
                />
                <span className="text-micro font-mono text-ink-4">
                  {dayLabels[index].slice(0, 1)}
                </span>
              </span>
            ))}
          </div>
        </div>
      )}
    </Card>
  );
}
