import PageShell from '../components/PageShell';
import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { Eye, Flag, RefreshCw, ShieldCheck, TriangleAlert } from 'lucide-react';
import api from '../services/api';
import Button from '../components/Button';
import Input from '../components/Input';
import Select from '../components/ui/Select';
import Badge from '../components/Badge';
import DataGrid from '../components/data/DataGrid';
import LoadingSpinner from '../components/LoadingSpinner';
import EmptyState from '../components/EmptyState';
import Modal from '../components/Modal';
import { useAuthStore } from '../stores/authStore';

const STRINGS = {
  title: 'Proctor dashboard',
  staffSub: 'Live integrity feed per paper, human review queue, and consent receipts.',
  studentSub: 'Your proctoring status: consent receipts and flags recorded against your attempts.',
  paperLabel: 'Paper',
  paperPlaceholder: 'Select a paper',
  papersFailed: 'Could not load papers.',
  papersEmpty: 'No papers found',
  papersEmptyHelper: 'Papers assigned to you will appear here.',
  refresh: 'Refresh',
  autoRefresh: 'Auto-refresh every 15s',
  feedTitle: 'Live attempt feed',
  feedFailed: 'Could not load the live feed.',
  feedLoading: 'Loading live feed…',
  feedEmpty: 'No integrity events yet',
  feedEmptyHelper: 'Tab switches, fullscreen exits and pastes appear here while students write.',
  queueTitle: 'Flag review queue',
  queueFailed: 'Could not load the review queue.',
  queueLoading: 'Loading review queue…',
  queueEmpty: 'No flagged attempts',
  queueEmptyHelper: 'Attempts with integrity signals will appear here, highest points first.',
  integrityOff: 'Integrity recording is not enabled for this paper.',
  filterAll: 'All',
  filterPending: 'Pending',
  filterCleared: 'Cleared',
  filterFlagged: 'Flagged',
  reviewNote: 'Review note (optional)',
  reviewNotePlaceholder: 'What did you see? e.g. verified via webcam log',
  acknowledge: 'Acknowledge',
  escalate: 'Escalate',
  resetReview: 'Reset',
  reviewSaved: 'Review saved.',
  reviewFailed: 'Could not save the review.',
  consentTitle: 'Proctor consent records',
  consentFailed: 'Could not load consent records.',
  consentLoading: 'Loading consent records…',
  consentEmpty: 'No consent receipts yet',
  consentEmptyHelper: 'Receipts appear here once consent is recorded for this paper.',
  consentMineTitle: 'My proctor consent',
  consentSave: 'Save my consent',
  consentYes: 'I consent',
  consentNo: 'I decline',
  consentSaved: 'Consent receipt saved.',
  consentFailedSave: 'Could not save consent.',
  myFlagsTitle: 'Flags against my attempts',
  myFlagsHelper: 'Weighted score out of 100. Lower means more suspicious. Only your own attempts are visible.',
  attemptLabel: 'Attempt ID',
  attemptPlaceholder: 'e.g. 101',
  loadFlags: 'Load flags',
  flagsFailed: 'Could not load flags for this attempt.',
  flagsEmpty: 'No weighted flags',
  flagsEmptyHelper: 'This attempt has no scored integrity events.',
  score: 'Integrity score',
  points: 'Flag points',
  myTestsFailed: 'Could not load your papers.',
  myConsentsFailed: 'Could not load your consent receipts.',
  fullscreenTitle: 'Fullscreen reminder',
  fullscreenBody: 'Ask students to stay in fullscreen for the whole paper. Every fullscreen exit is logged to the feed and lowers the attempt integrity score.',
  colTime: 'Time',
  colStudent: 'Student',
  colAttempt: 'Attempt',
  colEvent: 'Event',
  colDetail: 'Detail',
  colReason: 'Signal',
  colCount: 'Events',
  colPoints: 'Points',
  colSeverity: 'Severity',
  severityHigh: 'High',
  severityMedium: 'Medium',
  severityLow: 'Low',
  capped: 'capped',
};

const REVIEW_TONE = { pending: 'warn', cleared: 'ok', flagged: 'bad' };

const POLL_MS = 15000;

function severityOf(points) {
  if (points >= 30) return { label: STRINGS.severityHigh, tone: 'bg-bad text-on-bad' };
  if (points >= 10) return { label: STRINGS.severityMedium, tone: 'bg-warn text-on-warn' };
  return { label: STRINGS.severityLow, tone: 'bg-inset text-ink-2 border border-hair' };
}

