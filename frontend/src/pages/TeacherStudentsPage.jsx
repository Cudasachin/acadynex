import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import CohortPicker from '../components/CohortPicker';
import StatBand from '../components/StatBand';
import Badge from '../components/Badge';
import Button from '../components/Button';
import Segmented from '../components/Segmented';
import EmptyState from '../components/EmptyState';
import { SkeletonListPage, SkeletonTable } from '../components/Skeleton';
import StudentProfileModal from '../components/StudentProfileModal';
import SendEmailButton from '../components/SendEmailButton';
import StudentDetailDrawer from '../components/StudentDetailDrawer';
import LearningAnalyticsPanel from '../components/LearningAnalyticsPanel';
import usePagedFilter from '../hooks/usePagedFilter';
import DataGrid from '../components/data/DataGrid';
import RecordDrawer from '../components/data/RecordDrawer';
import { IdentityCell, MetricCell, StatusCell, DateCell } from '../components/data/cells';
import { MiniBar } from '../components/data/micro';
import Select from '../components/ui/Select';
import ProgressRing from '../components/gamify/ProgressRing';
import AnimatedNumber from '../components/gamify/AnimatedNumber';
import { UsersIcon, SearchIcon, XIcon, TargetIcon, ClockIcon } from '../components/Icon';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Parse a timestamp field defensively, and keep "absent" separate from
 * "unreadable". A roster row can carry `last_active` as `{}` (the privacy
 * middleware used to rebuild every object value with a spread, which flattens a
 * Date) — treating that as "never seen" would accuse half the cohort of being
 * absent. Unknown must read as unknown.
 */
function asDate(value) {
  if (value === null || value === undefined || value === '') return { present: false, date: null };
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return { present: true, date: null };
  return { present: true, date: d };
}

/** True only when we can actually see no recent activity. */
function isStale(value, days = 14) {
  const { present, date } = asDate(value);
  if (!present) return true;
  if (!date) return false;
  return (Date.now() - date.getTime()) / DAY_MS >= days;
}

/**
 * Read one row and answer the only question a teacher has: what do I do about
 * this child next? The rules are ordered, so exactly one action wins — no
 * credits before thinning credits, thinning credits before attendance. Money is
 * deliberately absent: the fee ledger is an office concern, and the API does
 * not send it to a teacher in the first place.
 */
function nextAction(s) {
  const m = s.metrics || {};
  const deactivated = s.status === 'deactivated' || s.status === 'suspended' || s.is_suspended;
  const credits = s.remaining_units === undefined || s.remaining_units === null || s.remaining_units === ''
    ? null
    : Number(s.remaining_units);
  const att = m.attendance_pct === null || m.attendance_pct === undefined ? null : Number(m.attendance_pct);
  const score = m.avg_score_pct === null || m.avg_score_pct === undefined ? null : Number(m.avg_score_pct);
  const doubts = Number(m.open_doubts) || 0;
  const { date: joinedAt } = asDate(m.last_active);
  const away = joinedAt
    ? Math.max(0, Math.floor((Date.now() - joinedAt.getTime()) / DAY_MS))
    : null;

  if (deactivated) {
    return { level: 'warn', key: 'deactivated', label: 'Restore enrolment', detail: 'Marked inactive in this cohort' };
  }
  if (credits !== null && Number.isFinite(credits) && credits <= 0) {
    return { level: 'bad', key: 'credits', label: 'No credits left', detail: 'Unblock before the next session' };
  }
  if (credits !== null && Number.isFinite(credits) && credits <= 2) {
    return { level: 'warn', key: 'low_credits', label: 'Credits running out', detail: `${credits} class${credits === 1 ? '' : 'es'} left` };
  }
  if (att !== null && att < 60) {
    return { level: 'bad', key: 'attendance', label: 'Call the parent', detail: `Attended ${Math.round(att)}% of this cohort` };
  }
  if (att !== null && att < 80) {
    return { level: 'warn', key: 'attendance', label: 'Attendance slipping', detail: `${Math.round(att)}% over the last window` };
  }
  if (doubts > 0) {
    return { level: 'info', key: 'doubts', label: `Answer ${doubts} doubt${doubts === 1 ? '' : 's'}`, detail: 'Waiting on you in this batch' };
  }
  if (away !== null && away >= 14) {
    return { level: 'warn', key: 'silent', label: 'Re-engage', detail: `No class joined for ${away} days` };
  }
  if (score !== null && score < 50) {
    return { level: 'warn', key: 'score', label: 'Set up a PTM', detail: `Averaging ${Math.round(score)}% in tests` };
  }
  if (away === null && att === null && score === null) {
    return { level: 'info', key: 'new', label: 'First week — onboard', detail: 'No class, test or marks history yet' };
  }
  return { level: 'ok', key: 'clear', label: 'Nothing outstanding', detail: 'Attendance, marks and credits all in range' };
}

