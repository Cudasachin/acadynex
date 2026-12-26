import { useState, useEffect, useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import SendEmailButton from '../components/SendEmailButton';

import Badge from '../components/Badge';
import StatBand from '../components/StatBand';
import Modal from '../components/Modal';
import Input from '../components/Input';
import EmptyState from '../components/EmptyState';
import Select from '../components/ui/Select';
import Checkbox from '../components/ui/Checkbox';
import ExamSimulatorPage from './ExamSimulatorPage';
import ProctorDashboardPage from './ProctorDashboardPage';
import Alert from '../components/ui/Alert';
import { SkeletonLine, SkeletonListPage } from '../components/Skeleton';
import DataGrid from '../components/data/DataGrid';
import { IdentityCell, MetricCell, StatusCell, DateCell } from '../components/data/cells';
import PaperBuilder from '../components/PaperBuilder';
import QuestionBankPicker from '../components/QuestionBankPicker';
import QuestionAuthorForm from '../components/QuestionAuthorForm';
import QuestionBulkImport from '../components/QuestionBulkImport';
import api from '../services/api';
import toast from 'react-hot-toast';
import { useConfirm } from '../hooks/useConfirm';

/**
 * TeacherAssessmentsPage — build papers, grow the question bank, publish marks
 * and read item analysis.
 *
 * Composition lives in PaperBuilder, browsing/picking in QuestionBankPicker,
 * authoring in QuestionAuthorForm and plain-text paste in QuestionBulkImport,
 * so this file stays the shell: the paper list, the bank tab, marks, analysis
 * and the integrity review.
 *
 * AI-generated questions follow the same path as manual ones: they land as
 * `draft` and only a teacher here can publish them into a live paper, so no
 * generated item can reach a student unreviewed.
 */

const emptyAssessment = () => ({
  title: '', batch_id: '', subject: '',
  starts_at: '', ends_at: '', duration_minutes: 60,
  marks_per_correct: 4, negative_marks: 1, passing_percent: 33,
  max_attempts_per_student: 1, question_count: '',
  shuffle_questions: true, shuffle_options: false, partial_credit_for_multiple: false,
  show_solutions: false, integrity_enabled: false,
});

export default function TeacherAssessmentsPage() {
  const confirm = useConfirm();
  const [searchParams, setSearchParams] = useSearchParams();
  // papers | bank | analysis | simulator | proctor — URL-driven so the
  // proctor/simulator deep links (and notifications) land on the right tab.
  const initialTab = ['papers', 'bank', 'analysis', 'simulator', 'proctor'].includes(searchParams.get('tab'))
    ? searchParams.get('tab')
    : 'papers';
  const [tab, setTabRaw] = useState(initialTab);
  const setTab = useCallback((id) => {
    setTabRaw(id);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('tab', id);
      return next;
    }, { replace: true });
  }, [setSearchParams]);
  const [assessments, setAssessments] = useState([]);
  const [batches, setBatches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [pagination, setPagination] = useState({ total: 0, per_page: 25 });

  const [showCreate, setShowCreate] = useState(false);
  const [editingPaperId, setEditingPaperId] = useState(null);
  const [form, setForm] = useState(emptyAssessment());
  const [saving, setSaving] = useState(false);

  const [detail, setDetail] = useState(null);     // { assessment, questions, totals }
  const [bankBatch, setBankBatch] = useState('');
  const [bankAuthorOpen, setBankAuthorOpen] = useState(false);
  const [bankBulkOpen, setBankBulkOpen] = useState(false);
  const [bankReloadKey, setBankReloadKey] = useState(0);

  const [analysis, setAnalysis] = useState(null);
  const [analysisFor, setAnalysisFor] = useState(null);
  const [integrityOpen, setIntegrityOpen] = useState(false);
  const [integrityReport, setIntegrityReport] = useState(null);
  const [integrityError, setIntegrityError] = useState(null);
  const [issuingCerts, setIssuingCerts] = useState(false);

  const issueCertificates = async () => {
    if (!detail?.assessment?.id) return;
    setIssuingCerts(true);
    try {
      const { data } = await api.post(`/certificates/assessment/${detail.assessment.id}/issue`);
      const bits = [];
      if (data.issued) bits.push(`${data.issued} issued`);
      if (data.existing) bits.push(`${data.existing} already existed`);
      toast.success(bits.length ? bits.join(', ') : 'No certificates changed');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not issue certificates');
    } finally {
      setIssuingCerts(false);
    }
  };

  const openIntegrity = async () => {
    if (!detail?.assessment?.id) return;
    setIntegrityOpen(true);
    setIntegrityReport(null);
    setIntegrityError(null);
    try {
      const { data } = await api.get(`/assessments/${detail.assessment.id}/integrity`);
      setIntegrityReport(data);
    } catch (err) {
      setIntegrityError(err.response?.data?.error || 'Could not load the integrity report');
    }
  };

  /**
   * The teacher's decision. The score only ranks; this is what closes the loop,
   * so a flagged attempt is a deliberate human act and a cleared one is on
   * record with who cleared it.
   */
  const reviewAttempt = async (attemptId, status) => {
    if (!detail?.assessment?.id) return;
    try {
      await api.post(`/assessments/${detail.assessment.id}/integrity/${attemptId}/review`, { status });
      toast.success(status === 'cleared' ? 'Marked as cleared' : status === 'flagged' ? 'Flagged for follow-up' : 'Review reset');
      const { data } = await api.get(`/assessments/${detail.assessment.id}/integrity`);
      setIntegrityReport(data);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not save the review');
    }
  };

  // Pure loader — no state. The effect awaits it behind a cancellation guard,
  // so it never sets state synchronously and never writes state after the
  // page has gone.
  const fetchPapers = useCallback(async () => {
    const [{ data }, { data: b }] = await Promise.all([
      api.get('/assessments', { params: { page, per_page: 25 } }),
      api.get('/batches'),
    ]);
    return {
      assessments: data.assessments || [],
      pagination: data.pagination || { total: 0, per_page: 25 },
      batches: Array.isArray(b.batches) ? b.batches : (b.data?.batches || []),
    };
  }, [page]);

  const applyPapers = useCallback((payload) => {
    setAssessments(payload.assessments);
    setPagination(payload.pagination);
    setBatches(payload.batches);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      applyPapers(await fetchPapers());
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not load tests');
    } finally {
      setLoading(false);
    }
  }, [fetchPapers, applyPapers]);

  useEffect(() => {
    let cancelled = false;
    fetchPapers()
      .then((payload) => { if (!cancelled) applyPapers(payload); })
      .catch((err) => { if (!cancelled) toast.error(err.response?.data?.error || 'Could not load tests'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [fetchPapers, applyPapers]);

  const openPaper = async (id) => {
    try {
      const { data } = await api.get(`/assessments/${id}`);
      setDetail(data);
      setTab('papers');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not open the paper');
    }
  };

  // Bank authoring needs a batch on the question — that is how the bank is
  // scoped. Derived rather than synced in an effect: the teacher's first batch
  // is the default, and there is nothing to cascade a render for.
  const bankBatchId = bankBatch || (batches.length ? String(batches[0].id) : '');

  const openBankAuthor = () => {
    if (!bankBatchId) return toast.error('Choose which of your batches these questions belong to');
    return setBankAuthorOpen(true);
  };

  const openBankBulk = () => {
    if (!bankBatchId) return toast.error('Choose which of your batches these questions belong to');
    return setBankBulkOpen(true);
  };

  const toLocalDt = (iso) => {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const off = new Date(d.getTime() + 330 * 60000);
    return off.toISOString().slice(0, 16);
  };

  const openEditModal = (a) => {
    setEditingPaperId(a.id);
    setForm({
      title: a.title || '',
      batch_id: String(a.batch_id || ''),
      subject: a.subject || '',
      starts_at: toLocalDt(a.starts_at),
      ends_at: toLocalDt(a.ends_at),
      duration_minutes: a.duration_minutes ?? 60,
      marks_per_correct: Number(a.marks_per_correct ?? 4),
      negative_marks: Number(a.negative_marks ?? 1),
      passing_percent: Number(a.passing_percent ?? 33),
      max_attempts_per_student: a.max_attempts_per_student ?? 1,
      question_count: a.question_count ? String(a.question_count) : '',
      shuffle_questions: a.shuffle_questions !== false,
      shuffle_options: Boolean(a.shuffle_options),
      partial_credit_for_multiple: Boolean(a.partial_credit_for_multiple),
      show_solutions: Boolean(a.show_solutions),
      integrity_enabled: Boolean(a.integrity_enabled),
    });
    setShowCreate(true);
  };

  const createAssessment = async () => {
    if (!form.title.trim()) return toast.error('Give the test a title');
    if (!form.batch_id) return toast.error('Choose a batch');
    if (!form.starts_at || !form.ends_at) return toast.error('Set the open window');
    setSaving(true);
    try {
      const payload = {
        ...form,
        batch_id: Number(form.batch_id),
        question_count: form.question_count ? Number(form.question_count) : null,
      };
      if (editingPaperId) {
        const { data } = await api.put(`/assessments/${editingPaperId}`, payload);
        toast.success('Test settings updated');
        setShowCreate(false);
        setEditingPaperId(null);
        setForm(emptyAssessment());
        await load();
        if (detail?.assessment?.id === editingPaperId) openPaper(editingPaperId);
        else if (data?.assessment?.id) openPaper(data.assessment.id);
      } else {
        const { data } = await api.post('/assessments', payload);
        toast.success('Test created — now add questions');
        setShowCreate(false);
        setForm(emptyAssessment());
        await load();
        openPaper(data.assessment.id);
      }
    } catch (err) {
      toast.error(err.response?.data?.error || (editingPaperId ? 'Could not update the test' : 'Could not create the test'));
    } finally {
      setSaving(false);
    }
  };

  const publish = async (id) => {
    if (!(await confirm('Publish marks? Ranks and percentiles are computed now and students will see their result.'))) return;
    try {
      const { data } = await api.post(`/assessments/${id}/publish-results`);
      toast.success(`Published to ${data.students} student(s)`);
      openPaper(id);
      load();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not publish results');
    }
  };

  const runAnalysis = async (id) => {
    try {
      const { data } = await api.get(`/assessments/${id}/item-analysis`);
      setAnalysis(data);
      setAnalysisFor(id);
      setTab('analysis');
    } catch (err) {
      toast.error(err.response?.data?.error || 'No analysis available yet');
    }
  };

  const flagged = useMemo(() => (analysis?.items || []).filter((i) => i.flag !== 'ok'), [analysis]);

  const kpiStats = useMemo(() => [
    { label: 'Total Papers', value: pagination.total || assessments.length },
    { label: 'Published / Open', value: assessments.filter((a) => a.status === 'active').length, tone: 'text-acc' },
    { label: 'Results Released', value: assessments.filter((a) => Boolean(a.results_published_at)).length, tone: 'text-ok' },
    { label: 'Total Attempts', value: assessments.reduce((sum, a) => sum + (Number(a.attempt_count) || 0), 0) },
  ], [assessments, pagination.total]);

  const TABS = [
    { id: 'papers', label: 'Papers' },
    { id: 'bank', label: 'Question Bank' },
    { id: 'analysis', label: 'Item Analysis' },
    { id: 'simulator', label: 'Simulator' },
    { id: 'proctor', label: 'Proctor' },
  ];

  // Plain arrays, never useMemo: this component renders behind conditionals,
  // and a hook here would change the hook order between renders (#310).
  const paperColumns = [
    {
      key: 'title',
      header: 'Paper',
      render: (a) => (
        <IdentityCell
          name={a.title}
          secondary={[a.batch_name, a.subject].filter(Boolean).join(' · ')}
          seed={a.id}
        />
      ),
    },
    {
      key: 'status',
      header: 'Status',
      width: 110,
      render: (a) => (
        <StatusCell
          label={a.status || 'draft'}
          toneName={a.status === 'active' ? 'info' : a.status === 'closed' ? 'ok' : 'neutral'}
        />
      ),
    },
    {
      key: 'questions',
      header: 'Questions',
      width: 105,
      align: 'center',
      hideBelow: 'xl',
      render: (a) => (
        <span className="text-fine font-mono tabular-nums text-ink-2">{a.question_count_actual ?? 0}</span>
      ),
    },
    {
      key: 'submitted',
      header: 'Submitted',
      width: 120,
      align: 'center',
      render: (a) => (
        <MetricCell
          value={a.submitted_count ?? 0}
          unit={`/ ${a.attempt_count ?? 0}`}
          toneName="info"
        />
      ),
    },
    {
      key: 'marks',
      header: 'Marks',
      width: 110,
      hideBelow: '2xl',
      render: (a) => (
        <span className="text-fine font-mono tabular-nums text-ink-2">
          +{Number(a.marks_per_correct)} / −{Number(a.negative_marks)}
        </span>
      ),
    },
    {
      key: 'results',
      header: 'Results',
      width: 120,
      hideBelow: 'xl',
      render: (a) => (a.results_published_at
        ? <DateCell value={a.results_published_at} />
        : <span className="text-fine text-ink-4">Not published</span>),
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      width: 230,
      render: (a) => (
        <div className="inline-flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
          <Button size="xs" variant="secondary" onClick={() => openPaper(a.id)}>Manage</Button>
          {!a.results_published_at && a.submitted_count > 0 && (
            <Button size="xs" onClick={() => publish(a.id)}>Publish marks</Button>
          )}
          {a.submitted_count > 0 && (
            <Button size="xs" variant="ghost" onClick={() => runAnalysis(a.id)}>Analysis</Button>
          )}
          {a.batch_id && (
            <SendEmailButton batchId={a.batch_id} iconOnly title="Email the cohort about this test" />
          )}
        </div>
      ),
    },
  ];

  const analysisRows = (analysis?.items || []).map((it, i) => ({ ...it, position: i + 1 }));

  const analysisColumns = [
    {
      key: 'question',
      header: 'Question',
      width: 90,
      render: (it) => (
        <span className="text-fine font-mono tabular-nums text-ink-3">Q{it.position}</span>
      ),
    },
    {
      key: 'chapter',
      header: 'Chapter',
      render: (it) => (
        <span className="text-label-sm font-medium text-ink">{it.chapter || it.subject || '—'}</span>
      ),
    },
    {
      key: 'difficulty',
      header: 'Difficulty (p)',
      width: 120,
      align: 'right',
      render: (it) => (
        <span className="text-fine font-mono tabular-nums text-ink">{it.difficulty_index.toFixed(2)}</span>
      ),
    },
    {
      key: 'discrimination',
      header: 'Discrimination (D)',
      width: 150,
      align: 'right',
      render: (it) => (
        <span className={`text-fine font-mono tabular-nums ${it.discrimination < 0 ? 'text-bad-ink font-semibold' : 'text-ink'}`}>
          {it.discrimination.toFixed(2)}
        </span>
      ),
    },
    {
      key: 'distractors',
      header: 'Dead distractors',
      width: 130,
      align: 'right',
      hideBelow: '2xl',
      render: (it) => (
        <span className="text-fine font-mono tabular-nums text-ink-3">
          {it.dead_distractors.join(', ') || '—'}
        </span>
      ),
    },
    {
      key: 'verdict',
      header: 'Verdict',
      width: 160,
      render: (it) => (
        <StatusCell
          label={it.flag.replace(/_/g, ' ')}
          toneName={it.flag === 'ok' ? 'ok' : 'warn'}
        />
      ),
    },
  ];

  const integrityColumns = [
    {
      key: 'priority',
      header: 'Review priority',
      width: 165,
      render: (row) => {
        const variant = { ok: 'success', info: 'info', warn: 'warning', bad: 'danger' }[row.band?.tone] || 'default';
        const summary = (row.reasons || []).map((r) => r.text).join(' · ');
        return (
          <div className="flex flex-col items-start gap-0.5" title={summary || 'No signals recorded'}>
            <Badge variant={variant}>{row.score} · {row.band?.label || '—'}</Badge>
            <span className="text-micro text-ink-4">{row.points} point{row.points === 1 ? '' : 's'}</span>
          </div>
        );
      },
    },
    {
      key: 'review',
      header: 'Review',
      width: 185,
      render: (row) => {
        const status = row.review?.status || 'pending';
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={status === 'flagged' ? 'warn' : status === 'cleared' ? 'ok' : 'neutral'}>
              {status}
            </Badge>
            {status !== 'cleared' && (
              <button
                type="button"
                onClick={() => reviewAttempt(row.attempt_id, 'cleared')}
                className="rounded-seg px-1.5 py-0.5 text-micro font-semibold text-ok-ink transition-colors hover:bg-ok-tint active:bg-ok-tint cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
              >
                Clear
              </button>
            )}
            {status !== 'flagged' && (
              <button
                type="button"
                onClick={() => reviewAttempt(row.attempt_id, 'flagged')}
                className="rounded-seg px-1.5 py-0.5 text-micro font-semibold text-warn-ink transition-colors hover:bg-warn-tint active:bg-warn-tint cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
              >
                Flag
              </button>
            )}
          </div>
        );
      },
    },
    {
      key: 'student',
      header: 'Student',
      render: (row) => (
        <IdentityCell
          name={row.student_name || `#${row.student_id}`}
          secondary={row.roll_number}
          seed={row.student_id}
        />
      ),
    },
    {
      key: 'attempt',
      header: 'Attempt',
      width: 90,
      hideBelow: 'xl',
      render: (row) => (
        <span className="text-fine font-mono tabular-nums text-ink-3">#{row.attempt_number || row.attempt_id}</span>
      ),
    },
    {
      key: 'signals',
      header: 'Signals',
      render: (row) => (
        <div className="flex flex-wrap gap-1">
          {Object.entries(row.counts || {}).map(([type, count]) => (
            <Badge key={type} variant={type === 'tab_hidden' || type === 'fullscreen_exit' ? 'warn' : 'info'}>
              {type.replace(/_/g, ' ')} × {count}
            </Badge>
          ))}
        </div>
      ),
    },
    {
      key: 'last_seen',
      header: 'Last seen',
      width: 110,
      render: (row) => <DateCell value={row.last_at ?? null} />,
    },
  ];

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page Header */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              EXAMINATIONS & CBT ENGINE
            </p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
              Assessments & Question Bank
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              Author timed CBT papers, curate the reusable MCQ bank, and inspect psychometric item analysis
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {/* C03 Segmented Pill Bar */}
            <div className="inline-flex max-w-full overflow-x-auto p-1 bg-slab border border-hair rounded-full gap-1">
              {TABS.map((t) => {
                const active = tab === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => setTab(t.id)}
                    className={`h-8 px-3.5 rounded-full text-xs font-semibold transition-all duration-[120ms] cursor-pointer active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc ${
                      active
                        ? 'bg-card text-ink shadow-e-pill'
                        : 'text-ink-3 hover:bg-card/50 hover:text-ink'
                    }`}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
            {tab === 'papers' && (
              <Button
                size="sm"
                className="h-10"
                onClick={() => {
                  setEditingPaperId(null);
                  setForm(emptyAssessment());
                  setShowCreate(true);
                }}
              >
                + New test
              </Button>
            )}
          </div>
        </div>

        {loading && <SkeletonListPage rows={5} />}

        {!loading && tab === 'papers' && !detail && (
          <div className="space-y-6">
            <StatBand stats={kpiStats} items={kpiStats} />

            <DataGrid
              ariaLabel="Assessment papers"
              columns={paperColumns}
              rows={assessments}
              rowKey="id"
              onRowClick={(a) => openPaper(a.id)}
              pagination={{
                page,
                per_page: pagination.per_page,
                total: pagination.total,
                total_pages: Math.max(1, Math.ceil(pagination.total / pagination.per_page)),
              }}
              onPage={setPage}
              mobilePrimary={(a) => (
                <div className="flex items-center justify-between gap-3">
                  <IdentityCell
                    name={a.title}
                    secondary={[a.batch_name, a.subject].filter(Boolean).join(' · ')}
                    seed={a.id}
                  />
                  <StatusCell
                    label={a.status || 'draft'}
                    toneName={a.status === 'active' ? 'info' : a.status === 'closed' ? 'ok' : 'neutral'}
                  />
                </div>
              )}
              mobileMeta={(a) => (
                <div className="grid grid-cols-3 gap-2">
                  <MetricCell value={a.question_count_actual ?? 0} unit="Q" toneName="info" hint="Questions" />
                  <MetricCell value={a.submitted_count ?? 0} unit={`/ ${a.attempt_count ?? 0}`} toneName="ok" hint="Submitted" />
                  <MetricCell value={a.marks_per_correct} unit={`/ −${Number(a.negative_marks)}`} toneName="lilac" hint="Marks" />
                </div>
              )}
              empty={
                <EmptyState
                  title="No tests yet"
                  helper="Create a paper, then add questions or import them in bulk."
                  action={<Button size="sm" className="h-10" onClick={() => setShowCreate(true)}>New test</Button>}
                />
              }
            />
          </div>
        )}

        {!loading && tab === 'papers' && detail && (
          <PaperBuilder
            detail={detail}
            onReload={() => openPaper(detail.assessment.id)}
            onBack={() => setDetail(null)}
            onEdit={() => openEditModal(detail.assessment)}
            onIntegrity={openIntegrity}
            onCertificates={() => { if (!issuingCerts) issueCertificates(); }}
          />
        )}

        {!loading && tab === 'bank' && (
          <div className="space-y-4">
            <Card className="p-3.5">
              <div className="flex flex-wrap items-end gap-3">
                <Select
                  label="New bank questions belong to this batch"
                  wrapperClassName="min-w-56"
                  className="sm:w-72"
                  value={bankBatchId}
                  onChange={(e) => setBankBatch(e.target.value)}
                  placeholder="Choose a batch…"
                  options={batches.map((b) => ({ value: b.id, label: b.name }))}
                />
                <Button size="sm" onClick={openBankAuthor}>+ Author a question</Button>
                <Button size="sm" variant="secondary" onClick={openBankBulk}>Paste a sheet</Button>
              </div>
              <p className="text-micro text-ink-4 mt-2">
                A bank question is stamped with one of your batches; share it from the list below and every teacher
                in this institute can pick it into their own papers.
              </p>
            </Card>
            <QuestionBankPicker
              variant="inline"
              allowPick={false}
              refreshKey={bankReloadKey}
              onAuthor={openBankAuthor}
              onBulk={openBankBulk}
            />
          </div>
        )}

        {!loading && tab === 'analysis' && (
          !analysis ? (
            <EmptyState
              title="No analysis loaded"
              helper="Pick a paper under Papers → Analysis. Item analysis needs at least one submitted attempt."
            />
          ) : (
            <Card
              title="Psychometric Item Analysis"
              sub={`${analysis.candidates} candidate(s) · mean score ${analysis.summary.mean_percentage}% · ${flagged.length} question(s) flagged`}
              controls={
                <Button size="sm" variant="secondary" onClick={() => runAnalysis(analysisFor)}>
                  Refresh
                </Button>
              }
              padded={false}
              className="overflow-hidden"
              footer={
                <p className="text-micro text-ink-4">
                  p near 1 means everyone got it (too easy to discriminate); a negative D means your strongest students
                  answered it worse than your weakest — that question is either mis-keyed or misleading.
                </p>
              }
            >
              <DataGrid
                ariaLabel="Item analysis"
                columns={analysisColumns}
                rows={analysisRows}
                rowKey="question_id"
                density="compact"
                mobilePrimary={(it) => (
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-fine font-semibold text-ink truncate">
                      Q{it.position} · {it.chapter || it.subject || '—'}
                    </span>
                    <StatusCell
                      label={it.flag.replace(/_/g, ' ')}
                      toneName={it.flag === 'ok' ? 'ok' : 'warn'}
                    />
                  </div>
                )}
                mobileMeta={(it) => (
                  <div className="flex items-center gap-4 text-micro font-mono tabular-nums text-ink-3">
                    <span>p {it.difficulty_index.toFixed(2)}</span>
                    <span>D {it.discrimination.toFixed(2)}</span>
                    <span>dead {it.dead_distractors.join(', ') || '—'}</span>
                  </div>
                )}
                empty={<EmptyState title="No items" helper="Item analysis needs at least one submitted attempt." />}
              />
            </Card>
          )
        )}

        {/* Simulator + Proctor reuse their standalone pages without a second
            shell. They do not wait on the paper list, so they render even
            while the Papers tab is loading. */}
        {tab === 'simulator' && <ExamSimulatorPage embedded />}
        {tab === 'proctor' && <ProctorDashboardPage embedded />}

        {/* ── create paper ── */}
        <Modal
          open={showCreate}
          onClose={() => { setShowCreate(false); setEditingPaperId(null); }}
          title={editingPaperId ? 'Edit test settings' : 'New test'}
          subtitle="Seventeen settings decide how a paper behaves, so they are grouped the way you decide them."
          size="xl"
        >
          <div className="space-y-5">
            <fieldset className="space-y-3.5">
              <legend className="eyebrow mb-2.5 text-ink-3">Basics</legend>
              <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
                <Input label="Title" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
                <Select
                  label="Batch"
                  value={form.batch_id}
                  disabled={Boolean(editingPaperId)}
                  onChange={(e) => setForm({ ...form, batch_id: e.target.value })}
                  placeholder="Choose a batch…"
                  options={batches.map((b) => ({ value: b.id, label: b.name }))}
                />
              </div>
            </fieldset>

            <fieldset className="border-t border-hair pt-4">
              <legend className="eyebrow mb-2.5 text-ink-3">Timing &amp; marks</legend>
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
                <Input label="Opens" type="datetime-local" value={form.starts_at} onChange={(e) => setForm({ ...form, starts_at: e.target.value })} />
                <Input label="Closes" type="datetime-local" value={form.ends_at} onChange={(e) => setForm({ ...form, ends_at: e.target.value })} />
                <Input label="Duration (min)" type="number" value={form.duration_minutes} onChange={(e) => setForm({ ...form, duration_minutes: e.target.value })} />
                <Input label="Passing %" type="number" value={form.passing_percent} onChange={(e) => setForm({ ...form, passing_percent: e.target.value })} />
                <Input label="Marks per correct" type="number" step="0.25" value={form.marks_per_correct} onChange={(e) => setForm({ ...form, marks_per_correct: e.target.value })} />
                <Input label="Negative marks" type="number" step="0.25" value={form.negative_marks} onChange={(e) => setForm({ ...form, negative_marks: e.target.value })} />
                <Input label="Max attempts" type="number" value={form.max_attempts_per_student} onChange={(e) => setForm({ ...form, max_attempts_per_student: e.target.value })} />
                <Input
                  label="Draw N random"
                  hint="Blank uses every question in the paper."
                  type="number"
                  value={form.question_count}
                  onChange={(e) => setForm({ ...form, question_count: e.target.value })}
                />
              </div>
            </fieldset>

            <fieldset className="border-t border-hair pt-4">
              <legend className="eyebrow mb-2.5 text-ink-3">Behaviour</legend>
              <div className="grid grid-cols-1 gap-x-8 gap-y-2.5 sm:grid-cols-2">
                <Checkbox checked={form.shuffle_questions} onChange={(e) => setForm({ ...form, shuffle_questions: e.target.checked })} label="Shuffle questions" helper="Each student gets a different order." />
                <Checkbox checked={form.shuffle_options} onChange={(e) => setForm({ ...form, shuffle_options: e.target.checked })} label="Shuffle options" helper="Answer letters are re-lettered per student." />
                <Checkbox checked={form.partial_credit_for_multiple} onChange={(e) => setForm({ ...form, partial_credit_for_multiple: e.target.checked })} label="Partial credit (multi)" helper="Award marks for the correct half of a multi-select." />
                <Checkbox checked={form.integrity_enabled} onChange={(e) => setForm({ ...form, integrity_enabled: e.target.checked })} label="Record integrity signals" helper="Tab switches, copy and paste. Teacher review only." />
              </div>
            </fieldset>

            <fieldset className="border-t border-hair pt-4">
              <legend className="eyebrow mb-2.5 text-ink-3">After publish</legend>
              <Checkbox checked={form.show_solutions} onChange={(e) => setForm({ ...form, show_solutions: e.target.checked })} label="Show solutions after publish" helper="Students see the correct answers once marks are published." />
            </fieldset>
          </div>
          <div className="flex flex-col-reverse gap-2 mt-5 border-t border-hair pt-4 sm:flex-row sm:justify-end">
            <Button
              variant="secondary"
              className="h-10 w-full sm:w-auto"
              onClick={() => { setShowCreate(false); setEditingPaperId(null); }}
            >
              Cancel
            </Button>
            <Button className="h-10 w-full sm:w-auto" onClick={createAssessment} loading={saving}>
              {editingPaperId ? 'Save changes' : 'Create'}
            </Button>
          </div>
        </Modal>

        {/* ── bank authoring (the paper's own composer owns its modals) ── */}
        <QuestionAuthorForm
          key={`bank-author-${bankAuthorOpen ? 'open' : 'closed'}`}
          open={bankAuthorOpen}
          onClose={() => setBankAuthorOpen(false)}
          onSaved={() => setBankReloadKey((k) => k + 1)}
          target={{ batch_id: Number(bankBatchId) || undefined }}
          defaults={{ subject: '', chapter: '', section_name: '' }}
          title="Add a question to the bank"
        />

        <QuestionBulkImport
          key={`bank-bulk-${bankBulkOpen ? 'open' : 'closed'}`}
          open={bankBulkOpen}
          onClose={() => setBankBulkOpen(false)}
          onSaved={() => setBankReloadKey((k) => k + 1)}
          target={{ batch_id: Number(bankBatchId) || undefined }}
        />

        {/* ── integrity review ── */}
        <Modal open={integrityOpen} onClose={() => setIntegrityOpen(false)} title="Integrity signals" size="xl">
          <p className="text-sm text-ink-3 mb-3">
            These are browser signals recorded during the attempt. They are
            evidence for review, not proof of misconduct, and no automatic
            penalty is applied.
          </p>
          {integrityError && (
            <Alert tone="bad" title="Could not load the integrity report">
              {integrityError}
            </Alert>
          )}
          {!integrityError && !integrityReport && (
            <div className="space-y-2" aria-hidden="true">
              {[0, 1, 2].map((i) => (
                <div key={i} className="rounded-inner border border-hair p-3">
                  <SkeletonLine width="w-1/3" height="h-3" />
                  <SkeletonLine width="w-1/2" height="h-3" className="mt-2" />
                </div>
              ))}
            </div>
          )}
          {integrityReport && integrityReport.attempts.length === 0 && (
            <EmptyState title="No signals recorded" helper="No tab-switch, fullscreen, copy or paste events were reported for this paper." />
          )}
          {integrityReport && integrityReport.attempts.length > 0 && (
            <div className="space-y-2">
              <DataGrid
                ariaLabel="Integrity signals"
                columns={integrityColumns}
                rows={integrityReport.attempts}
                rowKey="attempt_id"
                density="compact"
                mobilePrimary={(row) => (
                  <IdentityCell
                    name={row.student_name || `#${row.student_id}`}
                    secondary={row.roll_number}
                    seed={row.student_id}
                  />
                )}
                mobileMeta={(row) => (
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap gap-1">
                      {Object.entries(row.counts || {}).map(([type, count]) => (
                        <Badge key={type} variant={type === 'tab_hidden' || type === 'fullscreen_exit' ? 'warn' : 'info'}>
                          {type.replace(/_/g, ' ')} × {count}
                        </Badge>
                      ))}
                    </div>
                    <DateCell value={row.last_at ?? null} />
                  </div>
                )}
                empty={<EmptyState title="No signals recorded" helper="No events were reported for this paper." />}
              />
              {integrityReport.truncated && (
                <p className="text-micro text-ink-4">Showing the most recent 2,000 events.</p>
              )}
            </div>
          )}
        </Modal>
      </div>
    </DashboardLayout>
  );
}

