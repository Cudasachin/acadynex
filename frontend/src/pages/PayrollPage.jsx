import PageShell from '../components/PageShell';
import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import Card from '../components/Card';
import Button from '../components/Button';
import EmptyState from '../components/EmptyState';
import { CashIcon } from '../components/Icon';
import DataGrid from '../components/data/DataGrid';
import { IdentityCell, StatusCell } from '../components/data/cells';
import api from '../services/api';

const STRINGS = {
  eyebrow: 'Payroll',
  title: 'Class-count payroll',
  subtitle: 'Per-class price cards and draft runs (055 tables). Timesheets live under Admin payroll.',
  refresh: 'Refresh',
  rulesTitle: 'Price cards',
  rulesEmpty: 'No price cards',
  rulesEmptyHelper: 'Add a default card or a per-teacher card with the form below.',
  teacherId: 'Teacher ID (blank = default)',
  perClass: 'Per class (INR)',
  perHour: 'Per hour (INR, optional)',
  effectiveFrom: 'Effective from',
  addRule: 'Save price card',
  saving: 'Saving…',
  delete: 'Delete',
  draftTitle: 'Draft a run',
  periodStart: 'Period start',
  periodEnd: 'Period end',
  periodShortcut: 'Month (YYYY-MM)',
  applyMonth: 'Apply',
  countsTitle: 'Class counts (caller-supplied)',
  addRow: 'Add row',
  remove: 'Remove',
  draftRun: 'Draft run',
  drafting: 'Drafting…',
  runsTitle: 'Runs',
  runsEmpty: 'No runs yet',
  runsEmptyHelper: 'Draft the first run with the wizard above.',
  linesTitle: 'Run lines',
  linesEmpty: 'Select a run to see its lines',
  approve: 'Approve',
  pay: 'Mark paid',
  working: '…',
};