// Every class here is written out in full. Tailwind's scanner cannot see a
// composed name (`border-l-${level}` renders nothing at runtime).
const ACTION_SURFACE = {
  bad: 'bg-inset border-l-4 border-l-bad',
  warn: 'bg-inset border-l-4 border-l-warn',
  info: 'bg-inset border-l-4 border-l-acc',
  ok: 'bg-inset border-l-4 border-l-ok',
};
const ACTION_LABEL_INK = {
  bad: 'text-bad-ink',
  warn: 'text-warn-ink',
  info: 'text-acc-ink',
  ok: 'text-ok-ink',
};

/** The one-cell verdict: a coloured rail, a verb, and the reason under it. */
function ActionCell({ row, compact = false }) {
  const a = nextAction(row);
  return (
    <div className={`rounded-ctrl px-2.5 py-1.5 ${ACTION_SURFACE[a.level]}`}>
      <p className={`text-fine font-semibold leading-tight ${ACTION_LABEL_INK[a.level]}`}>{a.label}</p>
      {!compact && <p className="text-micro leading-tight text-ink-3 mt-0.5">{a.detail}</p>}
    </div>
  );
}

const ATTENTION_RANK = { bad: 3, warn: 2, info: 1, ok: 0 };

/** Client-side sort for a roster the server already returned in full. */
function sortValue(s, key) {
  const m = s.metrics || {};
  switch (key) {
    case 'name':
      return (s.name || s.student_name || '').toLowerCase();
    case 'attendance':
      return m.attendance_pct === null || m.attendance_pct === undefined ? -1 : Number(m.attendance_pct);
    case 'score':
      return m.avg_score_pct === null || m.avg_score_pct === undefined ? -1 : Number(m.avg_score_pct);
    case 'credits':
      return s.remaining_units === null || s.remaining_units === undefined ? -1 : Number(s.remaining_units);
    case 'last_active': {
      const { date } = asDate(m.last_active);
      return date ? date.getTime() : 0;
    }
    case 'attention':
      return ATTENTION_RANK[nextAction(s).level] ?? 0;
    default:
      return 0;
  }
}

/**
 * The 48px attendance ring. Null (a cohort with no classes yet) renders a quiet
 * em dash rather than a 0% ring, which would read as a truant child.
 * Tone names come from the shared registry (mint | amber | neutral) — there is
 * no `bad` tone there, so the severity of a low ring is carried by the action
 * rail next to it, not by inventing a colour.
 */
function AttendanceRing({ value, hint }) {
  const raw = value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Math.round(Number(value));
  const toneName = raw === null ? 'neutral' : raw >= 80 ? 'ok' : 'warn';
  return (
    <div className="flex items-center gap-2">
      <ProgressRing
        value={raw ?? 0}
        size={48}
        stroke={6}
        tone={toneName}
        label={raw === null ? '—' : `${raw}`}
        ariaLabel={raw === null ? 'No classes held for this student yet' : `Attendance ${raw} percent`}
      />
      <span className="text-micro leading-tight text-ink-4">{hint || 'last 60 days'}</span>
    </div>
  );
}

/** A labelled ring with a caption under it — the cohort-pulse cell. */
function PulseRing({ value, caption, sub, toneName = 'ok' }) {
  const n = value === null || value === undefined || !Number.isFinite(Number(value)) ? null : Math.round(Number(value));
  return (
    <div className="flex items-center gap-3 px-5 py-4 min-w-0">
      <ProgressRing
        value={n ?? 0}
        size={64}
        stroke={8}
        tone={toneName}
        label={n === null ? '—' : `${n}%`}
        ariaLabel={`${caption}: ${n === null ? 'no data yet' : `${n} percent`}`}
      />
      <div className="min-w-0">
        <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4 truncate">{caption}</p>
        <p className="text-body-sm font-semibold text-ink leading-tight mt-0.5">
          {n === null ? 'No data yet' : `${n}%`}
        </p>
        {sub && <p className="text-micro text-ink-3 mt-0.5 truncate">{sub}</p>}
      </div>
    </div>
  );
}

/**
 * One pass over the roster already in memory — the shape of the cohort. This is
 * deliberately NOT a server call: `/batches/:id/students?with=metrics` returns
 * the whole roster plus its metrics in the same round trip, so summarising it
 * here is free. A second endpoint would just re-read the same rows.
 */
