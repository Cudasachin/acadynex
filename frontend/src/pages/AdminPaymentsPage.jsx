import PageShell from '../components/PageShell';
import { useState, useEffect, useMemo } from 'react';
import toast from 'react-hot-toast';
import { Plus, Receipt } from 'lucide-react';
import Card from '../components/Card';
import StatBand from '../components/StatBand';
import Button from '../components/Button';
import Input from '../components/Input';
import SendEmailButton from '../components/SendEmailButton';
import Badge from '../components/Badge';
import Modal from '../components/Modal';
import EmptyState from '../components/EmptyState';
import { useConfirm } from '../hooks/useConfirm';
import { CreditCardIcon, UsersIcon } from '../components/Icon';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import api from '../services/api';
import { usePermissions } from '../hooks/usePermissions';
import usePagedFilter from '../hooks/usePagedFilter';
import DataGrid from '../components/data/DataGrid';
import PaymentLinkModal from '../components/PaymentLinkModal';
import { IdentityCell, MetricCell, StatusCell, MoneyCell } from '../components/data/cells';
import { useAuthStore } from '../stores/authStore';
import { fmtINR, fromPaise, toPaise } from '../utils/money';
import FeeReceiptModal from '../components/FeeReceiptModal';
import Pagination from '../components/Pagination';
import ExportButton from '../components/ExportButton';
import PrintSheet from '../components/print/PrintSheet';
import WhatsAppShareButton from '../components/WhatsAppShareButton';
import { duesSheetMessage } from '../utils/share';
import { printElement } from '../utils/print';

