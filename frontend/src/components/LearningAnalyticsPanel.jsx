import { useCallback, useEffect, useMemo, useState } from 'react';
import api from '../services/api';
import Card from './Card';
import Badge from './Badge';
import Button from './Button';
import EmptyState from './EmptyState';
import { SkeletonListPage } from './Skeleton';

/**
 * LearningAnalyticsPanel — who in this cohort is about to leave, and why.
 *
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * Every other screen in the product is OPERATIONAL: how many students, how
 * much money, how many classes. This is the PEDAGOGICAL one — the question a
 * teacher actually asks at a PTM ("who in my batch is slipping?"), which
 * every serious LMS answers and this one did not.
 *
 * The score is computed on the SERVER (services/features/learningAnalytics.js)
 * so that the thresholds, the weights and the definitions of "at risk" live in
 * exactly one place. The panel renders the result; it does not re-derive it.
 *
 * WHAT IS SHOWN, AND WHY EACH THING IS HERE
 *   - A risk score with the REASONS attached. A score without reasons is
 *     something a teacher learns to ignore; "attended 4 of 20 classes, 6 days
 *     since she was last here" is something they can act on.
 *   - The cohort funnel, which is the honest answer to "is this batch
 *     working?" — not "how many students are enrolled".
 *   - The cohort's weak SUBJECTS, because "40% of this batch is weak on
 *     Thermodynamics" is a lesson-plan decision, not a student decision.
 */

const LEVEL_TONE = {
  critical: { variant: 'bad', label: 'Critical' },
  high: { variant: 'bad', label: 'High risk' },
  medium: { variant: 'warn', label: 'Watch' },
  low: { variant: 'info', label: 'Low risk' },
  ok: { variant: 'ok', label: 'On track' },
};

const FUNNEL_LABEL = {
  students_attended_any: 'Attended at least one class',
  students_attended_most: 'Attended most classes',
  students_submitted_homework: 'Submitted homework',
  students_taken_a_test: 'Took a test',
};

