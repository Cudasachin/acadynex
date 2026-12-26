import { useState, useEffect, useRef } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Button from '../components/Button';
import Badge from '../components/Badge';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import Modal from '../components/Modal';
import StatBand from '../components/StatBand';
import { SkeletonListPage } from '../components/Skeleton';
import { CalendarIcon, ClockFilledIcon } from '../components/Icon';
import Input from '../components/Input';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import Checkbox from '../components/ui/Checkbox';
import Tooltip from '../components/ui/Tooltip';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';
import MeetingRoom from '../features/meeting/MeetingRoom';
import { storageGet, storageSet } from '../utils/storageKeys';
import WeeklyTimetable from '../components/WeeklyTimetable';
import { useConfirm } from '../hooks/useConfirm';

function ListCheckIcon({ className = 'w-3.5 h-3.5' }) {
  return (
    <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={1.75}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
    </svg>
  );
}

function formatIST(dateStr) {
  if (!dateStr) return '—';
  return new Date(dateStr).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true
  }) + ' IST';
}

function effectiveStatus(cls) {
  if (cls.status === 'completed' || cls.status === 'cancelled') return cls.status;
  if (cls.status === 'live') return 'live';
  // Only derive completion from the clock when a real duration is known;
  // otherwise trust the stored status rather than inventing a class length.
  if (!cls.duration) return cls.status;
  const now = new Date();
  const start = new Date(cls.scheduled_at);
  const endWithGrace = new Date(start.getTime() + (cls.duration + 15) * 60 * 1000);
  if (endWithGrace < now) return 'completed';
  return 'scheduled';
}

function canStartClass(scheduledAt) {
  const now = new Date();
  const scheduled = new Date(scheduledAt);
  const minutesUntil = (scheduled - now) / (1000 * 60);
  return minutesUntil <= 5;
}

function formatDuration(minutes) {
  if (!minutes) return '—';
  const m = Math.round(minutes);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `${h}h ${rem}min` : `${h}h`;
}

/**
 * "in 42 min" — the teacher's next action is usually *wait until the launch
 * window opens*, so the page has to say when that is. The list re-renders on
 * the 10s poll, so this stays honest without a second timer.
 */
