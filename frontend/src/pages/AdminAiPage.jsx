import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import StatBand from '../components/StatBand';
import Badge from '../components/Badge';
import Button from '../components/Button';
import Input from '../components/Input';
import Select from '../components/ui/Select';
import EmptyState from '../components/EmptyState';
import { SkeletonDashboard } from '../components/Skeleton';
import {
  SparklesIcon,
  KeyIcon,
  BanIcon,
  CheckCircleIcon,
  BookIcon,
  ShieldIcon,
} from '../components/Icon';
import { fmtINR } from '../utils/money';
import { useAuthStore } from '../stores/authStore';

const paiseToInr = (p) => Number(p || 0) / 100;

function Row({ label, value, tone = 'text-ink', mono = false }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-2 border-b border-hair last:border-0">
      <span className="text-xs font-medium text-ink-3">{label}</span>
      <span className={`text-xs font-semibold ${mono ? 'tabular-nums font-mono' : ''} ${tone}`}>
        {value}
      </span>
    </div>
  );
}

export default function AdminAiPage() {
  const role = useAuthStore((s) => s.user?.role);
  if (role === 'student') return <StudentAiView />;
  if (role === 'teacher') return <TeacherAiView />;
  return <AdminAiView />;
}

function answerTextOf(a) {
  if (!a || typeof a !== 'object') return '';
  const v = a.answer ?? a.text ?? a.response ?? a.explanation ?? '';
  return typeof v === 'string' ? v : '';
}

