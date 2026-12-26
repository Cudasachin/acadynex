import { useEffect, useMemo, useState } from 'react';
import PageShell from '../components/PageShell';
import toast from 'react-hot-toast';
import Card from '../components/Card';
import Badge from '../components/Badge';
import Button from '../components/Button';
import EmptyState from '../components/EmptyState';
import LoadingSpinner from '../components/LoadingSpinner';
import { TrophyIcon, SparklesIcon, TargetIcon, ChartIcon } from '../components/Icon';
import api from '../services/api';

/**
 * GamificationPage — GAMIFICATION slice (flag: learn.gamify).
 * Own points/badges/streaks + leaderboard + badge shelf.
 * API inline via services/api (this slice must not touch services/api.js).
 */

const STRINGS = {
  title: 'Gamification',
  subtitle: 'Earn points, keep streaks alive, and collect badges as you learn.',
  pointsCard: 'My points',
  pointsEvents: 'earning events',
  badgesCard: 'My badges',
  badgesEarned: 'earned',
  streakCard: 'Best streak',
  streakDays: 'days',
  noStreak: 'No streak yet',
  leaderboardTitle: 'Leaderboard',
  leaderboardSub: 'Top learners by total points',
  rank: 'Rank',
  learner: 'Learner',
  points: 'Points',
  you: 'You',
  shelfTitle: 'Badge shelf',
  shelfSub: 'Every badge you can earn — earned ones shine, the rest are still locked.',
  earnedBadge: 'Earned',
  lockedBadge: 'Locked',
  loading: 'Loading your progress…',
  loadError: 'Could not load gamification data',
  retry: 'Try again',
  emptyBoard: 'No leaderboard yet',
  emptyBoardHelper: 'Points appear here once learners start earning them. Complete activities to take the lead.',
  emptyShelf: 'No badges yet',
  emptyShelfHelper: 'Badges have not been set up for your institute. Check back later.',
  emptyMine: 'No badges earned yet',
  emptyMineHelper: 'Keep learning to unlock your first badge — it will appear here.',
};

function errMsg(err, fallback) {
  return err?.response?.data?.error || err?.message || fallback;
}