function untilLabel(dateStr) {
  if (!dateStr) return '';
  const ms = new Date(dateStr).getTime() - Date.now();
  if (!Number.isFinite(ms)) return '';
  const mins = Math.round(ms / 60000);
  if (mins <= 0) return 'launch window open';
  if (mins < 60) return `opens in ${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hrs < 24) return rem ? `opens in ${hrs}h ${rem}m` : `opens in ${hrs}h`;
  return `opens in ${Math.round(hrs / 24)} days`;
}

export default function TeacherLiveClassPage() {
  const confirm = useConfirm();
  const [searchParams] = useSearchParams();
  const user = useAuthStore((state) => state.user);
  const [isInClass, setIsInClass] = useState(false);
  const [classInfo, setClassInfo] = useState(null);
  const [liveClasses, setLiveClasses] = useState([]);
  const [batches, setBatches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showScheduleModal, setShowScheduleModal] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [editingClass, setEditingClass] = useState(null);
  const [drawerBatch, setDrawerBatch] = useState(null);
  const [endingClassId, setEndingClassId] = useState(null);
  const [startingClassId, setStartingClassId] = useState(null);
  const [viewMode, setViewMode] = useState('list'); // 'list' | 'timetable'
  // Phase 8 #5 — how many breakout groups the NEXT class starts with. It is a
  // per-session choice (the room is created once, at launch), so it lives in
  // component state rather than on the class row; localStorage just keeps the
  // teacher's habit between visits. 0 = off, which is the default.
  const [breakoutGroups, setBreakoutGroups] = useState(() => {
    const saved = Number(storageGet('acadynex:breakout-groups'));
    return [2, 3, 4, 6].includes(saved) ? saved : 0;
  });
  const chooseBreakoutGroups = (n) => {
    setBreakoutGroups(n);
    storageSet('acadynex:breakout-groups', n);
  };
  // Mirrors `startingClassId` in a ref so the re-entrancy guard in startClass()
  // sees the in-flight request synchronously — the state value is not yet
  // committed at the moment a second call would read it.
  const startingClassRef = useRef(null);

  const getISTDefault = () => {
    const now = new Date();
    const thirtyMinsLater = new Date(now.getTime() + 30 * 60 * 1000);
    const istString = thirtyMinsLater.toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' });
    return istString.slice(0, 16).replace(' ', 'T');
  };

  // Both dialogs post the same eight keys, so they share one shape factory.
  const blankSession = () => ({
    batch_id: '',
    title: '',
    description: '',
    scheduled_at: getISTDefault(),
    duration: 60,
    is_backlog: false,
    is_english_class: false,
    broadcast_mode: false
  });

  // `formData` belongs to the Schedule dialog and `editData` to the Edit one.
  // They used to be the same object, so editing a class left its title and
  // agenda sitting in the form the next "Schedule Session" click opened — and
  // saving that created a copy of the class you had just edited.
  const [formData, setFormData] = useState(blankSession);
  const [editData, setEditData] = useState(blankSession);
  const [submitting, setSubmitting] = useState(false);
  const navigate = useNavigate();
  const classId = searchParams.get('id');
  // "Classes" on a demo batch lands here with ?batch=. The page has no
  // batch filter to set, so the least surprising answer is to bring that
  // batch's card into view once — otherwise the parameter is silently
  // dropped and the teacher scans the whole grid for what they asked for.
  const batchParam = searchParams.get('batch');
  const batchFocusedRef = useRef(false);

  // Any open dialog pauses the list poll and the auto-start jump below.
  const dialogOpen = showScheduleModal || showEditModal || !!drawerBatch;
  // The interval closure is created once, so it reads the live answer through a
  // ref rather than the value captured when the interval was set up.
  const dialogOpenRef = useRef(false);

  // `fetchData` sets state, so it is re-created on every render and cannot be a
  // dependency (the effect would re-run every render); it also cannot be wrapped
  // in useCallback, because the React Compiler rejects memoising a state writer.
  // Polling once the signed-in user is known is the intended trigger.
  useEffect(() => {
    if (user) {
      fetchData();
      const interval = setInterval(() => {
        // A refetch that rewrites the rows under an open dialog used to fire the
        // auto-start effect mid-edit and drop the teacher into a classroom.
        if (!dialogOpenRef.current) fetchData();
      }, 10000);
      return () => clearInterval(interval);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  useEffect(() => {
    dialogOpenRef.current = dialogOpen;
  }, [dialogOpen]);

  async function fetchData() {
    try {
      if (!user?.id) { setLoading(false); return; }
      const [classesRes, batchesRes] = await Promise.all([
        api.get('/live-classes/teacher-classes').catch(() => ({ data: { classes: [] } })),
        api.get(`/batches/teacher/${user.id}/batches`).catch(() => ({ data: { batches: [] } }))
      ]);
      setLiveClasses(classesRes.data.classes || []);
      setBatches(batchesRes.data.batches || []);
      if (classId) {
        const found = classesRes.data.classes.find(c => c.id === parseInt(classId));
        // Same guard as the student page: never let a list refresh wipe the
        // `joinUrl` of the room the teacher is already inside.
        if (found) setClassInfo((prev) => (prev?.joinUrl && !found.joinUrl ? prev : found));
      }
    } catch {
      toast.error('Failed to load classes');
    } finally {
      setLoading(false);
    }
  }

  const handleScheduleClass = async (e) => {
    e.preventDefault();
    const selectedBatch = batches.find(b => String(b.id) === String(formData.batch_id));
    if (selectedBatch?.start_date) {
      const batchStart = new Date(selectedBatch.start_date);
      const scheduled = new Date(formData.scheduled_at);
      const threshold = selectedBatch.is_demo_batch 
        ? new Date(batchStart.getTime() - 24 * 60 * 60 * 1000)
        : batchStart;

      if (scheduled < threshold) {
        toast.error(`Class cannot be scheduled before batch start date (${batchStart.toLocaleDateString('en-IN')})`);
        return;
      }
    }

    // Double-booked teachers and batches are the one schedule mistake that costs
    // a class outright, so the clash is surfaced before the POST, not after.
    try {
      const { data } = await api.get('/live-classes/conflicts', {
        params: {
          batch_id: formData.batch_id,
          scheduled_at: formData.scheduled_at,
          duration: formData.duration || 60,
        },
      });
      const clashes = data?.conflicts || [];
      if (clashes.length > 0) {
        const first = clashes[0];
        const proceed = await confirm({
          title: `${clashes.length} scheduling clash${clashes.length > 1 ? 'es' : ''}`,
          message: `${first.instructor_name || 'This teacher'} is already in "${first.title}" (${first.batch_name || 'another batch'}) at that time.`,
          detail: clashes.slice(1).map((c) => `• ${c.title} — ${c.batch_name || '—'} (${(c.reasons || []).join(', ') || 'overlapping time'})`).join('\n'),
          confirmLabel: 'Schedule anyway',
          cancelLabel: 'Pick another time',
          tone: 'danger',
        });
        if (!proceed) return;
      }
    } catch {
      // A clash probe that fails must not block scheduling — but skipping the
      // check silently would be worse than saying so.
      toast('Could not check for clashes. Please double-check the time.');
    }
    try {
      setSubmitting(true);
      await api.post('/live-classes', formData);
      toast.success('Class scheduled successfully!');
      setShowScheduleModal(false);
      setFormData(blankSession());
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to schedule class');
    } finally {
      setSubmitting(false);
    }
  };

  const handleEditClass = (classItem) => {
    setEditingClass(classItem);
    const d = new Date(classItem.scheduled_at);
    const istStr = d.toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' });
    setEditData({
      batch_id: classItem.batch_id,
      title: classItem.title,
      description: classItem.description || '',
      scheduled_at: istStr.slice(0, 16).replace(' ', 'T'),
      duration: classItem.duration,
      is_backlog: classItem.is_backlog || false,
      is_english_class: classItem.is_english_class || false,
      broadcast_mode: classItem.broadcast_mode || false
    });
    setShowEditModal(true);
  };

  const handleUpdateClass = async (e) => {
    e.preventDefault();
    try {
      setSubmitting(true);
      await api.put(`/live-classes/${editingClass.id}`, editData);
      toast.success('Class updated successfully!');
      setShowEditModal(false);
      setEditingClass(null);
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to update class');
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelClass = async (id) => {
    if (!(await confirm({ title: 'Cancel Live Class?', message: 'Are you sure you want to cancel this scheduled live class?', confirmLabel: 'Cancel Class', variant: 'danger' }))) return;
    try {
      await api.delete(`/live-classes/${id}`);
      toast.success('Class cancelled');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to cancel class');
    }
  };

  const handleEndClass = async (id, title) => {
    if (!(await confirm(`Are you sure you want to end "${title || 'this session'}"? This will stop the meeting, finalize the recording, and mark the class as completed.`))) {
      return;
    }
    setEndingClassId(id);
    try {
      await api.post(`/live-classes/${id}/end`, {});
      toast.success('Class successfully completed and finalized!');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to end class');
    } finally {
      setEndingClassId(null);
    }
  };

  const startClass = async (classData) => {
    if (!canStartClass(classData.scheduled_at) && classData.status !== 'live') {
      const scheduled = new Date(classData.scheduled_at);
      const minutesUntil = Math.ceil((scheduled - new Date()) / (1000 * 60));
      toast.error(`Starts in ${minutesUntil} mins. Host can enter 5 mins prior.`);
      return;
    }
    // Guard against a second POST for the same class while the first is still in
    // flight. Two sources race here: the button (previously never disabled, since
    // `startingClassId` was set but never read) and the auto-start effect below,
    // which calls startClass as soon as the class becomes enterable. A duplicate
    // /join made the backend create/flip the room twice.
    if (startingClassRef.current === classData.id) return;
    if (isInClass) return;
    startingClassRef.current = classData.id;
    setStartingClassId(classData.id);
    try {
      // For a moderator this also creates/ensures the plugNmeet room server-side
      // and flips the class to live, so the room exists before the iframe loads.
      const response = await api.post(`/live-classes/${classData.id}/join`, {
        // Only the moderator's own start reaches room creation server-side, so
        // this is inert for anyone else (and the backend ignores it for a
        // non-moderator). Omitted entirely when off, so a student join payload
        // never carries it.
        ...(breakoutGroups ? { breakout_groups: breakoutGroups } : {}),
      });
      const { joinUrl, token, is_moderator } = response.data;
      setClassInfo({
        ...classData,
        ...response.data.class,
        is_moderator: is_moderator !== false,
        joinUrl,
        token,
      });
      setIsInClass(true);
    } catch (error) {
      toast.error('Failed to start meeting: ' + (error.response?.data?.error || error.message));
    } finally {
      startingClassRef.current = null;
      setStartingClassId(null);
    }
  };

  // Auto-start: opening /dashboard/classes?id=N (from an orphaned-class alert, a
  // notification, or a shared link) should drop the teacher straight into the
  // room once the class list arrives and the class is enterable.
  useEffect(() => {
    if (dialogOpen) return;
    if (!loading && classId && liveClasses.length > 0 && !isInClass) {
      const targetClass = liveClasses.find(c => String(c.id) === String(classId));
      if (targetClass) {
        const status = effectiveStatus(targetClass);
        if (status === 'live' || canStartClass(targetClass.scheduled_at)) {
          navigate('/dashboard/classes', { replace: true });
          // This is a one-shot external side effect — leave the list, create the
          // room, enter it — not a state cascade. `startClass` disables the
          // launch button and takes `startingClassRef` before it awaits, so it
          // cannot re-enter. The rule flags the call because the function sets
          // state before its first await; moving that setState after the await
          // would make the button look idle while the join is in flight, which is
          // the double-click window this was fixed for.
          startClass(targetClass);
        }
      }
    }
  // `startClass` sets state, so it cannot be a dependency here (see the note on
  // the polling effect above). The listed deps are the auto-start trigger points.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, classId, liveClasses, isInClass, navigate, dialogOpen]);

  // Deep link from a demo batch's Classes button.
  useEffect(() => {
    if (!batchParam || batchFocusedRef.current || loading || liveClasses.length === 0) {
      return undefined;
    }
    const target = document.getElementById(`batch-focus-${batchParam}`);
    if (!target) return undefined;
    batchFocusedRef.current = true;
    target.scrollIntoView({ block: 'center' });
    return undefined;
  }, [batchParam, loading, liveClasses]);

  const handleTeacherLeave = () => {
    setIsInClass(false);
    setClassInfo(null);
    fetchData();
  };

  if (isInClass && classInfo) {
    return (
      <MeetingRoom
        classId={classInfo.id}
        batchId={classInfo.batch_id}
        isModerator={!!classInfo.is_moderator}
        classInfo={classInfo}
        onEnded={handleTeacherLeave}
        onRetry={() => startClass(classInfo)}
      />
    );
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

  const liveNow = liveClasses.filter(c => effectiveStatus(c) === 'live');
  const upcoming = liveClasses
    .filter(c => effectiveStatus(c) === 'scheduled')
    .sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
  const nextSession = upcoming[0] || null;
  const completedCount = liveClasses.filter(c => effectiveStatus(c) === 'completed').length;
  const past = liveClasses
    .filter(c => effectiveStatus(c) === 'completed' || effectiveStatus(c) === 'cancelled')
    .sort((a, b) => new Date(b.scheduled_at) - new Date(a.scheduled_at));

  const kpiStats = [
    { label: 'Live Now', value: liveNow.length, tone: liveNow.length > 0 ? 'text-bad' : 'text-ink' },
    { label: 'Scheduled Upcoming', value: upcoming.length, tone: 'text-acc' },
    { label: 'Completed Sessions', value: completedCount, tone: 'text-ok' },
    { label: 'Assigned Cohorts', value: batches.length },
  ];

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Top Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Teaching Operations</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">Live Classes</h1>
            <p className="text-body-sm text-ink-3 mt-1">Schedule, host, and manage real-time interactive video sessions</p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="inline-flex p-1 bg-slab border border-hair rounded-full gap-1">
              <button
                type="button"
                onClick={() => setViewMode('list')}
                className={`px-3 py-1.5 h-9 sm:h-8 rounded-full text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc ${
                  viewMode === 'list'
                    ? 'bg-card text-ink shadow-e-pill'
                    : 'text-ink-3 hover:bg-card/50 hover:text-ink'
                }`}
              >
                <ListCheckIcon className="w-3.5 h-3.5" /> Cards
              </button>
              <button
                type="button"
                onClick={() => setViewMode('timetable')}
                className={`px-3 py-1.5 h-9 sm:h-8 rounded-full text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 active:scale-[0.98] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc ${
                  viewMode === 'timetable'
                    ? 'bg-card text-ink shadow-e-pill'
                    : 'text-ink-3 hover:bg-card/50 hover:text-ink'
                }`}
              >
                <CalendarIcon className="w-3.5 h-3.5" /> Weekly Timetable
              </button>
            </div>

            <Button size="sm" className="h-10 sm:h-9" onClick={() => setShowScheduleModal(true)}>
              + Schedule Session
            </Button>
          </div>
        </div>

        <StatBand stats={kpiStats} items={kpiStats} />

        {/* Phase 8 #5 — pre-assigned breakout groups for the NEXT class you
            launch. The room is created once, at launch, so the choice cannot
            be changed from inside the meeting; it pre-fills plugNmeet's
            breakout panel with groups already split from the batch roster. */}
        <div className="flex flex-wrap items-center gap-2 text-micro">
          <span className="font-semibold text-ink-2">Breakout groups on start</span>
          <div className="flex gap-1 rounded-full border border-hair bg-card p-0.5">
            {[0, 2, 3, 4, 6].map((n) => (
              <Tooltip
                key={n}
                label={
                  n === 0
                    ? 'Start without groups; create them from inside the meeting.'
                    : `Split the roster into ${n} groups the moment the room opens.`
                }
              >
                <button
                  type="button"
                  onClick={() => chooseBreakoutGroups(n)}
                  aria-pressed={breakoutGroups === n}
                  className={`h-8 min-w-11 rounded-full px-2 font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc max-sm:h-11 ${
                    breakoutGroups === n
                      ? 'bg-acc text-on-acc'
                      : 'text-ink-3 hover:bg-inset hover:text-ink'
                  }`}
                >
                  {n === 0 ? 'Off' : n}
                </button>
              </Tooltip>
            ))}
          </div>
          <span className="text-ink-4">
            {breakoutGroups === 0
              ? 'Groups are created from inside the meeting as before.'
              : `The class you launch next opens with the roster split into ${breakoutGroups} groups.`}
          </span>
        </div>

        {viewMode === 'timetable' ? (
          <div className="max-w-full overflow-x-auto overscroll-x-contain">
            <WeeklyTimetable
              classes={liveClasses}
              onJoinClass={startClass}
              isTeacher={true}
            />
          </div>
        ) : (
          <>
            {/* Nothing live yet, so the page still answers "what is my next
                action?" with one obvious control instead of opening on an empty
                red section the teacher has to read past. */}
            {liveNow.length === 0 && nextSession && (
              <div className="flex flex-col gap-3 rounded-card border border-acc/30 bg-acc-tint/40 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 items-start gap-3">
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-ctrl bg-acc text-on-acc">
                    <CalendarIcon className="w-4 h-4" />
                  </span>
                  <div className="min-w-0">
                    <p className="font-mono text-micro uppercase tracking-[0.12em] text-acc-ink">Next session</p>
                    <p className="truncate text-sm font-bold text-ink">{nextSession.title}</p>
                    <p className="truncate font-mono text-micro text-ink-3">
                      {formatIST(nextSession.scheduled_at)}
                      {nextSession.batch_name ? ` - ${nextSession.batch_name}` : ''}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-start gap-1.5 sm:items-end">
                  <Button
                    size="sm"
                    className="h-11 w-full sm:h-9 sm:w-auto"
                    variant={canStartClass(nextSession.scheduled_at) ? 'primary' : 'secondary'}
                    onClick={() => startClass(nextSession)}
                    disabled={startingClassId === nextSession.id}
                  >
                    {startingClassId === nextSession.id
                      ? 'Opening...'
                      : canStartClass(nextSession.scheduled_at) ? 'Launch Session Now' : (untilLabel(nextSession.scheduled_at) || 'Not open yet')}
                  </Button>
                  <p className="text-micro text-ink-3 sm:text-right">
                    {canStartClass(nextSession.scheduled_at)
                      ? 'Launch window is open. Entering flips the room to live.'
                      : 'You can open the room 5 minutes before the start time.'}
                  </p>
                </div>
              </div>
            )}

            {/* ACTIVE LIVE CLASS SECTION */}
            {liveNow.length > 0 && (
          <div className="space-y-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="relative flex h-2.5 w-2.5">
                  <span className="animate-ping motion-reduce:animate-none absolute inline-flex h-full w-full rounded-full bg-bad opacity-75"></span>
                  <span className="relative inline-flex rounded-full h-2.5 w-2.5 bg-bad"></span>
                </span>
                <h2 className="text-fine font-semibold uppercase tracking-wider text-bad font-mono">
                  Active Live Session in Progress
                </h2>
              </div>
              <span className="text-xs font-medium text-ink-4 font-mono">
                {liveNow.length} active room{liveNow.length > 1 ? 's' : ''}
              </span>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {liveNow.map(classItem => (
                <div
                  key={classItem.id}
                  className="rounded-card border-2 border-bad bg-card p-4 sm:p-6 shadow-e-float transition-all hover:border-bad space-y-4"
                >
                  <div className="space-y-4">
                    {/* Badge & Cohort info */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-micro font-semibold uppercase tracking-wider bg-acc-tint text-acc-ink border border-acc-hair mb-2 font-mono">
                          {classItem.batch_name || 'Cohort Session'}
                        </span>
                        <h3 className="text-h4 font-bold text-ink tracking-tight break-words">
                          {classItem.title}
                        </h3>
                      </div>
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-bad-tint text-bad-ink border border-bad-hair shrink-0 font-mono">
                        <span className="w-1.5 h-1.5 rounded-full bg-bad animate-ping motion-reduce:animate-none"></span>
                        LIVE
                      </span>
                    </div>

                    {/* Metadata Chips */}
                    <div className="flex flex-wrap items-center gap-2.5 text-xs text-ink-3">
                      <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-tile border border-hair font-mono text-micro">
                        <ClockFilledIcon className="w-3.5 h-3.5 text-ink-3" />
                        {classItem.duration ? `${classItem.duration} mins duration` : 'Duration not set'}
                      </span>
                      <span className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-tile border border-hair font-mono text-micro">
                        <CalendarIcon className="w-3.5 h-3.5 text-ink-3" />
                        Started {formatIST(classItem.scheduled_at)}
                      </span>
                    </div>

                    {/* One dominant next action. The destructive control sits
                        under a hairline labelled as a control group, so it can
                        never be read as an equal-weight alternative to
                        entering the room. */}
                    <div className="space-y-2.5 pt-2">
                      <button
                        onClick={() => startClass(classItem)}
                        disabled={startingClassId === classItem.id}
                        className="w-full h-12 px-5 rounded-ctrl font-semibold text-sm text-on-acc bg-acc hover:bg-acc-ink shadow-e-pill transition-all active:scale-[0.98] cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-wait focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                      >
                        {startingClassId === classItem.id ? 'Opening…' : 'Enter Classroom'}
                        {startingClassId !== classItem.id && (
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
                          </svg>
                        )}
                      </button>
                      <p className="text-center text-micro text-ink-4">
                        Entering ensures the room is live and drops you in as host.
                      </p>

                      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hair pt-2.5">
                        <span className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">
                          Session controls
                        </span>
                        <button
                          onClick={() => handleEndClass(classItem.id, classItem.title)}
                          disabled={endingClassId === classItem.id}
                          className="h-10 shrink-0 rounded-ctrl border border-bad/30 bg-inset px-3.5 text-xs font-semibold text-bad-ink transition-colors hover:bg-bad hover:text-on-bad active:scale-[0.98] cursor-pointer disabled:opacity-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                        >
                          {endingClassId === classItem.id ? 'Concluding...' : 'End Class for All'}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* UPCOMING CLASSES */}
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-h4 font-bold text-ink flex items-center gap-2">
              Upcoming Scheduled Sessions
              <span className="text-xs px-2 py-0.5 rounded-full bg-tiledeep text-ink-2 font-semibold">
                {upcoming.length}
              </span>
            </h2>
          </div>

          {upcoming.length === 0 ? (
            <Card>
              <EmptyState
                icon={CalendarIcon}
                title="No upcoming sessions scheduled"
                helper="Plan and schedule your next live lecture, workshop, or doubt-clearing session for your cohort."
                action={
                  <Button size="sm" className="h-10" onClick={() => setShowScheduleModal(true)}>
                    + Schedule Session
                  </Button>
                }
              />
            </Card>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {upcoming.map(classItem => {
                const canStart = canStartClass(classItem.scheduled_at);
                const isNext = nextSession && String(nextSession.id) === String(classItem.id);
                return (
                  <Card
                    key={classItem.id}
                    className={`p-4 sm:p-5 flex flex-col justify-between gap-4 text-left transition-colors hover:border-acc/50 ${
                      isNext ? 'ring-2 ring-acc/30' : ''
                    }`}
                  >
                    <div className="space-y-2.5">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                          <span className="text-micro font-bold uppercase tracking-wider text-acc-ink bg-acc-tint border border-acc-hair px-2.5 py-0.5 rounded-full font-mono truncate">
                            {classItem.batch_name || 'Cohort'}
                          </span>
                          {isNext && <Badge variant="accent" dot>Next up</Badge>}
                          {classItem.is_backlog && (
                            <Badge variant="neutral">Backlog</Badge>
                          )}
                          {classItem.broadcast_mode && (
                            <Badge variant="neutral">Broadcast · students view-only</Badge>
                          )}
                        </div>
                        {canStart ? (
                          <Badge variant="warn" dot>Ready to launch</Badge>
                        ) : (
                          <Badge variant="neutral">Scheduled</Badge>
                        )}
                      </div>
                      <div>
                        <h3 className="font-bold text-body-sm text-ink leading-snug line-clamp-2 font-display">
                          {classItem.title}
                        </h3>
                        {classItem.description && (
                          <p className="text-xs text-ink-3 mt-1 line-clamp-2 leading-relaxed">
                            {classItem.description}
                          </p>
                        )}
                      </div>
                      <div className="text-xs text-ink-3 space-y-1.5 pt-1 font-mono">
                        <p className="flex items-center gap-2">
                          <CalendarIcon className="w-3.5 h-3.5 text-ink-4 shrink-0" />
                          <span className="truncate">{formatIST(classItem.scheduled_at)}</span>
                        </p>
                        <p className="flex items-center gap-2">
                          <ClockFilledIcon className="w-3.5 h-3.5 text-ink-4 shrink-0" />
                          <span>{classItem.duration ? `${classItem.duration} mins planned` : 'Duration not set'}</span>
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 border-t border-hair pt-3">
                      <Button
                        size="xs"
                        className="h-10 flex-1 sm:h-8"
                        variant={canStart ? 'primary' : 'secondary'}
                        onClick={() => startClass(classItem)}
                        disabled={startingClassId === classItem.id}
                        title={canStart ? 'Open the room now' : 'You can launch 5 minutes before the start time'}
                      >
                        {startingClassId === classItem.id
                          ? 'Opening…'
                          : canStart ? 'Launch Session →' : (untilLabel(classItem.scheduled_at) || 'Starts 5m Before')}
                      </Button>
                      {/* Secondary actions grouped against the right edge behind
                          a divider, so the launch control is the only thing on
                          the left of this row. */}
                      <div className="flex shrink-0 items-center gap-1.5 border-l border-hair pl-2">
                        <Button size="xs" variant="secondary" className="h-10 sm:h-8" onClick={() => handleEditClass(classItem)}>
                          Edit
                        </Button>
                        <button
                          onClick={() => handleCancelClass(classItem.id)}
                          className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-ctrl text-ink-4 transition-colors hover:bg-bad-tint hover:text-bad active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc cursor-pointer sm:h-8 sm:w-8"
                          title="Cancel Session"
                          aria-label="Cancel session"
                        >
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                          </svg>
                        </button>
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )}
        </div>

        {/* CLASS HISTORY */}
        {past.length > 0 && (
          <div className="space-y-4 pt-2">
            <h2 className="text-h4 font-bold text-ink">Class History & Recordings</h2>
            {(() => {
              const byBatch = {};
              past.forEach(cls => {
                const key = cls.batch_id || 'no-batch';
                const label = cls.batch_name || 'Independent Sessions';
                if (!byBatch[key]) byBatch[key] = { label, classes: [] };
                byBatch[key].classes.push(cls);
              });

              return (
                <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5">
                  {Object.entries(byBatch).map(([batchId, { label, classes }]) => (
                    <button
                      key={batchId}
                      id={`batch-focus-${batchId}`}
                      type="button"
                      className="w-full text-left p-4 rounded-inner border border-hair bg-card/60 hover:border-acc/50 hover:shadow-e-pill active:bg-inset transition-all cursor-pointer flex items-center justify-between gap-3 group focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                      onClick={() => setDrawerBatch({ id: batchId, name: label, classes })}
                    >
                      <div className="min-w-0">
                        <h4 className="font-bold text-label-sm text-ink truncate group-hover:text-acc-ink transition-colors">
                          {label}
                        </h4>
                        <p className="text-xs text-ink-3 mt-0.5">
                          {classes.length} completed session{classes.length > 1 ? 's' : ''}
                        </p>
                      </div>
                      <span className="text-xs font-bold text-acc-ink shrink-0 group-hover:translate-x-1 transition-transform">
                        View Records →
                      </span>
                    </button>
                  ))}
                </div>
              );
            })()}
          </div>
        )}
          </>
        )}

        {/* Schedule Modal */}
        <Modal
          open={showScheduleModal}
          onClose={() => setShowScheduleModal(false)}
          title="Schedule Live Session"
          subtitle="Set up a live interactive lecture or doubt-clearing session for your cohort"
          size="lg"
        >
          <form onSubmit={handleScheduleClass} className="space-y-5">
            <fieldset className="space-y-3.5">
              <legend className="eyebrow mb-2.5 text-ink-3">Class details</legend>
              <Select
                label="Cohort Batch"
                required
                value={formData.batch_id}
                onChange={e => setFormData({ ...formData, batch_id: e.target.value })}
                placeholder="Select a cohort batch..."
                options={batches.map(b => ({
                  value: b.id,
                  label: `${b.name}${b.language ? ` — ${b.language}` : ''}${b.level ? ` (${b.level})` : ''}`,
                }))}
              />
              <Input
                label="Session Title"
                required
                value={formData.title}
                onChange={e => setFormData({ ...formData, title: e.target.value })}
                placeholder="e.g. Electrostatics Lecture 4 — Gauss's Law & Applications"
              />
              <Textarea
                label="Agenda / Topic Notes"
                hint="Optional. Key chapters, problem sets, or pre-reading notes for students."
                rows={2}
                value={formData.description}
                onChange={e => setFormData({ ...formData, description: e.target.value })}
                placeholder="Key chapters, problem sets, or pre-reading notes for students..."
              />
            </fieldset>

            <fieldset className="border-t border-hair pt-4">
              <legend className="eyebrow mb-2.5 text-ink-3">When</legend>
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                <Input
                  label="Start Time (IST)"
                  type="datetime-local"
                  required
                  value={formData.scheduled_at}
                  onChange={e => setFormData({ ...formData, scheduled_at: e.target.value })}
                />
                <Input
                  label="Duration (Minutes)"
                  type="number"
                  required
                  min="15"
                  step="15"
                  value={formData.duration}
                  onChange={e => setFormData({ ...formData, duration: parseInt(e.target.value) || 60 })}
                />
              </div>
            </fieldset>

            <fieldset className="border-t border-hair pt-4">
              <legend className="eyebrow mb-2.5 text-ink-3">Delivery options</legend>
              <div className="flex flex-col items-start gap-2.5">
                <Checkbox
                  checked={formData.is_backlog}
                  onChange={(e) => setFormData({ ...formData, is_backlog: e.target.checked })}
                  label="Backlog / Extra Session"
                  helper="No credit unit deduction from the batch fee."
                />
                <Checkbox
                  checked={formData.is_english_class}
                  onChange={(e) => setFormData({ ...formData, is_english_class: e.target.checked })}
                  label="English Medium Session"
                />
                <Checkbox
                  checked={formData.broadcast_mode}
                  onChange={(e) => setFormData({ ...formData, broadcast_mode: e.target.checked })}
                  label="Broadcast / Webinar Mode"
                  helper="Student mic and camera are disabled; live chat only."
                />
              </div>
            </fieldset>

            <div className="flex flex-col-reverse gap-2.5 border-t border-hair pt-4 sm:flex-row">
              <Button size="sm" type="submit" className="h-10 flex-1" loading={submitting}>Schedule Session</Button>
              <Button size="sm" type="button" variant="secondary" className="h-10 flex-1" onClick={() => setShowScheduleModal(false)}>Cancel</Button>
            </div>
          </form>
        </Modal>

        {/* Edit Modal */}
        <Modal
          open={showEditModal && !!editingClass}
          onClose={() => { setShowEditModal(false); setEditingClass(null); }}
          title="Edit Live Session"
          subtitle="Update session title, agenda, or scheduled timing"
          size="lg"
        >
          <form onSubmit={handleUpdateClass} className="space-y-5">
            <fieldset className="space-y-3.5">
              <legend className="eyebrow mb-2.5 text-ink-3">Class details</legend>
              <Input
                label="Session Title"
                required
                value={editData.title}
                onChange={e => setEditData({ ...editData, title: e.target.value })}
              />
              <Textarea
                label="Agenda / Topic Notes"
                hint="Optional. What students should read or revise before this session."
                rows={2}
                value={editData.description}
                onChange={e => setEditData({ ...editData, description: e.target.value })}
                placeholder="Key chapters, problem sets, or pre-reading notes for students..."
              />
            </fieldset>

            <fieldset className="border-t border-hair pt-4">
              <legend className="eyebrow mb-2.5 text-ink-3">When</legend>
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                <Input
                  label="Start Time (IST)"
                  type="datetime-local"
                  required
                  value={editData.scheduled_at}
                  onChange={e => setEditData({ ...editData, scheduled_at: e.target.value })}
                />
                <Input
                  label="Duration (Minutes)"
                  type="number"
                  required
                  min="15"
                  step="15"
                  value={editData.duration}
                  onChange={e => setEditData({ ...editData, duration: parseInt(e.target.value) || 60 })}
                />
              </div>
            </fieldset>

            <fieldset className="border-t border-hair pt-4">
              <legend className="eyebrow mb-2.5 text-ink-3">Delivery options</legend>
              <div className="flex flex-col items-start gap-2.5">
                <Checkbox
                  checked={editData.is_backlog}
                  onChange={(e) => setEditData({ ...editData, is_backlog: e.target.checked })}
                  label="Backlog / Extra Session"
                  helper="No credit unit deduction from the batch fee."
                />
                <Checkbox
                  checked={editData.is_english_class}
                  onChange={(e) => setEditData({ ...editData, is_english_class: e.target.checked })}
                  label="English Medium Session"
                />
                <Checkbox
                  checked={editData.broadcast_mode}
                  onChange={(e) => setEditData({ ...editData, broadcast_mode: e.target.checked })}
                  label="Broadcast / Webinar Mode"
                  helper="Student mic and camera are disabled; live chat only."
                />
              </div>
            </fieldset>

            <div className="flex flex-col-reverse gap-2.5 border-t border-hair pt-4 sm:flex-row">
              <Button size="sm" type="submit" className="h-10 flex-1" loading={submitting}>Update Session</Button>
              <Button size="sm" type="button" variant="secondary" className="h-10 flex-1" onClick={() => { setShowEditModal(false); setEditingClass(null); }}>Cancel</Button>
            </div>
          </form>
        </Modal>

        {/* History Drawer Modal */}
        <Modal
          open={!!drawerBatch}
          onClose={() => setDrawerBatch(null)}
          title={drawerBatch?.name || 'Class History'}
          subtitle={`${drawerBatch?.classes?.length || 0} completed session(s)`}
          size="md"
        >
          <div className="space-y-2.5">
            {drawerBatch?.classes?.map((cls, i) => (
              <div key={cls.id} className="p-3.5 rounded-inner border border-hair bg-inset/60 flex items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <p className="font-bold text-ink truncate">{i + 1}. {cls.title}</p>
                  <p className="text-micro text-ink-3 mt-0.5">{formatIST(cls.scheduled_at)}</p>
                </div>
                <span className="text-micro font-bold text-ok-ink bg-ok/10 px-2 py-1 rounded-seg shrink-0 font-mono tabular-nums">
                  {formatDuration(cls.actual_duration_minutes || cls.duration)}
                </span>
              </div>
            ))}
          </div>
        </Modal>
      </div>
    </DashboardLayout>
  );
}
