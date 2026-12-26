import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { ShieldAlert, X } from 'lucide-react';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import StatBand from '../components/StatBand';
import EmptyState from '../components/EmptyState';
import Button from '../components/Button';
import { CreditCardIcon } from '../components/Icon';
import { SkeletonDashboard } from '../components/Skeleton';
import { useAuthStore } from '../stores/authStore';
import api from '../services/api';
import { toPaise, fromPaise } from '../utils/money';
import Badge from '../components/Badge';
import FeeReceiptModal from '../components/FeeReceiptModal';
import FeeInstallmentSchedule from '../components/FeeInstallmentSchedule';
import { useRazorpay } from '../hooks/useRazorpay';
import Modal from '../components/Modal';
import Segmented from '../components/Segmented';
import DataGrid from '../components/data/DataGrid';
import { IdentityCell, MoneyCell, MetricCell, StatusCell } from '../components/data/cells';
import Alert from '../components/ui/Alert';
import Progress from '../components/ui/Progress';
import Tooltip from '../components/ui/Tooltip';
import { useConfirm } from '../hooks/useConfirm';

function fmtPrice(val) {
  const n = parseFloat(val) || 0;
  return '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Referenced by the installments view but never defined here — the tab crashed
// on render for any student with an installment schedule.
function formatDate(dateStr) {
  if (!dateStr) return '—';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

function StatusBadge({ status }) {
  if (status === 'completed') return <Badge variant="ok">Fully Paid</Badge>;
  if (status === 'partial') return <Badge variant="warn">Partial</Badge>;
  return <Badge variant="bad">Pending Dues</Badge>;
}

function methodLabel(m) {
  const map = { cash: 'Cash', upi: 'UPI', bank_transfer: 'Bank Transfer', card: 'Card', razorpay: 'Razorpay', other: 'Other' };
  return map[m] || m || '—';
}

/**
 * One place decides what a cohort's fee position is. The card and the grid
 * both read from it, so a "fully paid" cohort can never show a balance in one
 * view and zero in the other.
 */
function batchFeePosition(batch) {
  const totalFee = fromPaise(toPaise(batch.total_course_price || batch.batch_price || 0));
  const rawPaid = fromPaise(toPaise(batch.paid_amount || 0));
  const paidAmount = (batch.payment_status === 'completed' && rawPaid === 0 && totalFee > 0)
    ? totalFee
    : Math.min(rawPaid, totalFee);
  const pendingAmount = Math.max(0, totalFee - paidAmount);
  const paidPct = totalFee > 0 ? Math.min(100, Math.round((paidAmount / totalFee) * 100)) : 0;
  return { totalFee, paidAmount, pendingAmount, paidPct };
}

/** Earliest unpaid installment in a schedule. Display only — no money is recalculated. */
function earliestUnpaidInstallment(installments = []) {
  const unpaid = installments.filter((i) => i.status !== 'paid');
  if (unpaid.length === 0) return null;
  return unpaid.reduce((earliest, item) => {
    if (!earliest) return item;
    const itemTime = new Date(item.due_date).getTime();
    const earliestTime = new Date(earliest.due_date).getTime();
    if (Number.isNaN(itemTime)) return earliest;
    if (Number.isNaN(earliestTime)) return item;
    return itemTime < earliestTime ? item : earliest;
  }, null);
}

/** The next due installment for a cohort, if an automated schedule exists. */
function nextInstallmentForBatch(batch, installmentBatches = []) {
  const schedule = installmentBatches.find(
    (b) => String(b.batch_id) === String(batch.batch_id)
  );
  return earliestUnpaidInstallment(schedule?.installments || []);
}

function BatchPaymentCard({
  batch,
  transactions,
  onGoToClasses,
  user,
  fetchData,
  onViewReceipt,
  defaultShowCheckout = false,
  nextInstallment = null,
}) {
  const [expanded, setExpanded] = useState(false);
  const [showCheckout, setShowCheckout] = useState(defaultShowCheckout);
  const [payAmount, setPayAmount] = useState('');
  const [quote, setQuote] = useState(null);
  const [quoteLoading, setQuoteLoading] = useState(false);
  const [quoteError, setQuoteError] = useState('');
  const { pay, paying } = useRazorpay();
  const confirm = useConfirm();
  // Set the moment the student edits the amount by hand. The 10s ledger poll
  // used to push `pendingAmount` back into the field, so typing "5000" could be
  // replaced by the full balance mid-keystroke. State, not a ref, because the
  // over-balance warning below reads it while rendering.
  const [amountTouched, setAmountTouched] = useState(false);
  const wasOpenRef = useRef(false);

  const { totalFee, paidAmount, pendingAmount, paidPct } = batchFeePosition(batch);
  const batchTxns = transactions.filter(t => t.batch_id === batch.batch_id);
  const nextDueOverdue = Boolean(
    nextInstallment
    && (nextInstallment.status === 'overdue' || nextInstallment.status === 'grace_period')
  );
  const historyId = `payment-history-${batch.batch_id}`;

  const remaining = Math.max(0, parseFloat(batch.remaining_units) || 0);
  const remainingFloored = Math.floor(remaining);
  const totalClassesFloored = Math.floor(parseFloat(batch.total_classes ?? 0));
  const grantedUnitsFloored = Math.floor(parseFloat(batch.granted_units ?? 0));

  // Pre-fill the full outstanding amount when checkout OPENS, so the student can
  // edit it down to the server minimum. It deliberately does not re-run when
  // `pendingAmount` changes underneath an open panel — that is the 10s poll
  // landing, and it used to overwrite whatever had just been typed. A balance
  // that really has moved is re-checked at submit and warned about below.
  useEffect(() => {
    const justOpened = showCheckout && !wasOpenRef.current;
    wasOpenRef.current = showCheckout;
    if (!justOpened) return;
    setAmountTouched(false);
    if (pendingAmount > 0) {
      setPayAmount(String(pendingAmount));
    }
  }, [showCheckout, pendingAmount]);

  // Debounced server quote. The browser never computes the fee/GST itself: the
  // breakdown it renders is exactly what the order endpoint will charge.
  useEffect(() => {
    if (!showCheckout || pendingAmount <= 0) return undefined;

    const amountNumber = Number(payAmount);
    if (!Number.isFinite(amountNumber) || amountNumber <= 0) {
      // Synchronous validation of the typed amount; no request is made.
      setQuote(null);
      setQuoteError('Enter an amount to see the charges.');
      setQuoteLoading(false);
      return undefined;
    }

    let cancelled = false;
    setQuoteLoading(true);
    const timer = setTimeout(async () => {
      try {
        const { data } = await api.get('/payments/quote', {
          params: { batch_id: batch.batch_id, amount: amountNumber },
        });
        if (!cancelled) {
          setQuote(data);
          setQuoteError('');
        }
      } catch (err) {
        if (!cancelled) {
          setQuote(null);
          setQuoteError(err.response?.data?.error || 'Could not calculate the payment charges.');
        }
      } finally {
        if (!cancelled) setQuoteLoading(false);
      }
    }, 350);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [payAmount, showCheckout, batch.batch_id, pendingAmount]);

  const amountNumber = Number(payAmount);
  const amountValid = Number.isFinite(amountNumber) && amountNumber > 0;
  const onlineUnavailable = quote?.online_payment_available === false;
  // The ledger polls, so a balance can fall below a typed amount while the panel
  // is open. Warn instead of letting the server silently cap it at submit.
  const overBalance = amountTouched && amountValid && amountNumber > pendingAmount + 0.005;
  const canPay = Boolean(
    quote
    && !quoteLoading
    && !quoteError
    && amountValid
    && !onlineUnavailable
  );

  // Collapsing the panel is not a dialog close, so Modal's own discard prompt
  // cannot cover it, and reopening pre-fills the full balance again. Ask first.
  const requestCloseCheckout = async () => {
    if (amountTouched && payAmount !== String(pendingAmount)) {
      const discard = await confirm({
        title: 'Discard this amount?',
        message: `You typed ${payAmount || 'an empty amount'} toward this fee. Closing the panel clears it and the next open starts at the full balance again.`,
        confirmLabel: 'Discard amount',
        cancelLabel: 'Keep editing',
        tone: 'danger',
      });
      if (!discard) return;
    }
    setAmountTouched(false);
    setShowCheckout(false);
  };

  const handlePayment = async (batchId, amountToPay) => {
    if (!quote) {
      toast.error('Wait for the charge breakdown, then try again.');
      return;
    }
    await pay({
      createOrder: async () => {
        const { data } = await api.post('/payments/create-installment-order', {
          batch_id: batchId,
          amount: amountToPay,
        });
        // The gateway sheet shows the course title the server resolved, which
        // is more specific than the local batch name.
        return { ...data, description: `Part payment for ${data.course_title || batch.batch_name}` };
      },
      verify: (response) => api.post('/payments/verify-installment', {
        razorpay_order_id: response.razorpay_order_id,
        razorpay_payment_id: response.razorpay_payment_id,
        razorpay_signature: response.razorpay_signature,
        batch_id: batchId,
      }).then(({ data }) => data),
      onVerified: () => {
        setAmountTouched(false);
        setShowCheckout(false);
        fetchData();
      },
      description: `Part payment for ${batch.batch_name}`,
      prefill: { name: user?.name || '', email: user?.email || '', contact: user?.phone || '' },
      messages: {
        verifying: 'Verifying transaction...',
        success: 'Payment verified!',
        failed: 'Payment was cancelled before it completed.',
      },
    });
  };

  return (
    <Card className="p-4 sm:p-5 space-y-4 flex flex-col justify-between hover:shadow-e-pill transition-all">
      <div className="space-y-3.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="font-semibold text-label-sm sm:text-base text-ink truncate font-display">{batch.batch_name}</h3>
            <p className="text-xs text-ink-3 font-mono mt-0.5">{batch.language} {batch.level}</p>
          </div>
          <StatusBadge status={batch.payment_status} />
        </div>

        {totalFee > 0 && (
          <div className="space-y-2 text-xs divide-y divide-hair">
            <div className="flex justify-between pt-1">
              <span className="text-ink-3">Course Fee</span>
              <span className="font-semibold text-ink font-mono tabular-nums">{fmtPrice(totalFee)}</span>
            </div>
            <div className="flex justify-between pt-2">
              <span className="text-ink-3">Paid Amount</span>
              <span className="font-semibold text-ok font-mono tabular-nums">{fmtPrice(paidAmount)}</span>
            </div>
            {pendingAmount > 0 && (
              <div className="flex justify-between pt-2">
                <span className="text-ink-3">Balance Due</span>
                <span className="font-semibold text-bad font-mono tabular-nums">{fmtPrice(pendingAmount)}</span>
              </div>
            )}
            <div className="pt-2">
              <Progress
                label={`Tuition settled for ${batch.batch_name}`}
                value={paidPct}
                current={`${paidPct}%`}
                showValue
                tone={paidPct >= 100 ? 'ok' : 'accent'}
              />
            </div>
          </div>
        )}

        {nextInstallment && pendingAmount > 0 && (
          <div
            className={`rounded-ctrl bg-inset border border-hair border-l-4 p-2.5 flex items-center justify-between gap-2 ${
              nextDueOverdue ? 'border-l-bad' : 'border-l-acc'
            }`}
          >
            <div className="min-w-0">
              <p className="text-micro font-mono uppercase tracking-wider text-ink-4">
                {nextDueOverdue
                  ? nextInstallment.status === 'grace_period'
                    ? 'Grace period — pay now'
                    : 'Installment overdue'
                  : 'Next installment due'}
              </p>
              <p className={`text-xs font-semibold mt-0.5 ${nextDueOverdue ? 'text-bad-ink' : 'text-ink'}`}>
                {formatDate(nextInstallment.due_date)}
              </p>
            </div>
            <span className="text-xs font-semibold font-mono tabular-nums text-ink shrink-0">
              {fmtPrice(nextInstallment.amount)}
            </span>
          </div>
        )}

        {/* This was labelled "Class Attendance" but the fields are
            granted_units / total_classes — how many sessions the student's
            payment has UNLOCKED, not how many they attended. It also never showed
            remaining_units, so a student who had 8 of 10 unlocked could not tell
            how many were left. */}
        <div className="pt-2.5 border-t border-hair space-y-1.5 font-mono">
          <div className="text-xs text-ink-3 flex justify-between items-center">
            <span>Classes Unlocked:</span>
            <span className="font-semibold text-ink tabular-nums">
              {Math.min(grantedUnitsFloored, totalClassesFloored)} / {totalClassesFloored} sessions
            </span>
          </div>
          <div className="text-xs text-ink-3 flex justify-between items-center">
            <span>Sessions Remaining:</span>
            <span
              className={`font-semibold tabular-nums ${remainingFloored > 0 ? 'text-acc-ink' : 'text-ink-4'}`}
            >
              {remainingFloored}
            </span>
          </div>
        </div>

        {batchTxns.length > 0 && (
          <div className="space-y-2">
            <button
              type="button"
              onClick={() => setExpanded(v => !v)}
              aria-expanded={expanded}
              aria-controls={historyId}
              className="inline-flex min-h-10 items-center rounded-ctrl px-1.5 text-xs font-semibold text-acc hover:underline cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
            >
              {expanded ? 'Hide payment history' : `View ${batchTxns.length} payment record${batchTxns.length === 1 ? '' : 's'}`}
            </button>

            {expanded && (
              <div id={historyId} className="mt-2 space-y-1.5">
                {batchTxns.map(txn => (
                  <div key={txn.id} className="p-2.5 rounded-ctrl bg-inset border border-hair text-xs space-y-0.5">
                    <div className="flex justify-between font-semibold font-mono">
                      <span className="text-ink">{fmtPrice(txn.amount)}</span>
                      <span className="text-ink-3 text-micro">{methodLabel(txn.payment_method)}</span>
                    </div>
                    <div className="flex items-center justify-between pt-1 gap-2">
                      <p className="text-micro text-ink-4 font-mono">{new Date(txn.created_at).toLocaleDateString('en-IN')}</p>
                      <button
                        type="button"
                        onClick={() => onViewReceipt(txn.id)}
                        aria-label={`View or download receipt for ${fmtPrice(txn.amount)} paid on ${formatDate(txn.created_at)} for ${batch.batch_name}`}
                        className="inline-flex min-h-10 items-center rounded-ctrl px-2 text-micro font-bold text-acc hover:bg-tile hover:underline cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc active:translate-y-0"
                      >
                        Receipt
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="pt-2">
        {pendingAmount > 0 ? (
          <div>
            {!showCheckout ? (
              <Button
                size="md"
                className="w-full"
                aria-label={`Pay ${fmtPrice(pendingAmount)} outstanding for ${batch.batch_name}`}
                onClick={() => setShowCheckout(true)}
              >
                Pay dues · {fmtPrice(pendingAmount)} outstanding
              </Button>
            ) : (
              <div className="p-3.5 rounded-card bg-inset border border-hair border-l-4 border-l-acc space-y-3">
                <div className="flex justify-between items-center text-xs">
                  <span className="font-bold text-acc-ink">Part Payment</span>
                  <button
                    type="button"
                    onClick={requestCloseCheckout}
                    aria-label="Close part payment"
                    className="w-10 h-10 grid place-items-center rounded-ctrl text-ink-3 hover:text-ink hover:bg-tile cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc active:translate-y-0"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                </div>

                <div>
                  <label htmlFor={`pay-amount-${batch.batch_id}`} className="block text-micro font-semibold uppercase tracking-wider text-ink-3 mb-1">
                    Amount toward course fee (₹)
                  </label>
                  <div className="relative">
                    <span className="absolute left-3 top-1/2 -translate-y-1/2 text-xs text-ink-4">₹</span>
                    <input
                      id={`pay-amount-${batch.batch_id}`}
                      type="number"
                      inputMode="decimal"
                      min={quote?.min_amount ?? 0.01}
                      max={pendingAmount}
                      step="0.01"
                      value={payAmount}
                      onChange={(e) => {
                        setPayAmount(e.target.value);
                        setAmountTouched(true);
                      }}
                      className="w-full h-11 pl-7 pr-3 text-sm font-mono tabular-nums rounded-ctrl bg-card border border-hair text-ink focus:outline-none focus:border-acc focus-visible:ring-2 focus-visible:ring-acc/30"
                    />
                  </div>
                  <div className="flex items-center justify-between mt-1 gap-2 text-micro text-ink-3 font-mono">
                    <span>Outstanding {fmtPrice(pendingAmount)}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setPayAmount(String(pendingAmount));
                        setAmountTouched(false);
                      }}
                      aria-label={`Use the full outstanding amount of ${fmtPrice(pendingAmount)} for ${batch.batch_name}`}
                      className="inline-flex min-h-10 items-center rounded-ctrl px-1.5 font-semibold text-acc hover:bg-tile hover:underline cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc active:translate-y-0"
                    >
                      Use full dues
                    </button>
                  </div>
                  {overBalance && (
                    <Alert
                      tone="warn"
                      className="mt-1.5"
                      title={`${fmtPrice(pendingAmount)} is all that is outstanding here.`}
                    >
                      Paying more than the balance still only settles {fmtPrice(pendingAmount)} toward
                      your fee — the gateway will cap the charge.
                    </Alert>
                  )}
                  {quote && amountValid && Math.abs(Number(quote.base_amount) - amountNumber) > 0.005 && (
                    <p className="mt-1 text-micro text-warn-ink leading-snug">
                      Capped to {fmtPrice(quote.base_amount)} — you cannot pay more than the outstanding balance.
                    </p>
                  )}
                </div>

                {quoteLoading && (
                  <p className="text-micro text-ink-3 font-mono">Calculating charges…</p>
                )}

                {!quoteLoading && quote && (
                  <div className="p-2.5 rounded-ctrl bg-card border border-hair space-y-1.5 text-micro">
                    <div className="flex justify-between text-ink-2">
                      <span>Amount toward fee</span>
                      <span className="font-mono tabular-nums">{fmtPrice(quote.base_amount)}</span>
                    </div>
                    <div className="flex justify-between text-ink-3">
                      <span>Convenience fee ({quote.charge_rate_percent}%)</span>
                      <span className="font-mono tabular-nums">{fmtPrice(quote.convenience_fee)}</span>
                    </div>
                    <div className="flex justify-between text-ink-3">
                      <span>GST on fee ({quote.gst_percent}%)</span>
                      <span className="font-mono tabular-nums">{fmtPrice(quote.gst_on_fee)}</span>
                    </div>
                    <div className="flex justify-between pt-1.5 border-t border-hair text-xs font-bold text-ink">
                      <span>Total payable</span>
                      <span className="font-mono tabular-nums">{fmtPrice(quote.total_payable)}</span>
                    </div>
                  </div>
                )}

                {quoteError && (
                  <p className="text-micro text-bad leading-snug">{quoteError}</p>
                )}

                {onlineUnavailable && (
                  <div className="p-2.5 rounded-ctrl bg-inset border border-hair border-l-4 border-l-warn text-micro text-ink-2 leading-snug">
                    Online payment is unavailable right now. The breakdown above is what would be charged —
                    please pay at the office; an administrator can record this part payment against your ledger.
                  </div>
                )}

                <Button
                  size="md"
                  className="w-full"
                  disabled={!canPay || paying}
                  loading={paying}
                  aria-label={quote ? `Pay ${fmtPrice(quote.total_payable)} online for ${batch.batch_name}` : 'Checking payment charges'}
                  onClick={() => handlePayment(batch.batch_id, quote.base_amount)}
                >
                  {paying
                    ? 'Connecting Gateway...'
                    : onlineUnavailable
                    ? 'Online payment unavailable'
                    : quote
                    ? `Pay ${fmtPrice(quote.total_payable)} online`
                    : 'Checking charges...'}
                </Button>
                <p className="text-micro text-ink-4 leading-snug">
                  Only the amount toward the course fee reduces your dues. Convenience fee and GST are payment charges.
                </p>
              </div>
            )}
          </div>
        ) : (
          <Button size="md" variant="secondary" className="w-full" onClick={onGoToClasses}>
            Go to Classroom →
          </Button>
        )}
      </div>
    </Card>
  );
}

export default function StudentPaymentsPage() {
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const [data, setData] = useState({ batches: [], transactions: [] });
  const [installmentBatches, setInstallmentBatches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [selectedReceiptPaymentId, setSelectedReceiptPaymentId] = useState(null);
  const [viewMode, setViewMode] = useState('overview'); // 'overview' | 'installments'
  // Row click opens the existing fee card in a modal; `checkout` is true when
  // the student arrived through the grid's Pay button, so they land on the
  // payment options rather than the summary they just read.
  const [detailBatchId, setDetailBatchId] = useState(null);
  const [detailCheckout, setDetailCheckout] = useState(false);

  /** Pure loader — fetches both historical ledgers and automated installment schedules */
  const loadPayments = async (userId) => {
    const [histRes, instRes] = await Promise.allSettled([
      api.get(`/batches/student/${userId}/payment-history`),
      api.get('/payments/installments/my-schedule'),
    ]);

    // Both ledgers failing is a load failure, not "no enrolments": surface it
    // so the page can show an error empty state with a retry instead of an
    // empty-looking account.
    if (histRes.status === 'rejected' && instRes.status === 'rejected') {
      throw new Error('Payment ledger unavailable');
    }

    return {
      history: histRes.status === 'fulfilled'
        ? histRes.value?.data || { batches: [], transactions: [] }
        : { batches: [], transactions: [] },
      installments: instRes.status === 'fulfilled' ? instRes.value?.data?.batches || [] : [],
    };
  };

  const fetchData = async () => {
    if (!user?.id) return;
    setLoading(true);
    try {
      const res = await loadPayments(user.id);
      setData(res.history);
      setInstallmentBatches(res.installments);
      setLoadError(false);
    } catch {
      setLoadError(true);
      toast.error('Failed to load payments');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!user?.id) return undefined;
    let cancelled = false;
    loadPayments(user.id)
      .then((payload) => {
        if (!cancelled) {
          setData(payload.history);
          setInstallmentBatches(payload.installments);
          setLoadError(false);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setLoadError(true);
          toast.error('Failed to load payments');
        }
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [user?.id]);

  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto">
          <SkeletonDashboard />
        </div>
      </DashboardLayout>
    );
  }

  const { batches = [], transactions = [] } = data || {};
  const totalPaid = fromPaise(batches.reduce((s, b) => s + toPaise(b.paid_amount || 0), 0));
  const totalDue = fromPaise(batches.reduce((s, b) => s + toPaise(b.pending_amount || 0), 0));
  const fullyPaid = batches.filter(b => b.payment_status === 'completed').length;
  const todayIso = new Date().toISOString().slice(0, 10);
  const isGraceItem = (item) => {
    if (!item || item.status === 'paid' || item.status === 'overdue' || item.status === 'waived') return false;
    if (item.status === 'grace_period') return true;
    const dueIso = item.due_date ? String(item.due_date).slice(0, 10) : '';
    const rem = item.grace_days_remaining ?? item.days_remaining;
    return Boolean(dueIso && dueIso < todayIso && rem !== undefined && Number(rem) >= 0);
  };
  const anyLocked = installmentBatches.some(b => b.is_locked || b.is_locked_due_to_grace || b.access_status === 'locked');
  const anyGrace = installmentBatches.some(b => b.active_grace_installments > 0 || (b.installments || []).some(isGraceItem));
  const nextDueInstallment = earliestUnpaidInstallment(
    installmentBatches.flatMap((schedule) => schedule?.installments || [])
  );

  const batchStatusMeta = (batch) => {
    if (batch.access_status === 'locked') return { label: 'Locked on dues', toneName: 'warn' };
    if (batch.payment_status === 'completed') return { label: 'Fully paid', toneName: 'ok' };
    if (batch.payment_status === 'partial') return { label: 'Partial', toneName: 'warn' };
    return { label: 'Pending dues', toneName: 'warn' };
  };

  const batchCredits = (batch) => {
    const remaining = Math.max(0, Math.floor(parseFloat(batch.remaining_units) || 0));
    const total = Math.max(0, Math.floor(parseFloat(batch.total_classes ?? 0)));
    return { remaining, total };
  };

  const openBatchDetail = (batch, checkout = false) => {
    setDetailBatchId(batch.batch_id);
    setDetailCheckout(Boolean(checkout));
  };
  const closeBatchDetail = () => {
    setDetailBatchId(null);
    setDetailCheckout(false);
  };

  const detailBatch = detailBatchId === null
    ? null
    : batches.find(b => String(b.batch_id) === String(detailBatchId)) || null;

  // No useMemo: this page returns early above, so a hook here would change the
  // hook order between the loading and loaded renders (React error #310).
  const feeColumns = [
    {
      key: 'batch',
      header: 'Batch',
      render: (b) => (
        <IdentityCell
          name={b.batch_name || 'Cohort'}
          secondary={[b.course_title, b.language, b.level].filter(Boolean).join(' · ') || 'Course enrolment'}
          seed={b.batch_id}
        />
      ),
    },
    {
      key: 'paid',
      header: 'Paid',
      width: 120,
      render: (b) => <MoneyCell value={batchFeePosition(b).paidAmount} />,
    },
    {
      key: 'due',
      header: 'Due',
      width: 150,
      render: (b) => {
        const pos = batchFeePosition(b);
        const next = nextInstallmentForBatch(b, installmentBatches);
        const overdue = Boolean(
          next && (next.status === 'overdue' || next.status === 'grace_period')
        );
        return (
          <div className="min-w-0">
            <MoneyCell value={pos.pendingAmount} outstanding={pos.pendingAmount > 0} />
            {next && pos.pendingAmount > 0 && (
              <Tooltip
                side="bottom"
                label={`${overdue ? 'Overdue' : 'Due'} ${formatDate(next.due_date)} · ${fmtPrice(next.amount)}`}
              >
                <p className={`text-micro mt-0.5 max-w-full truncate ${overdue ? 'text-bad-ink' : 'text-ink-4'}`}>
                  {overdue ? 'Overdue' : 'Due'} {formatDate(next.due_date)}
                </p>
              </Tooltip>
            )}
          </div>
        );
      },
    },
    {
      key: 'settled',
      header: 'Credits / Settled',
      width: 170,
      render: (b) => {
        const pos = batchFeePosition(b);
        const credits = batchCredits(b);
        return (
          <MetricCell
            value={pos.paidPct}
            unit="%"
            percent={true}
            bar
            toneName={pos.paidPct >= 100 ? 'ok' : 'warn'}
            hint={`${credits.remaining} of ${credits.total} sessions left`}
          />
        );
      },
    },
    {
      key: 'status',
      header: 'Status',
      width: 140,
      render: (b) => {
        const status = batchStatusMeta(b);
        return <StatusCell label={status.label} toneName={status.toneName} />;
      },
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      width: 220,
      render: (b) => {
        const pos = batchFeePosition(b);
        const latestTxn = transactions.find(t => t.batch_id === b.batch_id);
        return (
          <div className="inline-flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
            {pos.pendingAmount > 0 && (
              <Button
                size="xs"
                variant="primary"
                aria-label={`Pay ${fmtPrice(pos.pendingAmount)} outstanding for ${b.batch_name} — opens payment options`}
                onClick={() => openBatchDetail(b, true)}
              >
                Pay {fmtPrice(pos.pendingAmount)}
              </Button>
            )}
            {latestTxn && (
              <Button
                size="xs"
                variant="secondary"
                aria-label={`View or download the latest receipt for ${b.batch_name}, ${fmtPrice(latestTxn.amount)} paid on ${formatDate(latestTxn.created_at)}`}
                onClick={() => setSelectedReceiptPaymentId(latestTxn.id)}
              >
                Receipt
              </Button>
            )}
            {pos.pendingAmount <= 0 && !latestTxn && (
              <Button
                size="xs"
                variant="secondary"
                aria-label={`View fee details for ${b.batch_name}`}
                onClick={() => openBatchDetail(b)}
              >
                Details
              </Button>
            )}
          </div>
        );
      },
    },
  ];

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Urgent Lockout Alert Header */}
        {anyLocked && (
          <div className="p-4 rounded-inner bg-inset border border-hair border-l-4 border-l-bad flex items-start gap-3.5 text-ink">
            <ShieldAlert className="w-6 h-6 text-bad mt-0.5 shrink-0" aria-hidden="true" />
            <div className="flex-1">
              <h2 className="text-label-sm sm:text-base font-bold text-bad-ink">Classroom Access Suspended</h2>
              <p className="text-xs text-ink-2 mt-1">
                One or more installment payments are past due date and grace period. Access to live classes, recordings, and discussion boards is temporarily locked.
                Clear the pending installment below to instantly restore full access.
              </p>
              <div className="mt-2.5">
                <button
                  type="button"
                  onClick={() => setViewMode('installments')}
                  className="inline-flex min-h-10 w-full items-center justify-center gap-2 rounded-full bg-acc px-4 py-2.5 text-center text-sm font-semibold leading-snug text-on-acc shadow-e-pill transition-all duration-200 ease-soft hover:bg-acc-ink hover:-translate-y-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc active:translate-y-0 cursor-pointer whitespace-normal"
                >
                  View Due Installments & Unlock Now →
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Billing & Tuition</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">Fee Receipts & Ledgers</h1>
            <p className="text-body-sm text-ink-3 mt-1">Track tuition payments, automated installment schedules, and grace periods</p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <Segmented
              ariaLabel="Switch fee view"
              size="sm"
              className="max-sm:w-full max-sm:[&>button]:min-h-10"
              value={viewMode}
              onChange={setViewMode}
              options={[
                { value: 'overview', label: 'Payment Summary' },
                {
                  value: 'installments',
                  label: 'Installment Schedules',
                  dot: anyLocked ? 'warn' : anyGrace ? 'info' : undefined,
                },
              ]}
            />
            <Button size="md" variant="secondary" className="px-3" onClick={fetchData}>
              Refresh
            </Button>
          </div>
        </div>

        {/* Stats Row — C01 sliced band */}
        {batches.length > 0 && (
          <StatBand
            className="max-sm:grid-cols-1"
            stats={[
              { label: 'Total Paid', value: fmtPrice(totalPaid), tone: 'text-ok' },
              {
                label: 'Outstanding Due',
                value: totalDue > 0 ? fmtPrice(totalDue) : '₹0.00',
                tone: totalDue > 0 ? 'text-bad' : 'text-ink',
                sub: totalDue > 0 && nextDueInstallment
                  ? `Next ${fmtPrice(nextDueInstallment.amount)} · ${formatDate(nextDueInstallment.due_date)}`
                  : undefined,
              },
              { label: 'Paid Cohorts', value: `${fullyPaid} / ${batches.length}` },
              { label: 'Grace Status', value: anyLocked ? 'Locked' : anyGrace ? 'Grace Active' : 'Healthy', tone: anyLocked ? 'text-bad' : anyGrace ? 'text-warn' : 'text-ok' },
            ]}
          />
        )}

        {/* View Mode Switching */}
        {viewMode === 'installments' ? (
          <div className="space-y-6">
            {installmentBatches.length === 0 ? (
              <Card>
                <EmptyState
                  icon={CreditCardIcon}
                  title={loadError ? 'Could not load installment schedules' : 'No structured installment plans'}
                  helper={loadError
                    ? 'The installment ledger did not load. Check your connection, then try again.'
                    : 'Your enrollments do not have multi-part installment schedules configured. You can use standard payments under Payment Summary.'}
                  action={loadError
                    ? <Button size="md" onClick={fetchData}>Try again</Button>
                    : <Button size="md" onClick={() => setViewMode('overview')}>Go to Overview</Button>}
                />
              </Card>
            ) : (
              installmentBatches.map(b => (
                <Card key={b.batch_id} className="p-5 space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-3 border-b border-hair">
                    <div>
                      <h3 className="text-h5 font-bold text-ink">{b.batch_name}</h3>
                      <p className="text-xs text-ink-3">{b.course_title} • Enrolled {formatDate(b.enrolled_at)}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Badge variant={(b.is_locked || b.is_locked_due_to_grace || b.access_status === 'locked') ? 'bad' : 'ok'}>
                        {(b.is_locked || b.is_locked_due_to_grace || b.access_status === 'locked') ? 'Access Suspended' : 'Classroom Active'}
                      </Badge>
                    </div>
                  </div>

                  <FeeInstallmentSchedule
                    batch={b}
                    installments={b.installments || []}
                    onPaymentSuccess={fetchData}
                    onRefresh={fetchData}
                    isStudentView={true}
                    isAdmin={false}
                  />
                </Card>
              ))
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {/* Fee position — one row per cohort, the card story on row click */}
            {batches.length === 0 ? (
              <Card>
                <EmptyState
                  icon={CreditCardIcon}
                  title={loadError ? 'Could not load your fee position' : 'No active enrollments'}
                  helper={loadError
                    ? 'The payment ledger did not load. Check your connection, then try again.'
                    : 'Enroll in a course to see fee receipts, dues, and installment schedules here.'}
                  action={loadError
                    ? <Button size="md" onClick={fetchData}>Try again</Button>
                    : <Button size="md" onClick={() => navigate('/dashboard/courses')}>Browse Catalog</Button>}
                />
              </Card>
            ) : (
              <DataGrid
                ariaLabel="Fee position by cohort"
                columns={feeColumns}
                rows={batches}
                rowKey="batch_id"
                onRowClick={(b) => openBatchDetail(b)}
                mobilePrimary={(b) => {
                  const status = batchStatusMeta(b);
                  return (
                    <div className="flex items-center justify-between gap-3">
                      <IdentityCell
                        name={b.batch_name || 'Cohort'}
                        secondary={[b.course_title, b.language, b.level].filter(Boolean).join(' · ') || 'Course enrolment'}
                        seed={b.batch_id}
                      />
                      <StatusCell label={status.label} toneName={status.toneName} />
                    </div>
                  );
                }}
                mobileMeta={(b) => {
                  const pos = batchFeePosition(b);
                  const next = nextInstallmentForBatch(b, installmentBatches);
                  const overdue = Boolean(
                    next && (next.status === 'overdue' || next.status === 'grace_period')
                  );
                  return (
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <p className="text-micro font-mono uppercase tracking-wider text-ink-4 mb-1">Paid</p>
                        <MoneyCell value={pos.paidAmount} />
                      </div>
                      <div>
                        <p className="text-micro font-mono uppercase tracking-wider text-ink-4 mb-1">Due</p>
                        <MoneyCell value={pos.pendingAmount} outstanding={pos.pendingAmount > 0} />
                      </div>
                      {next && pos.pendingAmount > 0 && (
                        <p className={`col-span-2 text-micro ${overdue ? 'text-bad-ink' : 'text-ink-3'}`}>
                          {overdue ? 'Overdue' : 'Next installment'} {fmtPrice(next.amount)} · {formatDate(next.due_date)}
                        </p>
                      )}
                      <p className="col-span-2 text-micro text-ink-4">
                        Tap for receipts and payment options
                      </p>
                    </div>
                  );
                }}
                empty={
                  <EmptyState
                    icon={CreditCardIcon}
                    title="No fee records"
                    helper="No cohort fee positions are available for this account."
                  />
                }
              />
            )}
          </div>
        )}

        {/* Row click → the existing fee card, with pay, ledger and receipts intact */}
        {detailBatch && (
          <Modal
            open={true}
            onClose={closeBatchDetail}
            title={detailBatch.batch_name || 'Fee position'}
            subtitle={[detailBatch.course_title, detailBatch.language, detailBatch.level].filter(Boolean).join(' · ')}
            size="lg"
          >
            <BatchPaymentCard
              key={detailBatch.batch_id}
              batch={detailBatch}
              transactions={transactions}
              onGoToClasses={() => navigate('/dashboard/classes')}
              user={user}
              fetchData={fetchData}
              onViewReceipt={setSelectedReceiptPaymentId}
              defaultShowCheckout={detailCheckout}
              nextInstallment={nextInstallmentForBatch(detailBatch, installmentBatches)}
            />
          </Modal>
        )}

        {/* GST Fee Receipt Modal (Polish 3) */}
        {selectedReceiptPaymentId && (
          <FeeReceiptModal
            paymentId={selectedReceiptPaymentId}
            onClose={() => setSelectedReceiptPaymentId(null)}
          />
        )}
      </div>
    </DashboardLayout>
  );
}