// ── Batch Students Modal ──────────────────────────────────────────────────────
function BatchStudentsModal({ batch, onClose, onRefresh, canWrite = true, canAnnouncements = true }) {
  const [students, setStudents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedStudent, setSelectedStudent] = useState(null);
  const [showPartialForm, setShowPartialForm] = useState(false);
  const [showNotifForm, setShowNotifForm] = useState(false);
  const [receiptPaymentId, setReceiptPaymentId] = useState(null);
  const [partialForm, setPartialForm] = useState({
    total_fee: '', paid_amount: '', payment_method: 'cash',
    transaction_id: '', payment_date: new Date().toISOString().slice(0, 10),
    notes: ''
  });
  const [notifForm, setNotifForm] = useState({ type: 'payment_reminder', message: '' });
  const [submitting, setSubmitting] = useState(false);
  const confirm = useConfirm();

  // The partial and reminder drafts are one shared scratch area per
  // selected student. Hiding either — Cancel, or starting another student's
  // entry — throws away typed text, and typing into it does route through
  // Modal's discard guard for Escape/backdrop, but NOT for these buttons.
  // So they ask first when there is actually something typed.
  const formDirty =
    (showPartialForm &&
      Boolean(
        partialForm.total_fee || partialForm.paid_amount || partialForm.transaction_id || partialForm.notes
      )) ||
    (showNotifForm && Boolean(notifForm.message && notifForm.message.trim()));
  const hidePartialForm = async (next) => {
    if (formDirty) {
      const discard = await confirm({
        title: 'Discard what you typed?',
        message: 'It has not been recorded or sent.',
        confirmLabel: 'Discard',
      });
      if (!discard) return false;
    }
    next();
    return true;
  };

  const user = useAuthStore(s => s.user);
  const isPartner = user?.role === 'channel_partner';

  // `fetchX` sets state, so it is re-created on every render and cannot be a
  // dependency (the effect would re-run on every render); it also cannot be
  // wrapped in useCallback, because the React Compiler rejects memoising a
  // state writer. The listed deps are the intended trigger points.
  useEffect(() => { fetchStudents(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function fetchStudents() {
    try {
      const res = await api.get('/admin/all-students-payments');
      const batchStudents = (res.data.students || []).filter(s => s.batch_id == batch.batch_id);
      setStudents(batchStudents);
    } catch { toast.error('Failed to load students'); }
    finally { setLoading(false); }
  }

  const handleRecordPartialPayment = async (e) => {
    e.preventDefault();
    if (isPartner || !selectedStudent || submitting) return;
    const total = parseFloat(partialForm.total_fee);
    const paid = parseFloat(partialForm.paid_amount);
    const alreadyPaid = parseFloat(partialForm._already_paid || 0);
    if (isNaN(total) || isNaN(paid) || paid <= 0) {
      toast.error('Please enter a valid payment amount'); return;
    }
    if (alreadyPaid + paid > total + 0.01) {
      toast.error(`This payment of ₹${paid} would exceed total fee of ₹${total}`); return;
    }
    const due = Math.max(0, total - alreadyPaid - paid);
    setSubmitting(true);
    try {
      await api.post('/admin/payments', {
        user_id: selectedStudent.id,
        batch_id: selectedStudent.batch_id,
        course_id: selectedStudent.course_id,
        amount: paid,
        total_fee: total,
        paid_amount: paid,
        due_amount: due,
        payment_method: partialForm.payment_method,
        payment_status: 'partial',
        transaction_id: partialForm.transaction_id,
        payment_date: partialForm.payment_date,
        notes: partialForm.notes,
        payment_notes: `Partial payment: ₹${paid} paid, ₹${due} remaining`,
      });
      toast.success(`Partial payment recorded! ₹${due} remaining`);
      setShowPartialForm(false);
      setPartialForm({ total_fee: '', paid_amount: '', payment_method: 'cash', transaction_id: '', payment_date: new Date().toISOString().slice(0, 10), notes: '' });
      fetchStudents();
      onRefresh();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to record partial payment');
    } finally { setSubmitting(false); }
  };

  const handleSendNotification = async (e) => {
    e.preventDefault();
    if (!selectedStudent || submitting) return;
    if (!canAnnouncements) {
      toast.error('You do not have access to Announcements');
      return;
    }
    setSubmitting(true);
    try {
      let title = 'Payment Reminder';
      let message = notifForm.message;

      if (notifForm.type === 'payment_reminder') {
        title = 'Payment Reminder';
        const total = parseFloat(selectedStudent.total_course_price || selectedStudent.batch_price || batch.batch_price || batch.course_price || 0);
        const paid = parseFloat(selectedStudent.payment_amount || selectedStudent.paid_amount || 0);
        const due = Math.max(0, total - paid);
        message = `Payment reminder for ${batch.batch_name}: ${fmtINR(due)} is due. Please complete your payment to continue classes.`;
      }

      await api.post('/announcements/admin-note', {
        title,
        content: message,
        batch_id: selectedStudent.batch_id || batch.batch_id,
        target_user_id: selectedStudent.id,
      });
      toast.success('Payment reminder sent!');
      setShowNotifForm(false);
      setNotifForm({ type: 'payment_reminder', message: '' });
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to send reminder');
    } finally { setSubmitting(false); }
  };

  return (
    <Modal
      open={true}
      onClose={onClose}
      title={batch.batch_name}
      subtitle={`Student payment ledger • ${students.length} enrolled`}
      size="xl"
    >
      {loading ? (
        // The settled list is a stack of ledger rows, not content cards: three
        // `SkeletonCard`s were taller and narrower than what replaces them, so
        // the modal's scroll height jumped when the ledger arrived.
        <div className="space-y-3">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="space-y-3 rounded-inner border border-hair bg-inset/60 p-3.5">
              <div className="flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <div className="h-8 w-8 shrink-0 animate-pulse rounded-ctrl bg-tile" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="h-3.5 w-1/3 animate-pulse rounded bg-tile" />
                    <div className="h-2.5 w-1/4 animate-pulse rounded bg-tile" />
                  </div>
                </div>
                <div className="hidden w-32 space-y-2 sm:block">
                  <div className="h-3 w-full animate-pulse rounded bg-tile" />
                  <div className="h-3 w-2/3 animate-pulse rounded bg-tile" />
                </div>
                <div className="h-8 w-16 shrink-0 animate-pulse rounded-pill bg-tile" />
              </div>
            </div>
          ))}
        </div>
      ) : students.length === 0 ? (
        <EmptyState
          icon={UsersIcon}
          title="No students enrolled"
          helper="Students enrolled in this cohort appear here with their fee ledger."
        />
      ) : (
        <div className="space-y-3">
          {students.map((s) => {
            const total = parseFloat(s.total_course_price || s.batch_price || batch.batch_price || batch.course_price || 0);
            const paid = parseFloat(s.payment_amount || s.paid_amount || 0);
            const due = Math.max(0, total - paid);
            const isPaid = s.payment_status === 'completed' || (total > 0 && paid >= total);
            const isPartial = !isPaid && paid > 0;

            return (
              <div key={s.id} className="p-3.5 rounded-inner border border-hair bg-inset/60 space-y-3">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-8 h-8 rounded-ctrl bg-tiledeep flex items-center justify-center font-bold text-xs shrink-0">
                      {s.name?.charAt(0).toUpperCase()}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <p className="font-bold text-xs text-ink truncate">{s.name}</p>
                        <Badge variant={isPaid ? 'ok' : isPartial ? 'warn' : 'bad'}>
                          {isPaid ? 'Paid' : isPartial ? 'Partial' : 'Pending'}
                        </Badge>
                      </div>
                      <p className="text-micro text-ink-3 truncate">{s.email}</p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2 text-xs">
                    <div className="text-left sm:text-right">
                      <p className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4">Total / Paid</p>
                      <p className="font-semibold text-ink">{fmtINR(total)} / <span className="text-ok-ink">{fmtINR(paid)}</span></p>
                    </div>
                    {due > 0 && (
                      <div className="text-left sm:text-right">
                        <p className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4">Due</p>
                        <p className="font-semibold text-bad-ink">{fmtINR(due)}</p>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-1.5 sm:shrink-0">
                      {!isPartner && canWrite && due > 0 && (
                        <Button
                          size="xs"
                          variant="secondary"
                          onClick={() => {
                            hidePartialForm(() => {
                              setSelectedStudent(s);
                              setPartialForm({
                                total_fee: total,
                                paid_amount: '',
                                _already_paid: paid,
                                _remaining: due,
                                payment_method: 'cash',
                                transaction_id: '',
                                payment_date: new Date().toISOString().slice(0, 10),
                                notes: ''
                              });
                              setShowPartialForm(true);
                              setShowNotifForm(false);
                            });
                          }}
                        >
                          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                          Payment
                        </Button>
                      )}
                      {canAnnouncements && due > 0 && (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            hidePartialForm(() => {
                              setSelectedStudent(s);
                              setShowNotifForm(true);
                              setShowPartialForm(false);
                            });
                          }}
                        >
                          Reminder
                        </Button>
                      )}
                      {canAnnouncements && due > 0 && (
                        <SendEmailButton
                          userId={s.student_id ?? s.id}
                          template="overdue_installment_reminder"
                          label="Email reminder"
                          title="Email the fee reminder in one click"
                        />
                      )}
                      {/* A user id is not a payment id. The old fallback opened
                          whichever unrelated payment happened to share the
                          student's numeric id. */}
                      {s.latest_payment_id && (
                        <Button
                          size="xs"
                          variant="outline"
                          onClick={() => setReceiptPaymentId(s.latest_payment_id)}
                          className="flex items-center gap-1"
                        >
                          <Receipt className="w-3.5 h-3.5" /> Receipt
                        </Button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Inline partial form */}
                {showPartialForm && selectedStudent?.id === s.id && (
                  <form onSubmit={handleRecordPartialPayment} className="p-3 bg-card rounded-inner border border-hairS space-y-2.5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <Input
                        label="Amount to Record (₹)"
                        type="number"
                        required
                        size="sm"
                        min="1"
                        max={partialForm._remaining}
                        value={partialForm.paid_amount}
                        onChange={e => setPartialForm({ ...partialForm, paid_amount: e.target.value })}
                        placeholder={`Max ${partialForm._remaining}`}
                      />
                      <Select
                        label="Payment Method"
                        size="sm"
                        value={partialForm.payment_method}
                        onChange={e => setPartialForm({ ...partialForm, payment_method: e.target.value })}
                        options={[
                          { value: 'cash', label: 'Cash' },
                          { value: 'upi', label: 'UPI' },
                          { value: 'bank_transfer', label: 'Bank Transfer' },
                          { value: 'card', label: 'Card' },
                          { value: 'other', label: 'Other' },
                        ]}
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <Input
                        label="Transaction / Reference ID"
                        hint="Optional — UPI ref, cheque no., receipt id."
                        size="sm"
                        value={partialForm.transaction_id}
                        onChange={e => setPartialForm({ ...partialForm, transaction_id: e.target.value })}
                        placeholder="UPI ref, cheque no., receipt id…"
                      />
                      <Input
                        label="Payment date"
                        type="date"
                        required
                        size="sm"
                        max={new Date().toISOString().slice(0, 10)}
                        value={partialForm.payment_date}
                        onChange={e => setPartialForm({ ...partialForm, payment_date: e.target.value })}
                      />
                    </div>
                    <Input
                      label="Note"
                      hint="Optional."
                      size="sm"
                      value={partialForm.notes}
                      onChange={e => setPartialForm({ ...partialForm, notes: e.target.value })}
                      placeholder="e.g. Second installment, paid at the front desk"
                    />
                    <div className="flex gap-2">
                      <Button size="xs" type="submit" loading={submitting}>
                        Record Payment
                      </Button>
                      <Button size="xs" type="button" variant="secondary" onClick={() => hidePartialForm(() => setShowPartialForm(false))}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}

                {/* Inline notification form */}
                {showNotifForm && selectedStudent?.id === s.id && (
                  <form onSubmit={handleSendNotification} className="p-3 bg-card rounded-inner border border-hairS space-y-2.5">
                    <p className="text-xs font-semibold text-ink">Send Reminder Notification</p>
                    <Textarea
                      required
                      label="Message"
                      rows={2}
                      value={notifForm.message}
                      onChange={e => setNotifForm({ ...notifForm, message: e.target.value })}
                      placeholder={`Payment reminder for ${batch.batch_name}: ${fmtINR(due)} is due.`}
                    />
                    <div className="flex gap-2">
                      <Button size="xs" type="submit" loading={submitting}>
                        Send Reminder
                      </Button>
                      <Button size="xs" type="button" variant="secondary" onClick={() => hidePartialForm(() => setShowNotifForm(false))}>
                        Cancel
                      </Button>
                    </div>
                  </form>
                )}
              </div>
            );
          })}
        </div>
      )}

      {receiptPaymentId && (
        <FeeReceiptModal
          paymentId={receiptPaymentId}
          onClose={() => setReceiptPaymentId(null)}
        />
      )}
    </Modal>
  );
}

// ── Main Page ─────────────────────────────────────────────────────────────────
/**
 * Loading view that keeps the settled page's geometry: the same header block,
 * the same three-cell money band (reserved, not skipped — the band is the
 * tallest thing on the screen and dropping it in afterwards moved every ledger
 * row down), the same filter card and rows of the same height.
 */
function PaymentsLoadingView() {
  const bar = (className) => <div className={`animate-pulse rounded bg-tile ${className}`} />;
  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
        <div className="min-w-0 space-y-2">
          {bar('h-3 w-44')}
          {bar('h-8 w-56')}
          {bar('h-4 w-80')}
        </div>
        {bar('h-9 w-28 rounded-pill')}
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {[0, 1, 2].map((i) => (
          <div key={i} className="bg-card rounded-card border border-hair shadow-e-card px-5 py-4 space-y-2">
            {bar('h-3 w-32')}
            {bar('h-7 w-24')}
            {bar('h-3 w-28')}
          </div>
        ))}
      </div>

      <div className="space-y-4">
        <Card className="p-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {bar('h-9 w-full rounded-ctrl')}
            {bar('h-9 w-full rounded-ctrl')}
          </div>
          <div className="flex items-center justify-between gap-2 pt-2.5 mt-2.5 border-t border-hair">
            {bar('h-3 w-48')}
            {bar('h-7 w-40 rounded-pill')}
          </div>
        </Card>

        <div className="space-y-2.5">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <div key={i} className="flex items-center gap-3 bg-card rounded-card border border-hair shadow-e-card px-4 py-3.5">
              {bar('h-9 w-9 shrink-0 rounded-full')}
              <div className="min-w-0 flex-1 space-y-2">
                {bar('h-4 w-2/5')}
                {bar('h-3 w-1/4')}
              </div>
              {bar('h-6 w-14 rounded-pill')}
              {bar('h-4 w-16')}
              {bar('h-8 w-24 rounded-pill')}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

export default function AdminPaymentsPage({ embedded = false } = {}) {
  const [batchPayments, setBatchPayments] = useState([]);
  const [allStudents, setAllStudents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [selectedBatch, setSelectedBatch] = useState(null);
  const [showLinkModal, setShowLinkModal] = useState(false);
  const filterLanguages = [...new Set(batchPayments.map(b => b.language).filter(Boolean))].sort();

  // Language / search / page in the URL + windowed render: a 60-batch institute
  // used to mount every batch card plus its 8-column table on open.
  const {
    filters,
    filtered: filteredBatchPayments,
    paged: pagedBatchPayments,
    page,
    setPage,
    pageSize,
    applyFilters,
    resetFilters,
    from,
    to,
  } = usePagedFilter(batchPayments, {
    key: 'payments',
    schema: { language: '', search: '' },
    filter: (b, f) => {
      if (f.language && b.language !== f.language) return false;
      if (f.search) {
        const q = f.search.toLowerCase();
        if (!b.batch_name?.toLowerCase().includes(q) &&
            !b.language?.toLowerCase().includes(q) &&
            !b.level?.toLowerCase().includes(q)) return false;
      }
      return true;
    },
  });
  const { canWrite } = usePermissions();
  const canAnnouncements = canWrite('announcements');
  const user = useAuthStore((state) => state.user);
  const isPartner = user?.role === 'channel_partner';

  useEffect(() => { fetchAll(); }, []);

  async function fetchAll() {
    try {
      // `/admin/users` used to be fetched here purely to derive `allTeachers`,
      // which nothing on this page reads — so every visit pulled the entire user
      // table (all students, teachers and staff) over the wire for nothing.
      // There is no teacher filter on this screen; if one is added, fetch the
      // teachers from a scoped endpoint instead of the full user list.
      const [batchRes, studentsRes] = await Promise.all([
        api.get('/admin/batch-payments').catch(() => ({ data: { batches: [] } })),
        api.get('/admin/all-students-payments').catch(() => ({ data: { students: [] } })),
      ]);
      const batches = (batchRes.data.batches || []).filter(b => !b.is_demo_batch);
      batches.sort((a, b) => (a.batch_name || '').localeCompare(b.batch_name || ''));
      setBatchPayments(batches);
      setAllStudents(studentsRes.data.students || []);
    } catch { toast.error('Failed to load payment data'); }
    finally { setLoading(false); }
  }

  // ── ₹ aggregates ────────────────────────────────────────────────────────────
  // `/admin/all-students-payments` already returns, per enrolment row:
  // total_course_price, paid_amount, payment_amount (SUM of the student's
  // completed + partial payments for that batch) and the batch end_date — so
  // the money totals are computed client-side from data already on the page.
  // `payment_amount` is scoped to (batch, student), so summing the rows neither
  // double-counts a multi-batch student nor needs the `/admin/users` table.
  // Sums are kept in integer paise (utils/money) because Postgres NUMERIC
  // arrives as a string and float addition drifts over a few hundred rows.
  const money = useMemo(() => {
    let collected = 0;   // cash actually received
    let receivable = 0;  // billed total still outstanding
    let overdue = 0;     // ...of that, batches whose end_date has passed
    const studentIds = new Set();

    for (const s of allStudents) {
      studentIds.add(s.id);
      const totalP = toPaise(s.total_course_price || s.batch_price || s.course_price || 0);
      const paidP = toPaise(s.payment_amount || s.paid_amount || 0);
      const dueP = Math.max(0, totalP - paidP);
      collected += paidP;
      receivable += dueP;
      if (dueP > 0 && s.end_date && new Date(s.end_date).getTime() < Date.now()) overdue += dueP;
    }

    return { collected, receivable, overdue, students: studentIds.size };
  }, [allStudents]);

  const stats = {
    totalStudents: money.students,
    paid: allStudents.filter(s => s.payment_status === 'completed').length,
    partial: allStudents.filter(s => s.payment_status === 'partial').length,
    pending: allStudents.filter(s => s.payment_status !== 'completed' && s.payment_status !== 'partial').length,
    activeBatches: batchPayments.filter(b => b.batch_status === 'live').length,
  };

  if (loading) return (
    <PageShell embedded={embedded}>
      <PaymentsLoadingView />
    </PageShell>
  );

  // The ledger is the detail for this page, so a row opens it directly —
  // the grid adds the fee position to the row itself.
  const paymentColumns = [
    {
      key: 'batch_name',
      header: 'Cohort',
      sortable: true,
      render: (b) => (
        <IdentityCell
          name={b.batch_name}
          secondary={`${b.total_students} student${b.total_students === 1 ? '' : 's'}`}
          seed={b.batch_id}
        />
      ),
    },
    {
      key: 'status',
      header: 'Status',
      width: 110,
      render: (b) => (
        <StatusCell
          label={b.batch_status}
          toneName={b.batch_status === 'live' ? 'ok' : b.batch_status === 'upcoming' ? 'info' : 'neutral'}
        />
      ),
    },
    {
      key: 'paid',
      header: 'Paid',
      width: 90,
      align: 'center',
      render: (b) => (
        <MetricCell value={b.paid_students ?? 0} unit={`of ${b.total_students ?? 0}`} toneName="ok" />
      ),
    },
    {
      key: 'pending',
      header: 'Pending',
      width: 90,
      align: 'center',
      render: (b) => (
        <MetricCell
          value={b.pending_students ?? 0}
          unit="students"
          toneName={Number(b.pending_students) > 0 ? 'warn' : 'ok'}
        />
      ),
    },
    {
      key: 'collected',
      header: 'Collected',
      width: 130,
      render: (b) => <MoneyCell value={b.total_collected ?? 0} />,
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      width: 120,
      render: (b) => (
        <div onClick={(e) => e.stopPropagation()}>
          <Button size="xs" variant="secondary" onClick={() => setSelectedBatch(b)}>Open ledger</Button>
        </div>
      ),
    },
  ];


  const visibleBatchIds = new Set(filteredBatchPayments.map((b) => String(b.batch_id)));
  const duesRows = allStudents
    .map((s) => {
      const totalFee = parseFloat(s.total_course_price || s.batch_price || s.course_price || 0);
      const paidAmount = parseFloat(s.payment_amount || s.paid_amount || 0);
      return { ...s, totalFee, paidAmount, due: Math.max(0, totalFee - paidAmount) };
    })
    .filter((s) => visibleBatchIds.has(String(s.batch_id)) && s.due > 0.009)
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const duesOutstanding = duesRows.reduce((sum, row) => sum + row.due, 0);
  const duesFilterLabel = [
    filters.language ? `Language: ${filters.language}` : null,
    filters.search ? `Search: “${filters.search}”` : null,
  ].filter(Boolean).join(' · ') || 'All cohorts';

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-7xl mx-auto space-y-6 print:hidden">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div className="min-w-0">
            <p className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4 mb-1">Financial Operations</p>
            <h1 className="text-page-title font-bold text-ink font-display break-words">
              {isPartner ? 'Assigned Batch Payments' : 'Payment Ledgers'}
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              {isPartner ? 'Track payment status and receivables for assigned batches' : 'Monitor student payments, partial installments, and receivables'}
            </p>
          </div>
          {!isPartner && (
            <div className="flex flex-wrap items-center gap-2 shrink-0 sm:justify-end">
              <Button size="sm" variant="secondary" onClick={() => setShowLinkModal(true)}>
                Payment link
              </Button>
            </div>
          )}
        </div>

        <PaymentLinkModal open={showLinkModal} onClose={() => setShowLinkModal(false)} />

        {/* One money band. The student/paid counts ride along as sub-lines
            instead of repeating the same figures in a second band. */}
        <StatBand
          stats={[
            {
              label: 'Total Collected',
              value: fmtINR(fromPaise(money.collected)),
              tone: 'text-ok-ink',
              sub: `${stats.totalStudents} students · ${stats.paid} fully paid`,
            },
            {
              label: 'Receivable (Outstanding)',
              value: fmtINR(fromPaise(money.receivable)),
              tone: 'text-warn-ink',
              sub: `${stats.partial} partial · ${stats.pending} pending`,
            },
            {
              label: 'Overdue (batch ended)',
              value: fmtINR(fromPaise(money.overdue)),
              tone: 'text-bad-ink',
              sub: `${stats.activeBatches} active batch${stats.activeBatches === 1 ? '' : 'es'}`,
            },
          ]}
        />

        {/* Filter + ledgers — full width; the money band already carries the summary */}
        <div className="space-y-4">
            {/* Filter Toolbar */}
            <Card className="p-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <Select
                  size="sm"
                  aria-label="Filter batches by language"
                  value={filters.language}
                  onChange={e => applyFilters({ language: e.target.value })}
                  options={[
                    { value: '', label: 'All Languages' },
                    ...filterLanguages.map(lang => ({ value: lang, label: lang })),
                  ]}
                />
                <div className="relative">
                  <label htmlFor="payments-filter-search" className="sr-only">Search payment ledgers by batch, language or level</label>
                  <span className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-3">
                    <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                      <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                    </svg>
                  </span>
                  <input
                    id="payments-filter-search"
                    type="search"
                    value={filters.search}
                    onChange={e => applyFilters({ search: e.target.value })}
                    placeholder="Search batches..."
                    className="w-full h-9 pl-9 pr-3 text-xs rounded-ctrl border border-hair bg-card text-ink placeholder:text-ink-4 focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc-tint"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 mt-2.5 border-t border-hair">
                <span className="text-micro font-medium text-ink-3" aria-live="polite">
                  {filteredBatchPayments.length === 0
                    ? 'No batches match these filters'
                    : `Showing ${from}–${to} of ${filteredBatchPayments.length} batch ledger${filteredBatchPayments.length === 1 ? '' : 's'}`}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {(filters.language || filters.search) && (
                    <button
                      type="button"
                      onClick={resetFilters}
                      className="text-micro font-semibold text-bad-ink hover:text-bad active:opacity-70 rounded-ctrl px-1 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bad/40 transition-colors cursor-pointer"
                    >
                      Clear filters
                    </button>
                  )}
                  {/* Directors forward the dues sheet. Until now they screenshotted it. */}
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => printElement('dues-sheet', { title: 'Dues sheet' })}
                    disabled={filteredBatchPayments.length === 0}
                  >
                    Print dues
                  </Button>
                  <ExportButton
                    kind="dues"
                    filters={{ language: filters.language, q: filters.search }}
                    label="Export dues sheet"
                    size="xs"
                  />
                  <WhatsAppShareButton
                    label="Share dues on WhatsApp"
                    text={() => duesSheetMessage({
                      collectedPaise: money.collected,
                      receivablePaise: money.receivable,
                      overduePaise: money.overdue,
                      students: money.students,
                      batches: filteredBatchPayments.length,
                    })}
                    size="xs"
                  />
                </div>
              </div>
            </Card>

            {/* Batch Cards */}
            <div className="space-y-2.5">
              {filteredBatchPayments.length === 0 ? (
                <Card>
                  <EmptyState icon={CreditCardIcon} title="No batches found" helper="No batches match the current filter criteria." />
                </Card>
              ) : (
            <DataGrid
              ariaLabel="Fee ledgers by cohort"
              columns={paymentColumns}
              rows={pagedBatchPayments}
              rowKey="batch_id"
              pagination={{
                page,
                per_page: pageSize,
                total: filteredBatchPayments.length,
                total_pages: Math.max(1, Math.ceil(filteredBatchPayments.length / pageSize)),
              }}
              onPage={setPage}
              onRowClick={(b) => setSelectedBatch(b)}
              mobilePrimary={(b) => (
                <div className="flex items-center justify-between gap-3">
                  <IdentityCell name={b.batch_name} secondary={`${b.total_students} students`} seed={b.batch_id} />
                  <MoneyCell value={b.total_collected ?? 0} />
                </div>
              )}
              mobileMeta={(b) => (
                <div className="grid grid-cols-2 gap-2">
                  <MetricCell value={b.paid_students ?? 0} unit="paid" toneName="ok" />
                  <MetricCell value={b.pending_students ?? 0} unit="pending" toneName={Number(b.pending_students) > 0 ? 'warn' : 'ok'} />
                </div>
              )}
              empty={
                <EmptyState icon={CreditCardIcon} title="No batches found" helper="No batches match the current filter criteria." />
              }
            />
              )}
            </div>
        </div>
      </div>

      {/* ── Printable dues sheet ─────────────────────────────────────────── */}
      <PrintSheet
        id="dues-sheet"
        className="hidden print:block"
        title="Dues & Receivables"
        subtitle="Outstanding fee ledger by cohort and student"
        meta={[
          { label: 'Scope', value: duesFilterLabel },
          { label: 'Cohorts', value: filteredBatchPayments.length },
          { label: 'Students with dues', value: duesRows.length },
          { label: 'Outstanding', value: fmtINR(duesOutstanding) },
        ]}
        footerNote="Figures reflect the language and search filters on the payments screen."
        contentClassName="space-y-6"
      >
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div className="rounded-card border border-hair p-3">
            <p className="text-micro uppercase tracking-wider text-ink-4 font-bold">Cohorts in scope</p>
            <p className="text-lg font-bold font-mono text-ink mt-1">{filteredBatchPayments.length}</p>
          </div>
          <div className="rounded-card border border-hair p-3">
            <p className="text-micro uppercase tracking-wider text-ink-4 font-bold">Students with dues</p>
            <p className="text-lg font-bold font-mono text-ink mt-1">{duesRows.length}</p>
          </div>
          <div className="rounded-card border border-hair p-3">
            <p className="text-micro uppercase tracking-wider text-ink-4 font-bold">Outstanding dues</p>
            <p className="text-lg font-bold font-mono text-ink mt-1">{fmtINR(duesOutstanding)}</p>
          </div>
        </div>

        <section>
          <h2 className="text-xs font-bold uppercase tracking-wider text-ink mb-2">Cohort position</h2>
          {/* Wide-table sheets need a horizontal scroller of their own, or the
              six numeric columns squeeze the cohort name into three lines. */}
          <div className="overflow-x-auto">
          <table className="w-full text-left text-micro">
            <thead>
              <tr>
                <th>Cohort</th>
                <th>Status</th>
                <th className="text-right">Students</th>
                <th className="text-right">Paid</th>
                <th className="text-right">Pending</th>
                <th className="text-right">Collected</th>
              </tr>
            </thead>
            <tbody>
              {filteredBatchPayments.map((b) => (
                <tr key={b.batch_id}>
                  <td>{b.batch_name}</td>
                  <td className="capitalize">{b.batch_status || '—'}</td>
                  <td className="text-right font-mono">{b.total_students ?? 0}</td>
                  <td className="text-right font-mono">{b.paid_students ?? 0}</td>
                  <td className="text-right font-mono">{b.pending_students ?? 0}</td>
                  <td className="text-right font-mono">{fmtINR(b.total_collected || 0)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
        </section>

        <section>
          <h2 className="text-xs font-bold uppercase tracking-wider text-ink mb-2">Outstanding students</h2>
          {duesRows.length === 0 ? (
            <p className="text-xs text-ink-3">No outstanding dues for the current filters.</p>
          ) : (
            <div className="overflow-x-auto">
            <table className="w-full text-left text-micro">
              <thead>
                <tr>
                  <th>Student</th>
                  <th>Cohort</th>
                  <th className="text-right">Total fee</th>
                  <th className="text-right">Paid</th>
                  <th className="text-right">Due</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {duesRows.map((s) => (
                  <tr key={`${s.id}-${s.batch_id}`}>
                    <td>
                      <span className="font-semibold">{s.name}</span>
                      <span className="block text-micro text-ink-4">{s.email}</span>
                    </td>
                    <td>{s.batch_name}</td>
                    <td className="text-right font-mono">{fmtINR(s.totalFee)}</td>
                    <td className="text-right font-mono">{fmtINR(s.paidAmount)}</td>
                    <td className="text-right font-mono font-semibold">{fmtINR(s.due)}</td>
                    <td className="capitalize">{s.payment_status || 'pending'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
          )}
        </section>
      </PrintSheet>

      {/* Batch Students Modal */}
      {selectedBatch && (
        <BatchStudentsModal
          batch={selectedBatch}
          onClose={() => setSelectedBatch(null)}
          onRefresh={fetchAll}
          canWrite={canWrite('payments')}
          canAnnouncements={canAnnouncements}
        />
      )}
    </PageShell>
  );
}
