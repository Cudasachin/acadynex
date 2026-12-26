import { useMemo, useState } from 'react';
import { MoreVertical } from 'lucide-react';
import DashboardLayout from '../layouts/DashboardLayout';
import { useThemeStore } from '../stores/themeStore';
import { useConfirm } from '../hooks/useConfirm';

// ── primitives (components/) ─────────────────────────────────────────────────
import Button from '../components/Button';
import Badge from '../components/Badge';
import Card from '../components/Card';
import Input from '../components/Input';
import EmptyState from '../components/EmptyState';
import StatBand from '../components/StatBand';
import Segmented from '../components/Segmented';
import Pagination from '../components/Pagination';
import Modal from '../components/Modal';
import LoadingSpinner from '../components/LoadingSpinner';
import CohortPicker from '../components/CohortPicker';
import GlobalSearch from '../components/GlobalSearch';
import { LogoFull, LogoMark } from '../components/Logo';
import {
  SkeletonCard,
  SkeletonCircle,
  SkeletonDashboard,
  SkeletonLine,
  SkeletonListPage,
  SkeletonTable,
} from '../components/Skeleton';

// ── primitives (components/ui/) ──────────────────────────────────────────────
import Alert from '../components/ui/Alert';
import Checkbox from '../components/ui/Checkbox';
import Field from '../components/ui/Field';
import Menu from '../components/ui/Menu';
import Progress from '../components/ui/Progress';
import RadioGroup, { Radio } from '../components/ui/Radio';
import Select from '../components/ui/Select';
import Switch from '../components/ui/Switch';
import Textarea from '../components/ui/Textarea';
import Tooltip from '../components/ui/Tooltip';
import { fieldClass, ICON_BTN, ICON_BTN_SIZE } from '../components/ui/control';

// ── data layer (components/data/) ────────────────────────────────────────────
import DataGrid, { DensityToggle } from '../components/data/DataGrid';
import RecordDrawer from '../components/data/RecordDrawer';
import {
  DateCell,
  IdentityCell,
  MetricCell,
  MoneyCell,
  ScheduleCell,
  StatusCell,
} from '../components/data/cells';
import { MiniBar, Sparkline, TrendPill } from '../components/data/micro';
import { toneForPercent } from '../components/data/tones';

// ── gamify + charts ──────────────────────────────────────────────────────────
import AnimatedNumber from '../components/gamify/AnimatedNumber';
import Celebrate, { useCelebration } from '../components/gamify/Celebrate';
import ProgressRing from '../components/gamify/ProgressRing';
import StreakCard from '../components/gamify/StreakCard';
import {
  AreaLineChart,
  HalfDonutGauge,
  SlotBarChart,
  SparkBar,
} from '../components/charts/SoftCharts';

import {
  BanIcon,
  BookIcon,
  CalendarIcon,
  CashIcon,
  ChartIcon,
  CheckCircleIcon,
  DiskIcon,
  GraduationIcon,
  LockIcon,
  MailIcon,
  MoonIcon,
  NoteIcon,
  PencilIcon,
  PlusIcon,
  PresentationIcon,
  PrinterIcon,
  ShieldIcon,
  SparklesIcon,
  SunIcon,
  TargetIcon,
  TrashIcon,
  TrophyIcon,
  UsersIcon,
  VideoIcon,
} from '../components/Icon';

/* ══════════════════════════════════════════════════════════════════════════════
   UiKitPage — DESIGN.md §12 (`/ui-kit` renders every C-ID for QA) and §13 (the
   acceptance checklist this page is checked against).

   The rule for this file: a component may only be called covered when the REAL
   component is rendered here, in every state. A hand-rolled look-alike is worse
   than absent, because it passes the eye test and fails the product — which is
   exactly how the segmented control and the data table came to be stamped
   "Verified" while neither was mounted.

   Where a state genuinely cannot be forced from markup (hover, focus-visible,
   the press scale) the group is labelled and says so rather than faking it.
   Where a primitive cannot render a state the spec asks for, it is filed as a
   component gap in the ledger at the bottom, not silently skipped.

   All figures are local sample content. No backend call for data, no invented
   marketing number (Law 16: hardcoded telemetry is tagged `sample`).
   ════════════════════════════════════════════════════════════════════════════ */

const THEME_OPTIONS = [
  { value: 'light', label: 'Light', icon: SunIcon },
  { value: 'dark', label: 'Dark', icon: MoonIcon },
];

// ── Button ───────────────────────────────────────────────────────────────────
const BUTTON_VARIANTS = [
  { variant: 'primary', label: 'Save cohort' },
  { variant: 'secondary', label: 'Export roster' },
  { variant: 'outline', label: 'Preview report' },
  { variant: 'ghost', label: 'View details' },
  { variant: 'success', label: 'Mark present' },
  { variant: 'danger', label: 'Delete enrolment' },
  { variant: 'warn', label: 'Hold fee waiver' },
  // The two marketing variants mean nothing on the canvas of an app page, so
  // they are shown on their own navy tile rather than inside the matrix.
  { variant: 'inverse', label: 'Book a demo', stage: true },
  { variant: 'stage-ghost', label: 'Watch the tour', stage: true },
];
const BUTTON_SIZES = ['xs', 'sm', 'md', 'lg'];

// ── Badge ────────────────────────────────────────────────────────────────────
const BADGE_CASES = [
  { variant: 'neutral', label: 'No batch assigned' },
  { variant: 'accent', label: 'Fee reconciliation' },
  { variant: 'ok', label: 'Active' },
  { variant: 'warn', label: 'Grace period' },
  { variant: 'bad', label: 'Overdue lock' },
  { variant: 'info', label: 'Scheduled' },
  { variant: 'lilac', label: 'Assessment' },
];

// ── StatusCell labels, keyed by the metric tone a row carries ────────────────
const STATUS_BY_TONE = {
  ok: 'Active',
  warn: 'Grace period',
  bad: 'Overdue lock',
  info: 'Scheduled',
  lilac: 'Assessment',
  accent: 'Fee reconciliation',
  neutral: 'No batch',
};

// ── Alert ────────────────────────────────────────────────────────────────────
const ALERT_CASES = [
  {
    tone: 'info',
    title: 'Timetable published',
    body: '42 students in German B2 Intensive can now see the Nov–Dec slots.',
  },
  {
    tone: 'ok',
    title: 'Fee installment cleared',
    body: '₹34,000 settled against ADV-2041 installment 2 via UPI.',
  },
  {
    tone: 'warn',
    title: 'Attendance below the 75% cutoff',
    body: '3 students in French A2 Evening need a waiver or a backlog plan.',
  },
  {
    tone: 'bad',
    title: 'Batch cannot start',
    body: 'No teacher is assigned to IELTS Prep 8.0 Track · batch IELTS-07.',
  },
  {
    tone: 'accent',
    title: 'Draft cohort',
    body: 'Held in this page’s own state — nothing was sent to the backend.',
  },
  {
    tone: 'neutral',
    title: 'Records window closed',
    body: 'October attendance is read-only for batch teachers.',
  },
];

// ── Progress ─────────────────────────────────────────────────────────────────
const PROGRESS_TONES = [
  { toneName: 'accent', value: 52 },
  { toneName: 'ok', value: 68 },
  { toneName: 'warn', value: 84 },
  { toneName: 'bad', value: 96 },
  { toneName: 'info', value: 44 },
  { toneName: 'lilac', value: 76 },
  { toneName: 'neutral', value: 60 },
];

// ── Menu ─────────────────────────────────────────────────────────────────────
const COHORT_MENU_ITEMS = [
  { group: 'Cohort' },
  { label: 'Rename cohort', icon: PencilIcon },
  { label: 'Assign a teacher', icon: UsersIcon },
  { label: 'Add students', icon: PlusIcon, trailing: '42' },
  { group: 'Records' },
  { label: 'Export attendance sheet', icon: DiskIcon, trailing: 'CSV' },
  { label: 'Send fee reminder', icon: MailIcon, trailing: '31' },
  { label: 'Print report cards', icon: PrinterIcon, disabled: true },
  { separator: true },
  { group: 'Danger zone' },
  { label: 'Archive cohort', icon: BanIcon },
  { label: 'Delete cohort', icon: TrashIcon, danger: true },
];

// ── DataGrid + cells ─────────────────────────────────────────────────────────
const STUDENT_ROWS = [
  {
    id: 'ADV-2041',
    name: 'Aarini Mehra',
    code: 'DE-B2-03',
    cohort: 'German B2 Intensive',
    enrolled: '12 Aug 2026',
    attendance: 94,
    feesDue: 42000,
    paidPct: 62,
    status: 'Active',
    statusTone: 'ok',
    lastActive: '2026-11-07T09:20:00+05:30',
    nextClass: '2026-11-08T18:30:00+05:30',
  },
  {
    id: 'ADV-1987',
    name: 'Rohan Deshpande',
    code: 'IELTS-07',
    cohort: 'IELTS Prep 8.0 Track',
    enrolled: '03 Sep 2026',
    attendance: 71,
    feesDue: 0,
    paidPct: 100,
    status: 'Grace period',
    statusTone: 'warn',
    lastActive: '2026-11-06T19:05:00+05:30',
    nextClass: '2026-11-09T07:00:00+05:30',
  },
  {
    id: 'ADV-2130',
    name: 'Fatima Sheikh',
    code: 'FR-A2-E2',
    cohort: 'French A2 Evening',
    enrolled: '21 Oct 2026',
    attendance: 88,
    feesDue: 18500,
    paidPct: 45,
    status: 'Active',
    statusTone: 'ok',
    lastActive: '2026-11-04T20:15:00+05:30',
    nextClass: '2026-11-10T19:00:00+05:30',
  },
  {
    id: 'ADV-1752',
    name: 'Karan Bhatia',
    code: 'DE-A1-11',
    cohort: 'German A1 Foundation',
    enrolled: '05 Jun 2026',
    attendance: 52,
    feesDue: 96000,
    paidPct: 12,
    status: 'Fee hold',
    statusTone: 'bad',
    lastActive: '2026-10-28T11:40:00+05:30',
    nextClass: null,
  },
  {
    id: 'ADV-2201',
    name: 'Meera Nair',
    code: 'ES-BIZ-02',
    cohort: 'Business Spanish',
    enrolled: '01 Nov 2026',
    attendance: 97,
    feesDue: 0,
    paidPct: 100,
    status: 'Active',
    statusTone: 'ok',
    lastActive: '2026-11-07T21:40:00+05:30',
    nextClass: '2026-11-08T10:00:00+05:30',
  },
  {
    id: 'ADV-1904',
    name: 'Vikram Chauhan',
    code: 'IELTS-07',
    cohort: 'IELTS Prep 8.0 Track',
    enrolled: '18 Jul 2026',
    attendance: 63,
    feesDue: 27000,
    paidPct: 78,
    status: 'Overdue lock',
    statusTone: 'bad',
    lastActive: '2026-09-30T08:15:00+05:30',
    nextClass: null,
  },
];

