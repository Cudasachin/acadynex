import { useState, useEffect, useMemo } from 'react';
import { Link, useParams } from 'react-router-dom';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import Segmented from '../components/Segmented';
import StatBand from '../components/StatBand';
import { PresentationIcon } from '../components/Icon';
import H5PPlayerView from '../components/H5P/H5PPlayerView';
import { SkeletonListPage } from '../components/Skeleton';
import { useAuthStore } from '../stores/authStore';
import { useConfirm } from '../hooks/useConfirm';
import api from '../services/api';
import toast from 'react-hot-toast';

/**
 * Read the outcome fields the page already receives. `user_score` is the only
 * progress signal the API exposes today; explicit completion fields are used
 * when present. Nothing here claims anything about the activity runtime.
 */
function activityOutcome(content) {
  const rawScore = content?.user_score;
  const hasScore = rawScore !== null && rawScore !== undefined && Number.isFinite(Number(rawScore)) && Number(rawScore) > 0;
  const completed = Number(content?.is_completed) > 0 || content?.completed === true || Boolean(content?.completed_at);
  if (completed) {
    return { status: 'Completed', dot: 'bg-ok', score: hasScore ? rawScore : null };
  }
  if (hasScore) {
    return { status: 'Attempted', dot: 'bg-acc', score: rawScore };
  }
  return { status: 'Not started', dot: 'bg-ink-4', score: null };
}

const secondaryLinkClass =
  'inline-flex min-h-10 items-center justify-center gap-2 rounded-full bg-card border border-hair px-5 text-sm font-semibold text-ink-2 shadow-e-card transition-all duration-200 ease-soft hover:bg-inset hover:text-ink hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:translate-y-0';