export default function LearningAnalyticsPanel({ batchId, onInspect }) {
  // The result is stored WITH the batch it belongs to, so switching cohorts
  // never shows the previous cohort's scores for a frame — and so the effect
  // never has to reset state synchronously (which cascades a render).
  const [state, setState] = useState({ batchId: null, report: null, trends: [], error: null });
  const [onlyAtRisk, setOnlyAtRisk] = useState(true);

  // Pure loader — no state. The effect awaits it behind a cancellation guard,
  // so nothing is written synchronously and a response that lands after the
  // panel is gone is dropped. The trend request is optional: an older database
  // (before the snapshot migration) must not take the whole panel down.
  const fetchReport = useCallback(async (id) => {
    const [reportRes, trendRes] = await Promise.all([
      api.get(`/reports/learning-analytics?batch_id=${id}`),
      api.get(`/reports/learning-analytics/trend?batch_id=${id}&weeks=8`)
        .catch(() => ({ data: { students: [] } })),
    ]);
    return { report: reportRes.data, trends: trendRes.data?.students || [] };
  }, []);

  useEffect(() => {
    if (!batchId) return undefined;
    let cancelled = false;
    fetchReport(batchId)
      .then(({ report, trends }) => {
        if (cancelled) return;
        setState({ batchId, report, trends, error: null });
      })
      .catch((err) => {
        if (cancelled) return;
        setState({
          batchId,
          report: null,
          error: err?.response?.data?.error || 'Could not load the learning analytics for this batch.',
        });
      });
    return () => { cancelled = true; };
  }, [batchId, fetchReport]);

  // Only the state that belongs to the CURRENT batch is shown; anything else
  // means "still loading".
  const loading = !batchId || state.batchId !== batchId;
  const report = !loading && state.batchId === batchId ? state.report : null;
  const error = !loading && state.batchId === batchId ? state.error : null;
  const trendByStudent = useMemo(
    () => new Map((state.trends || []).map((t) => [t.student_id, t])),
    [state.trends]
  );

  const atRisk = useMemo(
    () => (report?.students || []).filter((s) => s.level === 'critical' || s.level === 'high'),
    [report]
  );

  const shown = onlyAtRisk ? atRisk : (report?.students || []);

  const cohort = useMemo(() => {
    const students = report?.students || [];
    if (!students.length) return null;
    const avg = (pick) => {
      const vals = students.map(pick).filter((v) => typeof v === 'number');
      if (!vals.length) return null;
      return vals.reduce((a, b) => a + b, 0) / vals.length;
    };
    return {
      avgAttendance: avg((s) => s.signals?.attendance_pct),
      avgScore: avg((s) => s.signals?.avg_best_score_pct),
      avgHomework: avg((s) => s.signals?.homework_pct),
    };
  }, [report]);

  if (!batchId) return null;

  if (loading) {
    return (
      <Card className="p-0 overflow-hidden" padded={false}>
        <div className="px-6 py-4 border-b border-hair">
          <h3 className="text-h5 font-semibold text-ink">Learning analytics</h3>
        </div>
        <div className="p-6">
          <SkeletonListPage rows={4} />
        </div>
      </Card>
    );
  }

  if (error) {
    return (
      <Card className="p-5">
        <EmptyState title="Learning analytics unavailable" helper={error} />
      </Card>
    );
  }

  if (!report) return null;

  const counts = report.risk_counts || {};
  const funnel = report.funnel || {};

  return (
    <Card className="p-0 overflow-hidden" padded={false}>
      {/* Header */}
      <div className="px-6 py-4 border-b border-hair flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <div>
          <h3 className="text-h5 font-semibold text-ink flex items-center gap-2">
            Learning analytics
            <Badge variant="info">At-risk</Badge>
          </h3>
          <p className="text-fine text-ink-3 mt-0.5">
            Who in this cohort is slipping, and why — scored from attendance, homework, tests, dues and engagement
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <div
            role="group"
            aria-label="Filter by risk level"
            className="inline-flex p-1 bg-slab border border-hair rounded-full gap-1"
          >
            {[
              { value: true, label: `At risk (${atRisk.length})` },
              { value: false, label: `Everyone (${report.cohort_size})` },
            ].map((pill) => {
              const active = onlyAtRisk === pill.value;
              return (
                <button
                  key={String(pill.value)}
                  type="button"
                  onClick={() => setOnlyAtRisk(pill.value)}
                  aria-pressed={active}
                  className={`px-3 py-1 rounded-full text-xs font-semibold transition-all cursor-pointer ${
                    active ? 'bg-card text-ink shadow-e-pill' : 'text-ink-3 hover:text-ink hover:bg-card/50'
                  }`}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* KPI strip */}
      <div className="grid grid-cols-2 sm:grid-cols-4 border-b border-hair">
        {[
          { label: 'Critical', value: counts.critical || 0, tone: 'text-bad' },
          { label: 'High risk', value: counts.high || 0, tone: 'text-bad' },
          { label: 'Avg attendance', value: cohort?.avgAttendance != null ? `${Math.round(cohort.avgAttendance)}%` : '—', tone: 'text-ink' },
          { label: 'Avg best score', value: cohort?.avgScore != null ? `${Math.round(cohort.avgScore)}%` : '—', tone: 'text-ink' },
        ].map((cell, i) => (
          <div
            key={cell.label}
            className={`px-6 py-4 ${i > 0 ? 'sm:border-l border-hair' : ''} ${i === 2 ? 'border-t sm:border-t-0 border-hair' : ''} ${i === 3 ? 'border-t sm:border-t-0 border-hair' : ''}`}
          >
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">{cell.label}</p>
            <p className={`text-h2 font-bold font-mono mt-1 ${cell.tone}`}>{cell.value}</p>
          </div>
        ))}
      </div>

      <div className="p-6 space-y-6">
        {/* Cohort funnel */}
        {report.cohort_size > 0 && (
          <section>
            <h4 className="text-fine uppercase tracking-[0.12em] text-ink-4 font-mono mb-2">
              Cohort engagement
            </h4>
            <div className="space-y-1.5">
              {Object.entries(FUNNEL_LABEL).map(([key, label]) => {
                const value = funnel[key] || 0;
                const pct = report.cohort_size > 0 ? Math.round((value / report.cohort_size) * 100) : 0;
                return (
                  <div key={key} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-fine sm:flex-nowrap">
                    {/* Phone: label + count share the first line and the bar
                        takes its own full-width line. The old single-line row
                        was 176px + 96px of fixed columns, which clipped on a
                        360px screen. */}
                    <span className="min-w-0 flex-1 truncate text-ink-2 sm:w-44 sm:flex-none">{label}</span>
                    <span className="shrink-0 font-mono text-ink-3 text-right sm:w-24">
                      {value}/{report.cohort_size} · {pct}%
                    </span>
                    <div className="order-last h-1.5 w-full bg-tile rounded-full overflow-hidden border border-hair sm:order-none sm:w-auto sm:flex-1">
                      <div className="h-full bg-acc rounded-full" style={{ width: `${pct}%` }} />
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* The weak subjects — the actionable part */}
        {report.mastery?.length > 0 && (
          <section>
            <h4 className="text-fine uppercase tracking-[0.12em] text-ink-4 font-mono mb-2">
              Weakest subjects in this cohort
            </h4>
            <div className="flex flex-wrap gap-2">
              {report.mastery.map((m) => (
                <div
                  key={m.subject}
                  className={`px-2.5 py-1.5 rounded-ctrl border text-micro font-mono ${
                    m.avg_accuracy_pct < 50
                      ? 'bg-bad-tint border-bad-hair text-bad-ink'
                      : 'bg-warn-tint border-warn-hair text-warn-ink'
                  }`}
                  title={`${m.students_weak} student(s) weak on this subject`}
                >
                  {m.subject} · {m.avg_accuracy_pct}%
                </div>
              ))}
            </div>
            <p className="text-micro text-ink-4 mt-2">
              Averaged across the students who are weak on each subject. A topic at the bottom of this list is a
              lesson-plan decision.
            </p>
          </section>
        )}

        {/* The at-risk list */}
        <section>
          <div className="flex items-baseline justify-between gap-2 mb-2">
            <h4 className="text-fine uppercase tracking-[0.12em] text-ink-4 font-mono">
              {onlyAtRisk ? 'Students needing attention' : 'All students, scored'}
            </h4>
            {shown.length > 0 && (
              <span className="text-micro font-mono text-ink-4">{shown.length} shown</span>
            )}
          </div>

          {shown.length === 0 ? (
            <EmptyState
              title={onlyAtRisk ? 'Nobody is flagged in this cohort' : 'No students to score yet'}
              helper={
                onlyAtRisk
                  ? 'Attendance, homework, tests, dues and engagement are all within range for every student.'
                  : 'Enrolments appear here once a batch has students.'
              }
            />
          ) : (
            <div className="space-y-2">
              {shown.map((s) => {
                const tone = LEVEL_TONE[s.level] || LEVEL_TONE.ok;
                return (
                  <div key={s.student_id} className="p-3 rounded-ctrl border border-hair bg-inset space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="text-label-sm font-semibold text-ink truncate">{s.name}</p>
                      {s.roll_number && (
                        <span className="font-mono text-micro text-ink-4">{s.roll_number}</span>
                      )}
                      <Badge variant={tone.variant} dot>{tone.label}</Badge>
                      <span className="font-mono text-micro text-ink-3">
                        risk {s.score}/100
                      </span>
                      {trendByStudent.get(s.student_id)?.direction === 'worsening' && (
                        <span className="font-mono text-micro text-bad" title="Risk score is rising">
                          ▲ {trendByStudent.get(s.student_id).label}
                        </span>
                      )}
                      {trendByStudent.get(s.student_id)?.direction === 'improving' && (
                        <span className="font-mono text-micro text-ok-ink" title="Risk score is falling">
                          ▼ {trendByStudent.get(s.student_id).label}
                        </span>
                      )}
                      {s.access_status === 'locked' && (
                        <Badge variant="bad">Access locked</Badge>
                      )}
                      {onInspect && (
                        <Button size="xs" variant="ghost" className="ml-auto" onClick={() => onInspect(s.student_id)}>
                          Inspect →
                        </Button>
                      )}
                    </div>

                    {s.reasons?.length > 0 && (
                      <ul className="space-y-0.5">
                        {s.reasons.map((r) => (
                          <li key={r} className="text-micro text-ink-3 flex items-start gap-1.5">
                            <span className="text-bad mt-[3px]">•</span>
                            <span>{r}</span>
                          </li>
                        ))}
                      </ul>
                    )}

                    {/* The raw signals, so the reasons can be checked. */}
                    <div className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-micro text-ink-4">
                      {s.signals?.attendance_pct != null && (
                        <span>attendance {s.signals.attendance_pct}%</span>
                      )}
                      {s.signals?.homework_pct != null && (
                        <span>homework {s.signals.homework_pct}%</span>
                      )}
                      {s.signals?.avg_best_score_pct != null && (
                        <span>avg score {s.signals.avg_best_score_pct}%</span>
                      )}
                      {s.signals?.assessments_taken > 0 && (
                        <span>{s.signals.assessments_taken} test(s)</span>
                      )}
                      {s.signals?.overdue_installments > 0 && (
                        <span className="text-warn">{s.signals.overdue_installments} overdue</span>
                      )}
                      {s.signals?.days_since_last_class != null && (
                        <span>last class {s.signals.days_since_last_class}d ago</span>
                      )}
                      {s.remaining_units > 0 && <span>{s.remaining_units} credits left</span>}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </Card>
  );
}