/* ── Student: own doubt-tutor answers, read-only ── */
function StudentAiView() {
  const [answers, setAnswers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    api.get('/ai/doubt/mine', { params: { limit: 20 } })
      .then(({ data }) => {
        if (cancelled) return;
        setAnswers(data?.answers || []);
        setError('');
      })
      .catch((err) => { if (!cancelled) setError(err?.response?.data?.error || 'Could not load your tutor answers'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto space-y-6">
          <SkeletonDashboard />
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        <div className="pb-4 border-b border-hair">
          <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">ACADEMIC COPILOT</p>
          <h1 className="text-page-title font-bold tracking-tight text-ink font-display">My AI tutor answers</h1>
          <p className="text-body-sm text-ink-3 mt-1">Replies to your doubts, newest first. Budgets and keys are managed by the institute.</p>
        </div>
        {error ? (
          <p className="text-body-sm text-bad" role="alert">{error}</p>
        ) : answers.length ? (
          <Card icon={CheckCircleIcon} title="Recent answers" sub={`${answers.length} saved reply${answers.length === 1 ? '' : 'ies'}`}>
            <ul className="divide-y divide-hair text-sm">
              {answers.map((a) => (
                <li key={a.id} className="py-2.5">
                  <p className="font-medium text-ink line-clamp-3">{answerTextOf(a) || 'Completed answer'}</p>
                  <p className="mt-1 text-xs text-ink-4 tabular-nums font-mono">
                    {[a.model, a.created_at ? new Date(a.created_at).toLocaleDateString('en-IN') : null].filter(Boolean).join(' · ')}
                  </p>
                </li>
              ))}
            </ul>
          </Card>
        ) : (
          <EmptyState title="No tutor answers yet" helper="Ask a doubt from your course and the reply will appear here." />
        )}
      </div>
    </DashboardLayout>
  );
}

/* ── Teacher: status readout, MCQ drafts, generation history ── */
function TeacherAiView() {
  const [status, setStatus] = useState(null);
  const [generations, setGenerations] = useState([]);
  const [batches, setBatches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [mcqForm, setMcqForm] = useState({ batch_id: '', topic: '', count: '5', difficulty: 'medium' });
  const [generatingMcq, setGeneratingMcq] = useState(false);
  const [generatedQuestions, setGeneratedQuestions] = useState([]);

  useEffect(() => {
    let cancelled = false;
    Promise.allSettled([
      api.get('/ai/status'),
      api.get('/ai/generations', { params: { limit: 20 } }),
      api.get('/batches'),
    ]).then(([st, gens, batchRes]) => {
      if (cancelled) return;
      if (st.status === 'fulfilled') {
        setStatus(st.value.data);
        setError('');
      } else {
        setError(st.reason?.response?.data?.error || 'Could not read AI status');
      }
      setGenerations(gens.status === 'fulfilled' ? (gens.value.data.generations || gens.value.data.items || []) : []);
      const list = batchRes.status === 'fulfilled' ? (batchRes.value.data?.batches || batchRes.value.data || []) : [];
      const active = list.filter((b) => b.is_active !== false);
      setBatches(active);
      if (active.length > 0) setMcqForm((prev) => ({ ...prev, batch_id: prev.batch_id || String(active[0].id) }));
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, []);

  const handleGenerateMcq = async (e) => {
    e.preventDefault();
    if (!mcqForm.topic.trim()) return toast.error('Enter a syllabus topic or chapter first');
    if (!mcqForm.batch_id) return toast.error('Select the batch this paper is for');
    setGeneratingMcq(true);
    try {
      const res = await api.post('/ai/questions', {
        batch_id: Number(mcqForm.batch_id),
        chapter: mcqForm.topic.trim(),
        count: Number(mcqForm.count) || 5,
        difficulty: mcqForm.difficulty,
      });
      const qs = res.data?.questions || res.data?.items || [];
      setGeneratedQuestions(qs);
      toast.success(`Generated ${qs.length || Number(mcqForm.count) || 5} draft question(s)`);
      const { data } = await api.get('/ai/generations', { params: { limit: 20 } });
      setGenerations(data.generations || data.items || []);
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not generate MCQ drafts');
    } finally {
      setGeneratingMcq(false);
    }
  };

  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto space-y-6">
          <SkeletonDashboard />
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        <div className="pb-4 border-b border-hair">
          <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">ACADEMIC COPILOT</p>
          <h1 className="text-page-title font-bold tracking-tight text-ink font-display">AI Assistant</h1>
          <p className="text-body-sm text-ink-3 mt-1">Draft syllabus-aligned questions for review. Budgets and keys are managed by the institute owner.</p>
        </div>
        {error ? (
          <p className="text-body-sm text-bad" role="alert">{error}</p>
        ) : status ? (
          <StatBand
            stats={[
              { label: 'Provider Status', value: status.configured ? (status.provider || 'Active') : 'Offline', tone: status.configured ? 'text-ok-ink' : 'text-warn-ink' },
              { label: 'Monthly Spend', value: fmtINR(paiseToInr(status.month_spent_paise)), tone: 'text-ink' },
              { label: 'Doubt tutor', value: status.doubt_tutor_enabled ? 'On' : 'Off', tone: 'text-ink' },
              { label: 'Transcription', value: status.transcription_enabled ? 'On' : 'Off', tone: 'text-ink' },
            ]}
          />
        ) : null}
        <Card icon={BookIcon} title="MCQ Question Generator" sub="Draft syllabus-aligned multiple-choice questions for teacher review">
          <form onSubmit={handleGenerateMcq} className="space-y-3.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Select label="Target Cohort" value={mcqForm.batch_id} onChange={(e) => setMcqForm((f) => ({ ...f, batch_id: e.target.value }))}>
                <option value="">Any cohort</option>
                {batches.map((b) => (<option key={b.id} value={b.id}>{b.name}</option>))}
              </Select>
              <div className="grid grid-cols-2 gap-2">
                <Select label="Difficulty" value={mcqForm.difficulty} onChange={(e) => setMcqForm((f) => ({ ...f, difficulty: e.target.value }))}>
                  <option value="easy">Easy</option>
                  <option value="medium">Medium</option>
                  <option value="hard">Hard</option>
                </Select>
                <div>
                  <label className="block text-fine font-semibold text-ink-2 mb-1.5">Count</label>
                  <input type="number" min="1" max="15" value={mcqForm.count}
                    onChange={(e) => setMcqForm((f) => ({ ...f, count: e.target.value }))}
                    className="w-full h-10 px-3 rounded-ctrl bg-card border border-hair text-sm tabular-nums font-mono text-ink focus:outline-none focus:border-acc" />
                </div>
              </div>
            </div>
            <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
              <div className="flex-1">
                <Input label="Topic / Syllabus Unit" value={mcqForm.topic} onChange={(e) => setMcqForm((f) => ({ ...f, topic: e.target.value }))} placeholder="e.g. Subjunctive mood, Newton's Second Law…" />
              </div>
              <Button type="submit" disabled={generatingMcq || (status && !status.configured)}>
                {generatingMcq ? 'Drafting…' : 'Generate Drafts'}
              </Button>
            </div>
          </form>
          {generatedQuestions.length > 0 && (
            <div className="mt-4 pt-4 border-t border-hair space-y-2.5">
              <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Latest Generated Drafts ({generatedQuestions.length})</p>
              <ul className="divide-y divide-hair">
                {generatedQuestions.map((q, idx) => (
                  <li key={q.id || idx} className="py-2.5 text-sm">
                    <p className="font-medium text-ink">
                      <span className="tabular-nums font-mono text-ink-4 mr-1.5">Q{idx + 1}.</span>
                      {q.question_text || q.stem || q.prompt || 'Draft Question'}
                    </p>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </Card>
        <Card icon={CheckCircleIcon} title="Recent generations" sub="Drafts stay invisible to students until a teacher publishes">
          {generations.length ? (
            <ul className="divide-y divide-hair text-sm">
              {generations.slice(0, 15).map((g) => (
                <li key={g.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium text-ink">{g.kind || g.type}</span>
                  <span className="text-xs text-ink-3">{g.batch_name || (g.batch_id ? `Batch #${g.batch_id}` : '—')}</span>
                  <Badge variant={g.status === 'completed' || g.status === 'ok' ? 'ok' : 'neutral'}>{g.status || 'draft'}</Badge>
                  {g.cost_paise !== undefined && g.cost_paise !== null && (
                    <span className="text-xs text-ink-3 tabular-nums font-mono">{fmtINR(paiseToInr(g.cost_paise))}</span>
                  )}
                  <span className="text-xs text-ink-4 tabular-nums font-mono">{g.created_at ? new Date(g.created_at).toLocaleDateString('en-IN') : ''}</span>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState title="Nothing generated yet" helper="Teachers generate questions from a batch's syllabus; replies to doubts appear here too." />
          )}
        </Card>
      </div>
    </DashboardLayout>
  );
}

function AdminAiView() {
  const user = useAuthStore((s) => s.user);
  const isAdmin = user?.role === 'admin';

  const [status, setStatus] = useState(null);
  const [generations, setGenerations] = useState([]);
  const [batches, setBatches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [limitInr, setLimitInr] = useState('');
  const [usage, setUsage] = useState(null);
  const [usageError, setUsageError] = useState('');

  // Provider key state (owner-managed; save replaces, never appends)
  const [keyInfo, setKeyInfo] = useState(null);
  const [keyProvider, setKeyProvider] = useState('openai');
  const [keyValue, setKeyValue] = useState('');
  const [savingKey, setSavingKey] = useState(false);

  // MCQ Generator state
  const [mcqForm, setMcqForm] = useState({
    batch_id: '',
    topic: '',
    count: '5',
    difficulty: 'medium',
  });
  const [generatingMcq, setGeneratingMcq] = useState(false);
  const [generatedQuestions, setGeneratedQuestions] = useState([]);

  // Batch Risk Brief state
  const [riskBatchId, setRiskBatchId] = useState('');
  const [riskRoster, setRiskRoster] = useState([]);
  const [loadingRisk, setLoadingRisk] = useState(false);

  // Pure loader — no state. The effects await it behind a cancellation guard,
  // so they never set state synchronously and never write state after the page
  // has gone.
  const fetchAiStatus = useCallback(async () => {
    const [st, gens, batchRes, usageRes] = await Promise.all([
      api.get('/ai/status'),
      api.get('/ai/generations', { params: { limit: 20 } }).catch(() => ({ data: { generations: [] } })),
      api.get('/batches').catch(() => ({ data: { batches: [] } })),
      api.get('/ai/usage').catch(() => ({ data: null })),
    ]);
    return {
      status: st.data,
      generations: gens.data.generations || gens.data.items || [],
      usage: usageRes.data || null,
      usageDenied: usageRes.data ? '' : 'Could not read the usage ledger.',
      limitInr: String(paiseToInr(st.data.monthly_limit_paise)),
      activeBatches: (batchRes.data?.batches || batchRes.data || []).filter(
        (b) => b.is_active !== false,
      ),
    };
  }, []);

  const applyAiStatus = useCallback((payload) => {
    setStatus(payload.status);
    setGenerations(payload.generations);
    setUsage(payload.usage);
    setUsageError(payload.usage ? '' : (payload.usageDenied || 'Could not read the usage ledger.'));
    setLimitInr(payload.limitInr);
    setBatches(payload.activeBatches);
    if (payload.activeBatches.length > 0) {
      const first = String(payload.activeBatches[0].id);
      setMcqForm((prev) => ({ ...prev, batch_id: prev.batch_id || first }));
      setRiskBatchId((prev) => prev || first);
    }
  }, []);

  const refresh = useCallback(async () => {
    try {
      applyAiStatus(await fetchAiStatus());
    } catch {
      // Background refresh after a mutation: state already updated locally.
    }
  }, [fetchAiStatus, applyAiStatus]);

  useEffect(() => {
    let cancelled = false;
    fetchAiStatus()
      .then((payload) => { if (!cancelled) applyAiStatus(payload); })
      .catch((err) => { if (!cancelled) toast.error(err?.response?.data?.error || 'Could not read AI status'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [fetchAiStatus, applyAiStatus]);

  useEffect(() => {
    if (!riskBatchId) {
      return undefined;
    }
    let cancelled = false;
    setLoadingRisk(true);
    api.get(`/batches/${riskBatchId}/students`)
      .then(({ data }) => { if (!cancelled) setRiskRoster(data.students || data || []); })
      .catch(() => { if (!cancelled) setRiskRoster([]); })
      .finally(() => { if (!cancelled) setLoadingRisk(false); });
    return () => { cancelled = true; };
  }, [riskBatchId]);

  useEffect(() => {
    let cancelled = false;
    api.get('/ai/keys')
      .then(({ data }) => {
        if (cancelled) return;
        setKeyInfo(data);
        if (data.provider) setKeyProvider(data.provider);
      })
      .catch(() => { if (!cancelled) setKeyInfo(null); });
    return () => { cancelled = true; };
  }, []);

  const saveKey = async (e) => {
    e.preventDefault();
    if (!keyValue.trim()) {
      return toast.error('Paste the provider key first');
    }
    setSavingKey(true);
    try {
      const { data } = await api.put('/ai/keys', { provider: keyProvider, key: keyValue.trim() });
      setKeyInfo((prev) => ({ ...(prev || {}), source: 'database', provider: data.provider, masked: data.masked }));
      setKeyValue('');
      toast.success('Key saved — live immediately, previous key replaced');
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not save the key');
    } finally {
      setSavingKey(false);
    }
  };

  const deleteKey = async () => {
    setSavingKey(true);
    try {
      const { data } = await api.delete('/ai/keys');
      setKeyInfo((prev) => ({ ...(prev || {}), source: data.source, provider: null, masked: null }));
      toast.success('Key removed — fell back to server env');
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not remove the key');
    } finally {
      setSavingKey(false);
    }
  };

  const saveBudget = async () => {
    const rupees = Number(limitInr);
    if (!Number.isFinite(rupees) || rupees < 0) {
      return toast.error('Enter a monthly budget in rupees');
    }
    setSaving(true);
    try {
      await api.put('/ai/budget', { monthly_limit_inr: rupees });
      toast.success('Budget saved');
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not save the budget');
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (field, value) => {
    setSaving(true);
    try {
      if (field === 'ai_enabled') {
        await api.put('/ai/kill-switch', { enabled: value });
      } else {
        await api.put('/ai/budget', { [field]: value });
      }
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not change that setting');
    } finally {
      setSaving(false);
    }
  };

  const handleGenerateMcq = async (e) => {
    e.preventDefault();
    if (!mcqForm.topic.trim()) {
      return toast.error('Enter a syllabus topic or chapter first');
    }
    if (!mcqForm.batch_id) {
      return toast.error('Select the batch this paper is for');
    }
    setGeneratingMcq(true);
    try {
      const res = await api.post('/ai/questions', {
        batch_id: Number(mcqForm.batch_id),
        chapter: mcqForm.topic.trim(),
        count: Number(mcqForm.count) || 5,
        difficulty: mcqForm.difficulty,
      });
      const qs = res.data?.questions || res.data?.items || [];
      setGeneratedQuestions(qs);
      toast.success(`Generated ${qs.length || Number(mcqForm.count) || 5} draft question(s)`);
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not generate MCQ drafts');
    } finally {
      setGeneratingMcq(false);
    }
  };

  const riskMetrics = useMemo(() => {
    const locked = riskRoster.filter((s) => s.access_status === 'locked');
    const lowCredits = riskRoster.filter(
      (s) =>
        s.remaining_units !== undefined &&
        s.remaining_units !== null &&
        Number(s.remaining_units) <= 2,
    );
    const healthy = riskRoster.filter(
      (s) =>
        s.access_status !== 'locked' &&
        (s.remaining_units === undefined || s.remaining_units === null || Number(s.remaining_units) > 2),
    );
    return { locked, lowCredits, healthy };
  }, [riskRoster]);

  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto space-y-6">
          <SkeletonDashboard />
        </div>
      </DashboardLayout>
    );
  }

  if (!status) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto space-y-6">
          <EmptyState
            title="AI status unavailable"
            helper="The /api/ai/status endpoint did not respond."
          />
        </div>
      </DashboardLayout>
    );
  }

  const spent = paiseToInr(status.month_spent_paise);
  const limit = paiseToInr(status.monthly_limit_paise);
  const pct = limit > 0 ? Math.min(100, Math.round((spent / limit) * 100)) : 0;

  const activeCapsCount = [
    status.kill_switch_on,
    status.doubt_tutor_enabled,
    status.transcription_enabled,
  ].filter(Boolean).length;

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page Header */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              ACADEMIC COPILOT &amp; GOVERNANCE
            </p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
              AI Assistant &amp; Budget Controls
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              Manage institute-wide LLM capabilities, monthly token spend caps, question generation, and batch risk briefings
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Badge variant={status.configured ? 'ok' : 'warn'} dot>
              {status.configured ? 'Provider Ready' : 'Not Configured'}
            </Badge>
          </div>
        </div>

        {/* C01 Sliced KPI StatBand */}
        <StatBand
          stats={[
            {
              label: 'Provider Status',
              value: status.configured ? (status.provider || 'Active') : 'Offline',
              tone: status.configured ? 'text-ok-ink' : 'text-warn-ink',
            },
            {
              label: 'Monthly Spend',
              value: `${fmtINR(spent)}`,
              tone: pct >= 90 ? 'text-bad-ink' : 'text-ink',
            },
            {
              label: 'Monthly Cap',
              value: `${fmtINR(limit)}`,
              tone: 'text-ink',
            },
            {
              label: 'Active Capabilities',
              value: `${activeCapsCount} / 3`,
              tone: activeCapsCount > 0 ? 'text-acc' : 'text-ink-3',
            },
          ]}
        />

        {!status.configured && (
          <div className="bg-warn-tint rounded-ctrl p-3.5 border border-warn/20 text-sm text-warn-ink">
            AI is not live yet: <strong>{status.not_configured_reason || 'no provider configured'}</strong>.
            Add the provider key and a budget, then switch the capabilities on below.
          </div>
        )}

        {/* 12-Column Grid: Left 5 cols Governance & Budget Cap | Right 7 cols MCQ Generator & Batch Risk Brief */}
        <Card icon={CheckCircleIcon} title="Usage history & cost" sub="Spend ledger for the current month, per model, plus guardrail refusals">
          {usageError && !usage ? (
            <p className="text-body-sm text-bad" role="alert">{usageError}</p>
          ) : !usage ? (
            <EmptyState title="No usage recorded yet" helper="Spend appears here once the first model call is billed." />
          ) : (
            <div className="space-y-3.5">
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-ink-3">Month {usage.month || ''}</span>
                <span className="tabular-nums font-mono font-semibold text-ink">
                  {fmtINR(paiseToInr(usage.month_spent_paise))} of {fmtINR(paiseToInr(usage.monthly_limit_paise))}
                  {usage.utilisation_percent !== null && usage.utilisation_percent !== undefined ? ` · ${usage.utilisation_percent}%` : ''}
                </span>
              </div>
              {(usage.models || []).length ? (
                <ul className="divide-y divide-hair text-sm">
                  {usage.models.map((m) => (
                    <li key={m.model} className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-ink font-mono text-xs">{m.model}</span>
                      <span className="text-xs text-ink-3 tabular-nums font-mono">
                        {m.requests ?? 0} req · {m.prompt_tokens ?? 0}+{m.completion_tokens ?? 0} tok
                      </span>
                      <span className="text-xs text-ink font-semibold tabular-nums font-mono">{fmtINR(paiseToInr(m.cost_paise))}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-xs text-ink-3">No model calls billed this month.</p>
              )}
              {(usage.guardrail_events || []).length > 0 && (
                <div className="pt-3 border-t border-hair">
                  <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1.5">Guardrail events</p>
                  <ul className="divide-y divide-hair text-sm">
                    {usage.guardrail_events.slice(0, 8).map((g, idx) => (
                      <li key={`${g.event}-${g.code}-${idx}`} className="py-2 flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono text-xs text-ink-2">{g.event} · {g.code}</span>
                        <span className="text-xs text-ink-3 tabular-nums font-mono">×{g.count}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {usage.price_warning && <p className="text-xs text-ink-4">{usage.price_warning}</p>}
            </div>
          )}
        </Card>
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          {/* Left 5 Columns: Governance, Capabilities & Monthly Budget Cap */}
          <div className="lg:col-span-5 space-y-6">
            <Card icon={KeyIcon} title="Provider Key" sub="Save replaces the previous key instantly">
              <div className="space-y-3">
                <Row label="Source" value={keyInfo?.source === 'database' ? 'Saved in app' : keyInfo?.source === 'env' ? 'Server env' : 'None'} mono />
                {keyInfo?.masked && (
                  <Row label="Current key" value={`${keyInfo.provider || ''} ${keyInfo.masked}`} mono />
                )}
                {isAdmin ? (
                  <form onSubmit={saveKey} className="space-y-3">
                    <Select label="Provider" value={keyProvider} onChange={(e) => setKeyProvider(e.target.value)}>
                      <option value="openai">OpenAI</option>
                      <option value="anthropic">Anthropic</option>
                      <option value="gemini">Google Gemini</option>
                      <option value="openai_compatible">OpenAI-compatible gateway</option>
                    </Select>
                    <Input
                      label="API key"
                      type="password"
                      value={keyValue}
                      onChange={(e) => setKeyValue(e.target.value)}
                      placeholder="Paste new key — replaces the old one"
                      autoComplete="off"
                    />
                    <div className="flex flex-wrap gap-2">
                      <Button type="submit" disabled={savingKey}>Save &amp; replace</Button>
                      {keyInfo?.masked && (
                        <Button type="button" variant="secondary" onClick={deleteKey} disabled={savingKey}>
                          Remove
                        </Button>
                      )}
                    </div>
                  </form>
                ) : (
                  <p className="text-body-sm text-ink-3">Only the platform owner can change keys.</p>
                )}
              </div>
            </Card>
            <Card icon={BanIcon} title="Capabilities" sub="Each switch is audited in ai_budget_audit">
              {isAdmin ? (
                <div className="space-y-3">
                  <div className="flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant={status.kill_switch_on ? 'primary' : 'secondary'}
                      onClick={() => toggle('ai_enabled', !status.kill_switch_on)}
                      disabled={saving}
                    >
                      AI {status.kill_switch_on ? 'ON' : 'OFF'}
                    </Button>
                    <Button
                      size="sm"
                      variant={status.doubt_tutor_enabled ? 'primary' : 'secondary'}
                      onClick={() => toggle('doubt_tutor_enabled', !status.doubt_tutor_enabled)}
                      disabled={saving}
                    >
                      Doubt tutor {status.doubt_tutor_enabled ? 'ON' : 'OFF'}
                    </Button>
                    <Button
                      size="sm"
                      variant={status.transcription_enabled ? 'primary' : 'secondary'}
                      onClick={() => toggle('transcription_enabled', !status.transcription_enabled)}
                      disabled={saving}
                    >
                      Transcription {status.transcription_enabled ? 'ON' : 'OFF'}
                    </Button>
                  </div>
                  <p className="text-xs text-ink-4">
                    Everything generated remains a draft until a teacher explicitly reviews and publishes it.
                  </p>
                </div>
              ) : (
                <div className="space-y-1">
                  <Row label="AI master switch" value={status.kill_switch_on ? 'On' : 'Off'} />
                  <Row label="Doubt tutor" value={status.doubt_tutor_enabled ? 'On' : 'Off'} />
                  <Row label="Transcription" value={status.transcription_enabled ? 'On' : 'Off'} />
                </div>
              )}
            </Card>

            <Card
              icon={SparklesIcon}
              title="Monthly budget"
              sub="Hard ceiling. A runaway client cannot bill us past this."
            >
              <div className="space-y-3.5">
                <div className="flex items-baseline justify-between text-sm">
                  <span className="text-ink-3">Spent this month</span>
                  <span className="tabular-nums font-mono font-semibold text-ink">
                    {fmtINR(spent)} of {fmtINR(limit)}
                  </span>
                </div>
                <div
                  className="h-2 rounded-full bg-slab overflow-hidden"
                  role="progressbar"
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={`h-full rounded-full ${pct >= 90 ? 'bg-bad' : pct >= 70 ? 'bg-warn' : 'bg-ok'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
                {isAdmin && (
                  <div className="flex items-end gap-2 pt-2">
                    <div className="flex-1">
                      <Input
                        label="Monthly limit (₹)"
                        type="number"
                        min="0"
                        step="100"
                        value={limitInr}
                        onChange={(e) => setLimitInr(e.target.value)}
                      />
                    </div>
                    <Button onClick={saveBudget} disabled={saving}>
                      Save
                    </Button>
                  </div>
                )}
                {!isAdmin && (
                  <p className="text-xs text-ink-4">Only the institute owner can change the budget.</p>
                )}
              </div>
            </Card>

            <Card icon={KeyIcon} title="Provider" sub="What the platform would call right now">
              <div className="divide-y divide-hair">
                <Row label="Provider" value={status.provider || '—'} mono />
                <Row label="Model" value={status.model || '—'} mono />
                <Row
                  label="Configured"
                  value={status.configured ? 'Yes' : 'No'}
                  tone={status.configured ? 'text-ok-ink' : 'text-warn-ink'}
                />
                <Row label="Prompt version" value={status.prompt_version || '—'} mono />
                <Row label="Price table as of" value={status.prices_as_of || '—'} mono />
                {status.fake_provider_installed && (
                  <Row label="Test provider" value="active — no real calls are billed" tone="text-ink-3" />
                )}
              </div>
            </Card>
          </div>

          {/* Right 7 Columns: MCQ Generator, Batch Risk Brief & Recent Generations */}
          <div className="lg:col-span-7 space-y-6">
            {/* MCQ Generator */}
            <Card
              icon={BookIcon}
              title="MCQ Question Generator"
              sub="Draft syllabus-aligned multiple-choice questions for teacher review"
            >
              <form onSubmit={handleGenerateMcq} className="space-y-3.5">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <Select
                      label="Target Cohort"
                      value={mcqForm.batch_id}
                      onChange={(e) => setMcqForm((f) => ({ ...f, batch_id: e.target.value }))}
                    >
                      <option value="">Any cohort</option>
                      {batches.map((b) => (
                        <option key={b.id} value={b.id}>{b.name}</option>
                      ))}
                    </Select>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <Select
                        label="Difficulty"
                        value={mcqForm.difficulty}
                        onChange={(e) => setMcqForm((f) => ({ ...f, difficulty: e.target.value }))}
                      >
                        <option value="easy">Easy</option>
                        <option value="medium">Medium</option>
                        <option value="hard">Hard</option>
                      </Select>
                    </div>
                    <div>
                      <label className="block text-fine font-semibold text-ink-2 mb-1.5">
                        Count
                      </label>
                      <input
                        type="number"
                        min="1"
                        max="15"
                        value={mcqForm.count}
                        onChange={(e) => setMcqForm((f) => ({ ...f, count: e.target.value }))}
                        className="w-full h-10 px-3 rounded-ctrl bg-card border border-hair text-sm tabular-nums font-mono text-ink focus:outline-none focus:border-acc"
                      />
                    </div>
                  </div>
                </div>

                <div className="flex flex-col sm:flex-row sm:items-end gap-2.5">
                  <div className="flex-1">
                    <Input
                      label="Topic / Syllabus Unit"
                      value={mcqForm.topic}
                      onChange={(e) => setMcqForm((f) => ({ ...f, topic: e.target.value }))}
                      placeholder="e.g. Subjunctive mood, Newton's Second Law, Organic Halides…"
                    />
                  </div>
                  <Button type="submit" disabled={generatingMcq || !status.configured}>
                    {generatingMcq ? 'Drafting…' : 'Generate Drafts'}
                  </Button>
                </div>
              </form>

              {generatedQuestions.length > 0 && (
                <div className="mt-4 pt-4 border-t border-hair space-y-2.5">
                  <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">
                    Latest Generated Drafts ({generatedQuestions.length})
                  </p>
                  <ul className="divide-y divide-hair">
                    {generatedQuestions.map((q, idx) => (
                      <li key={q.id || idx} className="py-2.5 text-sm">
                        <p className="font-medium text-ink">
                          <span className="tabular-nums font-mono text-ink-4 mr-1.5">Q{idx + 1}.</span>
                          {q.question_text || q.stem || q.prompt || 'Draft Question'}
                        </p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </Card>

            {/* Batch Risk Brief */}
            <Card
              icon={ShieldIcon}
              title="Batch Risk Brief"
              sub="Live cohort triage across fee locks, low class credits, and active learners"
              controls={
                batches.length > 0 && (
                  <Select
                    size="sm"
                    value={riskBatchId}
                    onChange={(e) => setRiskBatchId(e.target.value)}
                    aria-label="Select batch for risk brief"
                  >
                    {batches.map((b) => (
                      <option key={b.id} value={b.id}>{b.name}</option>
                    ))}
                  </Select>
                )
              }
            >
              {loadingRisk ? (
                <p className="text-xs text-ink-3 font-mono">Analysing cohort roster…</p>
              ) : batches.length === 0 ? (
                <EmptyState title="No active cohorts" helper="Create a batch to inspect student risk indicators." />
              ) : (
                <div className="space-y-4">
                  <div className="grid grid-cols-3 gap-3">
                    <div className="bg-inset border border-hair rounded-ctrl p-3">
                      <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Healthy</p>
                      <p className="mt-1 text-lg font-bold text-ok-ink tabular-nums font-mono">
                        {riskMetrics.healthy.length}
                      </p>
                    </div>
                    <div className="bg-inset border border-hair rounded-ctrl p-3">
                      <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Low Credits (≤2)</p>
                      <p className="mt-1 text-lg font-bold text-warn-ink tabular-nums font-mono">
                        {riskMetrics.lowCredits.length}
                      </p>
                    </div>
                    <div className="bg-inset border border-hair rounded-ctrl p-3">
                      <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Locked on Dues</p>
                      <p className="mt-1 text-lg font-bold text-bad-ink tabular-nums font-mono">
                        {riskMetrics.locked.length}
                      </p>
                    </div>
                  </div>

                  {(riskMetrics.locked.length > 0 || riskMetrics.lowCredits.length > 0) ? (
                    <ul className="divide-y divide-hair text-sm">
                      {[...riskMetrics.locked, ...riskMetrics.lowCredits]
                        .filter((s, idx, arr) => arr.findIndex((x) => (x.student_id ?? x.id) === (s.student_id ?? s.id)) === idx)
                        .slice(0, 5)
                        .map((s) => (
                          <li key={s.student_id ?? s.id} className="py-2.5 flex items-center justify-between gap-3">
                            <div className="min-w-0">
                              <p className="font-medium text-ink truncate">{s.name || s.student_name}</p>
                              <p className="text-xs text-ink-4 tabular-nums font-mono">
                                {s.roll_number || 'No Roll #'}
                                {s.remaining_units !== undefined ? ` · ${s.remaining_units} credits left` : ''}
                              </p>
                            </div>
                            {s.access_status === 'locked' ? (
                              <Badge variant="bad" dot>Locked on Dues</Badge>
                            ) : (
                              <Badge variant="warn" dot>Low Credits</Badge>
                            )}
                          </li>
                        ))}
                    </ul>
                  ) : (
                    <p className="text-xs text-ink-3">
                      All <span className="tabular-nums font-mono font-semibold text-ink">{riskRoster.length}</span> enrolled student(s) in this cohort are unlocked and in good standing.
                    </p>
                  )}
                </div>
              )}
            </Card>

            {/* Recent Generations Audit Log */}
            <Card
              icon={CheckCircleIcon}
              title="Recent generations"
              sub="Drafts stay invisible to students until a teacher publishes"
            >
              {generations.length ? (
                <ul className="divide-y divide-hair text-sm">
                  {generations.slice(0, 15).map((g) => (
                    <li key={g.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium text-ink">{g.kind || g.type}</span>
                      <span className="text-xs text-ink-3">
                        {g.batch_name || (g.batch_id ? `Batch #${g.batch_id}` : '—')}
                      </span>
                      <Badge variant={g.status === 'completed' || g.status === 'ok' ? 'ok' : 'neutral'}>
                        {g.status || 'draft'}
                      </Badge>
                      {g.cost_paise !== undefined && g.cost_paise !== null && (
                        <span className="text-xs text-ink-3 tabular-nums font-mono">{fmtINR(paiseToInr(g.cost_paise))}</span>
                      )}
                      <span className="text-xs text-ink-4 tabular-nums font-mono">
                        {g.created_at ? new Date(g.created_at).toLocaleDateString('en-IN') : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState
                  title="Nothing generated yet"
                  helper="Teachers generate questions from a batch's syllabus; replies to doubts appear here too."
                />
              )}
            </Card>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}