export default function StudentH5PContent() {
  const { batchId } = useParams();
  const user = useAuthStore(s => s.user);
  const [batches, setBatches] = useState([]);
  // Which pill the user tapped, or null to follow the URL / default.
  //
  // `selectedBatch` used to be state written back from an effect ("auto-select
  // batch from URL param"), which meant: one extra render on every batch load,
  // a setState in an effect, and a window where `batches` had loaded but
  // `selectedBatch` was still null so the content fetch had not been kicked off.
  // It is a pure function of (batches, URL param, user pick), so it is derived.
  const [userPickedBatchId, setUserPickedBatchId] = useState(null);
  const confirm = useConfirm();
  const switchCohort = async (value) => {
    // An open activity may hold an unsubmitted attempt. H5P only reports
    // completion, never progress, so "an activity is on screen" is the only
    // in-progress signal available — and switching cohorts closes it.
    if (selectedContent) {
      const leave = await confirm({
        title: 'Leave this activity?',
        message: 'An attempt may be in progress. It will not be saved.',
        confirmLabel: 'Switch cohort',
      });
      if (!leave) return;
    }
    setUserPickedBatchId(value);
    setSelectedContent(null);
  };
  const [contents, setContents] = useState([]);
  const [loadingBatches, setLoadingBatches] = useState(true);
  const [loadingContents, setLoadingContents] = useState(false);
  const [selectedContent, setSelectedContent] = useState(null);

  const checkIsCompleted = (b) => {
    if (!b) return false;
    return b.status === 'completed' ||
      (b.end_date && new Date(b.end_date) < new Date()) ||
      (parseFloat(b.total_units) > 0 && parseFloat(b.used_units) >= parseFloat(b.total_units));
  };

  const selectedBatch = useMemo(() => {
    // An explicit user choice wins, as long as that batch still exists.
    if (userPickedBatchId != null) {
      const picked = batches.find(b => String(b.id) === String(userPickedBatchId));
      if (picked) return picked;
    }
    // Otherwise honour ?batchId=, then fall back to the first enrolled batch.
    if (batchId) {
      const byParam = batches.find(b => String(b.id) === String(batchId));
      if (byParam) return byParam;
    }
    return batches[0] || null;
  }, [batches, batchId, userPickedBatchId]);

  // Demo and already-completed cohorts stay readable even when access_status is
  // 'locked' — the same carve-out the old in-effect guard applied.
  const canReadContents = !!selectedBatch && !(
    selectedBatch.access_status === 'locked' &&
    !selectedBatch.is_demo_batch &&
    !selectedBatch.name?.toLowerCase().includes('demo') &&
    !checkIsCompleted(selectedBatch)
  );

  // ── loaders (pure: no state writes) ───────────────────────────────────────
  const loadBatches = async () => {
    const res = await api.get(`/batches/student/${user.id}/batches`);
    return res.data.batches || [];
  };

  const loadContents = async (batch) => {
    const res = await api.get(`/h5p/batch/${batch.id}`);
    return res.data.h5pContent || [];
  };

  // Locked / deactivated cohorts are gated by the render (it already branches on
  // both before it reaches the activity list), so there is no need to blank
  // `contents` from inside the effect — doing that was a synchronous setState
  // that also raced the in-flight request for the previously selected batch.
  const contentsBlocked = !!selectedBatch && !canReadContents;

  useEffect(() => {
    let cancelled = false;
    loadBatches()
      .then((list) => { if (!cancelled) setBatches(list); })
      .catch(() => { if (!cancelled) toast.error('Failed to load batches'); })
      .finally(() => { if (!cancelled) setLoadingBatches(false); });
    return () => { cancelled = true; };
    // `loadBatches` closes over `user.id`, which is the signed-in user and does
    // not change while this page is mounted; mount-only is the intended trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!selectedBatch || contentsBlocked) return undefined;
    const batch = selectedBatch;
    let cancelled = false;
    setLoadingContents(true);
    loadContents(batch)
      .then((list) => { if (!cancelled) setContents(list); })
      .catch(() => { if (!cancelled) toast.error('Failed to load content'); })
      .finally(() => { if (!cancelled) setLoadingContents(false); });
    return () => { cancelled = true; };
  }, [selectedBatch, contentsBlocked]);

  const kpiStats = [
    { label: 'Available Modules', value: contents.length },
    { label: 'Quizzes', value: contents.filter(c => c.is_quiz).length, tone: 'text-acc' },
    { label: 'Interactive Lessons', value: contents.filter(c => c.is_lesson).length, tone: 'text-ok' },
    {
      label: 'Attempted',
      value: contents.filter(c => activityOutcome(c).status !== 'Not started').length,
      tone: 'text-acc',
    },
  ];

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Interactive Modules</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">Interactive Learning</h1>
            <p className="text-body-sm text-ink-3 mt-1">Complete interactive activities and quizzes to reinforce your lessons</p>
          </div>
        </div>

        <StatBand stats={kpiStats} items={kpiStats} />

        {/* Batch Selector — the shared Segmented control used across student pages */}
        {(!batchId || !selectedBatch) && (
          <Card className="p-4">
            <p className="text-micro font-bold uppercase tracking-[0.12em] text-ink-3 mb-2.5 font-mono">Select Active Cohort</p>
            {loadingBatches ? <SkeletonListPage rows={4} /> : batches.length === 0 ? (
              <p className="text-sm text-ink-4">No batches enrolled</p>
            ) : batches.length === 1 ? (
              <p className="text-sm text-ink-3">
                Cohort <span className="font-semibold text-ink">{batches[0].name}</span>
              </p>
            ) : (
              <div className="overflow-x-auto max-w-full pb-1">
                <Segmented
                  ariaLabel="Select cohort for interactive activities"
                  size="sm"
                  value={selectedBatch ? String(selectedBatch.id) : ''}
                  onChange={(value) => {
                    switchCohort(value);
                  }}
                  options={batches.map((b) => {
                    const completed = checkIsCompleted(b);
                    const meta = [b.language, b.level].filter(Boolean).join(' ');
                    return {
                      value: String(b.id),
                      label: meta ? `${b.name} (${meta})` : b.name,
                      dot: b.status === 'deactivated' ? 'warn' : completed ? 'ok' : undefined,
                    };
                  })}
                />
              </div>
            )}
          </Card>
        )}

        {selectedContent ? (
          <div>
            <button
              type="button"
              onClick={() => setSelectedContent(null)}
              aria-label={`Back to activities for ${selectedBatch?.name || 'this cohort'}`}
              className="mb-4 inline-flex min-h-10 items-center gap-2 rounded-ctrl px-1 text-sm font-bold text-ink-2 cursor-pointer transition-all duration-200 ease-soft hover:text-ink hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:translate-y-0"
            >
              ← Back to Activities
            </button>
            <H5PPlayerView
              content={selectedContent}
              onComplete={({ score }) => {
                toast.success(`Activity completed! Score: ${Math.round(score * 100)}%`);
                const max = Number(selectedContent.max_score) > 0 ? Number(selectedContent.max_score) : 100;
                const earned = Math.round(score * max * 100) / 100;
                const passed = earned >= max * 0.7;
                setContents((prev) => prev.map((c) => (
                  String(c.id) === String(selectedContent.id)
                    ? { ...c, is_completed: passed ? 1 : c.is_completed, user_score: earned }
                    : c
                )));
              }}
            />
            <div className="mt-4">
              <button
                type="button"
                onClick={() => setSelectedContent(null)}
                aria-label={`Back to activities for ${selectedBatch?.name || 'this cohort'}`}
                className="w-full min-h-11 inline-flex items-center justify-center rounded-ctrl bg-tile text-ink-2 font-bold text-sm cursor-pointer transition-all duration-200 ease-soft hover:bg-tiledeep hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:translate-y-0"
              >
                ← Back to Activities
              </button>
            </div>
          </div>
        ) : !selectedBatch ? (
          <Card>
            <EmptyState
              icon={PresentationIcon}
              title={batches.length === 0 ? 'No cohorts yet' : 'Select a cohort'}
              helper={
                batches.length === 0
                  ? 'Interactive activities are organised by cohort. Once you enrol in a course, its quizzes and lessons will appear here.'
                  : 'Choose a cohort above to see the interactive activities published for it.'
              }
              action={
                batches.length === 0 ? (
                  <Link to="/dashboard/courses" className={secondaryLinkClass}>
                    Browse Catalog
                  </Link>
                ) : undefined
              }
            />
          </Card>
        ) : selectedBatch.status === 'deactivated' ? (
          <div className="p-8 bg-inset border border-hair border-l-4 border-l-bad rounded-card text-center max-w-md mx-auto flex flex-col items-center">
            <div className="w-12 h-12 bg-card text-bad-ink rounded-ctrl flex items-center justify-center mb-3 border border-hair">
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M18.364 18.364A9 9 0 005.636 5.636m12.728 12.728A9 9 0 015.636 5.636m12.728 12.728L5.636 5.636" />
              </svg>
            </div>
            <h3 className="text-h4 font-bold text-ink mb-2">Access Restricted</h3>
            <p className="text-sm text-ink-3 mb-4">
              You are restricted from <strong className="text-ink">{selectedBatch.name}</strong>. Contact us if you need help.
            </p>
            <button
              type="button"
              onClick={() => window.open('https://wa.me/918595623713?text=' + encodeURIComponent(`Hi, I need help with restricted interactive content in batch: ${selectedBatch.name}`), '_blank', 'noopener,noreferrer')}
              className={`inline-flex min-h-11 items-center justify-center rounded-ctrl bg-bad px-6 text-sm font-bold text-on-bad cursor-pointer transition-all duration-200 ease-soft hover:bg-bad-ink hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:translate-y-0`}
            >
              Contact Us
            </button>
          </div>
        ) : (selectedBatch.access_status === 'locked' && !selectedBatch.is_demo_batch && !selectedBatch.name?.toLowerCase().includes('demo') && !checkIsCompleted(selectedBatch)) ? (
          <div className="p-8 bg-inset border border-hair border-l-4 border-l-warn rounded-card text-center max-w-md mx-auto flex flex-col items-center">
            <div className="w-12 h-12 bg-card text-warn-ink rounded-ctrl flex items-center justify-center mb-3 border border-hair">
              <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M10 9v6m4-6v6m7-3a9 9 0 11-18 0 9 9 0 0118 0z" />
              </svg>
            </div>
            <h3 className="text-h4 font-bold text-ink mb-2">Batch On Hold</h3>
            <p className="text-sm text-ink-3 mb-4">
              Interactive content is unavailable while your batch is on hold. Please contact admin to replenish credits.
            </p>
            <button
              type="button"
              onClick={() => window.open('https://wa.me/918595623713?text=' + encodeURIComponent(`Hi, I need help with my batch on hold: ${selectedBatch.name}. I want to unlock interactive content.`), '_blank', 'noopener,noreferrer')}
              className={`inline-flex min-h-11 items-center justify-center rounded-ctrl bg-warn px-6 text-sm font-bold text-on-warn cursor-pointer transition-all duration-200 ease-soft hover:bg-warn-ink hover:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:translate-y-0`}
            >
              Contact Admin to Unlock
            </button>
          </div>
        ) : (
          <Card className="p-5">
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-h5 font-bold">Activities: {selectedBatch.name}</h3>
              <span className="text-xs text-ink-4 font-mono tabular-nums">{contents.length} activities</span>
            </div>
            {loadingContents ? (
              <SkeletonListPage rows={4} />
            ) : contents.length === 0 ? (
              <EmptyState
                icon={PresentationIcon}
                title="No interactive activities yet"
                helper={`Quizzes and interactive lessons published for ${selectedBatch.name} will appear here. Each card opens the activity and shows your score once you have attempted it.`}
                action={
                  <Link to="/dashboard/study-materials" className={secondaryLinkClass}>
                    Browse study materials
                  </Link>
                }
              />
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {contents.map(c => {
                  const outcome = activityOutcome(c);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setSelectedContent(c)}
                      aria-label={`Open ${c.is_quiz ? 'quiz' : 'interactive lesson'} "${c.title}" for ${selectedBatch.name}${outcome.status !== 'Not started' ? `, ${outcome.status}` : ''}`}
                      className="group p-4 rounded-card border border-hair bg-card text-left cursor-pointer transition-all duration-200 ease-soft hover:-translate-y-0.5 hover:border-acc/40 hover:shadow-e-pill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:translate-y-0 active:shadow-e-card"
                    >
                      <div className="flex items-start gap-3">
                        <div className="w-10 h-10 rounded-ctrl bg-inset text-ink-3 flex items-center justify-center shrink-0 border border-hair group-hover:bg-tile group-hover:text-acc-ink transition-colors">
                          {c.is_quiz ? (
                            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2" aria-hidden="true">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M8.228 9c.549-1.165 2.03-2 3.772-2 2.21 0 4 1.343 4 3 0 1.4-1.278 2.575-3.006 2.907-.542.104-.994.54-.994 1.093m0 3h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
                            </svg>
                          ) : (
                            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2" aria-hidden="true">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.168.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
                            </svg>
                          )}
                        </div>
                        <div className="flex-1 min-w-0">
                          <h4 className="font-bold text-label-sm truncate text-ink group-hover:text-acc-ink transition-colors">{c.title}</h4>
                          {c.description && <p className="text-xs text-ink-4 mt-0.5 line-clamp-2 leading-relaxed">{c.description}</p>}
                          <div className="flex flex-wrap items-center gap-2 mt-2.5">
                            {c.is_quiz && (
                              <span className="inline-flex items-center gap-1.5 text-micro bg-inset text-ink-2 px-2.5 py-0.5 rounded-full font-bold border border-hair">
                                <span className="w-1.5 h-1.5 rounded-full bg-acc" aria-hidden="true" /> Quiz
                              </span>
                            )}
                            {c.is_lesson && (
                              <span className="inline-flex items-center gap-1.5 text-micro bg-inset text-ink-2 px-2.5 py-0.5 rounded-full font-bold border border-hair">
                                <span className="w-1.5 h-1.5 rounded-full bg-ok" aria-hidden="true" /> Lesson
                              </span>
                            )}
                            <span className="inline-flex items-center gap-1.5 text-micro bg-inset text-ink-2 px-2.5 py-0.5 rounded-full font-bold border border-hair">
                              <span className={`w-1.5 h-1.5 rounded-full ${outcome.dot}`} aria-hidden="true" />
                              {outcome.status}
                              {outcome.score !== null && (
                                <span className="font-mono tabular-nums">· Score {outcome.score}</span>
                              )}
                            </span>
                          </div>
                        </div>
                      </div>
                      <div className="mt-3 pt-2.5 border-t border-hair flex items-center justify-between gap-2">
                        <span className="text-micro font-semibold text-acc-ink">
                          {outcome.status === 'Completed'
                            ? 'Review activity'
                            : outcome.status === 'Attempted'
                              ? 'Continue activity'
                              : 'Start activity'}
                        </span>
                        <svg
                          className="w-4 h-4 text-ink-4 transition-transform duration-200 group-hover:translate-x-0.5 group-hover:text-acc-ink"
                          fill="none"
                          stroke="currentColor"
                          viewBox="0 0 24 24"
                          strokeWidth="2.5"
                          aria-hidden="true"
                        >
                          <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                        </svg>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </Card>
        )}
      </div>
    </DashboardLayout>
  );
}