function buildPulse(list) {
  const total = list.length;
  let attSum = 0;
  let attN = 0;
  let scoreSum = 0;
  let scoreN = 0;
  let lowCredits = 0;
  let silent = 0;
  let weakAttendance = 0;
  let openDoubts = 0;
  const actions = { bad: 0, warn: 0, info: 0, ok: 0 };

  list.forEach((s) => {
    const m = s.metrics || {};
    if (m.attendance_pct !== null && m.attendance_pct !== undefined) {
      attSum += Number(m.attendance_pct);
      attN += 1;
      if (Number(m.attendance_pct) < 80) weakAttendance += 1;
    }
    if (m.avg_score_pct !== null && m.avg_score_pct !== undefined) {
      scoreSum += Number(m.avg_score_pct);
      scoreN += 1;
    }
    const credits = Number(s.remaining_units);
    if (Number.isFinite(credits) && credits <= 2) lowCredits += 1;
    if (isStale(m.last_active)) silent += 1;
    openDoubts += Number(m.open_doubts) || 0;
    actions[nextAction(s).level] += 1;
  });

  return {
    total,
    avgAttendance: attN ? Math.round(attSum / attN) : null,
    attMeasured: attN,
    avgScore: scoreN ? Math.round(scoreSum / scoreN) : null,
    scoreMeasured: scoreN,
    lowCredits,
    silent,
    weakAttendance,
    openDoubts,
    actions,
    needsAttention: actions.bad + actions.warn,
  };
}

const QUICK_FILTERS = [
  { value: '', label: 'Everyone' },
  { value: 'attention', label: 'Needs action' },
  { value: 'low_credits', label: 'Low credits' },
  { value: 'weak_attendance', label: 'Weak attendance' },
  { value: 'silent', label: 'Silent 14d+' },
];

/**
 * Cohort pulse — three rings, one stacked action bar, and the chips that turn
 * a number into a filtered list. Everything clickable is a filter, so the
 * panel is a way INTO the grid rather than a picture sitting above it.
 */
function RosterPulse({ pulse, activeFilter, onQuickFilter }) {
  const segments = [
    { level: 'bad', count: pulse.actions.bad, cls: 'bg-bad' },
    { level: 'warn', count: pulse.actions.warn, cls: 'bg-warn' },
    { level: 'info', count: pulse.actions.info, cls: 'bg-acc' },
    { level: 'ok', count: pulse.actions.ok, cls: 'bg-ok' },
  ];
  const denominator = Math.max(1, pulse.total);

  return (
    <Card className="p-0 overflow-hidden" padded={false}>
      <div className="grid grid-cols-1 md:grid-cols-3 divide-y md:divide-y-0 md:divide-x divide-hair">
        <PulseRing
          caption="Cohort attendance"
          value={pulse.avgAttendance}
          toneName="ok"
          sub={pulse.attMeasured ? `${pulse.attMeasured} of ${pulse.total} measured` : 'No classes held yet'}
        />
        <PulseRing
          caption="Class credits"
          value={pulse.total ? Math.round(((pulse.total - pulse.lowCredits) / pulse.total) * 100) : null}
          toneName="lilac"
          sub={pulse.lowCredits ? `${pulse.lowCredits} student(s) at 2 credits or fewer` : 'Every student has credits to spare'}
        />
        <PulseRing
          caption="Test average"
          value={pulse.avgScore}
          toneName="info"
          sub={pulse.scoreMeasured ? `${pulse.scoreMeasured} of ${pulse.total} have a result` : 'No assessments graded yet'}
        />
      </div>

      {/* Who is actually waiting on the teacher, drawn as one bar. */}
      <div className="px-5 pt-4 pb-1">
        <div className="flex items-baseline justify-between gap-2 mb-2">
          <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4">
            What each row needs from you
          </p>
          <p className="text-micro text-ink-3">
            <span className="font-mono font-semibold text-ink tabular-nums">{pulse.needsAttention}</span>
            {' '}of {pulse.total} need an action
          </p>
        </div>
        <div
          className="flex h-2.5 w-full overflow-hidden rounded-full bg-tiledeep"
          role="img"
          aria-label={`${pulse.actions.bad} urgent, ${pulse.actions.warn} to watch, ${pulse.actions.info} to answer, ${pulse.actions.ok} clear`}
        >
          {segments.map((seg) => (
            <span
              key={seg.level}
              className={seg.cls}
              style={{ width: `${(seg.count / denominator) * 100}%` }}
              title={`${seg.count} · ${seg.level}`}
            />
          ))}
        </div>
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
          {segments.filter((s) => s.count > 0).map((seg) => (
            <span key={`lg-${seg.level}`} className="inline-flex items-center gap-1.5 text-micro text-ink-3">
              <span className={`w-2 h-2 rounded-full ${seg.cls}`} aria-hidden="true" />
              {seg.level === 'bad' ? 'Urgent' : seg.level === 'warn' ? 'Watch' : seg.level === 'info' ? 'Waiting on you' : 'Clear'}
              <span className="font-mono tabular-nums text-ink-2">{seg.count}</span>
            </span>
          ))}
        </div>
      </div>

      {/* The rings are decoration unless they can be clicked into a list. */}
      <div className="px-5 py-4 border-t border-hair">
        <div className="-mx-1 max-w-full overflow-x-auto px-1">
          <Segmented
            ariaLabel="Quick filter the roster by what needs doing"
            size="sm"
            className="w-max max-w-none"
            value={activeFilter}
            onChange={onQuickFilter}
            options={QUICK_FILTERS.map((f) => ({
              value: f.value,
              label: f.label,
              count: f.value === ''
                ? pulse.total
                : f.value === 'attention'
                  ? pulse.needsAttention
                  : f.value === 'low_credits'
                    ? pulse.lowCredits
                    : f.value === 'weak_attendance'
                      ? pulse.weakAttendance
                      : pulse.silent,
            }))}
          />
        </div>
      </div>
    </Card>
  );
}

