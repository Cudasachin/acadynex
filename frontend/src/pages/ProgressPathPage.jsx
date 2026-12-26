import { useEffect, useState } from 'react';
import PageShell from '../components/PageShell';
import toast from 'react-hot-toast';
import Card from '../components/Card';
import Badge from '../components/Badge';
import Button from '../components/Button';
import EmptyState from '../components/EmptyState';
import LoadingSpinner from '../components/LoadingSpinner';
import api from '../services/api';

// ProgressPathPage — PROGRESS-PATH slice (flag: learn.gamify).
// CEFR A1→C2 timeline; API inline via services/api.

const STRINGS = {
  title: 'Learning Path',
  subtitle: 'Your CEFR journey from A1 to C2 — complete milestones to move up.',
  courseLabel: 'Course ID',
  load: 'Load path',
  loading: 'Loading your learning path…',
  loadError: 'Could not load learning path',
  completeError: 'Could not complete milestone',
  completed: 'Milestone completed',
  complete: 'Mark complete',
  done: 'Done',
  completeCta: 'Completing…',
  retry: 'Try again',
  empty: 'No path yet',
  emptyHelper: 'Enter a course ID above to see your A1 to C2 learning path.',
  noMilestones: 'No milestones in this level yet.',
};

const CEFR_ORDER = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];

function errMsg(err, fallback) {
  return err?.response?.data?.error || err?.message || fallback;
}

function normalizePath(data) {
  const raw = Array.isArray(data) ? data : (data?.levels || data?.path || []);
  const list = Array.isArray(raw) ? raw : [];
  const mapped = list.map((lv, i) => {
    const code = lv.code || lv.level || lv.cefr || `L${i + 1}`;
    const milestones = Array.isArray(lv.milestones) ? lv.milestones : [];
    return {
      code: String(code).toUpperCase(),
      title: lv.title || lv.name || String(code).toUpperCase(),
      percent: Number(lv.percent_complete ?? lv.pct ?? lv.progress ?? lv.completion ?? 0),
      milestones: milestones.map((m) => ({
        id: m.id ?? m.milestone_id,
        title: m.title || m.name || 'Milestone',
        completed: Boolean(m.completed ?? m.is_complete ?? m.done),
      })),
    };
  });
  mapped.sort((a, b) => CEFR_ORDER.indexOf(a.code) - CEFR_ORDER.indexOf(b.code));
  return mapped;
}

export default function ProgressPathPage({ embedded = false } = {}) {
  const [courseId, setCourseId] = useState(
    () => new URLSearchParams(window.location.search).get('course_id') || '',
  );
  const [query, setQuery] = useState(courseId);
  const [loading, setLoading] = useState(() => query !== '');
  const [error, setError] = useState(null);
  const [levels, setLevels] = useState([]);
  const [busyId, setBusyId] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!query) return;
    let cancelled = false;
    api.get('/progress/path', { params: { course_id: query } })
      .then((res) => {
        if (cancelled) return;
        setLevels(normalizePath(res.data));
        setError(null);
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
  }, [query, reloadKey]);

  const load = () => {
    if (!courseId) { setLevels([]); setError(null); setLoading(false); return; }
    setLoading(true);
    setError(null);
    setQuery(courseId); setReloadKey((key) => key + 1);
  };

  const complete = async (id) => {
    if (id == null) return;
    setBusyId(id);
    try {
      await api.post(`/progress/milestones/${id}/complete`);
      toast.success(STRINGS.completed);
      setReloadKey((key) => key + 1);
    } catch (err) {
      toast.error(errMsg(err, STRINGS.completeError));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-3xl mx-auto space-y-6">
        <div>
          <h1 className="text-2xl font-bold text-ink">{STRINGS.title}</h1>
          <p className="text-sm text-ink-3">{STRINGS.subtitle}</p>
        </div>
        <Card>
          <div className="flex flex-col sm:flex-row gap-3 sm:items-end">
            <label className="flex-1 text-sm font-medium text-ink-2">
              {STRINGS.courseLabel}
              <input
                value={courseId}
                onChange={(e) => setCourseId(e.target.value)}
                inputMode="numeric"
                className="mt-1 w-full rounded-lg border border-hair bg-card px-3 py-2"
              />
            </label>
            <Button onClick={load} disabled={!courseId || loading}>{STRINGS.load}</Button>
          </div>
        </Card>
        {loading && <LoadingSpinner message={STRINGS.loading} />}
        {error && !loading && (
          <Card><div className="flex items-center gap-3">
            <p className="text-sm text-red-600 flex-1">{error}</p>
            <Button variant="secondary" onClick={load}>{STRINGS.retry}</Button>
          </div></Card>
        )}
        {!loading && !error && levels.length === 0 && (
          <EmptyState title={STRINGS.empty} helper={STRINGS.emptyHelper} />
        )}
        {!loading && levels.length > 0 && (
          <ol className="relative ml-3 space-y-6 border-l-2 border-hair pl-6">
            {levels.map((lv) => (
              <li key={lv.code} className="relative">
                <span className="absolute -left-[33px] top-1 h-4 w-4 rounded-full bg-acc ring-4 ring-acc-tint" />
                <Card>
                  <div className="flex items-center gap-2">
                    <h2 className="text-lg font-semibold text-ink">{lv.code}</h2>
                    <Badge>{lv.title}</Badge>
                    <span className="ml-auto text-sm font-medium text-ink-2">{Math.round(lv.percent)}%</span>
                  </div>
                  <div className="mt-2 h-2 rounded-full bg-inset">
                    <div className="h-2 rounded-full bg-acc" style={{ width: `${Math.min(100, Math.max(0, lv.percent))}%` }} />
                  </div>
                  {lv.milestones.length === 0
                    ? <p className="mt-3 text-sm text-ink-3">{STRINGS.noMilestones}</p>
                    : (
                      <ul className="mt-3 space-y-2">
                        {lv.milestones.map((m, i) => (
                          <li key={m.id ?? `${m.title}-${i}`} className="flex items-center gap-3 text-sm">
                            <span className="flex-1 text-ink-2">{m.title}</span>
                            {m.completed ? <Badge>{STRINGS.done}</Badge> : (
                              <Button size="sm" onClick={() => complete(m.id)} disabled={busyId === m.id}>
                                {busyId === m.id ? STRINGS.completeCta : STRINGS.complete}
                              </Button>
                            )}
                          </li>
                        ))}
                      </ul>
                    )}
                </Card>
              </li>
            ))}
          </ol>
        )}
      </div>
    </PageShell>
  );
}
