import { useState, useEffect } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import StatBand from '../components/StatBand';
import EmptyState from '../components/EmptyState';
import Button from '../components/Button';
import Badge from '../components/Badge';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import Modal from '../components/Modal';
import { UserTeacherIcon, ClockFilledIcon, PlayCircleIcon, CreditCardIcon, ChatIcon, LockIcon, UsersIcon, CalendarIcon, DocumentIcon, MegaphoneIcon } from '../components/Icon';
import { SkeletonDashboard, SkeletonCard } from '../components/Skeleton';
import LoadingSpinner from '../components/LoadingSpinner';
import api from '../services/api';
import AttendanceRegister from '../components/AttendanceRegister';
import BatchTimetableEditor from '../components/BatchTimetableEditor';
import { usePermissions } from '../hooks/usePermissions';
import { useConfirm } from '../hooks/useConfirm';
import { useAuthStore } from '../stores/authStore';
import BatchDoubtBoard from '../components/BatchDoubtBoard';
import StudentIDCardModal from '../components/StudentIDCardModal';
import SendEmailButton from '../components/SendEmailButton';
import SignedRecordingPlayer from '../components/SignedRecordingPlayer';
import AnnouncementComposer from '../components/AnnouncementComposer';

const IdCardIcon = CreditCardIcon;