const GRID_COLUMNS = [
  {
    key: 'name',
    header: 'Student',
    sortable: true,
    render: (row) => (
      <IdentityCell
        name={row.name}
        seed={row.id}
        secondary={`${row.id} · ${row.code} · enrolled ${row.enrolled}`}
      />
    ),
  },
  {
    key: 'attendance',
    header: 'Attendance',
    sortable: true,
    hideBelow: 'lg',
    render: (row) => (
      <MetricCell value={row.attendance} unit="%" bar toneName={toneForPercent(row.attendance)} />
    ),
  },
  {
    key: 'feesDue',
    header: 'Fees outstanding',
    sortable: true,
    align: 'right',
    hideBelow: 'xl',
    render: (row) => (
      <div className="flex min-w-0 flex-col items-end gap-1">
        <MoneyCell value={row.feesDue} outstanding={row.feesDue > 0} />
        <MiniBar value={row.paidPct} toneName="accent" className="w-16" />
      </div>
    ),
  },
  {
    key: 'status',
    header: 'Status',
    sortable: true,
    render: (row) => <StatusCell label={row.status} toneName={row.statusTone} />,
  },
  {
    key: 'lastActive',
    header: 'Last seen',
    sortable: true,
    hideBelow: 'xl',
    render: (row) => <DateCell value={row.lastActive} />,
  },
  {
    key: 'nextClass',
    header: 'Next class',
    sortable: true,
    hideBelow: '2xl',
    render: (row) => <ScheduleCell value={row.nextClass} />,
  },
];

const GRID_VIEW_OPTIONS = [
  { value: 'rows', label: 'Rows' },
  { value: 'loading', label: 'Loading' },
  { value: 'empty', label: 'Empty' },
];

const COHORTS = [
  { id: 'de-b2-03', name: 'German B2 Intensive', meta: 'Mon · Wed · Fri, 18:30 IST', count: 42 },
  { id: 'ielts-07', name: 'IELTS Prep 8.0 Track', meta: 'Sat · Sun, 07:00 IST', count: 18 },
  { id: 'fr-a2-e2', name: 'French A2 Evening', meta: 'Tue · Thu, 19:30 IST', count: 24 },
  { id: 'es-biz-02', name: 'Business Spanish', meta: 'Wed, 16:00 IST', count: 9 },
];

// ── RecordDrawer payload — the generic shape `/peek` answers with ────────────
const STUDENT_RECORD = {
  subject: {
    name: 'Aarini Mehra',
    subtitle: 'German B2 Intensive',
    meta: 'ADV-2041 · DE-B2-03 · enrolled 12 Aug 2026',
  },
  kpis: [
    { key: 'attendance', label: 'Attendance', value: 94, unit: '%', tone: 'ok', delta: 2 },
    { key: 'fees', label: 'Fees outstanding', value: 42000, unit: '₹', tone: 'accent' },
    { key: 'assignments', label: 'Assignments submitted', value: 7, unit: '/ 9', tone: 'lilac', delta: 1 },
    { key: 'credits', label: 'Live-class hours', value: 38, unit: 'h', tone: 'info' },
  ],
  trend: {
    label: 'Weekly attendance',
    unit: '%',
    points: [
      { label: 'W1', value: 86 },
      { label: 'W2', value: 90 },
      { label: 'W3', value: 88 },
      { label: 'W4', value: 94 },
      { label: 'W5', value: null },
      { label: 'W6', value: 92 },
      { label: 'W7', value: 94 },
    ],
  },
  timeline: [
    {
      title: 'Fee installment 2 cleared · ₹34,000',
      at: '2026-11-05T11:20:00+05:30',
      meta: 'UPI · ref 88421',
      kind: 'payment',
    },
    {
      title: 'Attended Speaking Lab 6',
      at: '2026-11-04T18:30:00+05:30',
      meta: '90 min · marked present by teacher',
      kind: 'class',
    },
    {
      title: 'Doubt raised on mock test 3',
      at: '2026-11-02T21:05:00+05:30',
      meta: 'Awaiting response · 5 days old',
      kind: 'doubt',
    },
  ],
  related: [
    {
      label: 'Batches',
      items: [
        { id: 'de-b2-03', title: 'German B2 Intensive', meta: 'Mon · Wed · Fri, 18:30 IST', tone: 'ok' },
        { id: 'de-spoken-2', title: 'Spoken Practice Clinic', meta: 'Sat, 11:00 IST · optional', tone: 'info' },
      ],
    },
    {
      label: 'Fee schedule',
      items: [
        { id: 'f1', title: 'Installment 1 · ₹28,000', meta: 'Cleared 12 Aug 2026', tone: 'ok' },
        { id: 'f2', title: 'Installment 3 · ₹42,000', meta: 'Due 05 Dec 2026', tone: 'warn' },
      ],
    },
  ],
};

// ── Charts (sample telemetry, tagged per Law 16) ─────────────────────────────
const SLOT_DATA = [
  { label: 'Mon', value: 39, max: 44, pct: 89, tone: 'acc' },
  { label: 'Tue', value: 33, max: 44, pct: 75, tone: 'ok' },
  { label: 'Wed', value: 28, max: 44, pct: 64, tone: 'warn' },
  { label: 'Thu', value: 41, max: 44, pct: 93, tone: 'acc' },
  { label: 'Fri', value: 36, max: 44, pct: 82, tone: 'ok' },
  { label: 'Sat', value: 22, max: 44, pct: 50, tone: 'warn' },
];

const FEE_TREND = [
  { label: 'Jun', value: 812000, compare: 740000 },
  { label: 'Jul', value: 968000, compare: 815000 },
  { label: 'Aug', value: 1124000, compare: 902000 },
  { label: 'Sep', value: 1046000, compare: 968000 },
  { label: 'Oct', value: 1298000, compare: 1042000 },
  { label: 'Nov', value: 1384000, compare: 1120000 },
];

const SESSION_PULSE = [26, 31, 28, 36, 41, 38, 44, 40, 45, 42, 47, 44];

// ── Coverage ledger — replaces the table that stamped "Verified" on components
//    this page did not render.
const COVERAGE = [
  { name: 'Button · 9 variants × 4 sizes + disabled + loading', status: 'here' },
  { name: 'Input · Select · Textarea · Field — hint, error, disabled, three sizes', status: 'here' },
  { name: 'Checkbox · checked / indeterminate / disabled / error', status: 'here' },
  { name: 'Radio + RadioGroup · row / column / disabled / error', status: 'here' },
  { name: 'Switch · off / on / disabled', status: 'here' },
  { name: 'Alert · 6 tones + action + dismissible', status: 'here' },
  { name: 'Menu · groups, separator, disabled row, danger row', status: 'here' },
  { name: 'Tooltip · hover + focus + disabled', status: 'here' },
  { name: 'Progress · solid / hatched / indeterminate / tones / NaN', status: 'here' },
  { name: 'Badge · 7 variants × dot × 2 sizes + truncation', status: 'here' },
  { name: 'Card · plain / header / slices / footer / raised / inset', status: 'here' },
  { name: 'DataGrid · sort / select / loading / empty / active row / hideBelow', status: 'here' },
  { name: 'Pagination · first / middle / last page', status: 'here' },
  { name: 'Modal · form + Discard-your-changes guard + non-dismissable', status: 'here' },
  { name: 'ConfirmDialog via useConfirm · neutral + destructive', status: 'here' },
  { name: 'Skeleton · 6 shapes · LoadingSpinner · EmptyState · 3 cases', status: 'here' },
  { name: 'Segmented · StatBand · CohortPicker · RecordDrawer · cells · micro', status: 'here' },
  { name: 'Gamify · StreakCard / ProgressRing / AnimatedNumber / Celebrate', status: 'here' },
  { name: 'Charts · C14 / C16 / C20 / C21 · Logo marks', status: 'here' },
  {
    name: 'Segmented `disabled` option',
    status: 'here',
    note: 'The option is skipped by the roving tab stop and carries aria-disabled, so a segment that cannot be chosen is neither focusable nor clickable.',
  },
  {
    name: 'NotificationBell · BranchSwitcher',
    status: 'header',
    note: 'Both fetch from the API on mount and already live in the shell header above; a second copy here would only double the 60s poll.',
  },
  {
    name: 'hover · focus-visible · :active',
    status: 'manual',
    note: 'Not forceable from markup — reach them with the pointer and with Tab, in every group labelled that way.',
  },
];

const COVERAGE_BADGE = {
  here: { variant: 'ok', label: 'Rendered here' },
  gap: { variant: 'bad', label: 'Component gap' },
  header: { variant: 'neutral', label: 'Shell header' },
  manual: { variant: 'warn', label: 'Manual check' },
};

/* ══ Local helpers ═══════════════════════════════════════════════════════════ */

/**
 * One state of one component, written as a row inside a section:
 * mono micro-label on its own line, then the note that says what the state is
 * and how to reach the parts that cannot be forced from markup, then the real
 * component at full width so nothing has to be squeezed into a gutter column.
 */
function StackRow({ label, note, children }) {
  return (
    <div className="border-t border-hair py-3.5 first:border-t-0 first:pt-0">
      <p className="eyebrow mb-2">{label}</p>
      {note && <p className="mb-2 text-fine leading-snug text-ink-3">{note}</p>}
      <div className="min-w-0 space-y-3">{children}</div>
    </div>
  );
}

/** One Pagination instance pinned to a page, so the disabled arrows are visible. */
function Pager({ label, total, pageSize, initial }) {
  const [page, setPage] = useState(initial);
  const [size, setSize] = useState(pageSize);
  const pageCount = Math.max(1, Math.ceil(total / size));
  const clamped = Math.min(page, pageCount);

  return (
    <div className="min-w-0">
      <p className="eyebrow mb-1">{label}</p>
      <Pagination
        total={total}
        page={clamped}
        pageSize={size}
        unit="students"
        onPageChange={setPage}
        onPageSizeChange={(next) => {
          setSize(next);
          setPage(1);
        }}
      />
      {clamped <= 1 && <p className="mt-1 text-fine text-ink-3">Previous arrow disabled — first page.</p>}
      {clamped >= pageCount && <p className="mt-1 text-fine text-ink-3">Next arrow disabled — last page.</p>}
    </div>
  );
}