function fmtMinor(minor, currency) {
  const code = String(currency || 'INR').toUpperCase();
  const v = Math.round(Number(minor) || 0) / 100;
  return `${code} ${v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function parseLines(run) {
  if (!run) return { lines: [], grandMinor: 0, teacherCount: 0, currency: 'INR' };
  let payload = run.lines;
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload); } catch { return { lines: [], grandMinor: 0, teacherCount: 0, currency: 'INR' }; }
  }
  if (Array.isArray(payload)) return { lines: payload, grandMinor: payload.reduce((a, l) => a + (Number(l.totalMinor) || 0), 0), teacherCount: new Set(payload.map((l) => l.teacher_id)).size, currency: 'INR' };
  if (payload && Array.isArray(payload.lines)) {
    return {
      lines: payload.lines,
      grandMinor: Number(payload.grandMinor) || 0,
      teacherCount: Number(payload.teacherCount) || 0,
      currency: payload.currency || 'INR',
    };
  }
  return { lines: [], grandMinor: 0, teacherCount: 0, currency: 'INR' };
}

function monthBounds(period) {
  const m = String(period || '').trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return null;
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { start: `${m[1]}-${m[2]}-01`, end: `${m[1]}-${m[2]}-${String(last).padStart(2, '0')}` };
}

const TONE = { draft: 'neutral', approved: 'info', paid: 'ok', void: 'bad' };

/**
 * PayrollPage — 055 class-count payroll (NEW, does not replace AdminPayrollPage).
 * Mount (App.jsx — snippet only, central file is frozen):
 *   <Route path="/dashboard/payroll-runs" element={<ProtectedRoute allowedRoles={['admin','sub_admin']}><PayrollPage /></ProtectedRoute>} />
 */
export default function PayrollPage({ embedded = false } = {}) {
  const [rules, setRules] = useState([]);
  const [rulesLoading, setRulesLoading] = useState(true);
  const [ruleForm, setRuleForm] = useState({ teacher_id: '', per_class: '', per_hour: '', effective_from: '' });
  const [savingRule, setSavingRule] = useState(false);
  const [deletingId, setDeletingId] = useState(null);

  const [runs, setRuns] = useState([]);
  const [runsLoading, setRunsLoading] = useState(true);
  const [selectedId, setSelectedId] = useState(null);
  const [actingId, setActingId] = useState(null);

  const [period, setPeriod] = useState({ period_start: '', period_end: '', shortcut: '' });
  const [counts, setCounts] = useState([{ teacher_id: '', classes: '', hours: '' }]);
  const [drafting, setDrafting] = useState(false);

  const fetchRules = async () => {
    setRulesLoading(true);
    try {
      const { data } = await api.get('/payroll/rules');
      setRules(Array.isArray(data) ? data : []);
    } catch (err) {
      if (err.response?.status !== 404) toast.error('Failed to load price cards');
      setRules([]);
    } finally {
      setRulesLoading(false);
    }
  };

  const fetchRuns = async () => {
    setRunsLoading(true);
    try {
      const { data } = await api.get('/payroll/runs');
      const list = Array.isArray(data) ? data : [];
      setRuns(list);
      if (selectedId === null && list.length > 0) setSelectedId(list[0].id);
    } catch (err) {
      if (err.response?.status !== 404) toast.error('Failed to load runs');
      setRuns([]);
    } finally {
      setRunsLoading(false);
    }
  };

  // Mount load: promise chain with cancellation guard, so state is only set
  // in callbacks (never synchronously in the effect body) and never after unmount.
  useEffect(() => {
    let cancelled = false;
    Promise.all([api.get('/payroll/rules'), api.get('/payroll/runs')])
      .then(([rulesRes, runsRes]) => {
        if (cancelled) return;
        const ruleList = Array.isArray(rulesRes.data) ? rulesRes.data : [];
        const runList = Array.isArray(runsRes.data) ? runsRes.data : [];
        setRules(ruleList);
        setRuns(runList);
        if (runList.length > 0) setSelectedId((prev) => prev ?? runList[0].id);
      })
      .catch(() => { if (!cancelled) toast.error('Failed to load payroll'); })
      .finally(() => { if (!cancelled) { setRulesLoading(false); setRunsLoading(false); } });
    return () => { cancelled = true; };
  }, []);

  const selectedRun = useMemo(() => runs.find((r) => String(r.id) === String(selectedId)) || null, [runs, selectedId]);
  const parsed = useMemo(() => parseLines(selectedRun), [selectedRun]);

  const saveRule = async (e) => {
    e.preventDefault();
    const perClassMinor = Math.round(Number(ruleForm.per_class) * 100);
    if (!Number.isSafeInteger(perClassMinor) || perClassMinor < 0) return toast.error('Per-class amount must be zero or positive');
    let perHourMinor = null;
    if (String(ruleForm.per_hour).trim() !== '') {
      perHourMinor = Math.round(Number(ruleForm.per_hour) * 100);
      if (!Number.isSafeInteger(perHourMinor) || perHourMinor < 0) return toast.error('Per-hour amount must be zero or positive');
    }
    let teacherId = null;
    if (String(ruleForm.teacher_id).trim() !== '') {
      teacherId = Number(ruleForm.teacher_id);
      if (!Number.isSafeInteger(teacherId) || teacherId < 1) return toast.error('Teacher ID must be a positive integer');
    }
    setSavingRule(true);
    try {
      await api.post('/payroll/rules', {
        teacher_id: teacherId,
        per_class_minor: perClassMinor,
        per_hour_minor: perHourMinor,
        effective_from: ruleForm.effective_from || null,
      });
      toast.success('Price card saved');
      setRuleForm({ teacher_id: '', per_class: '', per_hour: '', effective_from: '' });
      fetchRules();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not save price card');
    } finally {
      setSavingRule(false);
    }
  };

  const deleteRule = async (id) => {
    setDeletingId(id);
    try {
      await api.delete(`/payroll/rules/${id}`);
      toast.success('Price card deleted');
      fetchRules();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not delete price card');
    } finally {
      setDeletingId(null);
    }
  };

  const applyShortcut = () => {
    const b = monthBounds(period.shortcut);
    if (!b) return toast.error('Month must be YYYY-MM');
    setPeriod({ ...period, period_start: b.start, period_end: b.end });
  };

  const updateCount = (idx, patch) => {
    setCounts((prev) => prev.map((row, i) => (i === idx ? { ...row, ...patch } : row)));
  };

  const draftRun = async (e) => {
    e.preventDefault();
    if (!period.period_start || !period.period_end) return toast.error('Period start and end are required');
    const payload = [];
    for (const [i, row] of counts.entries()) {
      const teacherId = Number(row.teacher_id);
      const classes = row.classes === '' ? 0 : Number(row.classes);
      const hours = row.hours === '' ? 0 : Number(row.hours);
      if (!Number.isSafeInteger(teacherId) || teacherId < 1) return toast.error(`Row ${i + 1}: teacher ID must be a positive integer`);
      if (!Number.isSafeInteger(classes) || classes < 0) return toast.error(`Row ${i + 1}: classes must be zero or a positive integer`);
      if (!Number.isFinite(hours) || hours < 0) return toast.error(`Row ${i + 1}: hours must be zero or positive`);
      payload.push({ teacher_id: teacherId, classes, hours });
    }
    if (!payload.length) return toast.error('Add at least one count row');
    setDrafting(true);
    try {
      const { data } = await api.post('/payroll/runs/draft', {
        period_start: period.period_start,
        period_end: period.period_end,
        counts: payload,
      });
      toast.success('Run drafted');
      setCounts([{ teacher_id: '', classes: '', hours: '' }]);
      await fetchRuns();
      if (data?.id) setSelectedId(data.id);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not draft run');
    } finally {
      setDrafting(false);
    }
  };

  const transition = async (id, action) => {
    setActingId(`${action}:${id}`);
    try {
      await api.post(`/payroll/runs/${id}/${action}`);
      toast.success(action === 'approve' ? 'Run approved' : 'Run marked paid');
      fetchRuns();
    } catch (err) {
      toast.error(err.response?.data?.error || `Could not ${action} run`);
    } finally {
      setActingId(null);
    }
  };

  const ruleColumns = [
    { key: 'teacher', header: 'Teacher', render: (r) => <IdentityCell name={r.teacher_id ? `Teacher #${r.teacher_id}` : 'Default card'} secondary={r.effective_from ? String(r.effective_from).slice(0, 10) : 'No start date'} seed={r.id} /> },
    { key: 'per_class', header: 'Per class', width: 150, render: (r) => <span className="font-mono tabular-nums text-sm text-ink">{fmtMinor(r.per_class_minor)}</span> },
    { key: 'per_hour', header: 'Per hour', width: 150, render: (r) => <span className="font-mono tabular-nums text-sm text-ink">{r.per_hour_minor === null || r.per_hour_minor === undefined ? '—' : fmtMinor(r.per_hour_minor)}</span> },
    {
      key: 'actions', header: '', align: 'right', width: 110,
      render: (r) => (
        <div className="inline-flex justify-end" onClick={(ev) => ev.stopPropagation()}>
          <Button size="xs" variant="secondary" disabled={deletingId === r.id} onClick={() => deleteRule(r.id)}>
            {deletingId === r.id ? STRINGS.working : STRINGS.delete}
          </Button>
        </div>
      ),
    },
  ];

  const runColumns = [
    { key: 'period', header: 'Period', render: (r) => <IdentityCell name={`${String(r.period_start).slice(0, 10)} → ${String(r.period_end).slice(0, 10)}`} secondary={`Run #${r.id}`} seed={r.id} /> },
    { key: 'status', header: 'Status', width: 130, render: (r) => <StatusCell label={r.status} toneName={TONE[r.status] || 'neutral'} /> },
    {
      key: 'actions', header: '', align: 'right', width: 220,
      render: (r) => (
        <div className="inline-flex justify-end gap-2" onClick={(ev) => ev.stopPropagation()}>
          <Button size="xs" variant="secondary" disabled={actingId !== null} onClick={() => setSelectedId(r.id)}>Lines</Button>
          {r.status === 'draft' && (
            <Button size="xs" variant="primary" disabled={actingId !== null} onClick={() => transition(r.id, 'approve')}>
              {actingId === `approve:${r.id}` ? STRINGS.working : STRINGS.approve}
            </Button>
          )}
          {r.status === 'approved' && (
            <Button size="xs" variant="primary" disabled={actingId !== null} onClick={() => transition(r.id, 'pay')}>
              {actingId === `pay:${r.id}` ? STRINGS.working : STRINGS.pay}
            </Button>
          )}
        </div>
      ),
    },
  ];

  const lineColumns = [
    { key: 'teacher', header: 'Teacher', render: (l, i) => <IdentityCell name={`Teacher #${l.teacher_id}`} secondary={l.rule_id ? `Rule #${l.rule_id}` : 'No rule'} seed={l.teacher_id || i} /> },
    { key: 'classes', header: 'Classes', width: 100, render: (l) => <span className="font-mono tabular-nums text-sm text-ink">{l.classes}</span> },
    { key: 'hours', header: 'Hours', width: 100, render: (l) => <span className="font-mono tabular-nums text-sm text-ink">{l.hours}</span> },
    { key: 'total', header: 'Total', width: 170, align: 'right', render: (l) => <span className="font-mono tabular-nums text-sm text-ink">{fmtMinor(l.totalMinor, parsed.currency)}</span> },
  ];

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-7xl mx-auto space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">{STRINGS.eyebrow}</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">{STRINGS.title}</h1>
            <p className="text-body-sm text-ink-3 mt-1">{STRINGS.subtitle}</p>
          </div>
          <div className="flex gap-2">
            <Button size="md" variant="secondary" className="px-3" onClick={() => { fetchRules(); fetchRuns(); }}>{STRINGS.refresh}</Button>
          </div>
        </div>

        <section className="space-y-3">
          <h2 className="text-label font-semibold text-ink">{STRINGS.rulesTitle}</h2>
          <Card>
            <form onSubmit={saveRule} className="flex flex-wrap items-end gap-3">
              <label className="text-micro text-ink-3">{STRINGS.teacherId}
                <input value={ruleForm.teacher_id} onChange={(e) => setRuleForm({ ...ruleForm, teacher_id: e.target.value })}
                  className="ml-2 h-9 w-28 rounded-full bg-inset border border-hair px-3 text-fine text-ink" placeholder="blank" />
              </label>
              <label className="text-micro text-ink-3">{STRINGS.perClass}
                <input value={ruleForm.per_class} onChange={(e) => setRuleForm({ ...ruleForm, per_class: e.target.value })}
                  className="ml-2 h-9 w-32 rounded-full bg-inset border border-hair px-3 text-fine text-ink" placeholder="500.00" />
              </label>
              <label className="text-micro text-ink-3">{STRINGS.perHour}
                <input value={ruleForm.per_hour} onChange={(e) => setRuleForm({ ...ruleForm, per_hour: e.target.value })}
                  className="ml-2 h-9 w-32 rounded-full bg-inset border border-hair px-3 text-fine text-ink" placeholder="800.00" />
              </label>
              <label className="text-micro text-ink-3">{STRINGS.effectiveFrom}
                <input type="date" value={ruleForm.effective_from} onChange={(e) => setRuleForm({ ...ruleForm, effective_from: e.target.value })}
                  className="ml-2 h-9 rounded-full bg-inset border border-hair px-3 text-fine text-ink" />
              </label>
              <Button size="md" type="submit" disabled={savingRule}>{savingRule ? STRINGS.saving : STRINGS.addRule}</Button>
            </form>
          </Card>
          {rulesLoading ? (
            <Card><p className="text-sm text-ink-3 font-mono p-2">Loading price cards…</p></Card>
          ) : rules.length === 0 ? (
            <Card><EmptyState icon={CashIcon} title={STRINGS.rulesEmpty} helper={STRINGS.rulesEmptyHelper} /></Card>
          ) : (
            <DataGrid ariaLabel="Payroll rules" columns={ruleColumns} rows={rules} rowKey="id"
              empty={<EmptyState icon={CashIcon} title={STRINGS.rulesEmpty} helper={STRINGS.rulesEmptyHelper} />} />
          )}
        </section>

        <section className="space-y-3">
          <h2 className="text-label font-semibold text-ink">{STRINGS.draftTitle}</h2>
          <Card>
            <form onSubmit={draftRun} className="space-y-4">
              <div className="flex flex-wrap items-end gap-3">
                <label className="text-micro text-ink-3">{STRINGS.periodStart}
                  <input type="date" value={period.period_start} onChange={(e) => setPeriod({ ...period, period_start: e.target.value })}
                    className="ml-2 h-9 rounded-full bg-inset border border-hair px-3 text-fine text-ink" />
                </label>
                <label className="text-micro text-ink-3">{STRINGS.periodEnd}
                  <input type="date" value={period.period_end} onChange={(e) => setPeriod({ ...period, period_end: e.target.value })}
                    className="ml-2 h-9 rounded-full bg-inset border border-hair px-3 text-fine text-ink" />
                </label>
                <label className="text-micro text-ink-3">{STRINGS.periodShortcut}
                  <input value={period.shortcut} onChange={(e) => setPeriod({ ...period, shortcut: e.target.value })}
                    className="ml-2 h-9 w-28 rounded-full bg-inset border border-hair px-3 text-fine text-ink" placeholder="2026-11" />
                </label>
                <Button size="md" variant="secondary" type="button" onClick={applyShortcut}>{STRINGS.applyMonth}</Button>
              </div>
              <div className="space-y-2">
                <p className="text-micro text-ink-3">{STRINGS.countsTitle}</p>
                {counts.map((row, idx) => (
                  <div key={idx} className="flex flex-wrap items-center gap-2">
                    <input value={row.teacher_id} onChange={(e) => updateCount(idx, { teacher_id: e.target.value })}
                      className="h-9 w-28 rounded-full bg-inset border border-hair px-3 text-fine text-ink" placeholder="Teacher ID" />
                    <input value={row.classes} onChange={(e) => updateCount(idx, { classes: e.target.value })}
                      className="h-9 w-28 rounded-full bg-inset border border-hair px-3 text-fine text-ink" placeholder="Classes" />
                    <input value={row.hours} onChange={(e) => updateCount(idx, { hours: e.target.value })}
                      className="h-9 w-28 rounded-full bg-inset border border-hair px-3 text-fine text-ink" placeholder="Hours" />
                    <Button size="xs" variant="secondary" type="button" disabled={counts.length <= 1}
                      onClick={() => setCounts((prev) => prev.filter((_, i) => i !== idx))}>{STRINGS.remove}</Button>
                  </div>
                ))}
                <Button size="xs" variant="secondary" type="button" onClick={() => setCounts((prev) => [...prev, { teacher_id: '', classes: '', hours: '' }])}>
                  {STRINGS.addRow}
                </Button>
              </div>
              <Button size="md" type="submit" disabled={drafting}>{drafting ? STRINGS.drafting : STRINGS.draftRun}</Button>
            </form>
          </Card>
        </section>

        <section className="space-y-3">
          <h2 className="text-label font-semibold text-ink">{STRINGS.runsTitle}</h2>
          {runsLoading ? (
            <Card><p className="text-sm text-ink-3 font-mono p-2">Loading runs…</p></Card>
          ) : runs.length === 0 ? (
            <Card><EmptyState icon={CashIcon} title={STRINGS.runsEmpty} helper={STRINGS.runsEmptyHelper} /></Card>
          ) : (
            <DataGrid ariaLabel="Payroll runs" columns={runColumns} rows={runs} rowKey="id"
              onRowClick={(r) => setSelectedId(r.id)}
              empty={<EmptyState icon={CashIcon} title={STRINGS.runsEmpty} helper={STRINGS.runsEmptyHelper} />} />
          )}
        </section>

        <section className="space-y-3">
          <div className="flex items-baseline justify-between">
            <h2 className="text-label font-semibold text-ink">{STRINGS.linesTitle}</h2>
            {selectedRun && (
              <p className="font-mono tabular-nums text-sm text-ink-2">
                {fmtMinor(parsed.grandMinor, parsed.currency)} · {parsed.teacherCount} teachers
              </p>
            )}
          </div>
          {!selectedRun || parsed.lines.length === 0 ? (
            <Card><EmptyState icon={CashIcon} title={STRINGS.linesTitle} helper={STRINGS.linesEmpty} /></Card>
          ) : (
            <DataGrid ariaLabel="Run lines" columns={lineColumns} rows={parsed.lines.map((l, i) => ({ ...l, id: `${l.teacher_id}-${i}` }))} rowKey="id"
              empty={<EmptyState icon={CashIcon} title={STRINGS.linesTitle} helper={STRINGS.linesEmpty} />} />
          )}
        </section>
      </div>
    </PageShell>
  );
}
