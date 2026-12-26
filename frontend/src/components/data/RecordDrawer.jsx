import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, RefreshCw, ArrowRight, ArrowUp, ArrowDown } from 'lucide-react';
import Button from '../Button';
import Alert from '../ui/Alert';
import useDialog from '../../hooks/useDialog';
import { Sparkline } from './micro';
import { tone } from './tones';
import { initials, avatarTone } from './tones';

/**
 * RecordDrawer — the story of one row.
 *
 * Opens from the right so the grid stays visible for comparison. Content comes
 * from the `/peek` endpoint in a single round trip and is rendered from a
 * generic shape (kpis, trend, timeline, related), so every entity — a student,
 * a cohort, an enrolment — uses the same component.
 *
 * It is a drawer, not a dialog: centring it would hide the very column the row
 * came from, so the panel keeps its own geometry and takes the shared dialog
 * contract (Escape, focus trap, focus return) from `useDialog` instead of
 * re-implementing it here. The close animation is 200 ms; the panel unmounts
 * after it.
 */
export default function RecordDrawer({
  open,
  onClose,
  loading = false,
  error = null,
  data = null,
  onRetry,
  actions = null,
  width = 'max-w-[540px]',
}) {
  const panelRef = useRef(null);
  const [mounted, setMounted] = useState(open);
  const [shown, setShown] = useState(false);

  // Flip the mount/unmount flags during render (previous-value comparison),
  // not in the effect: setState synchronously right after render is what
  // set-state-in-effect flags. The timed halves — enter frame, 220 ms exit
  // delay — stay in the effect below because they are timers, not state
  // derivations.
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setMounted(true);
    else setShown(false);
  }

  useEffect(() => {
    if (open) {
      const raf = requestAnimationFrame(() => setShown(true));
      return () => cancelAnimationFrame(raf);
    }
    const t = setTimeout(() => setMounted(false), 220);
    return () => clearTimeout(t);
  }, [open]);

  // The page behind must stop scrolling while the drawer is up. Restoring the
  // previous value (rather than clearing it) keeps a dialog that was open
  // underneath locked.
  useEffect(() => {
    if (!open) return undefined;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [open]);

  useDialog({ open, onClose, contentRef: panelRef });

  if (!mounted) return null;

  const subject = data?.subject;
  const kpis = data?.kpis || [];
  const trend = data?.trend;
  const timeline = data?.timeline || [];
  const related = data?.related || [];

  // Portal: a fixed overlay rendered inside a page whose ancestor carries a
  // transform anchors to that box, not the viewport. Modal already portals.
  return createPortal((
    <div className="fixed inset-0 z-drawer" role="presentation">
      {/* Nothing in this drawer is editable, so a click on the scrim cannot
          destroy typed work — it only puts the row back. */}
      <div
        className={`absolute inset-0 bg-scrim backdrop-blur-xs transition-opacity duration-200 ${
          shown ? 'opacity-100' : 'opacity-0'
        }`}
        onClick={onClose}
        aria-hidden="true"
      />
      <aside
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={subject?.name ? `Details for ${subject.name}` : 'Record details'}
        tabIndex={-1}
        className={`absolute right-0 top-0 h-full w-full ${width} bg-card shadow-e-slab border-l border-hair
          transition-transform duration-200 ease-soft ${shown ? 'translate-x-0' : 'translate-x-full'}
          flex flex-col`}
      >
        {/* Header */}
        <header className="shrink-0 px-5 pt-5 pb-4 border-b border-hair">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-center gap-3 min-w-0">
              {subject ? (
                <span
                  className={`shrink-0 w-11 h-11 rounded-full flex items-center justify-center text-xs font-semibold ${avatarTone(
                    subject.name
                  )}`}
                  aria-hidden="true"
                >
                  {initials(subject.name)}
                </span>
              ) : (
                <span className="shrink-0 w-11 h-11 rounded-full bg-inset animate-pulse" />
              )}
              <div className="min-w-0">
                <h2 className="text-h5 font-semibold text-ink truncate">
                  {subject?.name || (loading ? 'Loading…' : '—')}
                </h2>
                <p className="text-fine text-ink-3 truncate">
                  {[subject?.subtitle, subject?.meta].filter(Boolean).join(' · ') || '\u00a0'}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close details"
              className="shrink-0 w-8 h-8 rounded-full flex items-center justify-center text-ink-3 hover:bg-inset hover:text-ink transition-colors cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
            >
              <X className="w-4 h-4" aria-hidden="true" />
            </button>
          </div>

          {actions && <div className="mt-4 flex flex-wrap items-center gap-2">{actions}</div>}
        </header>

        <div className="flex-1 overflow-y-auto">
          {loading && (
            <div className="p-5 space-y-4">
              <div className="grid grid-cols-2 gap-3">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="h-[74px] rounded-inner bg-inset animate-pulse" />
                ))}
              </div>
              <div className="h-[120px] rounded-inner bg-inset animate-pulse" />
              <div className="h-[180px] rounded-inner bg-inset animate-pulse" />
            </div>
          )}

          {!loading && error && (
            <div className="p-5">
              <Alert
                tone="bad"
                title="Could not load this record"
                action={
                  onRetry && (
                    <Button size="sm" variant="secondary" onClick={onRetry}>
                      <RefreshCw className="w-3.5 h-3.5" aria-hidden="true" /> Try again
                    </Button>
                  )
                }
              >
                {error}
              </Alert>
            </div>
          )}

          {!loading && !error && data && (
            <div className="p-5 space-y-6">
              {/* KPI strip */}
              {kpis.length > 0 && (
                <div className="grid grid-cols-2 gap-3">
                  {kpis.map((k) => {
                    const t = tone(k.tone);
                    const deltaUp = Number(k.delta) > 0;
                    return (
                      <div key={k.key || k.label} className={`rounded-inner p-3 ${t.tint}`}>
                        <p className={`text-micro font-mono uppercase tracking-[0.12em] ${t.ink} opacity-80`}>
                          {k.label}
                        </p>
                        <p className="mt-1.5 flex items-baseline gap-1">
                          <span className={`text-h2 font-semibold tabular-nums leading-none ${t.ink}`}>
                            {k.value === null || k.value === undefined
                              ? '—'
                              : Number(k.value).toLocaleString('en-IN')}
                          </span>
                          {k.unit && k.value !== null && k.value !== undefined && (
                            <span className={`text-micro ${t.ink} opacity-70`}>{k.unit}</span>
                          )}
                        </p>
                        {k.delta !== undefined && k.delta !== null && (
                          <p className={`mt-1 flex items-center gap-1 text-micro font-mono ${t.ink} opacity-80`}>
                            <span className="inline-flex items-center gap-0.5 font-semibold">
                              {deltaUp ? (
                                <ArrowUp className="h-3 w-3" aria-hidden="true" />
                              ) : (
                                <ArrowDown className="h-3 w-3" aria-hidden="true" />
                              )}
                              <span className="sr-only">{deltaUp ? 'up' : 'down'}</span>
                              {Math.abs(Number(k.delta))}
                              {k.unit}
                            </span>
                            <span>vs last</span>
                          </p>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Trend */}
              {trend && trend.points?.length > 0 && (
                <section>
                  <div className="flex items-baseline justify-between gap-2 mb-2">
                    <h3 className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4">{trend.label}</h3>
                    <span className="text-micro text-ink-3 tabular-nums">
                      {(() => {
                        const vals = trend.points.map((p) => p.value).filter((v) => v !== null);
                        return vals.length ? `${vals[vals.length - 1]}${trend.unit || ''}` : '—';
                      })()}
                    </span>
                  </div>
                  <div className="rounded-inner bg-inset/60 p-3">
                    <span className="block" aria-hidden="true">
                      <Sparkline points={trend.points} width={460} height={64} toneName="ok" className="w-full" />
                    </span>
                    <div className="mt-1 flex justify-between text-micro font-mono text-ink-4">
                      <span>{trend.points[0]?.label}</span>
                      <span>{trend.points[trend.points.length - 1]?.label}</span>
                    </div>
                  </div>
                </section>
              )}

              {/* Timeline */}
              {timeline.length > 0 && (
                <section>
                  <h3 className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4 mb-3">Recent activity</h3>
                  <ol className="space-y-3">
                    {timeline.map((item, i) => {
                      const t = tone(item.kind === 'payment' ? 'lilac' : item.kind === 'class' ? 'info' : 'warn');
                      return (
                        <li key={i} className="flex gap-3">
                          <span className="relative flex flex-col items-center shrink-0 pt-1">
                            <span className={`w-2 h-2 rounded-full ${t.dot}`} aria-hidden="true" />
                            {i < timeline.length - 1 && <span className="w-px flex-1 bg-hair mt-1" aria-hidden="true" />}
                          </span>
                          <div className="min-w-0 pb-1">
                            <p className="text-fine font-medium text-ink truncate">{item.title}</p>
                            <p className="text-micro text-ink-4">
                              {item.at ? new Date(item.at).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''}
                              {item.meta ? ` · ${item.meta}` : ''}
                            </p>
                          </div>
                        </li>
                      );
                    })}
                  </ol>
                </section>
              )}

              {/* Related */}
              {related.filter((r) => r.items?.length > 0).map((group) => (
                <section key={group.label}>
                  <h3 className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4 mb-2">{group.label}</h3>
                  <ul className="rounded-inner border border-hair divide-y divide-hair overflow-hidden">
                    {group.items.map((item, i) => (
                      <li key={item.id ?? i} className="flex items-center justify-between gap-3 px-3 py-2.5">
                        <div className="min-w-0">
                          <p className="text-fine font-medium text-ink truncate">{item.title}</p>
                          {item.meta && <p className="text-micro text-ink-4 truncate">{item.meta}</p>}
                        </div>
                        <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${tone(item.tone).dot}`} aria-hidden="true" />
                      </li>
                    ))}
                  </ul>
                </section>
              ))}
            </div>
          )}
        </div>

        {data && (
          <footer className="shrink-0 px-5 py-3 border-t border-hair flex items-center justify-between gap-3">
            <p className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4">Live record</p>
            <button
              type="button"
              onClick={onClose}
              className="inline-flex cursor-pointer items-center gap-1 rounded-ctrl text-fine font-semibold text-acc-ink hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
            >
              Back to list <ArrowRight className="w-3 h-3" aria-hidden="true" />
            </button>
          </footer>
        )}
      </aside>
    </div>
  ), document.body);
}