function AnalyticsTab({ batchId, hideRecordings }) {
  const [recordings, setRecordings] = useState([]);
  const [classes, setClasses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [playingRecording, setPlayingRecording] = useState(null);

  useEffect(() => {
    const fetchAnalytics = async () => {
      try {
        // NOTE: only `recordings` and `classes` are consumed here. The `analytics`
        // block of this same response is rendered by <AnalyticsTab>, which fetches
        // it independently — storing it here too was dead state.
        const [analyticsRes, classesRes] = await Promise.all([
          api.get(`/batches/${batchId}/analytics`),
          api.get(`/live-classes?batchId=${batchId}&status=completed`).catch(() => ({ data: { classes: [] } })),
        ]);
        setRecordings(analyticsRes.data.recordings || []);
        const sorted = (classesRes.data.classes || [])
          .sort((a, b) => new Date(b.scheduled_at) - new Date(a.scheduled_at))
          .slice(0, 20);
        setClasses(sorted);
      } catch {
        toast.error('Failed to load analytics');
      } finally {
        setLoading(false);
      }
    };
    fetchAnalytics();
  }, [batchId]);

  if (loading) return <SkeletonDashboard />;

  const formatIST = (dateStr) => {
    if (!dateStr) return '—';
    return new Date(dateStr).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit', month: 'short', year: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: true
    }) + ' IST';
  };

  return (
    <div className="space-y-6">
      {/* Class Records */}
      {classes.length > 0 && (
        <div>
          <h3 className="text-label-sm font-bold text-ink mb-3">Completed Sessions (Last 20)</h3>
          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5">
            {classes.map(cls => {
              const displayMinutes = cls.actual_duration_minutes || cls.computed_minutes || cls.duration || 0;
              return (
                <Card key={cls.id} className="p-3.5 space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <h4 className="font-bold text-fine text-ink truncate">{cls.title}</h4>
                    <span className="text-micro px-2 py-0.5 rounded-full font-semibold bg-ok-tint text-ok-ink">
                      Completed
                    </span>
                  </div>
                  <p className="text-micro text-ink-3">{formatIST(cls.scheduled_at)}</p>
                  {cls.instructor_name && (
                    <p className="text-micro text-ink-4 flex items-center gap-1"><UserTeacherIcon className="w-3.5 h-3.5" /> {cls.instructor_name}</p>
                  )}
                  <p className="text-micro font-semibold text-acc-ink">
                    <span className="flex items-center gap-1"><ClockFilledIcon className="w-3 h-3" /> {displayMinutes} mins</span>
                  </p>
                </Card>
              );
            })}
          </div>
        </div>
      )}

      {/* Class Recordings */}
      {!hideRecordings && (
        <div>
          <h3 className="text-label-sm font-bold text-ink mb-3">Class Recordings</h3>
          {recordings.length === 0 ? (
            <Card>
              <EmptyState icon={PlayCircleIcon} title="No recordings yet" helper="Class recordings appear here once sessions are recorded." />
            </Card>
          ) : (
            <div className="space-y-2.5">
              {recordings.map(rec => {
                const isPlaying = playingRecording?.id === rec.id;
                const hasVideo = !!rec.stream_url;
                return (
                  <Card key={rec.id} className="p-3.5">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <h4 className="font-bold text-fine sm:text-sm text-ink truncate">{rec.class_title}</h4>
                        <p className="text-micro text-ink-3">{formatIST(rec.scheduled_at)}</p>
                      </div>
                      <div className="shrink-0">
                        {hasVideo ? (
                          <Button size="xs" onClick={() => setPlayingRecording(isPlaying ? null : rec.id)}>
                            {isPlaying ? 'Close' : (
                              <span className="flex items-center gap-1">
                                <PlayCircleIcon className="w-4 h-4" /> Play
                              </span>
                            )}
                          </Button>
                        ) : (
                          <span className="text-micro text-ink-4">No video</span>
                        )}
                      </div>
                    </div>
                    {isPlaying && hasVideo && (
                      <div className="mt-3">
                        <SignedRecordingPlayer
                          recording={rec}
                          recordingId={rec.id}
                          title={rec.title || 'Session Recording'}
                          enableWatermark={true}
                        />
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

const NOTICE_CHIPS = {
  urgent: { label: 'Urgent', variant: 'bad' },
  pinned: { label: 'Pinned', variant: 'warn' },
  normal: { label: 'Normal', variant: 'neutral' },
};

function formatNoticeDate(value) {
  if (!value) return '—';
  return new Date(value).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
  }) + ' IST';
}

function NoticesTab({ batchId, batchName, canCompose, userRole }) {
  const [notices, setNotices] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  // The composer owns its own in-flight flag; `busyId` is only for the row-level
  // "publish now" action, which the list itself drives.
  // The composer's audience picker is fed from GET /batches, which the backend
  // already narrows to the cohorts this account may teach or manage. The page
  // itself only ever fetched the one batch it is showing, so this list is
  // fetched here rather than assumed.
  const [batchOptions, setBatchOptions] = useState([]);
  const [busyId, setBusyId] = useState(null);

  // Raise the loader and clear the previous error when the cohort changes,
  // during render (previous-value comparison) rather than in the effect —
  // setState synchronously right after render is what set-state-in-effect
  // flags. The fetch itself lands in promise callbacks below.
  const [prevNoticeBatch, setPrevNoticeBatch] = useState(batchId);
  if (batchId !== prevNoticeBatch) {
    setPrevNoticeBatch(batchId);
    setLoading(true);
    setError('');
  }

  // Callbacks only — safe to call from the effect. Event handlers that need
  // the loader up first (Retry, publish-now) go through fetchNotices.
  function loadNotices() {
    // `all=1` asks for the management view: notices still waiting on their
    // publish instant and ones already retired, each labelled by the server.
    // It is ignored for non-staff callers, so this cannot leak a future
    // broadcast to a student.
    return api.get(`/announcements/batch/${batchId}?all=1`)
      .then((res) => setNotices((res.data.announcements || []).filter((notice) => !notice.is_deleted)))
      .catch((err) => setError(err.response?.data?.error || 'Failed to load notices for this batch'))
      .finally(() => setLoading(false));
  }

  function fetchNotices(showLoader = false) {
    if (showLoader) {
      setLoading(true);
      setError('');
    }
    return loadNotices();
  }

  useEffect(() => {
    loadNotices();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [batchId]);

  useEffect(() => {
    if (!canCompose) return;
    let cancelled = false;
    api.get('/batches')
      .then((res) => {
        if (!cancelled) setBatchOptions(res.data.batches || res.data || []);
      })
      .catch(() => { /* the picker falls back to this batch alone */ });
    return () => { cancelled = true; };
  }, [canCompose]);

  // A notice dated for next week is invisible on every dashboard until then. If
  // it was mis-dated, the only repair is to release it now, so that is one click.
  async function publishNow(announcementId) {
    setBusyId(announcementId);
    try {
      await api.put(`/announcements/${announcementId}`, { scheduled_at: null });
      toast.success('Notice published now');
      await fetchNotices();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not publish that notice');
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-4">
      {canCompose && (
        <Card className="p-4 space-y-3">
          <div className="flex items-center gap-2.5">
            <span className="w-7 h-7 rounded-tile bg-acc-tint text-acc grid place-items-center shrink-0">
              <MegaphoneIcon className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <h3 className="text-label-sm font-semibold text-ink">Send a Notice</h3>
              <p className="text-micro text-ink-3">Broadcast an announcement to this batch, or to the whole institute.</p>
            </div>
          </div>

          <AnnouncementComposer
            batches={batchOptions.length > 0 ? batchOptions : [{ id: batchId, name: batchName }]}
            defaultBatchId={batchId}
            allowInstituteWide={userRole === 'admin' || userRole === 'sub_admin'}
            submitLabel="Send Notice"
            onPosted={fetchNotices}
          />
        </Card>
      )}

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-label-sm font-semibold text-ink font-display">Batch Notices</h2>
          {!loading && !error && (
            <span className="text-micro text-ink-4 font-mono">{notices.length} total</span>
          )}
        </div>

        {loading ? (
          <Card padded={false}>
            <LoadingSpinner message="Loading notices" />
          </Card>
        ) : error ? (
          <Card className="p-6 text-center space-y-3">
            <p className="text-xs font-semibold text-bad-ink">{error}</p>
            <Button size="xs" variant="secondary" onClick={() => fetchNotices(true)}>Retry</Button>
          </Card>
        ) : notices.length === 0 ? (
          <Card>
            <EmptyState
              icon={MegaphoneIcon}
              title="No notices yet"
              helper="Announcements posted to this batch will appear here."
            />
          </Card>
        ) : (
          <div className="space-y-2.5">
            {notices.map((notice) => {
              const level = notice.priority_level || (notice.priority ? 'urgent' : 'normal');
              const chip = level === 'urgent'
                ? NOTICE_CHIPS.urgent
                : notice.is_pinned
                  ? NOTICE_CHIPS.pinned
                  : NOTICE_CHIPS.normal;
              const state = notice.delivery_state || 'live';
              const stateChip = state === 'scheduled'
                ? { label: 'Scheduled', variant: 'info' }
                : state === 'expired'
                  ? { label: 'Expired', variant: 'neutral' }
                  : null;
              // The server returns both halves of the tally, so a 0% and a
              // "nobody is enrolled" cohort are distinguishable rather than both
              // reading as zero.
              const readCount = Number(notice.read_count) || 0;
              const audienceCount = Number(notice.audience_count) || 0;
              return (
                <Card key={notice.id} className={`p-4 ${state === 'expired' ? 'opacity-70' : ''}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <h3 className="text-label-sm font-semibold text-ink break-words">{notice.title}</h3>
                      <p className="mt-1.5 text-xs text-ink-2 whitespace-pre-wrap break-words leading-relaxed">{notice.content}</p>
                    </div>
                    <div className="flex shrink-0 flex-col items-end gap-1.5">
                      <Badge variant={chip.variant}>{chip.label}</Badge>
                      {stateChip && <Badge variant={stateChip.variant}>{stateChip.label}</Badge>}
                    </div>
                  </div>

                  {(state === 'scheduled' || state === 'expired') && (
                    <p className="mt-2.5 text-micro text-ink-3 border-l-4 border-l-acc bg-inset px-2.5 py-1.5 rounded-r-ctrl">
                      {state === 'scheduled'
                        ? `Appears on every dashboard at ${formatNoticeDate(notice.scheduled_at)}.`
                        : `Stopped showing after ${formatNoticeDate(notice.expires_at)}.`}
                      {notice.scheduled_at && state === 'scheduled' && (
                        <button
                          type="button"
                          onClick={() => publishNow(notice.id)}
                          disabled={busyId === notice.id}
                          className="ml-2 font-semibold text-acc underline underline-offset-2 disabled:opacity-50 cursor-pointer"
                        >
                          {busyId === notice.id ? 'Publishing…' : 'Publish now'}
                        </button>
                      )}
                    </p>
                  )}

                  <div className="mt-3 pt-2.5 border-t border-hair flex flex-wrap items-center gap-x-2 gap-y-1 text-micro text-ink-4">
                    <span className="font-semibold text-ink-3">{notice.author_name || 'Staff'}</span>
                    <span aria-hidden="true">•</span>
                    <span className="font-mono">{formatNoticeDate(notice.created_at)}</span>
                    {notice.expires_at && state !== 'expired' && (
                      <>
                        <span aria-hidden="true">•</span>
                        <span className="font-mono">until {formatNoticeDate(notice.expires_at)}</span>
                      </>
                    )}
                    <span aria-hidden="true">•</span>
                    <span className="font-mono tabular-nums">
                      read by {readCount} of {audienceCount} in this cohort
                    </span>
                  </div>
                </Card>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export default function AdminBatchDetailsPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { canWrite } = usePermissions();
  const confirm = useConfirm();
  const user = useAuthStore((state) => state.user);
  const isPartner = user?.role === 'channel_partner';
  const isSubAdmin = user?.role === 'sub_admin';
  const isSuperAdmin = user?.role === 'admin';
  const hideRecordings = isPartner || isSubAdmin;
  const canAnnouncements = canWrite('announcements');
  const [batch, setBatch] = useState(null);
  const [teachers, setTeachers] = useState([]);
  const [students, setStudents] = useState([]);
  const [allTeachers, setAllTeachers] = useState([]);
  const [allStudents, setAllStudents] = useState([]);
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [showAddTeacher, setShowAddTeacher] = useState(false);
  const [showAddStudent, setShowAddStudent] = useState(false);
  const [selectedTeacher, setSelectedTeacher] = useState('');
  const [selectedStudent, setSelectedStudent] = useState('');
  const [activeTab, setActiveTab] = useState('overview');
  const [notifModal, setNotifModal] = useState(null);
  const [notifForm, setNotifForm] = useState({ title: '', message: '', type: 'custom' });
  const [sendingNotif, setSendingNotif] = useState(false);
  const [syncingId, setSyncingId] = useState(null);
  const [meetings, setMeetings] = useState([]);
  const [loadingMeetings, setLoadingMeetings] = useState(false);
  const [selectedStudentIdCard, setSelectedStudentIdCard] = useState(null);
  const [showSingleIdCardModal, setShowSingleIdCardModal] = useState(false);
  const [showBulkIdCardModal, setShowBulkIdCardModal] = useState(false);

  // `fetchData`/`fetchMeetings` set state, so they are re-created on every
  // render and cannot be listed as dependencies (the effect would re-run on
  // every render). They also cannot be wrapped in useCallback: the React
  // Compiler rejects memoising a state writer. The dependency sets below are
  // the intended trigger points.
  // `fetchX` sets state, so it is re-created on every render and cannot be a
  // dependency (the effect would re-run on every render); it also cannot be
  // wrapped in useCallback, because the React Compiler rejects memoising a
  // state writer. The listed deps are the intended trigger points.
  useEffect(() => {
    fetchData();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  useEffect(() => {
    if (activeTab === 'meetings') {
      fetchMeetings();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, id]);

  async function fetchMeetings() {
    setLoadingMeetings(true);
    try {
      const res = await api.get(`/live-classes?batchId=${id}&status=scheduled`);
      const sorted = (res.data.classes || []).sort((a, b) => 
        new Date(a.scheduled_at) - new Date(b.scheduled_at)
      );
      setMeetings(sorted);
    } catch (error) {
      console.error('Error fetching meetings:', error);
    } finally {
      setLoadingMeetings(false);
    }
  }

  async function fetchData() {
    try {
      const [batchRes, teachersRes, studentsRes, statsRes] = await Promise.all([
        api.get(`/batches/${id}`),
        api.get(`/batches/${id}/teachers`),
        api.get(`/batches/${id}/students`),
        api.get(`/batches/${id}/stats`)
      ]);

      setBatch(batchRes.data.batch);
      setTeachers(teachersRes.data.teachers || []);
      setStudents(studentsRes.data.students || []);
      setStats(statsRes.data.stats);

      const availableTeachersRes = await api
        .get(`/admin/batches/${id}/available-teachers`)
        .catch(() => ({ data: { teachers: [] } }));
      setAllTeachers(availableTeachersRes.data.teachers || []);

      const allUsersRes = await api.get('/admin/users').catch(() => ({ data: { users: [] } }));
      setAllStudents((allUsersRes.data.users || []).filter(u => u.role === 'student'));
    } catch (error) {
      console.error('Error fetching data:', error);
      toast.error('Failed to load batch details');
    } finally {
      setLoading(false);
    }
  }

  const handleAddTeacher = async () => {
    if (!selectedTeacher) return toast.error('Please select a teacher');
    try {
      await api.post(`/batches/${id}/teachers`, { teacher_id: selectedTeacher });
      toast.success('Teacher assigned successfully');
      setShowAddTeacher(false);
      setSelectedTeacher('');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to assign teacher');
    }
  };

  const handleRemoveTeacher = async (teacherId) => {
    if (!(await confirm({
      title: 'Remove teacher',
      message: 'This teacher will lose access to the batch. You can add them back any time.',
      confirmLabel: 'Remove teacher',
    }))) return;
    try {
      await api.delete(`/batches/${id}/teachers/${teacherId}`);
      toast.success('Teacher removed successfully');
      fetchData();
    } catch {
      toast.error('Failed to remove teacher');
    }
  };

  const handleAddStudent = async () => {
    if (!selectedStudent) return toast.error('Please select a student');
    try {
      await api.post(`/batches/${id}/students`, { student_id: selectedStudent });
      toast.success('Student assigned successfully');
      setShowAddStudent(false);
      setSelectedStudent('');
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to assign student');
    }
  };

  const handleRemoveStudent = async (studentId) => {
    if (!(await confirm({
      title: 'Remove student from batch',
      message: 'The student keeps their account; only the batch membership and its class access are removed.',
      confirmLabel: 'Remove student',
    }))) return;
    try {
      await api.delete(`/batches/${id}/students/${studentId}`);
      setStudents(prev => prev.filter(s => s.id !== studentId));
      toast.success('Student removed successfully');
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to remove student');
      fetchData();
    }
  };

  const handleSyncFinancials = async (studentId) => {
    setSyncingId(studentId);
    try {
      await api.post(`/admin/batch-students/${id}/${studentId}/sync-financials`);
      toast.success('Financials synced successfully');
      fetchData();
    } catch {
      toast.error('Failed to sync financials');
    } finally {
      setSyncingId(null);
    }
  };

  const handleDeactivateStudent = async (studentId) => {
    try {
      await api.put(`/admin/batch-students/${id}/${studentId}/deactivate`);
      setStudents(prev => prev.map(s => s.id === studentId ? { ...s, status: 'deactivated', access_status: 'locked' } : s));
      toast.success('Student deactivated from batch');
    } catch {
      toast.error('Failed to deactivate student');
      fetchData();
    }
  };

  const handleActivateStudent = async (studentId) => {
    try {
      await api.put(`/admin/batch-students/${id}/${studentId}/activate`);
      setStudents(prev => prev.map(s => s.id === studentId ? { ...s, status: 'active', access_status: 'active' } : s));
      toast.success('Student reactivated in batch');
    } catch {
      toast.error('Failed to activate student');
      fetchData();
    }
  };

  const handleSendNotification = async (e) => {
    e.preventDefault();
    if (!notifModal) return;
    if (!canAnnouncements) {
      toast.error('You do not have access to Announcements');
      return;
    }
    setSendingNotif(true);
    try {
      let finalTitle = notifForm.title;
      let finalMessage = notifForm.message;

      if (notifForm.type === 'payment_reminder') {
        const s = notifModal.studentData;
        const total = parseFloat(s.total_course_price || batch.price || 0);
        const paid = parseFloat(s.paid_amount || 0);
        const due = Math.max(0, total - paid);
        finalTitle = due <= 0 ? 'Payment Reminder' : `Payment Reminder: ₹${due}`;
        finalMessage = `Payment reminder for ${batch.name}: ₹${due.toLocaleString('en-IN', { minimumFractionDigits: 2 })} is due. Please complete your payment to continue classes.`;
      }

      await api.post('/announcements/admin-note', {
        title: finalTitle,
        content: finalMessage,
        batch_id: parseInt(id),
        target_user_id: notifModal.studentId,
      });
      toast.success('Notification sent!');
      setNotifModal(null);
      setNotifForm({ title: '', message: '', type: 'custom' });
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to send notification');
    } finally {
      setSendingNotif(false);
    }
  };

  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto">
          <SkeletonDashboard />
        </div>
      </DashboardLayout>
    );
  }

  if (!batch) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto">
          <Card className="p-10 text-center">
            <h3 className="text-h5 font-bold mb-2 text-ink">Batch Not Found</h3>
            <Button size="sm" onClick={() => navigate('/admin/batches')}>Back to Batches</Button>
          </Card>
        </div>
      </DashboardLayout>
    );
  }

  const availableTeachers = allTeachers.filter(t => !teachers.find(bt => bt.id === t.id));
  const availableStudents = allStudents.filter(s => !students.find(bs => bs.id === s.id));

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div className="min-w-0">
            <Button variant="secondary" size="xs" onClick={() => navigate('/admin/batches')}>
              ← Back
            </Button>
            <div className="mt-3 min-w-0">
              <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Batch Ecosystem</p>
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-page-title font-bold text-ink font-display break-words min-w-0">{batch.name}</h1>
                <Badge variant={batch.is_active ? 'ok' : 'neutral'} dot={batch.is_active}>
                  {batch.is_active ? 'Active' : 'Inactive'}
                </Badge>
              </div>
              <p className="text-body-sm text-ink-3 mt-1">{batch.language} • {batch.level}</p>
            </div>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 shrink-0 sm:w-auto sm:justify-end">
            <SendEmailButton batchId={batch.id} label="Email batch" className="w-full sm:w-auto" />
              <Button className="w-full sm:w-auto" size="xs" onClick={() => navigate(`/dashboard/batches/${id}/chat`)}>
              <span className="flex items-center gap-1.5"><ChatIcon className="w-4 h-4" /> Batch Chat</span>
            </Button>
            {isSuperAdmin && (
              <Button className="w-full sm:w-auto" size="xs" variant="secondary" onClick={() => navigate(`/dashboard/batches/${batch.id}/chat?type=internal`)}>
                <span className="flex items-center gap-1.5"><LockIcon className="w-4 h-4" /> Staff Chat</span>
              </Button>
            )}
          </div>
        </div>

        {/* Stats Row — C01 sliced band */}
        {stats && (
          <StatBand
            stats={[
              { label: 'Enrolled Students', value: stats.active_students },
              { label: 'Teachers', value: stats.total_teachers },
              { label: 'Upcoming Classes', value: stats.upcoming_classes },
              { label: 'Assignments', value: stats.pending_assignments },
            ]}
          />
        )}

        {/* Tabs — whole pills wrap onto new lines at 360px; labels never clip */}
        <div className="flex w-full max-w-full flex-wrap p-1 bg-slab border border-hair rounded-card sm:rounded-full gap-1">
          {[
            { id: 'overview', label: 'Overview' },
            { id: 'teachers', label: `Teachers (${teachers.length})` },
            { id: 'students', label: `Students (${students.length})` },
            { id: 'meetings', label: 'Meetings' },
            { id: 'timetable', label: 'Timetable' },
            { id: 'attendance', label: 'Attendance Register' },
            { id: 'doubts', label: <span className="inline-flex items-center gap-1.5"><ChatIcon className="w-3.5 h-3.5" /> Doubt Board</span> },
            { id: 'notices', label: 'Notices' },
            { id: 'analytics', label: hideRecordings ? 'Class Records' : 'Analytics & Recordings' },
          ].map(tab => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveTab(tab.id)}
                aria-pressed={active}
                className={`shrink-0 whitespace-nowrap px-3.5 py-1.5 rounded-full font-semibold text-xs transition-colors duration-150 cursor-pointer active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
                  active
                    ? 'bg-card text-ink shadow-e-card'
                    : 'text-ink-3 hover:text-ink hover:bg-card/60'
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Overview Tab */}
        {activeTab === 'overview' && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Card className="p-4">
              <h3 className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4 mb-3">Batch Schedule & Capacity</h3>
              <div className="space-y-2.5 text-xs divide-y divide-hair">
                <div className="flex justify-between gap-3 pt-1">
                  <span className="text-ink-3">Start Date:</span>
                  <span className="font-semibold text-ink font-mono text-right">
                    {new Date(batch.start_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                  </span>
                </div>
                <div className="flex justify-between gap-3 pt-2">
                  <span className="text-ink-3">End Date:</span>
                  <span className="font-semibold text-ink font-mono text-right">
                    {batch.end_date
                      ? new Date(batch.end_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
                      : '—'}
                  </span>
                </div>
                <div className="flex justify-between gap-3 pt-2">
                  <span className="text-ink-3">Total Classes:</span>
                  <span className="font-semibold text-ink font-mono tabular-nums">{batch.total_classes || 0}</span>
                </div>
                <div className="flex justify-between gap-3 pt-2">
                  <span className="text-ink-3">Roster Capacity:</span>
                  <span className="font-semibold text-ink font-mono tabular-nums">{batch.student_count} / {batch.max_students}</span>
                </div>
              </div>
            </Card>

            <Card className="p-4">
              <h3 className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4 mb-3">Curriculum Track</h3>
              <div className="space-y-2.5 text-xs divide-y divide-hair">
                <div className="flex justify-between gap-3 pt-1">
                  <span className="text-ink-3">Language:</span>
                  <span className="font-semibold text-ink text-right">{batch.language}</span>
                </div>
                <div className="flex justify-between gap-3 pt-2">
                  <span className="text-ink-3">Proficiency Level:</span>
                  <span className="font-semibold text-ink text-right">{batch.level}</span>
                </div>
              </div>
            </Card>
          </div>
        )}

        {/* Teachers Tab */}
        {activeTab === 'teachers' && (
          <div className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <h2 className="text-label-sm font-semibold text-ink font-display">Assigned Instructors</h2>
              {canWrite('batches') && (
                <Button size="xs" onClick={() => setShowAddTeacher(true)}>+ Assign Teacher</Button>
              )}
            </div>

            {teachers.length === 0 ? (
              <Card>
                <EmptyState icon={UserTeacherIcon} title="No teachers assigned" helper="Assign teachers to this cohort to start scheduling sessions." />
              </Card>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {teachers.map(teacher => (
                  <Card key={teacher.id} className="p-4 flex items-center justify-between gap-3">
                    <div>
                      <h4 className="font-semibold text-label-sm text-ink">{teacher.name}</h4>
                      <p className="text-xs text-ink-3 font-mono mt-0.5">{teacher.email}</p>
                    </div>
                    {canWrite('batches') && (
                      <Button size="xs" variant="secondary" onClick={() => handleRemoveTeacher(teacher.id)}>
                        Remove
                      </Button>
                    )}
                  </Card>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Students Tab */}
        {activeTab === 'students' && (
          <div className="space-y-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <h2 className="text-label-sm font-semibold text-ink font-display">Enrolled Students ({students.length})</h2>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => setShowBulkIdCardModal(true)}
                  disabled={students.length === 0}
                >
                  <span className="inline-flex items-center gap-1.5"><DocumentIcon className="w-3.5 h-3.5" /> Bulk ID Cards</span>
                </Button>
                {canWrite('batches') && (
                  <Button size="xs" onClick={() => setShowAddStudent(true)}>+ Enroll Student</Button>
                )}
              </div>
            </div>

            {students.length === 0 ? (
              <Card>
                <EmptyState
                  icon={UsersIcon}
                  title="No students enrolled"
                  helper="Enroll students into this cohort to track attendance and progress."
                  action={canWrite('batches') ? <Button size="sm" onClick={() => setShowAddStudent(true)}>Enroll Student</Button> : null}
                />
              </Card>
            ) : (
              <div className="space-y-2.5">
                {students.map(student => (
                  <Card key={student.id} className="p-3.5 sm:p-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 mb-1 flex-wrap">
                          <h4 className="font-semibold text-label-sm text-ink truncate">{student.name}</h4>
                          <Badge variant={student.status === 'active' ? 'ok' : 'neutral'} dot={student.status === 'active'}>
                            {student.status}
                          </Badge>
                        </div>
                        <p className="text-xs text-ink-3 truncate font-mono">{student.email}</p>
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                        <Button
                          size="xs"
                          variant="secondary"
                          onClick={() => {
                            setSelectedStudentIdCard(student.id);
                            setShowSingleIdCardModal(true);
                          }}
                        >
                          <span className="inline-flex items-center gap-1.5"><IdCardIcon className="w-3.5 h-3.5" /> ID Card</span>
                        </Button>
                        {canAnnouncements && (
                          <Button
                            size="xs"
                            variant="secondary"
                            onClick={() => {
                              setNotifModal({ studentId: student.id, studentName: student.name, studentData: student });
                              setNotifForm({ title: '', message: '', type: 'payment_reminder' });
                            }}
                          >
                            Notify
                          </Button>
                        )}
                        {canWrite('batches') && (
                          <>
                            {student.status === 'active' ? (
                              <Button size="xs" variant="outline" onClick={() => handleDeactivateStudent(student.id)}>
                                Pause
                              </Button>
                            ) : (
                              <Button size="xs" variant="outline" onClick={() => handleActivateStudent(student.id)}>
                                Resume
                              </Button>
                            )}
                            {/* Recompute granted/used/remaining units and access
                                from the payments ledger. Useful after a manual
                                ledger edit, when the cached state has drifted.
                                Gated on `payments.write` — not `batches.write` —
                                because that is what the endpoint requires, and it
                                rewrites financial state. */}
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => handleSyncFinancials(student.id)}
                              disabled={syncingId === student.id || !canWrite('payments')}
                              title={
                                canWrite('payments')
                                  ? "Recompute this student's access from the payment ledger"
                                  : 'You do not have permission to edit payment records'
                              }
                            >
                              {syncingId === student.id ? 'Syncing…' : 'Sync'}
                            </Button>
                            <button
                              onClick={() => handleRemoveStudent(student.id)}
                              className="p-1.5 text-ink-3 hover:text-bad hover:bg-bad-tint active:bg-bad-tint rounded-ctrl transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bad/40"
                              title="Remove Student"
                              aria-label={`Remove ${student.name} from this batch`}
                            >
                              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                                <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                              </svg>
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                  </Card>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Meetings Tab */}
        {activeTab === 'meetings' && (
          <div className="space-y-3">
            <h2 className="text-label-sm font-semibold text-ink font-display">Scheduled Live Sessions</h2>
            {loadingMeetings ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                {[0, 1, 2].map((i) => <SkeletonCard key={i} />)}
              </div>
            ) : meetings.length === 0 ? (
              <Card>
                <EmptyState icon={CalendarIcon} title="No scheduled sessions" helper="Sessions scheduled for this cohort will appear here." />
              </Card>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
                {meetings.map(m => (
                  <Card key={m.id} className="p-4 space-y-1.5">
                    <h4 className="font-semibold text-label-sm text-ink truncate">{m.title}</h4>
                    <p className="text-xs text-ink-3 font-mono">{new Date(m.scheduled_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })} IST</p>
                    {m.instructor_name && <p className="text-xs text-ink-4">Instructor: {m.instructor_name}</p>}
                  </Card>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Analytics Tab */}
        {activeTab === 'analytics' && (
          <AnalyticsTab batchId={id} hideRecordings={hideRecordings} />
        )}

        {/* Attendance Register Tab (Polish 1) */}
        {activeTab === 'attendance' && (
          <AttendanceRegister batchId={id} batchName={batch?.name} canEdit={canWrite('batches')} />
        )}

        {/* Timetable Tab — the weekly pattern that generates sessions */}
        {activeTab === 'timetable' && (
          <BatchTimetableEditor
            batchId={id}
            batchStartDate={batch?.start_date}
            batchEndDate={batch?.end_date}
            onGenerated={fetchData}
          />
        )}

        {/* Doubt Board Tab (Polish 2) */}
        {activeTab === 'doubts' && (
          <BatchDoubtBoard batchId={id} />
        )}

        {/* Notices Tab */}
        {activeTab === 'notices' && (
          <NoticesTab
            batchId={id}
            batchName={batch?.name || 'This cohort'}
            canCompose={canAnnouncements}
            userRole={user?.role}
          />
        )}

        {/* ── Add Teacher Modal ── */}
        <Modal
          open={showAddTeacher}
          onClose={() => setShowAddTeacher(false)}
          title="Assign Teacher to Batch"
          size="sm"
        >
          <div className="space-y-3">
            <Select
              size="sm"
              value={selectedTeacher}
              onChange={e => setSelectedTeacher(e.target.value)}
            >
              <option value="">Select teacher...</option>
              {availableTeachers.map(t => (
                <option key={t.id} value={t.id}>{t.name} ({t.email})</option>
              ))}
            </Select>
            <div className="flex gap-2.5 pt-2">
              <Button size="sm" className="flex-1" onClick={handleAddTeacher} disabled={!selectedTeacher}>Assign</Button>
              <Button size="sm" variant="secondary" className="flex-1" onClick={() => setShowAddTeacher(false)}>Cancel</Button>
            </div>
          </div>
        </Modal>

        {/* ── Add Student Modal ── */}
        <Modal
          open={showAddStudent}
          onClose={() => setShowAddStudent(false)}
          title="Enroll Student in Batch"
          size="sm"
        >
          <div className="space-y-3">
            <Select
              size="sm"
              value={selectedStudent}
              onChange={e => setSelectedStudent(e.target.value)}
            >
              <option value="">Select student...</option>
              {availableStudents.map(s => (
                <option key={s.id} value={s.id}>{s.name} ({s.email})</option>
              ))}
            </Select>
            <div className="flex gap-2.5 pt-2">
              <Button size="sm" className="flex-1" onClick={handleAddStudent} disabled={!selectedStudent}>Enroll</Button>
              <Button size="sm" variant="secondary" className="flex-1" onClick={() => setShowAddStudent(false)}>Cancel</Button>
            </div>
          </div>
        </Modal>

        {/* ── Send Notification Modal ── */}
        <Modal
          open={!!notifModal}
          onClose={() => setNotifModal(null)}
          title={`Notify ${notifModal?.studentName || 'Student'}`}
          size="sm"
        >
          <form onSubmit={handleSendNotification} className="space-y-3">
            <div>
              <Select
                label="Message Type"
                size="sm"
                value={notifForm.type}
                onChange={e => setNotifForm({ ...notifForm, type: e.target.value })}
              >
                <option value="payment_reminder">Payment Reminder</option>
                <option value="custom">Custom Announcement</option>
              </Select>
            </div>
            {notifForm.type === 'custom' && (
              <>
                <div>
                  <label className="block text-xs font-semibold mb-1 text-ink-2">Title</label>
                  <input
                    required
                    value={notifForm.title}
                    onChange={e => setNotifForm({ ...notifForm, title: e.target.value })}
                    className="w-full h-9 px-3 rounded-ctrl border border-hair bg-card text-ink text-xs focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc-tint"
                    placeholder="Announcement title"
                  />
                </div>
                <div>
                  <Textarea
                    label="Message"
                    required
                    rows="3"
                    value={notifForm.message}
                    onChange={e => setNotifForm({ ...notifForm, message: e.target.value })}
                    placeholder="Enter message details..."
                  />
                </div>
              </>
            )}
            <div className="flex gap-2.5 pt-2">
              <Button size="sm" type="submit" className="flex-1" disabled={sendingNotif}>
                {sendingNotif ? 'Sending...' : 'Send'}
              </Button>
              <Button size="sm" type="button" variant="secondary" className="flex-1" onClick={() => setNotifModal(null)}>Cancel</Button>
            </div>
          </form>
        </Modal>

        {/* Single Student ID Card Modal */}
        {showSingleIdCardModal && (
          <StudentIDCardModal
            isOpen={showSingleIdCardModal}
            onClose={() => setShowSingleIdCardModal(false)}
            studentId={selectedStudentIdCard}
            mode="single"
          />
        )}

        {/* Bulk Batch ID Cards Modal */}
        {showBulkIdCardModal && (
          <StudentIDCardModal
            isOpen={showBulkIdCardModal}
            onClose={() => setShowBulkIdCardModal(false)}
            batchId={id}
            mode="bulk"
          />
        )}
      </div>
    </DashboardLayout>
  );
}
