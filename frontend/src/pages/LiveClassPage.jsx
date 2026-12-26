import { useState, useEffect, useRef } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Button from '../components/Button';
import Badge from '../components/Badge';
import Card from '../components/Card';
import Modal from '../components/Modal';
import StatBand from '../components/StatBand';
import EmptyState from '../components/EmptyState';
import { VideoOff as VideoOffIcon } from 'lucide-react';
import { SkeletonListPage, SkeletonCard } from '../components/Skeleton';
import {
  CalendarIcon, ClockFilledIcon, UserTeacherIcon, PlayCircleIcon,
  ChatIcon, LockIcon,
} from '../components/Icon';
import api from '../services/api';
import MeetingRoom from '../features/meeting/MeetingRoom';
import WeeklyTimetable from '../components/WeeklyTimetable';
import SignedRecordingPlayer from '../components/SignedRecordingPlayer';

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
  const end = new Date(start.getTime() + (cls.duration + 15) * 60 * 1000);
  if (end < now) return 'completed';
  return 'scheduled';
}

function canJoinClass(scheduledAt, status) {
  return status === 'live';
}

/**
 * "in 42 min" — when the next action is *waiting*, the page still has to say
 * how long. Reading a full IST timestamp and doing the arithmetic in your head
 * is the textual answer this replaces; the list re-renders on the 10s poll, so
 * the figure stays honest without a second timer.
 */
function untilLabel(dateStr) {
  if (!dateStr) return '';
  const ms = new Date(dateStr).getTime() - Date.now();
  if (!Number.isFinite(ms)) return '';
  const mins = Math.round(ms / 60000);
  if (mins <= 0) return 'starting now';
  if (mins < 60) return `in ${mins} min`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hrs < 24) return rem ? `in ${hrs}h ${rem}m` : `in ${hrs}h`;
  return `in ${Math.round(hrs / 24)} days`;
}