function fmtTime(v) {
  if (!v) return '—';
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString();
}

function errMsg(err, fallback) {
  return err?.response?.data?.error || fallback;
}

export default function ProctorDashboardPage({ embedded = false } = {}) {
  const role = useAuthStore((s) => s.user?.role);
  const isStudent = role === 'student';

  return (
    <PageShell embedded={embedded}>
      <div className="mx-auto max-w-6xl space-y-6 p-4 sm:p-6">
        <header>
          <h1 className="text-h3 font-semibold text-ink">{STRINGS.title}</h1>
          <p className="mt-1 text-body text-ink-3">{isStudent ? STRINGS.studentSub : STRINGS.staffSub}</p>
        </header>
        {isStudent ? <StudentProctorView /> : <StaffProctorView role={role} />}
      </div>
    </PageShell>
  );
}

/* ── Staff: admin sees every paper, teacher sees their own (scoped server-side) ── */

function StaffProctorView({ role }) {
  const [papers, setPapers] = useState([]);
  const [papersLoading, setPapersLoading] = useState(true);
  const [papersError, setPapersError] = useState('');
  const [assessmentId, setAssessmentId] = useState('');
  const [feed, setFeed] = useState([]);
  const [feedLoading, setFeedLoading] = useState(false);
  const [feedError, setFeedError] = useState('');
  const [auto, setAuto] = useState(true);
  const [queue, setQueue] = useState(null);
  const [queueLoading, setQueueLoading] = useState(false);
  const [queueError, setQueueError] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');
  const [reviewing, setReviewing] = useState(null);
  const [reviewNote, setReviewNote] = useState('');
  const [reviewSaving, setReviewSaving] = useState(false);
  const [consents, setConsents] = useState([]);
  const [consentsLoading, setConsentsLoading] = useState(false);
  const [consentsError, setConsentsError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setPapersLoading(true);
    api.get('/assessments', { params: { per_page: 100 } })
      .then(({ data }) => {
        if (cancelled) return;
        const list = data?.assessments || [];
        setPapers(list);
        setPapersError('');
        if (list.length > 0) setAssessmentId((prev) => prev || String(list[0].id));
      })
      .catch((err) => { if (!cancelled) setPapersError(errMsg(err, STRINGS.papersFailed)); })
      .finally(() => { if (!cancelled) setPapersLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const loadPaper = useCallback(async (id, silent = false) => {
    if (!id) return;
    if (!silent) {
      setFeedLoading(true); setQueueLoading(true); setConsentsLoading(true);
      setFeedError(''); setQueueError(''); setConsentsError('');
    }
    try {
      const [feedRes, queueRes, consentRes] = await Promise.allSettled([
        api.get(`/proctoring/live/${id}`, { params: { limit: 100 } }),
        api.get(`/assessments/${id}/integrity`),
        api.get('/proctoring/consents', { params: { assessment_id: id } }),
      ]);
      if (feedRes.status === 'fulfilled') {
        setFeed(Array.isArray(feedRes.value.data) ? feedRes.value.data : []);
        setFeedError('');
      } else {
        setFeedError(errMsg(feedRes.reason, STRINGS.feedFailed));
      }
      if (queueRes.status === 'fulfilled') {
        setQueue(queueRes.value.data);
        setQueueError('');
      } else {
        setQueueError(errMsg(queueRes.reason, STRINGS.queueFailed));
      }
      if (consentRes.status === 'fulfilled') {
        setConsents(Array.isArray(consentRes.value.data) ? consentRes.value.data : []);
        setConsentsError('');
      } else {
        setConsentsError(errMsg(consentRes.reason, STRINGS.consentFailed));
      }
    } finally {
      if (!silent) { setFeedLoading(false); setQueueLoading(false); setConsentsLoading(false); }
    }
  }, []);

  useEffect(() => {
    if (assessmentId) loadPaper(assessmentId, false);
  }, [assessmentId, loadPaper]);

  useEffect(() => {
    if (!auto || !assessmentId) return undefined;
    const t = setInterval(() => loadPaper(assessmentId, true), POLL_MS);
    return () => clearInterval(t);
  }, [auto, assessmentId, loadPaper]);

  const saveReview = async (attemptId, status) => {
    setReviewSaving(true);
    try {
      await api.post(`/assessments/${assessmentId}/integrity/${attemptId}/review`, {
        status,
        note: reviewNote.trim() || null,
      });
      toast.success(STRINGS.reviewSaved);
      setReviewing(null);
      setReviewNote('');
      loadPaper(assessmentId, true);
    } catch (err) {
      toast.error(errMsg(err, STRINGS.reviewFailed));
    } finally {
      setReviewSaving(false);
    }
  };

  const visibleAttempts = useMemo(() => {
    const list = queue?.attempts || [];
    if (statusFilter === 'all') return list;
    return list.filter((a) => (a.review?.status || 'pending') === statusFilter);
  }, [queue, statusFilter]);

  const feedColumns = useMemo(() => ([
    { key: 'occurred_at', header: STRINGS.colTime, render: (e) => <span className="whitespace-nowrap text-body-sm">{fmtTime(e.occurred_at)}</span> },
    { key: 'student_name', header: STRINGS.colStudent, render: (e) => e.student_name || `#${e.student_id}` },
    { key: 'attempt_id', header: STRINGS.colAttempt, render: (e) => `#${e.attempt_id}` },
    {
      key: 'event_type',
      header: STRINGS.colEvent,
      render: (e) => (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-inset px-2.5 py-1 font-mono text-micro text-ink-2">
          <Eye className="h-3 w-3" aria-hidden="true" />{e.event_type}
        </span>
      ),
    },
    {
      key: 'detail',
      header: STRINGS.colDetail,
      render: (e) => (
        <span className="block max-w-xs truncate font-mono text-micro text-ink-3">
          {e.detail && e.detail.original_type ? e.detail.original_type : '—'}
        </span>
      ),
    },
  ]), []);


  return (
    <div className="space-y-6">
      <section className="rounded-card border border-hair bg-card p-5 sm:p-6">
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-56 flex-1">
            {papersLoading ? (
              <LoadingSpinner message={STRINGS.queueLoading} />
            ) : papersError ? (
              <p className="text-body-sm text-bad" role="alert">{papersError}</p>
            ) : (
              <Select label={`${STRINGS.paperLabel} · ${role === 'admin' ? 'all papers' : 'my papers'}`} value={assessmentId} onChange={(e) => setAssessmentId(e.target.value)}>
                {papers.length === 0 && <option value="">{STRINGS.papersEmpty}</option>}
                {papers.map((p) => (
                  <option key={p.id} value={p.id}>
                    #{p.id} · {p.title || p.subject || 'Untitled'} {p.batch_name ? `· ${p.batch_name}` : ''}
                  </option>
                ))}
              </Select>
            )}
          </div>
          <Button variant="primary" size="sm" onClick={() => loadPaper(assessmentId, false)} loading={feedLoading || queueLoading}>
            <RefreshCw className="h-4 w-4" aria-hidden="true" /> {STRINGS.refresh}
          </Button>
          <label className="flex cursor-pointer items-center gap-2 pb-2 text-body-sm text-ink-2" htmlFor="proctor-auto">
            <input
              id="proctor-auto"
              type="checkbox"
              checked={auto}
              onChange={(e) => setAuto(e.target.checked)}
              className="h-4 w-4 accent-[var(--color-acc)]"
            />
            {STRINGS.autoRefresh}
          </label>
        </div>
        {!papersLoading && !papersError && papers.length === 0 && (
          <div className="mt-4"><EmptyState icon={Eye} title={STRINGS.papersEmpty} helper={STRINGS.papersEmptyHelper} /></div>
        )}
      </section>

      {assessmentId && (
        <>
          <section className="rounded-card border border-hair bg-card p-5 sm:p-6">
            <h2 className="mb-2 text-h5 font-semibold text-ink">{STRINGS.feedTitle}</h2>
            {feedLoading ? (
              <LoadingSpinner message={STRINGS.feedLoading} />
            ) : feedError ? (
              <p className="text-body-sm text-bad" role="alert">{feedError}</p>
            ) : feed.length === 0 ? (
              <EmptyState icon={Eye} title={STRINGS.feedEmpty} helper={STRINGS.feedEmptyHelper} />
            ) : (
              <DataGrid columns={feedColumns} rows={feed} rowKey="id" ariaLabel={STRINGS.feedTitle} density="compact" />
            )}
          </section>

          <section className="rounded-card border border-hair bg-card p-5 sm:p-6">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-h5 font-semibold text-ink">{STRINGS.queueTitle}</h2>
              <div className="w-44">
                <Select aria-label={STRINGS.queueTitle} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} size="sm">
                  <option value="all">{STRINGS.filterAll}</option>
                  <option value="pending">{STRINGS.filterPending}</option>
                  <option value="cleared">{STRINGS.filterCleared}</option>
                  <option value="flagged">{STRINGS.filterFlagged}</option>
                </Select>
              </div>
            </div>
            {queueLoading ? (
              <LoadingSpinner message={STRINGS.queueLoading} />
            ) : queueError ? (
              <p className="text-body-sm text-bad" role="alert">{queueError}</p>
            ) : queue && !queue.integrity_enabled ? (
              <EmptyState icon={ShieldCheck} title={STRINGS.integrityOff} helper={STRINGS.queueEmptyHelper} />
            ) : visibleAttempts.length === 0 ? (
              <EmptyState icon={Flag} title={STRINGS.queueEmpty} helper={STRINGS.queueEmptyHelper} />
            ) : (
              <ul className="divide-y divide-hair">
                {visibleAttempts.map((a) => {
                  const status = a.review?.status || 'pending';
                  return (
                    <li key={a.attempt_id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium text-ink">{a.student_name || `Student #${a.student_id}`}</span>
                          <Badge variant={REVIEW_TONE[status] || 'neutral'} dot>{status}</Badge>
                          <span className="font-mono text-micro text-ink-3">
                            attempt #{a.attempt_id} · score {a.score ?? '—'} · {a.points ?? 0} pts
                          </span>
                        </div>
                        <div className="mt-1 font-mono text-micro text-ink-3">
                          {(a.reasons || []).map((r) => `${r.event_type}x${r.count}`).join(' · ') || STRINGS.flagsEmpty}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button variant="secondary" size="sm" onClick={() => { setReviewing(a); setReviewNote(''); }}>
                          <Flag className="h-4 w-4" aria-hidden="true" /> Review
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          <section className="rounded-card border border-hair bg-card p-5 sm:p-6">
            <h2 className="mb-2 text-h5 font-semibold text-ink">{STRINGS.consentTitle}</h2>
            {consentsLoading ? (
              <LoadingSpinner message={STRINGS.consentLoading} />
            ) : consentsError ? (
              <p className="text-body-sm text-bad" role="alert">{consentsError}</p>
            ) : consents.length === 0 ? (
              <EmptyState icon={ShieldCheck} title={STRINGS.consentEmpty} helper={STRINGS.consentEmptyHelper} />
            ) : (
              <DataGrid
                columns={[
                  { key: 'student_name', header: STRINGS.colStudent, render: (c) => c.student_name || `#${c.student_id}` },
                  { key: 'consented', header: 'Consent', render: (c) => <Badge variant={c.consented ? 'ok' : 'bad'} dot>{c.consented ? STRINGS.consentYes : STRINGS.consentNo}</Badge> },
                  { key: 'at', header: STRINGS.colTime, render: (c) => <span className="whitespace-nowrap text-body-sm">{fmtTime(c.at)}</span> },
                ]}
                rows={consents}
                rowKey="id"
                ariaLabel={STRINGS.consentTitle}
                density="compact"
              />
            )}
          </section>

          <section className="rounded-card border border-warn bg-warn/10 p-5 sm:p-6">
            <div className="flex items-start gap-3">
              <span className="grid h-10 w-10 shrink-0 place-items-center rounded-tile bg-warn text-on-warn">
                <TriangleAlert className="h-5 w-5" aria-hidden="true" />
              </span>
              <div>
                <h2 className="text-h5 font-semibold text-ink">{STRINGS.fullscreenTitle}</h2>
                <p className="mt-1 text-body-sm text-ink-2">{STRINGS.fullscreenBody}</p>
              </div>
            </div>
          </section>
        </>
      )}

      <Modal open={!!reviewing} onClose={() => setReviewing(null)} title={`Review attempt #${reviewing?.attempt_id ?? ''}`} size="sm">
        {reviewing && (
          <div className="grid gap-4">
            <p className="text-body-sm text-ink-2">
              {reviewing.student_name || `Student #${reviewing.student_id}`} · score {reviewing.score ?? '—'} · {reviewing.points ?? 0} pts
            </p>
            <Input label={STRINGS.reviewNote} value={reviewNote} onChange={(e) => setReviewNote(e.target.value)} placeholder={STRINGS.reviewNotePlaceholder} />
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => saveReview(reviewing.attempt_id, 'pending')} loading={reviewSaving}>{STRINGS.resetReview}</Button>
              <Button variant="secondary" size="sm" onClick={() => saveReview(reviewing.attempt_id, 'cleared')} loading={reviewSaving}>
                <ShieldCheck className="h-4 w-4" aria-hidden="true" /> {STRINGS.acknowledge}
              </Button>
              <Button variant="danger" size="sm" onClick={() => saveReview(reviewing.attempt_id, 'flagged')} loading={reviewSaving}>
                <Flag className="h-4 w-4" aria-hidden="true" /> {STRINGS.escalate}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

/* ── Student: own consent state + flags recorded against own attempts ── */

function StudentProctorView() {
  const [tests, setTests] = useState([]);
  const [testsLoading, setTestsLoading] = useState(true);
  const [testsError, setTestsError] = useState('');
  const [consents, setConsents] = useState([]);
  const [consentsLoading, setConsentsLoading] = useState(true);
  const [consentsError, setConsentsError] = useState('');
  const [consentSaving, setConsentSaving] = useState(false);
  const [consentChoice, setConsentChoice] = useState(true);
  const [consentPaper, setConsentPaper] = useState('');
  const [attemptId, setAttemptId] = useState('');
  const [flags, setFlags] = useState(null);
  const [flagsLoading, setFlagsLoading] = useState(false);
  const [flagsError, setFlagsError] = useState('');

  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([api.get('/assessments/my/tests'), api.get('/proctoring/consents')]).then(([t, c]) => {
      if (cancelled) return;
      if (t.status === 'fulfilled') {
        setTests(t.value.data?.tests || t.value.data?.assessments || []);
        setTestsError('');
      } else {
        setTestsError(errMsg(t.reason, STRINGS.myTestsFailed));
      }
      if (c.status === 'fulfilled') {
        setConsents(Array.isArray(c.value.data) ? c.value.data : []);
        setConsentsError('');
      } else {
        setConsentsError(errMsg(c.reason, STRINGS.myConsentsFailed));
      }
      setTestsLoading(false);
      setConsentsLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  const saveConsent = async () => {
    const id = Number(consentPaper);
    if (!id) { toast.error(STRINGS.paperPlaceholder); return; }
    setConsentSaving(true);
    try {
      const { data } = await api.post('/proctoring/consent', { assessment_id: id, consented: consentChoice });
      setConsents((prev) => [{ ...data, student_name: data.student_name || 'You' }, ...prev.filter((c) => Number(c.assessment_id) !== id)]);
      toast.success(STRINGS.consentSaved);
    } catch (err) {
      toast.error(errMsg(err, STRINGS.consentFailedSave));
    } finally {
      setConsentSaving(false);
    }
  };

  const loadFlags = async () => {
    const id = Number(attemptId);
    if (!id) { toast.error(STRINGS.attemptLabel); return; }
    setFlagsLoading(true);
    setFlagsError('');
    try {
      const { data } = await api.get(`/proctoring/attempt/${id}/flags`);
      setFlags(data);
    } catch (err) {
      setFlags(null);
      setFlagsError(errMsg(err, STRINGS.flagsFailed));
    } finally {
      setFlagsLoading(false);
    }
  };

  const consentByPaper = useMemo(() => {
    const map = new Map();
    for (const c of consents) map.set(Number(c.assessment_id), c);
    return map;
  }, [consents]);

  const flagColumns = useMemo(() => ([
    { key: 'event_type', header: STRINGS.colReason, render: (r) => <span className="font-mono text-body-sm">{r.event_type}</span> },
    { key: 'count', header: STRINGS.colCount, render: (r) => `${r.count}${r.capped ? ` (${STRINGS.capped})` : ''}` },
    { key: 'points', header: STRINGS.colPoints, render: (r) => r.points },
    {
      key: '__severity',
      header: STRINGS.colSeverity,
      render: (r) => {
        const sev = severityOf(r.points);
        return <span className={`inline-flex rounded-full px-2.5 py-1 text-micro font-semibold ${sev.tone}`}>{sev.label}</span>;
      },
    },
  ]), []);

  return (
    <div className="space-y-6">
      <section className="rounded-card border border-hair bg-card p-5 sm:p-6">
        <h2 className="text-h5 font-semibold text-ink">{STRINGS.consentMineTitle}</h2>
        <p className="mb-4 text-body-sm text-ink-3">{STRINGS.studentSub}</p>
        <div className="flex flex-wrap items-end gap-3">
          <div className="min-w-56 flex-1">
            {testsLoading ? (
              <LoadingSpinner message={STRINGS.queueLoading} />
            ) : testsError ? (
              <p className="text-body-sm text-bad" role="alert">{testsError}</p>
            ) : (
              <Select label={STRINGS.paperLabel} value={consentPaper} onChange={(e) => setConsentPaper(e.target.value)}>
                <option value="">{STRINGS.paperPlaceholder}</option>
                {tests.map((t) => {
                  const rec = consentByPaper.get(Number(t.id));
                  return (
                    <option key={t.id} value={t.id}>
                      {t.title || t.subject || `Paper #${t.id}`}{rec ? (rec.consented ? ' · consented' : ' · declined') : ''}
                    </option>
                  );
                })}
              </Select>
            )}
          </div>
          <div className="flex gap-2" role="group" aria-label={STRINGS.consentMineTitle}>
            <Button variant={consentChoice ? 'primary' : 'secondary'} size="sm" onClick={() => setConsentChoice(true)}>
              <ShieldCheck className="h-4 w-4" aria-hidden="true" /> {STRINGS.consentYes}
            </Button>
            <Button variant={!consentChoice ? 'primary' : 'secondary'} size="sm" onClick={() => setConsentChoice(false)}>
              {STRINGS.consentNo}
            </Button>
          </div>
          <Button variant="primary" size="sm" loading={consentSaving} onClick={saveConsent}>{STRINGS.consentSave}</Button>
        </div>
        <div className="mt-4">
          {consentsLoading ? (
            <LoadingSpinner message={STRINGS.consentLoading} />
          ) : consentsError ? (
            <p className="text-body-sm text-bad" role="alert">{consentsError}</p>
          ) : consents.length === 0 ? (
            <EmptyState icon={ShieldCheck} title={STRINGS.consentEmpty} helper={STRINGS.consentEmptyHelper} />
          ) : (
            <DataGrid
              columns={[
                { key: 'assessment_id', header: 'Paper', render: (c) => `#${c.assessment_id}` },
                { key: 'consented', header: 'Consent', render: (c) => <Badge variant={c.consented ? 'ok' : 'bad'} dot>{c.consented ? STRINGS.consentYes : STRINGS.consentNo}</Badge> },
                { key: 'at', header: STRINGS.colTime, render: (c) => <span className="whitespace-nowrap text-body-sm">{fmtTime(c.at)}</span> },
              ]}
              rows={consents}
              rowKey="id"
              ariaLabel={STRINGS.consentMineTitle}
              density="compact"
            />
          )}
        </div>
      </section>

      <section className="rounded-card border border-hair bg-card p-5 sm:p-6">
        <h2 className="text-h5 font-semibold text-ink">{STRINGS.myFlagsTitle}</h2>
        <p className="mb-4 text-body-sm text-ink-3">{STRINGS.myFlagsHelper}</p>
        <div className="mb-4 flex flex-wrap items-end gap-3">
          <div className="min-w-40 flex-1">
            <Input label={STRINGS.attemptLabel} type="number" min="1" value={attemptId} onChange={(e) => setAttemptId(e.target.value)} placeholder={STRINGS.attemptPlaceholder} />
          </div>
          <Button variant="secondary" size="sm" onClick={loadFlags} loading={flagsLoading}>
            <Flag className="h-4 w-4" aria-hidden="true" /> {STRINGS.loadFlags}
          </Button>
        </div>
        {flagsLoading ? (
          <LoadingSpinner message={STRINGS.loadFlags} />
        ) : flagsError ? (
          <p className="text-body-sm text-bad" role="alert">{flagsError}</p>
        ) : !flags ? (
          <EmptyState icon={Flag} title={STRINGS.myFlagsTitle} helper={STRINGS.attemptPlaceholder} />
        ) : (
          <>
            <div className="mb-4 grid grid-cols-2 gap-3">
              <div className="rounded-inner border border-hair bg-inset p-3">
                <div className="text-micro font-medium uppercase tracking-wider text-ink-3">{STRINGS.score}</div>
                <div className="text-h3 font-semibold text-ink">{flags.score ?? '—'}</div>
              </div>
              <div className="rounded-inner border border-hair bg-inset p-3">
                <div className="text-micro font-medium uppercase tracking-wider text-ink-3">{STRINGS.points}</div>
                <div className="text-h3 font-semibold text-ink">{flags.points ?? '—'}</div>
              </div>
            </div>
            {flags.reasons?.length ? (
              <DataGrid columns={flagColumns} rows={flags.reasons} rowKey="event_type" ariaLabel={STRINGS.myFlagsTitle} density="compact" />
            ) : (
              <EmptyState icon={ShieldCheck} title={STRINGS.flagsEmpty} helper={STRINGS.flagsEmptyHelper} />
            )}
          </>
        )}
      </section>
    </div>
  );
}
