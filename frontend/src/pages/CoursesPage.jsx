import { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import Modal from '../components/Modal';
import StatBand from '../components/StatBand';
import EmptyState from '../components/EmptyState';
import { ChatIcon, BookIcon } from '../components/Icon';
import { SkeletonListPage } from '../components/Skeleton';
import { useAuthStore } from '../stores/authStore';
import api from '../services/api';
import { fmtINR } from '../utils/money';
import { useRazorpay } from '../hooks/useRazorpay';
import Select from '../components/ui/Select';
import { buildAttribution } from '../utils/attribution';

// ─── Batch Payment Modal ──────────────────────────────────────────────────────
function BatchPaymentModal({ batch, onClose, onSuccess }) {
  const user = useAuthStore((s) => s.user);
  const [paymentType, setPaymentType] = useState('full');
  const [done, setDone] = useState(false);
  const [txId, setTxId] = useState('');
  const [quote, setQuote] = useState(null);
  const { pay, paying } = useRazorpay();

  const totalClasses = Number(batch.total_classes) > 0 ? Number(batch.total_classes) : null;
  const fullPrice = Number(batch.price || 0);
  const paymentMonths = Number(batch.payment_months || 0);
  const hasMonthlyPlan = paymentMonths >= 2 && fullPrice > 0;
  // Floor + ceiling integer rupee split so early EMIs never under-credit classes (e.g. 10,000 / 3 -> 3,334 first)
  const monthlyPrice = hasMonthlyPlan
    ? (Number(batch.monthly_amount) > 0
        ? Number(batch.monthly_amount)
        : Math.ceil(fullPrice / paymentMonths))
    : 0;

  const amount = paymentType === 'monthly' && hasMonthlyPlan ? monthlyPrice : fullPrice;

  const classesUnlocked = totalClasses === null
    ? null
    : paymentType === 'monthly' && hasMonthlyPlan && fullPrice > 0
    ? Math.min(totalClasses, Math.round((amount / fullPrice) * totalClasses * 100) / 100)
    : totalClasses;

  useEffect(() => {
    if (!(amount > 0) || !batch?.id) return undefined;
    let cancelled = false;
    api.get('/payments/quote', { params: { batch_id: batch.id, amount } })
      .then((res) => { if (!cancelled) setQuote(res.data); })
      .catch(() => { if (!cancelled) setQuote(null); });
    return () => { cancelled = true; };
  }, [batch?.id, amount]);

  const handlePay = () => {
    if (amount <= 0) return toast.error('This batch has no price set.');
    // The in-modal "Payment received" screen is the success presentation here,
    // so `success: null` keeps the hook from stacking a toast on top of it.
    return pay({
      createOrder: async () => {
        const { data } = await api.post('/payments/create-batch-order', {
          batch_id: batch.id,
          payment_type: paymentType,
          user_id: user.id,
        });
        return data;
      },
      verify: (response) => api.post('/payments/verify-batch', {
        razorpay_order_id: response.razorpay_order_id,
        razorpay_payment_id: response.razorpay_payment_id,
        razorpay_signature: response.razorpay_signature,
        batch_id: batch.id,
        payment_type: paymentType,
        user_id: user.id,
      }).then(({ data }) => data),
      onVerified: (_result, response) => {
        setTxId(response.razorpay_payment_id);
        setDone(true);
        onSuccess();
      },
      merchant: 'Acadynex',
      description: `${batch.language} ${batch.level} — ${batch.name}`,
      prefill: { name: user.name, email: user.email, contact: user.phone || '' },
      messages: { success: null },
    });
  };

  return (
    <Modal
      open={true}
      onClose={onClose}
      title="Enroll in Batch"
      subtitle={`${batch.language} ${batch.level} • ${batch.name}`}
      size="sm"
    >
      {!done ? (
        <div className="space-y-4">
          <div className="p-3 bg-inset/60 rounded-inner border border-hair text-xs space-y-1">
            <div className="flex justify-between">
              <span className="text-ink-3">Total Classes:</span>
              <span className="font-semibold text-ink font-mono tabular-nums">{totalClasses ?? '—'}</span>
            </div>
            <div className="flex justify-between">
              <span className="text-ink-3">Unlocks with this plan:</span>
              <span className="font-semibold text-acc-ink font-mono tabular-nums">
                {classesUnlocked === null ? '—' : `${classesUnlocked} ${classesUnlocked === 1 ? 'class' : 'classes'}`}
              </span>
            </div>
            <div className="flex justify-between">
              <span className="text-ink-3">Full Course Fee:</span>
              <span className="font-semibold text-ink font-mono tabular-nums">{fmtINR(fullPrice)}</span>
            </div>
            {quote && quote.total_payable > 0 && (
              <>
                <div className="flex justify-between text-ink-3 pt-1 border-t border-hair">
                  <span>Gateway & GST ({quote.charge_rate_percent}% + GST):</span>
                  <span className="font-mono tabular-nums">{fmtINR((quote.convenience_fee || 0) + (quote.gst_on_fee || 0))}</span>
                </div>
                <div className="flex justify-between font-bold text-ink">
                  <span>Total Payable Today:</span>
                  <span className="font-mono tabular-nums">{fmtINR(quote.total_payable)}</span>
                </div>
              </>
            )}
          </div>

          <div>
            <label className="block text-xs font-semibold mb-1.5 text-ink-2">Select Payment Plan</label>
            <div className={`grid gap-2 ${hasMonthlyPlan ? 'grid-cols-2' : 'grid-cols-1'}`}>
              <button
                type="button"
                onClick={() => setPaymentType('full')}
                className={`p-3 rounded-inner border text-left cursor-pointer transition-all ${
                  paymentType === 'full'
                    ? 'border-acc bg-acc-tint text-acc-ink font-bold'
                    : 'border-hairS bg-card text-ink-2'
                }`}
              >
                <p className="text-xs">Full Payment</p>
                <p className="text-base font-bold text-acc-ink mt-1 font-mono tabular-nums">{fmtINR(fullPrice)}</p>
                <p className="text-micro opacity-70 mt-0.5 font-mono tabular-nums">{totalClasses === null ? '—' : `${totalClasses} classes`}</p>
              </button>

              {hasMonthlyPlan && (
                <button
                  type="button"
                  onClick={() => setPaymentType('monthly')}
                  className={`p-3 rounded-inner border text-left cursor-pointer transition-all ${
                    paymentType === 'monthly'
                      ? 'border-acc bg-acc-tint text-acc-ink font-bold'
                      : 'border-hairS bg-card text-ink-2'
                  }`}
                >
                  <p className="text-xs">Monthly EMI ({paymentMonths} mo)</p>
                  <p className="text-base font-bold text-acc-ink mt-1 font-mono tabular-nums">{fmtINR(monthlyPrice)}/mo</p>
                  <p className="text-micro opacity-70 mt-0.5 font-mono tabular-nums">
                    Locks {fmtINR(fullPrice)} total · {paymentMonths} EMIs max
                  </p>
                </button>
              )}
            </div>
          </div>

          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:gap-2.5">
            <Button size="md" className="w-full sm:flex-1" onClick={handlePay} disabled={paying}>
              {paying ? 'Opening Gateway...' : `Pay ${fmtINR(quote?.total_payable ?? amount)}`}
            </Button>
            <Button size="md" variant="secondary" className="w-full sm:flex-1" onClick={onClose}>Cancel</Button>
          </div>
        </div>
      ) : (
        <div className="text-center py-4 space-y-3">
          <div className="w-12 h-12 bg-ok-tint text-ok-ink rounded-full flex items-center justify-center mx-auto text-xl font-bold">✓</div>
          <h3 className="text-h5 font-bold text-ink">Enrollment Successful!</h3>
          <p className="text-xs text-ink-3 font-mono">Transaction ID: {txId}</p>
          <Button size="md" className="w-full" onClick={onClose}>Start Learning</Button>
        </div>
      )}
    </Modal>
  );
}

// ─── Demo Request Modal ───────────────────────────────────────────────────────
function DemoRequestModal({ prefillLanguage, prefillLevel, batchId, onClose }) {
  const user = useAuthStore((s) => s.user);
  const isLocked = !!batchId;

  // The lead's contact details come from the account when it has them.
  //
  // They used to fall back to the literal strings 'student@example.com' and
  // 'Not Provided', so a signed-in student without a phone on file filed a
  // lead the institute could never call back — and the row looked complete in
  // the CRM. If there is no phone on file, the form asks for one instead.
  const accountPhone = (user?.phone || '').trim();
  const needsPhone = !accountPhone;

  const [form, setForm] = useState({
    language: prefillLanguage || '', current_level: '',
    preferred_timing: '', message: '', phone: accountPhone,
  });
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);

  const handleSubmit = async (e) => {
    e.preventDefault();
    setLoading(true);
    try {
      const phone = (form.phone || accountPhone || '').trim();
      if (!phone) {
        toast.error('Please add a phone number so the team can call you back.');
        setLoading(false);
        return;
      }
      await api.post('/demo-requests', {
        ...form,
        phone,
        fullName: user?.name || 'Student',
        email: user?.email || 'student@example.com',
        language: prefillLanguage || form.language,
        ...(batchId ? { batch_id: batchId } : {}),
        // Where this enquiry came from — see utils/attribution.js.
        ...buildAttribution(),
      });
      setDone(true);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to submit request');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal
      open={true}
      onClose={onClose}
      title="Request a Free Demo"
      subtitle={isLocked ? `${prefillLanguage} (${prefillLevel})` : 'Explore interactive classes'}
      size="sm"
    >
      {!done ? (
        <form onSubmit={handleSubmit} className="space-y-3">
          {!isLocked && (
            <div>
              <label className="block text-xs font-semibold mb-1 text-ink-2">Course *</label>
              <input
                required
                value={form.language}
                onChange={e => setForm({ ...form, language: e.target.value })}
                className="w-full h-10 px-3 rounded-inner border border-hair bg-card text-ink text-xs focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
                placeholder="e.g. Data Science, JEE Physics, Commerce"
              />
            </div>
          )}
          <div>
            <label className="block text-xs font-semibold mb-1 text-ink-2">Sub-Course / Current Track</label>
            <input
              value={form.current_level}
              onChange={e => setForm({ ...form, current_level: e.target.value })}
              className="w-full h-10 px-3 rounded-inner border border-hair bg-card text-ink text-xs focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
              placeholder="e.g. Foundation / Beginner, Intermediate / Core"
            />
          </div>
          {needsPhone && (
            <div>
              <label className="block text-xs font-semibold mb-1 text-ink-2">Phone / WhatsApp *</label>
              <input
                required
                type="tel"
                value={form.phone}
                onChange={e => setForm({ ...form, phone: e.target.value })}
                className="w-full h-10 px-3 rounded-inner border border-hair bg-card text-ink text-xs focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
                placeholder="e.g. +91 98765 43210"
              />
              <p className="text-micro text-ink-4 mt-1">
                We do not have a phone number on your account — the team needs one to call you back.
              </p>
            </div>
          )}
          <div>
            <label className="block text-xs font-semibold mb-1 text-ink-2">Preferred Schedule</label>
            <input
              value={form.preferred_timing}
              onChange={e => setForm({ ...form, preferred_timing: e.target.value })}
              className="w-full h-10 px-3 rounded-inner border border-hair bg-card text-ink text-xs focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
              placeholder="e.g. Weekday evenings, Weekends"
            />
          </div>
          <div className="flex flex-col-reverse gap-2 pt-2 sm:flex-row sm:gap-2.5">
            <Button size="md" type="submit" className="w-full sm:flex-1" disabled={loading}>
              {loading ? 'Submitting...' : 'Submit Request'}
            </Button>
            <Button size="md" type="button" variant="secondary" className="w-full sm:flex-1" onClick={onClose}>Cancel</Button>
          </div>
        </form>
      ) : (
        <div className="text-center py-4 space-y-3">
          <div className="w-12 h-12 bg-ok-tint text-ok-ink rounded-full flex items-center justify-center mx-auto text-xl font-bold">✓</div>
          <h3 className="text-h5 font-bold text-ink">Request Received!</h3>
          <p className="text-xs text-ink-3">Our academic team will reach out with your scheduled demo slot.</p>
          <Button size="md" className="w-full" onClick={onClose}>Done</Button>
        </div>
      )}
    </Modal>
  );
}

// ─── Student course card ──────────────────────────────────────────────────────
// A student's card has to answer "what can I do with this cohort?" — so the
// whole upper surface is one real button (Continue in classroom / Enroll now)
// and the secondary destinations (materials, cohort chat, demo) sit behind a
// divider in the footer. Teachers, admins and partners keep the original card
// markup, which is why only the student branch renders this component.
function StudentCourseCard({ batch, enrolled, onEnroll, onDemo }) {
  const navigate = useNavigate();

  // Credits already ride on every row of the batches calls this page makes
  // (`/batches/student/:id/batches`), so progress is derived, not fetched.
  const totalUnits = Number.parseFloat(batch.total_units)
    || Number.parseFloat(batch.total_classes)
    || 0;
  const hasCredits = batch.remaining_units !== null
    && batch.remaining_units !== undefined
    && totalUnits > 0;
  const creditsLeft = Math.floor(Math.max(0, Number.parseFloat(batch.remaining_units) || 0));
  const totalCredits = Math.floor(totalUnits);
  const percentLeft = hasCredits
    ? Math.min(100, Math.max(0, Math.round((creditsLeft / totalUnits) * 100)))
    : 0;
  const showProgress = enrolled && hasCredits && !batch.is_demo_batch;
  const lowCredits = showProgress && creditsLeft <= 3;
  const studentCount = batch.enrolled_count ?? batch.student_count ?? null;

  const actionLabel = enrolled
    ? `Continue ${batch.name}: open the live classroom`
    : `Enroll in ${batch.name}${batch.price ? ` for ${fmtINR(batch.price)}` : ''}: choose a payment plan`;

  return (
    <article className="group relative flex flex-col overflow-hidden rounded-inner border border-hairS bg-card shadow-e-card transition-all duration-200 ease-soft hover:-translate-y-0.5 hover:border-acc/40 hover:shadow-e-pill">
      {/* Stretched action: a real button beneath the content, so the heading and
          the cohort data stay semantic for screen readers while the whole card
          is still one click target. */}
      <button
        type="button"
        onClick={() => (enrolled ? navigate('/dashboard/classes') : onEnroll?.(batch))}
        aria-label={actionLabel}
        className="absolute inset-0 z-0 cursor-pointer rounded-inner focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 focus-visible:ring-inset"
      />
      <div className="pointer-events-none relative z-card-inner flex flex-1 flex-col p-4 text-left">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <p className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">Cohort</p>
            <h3 className="truncate font-display text-h5 font-bold leading-snug text-ink" title={batch.name}>
              {batch.name}
            </h3>
          </div>
          {batch.is_demo_batch && (
            <span className="shrink-0 rounded-full border border-warn/20 bg-warn-tint px-2 py-0.5 text-micro font-semibold text-warn-ink">
              Demo
            </span>
          )}
        </div>

        <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 border-t border-hair pt-3 text-micro">
          <div>
            <dt className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">Start Date</dt>
            <dd className="mt-0.5 font-mono font-semibold text-ink">
              {batch.start_date
                ? new Date(batch.start_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })
                : '—'}
            </dd>
          </div>
          {batch.total_classes ? (
            <div>
              <dt className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">Classes</dt>
              <dd className="mt-0.5 font-mono font-semibold tabular-nums text-ink">{batch.total_classes}</dd>
            </div>
          ) : null}
          {batch.price ? (
            <div>
              <dt className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">Course Fee</dt>
              <dd className="mt-0.5 font-mono font-bold tabular-nums text-ok-ink">{fmtINR(batch.price)}</dd>
            </div>
          ) : null}
          {studentCount !== null ? (
            <div>
              <dt className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">Students</dt>
              <dd className="mt-0.5 font-mono font-semibold tabular-nums text-ink">
                {studentCount}
              </dd>
            </div>
          ) : null}
        </dl>

        {showProgress && (
          <div className="mt-3 space-y-1.5">
            <div className="flex items-center justify-between text-micro font-semibold">
              <span className={`font-mono ${lowCredits ? 'text-warn' : 'text-ink-3'}`}>
                {creditsLeft} of {totalCredits} credits left
              </span>
              <span className="font-mono text-micro tabular-nums text-ink-4">{percentLeft}%</span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-tiledeep" aria-hidden="true">
              <div
                className={`h-full rounded-full transition-all duration-300 ${lowCredits ? 'bg-warn' : 'bg-acc'}`}
                style={{ width: `${percentLeft}%` }}
              />
            </div>
          </div>
        )}

        <span className="mt-auto flex items-center gap-1.5 pt-3 text-xs font-semibold text-acc-ink">
          {enrolled ? 'Continue in classroom' : 'Enroll now'}
          <svg
            className="h-3.5 w-3.5 transition-transform duration-200 ease-soft group-hover:translate-x-0.5 motion-reduce:transition-none"
            fill="none"
            stroke="currentColor"
            viewBox="0 0 24 24"
            strokeWidth="2.5"
            aria-hidden="true"
          >
            <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
          </svg>
        </span>
      </div>

      <div className="relative z-card-inner flex flex-wrap items-center gap-2 border-t border-hair px-4 py-3">
        {enrolled ? (
          <>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-9 flex-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
              aria-label={`Open study materials for ${batch.name}`}
              onClick={() => navigate(`/dashboard/batches/${batch.id}/materials`)}
            >
              <BookIcon className="h-3.5 w-3.5" aria-hidden="true" /> Materials
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              className="h-9 flex-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
              aria-label={`Open the cohort chat for ${batch.name}`}
              onClick={() => navigate(`/dashboard/batches/${batch.id}/chat`)}
            >
              <ChatIcon className="h-3.5 w-3.5" aria-hidden="true" /> Chat
            </Button>
          </>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="h-9 flex-1 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
            aria-label={`Request a free demo for ${batch.name}`}
            onClick={() => onDemo?.(batch)}
          >
            Request a free demo
          </Button>
        )}
      </div>
    </article>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────
export default function CoursesPage() {
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const [tab, setTab] = useState('enrolled');
  const [myBatches, setMyBatches] = useState([]);
  const [availableBatches, setAvailableBatches] = useState([]);
  const [courseFilter, setCourseFilter] = useState('all');
  const [subCourseFilter, setSubCourseFilter] = useState('all');

  const isTeacher = user?.role === 'teacher';
  const isAdmin = user?.role === 'admin';
  // A channel partner is staff: they monitor the cohorts assigned to them. They
  // used to fall through to the student branch and see the *student* catalogue.
  const isPartner = user?.role === 'channel_partner';
  // Only a plain student gets the action-first cards and the student empty
  // states below. Every staff role keeps the original card markup untouched.
  const isStudent = !isTeacher && !isAdmin && !isPartner;

  // Admin `fetchData` fills `availableBatches` (every cohort), and the tab bar
  // is hidden for them — so they must read that list, not the empty enrolled
  // one, or the catalogue renders blank.
  const baseBatches = useMemo(
    () => (tab === 'enrolled' && !isAdmin ? myBatches : availableBatches),
    [tab, isAdmin, myBatches, availableBatches]
  );

  const courseOptions = useMemo(
    () => [...new Set(baseBatches.map(b => b.language).filter(Boolean))],
    [baseBatches]
  );

  const subCourseOptions = useMemo(
    () => [...new Set(baseBatches.map(b => b.level).filter(Boolean))],
    [baseBatches]
  );

  // Derived, not stored: this was `useState` written back from an effect, which
  // meant an extra render on every batch/tab change and a frame where the list
  // showed the previous tab's contents. It is a pure function of three values.
  const filteredBatches = useMemo(
    () => baseBatches.filter(b => {
      if (courseFilter !== 'all' && b.language !== courseFilter) return false;
      if (subCourseFilter !== 'all' && b.level !== subCourseFilter) return false;
      return true;
    }),
    [baseBatches, courseFilter, subCourseFilter]
  );
  const [loading, setLoading] = useState(true);
  const [selectedBatch, setSelectedBatch] = useState(null);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [showDemoModal, setShowDemoModal] = useState(false);
  const [demoPreFill, setDemoPreFill] = useState({ language: '', level: '', batchId: null });

  // `fetchData`/`fetchMeetings` set state, so they are re-created on every
  // render and cannot be listed as dependencies (the effect would re-run on
  // every render). They also cannot be wrapped in useCallback: the React
  // Compiler rejects memoising a state writer. The dependency sets below are
  // the intended trigger points.
  useEffect(() => { fetchData(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function fetchData() {
    try {
      if (isTeacher) {
        const res = await api.get(`/batches/teacher/${user.id}/batches`);
        setMyBatches(res.data.batches || []);
      } else if (isAdmin) {
        const res = await api.get('/batches');
        setAvailableBatches(res.data.batches || []);
      } else if (isPartner) {
        // `/batches` is scoped server-side, so a partner receives only the
        // cohorts assigned to them. They used to fall through to the student
        // branch and see the student catalogue instead of their own batches.
        const res = await api.get('/batches');
        setMyBatches(res.data.batches || []);
      } else {
        const [enrolledRes, availRes] = await Promise.all([
          api.get(`/batches/student/${user.id}/batches`),
          api.get('/batches/available'),
        ]);
        setMyBatches(enrolledRes.data.batches || []);
        setAvailableBatches(availRes.data.batches || []);
      }
    } catch {
      toast.error('Failed to load cohorts');
    } finally {
      setLoading(false);
    }
  }

  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto space-y-6">
          <SkeletonListPage rows={4} />
        </div>
      </DashboardLayout>
    );
  }

  const allKnownBatches = [...myBatches, ...availableBatches];
  const activeLanguagesCount = new Set(allKnownBatches.map(b => b.language).filter(Boolean)).size;
  const kpiStats = [
    { label: 'Enrolled Cohorts', value: myBatches.length, tone: 'text-acc' },
    { label: 'Available Courses', value: availableBatches.length, tone: 'text-ok' },
    { label: 'Active Courses', value: activeLanguagesCount },
  ];

  // Group the filtered cohorts under their course so the catalogue reads as a
  // hierarchy (course → level → cohort) instead of an unbroken wall of cards.
  const courseGroups = [];
  const groupIndex = new Map();
  filteredBatches.forEach((batch) => {
    // `language` is the value the Course filter above uses, so it is the one
    // that must name the section — otherwise the filter and the headings
    // would speak two different vocabularies.
    const title = batch.language || batch.course_title || 'General';
    if (!groupIndex.has(title)) {
      const group = { title, batches: [] };
      groupIndex.set(title, group);
      courseGroups.push(group);
    }
    groupIndex.get(title).batches.push(batch);
  });
  courseGroups.forEach((group) => {
    // Second level of the tree: sub-course (level) inside course. Rendered as
    // an indented container with a connector off the course rail, so the eye
    // gets "JEE Physics > Foundation > 3 batches" without reading a sentence.
    const byLevel = new Map();
    group.batches.forEach((batch) => {
      const level = batch.level || 'General';
      if (!byLevel.has(level)) byLevel.set(level, []);
      byLevel.get(level).push(batch);
    });
    group.levelGroups = [...byLevel.entries()].map(([level, batches]) => ({ level, batches }));

    const prices = group.batches
      .map((b) => Number(b.price))
      .filter((n) => Number.isFinite(n) && n > 0);
    group.levelCount = group.levelGroups.length;
    group.fromPrice = prices.length ? Math.min(...prices) : null;
  });

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Academic Directory</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
              {isTeacher ? 'My Teaching Cohorts' : isAdmin ? 'All Cohorts' : isPartner ? 'My Batches' : 'My Courses'}
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              {isTeacher ? 'Assigned instructional batches' : 'Active course batches and sub-course enrollment catalog'}
            </p>
          </div>
        </div>

        <StatBand stats={kpiStats} items={kpiStats} />

        {/* Tab Segmented Pill Bar & Course / Sub-Course Filters */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          {!isTeacher && !isAdmin ? (
            <div className="inline-flex p-1 bg-slab border border-hair rounded-full gap-1 self-start">
              {[
                { key: 'enrolled', label: `Enrolled (${myBatches.length})` },
                { key: 'available', label: `Catalog (${availableBatches.length})` },
              ].map(t => {
                const active = tab === t.key;
                return (
                  <button
                    key={t.key}
                    onClick={() => { setTab(t.key); setCourseFilter('all'); setSubCourseFilter('all'); }}
                    aria-pressed={active}
                    className={`min-h-10 px-3.5 rounded-full font-semibold text-xs transition-all cursor-pointer active:scale-[0.99] ${
                      active
                        ? 'bg-card text-ink shadow-e-pill'
                        : 'text-ink-3 hover:text-ink hover:bg-card/50'
                    }`}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
          ) : <div />}

          <div className="flex flex-wrap items-center gap-2">
            <Select
              aria-label="Filter by Course"
              value={courseFilter}
              onChange={e => setCourseFilter(e.target.value)}
              className="h-10 w-full px-3 rounded-ctrl border border-hair bg-card text-ink text-xs focus:outline-none focus:border-acc focus-visible:ring-2 focus-visible:ring-acc/30 sm:w-auto"
            >
              <option value="all">All Courses</option>
              {courseOptions.map(c => (
                <option key={c} value={c}>{c}</option>
              ))}
            </Select>
            <Select
              aria-label="Filter by Sub-Course"
              value={subCourseFilter}
              onChange={e => setSubCourseFilter(e.target.value)}
              className="h-10 w-full px-3 rounded-ctrl border border-hair bg-card text-ink text-xs focus:outline-none focus:border-acc focus-visible:ring-2 focus-visible:ring-acc/30 sm:w-auto"
            >
              <option value="all">All Sub-Courses</option>
              {subCourseOptions.map(sc => (
                <option key={sc} value={sc}>{sc}</option>
              ))}
            </Select>
          </div>
        </div>

        {/* Catalogue — one section per course, cohort cards inside */}
        {filteredBatches.length === 0 ? (
          <Card>
            {isStudent ? (
              baseBatches.length > 0 ? (
                <EmptyState
                  icon={BookIcon}
                  title="No cohorts match these filters"
                  helper="Clear the course and sub-course filters to see every cohort again."
                  action={(
                    <Button
                      type="button"
                      size="md"
                      onClick={() => { setCourseFilter('all'); setSubCourseFilter('all'); }}
                    >
                      Clear filters
                    </Button>
                  )}
                />
              ) : tab === 'enrolled' ? (
                <EmptyState
                  icon={BookIcon}
                  title="You are not enrolled in a cohort yet"
                  helper="Browse the course catalog, pick a cohort that fits your schedule, and its classroom, materials and cohort chat unlock straight away."
                  action={(
                    <Button
                      type="button"
                      size="md"
                      onClick={() => { setTab('available'); setCourseFilter('all'); setSubCourseFilter('all'); }}
                    >
                      Browse course catalog
                    </Button>
                  )}
                />
              ) : (
                <EmptyState
                  icon={BookIcon}
                  title="No cohorts are open for enrollment"
                  helper="New cohorts appear here once they are published. Ask the academic team to tell you when the next one opens."
                  action={(
                    <Button
                      type="button"
                      size="md"
                      onClick={() => { setDemoPreFill({ language: '', level: '', batchId: null }); setShowDemoModal(true); }}
                    >
                      Request a free demo
                    </Button>
                  )}
                />
              )
            ) : (
              <EmptyState
                icon={BookIcon}
                title="No cohorts available in this section"
                helper={tab === 'enrolled' ? 'Explore the course catalog to enroll in a course cohort.' : 'New course cohorts will appear here once published.'}
              />
            )}
          </Card>
        ) : (
          <div className="space-y-4">
            {courseGroups.map((group) => (
              <section
                key={group.title}
                className="rounded-card border border-hair bg-slab/60 p-3 sm:p-4"
                aria-label={`${group.title} cohorts`}
              >
                <header className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 items-center gap-3">
                    <span className="grid h-10 w-10 shrink-0 place-items-center rounded-ctrl border border-acc-hair bg-acc-tint font-display text-sm font-bold text-acc">
                      {(group.title || '?').charAt(0).toUpperCase()}
                    </span>
                    <div className="min-w-0">
                      <h2 className="truncate font-display text-h4 font-bold tracking-tight text-ink">
                        {group.title}
                      </h2>
                      <p className="mt-0.5 truncate font-mono text-micro text-ink-3">
                        {group.batches.length} {group.batches.length === 1 ? 'batch' : 'batches'}
                        {group.levelCount > 0 ? ` · ${group.levelCount} ${group.levelCount === 1 ? 'sub-course' : 'sub-courses'}` : ''}
                      </p>
                    </div>
                  </div>
                  {group.fromPrice !== null && (
                    <div className="shrink-0 sm:text-right">
                      <p className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">From</p>
                      <p className="font-mono text-sm font-bold tabular-nums text-ink">{fmtINR(group.fromPrice)}</p>
                    </div>
                  )}
                </header>

                {/* Course rail. Every sub-course hangs off it with a connector
                    tick, so course → sub-course → cohort reads as three nested
                    levels instead of one flat run of cards. */}
                <div className="relative ml-1.5 space-y-3 border-l-2 border-dashed border-hairS pl-3 sm:pl-4">
                  {group.levelGroups.map(levelGroup => (
                    <div key={levelGroup.level} className="relative">
                      <span aria-hidden="true" className="absolute -left-3 top-3 h-px w-2.5 bg-hairS sm:-left-4 sm:w-3" />
                      <div className="mb-2 flex items-center gap-2">
                        <span className="shrink-0 rounded-chip border border-hair bg-card px-2 py-0.5 font-mono text-micro font-bold uppercase tracking-[0.12em] text-ink-2">
                          {levelGroup.level}
                        </span>
                        <span aria-hidden="true" className="h-px min-w-2 flex-1 bg-hair" />
                        <span className="shrink-0 font-mono text-micro text-ink-4">
                          {levelGroup.batches.length} {levelGroup.batches.length === 1 ? 'cohort' : 'cohorts'}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
                        {levelGroup.batches.map(batch => {
                    const enrolledView = tab === 'enrolled' || isTeacher;
                    const students = batch.enrolled_count ?? batch.student_count;
                    if (isStudent) {
                      return (
                        <StudentCourseCard
                          key={batch.id}
                          batch={batch}
                          enrolled={tab === 'enrolled'}
                          onEnroll={(b) => { setSelectedBatch(b); setShowPaymentModal(true); }}
                          onDemo={(b) => {
                            setDemoPreFill({ language: b.language, level: b.level, batchId: b.id });
                            setShowDemoModal(true);
                          }}
                        />
                      );
                    }
                    return (
                      <article
                        key={batch.id}
                        className="flex flex-col rounded-inner border border-hairS bg-card p-4 shadow-e-card transition-colors hover:border-acc/40"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">Cohort</p>
                            <h3 className="truncate font-display text-h5 font-bold leading-snug text-ink" title={batch.name}>
                              {batch.name}
                            </h3>
                          </div>
                          {batch.is_demo_batch && (
                            <span className="shrink-0 rounded-full border border-warn/20 bg-warn-tint px-2 py-0.5 text-micro font-semibold text-warn-ink">
                              Demo
                            </span>
                          )}
                        </div>

                        <dl className="mt-3 grid grid-cols-2 gap-x-3 gap-y-2 border-t border-hair pt-3 text-micro">
                          <div>
                            <dt className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">Start Date</dt>
                            <dd className="mt-0.5 font-mono font-semibold text-ink">
                              {batch.start_date
                                ? new Date(batch.start_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })
                                : '—'}
                            </dd>
                          </div>
                          {batch.total_classes ? (
                            <div>
                              <dt className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">Classes</dt>
                              <dd className="mt-0.5 font-mono font-semibold tabular-nums text-ink">{batch.total_classes}</dd>
                            </div>
                          ) : null}
                          {batch.price ? (
                            <div>
                              <dt className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">Course Fee</dt>
                              <dd className="mt-0.5 font-mono font-bold tabular-nums text-ok-ink">{fmtINR(batch.price)}</dd>
                            </div>
                          ) : null}
                          {students !== undefined && students !== null ? (
                            <div>
                              <dt className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">Students</dt>
                              <dd className="mt-0.5 font-mono font-semibold tabular-nums text-ink">{students}</dd>
                            </div>
                          ) : null}
                        </dl>

                        <div className="mt-auto flex flex-wrap items-center gap-2 pt-3">
                          {enrolledView ? (
                            <>
                              <Button size="md" className="h-10 flex-1" onClick={() => navigate('/dashboard/classes')}>
                                Classroom
                              </Button>
                              <Button size="sm" variant="ghost" className="h-10 px-2.5" onClick={() => navigate(`/dashboard/batches/${batch.id}/chat`)}>
                                <ChatIcon className="w-3.5 h-3.5" /> Chat
                              </Button>
                            </>
                          ) : (
                            <>
                              <Button size="md" className="h-10 flex-1" onClick={() => { setSelectedBatch(batch); setShowPaymentModal(true); }}>
                                Enroll Now
                              </Button>
                              <Button size="sm" variant="ghost" className="h-10 px-2.5" onClick={() => { setDemoPreFill({ language: batch.language, level: batch.level, batchId: batch.id }); setShowDemoModal(true); }}>
                                Demo
                              </Button>
                            </>
                          )}
                        </div>
                      </article>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))}
          </div>
        )}

        {showPaymentModal && selectedBatch && (
          <BatchPaymentModal
            batch={selectedBatch}
            onClose={() => { setShowPaymentModal(false); setSelectedBatch(null); }}
            onSuccess={() => { fetchData(); setShowPaymentModal(false); setSelectedBatch(null); }}
          />
        )}

        {showDemoModal && (
          <DemoRequestModal
            prefillLanguage={demoPreFill.language}
            prefillLevel={demoPreFill.level}
            batchId={demoPreFill.batchId}
            onClose={() => setShowDemoModal(false)}
          />
        )}
      </div>
    </DashboardLayout>
  );
}