/** "started 5 min ago" — the mirror of `untilLabel` for a session that is live. */
function startedAgoLabel(dateStr) {
  if (!dateStr) return '';
  const start = new Date(dateStr).getTime();
  if (!Number.isFinite(start)) return '';
  const mins = Math.max(0, Math.round((Date.now() - start) / 60000));
  if (mins < 1) return 'started just now';
  if (mins < 60) return `started ${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  if (hrs < 24) return rem ? `started ${hrs}h ${rem}m ago` : `started ${hrs}h ago`;
  return `started ${Math.round(hrs / 24)} days ago`;
}

/**
 * The two quiet destinations that sit under every class's primary action.
 * Rendered as real buttons behind a hairline so they never compete with Join.
 */
function ClassSecondaryActions({ classItem, pastEntry, onOpenPast }) {
  const navigate = useNavigate();
  if (!classItem.batch_id && !pastEntry) return null;
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-hair pt-2.5">
      {classItem.batch_id && (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="h-9 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
          aria-label={`Open the cohort chat for ${classItem.batch_name || classItem.title}`}
          onClick={() => navigate(`/dashboard/batches/${classItem.batch_id}/chat`)}
        >
          <ChatIcon className="h-3.5 w-3.5" aria-hidden="true" /> Cohort chat
        </Button>
      )}
      {pastEntry && (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          className="h-9 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
          aria-label={`Open past lessons for ${pastEntry.name}: ${pastEntry.classes.length} completed session${pastEntry.classes.length === 1 ? '' : 's'}`}
          onClick={() => onOpenPast(pastEntry)}
        >
          <PlayCircleIcon className="h-3.5 w-3.5" aria-hidden="true" /> Past lessons
        </Button>
      )}
    </div>
  );
}

export default function LiveClassPage() {
  const [searchParams] = useSearchParams();
  const [isInClass, setIsInClass] = useState(false);
  const [classInfo, setClassInfo] = useState(null);
  const [liveClasses, setLiveClasses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [recordingModal, setRecordingModal] = useState(null);
  const [recordings, setRecordings] = useState([]);
  const [loadingRecordings, setLoadingRecordings] = useState(false);
  const [pastClassesModal, setPastClassesModal] = useState(null);
  const [joiningClassId, setJoiningClassId] = useState(null);
  // Same race the teacher page guards: the Join button and the ?id= auto-join
  // can call joinClass in the same tick, before React flushes the disabled
  // state above. A second POST for the same class has no effect the user can
  // see, but it makes the backend mint a second token for the same seat.
  const joiningRef = useRef(null);
  const [viewMode, setViewMode] = useState('list'); // 'list' | 'timetable'
  const classId = searchParams.get('id');

  /** Pure loader — no state, so the poll effect can await it behind a guard. */
  const loadClasses = async () => {
    const response = await api.get('/live-classes/my-classes');
    return response.data.classes || [];
  };

  const applyClasses = (classes) => {
    setLiveClasses(classes);
    if (classId) {
      const found = classes.find(c => c.id === parseInt(classId));
      // A poll that rewrote this row would silently wipe the `joinUrl` the
      // classroom was entered with, seconds after entering: the page is still
      // in-class, the credentials are gone, and the student is dropped onto
      // the "join link was not issued" card mid-join. Credentials always win.
      if (found) setClassInfo((prev) => (prev?.joinUrl && !found.joinUrl ? prev : found));
    }
  };

  const fetchClasses = async () => {
    try {
      applyClasses(await loadClasses());
    } catch {
      toast.error('Failed to load classes');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    let cancelled = false;

    const run = () => {
      loadClasses()
        .then((classes) => { if (!cancelled) applyClasses(classes); })
        .catch(() => { if (!cancelled) toast.error('Failed to load classes'); })
        .finally(() => { if (!cancelled) setLoading(false); });
    };

    run();
    const pollInterval = setInterval(run, 10000);
    // A poll that lands after unmount would set state on a gone component and
    // could clobber state from a later mount of the same page.
    return () => { cancelled = true; clearInterval(pollInterval); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const joinClass = async (classData) => {
    if (!canJoinClass(classData.scheduled_at, classData.status)) {
      toast.error('Class is not live yet. Please wait for your instructor to launch the session.');
      return;
    }
    if (joiningRef.current === classData.id) return;
    joiningRef.current = classData.id;
    setJoiningClassId(classData.id);
    try {
      const response = await api.post(`/live-classes/${classData.id}/join`, {});
      // The backend decides is_moderator; trusting the client copy of the role
      // is what previously let a student render the teacher's controls.
      const { is_moderator, joinUrl, token, broadcastMode, notice } = response.data;
      // `broadcastMode` is the server's answer for THIS join, not the class row:
      // it is what the classroom lock was actually minted from.
      setClassInfo({
        ...classData,
        ...response.data.class,
        is_moderator,
        joinUrl,
        token,
        broadcast_mode: !!broadcastMode,
        notice: notice || null,
      });
      setIsInClass(true);
    } catch (error) {
      const data = error.response?.data;
      if (data?.code === 'INSUFFICIENT_CREDITS') {
        toast.error('You need at least 1 class credit to join this session.');
      } else {
        toast.error('Failed to join meeting: ' + (data?.error || error.message));
      }
    } finally {
      joiningRef.current = null;
      setJoiningClassId(null);
    }
  };

  // One tap from the dashboard or a notification lands here with ?id=…; while
  // the class is live, join it immediately instead of asking for a second click.
  // The ref stops a re-render (or the 10s poll) from firing a second join and
  // double-recording participation.
  const autoJoinedRef = useRef(null);
  useEffect(() => {
    if (!classId || isInClass) return;
    if (autoJoinedRef.current === String(classId)) return;
    const target = liveClasses.find((c) => String(c.id) === String(classId));
    if (!target || !canJoinClass(target.scheduled_at, target.status)) return;
    autoJoinedRef.current = String(classId);
    // joinClass raises its joining flag synchronously; a synchronous setState
    // right after render is what set-state-in-effect flags. Deferring the call
    // to the next microtask changes nothing observable (the POST is async
    // anyway) and keeps the once-per-class ref guard intact.
    queueMicrotask(() => joinClass(target));

  }, [classId, liveClasses, isInClass]);

  const openRecordings = async (batchId, batchName) => {
    setRecordingModal({ batchId, batchName });
    setLoadingRecordings(true);
    try {
      const response = await api.get(`/recordings/batch/${batchId}`);
      setRecordings(response.data.recordings || []);
    } catch {
      toast.error('Failed to load recordings');
    } finally {
      setLoadingRecordings(false);
    }
  };

  const leaveClass = () => {
    setIsInClass(false);
    setClassInfo(null);
    fetchClasses();
  };

  if (isInClass && classInfo) {
    return (
      <MeetingRoom
        classId={classInfo.id}
        batchId={classInfo.batch_id}
        isModerator={!!classInfo.is_moderator}
        classInfo={classInfo}
        onEnded={leaveClass}
        onRetry={() => joinClass(classInfo)}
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
  const nextClass = upcoming[0] || null;
  const completedCount = liveClasses.filter(c => effectiveStatus(c) === 'completed').length;
  const past = liveClasses
    .filter(c => effectiveStatus(c) === 'completed' || effectiveStatus(c) === 'cancelled')
    .sort((a, b) => new Date(b.scheduled_at) - new Date(a.scheduled_at));

  // One grouping, used twice: the Past section renders one tile per cohort, and
  // each class card links straight to its own cohort's past lessons.
  const pastByBatch = {};
  past.forEach((cls) => {
    const key = cls.batch_id || 'no-batch';
    if (!pastByBatch[key]) {
      pastByBatch[key] = { id: key, name: cls.batch_name || 'Cohort Sessions', classes: [] };
    }
    pastByBatch[key].classes.push(cls);
  });

  const kpiStats = [
    { label: 'Live Now', value: liveNow.length, tone: liveNow.length > 0 ? 'text-bad' : 'text-ink' },
    { label: 'Upcoming Classes', value: upcoming.length, tone: 'text-acc' },
    { label: 'Completed Sessions', value: completedCount, tone: 'text-ok' },
  ];

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Real-Time Sessions</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">Live Classroom</h1>
            <p className="text-body-sm text-ink-3 mt-1">Join live interactive video lessons and review past session recordings</p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex p-1 bg-slab border border-hair rounded-full gap-1">
              <button
                type="button"
                onClick={() => setViewMode('list')}
                aria-pressed={viewMode === 'list'}
                className={`min-h-10 px-3 rounded-full text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
                  viewMode === 'list'
                    ? 'bg-card text-ink shadow-e-pill'
                    : 'text-ink-3 hover:text-ink hover:bg-card/50'
                }`}
              >
                <ListCheckIcon className="w-3.5 h-3.5" /> Cards
              </button>
              <button
                type="button"
                onClick={() => setViewMode('timetable')}
                aria-pressed={viewMode === 'timetable'}
                className={`min-h-10 px-3 rounded-full text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
                  viewMode === 'timetable'
                    ? 'bg-card text-ink shadow-e-pill'
                    : 'text-ink-3 hover:text-ink hover:bg-card/50'
                }`}
              >
                <CalendarIcon className="w-3.5 h-3.5" /> Weekly Timetable
              </button>
            </div>
          </div>
        </div>

        <StatBand stats={kpiStats} items={kpiStats} />

        {viewMode === 'timetable' ? (
          <div className="max-w-full overflow-x-auto overscroll-x-contain">
            <WeeklyTimetable
              classes={liveClasses}
              onJoinClass={joinClass}
              isTeacher={false}
            />
          </div>
        ) : (
          <>
            {/* Nothing live yet — lead with the next session so the page still
                answers "what do I do next?" instead of opening on a dead grid.
                Always shown while a next session exists: it used to disappear
                the second a class went live, which moved the whole page up
                mid-read exactly when the student was scanning for the room. */}
            {nextClass && (
              <div className="flex flex-col gap-3 rounded-card border border-acc/30 bg-acc-tint/40 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 items-start gap-3">
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-ctrl bg-acc text-on-acc">
                    <CalendarIcon className="w-4 h-4" />
                  </span>
                  <div className="min-w-0">
                    <p className="font-mono text-micro uppercase tracking-[0.12em] text-acc-ink">Next up</p>
                    <p className="truncate text-sm font-bold text-ink">{nextClass.title}</p>
                    <p className="truncate font-mono text-micro text-ink-3">
                      {formatIST(nextClass.scheduled_at)}
                      {nextClass.batch_name ? ` · ${nextClass.batch_name}` : ''}
                    </p>
                  </div>
                </div>
                <div className="flex shrink-0 flex-col items-start gap-1 sm:items-end">
                  <span className="rounded-chip border border-hair bg-card px-3 py-1 font-mono text-micro font-bold tabular-nums text-acc">
                    {untilLabel(nextClass.scheduled_at) || 'Scheduled'}
                  </span>
                  <span className="text-micro font-semibold text-ink-3">
                    Room opens when your instructor starts
                  </span>
                </div>
              </div>
            )}

            {/* Live Now Card (§5 C01 / C42). The frame is always mounted — an
                empty section shows a state, it does not remove itself and pull
                everything below it up the page. */}
          <div className="space-y-3.5">
            <div className="flex items-center gap-2">
              <span className="relative flex h-2.5 w-2.5">
                {liveNow.length > 0 && (
                  <span className="animate-ping motion-reduce:animate-none absolute inline-flex h-full w-full rounded-full bg-bad opacity-75"></span>
                )}
                <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${liveNow.length > 0 ? 'bg-bad' : 'bg-ink-4'}`}></span>
              </span>
              <h2 className={`text-fine font-semibold uppercase tracking-wider font-mono ${liveNow.length > 0 ? 'text-bad-ink' : 'text-ink-3'}`}>
                Live now
              </h2>
              <span className="rounded-full bg-bad-tint px-2 py-0.5 font-mono text-micro font-semibold tabular-nums text-bad-ink">
                {liveNow.length}
              </span>
            </div>

            {liveNow.length === 0 && (
              <Card depth="inset">
                <EmptyState
                  icon={VideoOffIcon}
                  title="Nothing is live right now"
                  helper="The room appears here the moment your instructor opens the session."
                />
              </Card>
            )}

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
              {liveNow.map(classItem => (
                <div
                  key={classItem.id}
                  className="rounded-card border-2 border-bad bg-card p-4 sm:p-6 shadow-e-float transition-all hover:border-bad space-y-4"
                >
                  <div className="space-y-4">
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-micro font-semibold uppercase tracking-wider bg-acc-tint text-acc-ink border border-acc-hair mb-2 font-mono">
                          {classItem.batch_name || 'Cohort Batch'}
                        </span>
                        <h3 className="text-h4 font-bold text-ink tracking-tight break-words">
                          {classItem.title}
                        </h3>
                        {classItem.instructor_name && (
                          <p className="text-xs text-ink-3 mt-1 flex items-center gap-1.5">
                            <UserTeacherIcon className="w-3.5 h-3.5 text-ink-4" />
                            Instructor: {classItem.instructor_name}
                          </p>
                        )}
                      </div>
                      <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-bad-tint text-bad-ink border border-bad-hair shrink-0 font-mono">
                        <span className="w-1.5 h-1.5 rounded-full bg-bad animate-ping motion-reduce:animate-none"></span>
                        LIVE
                      </span>
                    </div>

                    <p className="inline-flex items-center gap-1.5 rounded-chip border border-hair bg-inset px-2 py-1 font-mono text-micro font-semibold tabular-nums text-ink-2">
                      <ClockFilledIcon className="h-3.5 w-3.5 shrink-0 text-bad" aria-hidden="true" />
                      {startedAgoLabel(classItem.scheduled_at) || 'in progress'}
                    </p>

                    <button
                      type="button"
                      onClick={() => joinClass(classItem)}
                      disabled={joiningClassId === classItem.id}
                      aria-label={`Join ${classItem.title} now: the live classroom is open`}
                      className={`w-full h-11 px-6 rounded-ctrl font-semibold text-sm text-on-bad bg-bad hover:bg-bad-ink shadow-e-pill transition-all duration-200 ease-soft hover:-translate-y-0.5 active:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 cursor-pointer flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed disabled:hover:translate-y-0`}
                    >
                      {joiningClassId === classItem.id ? 'Joining…' : 'Join Classroom Now'}
                      {joiningClassId !== classItem.id && (
                        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5} aria-hidden="true">
                          <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
                        </svg>
                      )}
                    </button>

                    <ClassSecondaryActions
                      classItem={classItem}
                      pastEntry={classItem.batch_id ? pastByBatch[classItem.batch_id] : null}
                      onOpenPast={setPastClassesModal}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>

        {/* Upcoming Classes */}
        <div className="space-y-4">
          <h2 className="text-h4 font-bold text-ink flex items-center gap-2">
            Upcoming
            <span className="text-xs px-2 py-0.5 rounded-full bg-tiledeep text-ink-2 font-semibold font-mono tabular-nums">
              {upcoming.length}
            </span>
          </h2>

          {upcoming.length === 0 ? (
            <Card>
              <EmptyState
                icon={CalendarIcon}
                title="No live classes currently scheduled"
                helper="Your upcoming cohort sessions will appear here as soon as your instructor schedules them."
              />
            </Card>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {upcoming.map(classItem => {
                const isNext = nextClass && String(nextClass.id) === String(classItem.id);
                return (
                <Card
                  key={classItem.id}
                  className={`p-4 sm:p-5 flex flex-col justify-between gap-4 text-left ${isNext ? 'ring-2 ring-acc/30' : ''}`}
                >
                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-micro font-bold uppercase tracking-wider text-acc-ink bg-acc-tint border border-acc-hair px-2.5 py-0.5 rounded-full font-mono truncate">
                        {classItem.batch_name || 'Cohort'}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {classItem.broadcast_mode && (
                          <Badge variant="neutral">View-only session</Badge>
                        )}
                        <Badge variant={isNext ? 'accent' : 'neutral'} dot={isNext}>
                          {isNext ? 'Next session' : 'Scheduled'}
                        </Badge>
                      </div>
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
                        <span className={`truncate ${isNext ? 'font-semibold text-ink' : ''}`}>{formatIST(classItem.scheduled_at)}</span>
                      </p>
                      <p className="flex items-center gap-2">
                        <ClockFilledIcon className="w-3.5 h-3.5 text-ink-4 shrink-0" />
                        <span>{classItem.duration ? `${classItem.duration} mins planned` : 'Duration not set'}</span>
                      </p>
                      {classItem.instructor_name && (
                        <p className="flex items-center gap-2 font-sans">
                          <UserTeacherIcon className="w-3.5 h-3.5 text-ink-4 shrink-0" />
                          <span className="truncate">{classItem.instructor_name}</span>
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="mt-auto space-y-2.5 border-t border-hair pt-3">
                    <Button
                      type="button"
                      size="md"
                      variant="secondary"
                      disabled={joiningClassId === classItem.id}
                      onClick={() => joinClass(classItem)}
                      aria-label={`Join ${classItem.title}: ${untilLabel(classItem.scheduled_at) || 'scheduled'}. The room opens when your instructor starts.`}
                      className="h-10 w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                    >
                      <LockIcon className="h-3.5 w-3.5" aria-hidden="true" />
                      {joiningClassId === classItem.id
                        ? 'Joining…'
                        : `Join when live · ${untilLabel(classItem.scheduled_at) || 'scheduled'}`}
                    </Button>
                    <ClassSecondaryActions
                      classItem={classItem}
                      pastEntry={classItem.batch_id ? pastByBatch[classItem.batch_id] : null}
                      onOpenPast={setPastClassesModal}
                    />
                  </div>
                </Card>
                );
              })}
            </div>
          )}
        </div>

        {/* Past Cohort History & Recordings */}
        {past.length > 0 && (
          <div className="space-y-4 pt-2">
            <h2 className="text-h4 font-bold text-ink flex items-center gap-2">
              Past lessons &amp; recordings
              <span className="rounded-full bg-tiledeep px-2 py-0.5 font-mono text-xs font-semibold tabular-nums text-ink-2">
                {past.length}
              </span>
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5">
              {Object.values(pastByBatch).map((entry) => (
                <button
                  key={entry.id}
                  type="button"
                  onClick={() => setPastClassesModal(entry)}
                  aria-label={`Open past lessons for ${entry.name}: ${entry.classes.length} completed session${entry.classes.length === 1 ? '' : 's'}`}
                  className="group flex w-full items-center justify-between gap-3 rounded-inner border border-hair bg-card/60 p-4 text-left cursor-pointer transition-all duration-200 ease-soft hover:-translate-y-0.5 hover:border-acc/40 hover:shadow-e-pill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:translate-y-0"
                >
                  <div className="min-w-0">
                    <h4 className="truncate font-bold text-label-sm text-ink transition-colors group-hover:text-acc-ink">
                      {entry.name}
                    </h4>
                    <p className="text-xs text-ink-3 mt-0.5">
                      {entry.classes.length} completed session{entry.classes.length > 1 ? 's' : ''}
                    </p>
                  </div>
                  <span className="text-xs font-bold text-acc-ink shrink-0 group-hover:translate-x-1 motion-reduce:group-hover:translate-x-0 transition-transform">
                    View lessons →
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}
          </>
        )}

        {/* Past Classes Modal */}
        <Modal
          open={!!pastClassesModal}
          onClose={() => setPastClassesModal(null)}
          title={pastClassesModal?.name || 'Past Classes'}
          subtitle={`${pastClassesModal?.classes?.length || 0} completed session(s)`}
          size="md"
        >
          <div className="space-y-2.5 max-h-[60dvh] overflow-y-auto pr-1">
            {pastClassesModal?.classes?.map((cls, i) => (
              <div key={cls.id} className="p-3.5 rounded-inner border border-hair bg-inset/60 flex items-center justify-between gap-3 text-xs">
                <div className="min-w-0">
                  <p className="font-bold text-ink truncate">{i + 1}. {cls.title}</p>
                  <p className="text-micro text-ink-3 mt-0.5">{formatIST(cls.scheduled_at)}</p>
                </div>
                <button
                  type="button"
                  onClick={() => openRecordings(cls.batch_id, cls.batch_name)}
                  aria-label={`Open recordings for ${cls.batch_name || 'this batch'}: ${cls.title}`}
                  className="text-xs font-bold text-acc-ink flex items-center gap-1 shrink-0 min-h-10 px-3 rounded-ctrl bg-acc-tint hover:bg-acc/10 active:scale-[0.98] transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                >
                  <PlayCircleIcon className="w-3.5 h-3.5" aria-hidden="true" />
                  Recording
                </button>
              </div>
            ))}
          </div>
        </Modal>

        {/* Recordings Modal */}
        <Modal
          open={!!recordingModal}
          onClose={() => setRecordingModal(null)}
          title={`Recordings: ${recordingModal?.batchName || 'Batch'}`}
          size="md"
        >
          {loadingRecordings ? (
            <div className="space-y-3">
              {[1, 2].map((i) => (
                <SkeletonCard key={i} className="!shadow-none !border-hair" />
              ))}
            </div>
          ) : recordings.length === 0 ? (
            <EmptyState icon={PlayCircleIcon} title="No recordings yet" helper="Recordings for this batch will appear here after sessions conclude." />
          ) : (
            <div className="space-y-3 max-h-[60dvh] overflow-y-auto">
              {recordings.map((rec) => (
                <div key={rec.id} className="p-3.5 rounded-inner border border-hair bg-inset/50 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="font-bold text-fine sm:text-sm text-ink">{rec.class_title}</h4>
                    <span className="text-micro text-ink-3 shrink-0">{formatIST(rec.scheduled_at)}</span>
                  </div>
                  {rec.stream_url ? (
                    <SignedRecordingPlayer
                      recording={rec}
                      recordingId={rec.id}
                      title={rec.class_title}
                      enableWatermark={true}
                    />
                  ) : (
                    /* Don't say "processing" forever: a recording can be complete
                       on the meeting server and still have no playable file here.
                       Tell the student the truth and point them at support. */
                    <p className="text-fine text-ink-3 leading-relaxed">
                      {rec.status === 'recording'
                        ? 'This session is still being recorded.'
                        : rec.status === 'failed'
                          ? 'This recording could not be produced.'
                          : 'This recording is not available yet. It normally appears within a few minutes of the class ending — if it does not, please contact your batch admin.'}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </Modal>
      </div>
    </DashboardLayout>
  );
}
