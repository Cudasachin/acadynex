import { useState, useEffect, useMemo, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { Loader2 } from 'lucide-react';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import Input from '../components/Input';
import SendEmailButton from '../components/SendEmailButton';

import Badge from '../components/Badge';
import Segmented from '../components/Segmented';
import EmptyState from '../components/EmptyState';
import { BookStackIcon } from '../components/Icon';
import Modal from '../components/Modal';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import Checkbox from '../components/ui/Checkbox';
import Tooltip from '../components/ui/Tooltip';
import Alert from '../components/ui/Alert';
import api from '../services/api';
import { usePermissions } from '../hooks/usePermissions';
import { useConfirm } from '../hooks/useConfirm';
import usePagedFilter from '../hooks/usePagedFilter';
import { useAuthStore } from '../stores/authStore';
import DataGrid from '../components/data/DataGrid';
import RecordDrawer from '../components/data/RecordDrawer';
import { IdentityCell, MetricCell, StatusCell, ScheduleCell, MoneyCell } from '../components/data/cells';
import { MiniBar } from '../components/data/micro';
import ProgressRing from '../components/gamify/ProgressRing';
import AnimatedNumber from '../components/gamify/AnimatedNumber';
import { fmtINR } from '../utils/money';

const DAY_MS = 24 * 60 * 60 * 1000;

function batchMonthSpan(startDate, endDate) {
  if (!startDate || !endDate) return null;
  const s = new Date(startDate);
  const e = new Date(endDate);
  if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime()) || e <= s) return 1;
  const diffDays = (e.getTime() - s.getTime()) / DAY_MS;
  if (diffDays <= 35) return 1;
  const yearDiff = e.getUTCFullYear() - s.getUTCFullYear();
  const monthDiff = e.getUTCMonth() - s.getUTCMonth();
  const dayAdj = e.getUTCDate() >= s.getUTCDate() ? 0 : -1;
  return Math.max(1, yearDiff * 12 + monthDiff + dayAdj || Math.round(diffDays / 30));
}

function validateMonthlyFormState({ price, monthlyAmount, enableMonthly, startDate, endDate, isDemo }) {
  if (isDemo || !enableMonthly) return { ok: true, months: 0, monthlyAmount: 0 };
  const pricePaise = Math.round((Number(price) || 0) * 100);
  const monthlyPaise = Math.round((Number(monthlyAmount) || 0) * 100);
  if (pricePaise <= 0) {
    return { ok: false, error: 'Set a Batch Price above ₹0 before setting a monthly EMI amount.' };
  }
  if (monthlyPaise <= 0) {
    return { ok: false, error: 'Enter a valid Monthly Payment Amount (₹).' };
  }
  if (monthlyPaise > pricePaise) {
    return { ok: false, error: 'Monthly payment amount cannot exceed the full batch price.' };
  }
  if (pricePaise % monthlyPaise !== 0) {
    const ratio = (pricePaise / monthlyPaise).toFixed(2);
    return {
      ok: false,
      error: `Full Price ÷ Monthly Amount = ${ratio}. It must be a whole number of months (e.g., 10,000 ÷ 5,000 = 2).`,
    };
  }
  const months = pricePaise / monthlyPaise;
  if (months >= 2 && startDate && endDate) {
    const span = batchMonthSpan(startDate, endDate);
    if (span !== null && months > span) {
      return {
        ok: false,
        error: `Batch duration is ${span} month${span === 1 ? '' : 's'}, so ${months} monthly EMIs exceed the batch end date.`,
      };
    }
  }
  return { ok: true, months: months >= 2 ? months : 0, monthlyAmount: months >= 2 ? monthlyPaise / 100 : 0 };
}

// The batch tab strip. `all` is the default: `live` hides every future-dated
// cohort, so a freshly created batch vanished right after the "Batch created!"
// toast — the first thing a new trial does looked like it had failed.
const BATCH_TABS = [
  { key: 'live', label: 'Live', desc: 'Running now', dot: 'bg-ok' },
  { key: 'upcoming', label: 'Upcoming', desc: 'Future cohorts', dot: 'bg-acc' },
  { key: 'demo', label: 'Demo', desc: 'Trial batches', dot: 'bg-warn' },
  { key: 'all', label: 'All Batches', desc: null, dot: null },
];

function matchesTab(batch, tab, now) {
  const isLive = new Date(batch.start_date) <= now && new Date(batch.end_date) > now;
  const isUpcoming = new Date(batch.start_date) > now;
  if (tab === 'live') return !batch.is_demo_batch && isLive;
  if (tab === 'upcoming') return !batch.is_demo_batch && isUpcoming;
  if (tab === 'demo') return Boolean(batch.is_demo_batch);
  return true;
}

/**
 * Portfolio roll-up. `/batches?with=metrics` already hands back every cohort
 * with its health numbers in one round trip, so the institute-level shape is
 * one pass over that array — not a second endpoint that re-reads the same rows.
 */
function buildPortfolio(list) {
  let seats = 0;
  let capacity = 0;
  let collected = 0;
  let outstanding = 0;
  let expected = 0;
  let attWeighted = 0;
  let attStudents = 0;
  let scoreWeighted = 0;
  let scoreStudents = 0;
  let lockedStudents = 0;
  let duesStudents = 0;
  let openDoubts = 0;
  let nextSeven = 0;
  let paused = 0;

  list.forEach((b) => {
    const m = b.metrics || {};
    const students = Number(m.students ?? b.student_count) || 0;
    const maxSeats = Number(b.max_students) || 0;
    seats += students;
    if (maxSeats > 0) capacity += maxSeats;
    if (b.is_active === false) paused += 1;

    collected += Number(m.collected) || 0;
    outstanding += Number(m.outstanding) || 0;
    expected += (Number(m.collected) || 0) + (Number(m.outstanding) || 0);
    lockedStudents += Number(m.at_risk) || 0;
    duesStudents += Number(m.dues_students) || 0;
    openDoubts += Number(m.open_doubts) || 0;

    if (m.attendance_pct !== null && m.attendance_pct !== undefined && students > 0) {
      attWeighted += Number(m.attendance_pct) * students;
      attStudents += students;
    }
    if (m.avg_score_pct !== null && m.avg_score_pct !== undefined && Number(m.scored_students) > 0) {
      scoreWeighted += Number(m.avg_score_pct) * Number(m.scored_students);
      scoreStudents += Number(m.scored_students);
    }
    const next = m.next_class_at ? new Date(m.next_class_at) : null;
    if (next && !Number.isNaN(next.getTime()) && next.getTime() - Date.now() < 7 * DAY_MS) nextSeven += 1;
  });

  return {
    cohorts: list.length,
    paused,
    seats,
    capacity,
    seatPct: capacity > 0 ? Math.round((seats / capacity) * 100) : null,
    collected,
    outstanding,
    collectionPct: expected > 0 ? Math.round((collected / expected) * 100) : null,
    attendancePct: attStudents > 0 ? Math.round(attWeighted / attStudents) : null,
    avgScore: scoreStudents > 0 ? Math.round(scoreWeighted / scoreStudents) : null,
    lockedStudents,
    duesStudents,
    openDoubts,
    nextSeven,
  };
}

/**
 * Faculty load, derived from the `teachers` array the list already returns.
 * A teacher sitting on six live cohorts is the reason two of them have no
 * timetable — that is a scheduling decision, so it belongs on this screen.
 */
function buildTeacherLoad(list) {
  const map = new Map();
  list.forEach((b) => {
    const students = Number(b.metrics?.students ?? b.student_count) || 0;
    (b.teachers || []).forEach((t) => {
      if (!t || t.id === undefined || t.id === null) return;
      const cur = map.get(t.id) || { id: t.id, name: t.name, batches: 0, live: 0, students: 0 };
      cur.batches += 1;
      if (b.is_active !== false) cur.live += 1;
      cur.students += students;
      map.set(t.id, cur);
    });
  });
  return [...map.values()].sort((a, b) => b.batches - a.batches || b.students - a.students);
}

