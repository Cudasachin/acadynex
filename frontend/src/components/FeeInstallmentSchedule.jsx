import React, { useState, useEffect } from 'react';
import toast from 'react-hot-toast';
import { Settings, AlertTriangle, ShieldAlert } from 'lucide-react';
import Button from './Button';
import Badge from './Badge';
import Card from './Card';
import Input from './Input';
import Select from './ui/Select';
import api from '../services/api';
import { useRazorpay } from '../hooks/useRazorpay';

function fmtPrice(val) {
  const n = parseFloat(val) || 0;
  return '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDate(dateStr) {
  if (!dateStr) return '—';
  try {
    const d = new Date(dateStr);
    return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  } catch {
    return dateStr;
  }
}

export default function FeeInstallmentSchedule({
  batch,
  installments = [],
  onPaymentSuccess,
  isStudentView = true,
  isAdmin = false,
  onRefresh,
}) {
  const [payingId, setPayingId] = useState(null);
  const [showScheduleBuilder, setShowScheduleBuilder] = useState(false);
  const defaultParts = Math.max(2, Number(batch?.locked_payment_months || batch?.batch_payment_months || 2));
  const [builderConfig, setBuilderConfig] = useState({
    parts: defaultParts,
    totalAmount: batch?.total_course_price || batch?.price || 0,
    gracePeriodDays: 5,
    firstDueDate: new Date().toISOString().slice(0, 10),
  });
  const [submittingSchedule, setSubmittingSchedule] = useState(false);
  // `payingId` keys the per-row spinner; the hook's own `paying` would be
  // page-wide, so this row identity stays with the component.
  const { pay } = useRazorpay();
  // Server-computed charge breakdown per unpaid installment. The amount shown
  // on the button is the TOTAL the gateway will charge, not just the fee
  // principal, so a student is never surprised inside the Razorpay sheet.
  const [quotes, setQuotes] = useState({});

  useEffect(() => {
    if (!isStudentView || !batch?.batch_id) return undefined;
    const unpaid = installments.filter(
      (i) => i.id && i.status !== 'paid' && parseFloat(i.amount) > 0
    );
    if (unpaid.length === 0) return undefined;

    let cancelled = false;
    Promise.all(unpaid.map(async (item) => {
      try {
        const { data } = await api.get('/payments/quote', {
          params: { batch_id: batch.batch_id, amount: Number(item.amount) },
        });
        return { id: item.id, quote: data };
      } catch {
        // The schedule can be stale (e.g. outstanding is lower than the
        // installment). The pay button stays on the principal and the server
        // refuses the order with a clear message.
        return null;
      }
    })).then((rows) => {
      if (cancelled) return;
      const next = {};
      rows.filter(Boolean).forEach((row) => { next[row.id] = row.quote; });
      setQuotes(next);
    });

    return () => { cancelled = true; };
  }, [isStudentView, batch?.batch_id, installments]);

  const isLocked = Boolean(batch?.access_status === 'locked' || batch?.is_locked || batch?.is_locked_due_to_grace);
  const todayIso = new Date().toISOString().slice(0, 10);
  const isGraceItem = (item) => {
    if (!item || item.status === 'paid' || item.status === 'overdue' || item.status === 'waived') return false;
    if (item.status === 'grace_period') return true;
    const dueIso = item.due_date ? String(item.due_date).slice(0, 10) : '';
    const remDays = item.grace_days_remaining ?? item.days_remaining;
    return Boolean(dueIso && dueIso < todayIso && remDays !== undefined && Number(remDays) >= 0);
  };
  const graceInstallment = installments.find(isGraceItem);

  const handlePayInstallment = async (installment) => {
    setPayingId(installment.id);
    try {
      await pay({
        createOrder: async () => {
          const { data } = await api.post(`/payments/installments/${installment.id}/create-order`);
          return {
            ...data,
            description: `Installment #${data.installment_number ?? installment.installment_number} for ${data.course_title || batch?.batch_name}`,
          };
        },
        verify: (response) => api.post(`/payments/installments/${installment.id}/verify-payment`, {
          razorpay_order_id: response.razorpay_order_id,
          razorpay_payment_id: response.razorpay_payment_id,
          razorpay_signature: response.razorpay_signature,
        }).then(({ data }) => data),
        onVerified: (result) => {
          onPaymentSuccess?.(result);
          onRefresh?.();
        },
        merchant: 'Acadynex',
        prefill: {
          name: batch?.student_name || '',
          email: batch?.student_email || '',
        },
        messages: {
          verifying: 'Verifying transaction & unlocking classroom...',
          // Access unlock is the outcome a student cares about, so the server's
          // answer decides the wording instead of a fixed string.
          success: (r) => ((r?.unlocked || r?.access_unlocked)
            ? 'Payment confirmed! Classroom access unlocked instantly 🟢'
            : 'Payment recorded successfully!'),
          failed: 'Payment was cancelled before it completed.',
        },
      });
    } finally {
      setPayingId(null);
    }
  };

  const handleGenerateSchedule = async (e) => {
    e.preventDefault();
    if (!batch?.batch_id || !batch?.student_id) return;
    setSubmittingSchedule(true);

    const parts = Math.max(1, parseInt(builderConfig.parts, 10) || 1);
    const total = parseFloat(builderConfig.totalAmount) || 0;
    const grace = parseInt(builderConfig.gracePeriodDays, 10) || 5;
    const startDate = new Date(`${builderConfig.firstDueDate}T00:00:00Z`);
    const maxEndIso = batch?.batch_end_date ? String(batch.batch_end_date).slice(0, 10) : null;

    // Integer floor + +₹1 on early installments (matching splitBatchRupeeInstallments on backend)
    const totalRupees = Math.round(total);
    const baseRupees = Math.floor(totalRupees / parts);
    const remRupees = totalRupees - baseRupees * parts;
    const items = [];

    for (let i = 1; i <= parts; i++) {
      const amt = baseRupees + (i - 1 < remRupees ? 1 : 0);
      const y = startDate.getUTCFullYear();
      const m = startDate.getUTCMonth() + (i - 1);
      const d = startDate.getUTCDate();
      const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
      let dueIso = new Date(Date.UTC(y, m, Math.min(d, lastDay))).toISOString().slice(0, 10);
      if (maxEndIso && dueIso > maxEndIso) {
        toast.error(`Installment #${i} (${dueIso}) exceeds batch end date (${maxEndIso}). Reduce EMIs or adjust date.`);
        setSubmittingSchedule(false);
        return;
      }

      items.push({
        installment_number: i,
        amount: amt,
        due_date: dueIso,
        grace_period_days: grace,
        notes: `Installment ${i} of ${parts}`,
      });
    }

    try {
      await api.post(`/payments/batches/${batch.batch_id}/students/${batch.student_id}/installments`, {
        installments: items,
      });
      toast.success(`Generated ${parts}-part installment schedule`);
      setShowScheduleBuilder(false);
      if (onRefresh) onRefresh();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to save installment schedule');
    } finally {
      setSubmittingSchedule(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Lockout Warning Banner */}
      {isLocked && (
        <div className="p-4 rounded-inner bg-bad/10 border border-bad/30 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-bad-ink dark:text-bad">
          <div className="flex items-start gap-3">
            <ShieldAlert className="w-6 h-6 text-bad mt-0.5 shrink-0" />
            <div>
              <h4 className="font-semibold text-label-sm sm:text-base leading-tight">Classroom Access Locked</h4>
              <p className="text-xs text-bad/90 dark:text-bad mt-1">
                Installment payment is past due date and grace period. Live classes, recordings, and batch chat are temporarily locked.
                Clearing dues unlocks immediate access.
              </p>
            </div>
          </div>
          {installments.some(i => i.status === 'overdue' || i.status === 'grace_period' || i.status === 'pending') && (
            <div className="w-full sm:w-auto text-right">
              <span className="text-xs font-semibold uppercase tracking-wider block sm:inline mr-2 text-bad-ink dark:text-bad">
                Action Required
              </span>
            </div>
          )}
        </div>
      )}

      {/* Grace Period Alert */}
      {!isLocked && graceInstallment && (
        <div className="p-3.5 rounded-inner bg-warn/10 border border-warn/30 flex items-center justify-between gap-3 text-warn-ink dark:text-warn">
          <div className="flex items-center gap-2.5">
            <span className="text-xl">⏳</span>
            <div>
              <h4 className="font-semibold text-fine sm:text-sm">Grace Period Active</h4>
              <p className="text-micro sm:text-xs opacity-90">
                Installment #{graceInstallment.installment_number} due date has passed. Please complete payment within {graceInstallment.grace_days_remaining ?? graceInstallment.days_remaining ?? 0} days to prevent automated classroom lockout.
              </p>
            </div>
          </div>
          <Badge variant="warn" size="xs">
            {graceInstallment.grace_days_remaining ?? graceInstallment.days_remaining ?? 0}d Left
          </Badge>
        </div>
      )}

      {/* Schedule Header */}
      <div className="flex items-center justify-between">
        <div>
          <h3 className="text-label-sm sm:text-base font-semibold text-ink flex items-center gap-2">
            <span>Installment Schedule</span>
            <span className="text-xs font-normal text-ink-3">
              ({installments.length > 0 ? `${installments.filter(i => i.status === 'paid').length}/${installments.length} Paid` : 'No custom plan'})
            </span>
          </h3>
          <p className="text-xs text-ink-3 mt-0.5">
            Automated grace period & instant classroom access upon payment
          </p>
        </div>

        {isAdmin && (
          <Button
            size="xs"
            variant="outline"
            onClick={() => setShowScheduleBuilder(!showScheduleBuilder)}
            className="flex items-center gap-1.5"
          >
            {showScheduleBuilder ? 'Cancel' : <><Settings className="w-3.5 h-3.5" /> Configure Plan</>}
          </Button>
        )}
      </div>

      {/* Admin Plan Builder Modal/Drawer */}
      {isAdmin && showScheduleBuilder && (
        <div className="p-4 rounded-inner bg-ink/5 border border-hair space-y-3">
          <h4 className="text-fine font-semibold text-ink uppercase tracking-wider">
            Generate Multi-Part Installment Plan
          </h4>
          <form onSubmit={handleGenerateSchedule} className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
            <Input
              label="Total Fee (₹)"
              type="number"
              min="0"
              step="1"
              size="sm"
              value={builderConfig.totalAmount}
              onChange={(e) => setBuilderConfig({ ...builderConfig, totalAmount: e.target.value })}
              required
            />

            <Select
              label="No. of Installments"
              size="sm"
              value={builderConfig.parts}
              onChange={(e) => setBuilderConfig({ ...builderConfig, parts: e.target.value })}
            >
              <option value="2">2 Installments</option>
              <option value="3">3 Installments</option>
              <option value="4">4 Installments</option>
              <option value="6">6 Installments</option>
            </Select>

            <Input
              label="Grace Period (Days)"
              type="number"
              min="1"
              max="30"
              size="sm"
              value={builderConfig.gracePeriodDays}
              onChange={(e) => setBuilderConfig({ ...builderConfig, gracePeriodDays: e.target.value })}
              required
            />

            <Input
              label="First Due Date"
              type="date"
              size="sm"
              value={builderConfig.firstDueDate}
              onChange={(e) => setBuilderConfig({ ...builderConfig, firstDueDate: e.target.value })}
              required
            />

            <div className="sm:col-span-2 md:col-span-4 flex justify-end gap-2 pt-1">
              <Button size="xs" variant="ghost" onClick={() => setShowScheduleBuilder(false)}>
                Cancel
              </Button>
              <Button size="xs" type="submit" loading={submittingSchedule}>
                Apply Schedule
              </Button>
            </div>
          </form>
        </div>
      )}

      {/* Installment Steps / Cards */}
      {installments.length === 0 ? (
        <div className="p-4 text-center text-xs text-ink-3 border border-dashed border-hair rounded-inner">
          No structured installment schedule configured yet. Standard full payment applies.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
          {installments.map((item, idx) => {
            const isPaid = item.status === 'paid';
            const isPartial = item.status === 'partial';
            const isOverdue = item.status === 'overdue';
            const isGrace = isGraceItem(item);
            const remAmount = isPartial
              ? Math.max(0, Number(item.remaining_amount ?? (Number(item.amount) - Number(item.paid_amount || 0))))
              : Number(item.amount);
            const quote = quotes[item.id];
            const onlineUnavailable = quote?.online_payment_available === false;

            return (
              <div
                key={item.id || idx}
                className={`p-3.5 rounded-inner border transition-all ${
                  isOverdue
                    ? 'bg-bad/[0.04] border-bad/40 shadow-e-card'
                    : isGrace
                    ? 'bg-warn/[0.04] border-warn/40'
                    : isPaid
                    ? 'bg-ok/[0.03] border-ok/20'
                    : 'bg-card border-hair'
                }`}
              >
                <div className="flex items-center justify-between gap-2 mb-2">
                  <span className="text-xs font-semibold text-ink">
                    Installment #{item.installment_number || idx + 1}
                  </span>
                  {isPaid ? (
                    <Badge variant="ok" size="xs">Paid</Badge>
                  ) : isOverdue ? (
                    <Badge variant="bad" size="xs">Overdue</Badge>
                  ) : isGrace ? (
                    <Badge variant="warn" size="xs">Grace Period</Badge>
                  ) : isPartial ? (
                    <Badge variant="warn" size="xs">Partially Paid</Badge>
                  ) : (
                    <Badge variant="neutral" size="xs">Upcoming</Badge>
                  )}
                </div>

                <div className="space-y-1 text-xs">
                  <div className="flex justify-between text-ink-2">
                    <span>Amount:</span>
                    <span className="font-semibold text-ink text-sm">{fmtPrice(item.amount)}</span>
                  </div>
                  {isPartial && (
                    <div className="flex justify-between text-warn-ink text-micro font-mono">
                      <span>Paid / Balance Due:</span>
                      <span>{fmtPrice(item.paid_amount)} / {fmtPrice(remAmount)}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-ink-3 text-micro">
                    <span>Due Date:</span>
                    <span>{formatDate(item.due_date)}</span>
                  </div>
                  <div className="flex justify-between text-ink-3 text-micro">
                    <span>Grace Period:</span>
                    <span>+{item.grace_period_days || 5} days</span>
                  </div>

                  {isPaid && (
                    <div className="pt-1.5 border-t border-hair text-micro text-ok-ink dark:text-ok">
                      Paid on {formatDate(item.paid_at)} via {item.payment_method || 'Online'}
                    </div>
                  )}

                  {isGrace && (
                    <div className="pt-1.5 border-t border-warn/20 text-micro text-warn-ink dark:text-warn flex items-center gap-1">
                      <AlertTriangle className="w-3.5 h-3.5 text-warn shrink-0" /> Lockout in {item.grace_days_remaining ?? item.days_remaining ?? 0} days
                    </div>
                  )}

                  {isOverdue && (
                    <div className="pt-1.5 border-t border-bad/20 text-micro text-bad-ink dark:text-bad flex items-center gap-1">
                      <ShieldAlert className="w-3.5 h-3.5 text-bad shrink-0" /> Access Locked — Pay to restore
                    </div>
                  )}

                  {!isPaid && quote && (
                    <div className="pt-1.5 border-t border-hair space-y-0.5 text-micro text-ink-3">
                      <div className="flex justify-between">
                        <span>Convenience fee ({quote.charge_rate_percent}%)</span>
                        <span className="font-mono tabular-nums">{fmtPrice(quote.convenience_fee)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>GST on fee ({quote.gst_percent}%)</span>
                        <span className="font-mono tabular-nums">{fmtPrice(quote.gst_on_fee)}</span>
                      </div>
                      <div className="flex justify-between text-ink font-semibold pt-0.5">
                        <span>Total payable</span>
                        <span className="font-mono tabular-nums">{fmtPrice(quote.total_payable)}</span>
                      </div>
                    </div>
                  )}
                </div>

                {/* Student Pay Now Trigger */}
                {isStudentView && !isPaid && (
                  <div className="mt-3 pt-2 border-t border-hair space-y-1">
                    <Button
                      size="xs"
                      variant={isOverdue ? 'primary' : 'secondary'}
                      className="w-full justify-center"
                      onClick={() => handlePayInstallment(item)}
                      disabled={payingId === item.id || onlineUnavailable}
                    >
                      {payingId === item.id ? (
                        'Opening Checkout...'
                      ) : onlineUnavailable ? (
                        'Online payment unavailable'
                      ) : (
                        `Pay ${fmtPrice(quote?.total_payable ?? item.amount)}${quote ? '' : ' + charges'} via UPI / Card`
                      )}
                    </Button>
                    {onlineUnavailable && (
                      <p className="text-micro text-warn-ink dark:text-warn leading-snug">
                        Online payment is not configured. Please pay at the office; an administrator can record this installment.
                      </p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