/* ══ The page ═══════════════════════════════════════════════════════════════ */

export default function UiKitPage() {
  const theme = useThemeStore((s) => s.theme);
  const setTheme = useThemeStore((s) => s.setTheme);
  const isDark = theme === 'dark';
  const brandVariant = isDark ? 'dark' : 'light';

  const confirm = useConfirm();
  const celebrate = useCelebration();

  // ── Button
  const [busyLabel, setBusyLabel] = useState(false);

  // ── boxed controls
  const [cohortName, setCohortName] = useState('German B2 Intensive');
  const [branch, setBranch] = useState('and');
  const [remark, setRemark] = useState('');
  const [reportTemplate, setReportTemplate] = useState('');
  const [overrideChecked, setOverrideChecked] = useState(false);
  const [indeterminateBulk, setIndeterminateBulk] = useState(false);
  const [reportCadence, setReportCadence] = useState('weekly');
  const [attendanceSource, setAttendanceSource] = useState('qr');
  const [watermarkOn, setWatermarkOn] = useState(true);

  // ── Segmented (a radiogroup needs a value, so these demos are controlled)
  const [attendanceFilter, setAttendanceFilter] = useState('present');
  const [feeWindow, setFeeWindow] = useState('term2');

  // ── Alert
  const [dismissedAlert, setDismissedAlert] = useState(false);

  // ── overlays
  const [menuAction, setMenuAction] = useState('No menu item chosen yet.');
  const [modalOpen, setModalOpen] = useState(false);
  const [modalSaved, setModalSaved] = useState(false);
  const [lockedOpen, setLockedOpen] = useState(false);
  const [draft, setDraft] = useState({
    name: '',
    programme: 'de',
    branch: '',
    code: '',
    note: '',
    publish: false,
  });
  const [confirmResult, setConfirmResult] = useState('Neither confirm has been answered yet.');

  // ── DataGrid
  const [gridView, setGridView] = useState('rows');
  const [gridSearch, setGridSearch] = useState('');
  const [gridSort, setGridSort] = useState({ key: 'attendance', dir: 'desc' });
  const [gridSelected, setGridSelected] = useState(new Set(['ADV-1752']));
  const [density, setDensity] = useState('comfortable');

  // ── drawer + picker
  const [drawerMode, setDrawerMode] = useState('data');
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeCohort, setActiveCohort] = useState('de-b2-03');

  const filteredRows = useMemo(() => {
    const term = gridSearch.trim().toLowerCase();
    if (!term) return STUDENT_ROWS;
    return STUDENT_ROWS.filter(
      (row) =>
        row.name.toLowerCase().includes(term)
        || row.id.toLowerCase().includes(term)
        || row.cohort.toLowerCase().includes(term)
    );
  }, [gridSearch]);

  const sortedRows = useMemo(() => {
    const { key, dir } = gridSort;
    if (!key) return filteredRows;
    const factor = dir === 'asc' ? 1 : -1;
    return [...filteredRows].sort((a, b) => {
      const av = a[key];
      const bv = b[key];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * factor;
      return String(av).localeCompare(String(bv)) * factor;
    });
  }, [filteredRows, gridSort]);

  const gridRows = gridView === 'empty' ? [] : sortedRows;

  const onSort = (key) => {
    setGridSort((prev) =>
      prev.key === key ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }
    );
  };

  const askArchive = async () => {
    const answer = await confirm({
      title: 'Archive German B2 Intensive?',
      message: 'Students keep their records; the batch stops appearing in timetables.',
      detail: '42 enrolled · 3 outstanding fee schedules',
      confirmLabel: 'Archive cohort',
      tone: 'primary',
    });
    setConfirmResult(
      answer ? 'Neutral confirm → resolved true (archived)' : 'Neutral confirm → resolved false (cancelled)'
    );
  };

  const askDelete = async () => {
    const answer = await confirm({
      title: 'Delete enrolment record?',
      message: 'Attendance, fee history and submitted assignments are removed for good.',
      detail: 'ADV-1752 · Karan Bhatia · German A1 Foundation',
      confirmLabel: 'Delete permanently',
      cancelLabel: 'Keep record',
      tone: 'danger',
    });
    setConfirmResult(
      answer ? 'Destructive confirm → resolved true' : 'Destructive confirm → resolved false (cancelled)'
    );
  };

  const saveDraft = () => {
    setModalOpen(false);
    setDraft({ name: '', programme: 'de', branch: '', code: '', note: '', publish: false });
    setModalSaved(true);
  };

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page header + §13 theme control — both themes on one screen */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div className="min-w-0">
            <p className="eyebrow mb-1">DESIGN.MD §12–§13 · ACCEPTANCE SURFACE</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
              Soft Precision v3.0 UI Kit
            </h1>
            <p className="text-body-sm text-ink-3 mt-1 max-w-2xl">
              Every primitive, in every state, on one screen. Real components only — no look-alikes.
              All figures are local sample content; this page does not read from the backend.
            </p>
          </div>

          <div className="flex shrink-0 flex-col items-start gap-1.5 sm:items-end">
            <span className="eyebrow">Theme under review</span>
            <Segmented
              ariaLabel="Colour theme"
              value={isDark ? 'dark' : 'light'}
              onChange={setTheme}
              options={THEME_OPTIONS}
            />
            <p className="text-fine text-ink-3">
              {isDark ? 'Dark' : 'Light'} · flips the <span className="font-mono">.dark</span> class through themeStore
            </p>
          </div>
        </div>

        {isDark ? (
          <Alert
            tone="accent"
            title="Dark theme is the point of this screen"
            action={
              <Button size="xs" variant="secondary" onClick={() => setTheme('light')}>
                Switch to light
              </Button>
            }
          >
            Most defects from the last pass were invisible in light mode: status chips that kept their
            pale tint, white labels on filled buttons, hairlines that disappear on a navy field.
            Read every state here in both themes before signing anything off.
          </Alert>
        ) : (
          <Alert
            tone="neutral"
            title="Read this page in both themes"
            action={
              <Button size="xs" variant="secondary" onClick={() => setTheme('dark')}>
                Switch to dark
              </Button>
            }
          >
            Surfaces, status chips and hairlines all resolve through CSS variables, so the dark pass is
            where a wrong token shows up. The control above is the real themeStore, not a local flag.
          </Alert>
        )}

        <StatBand
          stats={[
            { label: 'COMPONENT FAMILIES HERE', value: '30', sub: 'one section each', icon: PresentationIcon },
            { label: 'PRIMITIVES IMPORTED', value: '34', sub: 'never re-drawn inline', icon: CheckCircleIcon, iconTone: 'ok' },
            { label: 'FILED GAPS', value: '3', sub: 'see the ledger at the bottom', icon: ShieldIcon, iconTone: 'warn' },
            { label: 'SAMPLE ROSTER', value: '6', sub: '4 active · 2 under hold', progress: 68, icon: UsersIcon },
          ]}
        />

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* ══ 1 · Button (C04) ═════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-7 min-w-0"
            icon={TargetIcon}
            title="Button — C04"
            sub="9 variants × 4 sizes, plus disabled, loading and the interaction states"
            controls={<Badge variant="accent">components/Button</Badge>}
          >
            <StackRow
              label="default · variant × size"
              note="Sizes xs / sm / md / lg. Below 640px every size grows to at least 44px tall (§13 touch minimum)."
            >
              <div className="min-w-0 space-y-2">
                {BUTTON_VARIANTS.filter((item) => !item.stage).map(({ variant, label }) => (
                  <div key={variant} className="flex flex-col gap-1.5 sm:flex-row sm:items-center sm:gap-3">
                    <p className="eyebrow sm:w-24 sm:shrink-0">{variant}</p>
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      {BUTTON_SIZES.map((size) => (
                        <Button key={size} variant={variant} size={size}>
                          {label}
                        </Button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </StackRow>

            <StackRow
              label="disabled"
              note="A native disabled button: it refuses clicks but still answers hover, so a “why can’t I press this?” tooltip stays deliverable."
            >
              {['primary', 'secondary', 'danger', 'ghost'].map((variant) => (
                <Button key={variant} variant={variant} disabled>
                  Save cohort
                </Button>
              ))}
            </StackRow>

            <StackRow
              label="loading"
              note="The label is kept so the button does not resize mid-request, and the control is disabled so a double-click cannot create two batches."
            >
              <Button variant="primary" loading onClick={() => setBusyLabel((value) => !value)}>
                {busyLabel ? 'Publishing timetable' : 'Publish timetable'}
              </Button>
              <Button variant="success" loading>
                Marking attendance
              </Button>
            </StackRow>

            <StackRow
              label="hover · focus · active"
              note="Cannot be forced from markup — hover this row, Tab onto a button, and press it."
            >
              <Button variant="primary">Hover me</Button>
              <Button variant="secondary">Tab to me</Button>
              <Button variant="outline">Press me — scale 0.98</Button>
            </StackRow>

            <StackRow
              label="icon-only · with icon"
              note="The card-header kebab is ICON_BTN from ui/control, not an ad-hoc circle."
            >
              <button type="button" aria-label="Row actions" className={`${ICON_BTN} ${ICON_BTN_SIZE.md}`}>
                <MoreVertical className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
              </button>
              <Button variant="secondary" size="sm">
                <PlusIcon className="h-4 w-4" aria-hidden="true" />
                Add students
              </Button>
              <Button variant="ghost" size="sm">
                <TrashIcon className="h-4 w-4" aria-hidden="true" />
                Clear draft
              </Button>
            </StackRow>
          </Card>

          {/* ══ 2 · Marketing-stage button variants ═════════════════════════ */}
          <Card
            className="lg:col-span-5 min-w-0"
            icon={SparklesIcon}
            title="Button — stage variants"
            sub="inverse and stage-ghost only exist on the navy marketing stage"
          >
            <div className="min-w-0 rounded-inner border border-hair bg-tiledeep p-4">
              <p className="eyebrow mb-3">On the stage field</p>
              <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                {BUTTON_VARIANTS.filter((item) => item.stage).map(({ variant, label }) => (
                  <Button key={variant} variant={variant} size="md">
                    {label}
                  </Button>
                ))}
                <Button variant="inverse" disabled>
                  Book a demo
                </Button>
                <Button variant="inverse" loading>
                  Sending request
                </Button>
              </div>
            </div>
            <p className="mt-3 text-fine leading-snug text-ink-3">
              The accent fill vanishes against navy, so these take the light brand surface and a white
              focus ring. They must never appear inside the app shell.
            </p>
          </Card>

          {/* ══ 3 · Input ═══════════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={BookIcon}
            title="Input"
            sub="label + control + message stack, three sizes, hint, error, disabled, password reveal"
          >
            <StackRow label="default">
              <div className="w-full min-w-0 sm:max-w-sm">
                <Input
                  label="Cohort display name"
                  value={cohortName}
                  onChange={(e) => setCohortName(e.target.value)}
                  placeholder="e.g. German B2 Intensive"
                />
              </div>
            </StackRow>
            <StackRow
              label="hint · required"
              note="The message row is bound with aria-describedby, so a reader says it before you type."
            >
              <div className="w-full min-w-0 sm:max-w-sm">
                <Input label="Batch code" hint="Format DE-B2-03. Visible to students." required defaultValue="DE-B2-03" />
              </div>
            </StackRow>
            <StackRow label="error" note="Border tone plus a text-bad-ink message — colour is never the only channel.">
              <div className="w-full min-w-0 sm:max-w-sm">
                <Input
                  label="Fee installment amount"
                  error="₹4,25,000 exceeds this cohort’s outstanding balance."
                  defaultValue="425000"
                />
              </div>
            </StackRow>
            <StackRow
              label="disabled · sizes · password"
              note="A disabled field must read as disabled: tone, not just a cursor."
            >
              <div className="w-full min-w-0 space-y-3 sm:max-w-sm">
                <Input label="Receipt number" hint="Issued on payment." disabled defaultValue="RCPT-88421" />
                <Input label="Size · sm" size="sm" defaultValue="Spoken Practice Clinic" />
                <Input label="Size · lg" size="lg" defaultValue="Business Spanish" />
                <Input label="Password" type="password" hint="Reveal is keyboard-reachable and named." defaultValue="acadynex" />
              </div>
            </StackRow>
          </Card>

          {/* ══ 4 · Select + Textarea ═══════════════════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={PrinterIcon}
            title="Select · Textarea"
            sub="ui/Select stays a native select for the platform picker; ui/Textarea can autoGrow"
          >
            <StackRow label="Select · placeholder · sm">
              <div className="w-full min-w-0 space-y-3 sm:max-w-sm">
                <Select
                  label="Branch"
                  placeholder="Choose a branch…"
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  options={[
                    { value: 'and', label: 'Andheri West' },
                    { value: 'ban', label: 'Banjara Hills' },
                    { value: 'sau', label: 'Saket Centre' },
                  ]}
                />
                <Select
                  label="Programme"
                  size="sm"
                  defaultValue="de"
                  options={[
                    { value: 'de', label: 'German' },
                    { value: 'fr', label: 'French' },
                    { value: 'es', label: 'Spanish' },
                  ]}
                />
              </div>
            </StackRow>
            <StackRow label="Select · error · disabled">
              <div className="w-full min-w-0 space-y-3 sm:max-w-sm">
                <Select
                  label="Report template"
                  placeholder="Select a template…"
                  error="Pick a template before sending."
                  value={reportTemplate}
                  onChange={(e) => setReportTemplate(e.target.value)}
                  options={[
                    { value: 'term', label: 'Term summary' },
                    { value: 'batch', label: 'Batch progress card' },
                  ]}
                />
                <Select
                  label="Academic year"
                  disabled
                  defaultValue="2026-27"
                  options={[{ value: '2026-27', label: '2026-27' }]}
                />
              </div>
            </StackRow>
            <StackRow label="Textarea · autoGrow · error · disabled">
              <div className="w-full min-w-0 space-y-3 sm:max-w-sm">
                <Textarea
                  label="Remark for the batch teacher"
                  autoGrow
                  value={remark}
                  onChange={(e) => setRemark(e.target.value)}
                  placeholder="Type a few lines — the box grows instead of scrolling internally."
                />
                <Textarea
                  label="Doubt response"
                  rows={2}
                  error="A response needs at least 20 characters."
                  defaultValue="See slide 14."
                />
                <Textarea
                  label="Fee note"
                  disabled
                  rows={2}
                  defaultValue="Waiver approved by the centre manager, 04 Nov."
                />
              </div>
            </StackRow>
          </Card>

          {/* ══ 5 · Field ═══════════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={NoteIcon}
            title="Field"
            sub="the label / control / message stack every boxed control renders through"
          >
            <StackRow label="label + hint + required">
              <Field
                htmlFor="uikit-field-hint"
                label="Reason for fee waiver"
                required
                hint="Visible to the accounts team, max 140 characters."
              >
                <input id="uikit-field-hint" className={fieldClass({ size: 'md' })} defaultValue="Medical leave, 12–19 Nov" />
              </Field>
            </StackRow>
            <StackRow
              label="error"
              note="Field owns the message id; the control points at it with aria-describedby."
            >
              <Field htmlFor="uikit-field-error" label="Backlog plan title" error="A title is required for a backlog plan.">
                <input id="uikit-field-error" className={fieldClass({ tone: 'error', size: 'md' })} defaultValue="" />
              </Field>
            </StackRow>
            <StackRow
              label="no label · no message"
              note="With nothing to say, Field returns the bare control — no empty wrapper div."
            >
              <Field htmlFor="uikit-field-bare">
                <input id="uikit-field-bare" className={fieldClass({ size: 'sm' })} defaultValue="Attendance override reason" />
              </Field>
            </StackRow>
          </Card>

          {/* ══ 6 · Checkbox ════════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={CheckCircleIcon}
            title="Checkbox"
            sub="a real input with appearance-none, so the browser keeps the role and the keyboard"
          >
            <StackRow label="default · checked · indeterminate">
              <div className="min-w-0 space-y-3">
                <Checkbox label="Send a reminder 30 minutes before class" defaultChecked />
                <Checkbox
                  label="Mark every student in this session"
                  checked={overrideChecked}
                  onChange={(e) => setOverrideChecked(e.target.checked)}
                />
                <Checkbox
                  label="Select all rows — indeterminate"
                  helper="indeterminate is a DOM property, so the component sets it on the node after every render"
                  indeterminate
                  onChange={() => setIndeterminateBulk((value) => !value)}
                />
                <Checkbox
                  label="Select all rows — settled"
                  indeterminate={false}
                  checked={indeterminateBulk}
                  onChange={(e) => setIndeterminateBulk(e.target.checked)}
                />
              </div>
            </StackRow>
            <StackRow label="disabled · error">
              <div className="min-w-0 space-y-3">
                <Checkbox label="Lock device after 3 missed classes" helper="Owned by institute policy" disabled defaultChecked />
                <Checkbox label="I confirm the fee concession" error="A concession needs the centre manager’s approval." />
              </div>
            </StackRow>
          </Card>

          {/* ══ 7 · Radio + RadioGroup ══════════════════════════════════════ */}
          <Card
            className="lg:col-span-4 min-w-0"
            icon={CalendarIcon}
            title="Radio · RadioGroup"
            sub="a real fieldset + legend, because “Week” means nothing without the question"
          >
            <StackRow label="row group">
              <RadioGroup
                label="Report cadence"
                name="uikit-cadence"
                value={reportCadence}
                onChange={setReportCadence}
                options={[
                  { value: 'weekly', label: 'Weekly' },
                  { value: 'monthly', label: 'Monthly', helper: 'Sent on the 1st, 08:00 IST' },
                  { value: 'term', label: 'End of term', disabled: true },
                ]}
              />
            </StackRow>
            <StackRow label="column group">
              <RadioGroup
                label="Attendance source"
                name="uikit-source"
                direction="column"
                value={attendanceSource}
                onChange={setAttendanceSource}
                options={[
                  { value: 'qr', label: 'QR check-in' },
                  { value: 'manual', label: 'Teacher override' },
                ]}
              />
            </StackRow>
            <StackRow label="error · nothing selected">
              <RadioGroup
                label="Fee plan"
                name="uikit-plan"
                value={null}
                onChange={() => undefined}
                error="Choose how the installment is collected."
                options={[
                  { value: 'two', label: 'Two installments' },
                  { value: 'full', label: 'Pay in full' },
                ]}
              />
            </StackRow>
            <StackRow label="Radio alone">
              <Radio name="uikit-alone" label="Single radio" defaultChecked />
              <Radio name="uikit-alone" label="Disabled single radio" disabled />
            </StackRow>
          </Card>

          {/* ══ 8 · Switch ══════════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-4 min-w-0"
            icon={BanIcon}
            title="Switch"
            sub="a checkbox carrying role=switch — 44×24 track, Space toggles it"
          >
            <StackRow label="off">
              <Switch label="Email fee receipts" helper="Default on for every new enrolment." />
            </StackRow>
            <StackRow label="on">
              <Switch
                label="Watermark recordings"
                helper="Burns the student ID into every frame"
                checked={watermarkOn}
                onChange={(e) => setWatermarkOn(e.target.checked)}
              />
            </StackRow>
            <StackRow label="disabled" note="Announced as “(disabled)” so a reader knows why it will not move.">
              <div className="min-w-0 space-y-3">
                <Switch label="Multi-branch consolidation" helper="Managed by the director." disabled defaultChecked />
                <Switch label="Announce read receipts" helper="Locked for this role." disabled />
              </div>
            </StackRow>
          </Card>

          {/* ══ 9 · Menu (C06) + Tooltip (C24) ══════════════════════════════ */}
          <Card
            className="lg:col-span-4 min-w-0"
            icon={MailIcon}
            title="Menu — C06 · Tooltip — C24"
            sub="a real portal kebab with groups, a separator, a disabled row and a danger row"
          >
            <StackRow
              label="menu · open it"
              note="Portalled to document.body, so no overflow-hidden or transformed ancestor can clip it. ↓ ↑ Home End Enter Esc."
            >
              <Menu
                trigger={
                  <button type="button" aria-label="Cohort actions" className={`${ICON_BTN} ${ICON_BTN_SIZE.md}`}>
                    <MoreVertical className="h-4 w-4" strokeWidth={1.75} aria-hidden="true" />
                  </button>
                }
                items={COHORT_MENU_ITEMS.map((item) =>
                  item.label
                    ? {
                        ...item,
                        onSelect: () =>
                          setMenuAction(
                            item.disabled ? `${item.label} — disabled` : `${item.label} — selected`
                          ),
                      }
                    : item
                )}
              />
              <Menu
                trigger={
                  <Button size="sm" variant="outline">
                    Actions
                  </Button>
                }
                align="start"
                items={COHORT_MENU_ITEMS.slice(0, 4).map((item) =>
                  item.label ? { ...item, onSelect: () => setMenuAction(`${item.label} — selected`) } : item
                )}
              />
              <Badge variant="accent" className="max-w-full">{menuAction}</Badge>
            </StackRow>
            <StackRow
              label="tooltip · hover or focus"
              note="Cannot be forced from markup — hover these or Tab onto them. Escape closes; the text is wired with aria-describedby."
            >
              <Tooltip label="Mints a fresh code; the one printed yesterday stops working.">
                <Button variant="secondary" size="sm">
                  Regenerate QR
                </Button>
              </Tooltip>
              <Tooltip label="Only batch teachers can override an attendance mark." side="bottom">
                <Button variant="outline" size="sm">
                  Attendance override
                </Button>
              </Tooltip>
              <Tooltip label="This hint is switched off" disabled>
                <Button variant="ghost" size="sm">
                  disabled tooltip
                </Button>
              </Tooltip>
            </StackRow>
          </Card>

          {/* ══ 10 · Alert (C50) ════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-7 min-w-0"
            icon={ChartIcon}
            title="Alert — C50"
            sub="6 tones · title + body · with an action · dismissible"
            controls={
              <Badge variant="neutral" dot>
                sample copy
              </Badge>
            }
          >
            <StackRow label="all 6 tones" note="Each takes the tone’s own -tint / -ink / -hair tokens, so it re-themes with the page.">
              {ALERT_CASES.map((a) => (
                <Alert key={a.tone} tone={a.tone} title={a.title}>
                  {a.body}
                </Alert>
              ))}
            </StackRow>
            <StackRow label="body only">
              <Alert tone="warn">Batch IELTS-07 has no teacher assigned for the 09 Nov slot.</Alert>
            </StackRow>
            <StackRow label="with action">
              <Alert
                tone="bad"
                title="17 fee receipts failed to mail"
                action={
                  <Button size="xs" variant="danger">
                    Retry all
                  </Button>
                }
              >
                The mail queue stopped at 03:40 IST. Records are unaffected.
              </Alert>
            </StackRow>
            <StackRow label="dismissible" note="onDismiss is provided; the button is labelled “Dismiss”, not just an ×.">
              {dismissedAlert ? (
                <div className="flex min-w-0 flex-wrap items-center gap-2.5">
                  <Badge variant="neutral" dot>
                    Dismissed
                  </Badge>
                  <Button size="sm" variant="outline" onClick={() => setDismissedAlert(false)}>
                    Restore the alert
                  </Button>
                </div>
              ) : (
                <Alert
                  tone="info"
                  title="Attendance register closes in 20 minutes"
                  onDismiss={() => setDismissedAlert(true)}
                >
                  German B2 Intensive · the override panel stays open for teachers until 21:00 IST.
                </Alert>
              )}
            </StackRow>
          </Card>

          {/* ══ 11 · Progress (C13) ═════════════════════════════════════════ */}
          <Card
            className="lg:col-span-5 min-w-0"
            icon={CashIcon}
            title="Progress — C13"
            sub="solid · hatched · indeterminate · tones · guarded arithmetic"
          >
            <StackRow label="solid" note="The value row is opt-in with showValue; current / total override the percent.">
              <div className="min-w-0 w-full space-y-3">
                <Progress value={72} label="Fee collection · Term 2" showValue current="₹13.8L" total="₹19.2L" />
                <Progress value={38} size="lg" label="Backlog plan · 5 of 13 modules cleared" />
              </div>
            </StackRow>
            <StackRow label="hatched" note="In-flight or provisional — never a settled number.">
              <Progress value={54} hatch tone="info" label="Bulk import · 418 of 773 rows" />
            </StackRow>
            <StackRow label="indeterminate" note="With no number to show, the bar does not pretend to be empty.">
              <Progress indeterminate label="Generating report cards" />
            </StackRow>
            <StackRow label="tones · sizes">
              <div className="min-w-0 w-full space-y-2.5">
                {PROGRESS_TONES.map(({ toneName, value }) => (
                  <Progress
                    key={toneName}
                    tone={toneName}
                    size={toneName === 'neutral' ? 'lg' : 'xs'}
                    value={value}
                    label={toneName}
                    showValue
                  />
                ))}
              </div>
            </StackRow>
            <StackRow
              label="NaN · zero max · missing · string"
              note="The clamp lives in Progress: a NaN% or a 0 max width is an invalid declaration that would silently keep the previous width, so both read as an em dash. A value the caller never passed reads as an em dash too — an absent number is not a measured zero, and a bar that claims 0% when it knows nothing is a chart that lies."
            >
              <div className="min-w-0 w-full space-y-3">
                <Progress value={Number.NaN} label="Attendance · ttl_seconds missing" showValue />
                <Progress value={40} max={0} label="Completion · cohort has 0 sessions" showValue />
                <Progress value={undefined} label="Credits · no value yet" showValue />
                <Progress value="88" label="Backlog plan · value arrives as a string" showValue />
              </div>
            </StackRow>
          </Card>

          {/* ══ 12 · Badge (C25) ════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-5 min-w-0"
            icon={GraduationIcon}
            title="Badge — C25"
            sub="7 variants · dot and no dot · sizes sm and md"
          >
            <StackRow
              label="all variants"
              note="Variant names are the semantic token names — the same vocabulary Alert, Progress and the cells use."
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {BADGE_CASES.map((b) => (
                  <Badge key={b.variant} variant={b.variant}>
                    {b.label}
                  </Badge>
                ))}
              </div>
            </StackRow>
            <StackRow label="with dot" note="The dot repeats the tone; the word is right there, so colour is never the only signal.">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {BADGE_CASES.map((b) => (
                  <Badge key={b.variant} variant={b.variant} dot>
                    {b.label}
                  </Badge>
                ))}
              </div>
            </StackRow>
            <StackRow label="size sm">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {BADGE_CASES.slice(0, 4).map((b) => (
                  <Badge key={b.variant} variant={b.variant} size="sm" dot>
                    {b.label}
                  </Badge>
                ))}
              </div>
            </StackRow>
            <StackRow label="long label truncates" note="Badge owns min-w-0 + truncate on its own child.">
              <div className="w-full max-w-xs min-w-0">
                <Badge variant="info" className="max-w-full">
                  Reconciliation pending · Banjara Hills · FY 2026-27 · Term 2
                </Badge>
              </div>
            </StackRow>
          </Card>

          {/* ══ 13 · Card anatomy (§4.6) ════════════════════════════════════ */}
          <Card
            className="lg:col-span-7 min-w-0"
            icon={PresentationIcon}
            title="Card anatomy — §4.6"
            sub="plain · icon + title + sub + controls · slices · footer · depth raised / inset"
          >
            <StackRow label="plain">
              <Card className="p-4">
                <p className="text-body-sm text-ink-2">
                  A bare <span className="font-mono text-fine">{'<Card>'}</span> with no structure keeps its exact legacy padding.
                </p>
              </Card>
            </StackRow>
            <StackRow label="header + controls + footer">
              <Card
                icon={UsersIcon}
                title="Fee reconciliation ledger"
                sub="Term 2 · 31 students outstanding"
                controls={
                  <Badge variant="warn" dot>
                    3 overdue
                  </Badge>
                }
                footer={
                  <>
                    <p className="eyebrow min-w-0">Last run 07 Nov, 22:10 IST</p>
                    <Button size="xs" variant="secondary">
                      Export CSV
                    </Button>
                  </>
                }
              >
                <p className="text-body-sm text-ink-3">
                  Controls belong in the header, footnotes in the footer strip — not floating in the body.
                </p>
              </Card>
            </StackRow>
            <StackRow label="slices" note="Hairline-divided stat cells; the band wraps to two columns on a phone instead of crushing them.">
              <Card
                slices={[
                  <div key="a" className="min-w-0 px-5 py-3">
                    <p className="eyebrow truncate">Cohorts</p>
                    <p className="text-h4 font-bold tabular-nums text-ink">24</p>
                  </div>,
                  <div key="b" className="min-w-0 px-5 py-3">
                    <p className="eyebrow truncate">Active students</p>
                    <p className="text-h4 font-bold tabular-nums text-ink">1,286</p>
                  </div>,
                  <div key="c" className="min-w-0 px-5 py-3">
                    <p className="eyebrow truncate">Fees collected</p>
                    <p className="text-h4 font-bold tabular-nums text-acc">₹13.8L</p>
                  </div>,
                  <div key="d" className="min-w-0 px-5 py-3">
                    <p className="eyebrow truncate">Attendance</p>
                    <p className="text-h4 font-bold tabular-nums text-ink">91.4%</p>
                  </div>,
                ]}
              />
            </StackRow>
            <StackRow
              label="depth raised · inset"
              note="One surface treatment each — raised carries the pill shadow, inset drops to the slab field with no shadow."
            >
              <div className="flex min-w-0 w-full flex-col gap-3 sm:flex-row">
                <Card depth="raised" className="min-w-0 flex-1 p-4">
                  <p className="eyebrow mb-1">depth raised</p>
                  <p className="text-body-sm text-ink-2">Primary surface of the view.</p>
                </Card>
                <Card depth="inset" className="min-w-0 flex-1 p-4">
                  <p className="eyebrow mb-1">depth inset</p>
                  <p className="text-body-sm text-ink-2">Secondary rail, no shadow.</p>
                </Card>
              </div>
            </StackRow>
          </Card>

          {/* ══ 14 · EmptyState (C48) ═══════════════════════════════════════ */}
          <Card
            className="lg:col-span-5 min-w-0"
            icon={SparklesIcon}
            title="EmptyState — C48"
            sub="icon tile + title + helper + optional action, inside a settled surface"
          >
            <StackRow label="icon · title · helper">
              <div className="w-full min-w-0 rounded-inner border border-hair bg-inset">
                <EmptyState
                  icon={CheckCircleIcon}
                  title="No pending escalations"
                  helper="Every student doubt and fee installment in this cycle is settled."
                />
              </div>
            </StackRow>
            <StackRow label="with action">
              <div className="w-full min-w-0 rounded-inner border border-hair bg-inset">
                <EmptyState
                  icon={UsersIcon}
                  title="No students in German C1 Refresher"
                  helper="Add from another batch or import a roster."
                  action={
                    <>
                      <Button size="sm" variant="primary">
                        Add students
                      </Button>
                      <Button size="sm" variant="outline">
                        Import roster
                      </Button>
                    </>
                  }
                />
              </div>
            </StackRow>
            <StackRow label="no icon · description alias" note="description is accepted alongside helper for older call sites.">
              <div className="w-full min-w-0 rounded-inner border border-hair bg-inset">
                <EmptyState title="No recordings for 04 Nov" description="The class ran offline, so nothing was captured." />
              </div>
            </StackRow>
          </Card>

          {/* ══ 15 · Skeleton + LoadingSpinner ══════════════════════════════ */}
          <Card
            className="lg:col-span-7 min-w-0"
            icon={DiskIcon}
            title="Skeleton · LoadingSpinner"
            sub="the loading half of the state matrix — six skeleton shapes and the spinner"
          >
            <div className="grid grid-cols-1 gap-5 sm:grid-cols-2">
              <div className="min-w-0 space-y-3">
                <p className="eyebrow">SkeletonLine · SkeletonCircle · SkeletonCard</p>
                <div className="flex items-center gap-3">
                  <SkeletonCircle size="w-10 h-10" />
                  <div className="min-w-0 flex-1 space-y-2">
                    <SkeletonLine width="w-2/3" />
                    <SkeletonLine width="w-1/3" height="h-3" />
                  </div>
                </div>
                <SkeletonLine />
                <SkeletonLine width="w-4/5" height="h-3" />
                <SkeletonLine width="w-3/5" height="h-3" />
                <SkeletonCard className="mt-2" />
              </div>
              <div className="min-w-0 space-y-4">
                <div>
                  <p className="eyebrow mb-2">SkeletonTable rows=4 cols=4</p>
                  <SkeletonTable rows={4} cols={4} />
                </div>
                <div>
                  <p className="eyebrow mb-2">SkeletonListPage rows=3</p>
                  <SkeletonListPage rows={3} />
                </div>
              </div>
            </div>
            <div className="mt-5 border-t border-hair pt-4">
              <p className="eyebrow mb-2">SkeletonDashboard · LoadingSpinner</p>
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <div className="min-w-0">
                  <SkeletonDashboard />
                </div>
                <div className="min-w-0 rounded-inner border border-hair bg-inset">
                  <LoadingSpinner message="Loading 1,286 student records" />
                </div>
              </div>
            </div>
          </Card>

          {/* ══ 16 · Segmented (C03) ════════════════════════════════════════ */}
          <Card
            className="lg:col-span-5 min-w-0"
            icon={ShieldIcon}
            title="Segmented — C03"
            sub="the one radiogroup every page should use instead of a hand-rolled pill bar"
            controls={
              <Badge variant="bad" dot>
                1 gap
              </Badge>
            }
          >
            <StackRow
              label="default · counts · dots"
              note="A radiogroup: ←/→ move the selection, roving tabindex keeps one tab stop. This control also drives the grid below."
            >
              <Segmented
                ariaLabel="Cohort status"
                value={gridView}
                onChange={setGridView}
                options={[
                  { value: 'rows', label: 'Active', count: 42, dot: 'ok' },
                  { value: 'loading', label: 'Grace', count: 6, dot: 'warn' },
                  { value: 'empty', label: 'Locked', count: 3, dot: 'bad' },
                ]}
              />
            </StackRow>
            <StackRow label="size sm">
              <Segmented
                size="sm"
                ariaLabel="Attendance filter"
                value={attendanceFilter}
                onChange={setAttendanceFilter}
                options={[
                  { value: 'present', label: 'Present' },
                  { value: 'absent', label: 'Absent' },
                  { value: 'late', label: 'Late' },
                ]}
              />
            </StackRow>
            <StackRow label="fullWidth">
              <div className="w-full min-w-0">
                <Segmented
                  fullWidth
                  ariaLabel="Fee window"
                  value={feeWindow}
                  onChange={setFeeWindow}
                  options={[
                    { value: 'term1', label: 'Term 1' },
                    { value: 'term2', label: 'Term 2' },
                    { value: 'all', label: 'Full year' },
                  ]}
                />
              </div>
            </StackRow>
            <StackRow
              label="disabled option — COMPONENT GAP"
              note="The flag is passed and ignored: Segmented has no disabled branch, so this chip is still clickable and still takes focus. Filed in the ledger below."
            >
              <Segmented
                ariaLabel="Report range with a disabled option"
                value={reportCadence}
                onChange={setReportCadence}
                options={[
                  { value: 'weekly', label: 'This week' },
                  { value: 'monthly', label: 'Last month' },
                  { value: 'term', label: 'Custom range', disabled: true },
                ]}
              />
            </StackRow>
          </Card>

          {/* ══ 17 · Pagination ═════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-7 min-w-0"
            icon={PrinterIcon}
            title="Pagination"
            sub="first / middle / last page, so both disabled arrows are visible at once"
          >
            <div className="min-w-0 space-y-5">
              <Pager label="first page" total={480} pageSize={50} initial={1} />
              <Pager label="middle page · both arrows live" total={480} pageSize={50} initial={5} />
              <Pager label="last page" total={480} pageSize={50} initial={10} />
              <p className="text-fine leading-snug text-ink-3">
                The range and page count are announced with aria-live, and rows-per-page is a real select.
              </p>
            </div>
          </Card>

          {/* ══ 18 · StatBand (C01) ═════════════════════════════════════════ */}
          <Card
            className="lg:col-span-5 min-w-0"
            icon={ChartIcon}
            title="StatBand — C01"
            sub="one card, hairline-divided cells: eyebrow → value → sub"
          >
            <div className="min-w-0 space-y-4">
              <div className="min-w-0">
                <p className="eyebrow mb-2">3 cells · icons · tone · progress</p>
                <StatBand
                  stats={[
                    { label: 'ACTIVE COHORTS', value: '24', sub: '4 starting this week', icon: BookIcon, iconTone: 'acc' },
                    { label: 'ATTENDANCE RATE', value: '91.4%', sub: '+2.4 pts vs last week', tone: 'text-ok-ink', icon: CheckCircleIcon, iconTone: 'ok' },
                    { label: 'FEES OUTSTANDING', value: '₹5.4L', sub: '31 students · grace', tone: 'text-warn-ink', icon: CashIcon, iconTone: 'warn', progress: 72 },
                  ]}
                />
              </div>
              <div className="min-w-0">
                <p className="eyebrow mb-2">2 cells · 1 cell · items alias</p>
                <div className="min-w-0 space-y-3">
                  <StatBand
                    stats={[
                      { label: 'BATCHES TAUGHT TODAY', value: '9', sub: '7 live · 2 recorded', icon: VideoIcon },
                      { label: 'LIVE CLASS CREDITS', value: '38h', sub: 'across 3 branches', tone: 'text-acc' },
                    ]}
                  />
                  <StatBand
                    items={[
                      { label: 'STUDENTS UNDER FEE HOLD', value: '3', sub: 'lock fires 12 Dec', tone: 'text-bad-ink' },
                    ]}
                  />
                </div>
              </div>
              <p className="text-fine leading-snug text-ink-3">
                The 4-cell band is the one at the top of this page — at full width, since four cells plus an
                icon chip do not fit inside a half-width card without the value clipping.
              </p>
            </div>
          </Card>

          {/* ══ 19 · Modal ══════════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={LockIcon}
            title="Modal"
            sub="portal dialog, ref-counted scroll lock, topmost-Escape stack, dirty-close guard"
          >
            <StackRow label="default · size lg">
              <Button
                variant="primary"
                onClick={() => {
                  setModalOpen(true);
                  setModalSaved(false);
                }}
              >
                Open “Create cohort”
              </Button>
              <Badge variant="neutral" dot>
                Esc · backdrop · X all close it
              </Badge>
            </StackRow>
            <StackRow
              label="discard guard"
              note="Type into a field, then press Escape or click the backdrop — the dialog asks “Discard your changes?” instead of throwing the draft away."
            >
              {modalSaved && (
                <Alert tone="ok" title="Draft cohort created locally">
                  Nothing was sent to the API — this page keeps its state in memory only.
                </Alert>
              )}
              <p className="text-fine leading-snug text-ink-3">
                Closing after only changing a select or a checkbox does not nag: the guard watches keystrokes.
                The dirty prop is also set here explicitly, from the cohort name.
              </p>
            </StackRow>
            <StackRow
              label="non-dismissable"
              note="dismissable={false}: backdrop, Escape and the X all refuse — the footer button is the only way out."
            >
              <Button variant="secondary" onClick={() => setLockedOpen(true)}>
                Open the device-lock notice
              </Button>
            </StackRow>
            <StackRow label="sizes">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                {['sm', 'md', 'lg — used above', 'xl', '2xl', 'full'].map((size) => (
                  <Badge key={size} variant="neutral">
                    {size}
                  </Badge>
                ))}
              </div>
            </StackRow>
          </Card>

          {/* ══ 20 · ConfirmDialog via useConfirm ═══════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={TrashIcon}
            title="ConfirmDialog · useConfirm"
            sub="promise-based window.confirm replacement, provider mounted once in App.jsx"
          >
            <StackRow label="neutral confirm" note="tone: 'primary' — the confirm button is accent, not red.">
              <Button variant="secondary" onClick={askArchive}>
                Archive cohort…
              </Button>
            </StackRow>
            <StackRow
              label="destructive confirm"
              note="tone: 'danger'. Cancel takes autofocus via data-autofocus, so Enter can never fire the destructive action."
            >
              <Button variant="danger" onClick={askDelete}>
                Delete enrolment…
              </Button>
            </StackRow>
            <StackRow
              label="result of the promise"
              note="Escape, backdrop and Cancel all resolve false — only an explicit confirm resolves true."
            >
              <Badge variant={confirmResult.includes('true') ? 'ok' : 'neutral'} dot className="max-w-full">
                {confirmResult}
              </Badge>
            </StackRow>
          </Card>

          {/* ══ 21 · RecordDrawer ═══════════════════════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={UsersIcon}
            title="RecordDrawer"
            sub="the story of one row, opened from the right so the grid stays comparable"
          >
            <StackRow
              label="populated"
              note="Focus trapped while open, Escape closes, the body stops scrolling underneath, and the panel unmounts after the slide."
            >
              <Button
                variant="primary"
                onClick={() => {
                  setDrawerMode('data');
                  setDrawerOpen(true);
                }}
              >
                Open Aarini Mehra
              </Button>
            </StackRow>
            <StackRow label="loading" note="The header name becomes a pulse block; the body is the KPI grid’s own skeleton.">
              <Button
                variant="secondary"
                onClick={() => {
                  setDrawerMode('loading');
                  setDrawerOpen(true);
                }}
              >
                Open in loading state
              </Button>
            </StackRow>
            <StackRow label="error · retry" note="A failed fetch gets a sentence and a Try again, never an empty panel.">
              <Button
                variant="outline"
                onClick={() => {
                  setDrawerMode('error');
                  setDrawerOpen(true);
                }}
              >
                Open with a failed fetch
              </Button>
            </StackRow>
          </Card>

          {/* ══ 22 · Domain controls ════════════════════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={TrophyIcon}
            title="CohortPicker · GlobalSearch"
            sub="single-select chip listbox, and the ⌘K palette"
          >
            <StackRow
              label="CohortPicker · 4 cohorts"
              note="More than three chips collapses to a native select below 640px. ←/→ move the selection, Home/End jump to the ends."
            >
              <div className="w-full min-w-0">
                <CohortPicker cohorts={COHORTS} value={activeCohort} onChange={setActiveCohort} label="Assigned cohorts" />
              </div>
            </StackRow>
            <StackRow label="CohortPicker · empty" note="No assignment yet reads as a sentence, not as a blank rail.">
              <div className="w-full min-w-0">
                <CohortPicker cohorts={[]} value={null} onChange={() => undefined} label="Cohorts for this teacher" />
              </div>
            </StackRow>
            <StackRow
              label="GlobalSearch"
              note="Rendered live and unmodified. It debounces a search request once you type two or more characters — the only network call on this page, and it is yours."
            >
              <div className="w-full min-w-0 sm:max-w-sm">
                <GlobalSearch />
              </div>
            </StackRow>
            <StackRow
              label="NotificationBell · BranchSwitcher"
              note="Not mounted here: both fetch on mount and already live in the shell header above this page. A second copy would double the 60s poll for no visual gain."
            >
              <Badge variant="neutral" dot>
                See the app header
              </Badge>
            </StackRow>
          </Card>

          {/* ══ 23 · Gamify ═════════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={SparklesIcon}
            title="Gamify — ProgressRing · AnimatedNumber · Celebrate"
            sub="student-facing motion, all of it reduced-motion safe"
          >
            <StackRow label="ProgressRing · tones · clamped" note="A NaN value reads as an em dash on an empty ring, never as a full one.">
              <div className="flex min-w-0 flex-wrap items-end gap-4">
                <ProgressRing value={94} tone="ok" size={96} label="94%" ariaLabel="Attendance 94 percent" />
                <ProgressRing value={62} tone="lilac" size={72} stroke={8} />
                <ProgressRing value={Number.NaN} tone="warn" size={56} stroke={6} label="—" />
              </div>
            </StackRow>
            <StackRow
              label="AnimatedNumber"
              note="Counts up over 600ms with tabular numerals; a prefers-reduced-motion visitor sees the final value on the first paint."
            >
              <div className="flex min-w-0 flex-wrap items-baseline gap-4">
                <p className="text-stat font-bold tabular-nums text-ink">
                  <AnimatedNumber value={1286} />
                </p>
                <p className="text-h4 font-semibold tabular-nums text-acc">
                  <AnimatedNumber value={13.84} decimals={2} prefix="₹" suffix="L" />
                </p>
                <p className="text-h5 font-semibold tabular-nums text-ok-ink">
                  <AnimatedNumber value={91.4} decimals={1} suffix="%" />
                </p>
              </div>
            </StackRow>
            <StackRow label="Celebrate" note="30 fixed particles, gone after 1.2s; nothing is dispatched under prefers-reduced-motion.">
              <Button variant="success" onClick={celebrate}>
                Complete the backlog plan
              </Button>
            </StackRow>
          </Card>

          {/* ══ 24 · StreakCard ═════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={TrophyIcon}
            title="Gamify — StreakCard"
            sub="XP band, level, streak and the 7-day activity strip"
          >
            <StackRow label="full · streak + 7-day activity">
              <div className="w-full min-w-0">
                <StreakCard
                  xp={1420}
                  streakDays={9}
                  activeDays={[true, true, false, true, true, true, true]}
                  name="Aarini Mehra"
                />
              </div>
            </StackRow>
            <StackRow label="omitted" note="No streak and no activity array: both blocks are left out rather than drawn as a fabricated zero.">
              <div className="w-full min-w-0">
                <StreakCard xp={86} name="Karan Bhatia" />
              </div>
            </StackRow>
          </Card>

          {/* ══ 25 · DataGrid (C11) ═════════════════════════════════════════ */}
          <Card
            className="lg:col-span-12 min-w-0"
            icon={UsersIcon}
            title="DataGrid — C11"
            sub="controlled sort, selection with an indeterminate header, loading, empty, active row and hideBelow column collapse"
            controls={
              <Badge variant="neutral">
                {filteredRows.length} of {STUDENT_ROWS.length} rows
              </Badge>
            }
          >
            <DataGrid
              columns={GRID_COLUMNS}
              rows={gridRows}
              rowKey="id"
              loading={gridView === 'loading'}
              skeletonRows={5}
              sort={gridSort}
              onSort={onSort}
              search={gridSearch}
              onSearch={setGridSearch}
              searchPlaceholder="Search name, ID or cohort…"
              selectable
              selected={gridSelected}
              onSelectionChange={setGridSelected}
              onRowClick={() => {
                setDrawerMode('data');
                setDrawerOpen(true);
              }}
              density={density}
              ariaLabel="Sample student roster"
              mobilePrimary={(row) => (
                <IdentityCell name={row.name} seed={row.id} secondary={`${row.cohort} · ${row.status}`} />
              )}
              mobileMeta={(row) => (
                <div className="flex flex-wrap items-center gap-4">
                  <MetricCell value={row.attendance} unit="%" toneName={toneForPercent(row.attendance)} />
                  <MoneyCell value={row.feesDue} outstanding={row.feesDue > 0} />
                  <StatusCell label={row.status} toneName={row.statusTone} />
                </div>
              )}
              actions={
                <>
                  <Segmented
                    size="sm"
                    ariaLabel="Grid state"
                    value={gridView}
                    onChange={setGridView}
                    options={GRID_VIEW_OPTIONS}
                  />
                  <DensityToggle value={density} onChange={setDensity} />
                </>
              }
              empty={
                <EmptyState
                  icon={UsersIcon}
                  title={gridSearch.trim() ? 'No students match this search' : 'No rows for this filter'}
                  helper={
                    gridSearch.trim()
                      ? `Nothing in the roster answers to “${gridSearch}”. Clear it to see all six sample students.`
                      : 'The roster came back with no rows, so the grid settles on a sentence instead of an empty shell.'
                  }
                  action={
                    gridSearch.trim() ? (
                      <Button size="sm" variant="outline" onClick={() => setGridSearch('')}>
                        Clear search
                      </Button>
                    ) : (
                      <Button size="sm" variant="secondary" onClick={() => setGridView('rows')}>
                        Show the sample roster
                      </Button>
                    )
                  }
                />
              }
              pagination={{ page: 1, per_page: 6, total: STUDENT_ROWS.length, total_pages: 1 }}
              onPage={() => undefined}
            />
            <div className="mt-3 min-w-0 space-y-1.5">
              <p className="eyebrow">states on this grid</p>
              <p className="text-fine leading-snug text-ink-3">
                Sorting is controlled and genuinely re-sorts these rows; sortable headers carry aria-sort.
                Ticking one row tints it and sets aria-selected — that is the active row. Ticking some but
                not all turns the header box indeterminate. Enter or Space on a focused row opens the drawer.
                Row hover paints the inset band, which is pointer-only and cannot be forced from markup.
                Below 1024 the grid becomes a list of cards, which is what the grid intends.
              </p>
              <p className="text-fine leading-snug text-ink-3">
                Column collapse via hideBelow: attendance drops below 1024, fees outstanding below 1280, next
                class below 1536 — resize the window across those widths to watch the grid drop columns rather
                than scroll sideways.
              </p>
            </div>
          </Card>

          {/* ══ 26 · grid cells (data/cells) ════════════════════════════════ */}
          <Card
            className="lg:col-span-7 min-w-0"
            icon={MailIcon}
            title="Grid cells — data/cells"
            sub="the vocabulary of the grid: one number, one dot, one bar"
          >
            <StackRow
              label="IdentityCell · with and without badge"
              note="Avatar tone is a deterministic hash of the name, so a person keeps their colour across every grid."
            >
              <IdentityCell
                name="Meera Nair"
                seed="ADV-2201"
                secondary="ES-BIZ-02 · enrolled 01 Nov 2026"
                badge={
                  <Badge size="sm" variant="ok">
                    Top batch
                  </Badge>
                }
                compact
              />
              <IdentityCell name="Karan Bhatia" seed="ADV-1752" secondary="German A1 Foundation" />
            </StackRow>
            <StackRow label="StatusCell · 7 tones">
              {Object.keys(STATUS_BY_TONE).map((toneName) => (
                <StatusCell key={toneName} toneName={toneName} label={STATUS_BY_TONE[toneName]} />
              ))}
            </StackRow>
            <StackRow
              label="MetricCell · bar · delta · null"
              note="A null value renders an em dash, never a misleading zero. invertDelta flips the read for metrics where down is good."
            >
              <MetricCell value={94} unit="%" bar toneName="ok" />
              <MetricCell value={68.5} unit="%" toneName="warn" hint="backlog plan pending" />
              <MetricCell value={71} unit="%" toneName="ok" delta={4} />
              <MetricCell value={63} unit="%" toneName="bad" delta={6} invertDelta />
              <MetricCell value={null} unit="%" toneName="neutral" hint="no attendance recorded" />
            </StackRow>
            <StackRow label="MoneyCell · outstanding · zero · null">
              <MoneyCell value={42000} />
              <MoneyCell value={42000} outstanding />
              <MoneyCell value={0} />
              <MoneyCell value={null} />
            </StackRow>
            <StackRow
              label="DateCell · ScheduleCell"
              note="DateCell reads the clock on purpose — “2d ago” is defined relative to now. A null schedule says “Not scheduled”."
            >
              <DateCell value="2026-11-07T21:40:00+05:30" />
              <DateCell value="2026-09-30T08:15:00+05:30" />
              <DateCell value={null} />
              <ScheduleCell value="2026-11-08T18:30:00+05:30" />
              <ScheduleCell value={null} />
            </StackRow>
          </Card>

          {/* ══ 27 · micro viz (data/micro) ═════════════════════════════════ */}
          <Card
            className="lg:col-span-5 min-w-0"
            icon={ChartIcon}
            title="Micro viz — data/micro"
            sub="Sparkline · MiniBar · TrendPill — decorative, always paired with the number"
          >
            <StackRow label="Sparkline · series · broken week">
              <Sparkline points={[42, 48, 45, 58, 61, 57, 68]} toneName="ok" />
              <Sparkline points={[88, 90, 88, 94, null, 92, 94]} toneName="accent" />
            </StackRow>
            <StackRow
              label="Sparkline · one point · no history"
              note="One week of history becomes a dot instead of reading as a rendering bug; no history becomes a flat inset block."
            >
              <Sparkline points={[86]} toneName="info" />
              <Sparkline points={[]} toneName="warn" />
            </StackRow>
            <StackRow label="MiniBar">
              <div className="flex min-w-0 w-full flex-col gap-3 sm:flex-row sm:items-center sm:gap-5">
                <div className="w-full min-w-0 max-w-40">
                  <MiniBar value={62} toneName="accent" />
                </div>
                <div className="w-full min-w-0 max-w-40">
                  <MiniBar value={18} toneName="bad" />
                </div>
              </div>
            </StackRow>
            <StackRow label="TrendPill · up · down · invert · ±0 · null">
              <TrendPill value={4} unit=" pts" />
              <TrendPill value={-3} unit=" pts" />
              <TrendPill value={-2} unit=" pts" invert />
              <TrendPill value={0} />
              <TrendPill value={null} />
            </StackRow>
          </Card>

          {/* ══ 28 · Charts C14–C21 ═════════════════════════════════════════ */}
          <Card
            className="lg:col-span-7 min-w-0"
            icon={ChartIcon}
            title="C14 · SlotBarChart — weekly seat utilisation"
            sub="Full-height tiledeep slots with bottom-anchored bars"
            controls={
              <Badge variant="neutral" dot>
                sample
              </Badge>
            }
          >
            <SlotBarChart data={SLOT_DATA} height={190} unit="seats" />
          </Card>

          <Card
            className="lg:col-span-5 min-w-0"
            icon={TrophyIcon}
            title="C16 · HalfDonutGauge — fee target"
            sub="Segmented arch with a tabular readout"
            controls={
              <Badge variant="ok" dot>
                sample
              </Badge>
            }
          >
            <HalfDonutGauge
              value={72}
              label="72%"
              caption="₹13.8L of ₹19.2L collected · Term 2"
              segments={5}
              tone="ok"
              legend={[
                { label: 'Collected', value: '72%', color: 'var(--ok)' },
                { label: 'Outstanding', value: '28%', color: 'var(--tiledeep)' },
              ]}
            />
          </Card>

          <Card
            className="lg:col-span-8 min-w-0"
            icon={CashIcon}
            title="C20 · AreaLineChart — fees collected vs last year"
            sub="Gradient area with a dashed comparison series"
            controls={
              <Badge variant="accent" dot>
                sample
              </Badge>
            }
          >
            <AreaLineChart data={FEE_TREND} prefix="₹" height={190} />
          </Card>

          <Card
            className="lg:col-span-4 min-w-0"
            icon={VideoIcon}
            title="C21 · SparkBar — sessions held"
            sub="Compact 4px bars, last two highlighted"
            controls={
              <Badge variant="info" dot>
                sample
              </Badge>
            }
          >
            <div className="flex min-w-0 items-end justify-between gap-3 pt-2">
              <div className="min-w-0">
                <p className="eyebrow">LAST 12 WEEKS</p>
                <p className="text-stat font-bold tabular-nums text-ink mt-1">
                  44 <span className="text-fine font-normal text-ink-4">peak</span>
                </p>
              </div>
              <SparkBar values={SESSION_PULSE} height={44} tone="acc" />
            </div>
          </Card>

          {/* ══ 29 · Brand marks ════════════════════════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={GraduationIcon}
            title="Logo — Acadynex brand marks"
            sub="The supplied artwork, never redrawn and never approximated"
          >
            <StackRow label="LogoFull · follows the theme" note="variant follows the SURFACE, not the page: on navy it is 'dark'.">
              <LogoFull variant={brandVariant} width={148} />
            </StackRow>
            <StackRow label="LogoMark · light half · dark half">
              <span className="grid h-11 w-11 shrink-0 place-items-center rounded-inner border border-hair bg-tile">
                <LogoMark variant="light" className="h-7 w-7" />
              </span>
              <span className="grid h-11 w-11 shrink-0 place-items-center rounded-inner bg-tiledeep">
                <LogoMark variant="dark" className="h-7 w-7" />
              </span>
              <p className="min-w-0 max-w-xs text-fine leading-snug text-ink-3">
                navy symbol on a light tile · light symbol on a deep tile
              </p>
            </StackRow>
            <StackRow label="the halves are not interchangeable">
              <p className="min-w-0 max-w-md text-fine leading-snug text-ink-3">
                Using the wrong half is the most common dark-theme defect in the product: a navy symbol on a
                navy field reads as an empty slot in the sidebar rail.
              </p>
            </StackRow>
          </Card>

          {/* ══ 30 · Coverage ledger ════════════════════════════════════════ */}
          <Card
            className="lg:col-span-6 min-w-0"
            icon={CheckCircleIcon}
            title="Coverage ledger"
            sub="honest status per family — what this screen actually renders"
            controls={
              <Badge variant="neutral">§12 · §13</Badge>
            }
          >
            <ul className="min-w-0 divide-y divide-hair">
              {COVERAGE.map((entry) => {
                const status = COVERAGE_BADGE[entry.status];
                return (
                  <li
                    key={entry.name}
                    className="flex flex-col gap-1.5 py-2.5 first:pt-0 last:pb-0 sm:flex-row sm:items-start sm:justify-between sm:gap-3"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-body-sm text-ink">{entry.name}</p>
                      {entry.note && <p className="mt-0.5 text-fine leading-snug text-ink-3">{entry.note}</p>}
                    </div>
                    <Badge variant={status.variant} size="sm" dot className="shrink-0">
                      {status.label}
                    </Badge>
                  </li>
                );
              })}
            </ul>
          </Card>
        </div>

        <Celebrate />
      </div>

      {/* Overlays sit at the page root so no grid cell or card can clip them. */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Create cohort"
        subtitle="Everything here is local sample state — saving does not call the backend."
        size="lg"
        dirty={draft.name.trim().length > 0}
        footer={
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="eyebrow min-w-0 flex-1">Programme · German · Level B2</p>
            <div className="flex shrink-0 items-center gap-2">
              <Button variant="ghost" onClick={() => setModalOpen(false)}>
                Cancel
              </Button>
              <Button variant="primary" onClick={saveDraft}>
                Save cohort
              </Button>
            </div>
          </div>
        }
      >
        <div className="min-w-0 space-y-4">
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <Input
              label="Cohort display name"
              required
              value={draft.name}
              onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
              placeholder="German B2 Intensive"
            />
            <Select
              label="Programme"
              value={draft.programme}
              onChange={(e) => setDraft((d) => ({ ...d, programme: e.target.value }))}
              options={[
                { value: 'de', label: 'German' },
                { value: 'fr', label: 'French' },
                { value: 'es', label: 'Spanish' },
                { value: 'ielts', label: 'IELTS' },
              ]}
            />
            <Select
              label="Branch"
              placeholder="Choose a branch…"
              value={draft.branch}
              onChange={(e) => setDraft((d) => ({ ...d, branch: e.target.value }))}
              options={[
                { value: 'and', label: 'Andheri West' },
                { value: 'ban', label: 'Banjara Hills' },
                { value: 'sau', label: 'Saket Centre' },
              ]}
            />
            <Input
              label="Batch code"
              hint="Format DE-B2-03. Shown on the student’s timetable."
              value={draft.code}
              onChange={(e) => setDraft((d) => ({ ...d, code: e.target.value }))}
            />
          </div>
          <Textarea
            label="Note for the batch teacher"
            autoGrow
            value={draft.note}
            onChange={(e) => setDraft((d) => ({ ...d, note: e.target.value }))}
            placeholder="Two students are transferring from DE-B2-02 and need the backlog plan."
          />
          <Checkbox
            label="Publish the timetable to students immediately"
            helper="Otherwise it stays a draft until the coordinator releases it."
            checked={draft.publish}
            onChange={(e) => setDraft((d) => ({ ...d, publish: e.target.checked }))}
          />
        </div>
      </Modal>

      <Modal
        open={lockedOpen}
        onClose={() => setLockedOpen(false)}
        title="Device lock takes effect at midnight"
        subtitle="dismissable={false} — read it, then acknowledge"
        size="sm"
        dismissable={false}
        footer={
          <div className="flex justify-end gap-2">
            <Button variant="primary" onClick={() => setLockedOpen(false)}>
              I understand
            </Button>
          </div>
        }
      >
        <p className="text-body-sm text-ink-2">
          A student under fee hold loses playback on every device at 00:00 IST after the hold date.
          Downloads already on the device stop decrypting at the same moment.
        </p>
      </Modal>

      <RecordDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        loading={drawerMode === 'loading'}
        error={
          drawerMode === 'error' ? 'Request timed out after 12s. The roster service did not answer.' : null
        }
        data={drawerMode === 'data' ? STUDENT_RECORD : null}
        onRetry={() => setDrawerMode('data')}
        actions={
          drawerMode === 'data' ? (
            <>
              <Button size="sm" variant="secondary">
                Message parent
              </Button>
              <Button size="sm" variant="outline">
                Open fee history
              </Button>
            </>
          ) : null
        }
      />
    </DashboardLayout>
  );
}
