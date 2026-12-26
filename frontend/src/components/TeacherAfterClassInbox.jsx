import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../services/api';
import Card from './Card';
import Button from './Button';
import Badge from './Badge';
import EmptyState from './EmptyState';
import { CheckCircleIcon, DocumentIcon, LightBulbIcon, UsersIcon } from './Icon';

/**
 * TeacherAfterClassInbox — "what needs me after class".
 *
 * Three queues, worst first: work waiting to be graded, students who never
 * submitted, doubts nobody answered. Every row deep-links into the screen that
 * already owns the action, so this is a lens over existing flows rather than a
 * second place to do the same work.
 */

function relative(value) {
  if (!value) return '';
  const then = new Date(value).getTime();
  if (!Number.isFinite(then)) return '';
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 60) return mins + 'm ago';
  const hours = Math.round(mins / 60);
  if (hours < 24) return hours + 'h ago';
  return Math.round(hours / 24) + 'd ago';
}
function shortDate(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short' });
}

export default function TeacherAfterClassInbox({ step = 2 }) {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState(null);

  const load = useCallback(() => api.get('/assignments/teacher/inbox')
    .then((res) => setData(res.data))
    .catch(() => {
      // The dashboard keeps working without the inbox.
    })
    .finally(() => setLoading(false)), []);

  useEffect(() => { load(); }, [load]);

  if (loading) {
    return (
      <Card className="p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div className="h-7 w-7 shrink-0 animate-pulse rounded-full bg-tile" />
          <div className="min-w-0 flex-1">
            <div className="h-4 w-32 animate-pulse rounded bg-tile" />
            <div className="mt-2 h-3 w-52 max-w-full animate-pulse rounded bg-tile/70" />
          </div>
        </div>
        <div className="mt-4 grid gap-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => <div key={i} className="h-24 animate-pulse rounded-inner bg-tile/70" />)}
        </div>
      </Card>
    );
  }

  const toGrade = data?.to_grade || [];
  const missing = data?.missing || [];
  const doubts = data?.doubts || [];
  const total = data?.total || 0;

  return (
    <Card className="p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span
            aria-hidden="true"
            className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full border border-acc-hair bg-acc-tint font-mono text-micro font-semibold text-acc-ink"
          >
            {String(step).padStart(2, '0')}
          </span>
          <div className="min-w-0">
            <h2 className="text-h5 font-semibold text-ink">After class</h2>
            <p className="mt-0.5 text-fine text-ink-3">
              {total ? 'Everything waiting on you, worst first' : 'Nothing is waiting on you'}
            </p>
          </div>
        </div>
        <Badge variant={total ? 'warn' : 'neutral'} dot className="shrink-0">
          {total} {total === 1 ? 'item' : 'items'}
        </Badge>
      </div>

      {total === 0 ? (
        <div className="mt-3">
          <EmptyState
            icon={CheckCircleIcon}
            title="Inbox zero"
            helper="Grading, missing work and doubts will appear here as they arrive."
          />
        </div>
      ) : (
        <div className="mt-3 grid gap-3 lg:grid-cols-3">
          {/* To grade */}
          <div className="rounded-inner border border-hair bg-inset p-3">
            <div className="flex items-center justify-between gap-2">
              <p className="inline-flex min-w-0 items-center gap-1.5 text-micro font-mono font-medium uppercase tracking-[0.12em] text-ink-4">
                <DocumentIcon className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">To grade</span>
              </p>
              <span className="font-mono text-fine font-semibold tabular-nums text-ink-2">{toGrade.length}</span>
            </div>
            {toGrade.length === 0 ? (
              <p className="mt-2 text-micro text-ink-4">Nothing ungraded.</p>
            ) : (
              <>
                <ul className="mt-2 space-y-1">
                  {toGrade.slice(0, 4).map((item) => (
                    <li key={item.submission_id}>
                      <button
                        type="button"
                        onClick={() => navigate('/dashboard/assignments?assignment=' + item.assignment_id)}
                        className="flex min-h-11 w-full flex-col justify-center rounded-ctrl px-2 py-2 text-left transition-colors hover:bg-card active:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 cursor-pointer"
                      >
                        <span className="block truncate text-fine font-semibold text-ink">{item.student_name}</span>
                        <span className="block truncate text-micro text-ink-3">
                          {item.assignment_title} · {relative(item.submitted_at)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                <Button size="sm" variant="secondary" className="mt-3 h-10 w-full" onClick={() => navigate('/dashboard/assignments')}>
                  Open assignments
                </Button>
              </>
            )}
          </div>

          {/* Missing work */}
          <div className="rounded-inner border border-hair bg-inset p-3">
            <div className="flex items-center justify-between gap-2">
              <p className="inline-flex min-w-0 items-center gap-1.5 text-micro font-mono font-medium uppercase tracking-[0.12em] text-ink-4">
                <UsersIcon className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">Not submitted</span>
              </p>
              <span className="font-mono text-fine font-semibold tabular-nums text-ink-2">{data?.missing_count || 0}</span>
            </div>
            {missing.length === 0 ? (
              <p className="mt-2 text-micro text-ink-4">Everyone has submitted.</p>
            ) : (
              <>
                <ul className="mt-2 space-y-1">
                  {missing.slice(0, 3).map((item) => (
                    <li key={item.assignment_id} className="px-2 py-2">
                      <span className="block truncate text-fine font-semibold text-ink">{item.title}</span>
                      <span className="block truncate text-micro text-ink-3">
                        {item.submitted}/{item.expected} submitted · due {shortDate(item.due_date)}
                      </span>
                      {item.missing_names && item.missing_names.length > 0 && (
                        <span className="mt-0.5 block truncate text-micro text-ink-4">
                          {item.missing_names.slice(0, 3).join(', ')}
                          {item.missing_count > 3 ? ' +' + (item.missing_count - 3) + ' more' : ''}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
                <Button size="sm" variant="secondary" className="mt-3 h-10 w-full" onClick={() => navigate('/dashboard/assignments')}>
                  Chase submissions
                </Button>
              </>
            )}
          </div>

          {/* Doubts */}
          <div className="rounded-inner border border-hair bg-inset p-3">
            <div className="flex items-center justify-between gap-2">
              <p className="inline-flex min-w-0 items-center gap-1.5 text-micro font-mono font-medium uppercase tracking-[0.12em] text-ink-4">
                <LightBulbIcon className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">Doubts waiting</span>
              </p>
              <span className="font-mono text-fine font-semibold tabular-nums text-ink-2">{doubts.length}</span>
            </div>
            {doubts.length === 0 ? (
              <p className="mt-2 text-micro text-ink-4">No open doubts.</p>
            ) : (
              <>
                <ul className="mt-2 space-y-1">
                  {doubts.slice(0, 4).map((item) => (
                    <li key={item.id}>
                      <button
                        type="button"
                        onClick={() => navigate('/dashboard/doubts?doubt=' + item.id)}
                        className="flex min-h-11 w-full flex-col justify-center rounded-ctrl px-2 py-2 text-left transition-colors hover:bg-card active:bg-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 cursor-pointer"
                      >
                        <span className="block truncate text-fine font-semibold text-ink">{item.title}</span>
                        <span className="block truncate text-micro text-ink-3">
                          {item.student_name} · {item.batch_name} · {relative(item.created_at)}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
                <Button size="sm" variant="secondary" className="mt-3 h-10 w-full" onClick={() => navigate('/dashboard/doubts')}>
                  Answer doubts
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </Card>
  );
}