/**
 * My students — the teacher's own roster with the same 360 view the principal
 * has. Teachers run PTMs; until now the progress card existed only inside the
 * admin directory, so a teacher answering "how is my child doing?" had nothing
 * on screen to open.
 *
 * Only batches the teacher is assigned to are listed: `GET /batches` returns the
 * teacher's own batches server-side, and `GET /batches/:id/students` re-checks
 * the assignment before returning a roster.
 */
export default function TeacherStudentsPage() {
  const [batches, setBatches] = useState([]);
  const [batchId, setBatchId] = useState('');
  const [students, setStudents] = useState([]);
  const [loadingBatches, setLoadingBatches] = useState(true);
  const [loadingRoster, setLoadingRoster] = useState(false);
  const [profileUserId, setProfileUserId] = useState(null);
  const [drawerStudent, setDrawerStudent] = useState(null);
  // Sorting the roster is a client-side read of rows the server already scored,
  // so a header click costs no round trip. `attention` puts whoever needs you
  // most urgently on page 1 — the default a teacher actually wants.
  const [sort, setSort] = useState({ key: 'attention', dir: 'desc' });
  // The peek drawer: one round trip per record, opened from a row.
  const [peek, setPeek] = useState({ open: false, loading: false, error: null, data: null, row: null });

  const onSort = useCallback((key) => {
    setSort((prev) => (prev.key === key
      ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
      : { key, dir: key === 'name' ? 'asc' : 'desc' }));
  }, []);

  // Pure loaders — no state. The effects below await them behind a
  // cancellation guard, so nothing is set synchronously (which cascades a
  // render) and a response that lands after the page has gone is dropped.
  const fetchBatches = useCallback(async () => {
    const { data } = await api.get('/batches');
    return (data.batches || data || []).filter((b) => b.is_active !== false);
  }, []);

  const applyBatches = useCallback((list) => {
    setBatches(list);
    setBatchId((prev) => {
      if (prev && list.some((b) => String(b.id) === String(prev))) return prev;
      if (list.length >= 1) return String(list[0].id);
      return '';
    });
  }, []);

  const fetchRoster = useCallback(async (targetBatchId) => {
    //  adds the per-row insight (attendance, averages) in the
    // same round trip; the page still renders the full roster, so this stays
    // unpaged.
    const { data } = await api.get(`/batches/${targetBatchId}/students`, { params: { with: 'metrics' } });
    return data.students || data || [];
  }, []);

  // Both effects await a promise chain rather than calling the loader
  // directly, so nothing is set synchronously (which cascades a render) and a
  // response that lands after the page has gone is dropped.
  useEffect(() => {
    let cancelled = false;
    fetchBatches()
      .then((list) => { if (!cancelled) applyBatches(list); })
      .catch(() => { if (!cancelled) toast.error('Could not load your batches'); })
      .finally(() => { if (!cancelled) setLoadingBatches(false); });
    return () => { cancelled = true; };
  }, [fetchBatches, applyBatches]);

  useEffect(() => {
    if (!batchId) return undefined;
    let cancelled = false;
    fetchRoster(batchId)
      .then((list) => { if (!cancelled) setStudents(list); })
      .catch((err) => {
        if (cancelled) return;
        setStudents([]);
        toast.error(err?.response?.data?.error || 'Could not load this roster');
      })
      .finally(() => { if (!cancelled) setLoadingRoster(false); });
    return () => { cancelled = true; };
  }, [batchId, fetchRoster]);

  // The sort happens above the paging hook, so the pager windows a sorted list
  // rather than re-sorting a page. Declared before `usePagedFilter` and well
  // above the loading return below — a hook under a conditional return is React
  // error #310.
  const sortedStudents = useMemo(() => {
    if (!sort.key) return students;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...students].sort((a, b) => {
      const av = sortValue(a, sort.key);
      const bv = sortValue(b, sort.key);
      if (av === bv) return String(a.name || '').localeCompare(String(b.name || ''));
      return av > bv ? dir : -dir;
    });
  }, [students, sort]);

  const {
    filters, setFilter,
    page, setPage, pageSize, setPageSize, sizes, paged, filtered,
    resetFilters, activeFilterCount,

  } = usePagedFilter(sortedStudents, {
    key: 'teacher-roster',
    schema: { search: '', status: '' },
    filter: (s, f) => {
      const act = nextAction(s);
      const credits = s.remaining_units === null || s.remaining_units === undefined
        ? null : Number(s.remaining_units);
      const att = s.metrics?.attendance_pct;

      if (f.status === 'attention') {
        if (act.level !== 'bad' && act.level !== 'warn') return false;
      } else if (f.status === 'low_credits') {
        if (!(credits !== null && Number.isFinite(credits) && credits <= 2)) return false;
      } else if (f.status === 'weak_attendance') {
        if (!(att !== null && att !== undefined && Number(att) < 80)) return false;
      } else if (f.status === 'silent') {
        if (!isStale(s.metrics?.last_active)) return false;
      } else if (f.status === 'active') {
        const isDeactivated = s.status === 'deactivated' || s.status === 'suspended' || s.is_suspended;
        if (isDeactivated) return false;
      } else if (f.status && s.status !== f.status) {
        return false;
      }

      if (f.search) {
        const q = f.search.toLowerCase();
        return (s.name || s.student_name || '').toLowerCase().includes(q)
          || String(s.roll_number || '').toLowerCase().includes(q)
          || (s.email || '').toLowerCase().includes(q)
          || String(s.phone || '').toLowerCase().includes(q);
      }
      return true;
    },
  });

  const batchName = batches.find((b) => String(b.id) === String(batchId))?.name || '';

  const openPeek = useCallback(async (row) => {
    const studentId = row.student_id ?? row.id;
    setPeek({ open: true, loading: true, error: null, data: null, row });
    try {
      const { data } = await api.get(`/batches/${batchId}/students/${studentId}/peek`);
      setPeek((prev) => (prev.row === row ? { ...prev, loading: false, data } : prev));
    } catch (err) {
      setPeek((prev) => (prev.row === row
        ? { ...prev, loading: false, error: err?.response?.data?.error || 'Could not load this student.' }
        : prev));
    }
  }, [batchId]);

  // A plain array, never useMemo: this page renders behind a conditional, and a
  // hook inserted here would change the hook order between renders (#310).
  // Every cell is a container — a ring, a bar, a rail — because a teacher
  // scanning 40 rows reads shapes, not prose.
  const rosterColumns = [
    {
      key: 'name',
      header: 'Student',
      sortable: true,
      render: (s) => (
        <IdentityCell
          name={s.name || s.student_name || 'Unnamed Student'}
          secondary={`${s.roll_number || 'No roll no.'}${s.email ? ` · ${s.email}` : ''}`}
          seed={s.id}
        />
      ),
    },
    {
      key: 'attention',
      header: 'Your next move',
      width: 210,
      sortable: true,
      render: (s) => <ActionCell row={s} />,
    },
    {
      key: 'attendance',
      header: 'Attendance',
      width: 140,
      sortable: true,
      render: (s) => (
        <AttendanceRing
          value={s.metrics?.attendance_pct ?? null}
          hint={s.metrics ? `${s.metrics.classes_attended}/${s.metrics.classes_applicable} in cohort` : 'no classes yet'}
        />
      ),
    },
    {
      key: 'score',
      header: 'Test average',
      width: 120,
      sortable: true,
      render: (s) => (
        <div className="min-w-0">
          <MetricCell
            value={s.metrics?.avg_score_pct ?? null}
            unit="%"
            toneName="lilac"
            hint={s.metrics?.assessments_taken ? `${s.metrics.assessments_taken} test(s) graded` : 'No tests yet'}
          />
          <MiniBar
            value={s.metrics?.avg_score_pct ?? 0}
            toneName={s.metrics?.avg_score_pct == null ? 'neutral' : Number(s.metrics.avg_score_pct) >= 75 ? 'ok' : 'warn'}
            className="mt-1 w-20"
          />
        </div>
      ),
    },
    {
      key: 'credits',
      header: 'Credits',
      width: 120,
      sortable: true,
      render: (s) => {
        const left = s.remaining_units !== undefined && s.remaining_units !== null ? Number(s.remaining_units) : null;
        const granted = s.granted_units !== undefined && s.granted_units !== null ? Number(s.granted_units) : null;
        const used = granted && left !== null ? Math.max(0, granted - left) : 0;
        return (
          <div className="min-w-0">
            <MetricCell
              value={left}
              unit="left"
              toneName={left !== null && left <= 2 ? 'warn' : 'info'}
              hint={granted ? `${used} of ${granted} used` : 'Unmetered'}
            />
            <MiniBar
              value={used}
              max={granted || 1}
              toneName={left !== null && left <= 2 ? 'warn' : 'info'}
              className="mt-1 w-20"
            />
          </div>
        );
      },
    },
    {
      key: 'last_active',
      header: 'Last seen',
      width: 110,
      sortable: true,
      render: (s) => {
        const v = s.metrics?.last_active ?? null;
        const { present, date } = asDate(v);
        // Unreadable (present but not a date) gets no dot at all: a warning
        // light we cannot justify is worse than no light.
        const stale = present && date ? (Date.now() - date.getTime()) / DAY_MS >= 14 : null;
        return (
          <div className="flex items-center gap-1.5">
            <span
              className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                stale === null ? 'bg-ink-4' : stale ? 'bg-warn' : 'bg-ok'
              }`}
              aria-hidden="true"
            />
            <DateCell value={date} empty={present ? 'Unknown' : 'Never'} />
          </div>
        );
      },
    },
    {
      key: 'actions',
      header: 'Open',
      align: 'right',
      width: 150,
      render: (s) => (
        <div className="inline-flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
          <Button
            size="xs"
            variant="primary"
            onClick={() => setDrawerStudent(s)}
            title="Open the full 360° student record"
            aria-label="Open the full 360° student record"
          >
            360°
          </Button>
          <Button size="xs" variant="ghost" onClick={() => setProfileUserId(s.student_id ?? s.id)}>Profile</Button>
          <SendEmailButton userId={s.student_id ?? s.id} iconOnly title="Email this student in one click" />
        </div>
      ),
    },
  ];

  // One pass, for the band above the grid. Plain call, not a hook — this sits
  // just above the loading return.
  const pulse = buildPulse(students);

  const kpiStats = [
    {
      label: 'Enrolled here',
      value: <AnimatedNumber value={students.length} className="text-ink" />,
      sub: `${batches.length} cohort${batches.length === 1 ? '' : 's'} assigned to you`,
      icon: UsersIcon,
      iconTone: 'acc',
    },
    {
      label: 'Needs an action',
      value: <AnimatedNumber value={pulse.needsAttention} className="text-ink" />,
      sub: `${pulse.actions.bad} urgent · ${pulse.actions.warn} to watch`,
      progress: students.length ? (pulse.needsAttention / students.length) * 100 : 0,
      icon: TargetIcon,
      iconTone: pulse.actions.bad > 0 ? 'bad' : 'neutral',
    },
    {
      label: 'Below 80% attendance',
      value: <AnimatedNumber value={pulse.weakAttendance} className="text-ink" />,
      sub: students.length ? `${pulse.attMeasured} of ${students.length} measured` : 'No classes held yet',
      progress: students.length ? (pulse.weakAttendance / students.length) * 100 : 0,
      icon: TargetIcon,
      iconTone: pulse.weakAttendance > 0 ? 'warn' : 'ok',
    },
    {
      label: 'Doubts waiting',
      value: <AnimatedNumber value={pulse.openDoubts} className="text-ink" />,
      sub: pulse.silent ? `${pulse.silent} not seen for 14+ days` : 'Everyone active recently',
      icon: ClockIcon,
      iconTone: pulse.openDoubts > 0 ? 'neutral' : 'ok',
    },
  ];

  if (loadingBatches) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto space-y-6">
          <SkeletonListPage rows={6} />
        </div>
      </DashboardLayout>
    );
  }

  const cohortOptions = batches.map((b) => ({
    id: b.id,
    name: b.name,
    meta: [b.course_title, [b.language, b.level].filter(Boolean).join(' · ')].filter(Boolean).join(' · '),
    count: b.student_count,
  }));

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page Header */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              INSTRUCTOR ROSTER
            </p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
              My Students
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              Every child in your cohorts at a glance — attendance, marks, credits and the one thing to do next.
              Rows you cannot see are cohorts you are not assigned to.
            </p>
          </div>
          <div className="flex items-center gap-2.5 shrink-0">
            <Badge variant="accent" dot>
              {batches.length} {batches.length === 1 ? 'Cohort' : 'Cohorts'}
            </Badge>
          </div>
        </div>

        {/* C01 Sliced KPI StatBand */}
        <StatBand stats={kpiStats} />

        {/* Cohort & Filter Control Bar */}
        <Card className="p-4 sm:p-5">
          {batches.length ? (
            <div className="min-w-0 space-y-4">
              <CohortPicker
                label="Assigned Cohorts"
                cohorts={cohortOptions}
                value={batchId}
                onChange={(id) => setBatchId(String(id))}
              />

              {batchId && (
                <div className="border-t border-hair pt-3">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
                    <div className="w-full min-w-0 sm:max-w-md">
                      <span className="mb-1.5 block text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">
                        Search
                      </span>
                      <div className="flex items-center gap-2">
                        <div className="relative min-w-0 flex-1">
                          <SearchIcon className="w-4 h-4 text-ink-4 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                          <input
                            type="text"
                            value={filters.search}
                            onChange={(e) => setFilter('search', e.target.value)}
                            placeholder="Find by name, roll no, or email…"
                            aria-label="Find a student"
                            className="h-10 w-full min-w-0 rounded-ctrl border border-hair bg-card pl-9 pr-9 text-xs text-ink placeholder:text-ink-4 focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc/15"
                          />
                          {filters.search && (
                            <button
                              type="button"
                              onClick={() => setFilter('search', '')}
                              aria-label="Clear search"
                              className="absolute right-1.5 top-1/2 grid h-7 w-7 -translate-y-1/2 place-items-center rounded-full text-ink-4 hover:bg-inset hover:text-ink cursor-pointer"
                            >
                              <XIcon className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                        {activeFilterCount > 0 && (
                          <Button
                            size="xs"
                            variant="ghost"
                            onClick={resetFilters}
                            className="h-10 shrink-0"
                            title="Clear the search and the status filter"
                          >
                            Clear
                          </Button>
                        )}
                      </div>
                    </div>

                    {/* The row sort is a real control now, so say what is on
                        screen rather than leaving the header arrows inert. */}
                    <div className="flex items-center gap-2">
                      <span className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">
                        Order rows by
                      </span>
                      <Segmented
                        ariaLabel="Sort the roster"
                        size="sm"
                        value={sort.key || 'attention'}
                        onChange={(key) => setSort((prev) => ({ key, dir: prev.key === key ? prev.dir : 'desc' }))}
                        options={[
                          { value: 'attention', label: 'Needs action' },
                          { value: 'name', label: 'Name' },
                          { value: 'attendance', label: 'Attendance' },
                          { value: 'credits', label: 'Credits' },
                          { value: 'last_active', label: 'Last seen' },
                        ]}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          ) : (
            <EmptyState
              icon={UsersIcon}
              title="No batches assigned yet"
              helper="Ask the office to add you as a teacher on a batch — rosters come from batch assignments."
            />
          )}
        </Card>

        {/* Cohort pulse — the shape of the roster, and the chips that turn each
            number into a filtered list. Derived from the rows already loaded. */}
        {batchId && students.length > 0 && (
          <RosterPulse
            pulse={pulse}
            activeFilter={filters.status || ''}
            onQuickFilter={(next) => setFilter('status', next)}
          />
        )}

        {/* Learning analytics — the pedagogical view: who in this cohort is
            slipping, and why. Scored on the server so the thresholds and the
            weights live in exactly one place. */}
        {batchId && (
          <LearningAnalyticsPanel
            batchId={batchId}
            onInspect={(studentId) => setProfileUserId(studentId)}
          />
        )}

        {/* Student Roster Table (C11) */}
        {batchId && (
          <Card className="p-0 overflow-hidden" padded={false}>
            <div className="flex flex-col gap-3 border-b border-hair px-4 py-3.5 sm:flex-row sm:items-center sm:justify-between sm:px-6 sm:py-4">
              <div className="min-w-0">
                <h3 className="truncate text-h5 font-semibold text-ink">
                  {batchName || 'Cohort Roster'}
                </h3>
                <p className="text-fine text-ink-3 mt-0.5">
                  Showing <span className="font-mono tabular-nums text-ink-2 font-semibold">{filtered.length}</span> of{' '}
                  <span className="font-mono tabular-nums text-ink-2 font-semibold">{students.length}</span> enrolled student(s)
                </p>
                <p className="mt-0.5 hidden text-micro text-ink-4 lg:block">
                  A row opens a quick peek · 360° opens the full student record.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {activeFilterCount > 0 && (
                  <Badge variant="accent" dot>
                    {activeFilterCount} filter{activeFilterCount === 1 ? '' : 's'} on
                  </Badge>
                )}
                {/* A 150-student cohort at 25 rows is six pages of scrolling to
                    find the four children who need a call. Rows per page is
                    remembered for this list. */}
                <Select
                  label="Rows"
                  aria-label="Students shown per page"
                  size="sm"
                  value={pageSize}
                  onChange={(e) => setPageSize(Number(e.target.value))}
                  className="h-8 px-2 rounded-ctrl border border-hair bg-card text-ink text-micro font-mono focus:outline-none focus:border-acc cursor-pointer"
                  wrapperClassName="inline-flex items-center gap-1.5"
                >
                  {sizes.map((n) => <option key={n} value={n}>{n}</option>)}
                </Select>
              </div>
            </div>

            {loadingRoster ? (
              <div className="p-4 sm:p-6">
                <SkeletonTable rows={5} cols={4} />
              </div>
            ) : students.length ? (
              filtered.length ? (
                <>
                  <DataGrid
                    ariaLabel="Cohort roster"
                    columns={rosterColumns}
                    rows={paged}
                    rowKey="id"
                    pagination={{
                      page,
                      per_page: pageSize,
                      total: filtered.length,
                      total_pages: Math.max(1, Math.ceil(filtered.length / pageSize)),
                    }}
                    onPage={setPage}
                    onRowClick={openPeek}
                    sort={sort}
                    onSort={onSort}
                    mobilePrimary={(s) => (
                      <div className="flex items-center justify-between gap-3">
                        <IdentityCell
                          name={s.name || s.student_name || 'Unnamed Student'}
                          secondary={`${s.roll_number || 'No roll no.'}${s.email ? ` · ${s.email}` : ''}`}
                        />
                        <StatusCell
                          label={s.status === 'deactivated' ? 'Paused' : 'Active'}
                          toneName={s.status === 'deactivated' ? 'warn' : 'ok'}
                        />
                      </div>
                    )}
                    mobileMeta={(s) => (
                      <div className="space-y-2.5">
                        <ActionCell row={s} compact />
                        <div className="grid grid-cols-3 gap-2">
                          <AttendanceRing value={s.metrics?.attendance_pct ?? null} hint="att." />
                          <MetricCell
                            value={s.metrics?.avg_score_pct ?? null}
                            unit="%"
                            toneName="lilac"
                            hint="tests"
                          />
                          <MetricCell
                            value={s.remaining_units ?? null}
                            unit="left"
                            toneName={Number(s.remaining_units) <= 2 ? 'warn' : 'info'}
                            hint="credits"
                          />
                        </div>
                      </div>
                    )}
                    empty={
                      <EmptyState
                        title="No matching students"
                        helper="Try clearing your search query or switching the status filter."
                      />
                    }
                  />
                </>
              ) : (
                <div className="p-6">
                  <EmptyState
                    title="No matching students"
                    helper="Try clearing your search query or switching the status filter."
                  />
                </div>
              )
            ) : (
              <div className="p-6">
                <EmptyState title="Nobody in this batch yet" />
              </div>
            )}
          </Card>
        )}

        {profileUserId && (
          <StudentProfileModal userId={profileUserId} onClose={() => setProfileUserId(null)} />
        )}

        {drawerStudent && (
          <StudentDetailDrawer
            open={!!drawerStudent}
            onClose={() => setDrawerStudent(null)}
            studentId={drawerStudent.student_id ?? drawerStudent.id}
            student={drawerStudent}
            batchId={batchId}
            batchName={batchName}
          />
        )}

        {/* Row click → the record's story, without leaving the roster. */}
        <RecordDrawer
          open={peek.open}
          onClose={() => setPeek((prev) => ({ ...prev, open: false }))}
          loading={peek.loading}
          error={peek.error}
          data={peek.data}
          onRetry={peek.row ? () => openPeek(peek.row) : undefined}
          actions={peek.row ? (
            <>
              <Button size="sm" onClick={() => { setPeek((p) => ({ ...p, open: false })); setProfileUserId(peek.row.student_id ?? peek.row.id); }}>
                Inspect profile
              </Button>
              <Button size="sm" variant="secondary" onClick={() => { setPeek((p) => ({ ...p, open: false })); setDrawerStudent(peek.row); }}>
                360° &amp; certificate
              </Button>
            </>
          ) : null}
        />
      </div>
    </DashboardLayout>
  );
}

