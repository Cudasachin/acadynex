import PageShell from '../components/PageShell';
import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { useNavigate } from 'react-router-dom';
import Card from '../components/Card';
import Button from '../components/Button';
import Modal from '../components/Modal';
import LoadingSpinner from '../components/LoadingSpinner';
import EmptyState from '../components/EmptyState';
import { CreditCardIcon } from '../components/Icon';
import DataGrid from '../components/data/DataGrid';
import { IdentityCell, StatusCell } from '../components/data/cells';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';

function roleOf(user) {
  return String(user?.role || '').toLowerCase();
}

function fmtMinor(minor, currency) {
  const code = String(currency || 'INR').toUpperCase();
  const v = Math.round(Number(minor) || 0) / 100;
  return `${code} ${v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const TONE = { issued: 'info', partial: 'warn', paid: 'ok', credit_note: 'neutral', cancelled: 'bad' };

/**
 * InvoicesPage — GST invoice list + issue + credit notes + status + receipts.
 * Mounted (App.jsx): /dashboard/invoices behind ProtectedRoute(payments).
 * One route, three screens: AdminView (issue / credit-note / refund-via-credit /
 * status transitions / GST fields / receipt), TeacherView (read-only invoices of
 * taught students + receipts), StudentView (own invoices + receipts + pay links).
 * Money stays in minor units; the server computes all GST (preview mirrors
 * backend taxSplit half-up rounding exactly).
 */
export default function InvoicesPage({ embedded = false } = {}) {
  const user = useAuthStore((s) => s.user);
  const navigate = useNavigate();
  const role = roleOf(user);
  const isStudent = role === 'student';
  const isTeacher = role === 'teacher';
  const isAdmin = role === 'admin' || role === 'sub_admin';

  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [search, setSearch] = useState('');
  const [form, setForm] = useState({ student_id: '', amount: '', gst_percent: 18, interstate: false });
  const [issuing, setIssuing] = useState(false);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [creditOpen, setCreditOpen] = useState(null);
  const [creditForm, setCreditForm] = useState({ amount: '', reason: '' });
  const [crediting, setCrediting] = useState(false);
  const [statusBusy, setStatusBusy] = useState(false);

  useEffect(() => { fetchInvoices(); }, []);

  async function fetchInvoices(status) {
    setLoading(true);
    setLoadError('');
    try {
      const params = {};
      const s = status !== undefined ? status : statusFilter;
      if (s) params.status = s;
      const { data } = await api.get('/invoices', { params });
      setRows(Array.isArray(data?.invoices) ? data.invoices : []);
    } catch (err) {
      const msg = err.response?.data?.error || 'Failed to load invoices';
      setLoadError(msg);
      if (err.response?.status !== 404) toast.error(msg);
      setRows([]);
    } finally {
      setLoading(false);
    }
  }

  // Server GST preview (mirrors backend taxSplit: half-up, CGST/SGST vs IGST).
  const preview = useMemo(() => {
    const sub = Math.round(Number(form.amount) * 100);
    const gst = Math.max(0, Number(form.gst_percent) || 0);
    if (!Number.isSafeInteger(sub) || sub <= 0) return null;
    const tax = Math.floor((sub * gst + 50) / 100);
    const parts = form.interstate
      ? { cgst: 0, sgst: 0, igst: tax }
      : { cgst: Math.floor(tax / 2), sgst: tax - Math.floor(tax / 2), igst: 0 };
    return { sub, tax, total: sub + tax, ...parts };
  }, [form.amount, form.gst_percent, form.interstate]);

  // Credit-note rows keyed by the invoice they credit (meta.credit_for).
  const creditedBy = useMemo(() => {
    const map = {};
    for (const r of rows) {
      if (r.status !== 'credit_note') continue;
      const meta = typeof r.meta === 'string' ? (() => { try { return JSON.parse(r.meta); } catch { return {}; } })() : (r.meta || {});
      const forId = meta.credit_for;
      if (forId === undefined || forId === null) continue;
      map[String(forId)] = (map[String(forId)] || 0) + (Math.round(Number(r.total_minor)) || 0);
    }
    return map;
  }, [rows]);

  const outstandingOf = (inv) => Math.max(0, (Math.round(Number(inv.total_minor)) || 0) - (creditedBy[String(inv.id)] || 0));

  const visibleRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => `${r.invoice_no} ${r.student_id ?? ''} ${r.status}`.toLowerCase().includes(q));
  }, [rows, search]);

  const issue = async (e) => {
    e.preventDefault();
    const studentId = Number(form.student_id);
    const minor = Math.round(Number(form.amount) * 100);
    if (!Number.isSafeInteger(studentId) || studentId < 1) return toast.error('Student ID must be a positive integer');
    if (!Number.isSafeInteger(minor) || minor <= 0) return toast.error('Amount must be positive');
    setIssuing(true);
    try {
      await api.post('/invoices', {
        student_id: studentId,
        lines: [{ qty: 1, rate_minor: minor }],
        gst_percent: Number(form.gst_percent) || 0,
        interstate: form.interstate,
      });
      toast.success('Invoice issued');
      setForm({ student_id: '', amount: '', gst_percent: 18, interstate: false });
      fetchInvoices();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not issue invoice');
    } finally {
      setIssuing(false);
    }
  };

  const openDetail = async (inv) => {
    setDetail(inv);
    setDetailLoading(true);
    try {
      const { data } = await api.get(`/invoices/${inv.id}/pdf-data`);
      if (data?.invoice) setDetail({ ...data.invoice, _tax: data.tax_breakup, _generated: data.generated_at });
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not load receipt data');
    } finally {
      setDetailLoading(false);
    }
  };

  const setStatus = async (inv, status) => {
    setStatusBusy(true);
    try {
      const { data } = await api.patch(`/invoices/${inv.id}/status`, { status });
      toast.success(`Invoice marked ${status}`);
      const updated = data?.invoice || { ...inv, status };
      setRows((prev) => prev.map((r) => (r.id === inv.id ? updated : r)));
      setDetail((d) => (d && d.id === inv.id ? { ...d, ...updated } : d));
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not update invoice');
    } finally {
      setStatusBusy(false);
    }
  };

  const submitCreditNote = async (e, refundAll) => {
    e.preventDefault();
    const inv = creditOpen;
    if (!inv) return;
    const outstanding = outstandingOf(inv);
    const minor = refundAll ? outstanding : Math.round(Number(creditForm.amount) * 100);
    if (!Number.isSafeInteger(minor) || minor <= 0) return toast.error(refundAll ? 'Nothing left to refund on this invoice' : 'Amount must be positive');
    setCrediting(true);
    try {
      await api.post(`/invoices/${inv.id}/credit-note`, {
        amount_minor: minor,
        reason: creditForm.reason.trim() || (refundAll ? 'Full refund' : null),
      });
      toast.success(refundAll ? 'Refund issued as credit note' : 'Credit note issued');
      setCreditOpen(null);
      setCreditForm({ amount: '', reason: '' });
      fetchInvoices();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not issue credit note');
    } finally {
      setCrediting(false);
    }
  };

  const columns = [
    { key: 'no', header: 'Invoice', render: (r) => <IdentityCell name={r.invoice_no} secondary={`${r.currency || 'INR'}${r.status === 'credit_note' ? ' · credit note' : ''}`} seed={r.id} /> },
    { key: 'student', header: 'Student', width: 110, render: (r) => <span className="font-mono text-sm text-ink">#{r.student_id ?? '—'}</span> },
    { key: 'total', header: 'Total', width: 190, render: (r) => (
      <span className="font-mono tabular-nums text-sm text-ink">
        {fmtMinor(r.total_minor, r.currency)}
        {r.status !== 'credit_note' && creditedBy[String(r.id)] ? (
          <span className="block text-xs text-ink-3">credited {fmtMinor(creditedBy[String(r.id)], r.currency)}</span>
        ) : null}
      </span>
    ) },
    { key: 'status', header: 'Status', width: 130, render: (r) => <StatusCell label={r.status} toneName={TONE[r.status] || 'neutral'} /> },
    {
      key: 'actions', header: '', align: 'right', width: 190,
      render: (r) => (
        <div className="inline-flex justify-end gap-1" onClick={(e) => e.stopPropagation()}>
          <Button size="xs" variant="secondary" onClick={() => openDetail(r)}>Receipt</Button>
          {isAdmin && r.status !== 'credit_note' && r.status !== 'cancelled' && outstandingOf(r) > 0 && (
            <Button size="xs" variant="secondary" onClick={() => { setCreditForm({ amount: '', reason: '' }); setCreditOpen(r); }}>Credit</Button>
          )}
        </div>
      ),
    },
  ];

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-7xl mx-auto space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Billing</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">Invoices</h1>
            <p className="text-body-sm text-ink-3 mt-1">
              {isStudent && 'Your GST invoices, receipts, and payment links.'}
              {isTeacher && 'Invoices of students you teach, with receipts.'}
              {isAdmin && 'GST invoices with TENANT/FY/SEQ numbering'}
            </p>
          </div>
          <Button size="md" variant="secondary" className="px-3" onClick={() => fetchInvoices()}>Refresh</Button>
        </div>

        {isAdmin && (
          <Card>
            <form onSubmit={issue} className="flex flex-wrap items-end gap-3">
              <label className="text-micro text-ink-3">Student ID
                <input value={form.student_id} onChange={(e) => setForm({ ...form, student_id: e.target.value })}
                  className="ml-2 h-9 w-24 rounded-full bg-inset border border-hair px-3 text-fine text-ink" placeholder="123" />
              </label>
              <label className="text-micro text-ink-3">Amount
                <input value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })}
                  className="ml-2 h-9 w-32 rounded-full bg-inset border border-hair px-3 text-fine text-ink" placeholder="1999.00" />
              </label>
              <label className="text-micro text-ink-3">GST %
                <input type="number" min="0" max="100" value={form.gst_percent} onChange={(e) => setForm({ ...form, gst_percent: e.target.value })}
                  className="ml-2 h-9 w-20 rounded-full bg-inset border border-hair px-3 text-fine text-ink" />
              </label>
              <label className="text-micro text-ink-3 inline-flex items-center gap-1">
                <input type="checkbox" checked={form.interstate} onChange={(e) => setForm({ ...form, interstate: e.target.checked })} /> IGST
              </label>
              <Button size="md" type="submit" disabled={issuing} loading={issuing}>{issuing ? 'Issuing…' : 'Issue invoice'}</Button>
              {preview && (
                <span className="font-mono text-xs text-ink-3">
                  sub {fmtMinor(preview.sub, 'INR')} + {form.interstate ? `IGST ${fmtMinor(preview.igst, 'INR')}` : `CGST ${fmtMinor(preview.cgst, 'INR')} / SGST ${fmtMinor(preview.sgst, 'INR')}`} = {fmtMinor(preview.total, 'INR')}
                </span>
              )}
            </form>
          </Card>
        )}

        <Card>
          <div className="flex flex-wrap items-end gap-3">
            <label className="text-micro text-ink-3">Status
              <select
                value={statusFilter}
                onChange={(e) => { setStatusFilter(e.target.value); fetchInvoices(e.target.value); }}
                className="ml-2 h-9 rounded-full bg-inset border border-hair px-3 text-fine text-ink"
              >
                <option value="">All</option>
                <option value="issued">Issued</option>
                <option value="partial">Partial</option>
                <option value="paid">Paid</option>
                <option value="credit_note">Credit note</option>
                <option value="cancelled">Cancelled</option>
              </select>
            </label>
            <label className="text-micro text-ink-3">Search
              <input value={search} onChange={(e) => setSearch(e.target.value)}
                className="ml-2 h-9 w-48 rounded-full bg-inset border border-hair px-3 text-fine text-ink" placeholder="Invoice no, student…" />
            </label>
          </div>
        </Card>

        {loading ? (
          <Card><p className="text-sm text-ink-3 font-mono p-2">Loading invoices…</p></Card>
        ) : loadError ? (
          <Card><EmptyState icon={CreditCardIcon} title="Could not load invoices" helper={loadError} /></Card>
        ) : visibleRows.length === 0 ? (
          <Card>
            <EmptyState
              icon={CreditCardIcon}
              title="No invoices"
              helper={isStudent ? 'Invoices raised for you will appear here.' : isTeacher ? 'No invoices for your students yet.' : 'Issue the first invoice with the form above.'}
            />
          </Card>
        ) : (
          <DataGrid
            ariaLabel="Invoices"
            columns={columns}
            rows={visibleRows}
            rowKey="id"
            onRowClick={openDetail}
            empty={<EmptyState icon={CreditCardIcon} title="No invoices" helper="No invoices found." />}
          />
        )}
      </div>

      <Modal
        open={!!detail}
        onClose={() => setDetail(null)}
        title={detail ? `Invoice ${detail.invoice_no}` : 'Invoice'}
        subtitle={detail ? `${detail.currency || 'INR'} ${fmtMinor(detail.total_minor, detail.currency)} · ${detail.status}` : ''}
        size="lg"
      >
        {detailLoading ? (
          <LoadingSpinner message="Loading receipt…" />
        ) : detail ? (
          <div className="space-y-4">
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <p className="text-micro text-ink-3">Student</p>
                <p className="font-mono text-ink">#{detail.student_id ?? '—'}</p>
              </div>
              <div>
                <p className="text-micro text-ink-3">Status</p>
                <StatusCell label={detail.status} toneName={TONE[detail.status] || 'neutral'} />
              </div>
              <div>
                <p className="text-micro text-ink-3">Subtotal</p>
                <p className="font-mono text-ink">{fmtMinor(detail.subtotal_minor, detail.currency)}</p>
              </div>
              <div>
                <p className="text-micro text-ink-3">Tax</p>
                <p className="font-mono text-ink">{fmtMinor(detail.tax_minor, detail.currency)}</p>
              </div>
              <div>
                <p className="text-micro text-ink-3">Total</p>
                <p className="font-mono font-semibold text-ink">{fmtMinor(detail.total_minor, detail.currency)}</p>
              </div>
              <div>
                <p className="text-micro text-ink-3">Outstanding</p>
                <p className="font-mono text-ink">{fmtMinor(outstandingOf(detail), detail.currency)}</p>
              </div>
            </div>
            {detail._tax && (
              <p className="font-mono text-xs text-ink-3">
                CGST {fmtMinor(detail._tax.cgst_minor, detail.currency)} · SGST {fmtMinor(detail._tax.sgst_minor, detail.currency)} · IGST {fmtMinor(detail._tax.igst_minor, detail.currency)}
                {detail._generated ? ` · generated ${new Date(detail._generated).toLocaleString('en-IN')}` : ''}
              </p>
            )}
            {isStudent && (detail.status === 'issued' || detail.status === 'partial') && (
              <Button size="md" onClick={() => navigate('/dashboard/my-payments')}>Pay now</Button>
            )}
            {isAdmin && detail.status !== 'credit_note' && (
              <div className="flex flex-wrap gap-2 border-t border-hair pt-3">
                {['issued', 'partial', 'paid', 'cancelled'].filter((s) => s !== detail.status).map((s) => (
                  <Button key={s} size="xs" variant="secondary" disabled={statusBusy} onClick={() => setStatus(detail, s)}>
                    Mark {s}
                  </Button>
                ))}
                {outstandingOf(detail) > 0 && (
                  <Button size="xs" variant="secondary" onClick={() => { setCreditForm({ amount: '', reason: '' }); setCreditOpen(detail); }}>
                    Credit / refund
                  </Button>
                )}
              </div>
            )}
          </div>
        ) : null}
      </Modal>

      <Modal open={!!creditOpen} onClose={() => setCreditOpen(null)} title={creditOpen ? `Credit ${creditOpen.invoice_no}` : 'Credit note'} size="md">
        {creditOpen && (
          <form onSubmit={(e) => submitCreditNote(e, false)} className="space-y-3">
            <p className="text-sm text-ink-3">
              Outstanding: <span className="font-mono text-ink">{fmtMinor(outstandingOf(creditOpen), creditOpen.currency)}</span> of{' '}
              <span className="font-mono text-ink">{fmtMinor(creditOpen.total_minor, creditOpen.currency)}</span>. Amounts are in major units; the server clamps to the outstanding balance.
            </p>
            <label className="block text-sm text-ink-3">Credit amount
              <input
                className="mt-1 w-full rounded-card border border-hair bg-canvas px-3 py-2 text-sm text-ink outline-none focus:border-acc"
                value={creditForm.amount} onChange={(e) => setCreditForm({ ...creditForm, amount: e.target.value })} placeholder="500.00"
              />
            </label>
            <label className="block text-sm text-ink-3">Reason (optional)
              <input
                className="mt-1 w-full rounded-card border border-hair bg-canvas px-3 py-2 text-sm text-ink outline-none focus:border-acc"
                value={creditForm.reason} onChange={(e) => setCreditForm({ ...creditForm, reason: e.target.value })} placeholder="Goodwill adjustment"
              />
            </label>
            <div className="flex justify-end gap-2">
              <Button size="sm" variant="secondary" type="button" onClick={(e) => submitCreditNote(e, true)} disabled={crediting} loading={crediting}>Refund full balance</Button>
              <Button size="sm" type="submit" disabled={crediting} loading={crediting}>Issue credit note</Button>
            </div>
          </form>
        )}
      </Modal>
    </PageShell>
  );
}
