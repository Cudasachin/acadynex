import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../services/api';
import Card from './Card';
import Badge from './Badge';
import EmptyState from './EmptyState';
import { usePermissions } from '../hooks/usePermissions';
import { CheckCircleIcon, ChevronDownIcon } from './Icon';

/**
 * AdminExceptionsQueue — the director's triage list.
 *
 * Replaces the "System Navigation" shortcut grid that duplicated the sidebar.
 * A director's job is exceptions, not navigation: demos nobody called, students
 * locked out tonight, classes with no teacher, doubts nobody answered, credits
 * about to run out. Each row is a live count plus the few items that need a
 * decision, and it links to the filtered screen rather than being a dead number.
 *
 * Buckets a sub-admin has no permission to open are hidden, not shown-and-
 * bounced — the same principle the old dashboard got wrong.
 */

const BUCKET_PERMISSION = {
  demos: 'demo_requests',
  locked_dues: 'payments',
  no_teacher: 'batches',
  low_credits: 'users',
  doubts: null,
};

// A coloured left edge, not a coloured card: the *-tint tokens are light-mode
// surfaces, so painting the whole card with them made the text invisible in dark
// mode. `bg-inset` and the border colours are theme-aware.
const SEVERITY_CLASS = {
  bad: 'border-hair border-l-4 border-l-bad bg-inset',
  warn: 'border-hair border-l-4 border-l-warn bg-inset',
  neutral: 'border-hair border-l-4 border-l-acc bg-inset',
};

export default function AdminExceptionsQueue() {
  const navigate = useNavigate();
  const { canRead } = usePermissions();
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState(null);
  const [expanded, setExpanded] = useState(null);

  const load = useCallback(() => api.get('/admin/exceptions')
    .then((res) => setData(res.data))
    .catch(() => setData(null))
    .finally(() => setLoading(false)), []);

  useEffect(() => { load(); }, [load]);

  if (loading) {
    return (
      <Card className="p-5">
        <div className="h-4 w-48 animate-pulse rounded bg-tile" />
        <div className="mt-3 space-y-2">
          {[0, 1, 2].map((i) => <div key={i} className="h-16 animate-pulse rounded-inner bg-tile/70" />)}
        </div>
      </Card>
    );
  }

  const buckets = (data?.buckets || []).filter((bucket) => {
    const key = BUCKET_PERMISSION[bucket.key];
    return !key || canRead(key);
  });
  const total = buckets.reduce((sum, bucket) => sum + bucket.count, 0);
  const money = Number(data?.money_at_risk) || 0;

  return (
    <Card className="p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-h5 font-semibold text-ink">
            {total ? total + ' thing' + (total === 1 ? ' needs' : 's need') + ' you' : 'Nothing needs you today'}
          </h2>
          <p className="mt-0.5 text-fine text-ink-3">
            Today's exceptions, in the order they cost you most.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {money > 0 && (
            <Badge variant="bad" dot>
              ₹{money.toLocaleString('en-IN')} locked in dues
            </Badge>
          )}
          <Badge variant={total ? 'warn' : 'neutral'} dot>{total} open</Badge>
        </div>
      </div>

      {buckets.length === 0 ? (
        <div className="mt-4">
          <EmptyState
            icon={CheckCircleIcon}
            title="Inbox zero"
            helper="Demos, dues, unstaffed classes and doubts will surface here as they appear."
          />
        </div>
      ) : (
        <ul className="mt-4 space-y-2.5">
          {buckets.map((bucket) => {
            const open = expanded === bucket.key;
            const shown = open ? bucket.items : bucket.items.slice(0, 2);
            return (
              <li
                key={bucket.key}
                className={'rounded-inner border p-3 ' + (SEVERITY_CLASS[bucket.severity] || SEVERITY_CLASS.neutral)}
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="text-label-sm font-semibold text-ink">
                      {bucket.label}
                      <span className="ml-2 font-mono text-fine tabular-nums text-ink-2">{bucket.count}</span>
                    </p>
                    <p className="mt-0.5 text-micro text-ink-3">{bucket.helper}</p>
                  </div>
                  <button
                    type="button"
                    onClick={() => navigate(bucket.href)}
                    className="shrink-0 rounded-ctrl px-2 py-1 text-micro font-semibold text-acc-ink transition-colors hover:bg-card cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                  >
                    Open →
                  </button>
                </div>

                {shown.length > 0 && (
                  <ul className="mt-2 space-y-1">
                    {shown.map((item, index) => (
                      <li key={index} className="flex items-baseline justify-between gap-3 rounded-ctrl bg-card/60 px-2 py-1">
                        <span className="min-w-0 truncate text-fine text-ink-2">
                          <span className="font-semibold">{item.title}</span>
                          {item.subtitle ? <span className="text-ink-3"> · {item.subtitle}</span> : null}
                        </span>
                        <span className="shrink-0 font-mono text-micro tabular-nums text-ink-4">{item.meta}</span>
                      </li>
                    ))}
                  </ul>
                )}

                {bucket.items.length > 2 && (
                  <button
                    type="button"
                    onClick={() => setExpanded(open ? null : bucket.key)}
                    aria-expanded={open}
                    className="mt-1.5 inline-flex items-center gap-1 rounded-ctrl px-1.5 py-0.5 text-micro font-semibold text-ink-3 transition-colors hover:text-ink cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                  >
                    <ChevronDownIcon className={'h-3 w-3 transition-transform ' + (open ? 'rotate-180' : '')} />
                    {open ? 'Show less' : 'Show ' + (bucket.items.length - 2) + ' more'}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