/** Client-side sort key for a cohort row. Missing metrics sort as 0, never NaN. */
function batchSortValue(b, key) {
  const m = b.metrics || {};
  switch (key) {
    case 'name':
      return String(b.name || '').toLowerCase();
    case 'students':
      return Number(m.students ?? b.student_count) || 0;
    case 'seats': {
      const students = Number(m.students ?? b.student_count) || 0;
      const max = Number(b.max_students) || 0;
      return max > 0 ? (students / max) * 100 : 0;
    }
    case 'attendance':
      return Number(m.attendance_pct) || 0;
    case 'fees':
      return Number(m.collection_pct) || 0;
    case 'outstanding':
      return Number(m.outstanding) || 0;
    case 'score':
      return Number(m.avg_score_pct) || 0;
    case 'next': {
      const d = m.next_class_at ? new Date(m.next_class_at) : null;
      return d && !Number.isNaN(d.getTime()) ? d.getTime() : Number.MAX_SAFE_INTEGER;
    }
    case 'faculty':
      return (b.teachers || []).length;
    case 'attention': {
      const locked = Number(m.at_risk) || 0;
      const dues = Number(m.dues_students) || 0;
      const weak = m.attendance_pct !== null && m.attendance_pct !== undefined && Number(m.attendance_pct) < 75 ? 1 : 0;
      return locked * 3 + dues * 2 + weak + (Number(m.open_doubts) || 0);
    }
    default:
      return 0;
  }
}

/** A 46px ring with its caption underneath — the shape a row is scanned by. */
function RingCell({ value, caption, toneName = 'ok' }) {
  const n = value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Math.round(Number(value));
  return (
    <div className="flex items-center gap-2 min-w-0">
      <ProgressRing
        value={n ?? 0}
        size={46}
        stroke={6}
        tone={toneName}
        label={n === null ? '—' : `${n}`}
        ariaLabel={`${caption}: ${n === null ? 'no data yet' : `${n} percent`}`}
      />
      <span className="text-micro leading-tight text-ink-4">{n === null ? 'no data' : '%'}</span>
    </div>
  );
}

/**
 * The cohort's verdict strip: what is wrong here, drawn as a rail rather than
 * written as a sentence. Same severity→literal-class pattern as the roster,
 * and deliberately literal: `border-l-${x}` composes to nothing at runtime.
 */
function CohortAttentionCell({ batch }) {
  const m = batch.metrics || {};
  const locked = Number(m.at_risk) || 0;
  const dues = Number(m.dues_students) || 0;
  const doubts = Number(m.open_doubts) || 0;
  const weakAttendance = m.attendance_pct !== null && m.attendance_pct !== undefined && Number(m.attendance_pct) < 75;

  let level = 'ok';
  if (locked > 0) level = 'bad';
  else if (dues > 0 || weakAttendance) level = 'warn';
  else if (doubts > 0) level = 'info';

  const surface = {
    bad: 'bg-inset border-l-4 border-l-bad',
    warn: 'bg-inset border-l-4 border-l-warn',
    info: 'bg-inset border-l-4 border-l-acc',
    ok: 'bg-inset border-l-4 border-l-ok',
  }[level];
  const ink = {
    bad: 'text-bad-ink',
    warn: 'text-warn-ink',
    info: 'text-acc-ink',
    ok: 'text-ok-ink',
  }[level];

  const parts = [];
  if (locked > 0) parts.push(`${locked} locked`);
  if (dues > 0) parts.push(`${dues} with dues`);
  if (weakAttendance) parts.push('thin attendance');
  if (doubts > 0) parts.push(`${doubts} doubt${doubts === 1 ? '' : 's'}`);

  return (
    <div className={`rounded-ctrl px-2.5 py-1.5 ${surface}`}>
      <p className={`text-fine font-semibold leading-tight ${ink}`}>
        {level === 'ok' ? 'Running clean' : level === 'bad' ? 'Money is blocking them' : level === 'warn' ? 'Needs a follow-up' : 'Questions open'}
      </p>
      <p className="text-micro leading-tight text-ink-3 mt-0.5">
        {parts.length ? parts.join(' · ') : 'No dues, no locks, no waiting doubts'}
      </p>
    </div>
  );
}

/** Seats as a shape: the number, the fill, and how full the room actually is. */
function SeatsCell({ batch }) {
  const m = batch.metrics || {};
  const students = Number(m.students ?? batch.student_count) || 0;
  const max = Number(batch.max_students) || 0;
  const pct = max > 0 ? Math.min(100, Math.round((students / max) * 100)) : null;
  return (
    <div className="min-w-0">
      <div className="flex items-baseline gap-1">
        <span className="text-label-sm font-semibold tabular-nums text-ink">{students}</span>
        <span className="text-micro text-ink-4">{max > 0 ? `/ ${max} seats` : 'enrolled'}</span>
        {pct !== null && pct >= 90 && (
          <span className="ml-1 text-micro font-mono uppercase tracking-wider px-1.5 py-0.5 rounded bg-inset border-l-2 border-l-warn text-warn-ink">
            Full
          </span>
        )}
      </div>
      <MiniBar
        value={pct ?? 0}
        toneName={pct !== null && pct >= 90 ? 'warn' : 'info'}
        className="mt-1.5 w-20"
      />
      {pct === null && <p className="text-micro text-ink-4 mt-1">No seat cap set</p>}
    </div>
  );
}

/**
 * The loading view for the cohort list.
 *
 * It is not a generic skeleton: it is the page's own column of blocks —
 * header, tab bar, the portfolio band, the rank row, the filter card, the
 * rows — drawn in the order they settle. A `SkeletonListPage` here swapped a
 * 3-column shape for a 5-column one and dropped the portfolio band entirely,
 * so the whole page jumped sideways and downwards the moment the fetch
 * returned, mid-read, on the slowest connection.
 */