export default function GamificationPage({ embedded = false } = {}) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [me, setMe] = useState({ user_id: null, points: null, badges: [], streaks: [] });
  const [leaderboard, setLeaderboard] = useState([]);
  const [allBadges, setAllBadges] = useState([]);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    // setState lives in the promise callbacks (never synchronously in the
    // effect body) so no cascading render is triggered after mount.
    Promise.all([
      api.get('/gamify/me'),
      api.get('/gamify/leaderboard', { params: { limit: 20 } }),
      api.get('/gamify/badges'),
    ])
      .then(([meRes, boardRes, badgesRes]) => {
        if (cancelled) return;
        const profile = meRes.data || {};
        setMe({
          user_id: profile.user_id ?? null,
          points: profile.points ?? null,
          badges: Array.isArray(profile.badges) ? profile.badges : [],
          streaks: Array.isArray(profile.streaks) ? profile.streaks : [],
        });
        setLeaderboard(Array.isArray(boardRes.data) ? boardRes.data : []);
        setAllBadges(Array.isArray(badgesRes.data) ? badgesRes.data : []);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        const message = errMsg(err, STRINGS.loadError);
        setError(message);
        setLoading(false);
        toast.error(message);
      });
    return () => { cancelled = true; };
  }, [reloadKey]);

  const retry = () => {
    setError(null);
    setLoading(true);
    setReloadKey((key) => key + 1);
  };

  const bestStreak = useMemo(() => {
    let best = null;
    for (const s of me.streaks) {
      if (!best || Number(s.count) > Number(best.count)) best = s;
    }
    return best;
  }, [me.streaks]);

  const earnedKeys = useMemo(() => {
    const keys = new Set();
    for (const b of me.badges) {
      if (b.badge_id != null) keys.add(`id:${b.badge_id}`);
      if (b.id != null) keys.add(`id:${b.id}`);
      if (b.code) keys.add(`code:${b.code}`);
    }
    return keys;
  }, [me.badges]);

  const shelf = useMemo(
    () =>
      allBadges.map((b) => ({
        ...b,
        earned: earnedKeys.has(`id:${b.id}`) || (b.code ? earnedKeys.has(`code:${b.code}`) : false),
      })),
    [allBadges, earnedKeys]
  );

  const pointsTotal = Number(me.points?.total ?? 0);
  const pointsEvents = Number(me.points?.events ?? 0);

  if (loading) {
    return (
      <PageShell embedded={embedded}>
        <div className="max-w-5xl mx-auto">
          <LoadingSpinner message={STRINGS.loading} />
        </div>
      </PageShell>
    );
  }

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-5xl mx-auto space-y-6">
        <div className="pb-4 border-b border-hair">
          <h1 className="text-page-title font-bold tracking-tight text-ink font-display">{STRINGS.title}</h1>
          <p className="text-body-sm text-ink-3 mt-1 max-w-2xl">{STRINGS.subtitle}</p>
        </div>

        {error && (
          <Card>
            <EmptyState
              title={STRINGS.loadError}
              helper={error}
              action={
                <Button variant="secondary" size="md" onClick={retry}>
                  {STRINGS.retry}
                </Button>
              }
            />
          </Card>
        )}

        {!error && (
          <>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <Card icon={TrophyIcon} title={STRINGS.pointsCard} hover>
                <p className="text-3xl font-bold text-ink tabular-nums" aria-live="polite">{pointsTotal}</p>
                <p className="text-label-sm text-ink-3 mt-1">{pointsEvents} {STRINGS.pointsEvents}</p>
              </Card>
              <Card icon={SparklesIcon} title={STRINGS.badgesCard} hover>
                <p className="text-3xl font-bold text-ink tabular-nums" aria-live="polite">{me.badges.length}</p>
                <p className="text-label-sm text-ink-3 mt-1">{STRINGS.badgesEarned}</p>
              </Card>
              <Card icon={TargetIcon} title={STRINGS.streakCard} hover>
                {bestStreak ? (
                  <>
                    <p className="text-3xl font-bold text-ink tabular-nums" aria-live="polite">
                      {Number(bestStreak.count)} <span className="text-base font-semibold text-ink-3">{STRINGS.streakDays}</span>
                    </p>
                    <p className="text-label-sm text-ink-3 mt-1 break-words">{bestStreak.kind}</p>
                  </>
                ) : (
                  <p className="text-body-sm text-ink-3">{STRINGS.noStreak}</p>
                )}
              </Card>
            </div>

            <Card icon={ChartIcon} title={STRINGS.leaderboardTitle} sub={STRINGS.leaderboardSub}>
              {leaderboard.length === 0 ? (
                <EmptyState icon={ChartIcon} title={STRINGS.emptyBoard} helper={STRINGS.emptyBoardHelper} />
              ) : (
                <div className="overflow-x-auto -mx-1 px-1">
                  <table className="w-full text-left text-sm">
                    <thead>
                      <tr className="text-micro uppercase tracking-wider text-ink-4 border-b border-hair">
                        <th scope="col" className="py-2 pr-4 font-bold w-16">{STRINGS.rank}</th>
                        <th scope="col" className="py-2 pr-4 font-bold">{STRINGS.learner}</th>
                        <th scope="col" className="py-2 font-bold text-right">{STRINGS.points}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {leaderboard.map((row, idx) => {
                        const isMe = me.user_id != null && Number(row.user_id) === Number(me.user_id);
                        return (
                          <tr
                            key={row.user_id ?? idx}
                            className={isMe ? 'bg-acc-tint/60 font-semibold text-ink' : 'text-ink-2'}
                          >
                            <td className="py-2.5 pr-4 tabular-nums font-mono text-xs">{idx + 1}</td>
                            <td className="py-2.5 pr-4">
                              <span className="inline-flex items-center gap-2 min-w-0">
                                <span className="truncate">{row.name || `User ${row.user_id}`}</span>
                                {isMe && <Badge variant="ok">{STRINGS.you}</Badge>}
                              </span>
                            </td>
                            <td className="py-2.5 text-right tabular-nums font-semibold">{Number(row.total ?? 0)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>

            <Card icon={TrophyIcon} title={STRINGS.shelfTitle} sub={STRINGS.shelfSub}>
              {shelf.length === 0 ? (
                <EmptyState icon={TrophyIcon} title={STRINGS.emptyShelf} helper={STRINGS.emptyShelfHelper} />
              ) : (
                <>
                  {me.badges.length === 0 && (
                    <p className="text-body-sm text-ink-3 mb-4" role="status">
                      {STRINGS.emptyMine} — {STRINGS.emptyMineHelper}
                    </p>
                  )}
                  <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3" role="list" aria-label={STRINGS.shelfTitle}>
                    {shelf.map((badge) => (
                      <div
                        key={badge.id ?? badge.code}
                        role="listitem"
                        className={`rounded-card border p-4 text-center transition-all duration-200 ease-soft ${
                          badge.earned
                            ? 'border-hair bg-card shadow-e-card hover:-translate-y-0.5 hover:shadow-e-pill'
                            : 'border-hair bg-inset opacity-70'
                        }`}
                      >
                        <span
                          className={`mx-auto mb-2 grid h-12 w-12 place-items-center rounded-tile ${
                            badge.earned ? 'bg-acc-tint text-acc' : 'bg-card text-ink-4'
                          }`}
                        >
                          <TrophyIcon className="h-6 w-6" aria-hidden="true" />
                        </span>
                        <p className="text-sm font-semibold text-ink break-words">
                          {badge.name || badge.title || badge.code}
                        </p>
                        {(badge.description || badge.code) && (
                          <p className="text-xs text-ink-3 mt-1 line-clamp-2 break-words">
                            {badge.description || badge.code}
                          </p>
                        )}
                        <div className="mt-2 flex justify-center">
                          <Badge variant={badge.earned ? 'ok' : 'muted'}>
                            {badge.earned ? STRINGS.earnedBadge : STRINGS.lockedBadge}
                          </Badge>
                        </div>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </Card>
          </>
        )}
      </div>
    </PageShell>
  );
}
