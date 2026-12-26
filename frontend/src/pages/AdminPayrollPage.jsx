import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Badge from '../components/Badge';
import Button from '../components/Button';
import Modal from '../components/Modal';
import Input from '../components/Input';
import Select from '../components/ui/Select';
import SendEmailButton from '../components/SendEmailButton';
import EmptyState from '../components/EmptyState';
import { SkeletonDashboard } from '../components/Skeleton';
import ExportButton from '../components/ExportButton';
import { UserTeacherIcon, CheckCircleIcon, CashIcon } from '../components/Icon';
import { fmtINR } from '../utils/money';
import DataGrid from '../components/data/DataGrid';
import { IdentityCell, MetricCell, StatusCell, MoneyCell } from '../components/data/cells';

// Period defaults to the current month. The timesheet is derived from the
// join/leave timestamps we already capture in class_participants, so there is
// nothing for a teacher to fill in and nothing to dispute afterwards.
function monthStart() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`;
}
function monthEnd() {
  const d = new Date();
  const last = new Date(d.getFullYear(), d.getMonth() + 1, 0);
  return `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, '0')}-${String(last.getDate()).padStart(2, '0')}`;
}

const inr = (paise) => `${fmtINR((paise || 0) / 100)}`;

function getInitials(name) {
  if (!name || typeof name !== 'string') return 'FC';
  return (
    name
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() || '')
      .join('') || 'FC'
  );
}

export default function AdminPayrollPage() {
  const [range, setRange] = useState({ from: monthStart(), to: monthEnd() });
  const [report, setReport] = useState(null);
  const [vouchers, setVouchers] = useState([]);
  const [rates, setRates] = useState([]);
  const [loading, setLoading] = useState(true);
  const [raising, setRaising] = useState(false);
  const [error, setError] = useState('');
  // Grid state lives above the early return — a hook below it throws React #310.
  const [statusFilter, setStatusFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [detailTeacher, setDetailTeacher] = useState(null);
  const [rateModalOpen, setRateModalOpen] = useState(false);
  const [rateForm, setRateForm] = useState({ teacher_id: '', rate_kind: 'per_class', amount: '' });
  const [savingRate, setSavingRate] = useState(false);

  // Pure loader: performs the requests and returns the data without touching
  // any state. The mount effect awaits it behind a cancellation guard, so it
  // never sets state synchronously (which cascades a render) and never writes
  // state after the page has gone.
  const fetchPayroll = useCallback(async () => {
    const params = { from: range.from, to: range.to };
    const [t, v, r] = await Promise.all([
      api.get('/payroll/timesheet', { params }),
      api.get('/payroll/vouchers', { params }),
      api.get('/payroll/rates'),
    ]);
    return { report: t.data, vouchers: v.data.vouchers || [], rates: r.data.rates || [] };
  }, [range.from, range.to]);

  const applyPayroll = useCallback((data) => {
    setReport(data.report);
    setVouchers(data.vouchers);
    setRates(data.rates);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      applyPayroll(await fetchPayroll());
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not load faculty payroll.');
    } finally {
      setLoading(false);
    }
  }, [fetchPayroll, applyPayroll]);

  useEffect(() => {
    let cancelled = false;
    fetchPayroll()
      .then((data) => { if (!cancelled) applyPayroll(data); })
      .catch((err) => { if (!cancelled) setError(err?.response?.data?.error || 'Could not load faculty payroll.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [fetchPayroll, applyPayroll]);

  // Memoised: `report?.teachers || []` creates a NEW array on every render,
  // which made the useMemo below re-compute on every render.
  const teachers = useMemo(() => report?.teachers || [], [report]);
  const totals = report?.totals || {};

  const unpriced = useMemo(
    () => teachers.filter((t) => !t.rate_basis || t.payable_paise === 0),
    [teachers],
  );

  const raiseVouchers = async () => {
    setRaising(true);
    try {
      const res = await api.post('/payroll/vouchers', { from: range.from, to: range.to });
      toast.success(`Draft vouchers raised: ${res.data?.created ?? res.data?.vouchers?.length ?? 1}`);
      load();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not raise vouchers');
    } finally {
      setRaising(false);
    }
  };

  const recordTeacherPayout = async (teacherId) => {
    setRaising(true);
    try {
      await api.post('/payroll/vouchers', {
        teacher_id: teacherId,
        from: range.from,
        to: range.to,
      });
      toast.success('Payout voucher recorded');
      load();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not record payout voucher');
    } finally {
      setRaising(false);
    }
  };

  const updateVoucherStatus = async (voucherId, status) => {
    setRaising(true);
    try {
      await api.patch(`/payroll/vouchers/${voucherId}`, { status });
      toast.success(`Voucher marked ${status}`);
      load();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not update voucher status');
    } finally {
      setRaising(false);
    }
  };

  const saveRate = async (e) => {
    e.preventDefault();
    if (!rateForm.teacher_id || Number(rateForm.amount) < 0 || rateForm.amount === '') {
      return toast.error('Choose a teacher and valid amount');
    }
    setSavingRate(true);
    try {
      await api.post('/payroll/rates', {
        teacher_id: Number(rateForm.teacher_id),
        rate_kind: rateForm.rate_kind,
        amount_paise: Math.round(Number(rateForm.amount) * 100),
      });
      toast.success('Faculty rate saved');
      setRateModalOpen(false);
      setRateForm({ teacher_id: '', rate_kind: 'per_class', amount: '' });
      load();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not save faculty rate');
    } finally {
      setSavingRate(false);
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

  // ── Grid data and column vocabulary (plain consts — never hooks here) ──
  const payrollRows = teachers.map((t) => {
    const existingVoucher = vouchers.find(
      (v) => Number(v.teacher_id) === Number(t.teacher_id),
    );
    const settled = Boolean(
      t.settled ||
      (existingVoucher && ['approved', 'recorded', 'settled', 'paid'].includes(existingVoucher.status)),
    );
    const rateEntry = (t.entries || []).find((entry) => entry.rate_basis) || null;
    return {
      ...t,
      id: t.teacher_id,
      settled,
      rateBasis: t.rate_basis || rateEntry?.rate_basis || null,
      rateLabel: t.formula || t.rate_basis || rateEntry?.formula || rateEntry?.rate_basis || 'No rate on file',
    };
  });

  const query = search.trim().toLowerCase();
  const filteredPayroll = payrollRows.filter((t) => {
    if (statusFilter === 'settled' && !t.settled) return false;
    if (statusFilter === 'pending' && t.settled) return false;
    if (query && !String(t.teacher_name || '').toLowerCase().includes(query)) return false;
    return true;
  });

  const statusLabel = (t) => (t.settled ? 'Settled' : 'Pending');
  const statusTone = (t) => (t.settled ? 'ok' : 'warn');
  const rateBasisLabel = (t) => (
    t.rateBasis === 'per_class' ? 'Per class' : t.rateBasis === 'per_hour' ? 'Per hour' : 'No rate on file'
  );

  const payrollColumns = [
    {
      key: 'teacher_name',
      header: 'Teacher',
      render: (t) => (
        <IdentityCell
          name={t.teacher_name || '—'}
          secondary={rateBasisLabel(t)}
          seed={t.teacher_id}
        />
      ),
    },
    {
      key: 'classes',
      header: 'Classes',
      width: 90,
      align: 'right',
      render: (t) => (
        <span className="text-label-sm tabular-nums text-ink-2">
          {t.classes_total ?? t.classes_payable ?? 0}
        </span>
      ),
    },
    {
      key: 'taught',
      header: 'Taught',
      width: 100,
      align: 'right',
      hideBelow: 'xl',
      render: (t) => (
        <span className="text-label-sm tabular-nums text-ink-3">{(t.hours_total ?? 0).toFixed(2)} h</span>
      ),
    },
    {
      key: 'payable',
      header: 'Payable',
      width: 100,
      align: 'right',
      render: (t) => (
        <span className="text-label-sm tabular-nums text-ink-3">{(t.hours_payable ?? 0).toFixed(2)} h</span>
      ),
    },
    {
      key: 'amount',
      header: 'Amount',
      width: 120,
      align: 'right',
      render: (t) => <MoneyCell value={(t.payable_paise || 0) / 100} />,
    },
    {
      key: 'rate',
      header: 'Rate',
      hideBelow: '2xl',
      render: (t) => (
        <span className="text-micro font-mono text-ink-3">{t.rateLabel}</span>
      ),
    },
    {
      key: 'status',
      header: 'Status',
      width: 110,
      render: (t) => <StatusCell label={statusLabel(t)} toneName={statusTone(t)} />,
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      width: 140,
      render: (t) => (
        <div className="inline-flex items-center justify-end" onClick={(e) => e.stopPropagation()}>
          {t.settled ? (
            <span className="text-micro text-ink-4">Voucher on file</span>
          ) : (
            <Button
              size="xs"
              variant="primary"
              onClick={() => recordTeacherPayout(t.teacher_id)}
              disabled={raising}
            >
              Record Payout
            </Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page Header */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div className="min-w-0">
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              FACULTY COMPENSATION
            </p>
            <h1 className="text-page-title font-bold text-ink font-display break-words">
              Teacher Payroll &amp; Vouchers
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              Attendance-verified instructional hours, per-teacher rate cards, and monthly disbursement vouchers
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <input
              type="date"
              value={range.from}
              max={range.to}
              onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))}
              className="h-9 px-3 rounded-ctrl bg-card border border-hair text-xs tabular-nums font-mono text-ink focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc/20"
              aria-label="Period start"
            />
            <span className="text-xs text-ink-4 font-mono">→</span>
            <input
              type="date"
              value={range.to}
              min={range.from}
              onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))}
              className="h-9 px-3 rounded-ctrl bg-card border border-hair text-xs tabular-nums font-mono text-ink focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc/20"
              aria-label="Period end"
            />
            <ExportButton kind="payroll" filters={range} label="Export" />
          </div>
        </div>

        {error && (
          <div className="bg-bad-tint rounded-ctrl p-4 border border-bad/20 text-sm text-bad-ink flex items-center justify-between gap-3">
            <span>{error}</span>
            <Button variant="secondary" size="sm" onClick={load}>Retry</Button>
          </div>
        )}

        {!error && (
          <>
            {/* Summary band — a tile filters the timesheet by payout status. */}
            <section className="bg-card rounded-card border border-hair shadow-e-card grid grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-hair overflow-hidden">
              {[
                { label: 'Teachers', value: String(totals.teachers ?? teachers.length), tone: 'text-ink', filter: 'all' },
                { label: 'Payable hours', value: (totals.hours_payable ?? 0).toFixed(2), tone: 'text-ink', filter: 'pending' },
                { label: 'Payable this period', value: `${fmtINR(totals.payable_inr || 0)}`, tone: 'text-ok-ink', filter: 'pending' },
                { label: 'Vouchers on file', value: String(vouchers.length), tone: 'text-acc', filter: 'settled' },
              ].map((stat) => (
                <button
                  key={stat.label}
                  type="button"
                  onClick={() => setStatusFilter((prev) => (prev === stat.filter ? 'all' : stat.filter))}
                  aria-pressed={statusFilter === stat.filter}
                  title={stat.filter === 'settled' ? 'Show teachers already settled' : stat.filter === 'pending' ? 'Show teachers still awaiting payout' : 'Show every teacher'}
                  className={`px-5 py-4 min-w-0 text-left hover:bg-inset/60 active:bg-inset/70 focus-visible:outline-none focus-visible:bg-inset/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-acc/40 transition-colors cursor-pointer ${
                    statusFilter === stat.filter ? 'bg-inset/70' : ''
                  }`}
                >
                  <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono truncate">
                    {stat.label}
                  </p>
                  <p className={`mt-1.5 text-h2 sm:text-stat font-bold leading-none tabular-nums ${stat.tone}`}>
                    {stat.value}
                  </p>
                </button>
              ))}
            </section>

            {unpriced.length > 0 && (
              <div className="bg-warn-tint rounded-ctrl p-3.5 border border-warn/20 text-sm text-warn-ink">
                <span className="tabular-nums font-mono font-semibold">{unpriced.length}</span> teacher(s) have no rate on file, so they show ₹0.{' '}
                Set a per-hour or per-class rate before raising vouchers — a teacher paid
                nothing without notice is a staff-relations problem, not a rounding error.
              </div>
            )}

            {/* Timesheet grid */}
            <Card
              icon={UserTeacherIcon}
              title="Timesheet"
              sub={`${range.from} → ${range.to}`}
            >
              {teachers.length ? (
                <DataGrid
                  ariaLabel="Faculty timesheet"
                  columns={payrollColumns}
                  rows={filteredPayroll}
                  rowKey="id"
                  onRowClick={(t) => setDetailTeacher(t)}
                  search={search}
                  onSearch={setSearch}
                  searchPlaceholder="Search teachers by name…"
                  actions={statusFilter !== 'all' ? (
                    <button
                      type="button"
                      onClick={() => setStatusFilter('all')}
                      className="inline-flex items-center gap-1.5 h-8 px-3 rounded-full bg-acc-tint text-acc-ink text-micro font-semibold hover:bg-inset transition-colors cursor-pointer"
                    >
                      {statusFilter === 'settled' ? 'Settled only' : 'Pending payout'}
                      <span className="text-ink-4">·</span>
                      Clear
                    </button>
                  ) : null}
                  empty={
                    <EmptyState
                      title="No teachers match this view"
                      helper="Clear the status filter or the search to see the full timesheet."
                    />
                  }
                  mobilePrimary={(t) => (
                    <div className="flex items-center justify-between gap-3">
                      <IdentityCell
                        name={t.teacher_name || '—'}
                        secondary={rateBasisLabel(t)}
                        seed={t.teacher_id}
                        compact
                      />
                      <StatusCell label={statusLabel(t)} toneName={statusTone(t)} />
                    </div>
                  )}
                  mobileMeta={(t) => (
                    <div className="grid grid-cols-3 gap-2">
                      <MetricCell value={t.classes_total ?? t.classes_payable ?? 0} unit="classes" toneName="info" />
                      <MetricCell value={t.hours_payable ?? 0} unit="h payable" toneName="ok" />
                      <div>
                        <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Amount</p>
                        <MoneyCell value={(t.payable_paise || 0) / 100} />
                      </div>
                    </div>
                  )}
                />
              ) : (
                <EmptyState
                  title="No classes in this period"
                  helper="Payroll is built from live-class attendance. Run a class, then come back."
                />
              )}
            </Card>

            {/* 12-Column Grid: 7 cols Payout Vouchers + 5 cols Rate Cards */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
              <div className="lg:col-span-7">
                <Card
                  icon={CheckCircleIcon}
                  title="Payout vouchers"
                  sub="Records only — nothing moves money here"
                  controls={
                    teachers.length > 0 && (
                      <Button size="sm" onClick={raiseVouchers} disabled={raising}>
                        {raising ? 'Raising…' : 'Raise draft vouchers'}
                      </Button>
                    )
                  }
                >
                  {vouchers.length ? (
                    <ul className="divide-y divide-hair">
                      {vouchers.map((v) => {
                        const badgeVariant =
                          v.status === 'approved' || v.status === 'recorded' || v.status === 'settled'
                            ? 'success'
                            : v.status === 'void'
                              ? 'danger'
                              : 'default';
                        return (
                          <li
                            key={v.id}
                            className="py-3 flex flex-wrap items-center justify-between gap-3 text-sm"
                          >
                            <div className="flex items-center gap-3 min-w-0">
                              <div className="w-8 h-8 rounded-ctrl bg-acc-tint text-acc font-mono text-xs font-bold flex items-center justify-center shrink-0">
                                {getInitials(v.teacher_name)}
                              </div>
                              <div className="min-w-0">
                                <p className="text-ink font-semibold truncate">{v.teacher_name}</p>
                                <p className="text-xs text-ink-4 tabular-nums font-mono truncate">
                                  {v.voucher_number} · {v.period_start} → {v.period_end}
                                </p>
                              </div>
                            </div>
                            <div className="flex flex-wrap items-center gap-2 shrink-0">
                              <span className="tabular-nums font-mono font-semibold text-ink">
                                {inr(v.net_paise)}
                              </span>
                              <Badge variant={badgeVariant} dot>
                                {v.status}
                              </Badge>
                              {v.status === 'draft' && (
                                <Button size="xs" variant="secondary" disabled={raising} onClick={() => updateVoucherStatus(v.id, 'approved')}>
                                  Approve
                                </Button>
                              )}
                              {(v.status === 'draft' || v.status === 'approved') && (
                                <Button size="xs" disabled={raising} onClick={() => updateVoucherStatus(v.id, 'recorded')}>
                                  Mark paid
                                </Button>
                              )}
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <EmptyState
                      title="No vouchers raised yet"
                      helper="Raise drafts for the period above. Approval and payment stay outside the product."
                    />
                  )}
                </Card>
              </div>

              <div className="lg:col-span-5">
                <Card
                  icon={CashIcon}
                  title="Rate card"
                  sub={`${rates.length} teacher rate(s) on file`}
                  controls={
                    teachers.length > 0 && (
                      <Button size="xs" variant="secondary" onClick={() => setRateModalOpen(true)}>
                        + Set rate
                      </Button>
                    )
                  }
                >
                  {rates.length ? (
                    <ul className="divide-y divide-hair text-sm">
                      {rates.map((r) => {
                        const displayName = r.teacher_name || `Teacher #${r.teacher_id}`;
                        return (
                          <li
                            key={r.id}
                            className="py-3 flex items-center justify-between gap-3"
                          >
                            <div className="flex items-center gap-2.5 min-w-0">
                              <div className="w-8 h-8 rounded-ctrl bg-acc-tint text-acc font-mono text-xs font-bold flex items-center justify-center shrink-0">
                                {getInitials(displayName)}
                              </div>
                              <span className="font-medium text-ink truncate">
                                {displayName}
                              </span>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              <span className="tabular-nums font-mono font-semibold text-ink">
                                {inr(r.amount_paise)}
                              </span>
                              <Badge variant="accent">
                                {r.rate_kind === 'per_hour' ? '/ hour' : '/ class'}
                              </Badge>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <EmptyState title="No rates set" helper="Set one per teacher before raising vouchers." />
                  )}
                </Card>
              </div>
            </div>

            {/* Row detail — the same row actions, reachable from the mobile card fallback. */}
            <Modal
              open={!!detailTeacher}
              onClose={() => setDetailTeacher(null)}
              title={detailTeacher?.teacher_name || 'Teacher payout'}
              subtitle={`${range.from} → ${range.to}`}
              size="sm"
              footer={
                <div className="flex flex-wrap gap-2">
                  {detailTeacher && (
                    <SendEmailButton userId={detailTeacher.teacher_id} label="Email teacher" size="sm" />
                  )}
                  <Button size="sm" variant="secondary" className="flex-1" onClick={() => setDetailTeacher(null)}>
                    Close
                  </Button>
                  {detailTeacher && !detailTeacher.settled && (
                    <Button
                      size="sm"
                      className="flex-1"
                      disabled={raising}
                      onClick={() => {
                        recordTeacherPayout(detailTeacher.teacher_id);
                        setDetailTeacher(null);
                      }}
                    >
                      Record Payout
                    </Button>
                  )}
                </div>
              }
            >
              {detailTeacher && (
                <dl className="divide-y divide-hair text-sm">
                  <div className="flex items-center justify-between gap-3 py-2.5">
                    <dt className="text-ink-3">Status</dt>
                    <dd><Badge variant={detailTeacher.settled ? 'ok' : 'warn'} dot>{statusLabel(detailTeacher)}</Badge></dd>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2.5">
                    <dt className="text-ink-3">Classes</dt>
                    <dd className="font-semibold text-ink tabular-nums">{detailTeacher.classes_total ?? detailTeacher.classes_payable ?? 0}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2.5">
                    <dt className="text-ink-3">Hours taught</dt>
                    <dd className="font-semibold text-ink tabular-nums">{(detailTeacher.hours_total ?? 0).toFixed(2)} h</dd>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2.5">
                    <dt className="text-ink-3">Payable hours</dt>
                    <dd className="font-semibold text-ink tabular-nums">{(detailTeacher.hours_payable ?? 0).toFixed(2)} h</dd>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2.5">
                    <dt className="text-ink-3">Rate</dt>
                    <dd className="font-semibold text-ink text-right">{detailTeacher.rateLabel}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-3 py-2.5">
                    <dt className="text-ink-3">Amount</dt>
                    <dd className="font-semibold text-ink tabular-nums">{inr(detailTeacher.payable_paise)}</dd>
                  </div>
                </dl>
              )}
            </Modal>

            <Modal
              open={rateModalOpen}
              onClose={() => setRateModalOpen(false)}
              title="Set faculty pay rate"
              subtitle="Effective from today without altering historical payouts"
              size="sm"
            >
              <form onSubmit={saveRate} className="space-y-3">
                <Select
                  label="Teacher"
                  value={rateForm.teacher_id}
                  onChange={(e) => setRateForm((f) => ({ ...f, teacher_id: e.target.value }))}
                  placeholder="Select teacher…"
                  options={teachers.map((t) => ({ value: String(t.teacher_id), label: t.teacher_name }))}
                />
                <Select
                  label="Pay basis"
                  value={rateForm.rate_kind}
                  onChange={(e) => setRateForm((f) => ({ ...f, rate_kind: e.target.value }))}
                  options={[
                    { value: 'per_class', label: 'Per class conducted' },
                    { value: 'per_hour', label: 'Per hour taught' },
                  ]}
                />
                <Input
                  label="Amount (INR)"
                  type="number"
                  step="0.01"
                  min="0"
                  value={rateForm.amount}
                  onChange={(e) => setRateForm((f) => ({ ...f, amount: e.target.value }))}
                  placeholder="e.g. 800"
                />
                <div className="flex justify-end gap-2 pt-2">
                  <Button type="button" size="sm" variant="secondary" onClick={() => setRateModalOpen(false)}>Cancel</Button>
                  <Button type="submit" size="sm" disabled={savingRate}>
                    {savingRate ? 'Saving…' : 'Save rate'}
                  </Button>
                </div>
              </form>
            </Modal>
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
