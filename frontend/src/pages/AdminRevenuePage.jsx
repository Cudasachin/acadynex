import PageShell from '../components/PageShell';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import api from '../services/api';
import Card from '../components/Card';
import Badge from '../components/Badge';
import Button from '../components/Button';
import EmptyState from '../components/EmptyState';
import { SkeletonDashboard } from '../components/Skeleton';
import ExportButton from '../components/ExportButton';
import { CreditCardIcon, ShieldIcon, ChartIcon } from '../components/Icon';
import { fmtINR } from '../utils/money';
import DataGrid from '../components/data/DataGrid';
import { IdentityCell, StatusCell, MoneyCell } from '../components/data/cells';

const DAYS = 30;

function isoDay(offsetDays = 0) {
  const d = new Date();
  d.setDate(d.getDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

// The meter states are produced server-side; the UI only colours them. A cap is
// always a real number — never "unlimited" — because a published number is the
// thing no competitor will give a director.
const STATE_TONE = {
  ok: 'text-ok-ink',
  warning: 'text-warn-ink',
  critical: 'text-bad-ink',
  exceeded: 'text-bad-ink',
  over: 'text-bad-ink',
};

export default function AdminRevenuePage({ embedded = false } = {}) {
  const [range, setRange] = useState({ from: isoDay(-DAYS), to: isoDay(0) });
  const [settlement, setSettlement] = useState(null);
  const [recovered, setRecovered] = useState(null);
  const [usage, setUsage] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // Grid state lives above the early return: hooks below it would break the
  // Rules of Hooks the moment the page is still loading (React #310).
  const [bucketFilter, setBucketFilter] = useState('all');
  const [txnSearch, setTxnSearch] = useState('');
  const [studentSearch, setStudentSearch] = useState('');
  const settledRef = useRef(null);
  const blockedRef = useRef(null);

  // Pure loader — no state. The mount effect awaits it behind a cancellation
  // guard so it never sets state synchronously and never writes state after
  // the page has gone.
  const fetchReports = useCallback(async () => {
    const [s, r, u] = await Promise.all([
      api.get('/reports/settlement', { params: { from: range.from, to: range.to } }),
      api.get('/reports/recovered-money'),
      api.get('/reports/usage'),
    ]);
    return { settlement: s.data, recovered: r.data, usage: u.data };
  }, [range.from, range.to]);

  const applyReports = useCallback((data) => {
    setSettlement(data.settlement);
    setRecovered(data.recovered);
    setUsage(data.usage);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      applyReports(await fetchReports());
    } catch (err) {
      setError(err?.response?.data?.error || 'Could not load the financial screens.');
    } finally {
      setLoading(false);
    }
  }, [fetchReports, applyReports]);

  useEffect(() => {
    let cancelled = false;
    fetchReports()
      .then((data) => { if (!cancelled) applyReports(data); })
      .catch((err) => { if (!cancelled) setError(err?.response?.data?.error || 'Could not load the financial screens.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [fetchReports, applyReports]);

  // Memoised: `settlement?.totals || {}` created a new object on every
  // render, so the useMemo below re-computed on every render.
  const totals = useMemo(() => settlement?.totals || {}, [settlement]);
  const comparison = settlement?.comparison || {};

  const heroStats = useMemo(() => {
    const list = [];
    if (totals.gross_collected !== undefined) {
      list.push({
        label: 'Collected',
        value: `${fmtINR(totals.gross_collected)}`,
        tone: 'text-ink',
        target: 'settled',
        sub: `${totals.transactions ?? 0} settled transaction${Number(totals.transactions) === 1 ? '' : 's'}`,
      });
    }
    if (totals.net_settled !== undefined) {
      list.push({
        label: 'Settled to your bank',
        value: `${fmtINR(totals.net_settled)}`,
        tone: 'text-ok-ink',
        target: 'settled',
        sub: 'After gateway fee and GST',
      });
    }
    if (recovered?.headline_inr !== undefined) {
      list.push({
        label: 'Recovered by the ledger gate',
        value: `${fmtINR(recovered.headline_inr)}`,
        tone: 'text-ok-ink',
        target: 'settled',
        sub: `${recovered.recovered?.count ?? 0} student${recovered.recovered?.count === 1 ? '' : 's'} unlocked`,
      });
    }
    if (recovered?.at_stake_inr !== undefined) {
      list.push({
        label: 'Still on due',
        value: `${fmtINR(recovered.at_stake_inr)}`,
        tone: 'text-warn-ink',
        target: 'blocked',
        sub: `${recovered.blocked_now?.count ?? 0} student${recovered.blocked_now?.count === 1 ? '' : 's'} locked`,
      });
    }
    return list;
  }, [totals, recovered]);

  const ageingBuckets = useMemo(() => {
    const blockedStudents = recovered?.blocked_now?.students || [];
    const totalBlockedInr = Math.max(
      1,
      blockedStudents.reduce((acc, s) => acc + Number(s.outstanding_inr || 0), 0),
    );
    const defs = [
      { key: '0-7', label: '0–7 Days Overdue', barClass: 'bg-acc', min: 0, max: 7 },
      { key: '8-15', label: '8–15 Days Overdue', barClass: 'bg-info', min: 8, max: 15 },
      { key: '16-30', label: '16–30 Days Overdue', barClass: 'bg-warn', min: 16, max: 30 },
      { key: '31+', label: '30+ Days Overdue', barClass: 'bg-bad', min: 31, max: Infinity },
    ];
    return defs.map((d) => {
      const matching = blockedStudents.filter((s) => {
        const days = Number(s.days_blocked || 0);
        return days >= d.min && days <= d.max;
      });
      const amountInr = matching.reduce((acc, s) => acc + Number(s.outstanding_inr || 0), 0);
      const pct = blockedStudents.length ? Math.round((amountInr / totalBlockedInr) * 100) : 0;
      return {
        ...d,
        count: matching.length,
        amountInr,
        pct,
      };
    });
  }, [recovered]);

  if (loading) {
    return (
      <PageShell embedded={embedded}>
        <div className="max-w-7xl mx-auto space-y-6">
          <SkeletonDashboard />
        </div>
      </PageShell>
    );
  }

  // ── Grid data and column vocabulary (plain consts — never hooks here) ──
  const focusLedger = (target) => {
    if (target === 'blocked') setBucketFilter('all');
    const node = target === 'blocked' ? blockedRef.current : settledRef.current;
    const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
    if (node) node.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' });
  };

  const settlementRows = (settlement?.per_transaction || []).map((line, index) => ({
    ...line,
    id: String(line.payment_id ?? line.reference ?? `txn-${index}`),
  }));
  const txnQuery = txnSearch.trim().toLowerCase();
  const filteredSettlement = txnQuery
    ? settlementRows.filter((line) => [line.student_name, line.batch_name, line.reference]
      .some((value) => String(value || '').toLowerCase().includes(txnQuery)))
    : settlementRows;

  const blockedRows = (recovered?.blocked_now?.students || []).map((s, index) => ({
    ...s,
    id: `${s.student_id}-${s.batch_id || index}`,
  }));
  const activeBucket = bucketFilter === 'all'
    ? null
    : ageingBuckets.find((bucket) => bucket.key === bucketFilter) || null;
  const studentQuery = studentSearch.trim().toLowerCase();
  const filteredBlocked = blockedRows.filter((s) => {
    if (activeBucket) {
      const days = Number(s.days_blocked || 0);
      if (days < activeBucket.min || days > activeBucket.max) return false;
    }
    if (studentQuery) {
      const hit = [s.student_name, s.batch_name, s.roll_number]
        .some((value) => String(value || '').toLowerCase().includes(studentQuery));
      if (!hit) return false;
    }
    return true;
  });

  const settlementColumns = [
    {
      key: 'student_name',
      header: 'Student',
      render: (line) => (
        <IdentityCell
          name={line.student_name || line.reference || '—'}
          secondary={line.reference ? `Ref ${line.reference}` : undefined}
          seed={line.reference || line.student_name}
          compact
        />
      ),
    },
    {
      key: 'batch_name',
      header: 'Batch',
      hideBelow: 'xl',
      render: (line) => <span className="text-fine text-ink-3">{line.batch_name || '—'}</span>,
    },
    {
      key: 'status',
      header: 'Status',
      width: 100,
      render: () => <StatusCell label="Settled" toneName="ok" />,
    },
    {
      key: 'gross',
      header: 'Gross',
      width: 110,
      align: 'right',
      render: (line) => <MoneyCell value={(line.gross_paise || 0) / 100} />,
    },
    {
      key: 'fee',
      header: 'Fee + GST',
      width: 120,
      align: 'right',
      hideBelow: '2xl',
      render: (line) => <MoneyCell value={((line.fee_paise || 0) + (line.fee_gst_paise || 0)) / 100} />,
    },
    {
      key: 'net',
      header: 'Net',
      width: 110,
      align: 'right',
      render: (line) => <MoneyCell value={(line.net_settled_paise || 0) / 100} />,
    },
  ];

  const blockedColumns = [
    {
      key: 'student_name',
      header: 'Student',
      render: (s) => (
        <IdentityCell
          name={s.student_name || '—'}
          secondary={s.roll_number ? `Roll ${s.roll_number}` : undefined}
          seed={s.student_id}
        />
      ),
    },
    {
      key: 'batch_name',
      header: 'Batch',
      hideBelow: 'xl',
      render: (s) => <span className="text-fine text-ink-3">{s.batch_name || '—'}</span>,
    },
    {
      key: 'status',
      header: 'Status',
      width: 130,
      render: (s) => (
        <StatusCell
          label={s.days_blocked ? `Locked · ${s.days_blocked}d` : 'Locked on due'}
          toneName="warn"
        />
      ),
    },
    {
      key: 'outstanding',
      header: 'Outstanding',
      width: 130,
      align: 'right',
      render: (s) => <MoneyCell value={s.outstanding_inr || 0} outstanding />,
    },
  ];

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page Header */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div className="min-w-0">
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              TREASURY &amp; COLLECTION LEDGER
            </p>
            <h1 className="text-page-title font-bold text-ink font-display break-words">
              Revenue, Ageing &amp; Settlement
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              Realised collections, overdue installment ageing buckets, GST breakdown, and dunning recovery
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <input
              type="date"
              value={range.from}
              max={range.to}
              onChange={(e) => setRange((r) => ({ ...r, from: e.target.value }))}
              className="h-9 px-3 rounded-ctrl bg-card border border-hair text-xs font-mono tabular-nums text-ink focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc/20"
              aria-label="From date"
            />
            <span className="text-xs text-ink-4 font-mono">→</span>
            <input
              type="date"
              value={range.to}
              min={range.from}
              onChange={(e) => setRange((r) => ({ ...r, to: e.target.value }))}
              className="h-9 px-3 rounded-ctrl bg-card border border-hair text-xs font-mono tabular-nums text-ink focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc/20"
              aria-label="To date"
            />
            <ExportButton kind="collections" filters={range} label="Export" />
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
            {/* Summary band — every tile jumps to the ledger it summarises. */}
            {heroStats.length > 0 && (
              <section className="bg-card rounded-card border border-hair shadow-e-card grid grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-hair overflow-hidden">
                {heroStats.map((stat) => (
                  <button
                    key={stat.label}
                    type="button"
                    onClick={() => focusLedger(stat.target)}
                    title={stat.target === 'blocked' ? 'Show students still locked on due' : 'Show the settled transactions'}
                    className="px-5 py-4 min-w-0 text-left hover:bg-inset/60 active:bg-inset/70 focus-visible:outline-none focus-visible:bg-inset/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-acc/40 transition-colors cursor-pointer"
                  >
                    <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono leading-tight">
                      {stat.label}
                    </p>
                    <p className={`mt-1.5 text-stat sm:text-stat font-bold leading-none tabular-nums ${stat.tone || 'text-ink'}`}>
                      {stat.value}
                    </p>
                    {stat.sub && (
                      <p className="mt-1.5 text-micro text-ink-4 truncate">{stat.sub}</p>
                    )}
                  </button>
                ))}
              </section>
            )}

            {/* Settlement Transparency Card */}
            <Card
              icon={ShieldIcon}
              title="Settlement transparency"
              sub="0 % platform commission — you pay your gateway, not us"
            >
              {totals.transactions ? (
                <div className="space-y-5">
                  {/* Collected and net settled already headline the band above;
                      only the fee breakdown belongs here. */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                    {[
                      ['Gateway fee', `${fmtINR(totals.gateway_fee)}`],
                      ['GST on fee', `${fmtINR(totals.gst_on_fee)}`],
                    ].map(([label, value]) => (
                      <div key={label} className="bg-inset border border-hair rounded-ctrl p-4">
                        <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">{label}</p>
                        <p className="font-bold text-ink tabular-nums font-mono text-xl mt-1.5">{value}</p>
                      </div>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-sm text-ink-2">
                    <p>
                      Effective MDR on captured money:{' '}
                      <strong className="tabular-nums font-mono text-ink">{totals.effective_mdr_percent ?? '—'} %</strong>
                      {' '}across <span className="tabular-nums font-mono text-ink">{totals.transactions}</span> settled transaction(s).
                    </p>
                    <Badge variant="ok" dot>0% Platform Commission</Badge>
                  </div>

                  {comparison.headline && (
                    <div className="bg-ok-tint rounded-ctrl p-3.5 border border-ok/20 text-sm text-ok-ink">
                      {comparison.headline}
                    </div>
                  )}

                  <div ref={settledRef} className="scroll-mt-24">
                    <DataGrid
                      ariaLabel="Settled transactions"
                      columns={settlementColumns}
                      rows={filteredSettlement}
                      rowKey="id"
                      search={txnSearch}
                      onSearch={setTxnSearch}
                      searchPlaceholder="Search settled payments by student, batch or reference…"
                      empty={
                        <EmptyState
                          title="No settled payments match"
                          helper="Try a different search, or widen the date range."
                        />
                      }
                      mobilePrimary={(line) => (
                        <div className="flex items-center justify-between gap-3">
                          <IdentityCell
                            name={line.student_name || line.reference || '—'}
                            secondary={line.batch_name || undefined}
                            seed={line.reference || line.student_name}
                            compact
                          />
                          <MoneyCell value={(line.net_settled_paise || 0) / 100} />
                        </div>
                      )}
                      mobileMeta={(line) => (
                        <div className="grid grid-cols-3 gap-2">
                          <div>
                            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Gross</p>
                            <MoneyCell value={(line.gross_paise || 0) / 100} />
                          </div>
                          <div>
                            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Fee + GST</p>
                            <MoneyCell value={((line.fee_paise || 0) + (line.fee_gst_paise || 0)) / 100} />
                          </div>
                          <div>
                            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Net</p>
                            <MoneyCell value={(line.net_settled_paise || 0) / 100} />
                          </div>
                        </div>
                      )}
                    />
                  </div>
                </div>
              ) : (
                <EmptyState
                  title="No settled payments in this window"
                  helper="Choose a wider date range, or connect your payment gateway and collect a fee."
                />
              )}
            </Card>

            {/* Money the Fee Ledger Recovered + Ageing Buckets */}
            <Card
              icon={CreditCardIcon}
              title="Money the fee ledger recovered"
              sub="Students locked on due, overdue ageing buckets, and what they paid to get back in"
            >
              {recovered ? (
                <div className="space-y-5">
                  {/* The band above is the one summary of this page: it already
                      prints the recovered money, the money still on due, and how
                      many students sit behind each figure. So these two tiles
                      carry only what the band cannot show — the course value
                      still at risk priced at batch rate, and how many
                      instalments were cleared late. Nothing here repeats a
                      number the band already gives. */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                    <button
                      type="button"
                      onClick={() => focusLedger('blocked')}
                      title="Show every student still locked on due"
                      className="bg-inset border border-hair rounded-ctrl p-4 text-left hover:border-acc/40 focus-visible:outline-none focus-visible:border-acc focus-visible:ring-2 focus-visible:ring-acc/40 transition-colors cursor-pointer"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Course value at risk</p>
                        <Badge variant="warn" dot>Dunning Active</Badge>
                      </div>
                      <p className="font-bold text-ink text-xl tabular-nums font-mono mt-1.5">
                        {fmtINR(recovered.blocked_now?.value_at_batch_price_inr || 0)}
                      </p>
                      <p className="text-xs text-ink-3 mt-1">
                        Full batch price of the locked seats, not just the unpaid part
                      </p>
                    </button>
                    <div className="bg-inset border border-hair rounded-ctrl p-4">
                      <div className="flex items-center justify-between gap-2">
                        <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Instalments cleared late</p>
                        <Badge variant="ok" dot>Recovered</Badge>
                      </div>
                      <p className="font-bold text-ok-ink text-xl tabular-nums font-mono mt-1.5">
                        {recovered.recovered?.instalments_cleared ?? 0}
                      </p>
                      <p className="text-xs text-ink-3 mt-1">
                        Paid after the lock, to get back into class
                      </p>
                    </div>
                  </div>

                  {/* Semantic Overdue Installment Ageing Buckets —
                      each bucket is a one-click filter on the locked list. */}
                  <div className="bg-inset border border-hair rounded-ctrl p-4 space-y-3">
                    <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">
                      Overdue Installment Ageing Buckets
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                      {ageingBuckets.map((b) => (
                        <button
                          key={b.key}
                          type="button"
                          onClick={() => setBucketFilter((prev) => (prev === b.key ? 'all' : b.key))}
                          aria-pressed={bucketFilter === b.key}
                          title={bucketFilter === b.key ? 'Clear this ageing filter' : `Show only students ${b.label.toLowerCase()}`}
                          className={`bg-card border rounded-ctrl p-3 space-y-2 text-left transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
                            bucketFilter === b.key
                              ? 'border-acc ring-1 ring-acc/25'
                              : 'border-hair hover:border-acc/40'
                          }`}
                        >
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-medium text-ink-2">{b.label}</span>
                            <span className="tabular-nums font-mono text-ink-4">{b.count}</span>
                          </div>
                          <p className="text-sm font-bold text-ink tabular-nums font-mono">
                            {fmtINR(b.amountInr)}
                          </p>
                          <div className="h-1.5 w-full bg-slab rounded-full overflow-hidden">
                            <div
                              className={`h-full rounded-full ${b.barClass}`}
                              style={{ width: `${Math.min(100, Math.max(b.count > 0 ? 8 : 0, b.pct))}%` }}
                            />
                          </div>
                        </button>
                      ))}
                    </div>
                  </div>

                  {(recovered.blocked_now?.students || []).length > 0 && (
                    <div ref={blockedRef} className="scroll-mt-24">
                      <DataGrid
                        ariaLabel="Students locked on due"
                        columns={blockedColumns}
                        rows={filteredBlocked}
                        rowKey="id"
                        search={studentSearch}
                        onSearch={setStudentSearch}
                        searchPlaceholder="Search locked students by name, batch or roll number…"
                        actions={activeBucket ? (
                          <button
                            type="button"
                            onClick={() => setBucketFilter('all')}
                            className="inline-flex items-center gap-1.5 h-8 px-3 rounded-full bg-acc-tint text-acc-ink text-micro font-semibold hover:bg-inset transition-colors cursor-pointer"
                          >
                            {activeBucket.label}
                            <span className="text-ink-4">·</span>
                            Clear
                          </button>
                        ) : null}
                        empty={
                          <EmptyState
                            title={activeBucket ? 'No students in this ageing bucket' : 'No blocked students match'}
                            helper={activeBucket
                              ? 'Try another bucket, or clear the filter to see every locked student.'
                              : 'Try a different search term.'}
                          />
                        }
                        mobilePrimary={(s) => (
                          <div className="flex items-center justify-between gap-3">
                            <IdentityCell
                              name={s.student_name || '—'}
                              secondary={s.batch_name || undefined}
                              seed={s.student_id}
                              compact
                            />
                            <MoneyCell value={s.outstanding_inr || 0} outstanding />
                          </div>
                        )}
                        mobileMeta={(s) => (
                          <div className="flex items-center justify-between gap-2">
                            <StatusCell
                              label={s.days_blocked ? `Locked · ${s.days_blocked}d` : 'Locked on due'}
                              toneName="warn"
                            />
                            <span className="text-micro text-ink-4">{s.batch_name || '—'}</span>
                          </div>
                        )}
                      />
                    </div>
                  )}
                  <p className="text-xs text-ink-4">
                    A student who cannot enter class is a payment conversation, not a lost
                    student. This is what the ledger gate is worth in rupees.
                  </p>
                </div>
              ) : (
                <EmptyState title="Nothing to show yet" />
              )}
            </Card>

            {/* Plan Usage Card */}
            <Card
              icon={ChartIcon}
              title="Your plan, in numbers"
              sub={usage ? `${usage.plan_label || usage.plan} · as of ${new Date(usage.as_of).toLocaleDateString('en-IN')}` : ''}
            >
              {usage?.meters?.length ? (
                <ul className="space-y-3.5">
                  {usage.meters.map((m, idx) => {
                    const barColor =
                      m.state === 'critical' || m.state === 'exceeded'
                        ? 'bg-bad'
                        : m.state === 'warning'
                          ? 'bg-warn'
                          : idx % 2 === 0
                            ? 'bg-acc'
                            : 'bg-info';
                    return (
                      <li key={m.key}>
                        <div className="flex items-baseline justify-between gap-3 text-sm">
                          <span className="text-ink font-medium">{m.label}</span>
                          <span className={`tabular-nums font-mono text-xs ${STATE_TONE[m.state] || 'text-ink-3'}`}>
                            {m.display || `${m.used} / ${m.cap} ${m.unit || ''}`}
                          </span>
                        </div>
                        <div
                          className="mt-1.5 h-1.5 rounded-full bg-slab overflow-hidden"
                          role="progressbar"
                          aria-label={m.label}
                          aria-valuenow={m.percent_used ?? 0}
                          aria-valuemin={0}
                          aria-valuemax={100}
                        >
                          <div
                            className={`h-full rounded-full ${barColor}`}
                            style={{ width: `${Math.min(100, Math.max(0, m.percent_used ?? 0))}%` }}
                          />
                        </div>
                        {m.note && <p className="text-micro text-ink-4 mt-1">{m.note}</p>}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <EmptyState title="No usage recorded yet" helper="Numbers appear after the first nightly metering run." />
              )}
              {usage?.platform_commission?.line && (
                <p className="text-xs text-ink-3 mt-4 pt-3 border-t border-hair">
                  {usage.platform_commission.line}
                  {usage.quota_enforced === false && ' — enforcement is off for this account.'}
                </p>
              )}
            </Card>
          </>
        )}
      </div>
    </PageShell>
  );
}