function BatchesLoadingView() {
  const bar = (className) => <div className={`animate-pulse rounded bg-tile ${className}`} />;
  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
        <div className="min-w-0 space-y-2">
          {bar('h-3 w-40')}
          {bar('h-8 w-52')}
          {bar('h-4 w-72')}
        </div>
        {bar('h-9 w-full sm:w-32 rounded-pill')}
      </div>

      {bar('h-11 w-full rounded-card')}

      <div className="bg-card rounded-card border border-hair shadow-e-card overflow-hidden">
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-hair">
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="px-5 py-4 flex items-center gap-3">
              {bar('h-16 w-16 shrink-0 rounded-full')}
              <div className="min-w-0 flex-1 space-y-2">
                {bar('h-3 w-24')}
                {bar('h-5 w-20')}
                {bar('h-3 w-28')}
              </div>
            </div>
          ))}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-2 border-t border-hair divide-y lg:divide-y-0 lg:divide-x divide-hair">
          {[0, 1].map((i) => (
            <div key={i} className="px-5 py-4 space-y-2.5">
              {bar('h-3 w-40')}
              <div className="flex flex-wrap gap-2">
                {bar('h-8 w-36 rounded-ctrl')}
                {bar('h-8 w-36 rounded-ctrl')}
              </div>
            </div>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {bar('h-3 w-28')}
        {bar('h-9 w-full sm:w-[420px] rounded-card')}
      </div>

      <div className="bg-card rounded-card border border-hair shadow-e-card p-3">
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
          {[0, 1, 2, 3].map((i) => (
            <div key={i}>{bar('h-9 w-full rounded-ctrl')}</div>
          ))}
          <div className="col-span-2 sm:col-span-1">{bar('h-9 w-full rounded-ctrl')}</div>
        </div>
        <div className="flex items-center justify-between gap-3 pt-2.5 mt-2.5 border-t border-hair">
          {bar('h-3 w-40')}
          {bar('h-6 w-20 rounded-ctrl')}
        </div>
      </div>

      <div className="bg-card rounded-card border border-hair shadow-e-card divide-y divide-hair">
        {[0, 1, 2, 3, 4, 5, 6].map((i) => (
          <div key={i} className="flex items-center gap-3 px-4 py-4">
            {bar('h-9 w-9 shrink-0 rounded-full')}
            <div className="min-w-0 flex-1 space-y-2">
              {bar('h-4 w-1/3')}
              {bar('h-3 w-1/4')}
            </div>
            {[0, 1, 2].map((j) => (
              <div key={j} className="hidden lg:block">{bar('h-10 w-12 rounded-chip')}</div>
            ))}
            {bar('h-8 w-16 rounded-pill')}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function AdminBatchesPage() {
  const navigate = useNavigate();
  const confirm = useConfirm();
  const user = useAuthStore((state) => state.user);
  const isPartner = user?.role === 'channel_partner';
  // `allBatches` is what the page renders/filter-controls; `batches` only ever
  // received the same list, so only the setter is needed here.
  const [, setBatches] = useState([]);
  const [allBatches, setAllBatches] = useState([]); // unfiltered, for dropdown options
  const [languages, setLanguages] = useState([]);
  const [teachers, setTeachers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showCreateModal, setShowCreateModal] = useState(false);
  // Cohort drawer: one round trip per batch.
  const [peek, setPeek] = useState({ open: false, loading: false, error: null, data: null, row: null });
  const [editingBatch, setEditingBatch] = useState(null);
  // Create and Edit are two different pieces of work, so they are two different
  // state objects. Sharing one meant that closing Edit — whose form only carries
  // five fields — re-rendered Create with those five values and the rest of its
  // fields blanked, so an abandoned edit silently corrupted the next creation.
  const EMPTY_CREATE = {
    name: '', language_id: '', level_id: '', start_date: '', end_date: '', max_students: 30,
    teacher_id: '', description: '', total_classes: '', price: 0, is_demo_batch: false,
    payment_months: 0, monthly_amount: 0, enable_monthly: false, auto_record: true,
    min_class_duration_minutes: 0,
  };
  const EMPTY_EDIT = {
    name: '', language_id: '', level_id: '', start_date: '', end_date: '', max_students: 30,
    teacher_id: '', description: '', total_classes: '', price: 0,
    payment_months: 0, monthly_amount: 0, enable_monthly: false, auto_record: true,
  };
  const [createData, setCreateData] = useState(EMPTY_CREATE);
  const [editData, setEditData] = useState(EMPTY_EDIT);
  // One busy flag per mutating action: a shared `isSubmitting` let the second
  // modal's button light up while the first was still in flight.
  const [creating, setCreating] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [formLevels, setFormLevels] = useState([]);
  const [filteredTeachers, setFilteredTeachers] = useState([]); // teachers filtered by language+level
  const [loadingTeachers, setLoadingTeachers] = useState(false);
  const [showNoteModal, setShowNoteModal] = useState(false);
  const [noteBatch, setNoteBatch] = useState(null);
  const [noteTitle, setNoteTitle] = useState('');
  const [noteMessage, setNoteMessage] = useState('');
  const [sendingNote, setSendingNote] = useState(false);

  useEffect(() => { fetchData(); }, []);

  const { canWrite } = usePermissions();
  const canAnnouncements = canWrite('announcements');

  async function fetchData() {
    try {
      const [batchesRes, langRes, teachersRes] = await Promise.all([
        api.get('/batches', { params: { with: 'metrics' } }),
        api.get('/languages'),
        api.get('/admin/all-teachers').catch(() => ({ data: { teachers: [] } }))
      ]);
      const all = batchesRes.data.batches || [];
      setAllBatches(all);
      setBatches(all);
      setLanguages(langRes.data.languages || []);
      setTeachers(teachersRes.data.teachers || []);
    } catch {
      toast.error('Failed to load batches');
    } finally {
      setLoading(false);
    }
  }

  // When language changes in form, load its levels and reset teacher
  const handleFormLanguageChange = (langId) => {
    setCreateData({ ...createData, language_id: langId, level_id: '', teacher_id: '' });
    const lang = languages.find(l => l.id === parseInt(langId));
    setFormLevels(lang?.levels || []);
    setFilteredTeachers([]); // reset until level is also selected
  };

  // When level changes, fetch teachers qualified for this language+level.
  // `langId` is passed in rather than read from the closing state: the request
  // is fired from the same click that changed the level, and a stale read would
  // query the previous course.
  const handleFormLevelChange = async (levelId, langId) => {
    setCreateData(prev => ({ ...prev, level_id: levelId, teacher_id: '' }));
    if (!langId || !levelId) {
      setFilteredTeachers([]);
      return;
    }
    setLoadingTeachers(true);
    try {
      const res = await api.get('/admin/teachers/by-language-level', {
        params: { language_id: langId, level_id: levelId }
      });
      setFilteredTeachers(res.data.teachers || []);
    } catch {
      setFilteredTeachers(teachers); // fallback to all teachers on error
    } finally {
      setLoadingTeachers(false);
    }
  };

  const handleCreateBatch = async (e) => {
    e.preventDefault();
    // The button also carries `loading`, but a submit from Enter in a text
    // field never routes through the button, so the guard is the real fix.
    if (creating) return;
    setCreating(true);

    // Frontend validation: demo batches cannot exceed 48 hours
    if (createData.is_demo_batch && createData.start_date && createData.end_date) {
      const startMs = new Date(createData.start_date).getTime();
      const endMs = new Date(createData.end_date).getTime();
      const diffHours = (endMs - startMs) / (1000 * 60 * 60);
      if (diffHours > 48) {
        toast.error('Demo batches cannot exceed 48 hours. Please select an end date within 48 hours of the start date.');
        setCreating(false);
        return;
      }
    }

    const monthlyCheck = validateMonthlyFormState({
      price: createData.price,
      monthlyAmount: createData.monthly_amount,
      enableMonthly: createData.enable_monthly,
      startDate: createData.start_date,
      endDate: createData.end_date,
      isDemo: createData.is_demo_batch,
    });
    if (!monthlyCheck.ok) {
      toast.error(monthlyCheck.error);
      setCreating(false);
      return;
    }

    try {
      await api.post('/batches', {
        name: createData.name,
        language_id: createData.language_id,
        level_id: createData.level_id,
        start_date: createData.start_date,
        // Blank is sent as undefined, not '', so the backend applies its own
        // default (start + 1 year) instead of choking on an empty date literal.
        end_date: createData.end_date || undefined,
        max_students: createData.max_students,
        teacher_id: createData.teacher_id || undefined,
        description: createData.description || undefined,
        total_classes: parseInt(createData.total_classes) || 0,
        price: createData.price || 0,
        is_demo_batch: createData.is_demo_batch || false,
        payment_months: monthlyCheck.months,
        monthly_amount: monthlyCheck.monthlyAmount,
        auto_record: createData.auto_record !== false,
        min_class_duration_minutes: createData.min_class_duration_minutes || 0,
      });
      toast.success('Batch created!');
      setShowCreateModal(false);
      setCreateData(EMPTY_CREATE);
      setFormLevels([]);
      setFilteredTeachers([]);
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to create batch');
    } finally {
      setCreating(false);
    }
  };

  const handleEditBatch = (batch) => {
    const existingMonths = Number(batch.payment_months) || 0;
    const existingMonthly = Number(batch.monthly_amount) || (existingMonths >= 2 && Number(batch.price) > 0 ? Math.round((Number(batch.price) / existingMonths) * 100) / 100 : 0);
    setEditingBatch(batch);
    setEditData({
      name: batch.name,
      language_id: '',
      level_id: '',
      start_date: batch.start_date ? batch.start_date.split('T')[0] : '',
      end_date: batch.end_date ? batch.end_date.split('T')[0] : '',
      max_students: batch.max_students,
      teacher_id: batch.teachers?.[0]?.id || '',
      description: batch.description || '',
      total_classes: batch.total_classes || '',
      price: Number(batch.price) || 0,
      payment_months: existingMonths,
      monthly_amount: existingMonthly,
      enable_monthly: existingMonths >= 2 && existingMonthly > 0,
      auto_record: batch.auto_record !== false,
    });
  };

  const handleUpdateBatch = async (e) => {
    e.preventDefault();
    if (updating) return;
    setUpdating(true);

    // Frontend validation: demo batches cannot exceed 48 hours
    if (editingBatch?.is_demo_batch && editData.start_date && editData.end_date) {
      const startMs = new Date(editData.start_date).getTime();
      const endMs = new Date(editData.end_date).getTime();
      const diffHours = (endMs - startMs) / (1000 * 60 * 60);
      if (diffHours > 48) {
        toast.error('Demo batches cannot exceed 48 hours. Please select an end date within 48 hours of the start date.');
        setUpdating(false);
        return;
      }
    }

    const monthlyCheck = validateMonthlyFormState({
      price: editData.price,
      monthlyAmount: editData.monthly_amount,
      enableMonthly: editData.enable_monthly,
      startDate: editData.start_date,
      endDate: editData.end_date,
      isDemo: editingBatch?.is_demo_batch,
    });
    if (!monthlyCheck.ok) {
      toast.error(monthlyCheck.error);
      setUpdating(false);
      return;
    }

    try {
      await api.put(`/batches/${editingBatch.id}`, {
        name: editData.name,
        start_date: editData.start_date,
        // undefined, not '': the backend COALESCEs the column, and an empty
        // string is an invalid date literal rather than "leave it alone".
        end_date: editData.end_date || undefined,
        max_students: editData.max_students,
        price: editingBatch?.is_demo_batch ? undefined : (editData.price ?? 0),
        total_classes: editingBatch?.is_demo_batch ? undefined : (parseInt(editData.total_classes, 10) || undefined),
        payment_months: monthlyCheck.months,
        monthly_amount: monthlyCheck.monthlyAmount,
        auto_record: editData.auto_record !== false,
      });

      // Re-assigning the teacher is a second request (POST only *adds* a
      // teacher — it never removes the previous one, which is why the Details
      // page remains the place to manage the roster). A failure here must not
      // be reported as a clean "Batch updated!", so it is surfaced explicitly
      // instead of swallowed.
      let teacherError = null;
      if (editData.teacher_id) {
        try {
          await api.post(`/batches/${editingBatch.id}/teachers`, { teacher_id: parseInt(editData.teacher_id) });
        } catch (err) {
          teacherError = err.response?.data?.error || 'the teacher could not be assigned';
        }
      }

      if (teacherError) toast.error(`Batch saved, but ${teacherError}`);
      else toast.success('Batch updated!');

      setEditingBatch(null);
      setEditData(EMPTY_EDIT);
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to update batch');
    } finally {
      setUpdating(false);
    }
  };

  const handleDeleteBatch = async (id) => {
    if (!(await confirm({
      title: 'Delete this batch?',
      message: 'Enrolments, schedule and attendance for this batch go with it. Deleting a batch with students in it is usually the wrong move — deactivate it instead.',
      confirmLabel: 'Delete batch',
    }))) return;
    try {
      await api.delete(`/batches/${id}`);
      toast.success('Batch deleted');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to delete batch');
    }
  };

  const handleToggleActive = async (batch) => {
    try {
      await api.put(`/batches/${batch.id}`, { is_active: !batch.is_active });
      toast.success(`Batch ${batch.is_active ? 'deactivated' : 'activated'}`);
      fetchData();
    } catch {
      toast.error('Failed to update batch');
    }
  };

  const openNoteModal = (batch) => {
    setNoteBatch(batch);
    setNoteTitle('');
    setNoteMessage('');
    setShowNoteModal(true);
  };

  const handleSendNote = async (e) => {
    e.preventDefault();
    if (sendingNote) return;
    if (!noteTitle.trim() || !noteMessage.trim()) {
      toast.error('Please fill in both title and message');
      return;
    }
    setSendingNote(true);
    try {
      await api.post('/announcements/admin-note', {
        title: noteTitle,
        content: noteMessage,
        batch_id: noteBatch.id
      });
      toast.success('Note sent to batch students!');
      setShowNoteModal(false);
      setNoteBatch(null);
      setNoteTitle('');
      setNoteMessage('');
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to send note');
    } finally {
      setSendingNote(false);
    }
  };

  // Tab + filters + page live in the URL, so "?tab=live&language=Hindi" is a
  // link you can hand to another manager, and Back restores the previous view.

  // The header sort is a real control now: the columns are marked `sortable`,
  // and without `onSort` the grid renders the arrows as inert text. Sorting is
  // a client-side read of metrics the list request already carried, so a click
  // costs no round trip. Declared with the other hooks, far above the loading
  // return — a hook below that return is React error #310.
  const [sort, setSort] = useState({ key: 'attention', dir: 'desc' });
  const onSort = useCallback((key) => {
    setSort((prev) => (prev.key === key
      ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: key === 'name' ? 'asc' : 'desc' }));
  }, []);

  const sortedBatches = useMemo(() => {
    if (!sort.key) return allBatches;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...allBatches].sort((a, b) => {
      const av = batchSortValue(a, sort.key);
      const bv = batchSortValue(b, sort.key);
      if (av === bv) return String(a.name || '').localeCompare(String(b.name || ''));
      return av > bv ? dir : -dir;
    });
  }, [allBatches, sort]);

  const {
    filters,
    filtered: filteredBatches,
    paged: pagedBatches,
    page,
    setPage,
    pageSize,
    setPageSize,
    sizes,
    applyFilters,
    resetFilters,
    from,
    to,
  } = usePagedFilter(sortedBatches, {
    key: 'batches',
    schema: { tab: 'all', language: '', level: '', is_active: '', teacher: '', search: '' },
    filter: (b, f) => {
      const now = new Date();
      if (!matchesTab(b, f.tab || 'all', now)) return false;
      if (f.language && b.language?.trim() !== f.language) return false;
      if (f.level && b.level?.trim() !== f.level) return false;
      if (f.is_active === 'true' && !b.is_active) return false;
      if (f.is_active === 'false' && b.is_active) return false;
      if (f.teacher) {
        const teacherId = parseInt(f.teacher, 10);
        if (!(b.teachers || []).some(t => t.id === teacherId)) return false;
      }
      if (f.search) {
        const q = f.search.toLowerCase();
        if (!b.name?.toLowerCase().includes(q)) return false;
      }
      return true;
    },
  });

  const filterLanguages = useMemo(() => [...new Set(
    allBatches
      .map(b => b.language?.trim())
      .filter(Boolean)
  )].sort((a, b) => a.localeCompare(b)), [allBatches]);

  const filterLevels = useMemo(() => [...new Set(
    allBatches
      .filter(b => !filters.language || b.language?.trim() === filters.language)
      .map(b => b.level?.trim()).filter(Boolean)
  )].sort((a, b) => a.localeCompare(b)), [allBatches, filters.language]);

  const filterTeachers = useMemo(() => [...new Map(
    allBatches
      .flatMap(b => b.teachers || [])
      .filter(Boolean)
      .map(t => [t.id, t])
  ).values()], [allBatches]);

  const getBatchStatus = (batch) => {
    const now = new Date();
    if (new Date(batch.end_date) < now) return { label: 'Completed', color: 'bg-tile text-ink-3' };
    if (new Date(batch.start_date) > now) return { label: 'Upcoming', color: 'bg-acc-tint text-acc-ink' };
    return { label: 'Live', color: 'bg-ok-tint text-ok-ink' };
  };

  if (loading) return (
    <DashboardLayout>
      <BatchesLoadingView />
    </DashboardLayout>
  );

  const openBatchPeek = async (batch) => {
    setPeek({ open: true, loading: true, error: null, data: null, row: batch });
    try {
      const { data } = await api.get(`/batches/${batch.id}/peek`);
      setPeek((prev) => (prev.row === batch ? { ...prev, loading: false, data } : prev));
    } catch (err) {
      setPeek((prev) => (prev.row === batch
        ? { ...prev, loading: false, error: err?.response?.data?.error || 'Could not load this cohort.' }
        : prev));
    }
  };

  // Plain calls, not hooks — these sit below the loading return above.
  const portfolio = buildPortfolio(allBatches);
  const teacherLoad = buildTeacherLoad(allBatches);
  const loadById = new Map(teacherLoad.map((t) => [Number(t.id), t]));

  // A plain array, never useMemo: this list renders behind the loading return
  // above, and a hook there would change hook order between renders (#310).
  const batchColumns = [
    {
      key: 'name',
      header: 'Cohort',
      sortable: true,
      render: (b) => {
        const st = getBatchStatus(b);
        const tone = !b.is_active ? 'neutral' : st.label === 'Live' ? 'ok' : st.label === 'Upcoming' ? 'info' : 'neutral';
        return (
          <IdentityCell
            name={b.name}
            secondary={[b.course_title, b.language, b.level].filter(Boolean).join(' · ')}
            seed={b.id}
            badge={
              <span className="inline-flex items-center gap-1.5">
                {!b.is_active
                  ? <StatusCell label="Paused" toneName="neutral" />
                  : <StatusCell label={st.label} toneName={tone} />}
                {b.is_demo_batch && (
                  <span className="text-micro font-mono uppercase tracking-wider px-1.5 py-0.5 rounded bg-inset border-l-2 border-l-warn text-warn-ink">
                    Demo
                  </span>
                )}
              </span>
            }
          />
        );
      },
    },
    {
      key: 'students',
      header: 'Seats filled',
      width: 130,
      sortable: true,
      render: (b) => <SeatsCell batch={b} />,
    },
    {
      key: 'attendance',
      header: 'Attendance',
      width: 120,
      sortable: true,
      render: (b) => (
        <RingCell
          value={b.metrics?.attendance_pct ?? null}
          caption="Attendance in the last 60 days"
          toneName="ok"
        />
      ),
    },
    {
      key: 'fees',
      header: 'Fee collection',
      width: 150,
      sortable: true,
      render: (b) => {
        const outstanding = Number(b.metrics?.outstanding) || 0;
        return (
          <div className="min-w-0 space-y-1">
            <RingCell
              value={b.metrics?.collection_pct ?? null}
              caption="Share of expected fees collected"
              toneName="lilac"
            />
            {outstanding > 0
              ? <MoneyCell value={outstanding} outstanding />
              : <p className="text-micro text-ink-4">Nothing outstanding</p>}
          </div>
        );
      },
    },
    {
      key: 'score',
      header: 'Test average',
      width: 110,
      sortable: true,
      render: (b) => (
        <MetricCell
          value={b.metrics?.avg_score_pct ?? null}
          unit="%"
          toneName="info"
          hint={b.metrics?.scored_students ? `${b.metrics.scored_students} scored` : 'No results yet'}
        />
      ),
    },
    {
      key: 'attention',
      header: 'Needs follow-up',
      width: 180,
      sortable: true,
      render: (b) => <CohortAttentionCell batch={b} />,
    },
    {
      key: 'next',
      header: 'Next class',
      width: 130,
      render: (b) => {
        const next = b.metrics?.next_class_at ?? null;
        const soon = next ? new Date(next).getTime() - Date.now() < 2 * DAY_MS : false;
        return (
          <div className="flex items-center gap-1.5">
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${soon ? 'bg-acc' : 'bg-transparent'}`}
              aria-hidden="true"
            />
            <ScheduleCell value={next} />
          </div>
        );
      },
    },
    {
      key: 'faculty',
      header: 'Faculty load',
      width: 160,
      sortable: true,
      render: (b) => {
        const list = (b.teachers || []).filter(Boolean);
        if (list.length === 0) {
          return (
            <div className="rounded-ctrl px-2.5 py-1.5 bg-inset border-l-4 border-l-bad">
              <p className="text-fine font-semibold leading-tight text-bad-ink">No teacher assigned</p>
              <p className="text-micro leading-tight text-ink-3 mt-0.5">Nobody can open this cohort</p>
            </div>
          );
        }
        return (
          <div className="space-y-1">
            {list.slice(0, 2).map((t) => {
              const load = loadById.get(Number(t.id));
              return (
                <div key={t.id} className="flex items-center gap-1.5 min-w-0">
                  <StatusCell label={t.name} toneName="ok" className="min-w-0" />
                  {load && (
                    <Tooltip
                      label={`${load.name} teaches ${load.batches} batch(es), ${load.live} of them active, ${load.students} enrolled student(s)`}
                      side="bottom"
                    >
                      <span
                        className={`shrink-0 text-micro font-mono tabular-nums px-1.5 py-0.5 rounded ${
                          load.batches >= 5 ? 'bg-inset border-l-2 border-l-warn text-warn-ink' : 'text-ink-4'
                        }`}
                      >
                        {load.batches}×
                      </span>
                    </Tooltip>
                  )}
                </div>
              );
            })}
            {list.length > 2 && (
              <p className="text-micro text-ink-4">+{list.length - 2} more</p>
            )}
          </div>
        );
      },
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      width: 120,
      render: (b) => (
        <div className="inline-flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
          <SendEmailButton batchId={b.id} iconOnly title="Email this batch in one click" />
          <Button size="xs" onClick={() => navigate(`/admin/batches/${b.id}`)}>Manage</Button>
          {canWrite('batches') && !isPartner && (
            <Tooltip label={`Delete “${b.name}”`}>
              <button
                onClick={() => handleDeleteBatch(b.id)}
                aria-label={`Delete ${b.name}`}
                className="p-1.5 text-ink-3 hover:text-bad hover:bg-bad-tint active:bg-bad-tint rounded-ctrl transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bad/40"
              >
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" strokeWidth={2} viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </button>
            </Tooltip>
          )}
        </div>
      ),
    },
  ];

  // Counts come from the full loaded list, so they do not flicker as the other
  // facets change — the way a tab count is normally read.
  const tabNow = new Date();
  const batchTabOptions = BATCH_TABS.map((t) => ({
    value: t.key,
    label: t.label,
    count: t.key === 'all'
      ? allBatches.length
      : allBatches.filter((b) => matchesTab(b, t.key, tabNow)).length,
    dot: t.key === 'live' ? 'ok' : t.key === 'upcoming' ? 'info' : t.key === 'demo' ? 'warn' : undefined,
  }));

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div className="min-w-0">
            <p className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4 mb-1">Academic Management</p>
            <h1 className="text-page-title font-bold text-ink font-display break-words">
              {isPartner ? 'My Assigned Batches' : 'Batches'}
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              {isPartner ? 'View and monitor your assigned batch ecosystems' : 'Manage cohort schedules, teachers, and student rosters'}
            </p>
          </div>
          {canWrite('batches') && !isPartner && (
            <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end shrink-0">
              <Button className="w-full sm:w-auto" onClick={() => setShowCreateModal(true)} size="sm">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2.5">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                </svg>
                Create Batch
              </Button>
            </div>
          )}
        </div>

        {/* Batch Type Segmented Pill Bar — wraps instead of scrolling the page */}
        <div className="max-w-full">
          <Segmented
            ariaLabel="Filter batches by type"
            size="sm"
            className="flex-wrap max-w-full"
            value={filters.tab || 'all'}
            onChange={(tab) => applyFilters({ tab })}
            options={batchTabOptions}
          />
        </div>

        {/* Portfolio pulse — the institute's cohort health as four rings and one
            bar. Derived from the list the page already fetched, so it costs
            nothing extra and can never disagree with the rows below it. */}
        {allBatches.length > 0 && (
          <Card className="p-0 overflow-hidden" padded={false}>
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-hair">
              <div className="px-5 py-4 flex items-center gap-3">
                <ProgressRing
                  value={portfolio.seatPct ?? 0}
                  size={72}
                  stroke={9}
                  tone="info"
                  label={portfolio.seatPct === null ? '—' : `${portfolio.seatPct}%`}
                  ariaLabel={`Seats filled: ${portfolio.seats} of ${portfolio.capacity || 'no cap'}`}
                />
                <div className="min-w-0">
                  <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4">Seats filled</p>
                  <p className="text-body-lg font-bold text-ink tabular-nums leading-tight mt-0.5">
                    <AnimatedNumber value={portfolio.seats} className="text-ink" />
                    <span className="text-micro font-normal text-ink-3">
                      {' '}/ {portfolio.capacity > 0 ? <AnimatedNumber value={portfolio.capacity} className="text-ink-3" /> : 'no cap'}
                    </span>
                  </p>
                  <p className="text-micro text-ink-3 mt-0.5 truncate">
                    across {portfolio.cohorts} cohort{portfolio.cohorts === 1 ? '' : 's'}
                    {portfolio.paused > 0 ? ` · ${portfolio.paused} paused` : ''}
                  </p>
                </div>
              </div>

              <div className="px-5 py-4 flex items-center gap-3">
                <ProgressRing
                  value={portfolio.attendancePct ?? 0}
                  size={72}
                  stroke={9}
                  tone="ok"
                  label={portfolio.attendancePct === null ? '—' : `${portfolio.attendancePct}%`}
                  ariaLabel="Weighted cohort attendance over the last 60 days"
                />
                <div className="min-w-0">
                  <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4">Attendance</p>
                  <p className="text-body-lg font-bold text-ink tabular-nums leading-tight mt-0.5">
                    {portfolio.attendancePct === null ? 'No classes held' : `${portfolio.attendancePct}%`}
                  </p>
                  <p className="text-micro text-ink-3 mt-0.5 truncate">
                    weighted by students · last 60 days
                  </p>
                </div>
              </div>

              <div className="px-5 py-4 flex items-center gap-3">
                <ProgressRing
                  value={portfolio.collectionPct ?? 0}
                  size={72}
                  stroke={9}
                  tone="lilac"
                  label={portfolio.collectionPct === null ? '—' : `${portfolio.collectionPct}%`}
                  ariaLabel="Share of expected fees collected"
                />
                <div className="min-w-0">
                  <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4">Fee collection</p>
                  <p className="text-body-lg font-bold text-ink tabular-nums leading-tight mt-0.5">
                    {portfolio.outstanding > 0 ? fmtINR(portfolio.outstanding) : 'Fully collected'}
                  </p>
                  <p className="text-micro text-ink-3 mt-0.5 truncate">
                    outstanding · {fmtINR(portfolio.collected)} in
                  </p>
                </div>
              </div>

              <div className="px-5 py-4 flex items-center gap-3">
                <ProgressRing
                  value={portfolio.avgScore ?? 0}
                  size={72}
                  stroke={9}
                  tone="warn"
                  label={portfolio.avgScore === null ? '—' : `${portfolio.avgScore}%`}
                  ariaLabel="Average graded test score across the cohorts"
                />
                <div className="min-w-0">
                  <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4">Test average</p>
                  <p className="text-body-lg font-bold text-ink tabular-nums leading-tight mt-0.5">
                    {portfolio.avgScore === null ? 'Nothing graded yet' : `${portfolio.avgScore}%`}
                  </p>
                  <p className="text-micro text-ink-3 mt-0.5 truncate">
                    {portfolio.nextSeven} cohort{portfolio.nextSeven === 1 ? '' : 's'} classing this week
                  </p>
                </div>
              </div>
            </div>

            {/* The money that is actually stuck, and who is carrying the most
                students — the two things that turn this list into a decision. */}
            <div className="grid grid-cols-1 lg:grid-cols-2 border-t border-hair divide-y lg:divide-y-0 lg:divide-x divide-hair">
              <div className="px-5 py-4">
                <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4 mb-2">
                  Where the money is stuck
                </p>
                <div className="flex flex-wrap gap-2">
                  <span className="inline-flex items-center gap-1.5 rounded-ctrl px-2.5 py-1.5 bg-inset border-l-4 border-l-bad">
                    <span className="text-fine font-semibold text-bad-ink tabular-nums">{portfolio.lockedStudents}</span>
                    <span className="text-micro text-ink-3">students locked on dues</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-ctrl px-2.5 py-1.5 bg-inset border-l-4 border-l-warn">
                    <span className="text-fine font-semibold text-warn-ink tabular-nums">{portfolio.duesStudents}</span>
                    <span className="text-micro text-ink-3">with an open instalment</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-ctrl px-2.5 py-1.5 bg-inset border-l-4 border-l-acc">
                    <span className="text-fine font-semibold text-acc-ink tabular-nums">{portfolio.openDoubts}</span>
                    <span className="text-micro text-ink-3">doubts still open</span>
                  </span>
                </div>
              </div>

              <div className="px-5 py-4">
                <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4 mb-2">
                  Faculty load — who is carrying the most
                </p>
                {teacherLoad.length === 0 ? (
                  <p className="text-fine text-ink-3">
                    No teacher is assigned to any cohort yet. Until one is, none of them can hold a class.
                  </p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {teacherLoad.slice(0, 5).map((t) => {
                      const heaviest = t.batches >= 5;
                      return (
                        <Tooltip
                          key={t.id}
                          label={`${t.name}: ${t.batches} batch(es), ${t.live} active, ${t.students} enrolled students`}
                          side="bottom"
                        >
                          <span
                            className={`inline-flex items-center gap-1.5 rounded-ctrl px-2.5 py-1.5 bg-inset border-l-4 ${
                              heaviest ? 'border-l-warn' : 'border-l-ok'
                            }`}
                          >
                            <span className="text-fine font-semibold text-ink truncate max-w-[160px]">{t.name}</span>
                            <span className={`text-micro font-mono tabular-nums ${heaviest ? 'text-warn-ink' : 'text-ink-3'}`}>
                              {t.batches}×&nbsp;·&nbsp;{t.students} students
                            </span>
                            {/* The sentence a `title` used to own: hover-only
                                information is not available to a keyboard or a
                                screen reader, so the same words are in the
                                tree as well. */}
                            <span className="sr-only">
                              {`${t.name}: ${t.batches} batches, ${t.live} active, ${t.students} enrolled students`}
                            </span>
                          </span>
                        </Tooltip>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </Card>
        )}

        {/* Sort control: the grid headers are clickable too, but a director who
            wants "the six worst cohorts" should not have to guess which header. */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Rank cohorts by</span>
          <Segmented
            ariaLabel="Sort the cohort list"
            size="sm"
            className="flex-wrap max-w-full"
            value={sort.key || 'attention'}
            onChange={(key) => setSort((prev) => ({ key, dir: prev.key === key ? prev.dir : 'desc' }))}
            options={[
              { value: 'attention', label: 'Needs follow-up' },
              { value: 'name', label: 'Name' },
              { value: 'seats', label: 'Seat fill' },
              { value: 'attendance', label: 'Attendance' },
              { value: 'outstanding', label: 'Dues outstanding' },
              { value: 'next', label: 'Next class' },
            ]}
          />
        </div>

        <Card className="p-3">
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
            <Select
              aria-label="Filter batches by course"
              size="sm"
              value={filters.language}
              onChange={e => applyFilters({ language: e.target.value, level: '', teacher: '' })}
              options={[
                { value: '', label: 'All Courses' },
                ...filterLanguages.map(l => ({ value: l, label: l })),
              ]}
            />
            <Select
              aria-label="Filter batches by sub-course"
              size="sm"
              value={filters.level}
              onChange={e => applyFilters({ level: e.target.value })}
              options={[
                { value: '', label: 'All Sub-Courses' },
                ...filterLevels.map(l => ({ value: l, label: l })),
              ]}
            />
            <Select
              aria-label="Filter batches by teacher"
              size="sm"
              value={filters.teacher}
              onChange={e => applyFilters({ teacher: e.target.value })}
              options={[
                { value: '', label: 'All Teachers' },
                ...filterTeachers.map(t => ({ value: t.id, label: t.name })),
              ]}
            />
            <Select
              aria-label="Filter batches by active status"
              size="sm"
              value={filters.is_active}
              onChange={e => applyFilters({ is_active: e.target.value })}
              options={[
                { value: '', label: 'All Status' },
                { value: 'true', label: 'Active' },
                { value: 'false', label: 'Inactive' },
              ]}
            />
            <div className="relative col-span-2 sm:col-span-1">
              <label htmlFor="batches-filter-search" className="sr-only">Search batches by name</label>
              <input
                id="batches-filter-search"
                type="search"
                value={filters.search}
                onChange={e => applyFilters({ search: e.target.value })}
                placeholder="Search batches..."
                className="w-full h-9 pl-9 pr-3 text-xs rounded-ctrl border border-hair bg-card text-ink placeholder:text-ink-4 focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc-tint"
              />
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-3">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 pt-2.5 mt-2.5 border-t border-hair">
            <span className="text-micro font-medium text-ink-3" aria-live="polite">
              {filteredBatches.length === 0
                ? 'No batches match these filters'
                : `Showing ${from}–${to} of ${filteredBatches.length} batch${filteredBatches.length === 1 ? '' : 'es'}`}
            </span>
            {/* A director with sixty cohorts wants them all on one screen. The
                size is remembered per list, so it is set once. */}
            <div className="flex items-center gap-1.5">
              <span className="eyebrow text-ink-4">Rows</span>
              <div className="w-16">
                <Select
                  aria-label="Cohorts shown per page"
                  size="sm"
                  className="text-micro font-mono"
                  value={pageSize}
                  onChange={(e) => setPageSize(Number(e.target.value))}
                  options={sizes.map((n) => ({ value: n, label: n }))}
                />
              </div>
            </div>
            {(filters.language || filters.level || filters.is_active || filters.teacher || filters.search) ? (
              <button
                type="button"
                onClick={resetFilters}
                className="text-micro font-semibold text-bad-ink hover:text-bad active:opacity-70 rounded-ctrl px-1 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bad/40 transition-colors cursor-pointer"
              >
                Clear filters
              </button>
            ) : null}
          </div>
        </Card>

        {/* Batches List */}
        {filteredBatches.length === 0 ? (
          <Card>
            <EmptyState
              icon={BookStackIcon}
              title={allBatches.length === 0 ? 'No batches found' : 'No batches match your filters'}
              helper={allBatches.length === 0 ? 'Create your first batch to start teaching.' : 'Try adjusting or clearing the filter criteria.'}
              action={allBatches.length === 0 && canWrite('batches') && !isPartner ? (
                <Button size="sm" onClick={() => setShowCreateModal(true)}>Create Batch</Button>
              ) : null}
            />
          </Card>
        ) : (
          <div className="space-y-3">
            <DataGrid
              ariaLabel="Cohorts"
              columns={batchColumns}
              rows={pagedBatches}
              rowKey="id"
              pagination={{
                page,
                per_page: pageSize,
                total: filteredBatches.length,
                total_pages: Math.max(1, Math.ceil(filteredBatches.length / pageSize)),
              }}
              onPage={setPage}
              onRowClick={openBatchPeek}
              sort={sort}
              onSort={onSort}
              mobilePrimary={(b) => (
                <div className="flex items-center justify-between gap-3">
                  <IdentityCell name={b.name} secondary={b.course_title} seed={b.id} />
                  <StatusCell label={b.is_active ? getBatchStatus(b).label : 'Paused'} toneName={b.is_active ? 'ok' : 'neutral'} />
                </div>
              )}
              mobileMeta={(b) => (
                <div className="space-y-2.5">
                  <CohortAttentionCell batch={b} />
                  {/* Two columns, not four: each ring is 46px plus its caption
                      and a 4-up grid needs ~260px of track before its own gaps,
                      which is wider than a 360px phone card. Four columns here
                      pushed the whole card into horizontal scroll. */}
                  <div className="grid grid-cols-2 gap-2">
                    <RingCell value={b.metrics?.attendance_pct ?? null} caption="Attendance" toneName="ok" />
                    <RingCell value={b.metrics?.collection_pct ?? null} caption="Fees" toneName="lilac" />
                    <SeatsCell batch={b} />
                    <div className="min-w-0">
                      <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4">Faculty</p>
                      <p className="text-fine text-ink-2 truncate">
                        {(b.teachers || []).filter(Boolean).length || 'None'}
                      </p>
                    </div>
                  </div>
                </div>
              )}
              empty={
                <EmptyState
                  icon={BookStackIcon}
                  title="No batches found"
                  helper="No cohorts match the current filters."
                />
              }
            />
          </div>
        )}

        {/* ── Create Batch Modal ── */}
        <Modal
          open={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          title="Create New Batch"
          subtitle="Configure batch schedule, course, sub-course, and faculty assignment"
          size="md"
        >
          <form onSubmit={handleCreateBatch} className="space-y-3.5">
            <Input
              label="Batch Name"
              required
              size="sm"
              value={createData.name}
              onChange={e => setCreateData({ ...createData, name: e.target.value })}
              placeholder="e.g. April 2026 Morning Cohort"
            />

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Select
                label="Course"
                required
                size="sm"
                value={createData.language_id}
                onChange={e => handleFormLanguageChange(e.target.value)}
              >
                <option value="">Select course...</option>
                {languages.map(l => <option key={l.id} value={l.id}>{l.icon} {l.name}</option>)}
              </Select>

              <Select
                label="Sub-Course"
                required
                size="sm"
                value={createData.level_id}
                onChange={e => handleFormLevelChange(e.target.value, createData.language_id)}
                disabled={!createData.language_id}
              >
                <option value="">{createData.language_id ? 'Select sub-course...' : 'Select course first'}</option>
                {formLevels.map(lv => (
                  <option key={lv.id} value={lv.id}>{lv.level}{lv.duration ? ` — ${lv.duration}` : ''}</option>
                ))}
              </Select>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Input
                label="Start Date"
                required
                type="date"
                size="sm"
                value={createData.start_date}
                onChange={e => setCreateData({ ...createData, start_date: e.target.value })}
              />

              {/* Demo expiry is already explained by the amber note below, so
                  the "defaults to 1 year" hint only shows for a real cohort. */}
              <Input
                label="End Date"
                type="date"
                size="sm"
                min={createData.start_date || undefined}
                value={createData.end_date}
                onChange={e => setCreateData({ ...createData, end_date: e.target.value })}
                hint={createData.is_demo_batch ? undefined : 'Leave blank to default to 1 year from start.'}
              />

              <Input
                label="Max Students"
                type="number"
                size="sm"
                min="1"
                max="100"
                value={createData.max_students}
                onChange={e => setCreateData({ ...createData, max_students: parseInt(e.target.value) })}
              />
            </div>

            {createData.is_demo_batch && (
              <Alert tone="warn">Demo batches automatically expire exactly 48 hours after start date.</Alert>
            )}

            <div>
              <p className="mb-1.5 text-label-sm font-semibold text-ink-2">Assign Teacher (optional)</p>
              {!createData.language_id || !createData.level_id ? (
                <div className="w-full h-9 px-3 rounded-ctrl border border-hair text-xs bg-inset text-ink-3 flex items-center">
                  Select course and sub-course first
                </div>
              ) : loadingTeachers ? (
                <div className="w-full h-9 px-3 rounded-ctrl border border-hair text-xs bg-inset text-ink-3 flex items-center">
                  <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                  Loading qualified teachers...
                </div>
              ) : (
                <Select
                  size="sm"
                  aria-label="Assign Teacher"
                  value={createData.teacher_id}
                  onChange={e => setCreateData({ ...createData, teacher_id: e.target.value })}
                >
                  <option value="">Select teacher...</option>
                  {filteredTeachers.map(t => (
                    <option key={t.id} value={t.id}>{t.name} ({t.email})</option>
                  ))}
                </Select>
              )}
            </div>

            <Textarea
              label="Description (optional)"
              rows={2}
              value={createData.description}
              onChange={e => setCreateData({ ...createData, description: e.target.value })}
              placeholder="Batch description..."
            />

            <div className="p-3 bg-inset rounded-ctrl border border-hair">
              <Checkbox
                className="w-full"
                checked={createData.is_demo_batch}
                onChange={e => setCreateData({ ...createData, is_demo_batch: e.target.checked })}
                label="Demo Batch"
                helper="Won't appear in the public course catalog."
              />
            </div>

            {!createData.is_demo_batch && (() => {
              const monthlyEval = validateMonthlyFormState({
                price: createData.price,
                monthlyAmount: createData.monthly_amount,
                enableMonthly: createData.enable_monthly,
                startDate: createData.start_date,
                endDate: createData.end_date,
                isDemo: false,
              });
              return (
                <div className="space-y-3 pt-1">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Input
                      label="Total Classes"
                      type="number"
                      size="sm"
                      required
                      min={1}
                      value={createData.total_classes}
                      onChange={(e) => setCreateData({ ...createData, total_classes: e.target.value })}
                    />
                    <Input
                      label="Full Batch Price (₹)"
                      type="number"
                      size="sm"
                      required
                      min={0}
                      className="font-mono"
                      value={createData.price}
                      onChange={(e) => setCreateData({ ...createData, price: parseFloat(e.target.value) || 0 })}
                    />
                  </div>

                  <div className="p-3 bg-inset rounded-ctrl border border-hair space-y-2.5">
                    <Checkbox
                      className="w-full"
                      checked={createData.enable_monthly}
                      onChange={e => setCreateData({
                        ...createData,
                        enable_monthly: e.target.checked,
                        monthly_amount: e.target.checked ? (createData.monthly_amount || 0) : 0,
                      })}
                      label="Enable Monthly Payment Option (EMI)"
                      helper="Students can pay either Full Price or exact whole-number Monthly EMIs."
                    />
                    {createData.enable_monthly && (
                      <div className="space-y-1.5">
                        <Input
                          label="Monthly Payment Amount (₹)"
                          type="number"
                          size="sm"
                          min={1}
                          required
                          className="font-mono"
                          value={createData.monthly_amount || ''}
                          onChange={(e) => setCreateData({ ...createData, monthly_amount: parseFloat(e.target.value) || 0 })}
                          placeholder="e.g. 5000 on ₹10,000 batch = 2 months"
                        />
                        {monthlyEval.ok && monthlyEval.months >= 2 ? (
                          <p className="text-micro font-semibold text-ok-ink font-mono">
                            ✓ Valid: {monthlyEval.months} Monthly EMIs × {fmtINR(monthlyEval.monthlyAmount)} = {fmtINR(createData.price)}
                          </p>
                        ) : !monthlyEval.ok ? (
                          <p className="text-micro font-semibold text-bad-ink">{monthlyEval.error}</p>
                        ) : (
                          <p className="text-micro text-ink-3">Enter a monthly amount that divides the full price cleanly (2+ months).</p>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="p-3 bg-inset rounded-ctrl border border-hair">
                    <Checkbox
                      className="w-full"
                      checked={createData.auto_record !== false}
                      onChange={e => setCreateData({ ...createData, auto_record: e.target.checked })}
                      label="Auto-Record Live Classes"
                      helper="Turn off for casual doubt/practice sessions to allow more concurrent classes on the server."
                    />
                  </div>
                </div>
              );
            })()}

            <div className="flex gap-2.5 pt-3">
              <Button type="submit" size="sm" className="flex-1" loading={creating}>Create Batch</Button>
              <Button type="button" size="sm" variant="secondary" className="flex-1" onClick={() => setShowCreateModal(false)}>Cancel</Button>
            </div>
          </form>
        </Modal>

        {/* ── Edit Batch Modal ── */}
        <Modal
          open={!!editingBatch}
          onClose={() => setEditingBatch(null)}
          title="Edit Batch"
          subtitle="Language and level cannot be changed after creation"
          size="md"
        >
          <form onSubmit={handleUpdateBatch} className="space-y-3.5">
            <Input
              label="Batch Name"
              required
              size="sm"
              value={editData.name}
              onChange={e => setEditData({ ...editData, name: e.target.value })}
            />

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Input
                label="Start Date"
                required
                type="date"
                size="sm"
                value={editData.start_date}
                onChange={e => setEditData({ ...editData, start_date: e.target.value })}
              />
              <Input
                label="End Date"
                required
                type="date"
                size="sm"
                min={editData.start_date || undefined}
                value={editData.end_date}
                onChange={e => setEditData({ ...editData, end_date: e.target.value })}
              />
              <Input
                label="Max Students"
                type="number"
                size="sm"
                min="1"
                max="100"
                value={editData.max_students}
                onChange={e => setEditData({ ...editData, max_students: parseInt(e.target.value) })}
              />
            </div>

            <Select
              label="Assign / Change Teacher"
              size="sm"
              value={editData.teacher_id}
              onChange={e => setEditData({ ...editData, teacher_id: e.target.value })}
            >
              <option value="">Keep current teacher</option>
              {teachers.map(t => (
                <option key={t.id} value={t.id}>{t.name} ({t.email})</option>
              ))}
            </Select>

            {!editingBatch?.is_demo_batch && (() => {
              const editMonthlyEval = validateMonthlyFormState({
                price: editData.price,
                monthlyAmount: editData.monthly_amount,
                enableMonthly: editData.enable_monthly,
                startDate: editData.start_date,
                endDate: editData.end_date,
                isDemo: false,
              });
              return (
                <div className="space-y-3 pt-1">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Input
                      label="Total Classes"
                      type="number"
                      size="sm"
                      min={1}
                      value={editData.total_classes}
                      onChange={(e) => setEditData({ ...editData, total_classes: e.target.value })}
                    />
                    <Input
                      label="Full Batch Price (₹)"
                      type="number"
                      size="sm"
                      min={0}
                      className="font-mono"
                      value={editData.price}
                      onChange={(e) => setEditData({ ...editData, price: parseFloat(e.target.value) || 0 })}
                      hint="Applies to new enrollments only; existing students stay locked at their agreed price."
                    />
                  </div>
                  <div className="p-3 bg-inset rounded-ctrl border border-hair space-y-2">
                    <Checkbox
                      className="w-full"
                      checked={editData.enable_monthly}
                      onChange={e => setEditData({
                        ...editData,
                        enable_monthly: e.target.checked,
                        monthly_amount: e.target.checked ? (editData.monthly_amount || 0) : 0,
                      })}
                      label="Enable Monthly Payment Option (EMI)"
                    />
                    {editData.enable_monthly && (
                      <div className="space-y-1.5">
                        <Input
                          label="Monthly Payment Amount (₹)"
                          type="number"
                          size="sm"
                          min={1}
                          required
                          className="font-mono"
                          value={editData.monthly_amount || ''}
                          onChange={(e) => setEditData({ ...editData, monthly_amount: parseFloat(e.target.value) || 0 })}
                        />
                        {editMonthlyEval.ok && editMonthlyEval.months >= 2 ? (
                          <p className="text-micro font-semibold text-ok-ink font-mono">
                            ✓ Valid: {editMonthlyEval.months} Monthly EMIs × {fmtINR(editMonthlyEval.monthlyAmount)}
                          </p>
                        ) : !editMonthlyEval.ok ? (
                          <p className="text-micro font-semibold text-bad-ink">{editMonthlyEval.error}</p>
                        ) : null}
                      </div>
                    )}
                  </div>
                  <div className="p-3 bg-inset rounded-ctrl border border-hair">
                    <Checkbox
                      className="w-full"
                      checked={editData.auto_record !== false}
                      onChange={e => setEditData({ ...editData, auto_record: e.target.checked })}
                      label="Auto-Record Live Classes"
                    />
                  </div>
                </div>
              );
            })()}

            <div className="flex gap-2.5 pt-3">
              <Button type="submit" size="sm" className="flex-1" loading={updating}>Update Batch</Button>
              <Button type="button" size="sm" variant="secondary" className="flex-1" onClick={() => setEditingBatch(null)}>Cancel</Button>
            </div>
          </form>
        </Modal>

        {/* ── Send Note Modal ── */}
        <Modal
          open={showNoteModal && !!noteBatch}
          onClose={() => setShowNoteModal(false)}
          title="Send Note to Batch"
          subtitle={`Broadcast announcement to all students in ${noteBatch?.name || ''}`}
          size="md"
        >
          <form onSubmit={handleSendNote} className="space-y-3.5">
            <Input
              label="Title"
              required
              size="sm"
              value={noteTitle}
              onChange={e => setNoteTitle(e.target.value)}
              placeholder="e.g. Class Schedule Change"
            />
            <Textarea
              label="Message"
              required
              rows={4}
              value={noteMessage}
              onChange={e => setNoteMessage(e.target.value)}
              placeholder="Enter note contents..."
            />
            <div className="flex gap-2.5 pt-3">
              <Button type="submit" size="sm" className="flex-1" loading={sendingNote}>Send Note</Button>
              <Button type="button" size="sm" variant="secondary" className="flex-1" onClick={() => setShowNoteModal(false)}>Cancel</Button>
            </div>
          </form>
        </Modal>

        {/* Row click → cohort health, without leaving the list. */}
        <RecordDrawer
          open={peek.open}
          onClose={() => setPeek((prev) => ({ ...prev, open: false }))}
          loading={peek.loading}
          error={peek.error}
          data={peek.data}
          onRetry={peek.row ? () => openBatchPeek(peek.row) : undefined}
          actions={peek.row ? (
            <>
              <Button size="sm" onClick={() => navigate(`/admin/batches/${peek.row.id}`)}>Manage cohort</Button>
              {canAnnouncements && (
                <Button size="sm" variant="secondary" onClick={() => { setPeek((p) => ({ ...p, open: false })); openNoteModal(peek.row); }}>
                  Send note
                </Button>
              )}
              {canWrite('batches') && !isPartner && (
                <>
                  <Button size="sm" variant="outline" onClick={() => { setPeek((p) => ({ ...p, open: false })); handleEditBatch(peek.row); }}>
                    Edit
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => { setPeek((p) => ({ ...p, open: false })); handleToggleActive(peek.row); }}
                  >
                    {peek.row.is_active ? 'Pause' : 'Resume'}
                  </Button>
                </>
              )}
            </>
          ) : null}
        />
      </div>
    </DashboardLayout>
  );
}
