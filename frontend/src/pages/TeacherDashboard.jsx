import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import Modal from '../components/Modal';
import StatBand from '../components/StatBand';
import TeacherTodayPanel from '../components/TeacherTodayPanel';
import TeacherAfterClassInbox from '../components/TeacherAfterClassInbox';
import EmptyState from '../components/EmptyState';
import { SkeletonDashboard } from '../components/Skeleton';
import { NoteIcon, FolderIcon, DocumentIcon, MegaphoneIcon, ChatIcon, GraduationIcon, CalendarIcon, UsersIcon, BellIcon } from '../components/Icon';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';
import { useBatchChatUnread } from '../hooks/useBatchChatUnread';
import PinnedAnnouncementBanner from '../components/PinnedAnnouncementBanner';
import AnnouncementComposer from '../components/AnnouncementComposer';

export default function TeacherDashboard() {
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const [batches, setBatches] = useState([]);
  const [upcomingClasses, setUpcomingClasses] = useState([]);
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [orphanedClasses, setOrphanedClasses] = useState([]);
  const [showAnnouncementModal, setShowAnnouncementModal] = useState(false);
  // The composer owns the notice fields now, so this page keeps only the open
  // flag. `batchIds` below still drives the chat-unread hook and is unchanged.

  const batchIds = batches.map(b => b.id);
  const { unreadMap } = useBatchChatUnread(batchIds);

  // ── loaders (pure: no state writes) ───────────────────────────────────────
  // Split out of the three fetch* helpers so the mount effect can await them
  // without setting state synchronously, and so a slow response cannot commit
  // after the teacher has navigated away.

  async function loadBatches() {
    const response = await api.get(`/batches/teacher/${user.id}/batches`);
    return response.data.batches || [];
  }

  async function loadUpcomingClasses() {
    const response = await api.get('/live-classes/teacher-classes');
    const allClasses = response.data.classes || [];

    const upcoming = allClasses.filter(cls => {
      if (cls.status === 'live') return true;
      if (cls.status === 'cancelled' || cls.status === 'completed') return false;
      // Without a known duration there is no honest end time; keep the class
      // visible rather than hiding it behind an invented class length.
      if (!cls.duration) return true;
      const start = new Date(cls.scheduled_at);
      const end = new Date(start.getTime() + cls.duration * 60 * 1000);
      return end > new Date();
    });

    const orphaned = allClasses.filter(cls => cls.is_orphaned && cls.grace_remaining_seconds > 0);
    upcoming.sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
    return { upcoming, orphaned };
  }

  async function loadNotifications() {
    const response = await api.get('/admin/notifications');
    return {
      notifications: response.data.notifications || [],
      unreadCount: response.data.unread_count || 0,
    };
  }

  const markNotificationRead = async (notif) => {
    if (notif.is_read) return;
    // Optimistic: the row should dim immediately even if the write fails.
    setNotifications(prev =>
      prev.map(n => (n.id === notif.id ? { ...n, is_read: true } : n))
    );
    setUnreadCount(c => Math.max(0, c - 1));
    try {
      await api.put(`/admin/notifications/${notif.id}/read`);
    } catch (err) {
      console.error('Error marking notification read:', err);
      // Roll back so the badge does not lie about what is still unread.
      setNotifications(prev =>
        prev.map(n => (n.id === notif.id ? { ...n, is_read: false } : n))
      );
      setUnreadCount(c => c + 1);
    }
  };

  const handleNotificationClick = (notif) => {
    markNotificationRead(notif);

    // `reference_id` is NOT a batch id — it points at whatever the notification
    // is about (a demo request, an assignment, an announcement…) and only
    // `reference_type === 'batch'` carries a batch id. The old code sent every
    // notification with a reference_id to `/dashboard/batches/:id`, which is not
    // a route, so the click fell through to the catch-all and dumped the teacher
    // on the public site. Each branch below targets a real route in App.jsx;
    // types with no instructor-facing page stay mark-read only.
    switch (notif.type) {
      case 'demo_batch_assigned':
      case 'demo_scheduled':
      case 'demo_rescheduled':
      case 'demo_rejected':
      case 'demo_notes_updated':
        navigate('/dashboard/demo-batches');
        return;
      case 'assignment_submission':
      case 'assignment_feedback':
        navigate('/dashboard/assignments');
        return;
      case 'h5p_content':
      case 'h5p_completed':
        navigate('/dashboard/h5p/manage');
        return;
      case 'study_material':
        navigate('/dashboard/study-materials/manage');
        return;
      case 'admin_note':
      case 'general':
        navigate('/dashboard');
        return;
      case 'doubt_reply':
        // The doubt board is a tab inside the admin batch page, so there is no
        // instructor route to open — mark read and stay put.
        return;
    }

    if (notif.reference_type === 'batch' && notif.reference_id) {
      navigate(`/dashboard/batches/${notif.reference_id}/chat`);
    }
  };

  useEffect(() => {
    if (!user?.id) return undefined;
    let cancelled = false;

    loadBatches()
      .then((list) => { if (!cancelled) setBatches(list); })
      .catch(() => { if (!cancelled) toast.error('Failed to load cohorts'); })
      .finally(() => { if (!cancelled) setLoading(false); });

    loadUpcomingClasses()
      .then(({ upcoming, orphaned }) => {
        if (cancelled) return;
        setOrphanedClasses(orphaned);
        setUpcomingClasses(upcoming);
      })
      .catch((error) => { if (!cancelled) console.error('Error fetching classes:', error); });

    loadNotifications()
      .then(({ notifications: list, unreadCount: count }) => {
        if (cancelled) return;
        setNotifications(list);
        setUnreadCount(count);
      })
      .catch(() => { /* supplementary — the dashboard itself already loaded */ });

    return () => { cancelled = true; };
    // The loaders close over `user.role` / `user.id`, both of which are already
    // in the dep list; they are re-created each render so they cannot be listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  // Posting is handled by AnnouncementComposer, which validates the publish
  // window and converts the datetime-local strings to absolute instants. This
  // page only decides what happens once it succeeds.
  const handleAnnouncementPosted = () => {
    toast.success('Announcement broadcasted!');
    setShowAnnouncementModal(false);
  };

  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto space-y-6">
          <SkeletonDashboard />
        </div>
      </DashboardLayout>
    );
  }

  const totalUnreadChat = Object.values(unreadMap || {}).reduce((acc, n) => acc + (n || 0), 0);
  const kpiStats = [
    { label: 'Assigned Cohorts', value: batches.length, icon: UsersIcon, iconTone: 'acc' },
    { label: 'Upcoming Classes', value: upcomingClasses.length, tone: 'text-acc', icon: CalendarIcon, iconTone: 'acc' },
    { label: 'Unread Chat Messages', value: totalUnreadChat, tone: totalUnreadChat > 0 ? 'text-warn' : 'text-ink', icon: ChatIcon, iconTone: totalUnreadChat > 0 ? 'warn' : 'neutral' },
    { label: 'Notifications', value: unreadCount, sub: notifications.length > 0 ? `${notifications.length} recent` : undefined, icon: BellIcon, iconTone: unreadCount > 0 ? 'acc' : 'neutral' },
  ];

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Pinned Announcements / Urgent Alerts (Polish 6) */}
        <PinnedAnnouncementBanner />

        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Instruction</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">Instructor Studio</h1>
            <p className="text-body-sm text-ink-3 mt-1">Welcome back, {user?.name} • Manage batches and live classes</p>
          </div>
          <div className="grid w-full grid-cols-1 gap-2 sm:flex sm:w-auto sm:items-center">
            <Button size="sm" className="h-10 w-full sm:h-9 sm:w-auto" onClick={() => setShowAnnouncementModal(true)}>
              <span className="flex items-center gap-2"><MegaphoneIcon className="w-4 h-4" /> Post Announcement</span>
            </Button>
            <Button size="sm" variant="secondary" className="h-10 w-full sm:h-9 sm:w-auto" onClick={() => navigate('/dashboard/classes')}>
              Launch Session
            </Button>
          </div>
        </div>

        <StatBand stats={kpiStats} items={kpiStats} className="animate-[fadeIn_.45s_ease-out_both] motion-reduce:animate-none" />

        {/* The daily loop: what am I teaching today, then what is waiting after class. */}
        <div className="space-y-3 animate-[fadeIn_.45s_ease-out_both] [animation-delay:70ms] motion-reduce:animate-none">
          <TeacherTodayPanel step={1} />

          {/* Orphaned Classes Alert — students are still sitting in the room. */}
          {orphanedClasses.length > 0 && (
            <div className="p-4 rounded-card border border-bad-hair bg-bad-tint space-y-2 shadow-e-card">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-semibold text-xs text-bad-ink flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full bg-bad animate-ping inline-block" />
                  Students Waiting in Live Room
                </p>
                <Button size="xs" variant="danger" className="h-10" onClick={() => navigate(`/dashboard/classes?id=${orphanedClasses[0].id}`)}>
                  Rejoin Room Now
                </Button>
              </div>
              <p className="text-xs text-ink-3">{orphanedClasses[0].title} ({orphanedClasses[0].batch_name})</p>
            </div>
          )}

          <TeacherAfterClassInbox step={2} />
        </div>

        {/* Main Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 animate-[fadeIn_.45s_ease-out_both] [animation-delay:140ms] motion-reduce:animate-none">
          {/* Left: Assigned Batches */}
          <div className="lg:col-span-8 space-y-4">
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2.5">
                <span aria-hidden="true" className="grid h-6 w-6 shrink-0 place-items-center rounded-full border border-hair bg-inset font-mono text-micro font-semibold text-ink-4">
                  03
                </span>
                <h2 className="text-h5 font-semibold text-ink truncate">My Active Cohorts ({batches.length})</h2>
              </div>
              <button
                onClick={() => navigate('/dashboard/courses')}
                className="inline-flex h-9 shrink-0 items-center rounded-ctrl px-2 text-xs font-semibold text-acc transition-colors hover:bg-acc-tint hover:text-acc-ink active:bg-acc-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 cursor-pointer"
              >
                View All →
              </button>
            </div>

            {batches.length === 0 ? (
              <Card>
                <EmptyState
                  icon={GraduationIcon}
                  title="No teaching cohorts currently assigned"
                  helper="Contact your administrator to be assigned to active teaching cohorts."
                />
              </Card>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                {batches.map(batch => {
                  const unread = unreadMap[batch.id] || 0;
                  return (
                    <Card key={batch.id} hover className="p-4 space-y-3 flex flex-col justify-between text-left">
                      <div>
                        <div className="flex items-center justify-between gap-2 mb-1.5">
                          <span className="font-bold text-sm text-ink truncate" title="Course">{batch.language || 'Course'}</span>
                          {batch.level && (
                            <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-acc-tint text-acc-ink border border-acc-hair shrink-0" title="Sub-Course">
                              {batch.level}
                            </span>
                          )}
                        </div>
                        <p className="font-semibold text-xs text-ink-2 truncate">{batch.name}</p>
                        <p className="text-micro text-ink-4 mt-1.5 font-mono tabular-nums">{batch.student_count || 0} students enrolled</p>
                      </div>

                      <div className="flex gap-2 pt-2 border-t border-hair">
                        <Button size="xs" className="h-10 flex-1 sm:h-8" onClick={() => navigate('/dashboard/classes')}>
                          Classroom
                        </Button>
                        <Button size="xs" variant="secondary" className="h-10 sm:h-8" onClick={() => navigate(`/dashboard/batches/${batch.id}/chat`)}>
                          <ChatIcon className="w-3.5 h-3.5" /> Chat {unread > 0 && <span className={`ml-1 text-micro bg-bad text-on-bad px-1.5 rounded-full font-mono tabular-nums`}>{unread}</span>}
                        </Button>
                      </div>
                    </Card>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right: Quick Tools & Schedule */}
          <div className="lg:col-span-4 space-y-4">
            <Card title="Classroom Tools" sub="Curriculum and management shortcuts" depth="inset">
              <div className="space-y-2 mt-2">
                <Button size="xs" variant="secondary" className="h-10 w-full justify-start gap-2 rounded-ctrl" onClick={() => navigate('/dashboard/assignments')}>
                  <NoteIcon className="w-4 h-4 text-ink-3" /> Assignments & Grading
                </Button>
                <Button size="xs" variant="secondary" className="h-10 w-full justify-start gap-2 rounded-ctrl" onClick={() => navigate('/dashboard/h5p/manage')}>
                  <DocumentIcon className="w-4 h-4 text-ink-3" /> Interactive H5P Exercises
                </Button>
                <Button size="xs" variant="secondary" className="h-10 w-full justify-start gap-2 rounded-ctrl" onClick={() => navigate('/dashboard/study-materials/manage')}>
                  <FolderIcon className="w-4 h-4 text-ink-3" /> Course Study Materials
                </Button>
              </div>
            </Card>

            <Card title="Upcoming Classes" sub="Next scheduled sessions" depth="inset">
              {upcomingClasses.length === 0 ? (
                <EmptyState icon={CalendarIcon} title="No upcoming classes scheduled." />
              ) : (
                <div className="space-y-2 mt-2">
                  {upcomingClasses.slice(0, 3).map(cls => (
                    <div key={cls.id} className="p-2.5 rounded-card bg-inset border border-hair text-xs space-y-0.5 text-left">
                      <p className="font-semibold text-ink truncate">{cls.title}</p>
                      <p className="text-micro text-ink-3 font-mono">{new Date(cls.scheduled_at).toLocaleString('en-IN')}</p>
                    </div>
                  ))}
                </div>
              )}
            </Card>

            {/* Notifications — previously fetched on mount but never rendered, so
                a teacher's admin notifications were invisible on their dashboard
                (students get the same panel on StudentDashboard). */}
            {notifications.length > 0 && (
              <Card title="Notifications" sub={`${notifications.length} recent`} depth="inset">
                <div className="space-y-2 mt-2">
                  {notifications.slice(0, 5).map(notif => (
                    <div
                      key={notif.id}
                      role="button"
                      tabIndex={0}
                      onClick={() => handleNotificationClick(notif)}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleNotificationClick(notif); } }}
                      className={`p-2.5 rounded-card border transition-colors cursor-pointer text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:bg-tile ${
                        notif.is_read
                          ? 'bg-inset/70 border-hair/50 hover:bg-tile'
                          : 'bg-acc-tint border-acc-hair hover:bg-acc-tint/80'
                      }`}
                    >
                      <div className="flex items-start gap-2">
                        <div className="flex-1 min-w-0">
                          <p className="text-xs font-bold text-ink truncate">{notif.title}</p>
                          {notif.message && (
                            <p className="text-micro text-ink-2 line-clamp-2 mt-0.5">{notif.message}</p>
                          )}
                          <p className="text-micro text-ink-4 mt-1 font-medium">
                            {new Date(notif.created_at).toLocaleString('en-IN', {
                              timeZone: 'Asia/Kolkata',
                              day: '2-digit', month: 'short',
                              hour: '2-digit', minute: '2-digit', hour12: true,
                            })}
                          </p>
                        </div>
                        {!notif.is_read && (
                          <span className="w-2 h-2 bg-bad rounded-full shrink-0 mt-1.5" />
                        )}
                      </div>
                    </div>
                  ))}
                </div>
                {unreadCount > 0 && (
                  <p className="mt-3 pt-2.5 border-t border-hair text-micro text-ink-4 font-medium">
                    {unreadCount} unread
                  </p>
                )}
              </Card>
            )}
          </div>
        </div>

        {/* Broadcast Announcement Modal */}
        <Modal
          open={showAnnouncementModal}
          onClose={() => setShowAnnouncementModal(false)}
          title="Broadcast Announcement"
          subtitle="Templates, a publish window and read receipts live in the composer."
          size="lg"
        >
          <AnnouncementComposer
            batches={batches}
            allowInstituteWide={user?.role === 'admin' || user?.role === 'sub_admin'}
            submitLabel="Post Announcement"
            onPosted={handleAnnouncementPosted}
            onCancel={() => setShowAnnouncementModal(false)}
          />
        </Modal>
      </div>
    </DashboardLayout>
  );
}
