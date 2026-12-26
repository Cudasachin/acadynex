import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import Card from './Card';
import Button from './Button';
import Badge from './Badge';
import EmptyState from './EmptyState';
import Segmented from './Segmented';
import { SkeletonListPage } from './Skeleton';
import api from '../services/api';

/**
 * AdminDoubtQueue — the institute-wide backlog of unanswered student questions.
 *
 * Every other doubt surface is scoped to one cohort, which left an
 * administrator unable to see what nobody had answered. This answers the three
 * questions they actually have: what is open, WHICH BATCH it belongs to, and
 * who should be told.
 *
 * "Notify" writes a notification to that cohort's teachers and changes nothing
 * else — the doubt stays open until it is genuinely resolved, so a nudge can
 * never be mistaken for an answer.
 */

const AGE_TONE = [
  { over: 6, cls: 'border-l-bad', label: 'Neglected' },
  { over: 3, cls: 'border-l-warn', label: 'Ageing' },
  { over: 0, cls: 'border-l-acc', label: 'Recent' },
];

function ageSurface(ageDays, unanswered) {
  if (!unanswered) return 'border-l-ok';
  const hit = AGE_TONE.find((band) => ageDays > band.over);
  return hit ? hit.cls : 'border-l-ok';
}

function ageLabel(days) {
  if (days <= 0) return 'today';
  if (days === 1) return '1 day';
  return `${days} days`;
}

export default function AdminDoubtQueue() {
  const navigate = useNavigate();
  const [rows, setRows] = useState([]);
  const [meta, setMeta] = useState({ total: 0, unanswered_count: 0, oldest_days: 0 });
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [onlyUnanswered, setOnlyUnanswered] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [sentIds, setSentIds] = useState([]);

  const sent = useMemo(() => new Set(sentIds), [sentIds]);

  // Raise the loader when the filter flips, during render via the
  // previous-value comparison — the old load() set it synchronously, and a
  // synchronous setState called from the effect is what set-state-in-effect
  // flags. First mount is covered by the useState(true) initialiser, since
  // the comparison does not fire when prev === current.
  const [prevUnanswered, setPrevUnanswered] = useState(onlyUnanswered);
  if (onlyUnanswered !== prevUnanswered) {
    setPrevUnanswered(onlyUnanswered);
    setLoading(true);
    setFailed(false);
  }

  // Callbacks only — safe to call from the effect. The "Try again" button
  // raises the loader itself before calling this.
  function load(unanswered) {
    return api.get('/doubts/open', { params: unanswered ? { unanswered: 1 } : {} })
      .then(({ data }) => {
        setRows(Array.isArray(data.doubts) ? data.doubts : []);
        setMeta({
          total: data.total ?? 0,
          unanswered_count: data.unanswered_count ?? 0,
          oldest_days: data.oldest_days ?? 0,
        });
      })
      .catch((error) => {
        setFailed(true);
        toast.error(error?.response?.data?.error || 'Could not load the open doubts');
      })
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    load(onlyUnanswered);
  }, [onlyUnanswered]);

  async function notifyTeacher(row) {
    setBusyId(row.id);
    try {
      const { data } = await api.post(`/doubts/${row.id}/notify`);
      toast.success(data.message || 'Teachers notified');
      setSentIds((prev) => (prev.includes(row.id) ? prev : [...prev, row.id]));
    } catch (error) {
      toast.error(error?.response?.data?.error || 'Could not notify the teacher');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="max-w-6xl mx-auto space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
        <div>
          <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
            Student support
          </p>
          <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
            Open doubts
          </h1>
          <p className="text-body-sm text-ink-3 mt-1">
            Every unanswered question across all cohorts, oldest first
          </p>
        </div>
        <Segmented
          ariaLabel="Filter the open doubt backlog"
          size="sm"
          value={onlyUnanswered ? 'unanswered' : 'all'}
          onChange={(v) => setOnlyUnanswered(v === 'unanswered')}
          options={[
            { value: 'all', label: 'All open', count: meta.total },
            { value: 'unanswered', label: 'No reply yet', count: meta.unanswered_count },
          ]}
        />
      </div>

      {loading && <SkeletonListPage rows={4} />}

      {!loading && failed && (
        <EmptyState
          title="Could not load the backlog"
          helper="Try again — if it keeps failing, the doubts service may be unreachable."
          action={<Button size="sm" onClick={() => { setLoading(true); setFailed(false); load(onlyUnanswered); }}>Try again</Button>}
        />
      )}

      {!loading && !failed && rows.length === 0 && (
        <EmptyState
          title="Nothing is waiting"
          helper={onlyUnanswered
            ? 'Every open doubt has at least one reply from a teacher.'
            : 'No doubt in any cohort is currently open.'}
        />
      )}

      {!loading && !failed && rows.length > 0 && (
        <div className="space-y-2.5">
          {rows.map((row) => (
            <Card
              key={row.id}
              padded={false}
              className={`border border-hair border-l-4 ${ageSurface(row.age_days, row.unanswered)} bg-card p-4`}
            >
              <div className="flex flex-col lg:flex-row lg:items-start gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 mb-1">
                    <span className="text-label-sm font-semibold text-ink">
                      {row.title || 'Untitled doubt'}
                    </span>
                    {row.subject ? <Badge variant="neutral">{row.subject}</Badge> : null}
                    {row.chapter ? <Badge variant="neutral">{row.chapter}</Badge> : null}
                    {row.unanswered
                      ? <Badge variant="warn" dot>No reply yet</Badge>
                      : <Badge variant="info">{row.answer_count} repl{row.answer_count === 1 ? 'y' : 'ies'}</Badge>}
                  </div>

                  {/* The batch is the whole point of this view — an
                      administrator cannot chase a doubt they cannot place. */}
                  <p className="text-fine text-ink-2">
                    <span className="text-ink-4">Batch</span>{' '}
                    <button
                      type="button"
                      onClick={() => navigate(`/admin/batches/${row.batch_id}`)}
                      className="font-semibold text-acc hover:underline cursor-pointer"
                    >
                      {row.batch_name || 'No cohort attached'}
                    </button>
                  </p>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 mt-1.5 text-micro text-ink-4">
                    <span>
                      {row.student_name || 'Unknown student'}
                      {row.roll_number ? ` · ${row.roll_number}` : ''}
                    </span>
                    <span className="font-mono">asked {ageLabel(row.age_days)} ago</span>
                    {Number(row.upvotes) > 0 ? (
                      <span className="font-mono">{row.upvotes} upvoted</span>
                    ) : null}
                    <span>
                      {row.teacher_count > 0
                        ? `Teacher: ${row.teacher_names || 'assigned'}`
                        : 'No teacher assigned to this cohort'}
                    </span>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0 lg:flex-col lg:items-stretch">
                  <Button
                    size="sm"
                    variant={row.can_notify && !sent.has(row.id) ? 'primary' : 'secondary'}
                    disabled={!row.can_notify || busyId === row.id || sent.has(row.id)}
                    onClick={() => notifyTeacher(row)}
                    title={row.can_notify ? 'Send this to the cohort teacher' : 'Assign a teacher to this cohort first'}
                  >
                    {busyId === row.id
                      ? 'Sending…'
                      : sent.has(row.id)
                        ? 'Notified'
                        : row.teacher_count > 1
                          ? 'Notify teachers'
                          : 'Notify teacher'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => navigate(`/dashboard/doubts?doubt=${row.id}`)}
                  >
                    Open thread
                  </Button>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
