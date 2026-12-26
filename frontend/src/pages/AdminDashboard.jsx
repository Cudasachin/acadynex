import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import StatBand from '../components/StatBand';
import AdminExceptionsQueue from '../components/AdminExceptionsQueue';
import OnboardingChecklist from '../components/OnboardingChecklist';
import { 
  UsersIcon, DevicePhoneIcon, BookStackIcon, PresentationIcon, CashIcon, UserTeacherIcon, VideoIcon,
  GraduationIcon, CheckCircleIcon, ClockIcon
} from '../components/Icon';
import Badge from '../components/Badge';
import { SkeletonLine } from '../components/Skeleton';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';
import PinnedAnnouncementBanner from '../components/PinnedAnnouncementBanner';

export default function AdminDashboard() {
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const isPartner = user?.role === 'channel_partner';
  const isSubAdmin = user?.role === 'sub_admin';
  const [stats, setStats] = useState({
    totalUsers: 0,
    students: 0,
    teachers: 0,
    activeBatches: 0,
    totalLanguages: 0,
    totalLevels: 0,
    demoTaken: 0,
    pendingDemos: 0,
    totalEnrollments: 0,
  });
  const [loading, setLoading] = useState(true);

  /**
   * Pure loader — performs the requests and returns the computed KPI object.
   * It deliberately touches no state, so the mount effect can `await` it
   * without setting state synchronously (which cascades a render) and both it
   * and a manual refresh can share one implementation.
   */
  const loadStats = useCallback(async () => {
    const res = await api.get('/admin/dashboard-stats');
    const s = res.data?.stats || {};
    return {
      totalUsers: Number(s.totalUsers) || 0,
      students: Number(s.students) || 0,
      teachers: Number(s.teachers) || 0,
      activeBatches: Number(s.activeBatches) || 0,
      totalLanguages: Number(s.totalLanguages) || 0,
      totalLevels: Number(s.totalLevels) || 0,
      demoTaken: Number(s.demoTaken) || 0,
      pendingDemos: Number(s.pendingDemos) || 0,
      totalEnrollments: Number(s.totalEnrollments) || 0,
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    loadStats()
      .then((next) => { if (!cancelled) setStats(next); })
      .catch((error) => { if (!cancelled) console.error('Error fetching data:', error); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [loadStats]);

  const perms = user?.permissions;
  const can = (key) => {
    if (!key) return true;
    if (user?.role === 'admin') return true;
    if (!perms) return true;
    const val = perms[key];
    if (val === null || val === undefined || val === false) return false;
    if (val === true) return true;
    if (typeof val === 'object') return val.read === true;
    return false;
  };

  // `primary: true` marks the two shortcuts that answer "what needs me now".
  // Everything else in this list is a plain destination that the sidebar already
  // offers, so it drops to the quiet link line under the chips.
  const quickLinks = [
    {
      title: 'User Directory',
      icon: UsersIcon,
      path: '/dashboard/users',
      hideForPartner: true,
      permKey: 'users'
    },
    {
      title: 'Device & IP Locks',
      icon: DevicePhoneIcon,
      path: '/dashboard/device-locks',
      hideForPartner: true,
      permKey: 'users'
    },
    {
      title: 'Demo Requests',
      icon: UserTeacherIcon,
      path: '/dashboard/demo-requests',
      hideForPartner: true,
      permKey: 'demo_requests',
      primary: true
    },
    {
      title: 'Course Catalog',
      icon: BookStackIcon,
      path: '/dashboard/courses',
      hideForPartner: true,
      permKey: 'courses'
    },
    {
      title: 'Class Recordings',
      icon: VideoIcon,
      path: '/dashboard/recordings',
      hideForPartner: true,
      permKey: 'recordings'
    },
    {
      title: 'Payments & Ledger',
      icon: CashIcon,
      path: '/dashboard/payments',
      permKey: 'payments',
      primary: true
    }
  ].filter(link => {
    if (isPartner && link.hideForPartner) return false;
    return can(link.permKey);
  });

  // The dashboard used to render seven identical tiles. Cohorts keep their own
  // slot in the page header (the only place a director goes first), the two
  // attention routes stay as chips, and the four pure destinations — all of
  // which are also in the sidebar — become a reference line.
  const priorityLinks = quickLinks.filter((link) => link.primary);
  const referenceLinks = quickLinks.filter((link) => !link.primary);

  const kpiStats = isPartner
    ? [
        { label: 'Active Batches', value: stats.activeBatches, tone: 'text-acc', icon: PresentationIcon, iconTone: 'acc' },
        { label: 'Enrolled Students', value: stats.students, icon: GraduationIcon, iconTone: 'acc' },
      ]
    : [
        { label: 'Total Users', value: stats.totalUsers, icon: UsersIcon, iconTone: 'acc' },
        { label: 'Students', value: stats.students, tone: 'text-acc', icon: GraduationIcon, iconTone: 'acc' },
        { label: 'Instructors', value: stats.teachers, icon: UserTeacherIcon, iconTone: 'neutral' },
        { label: 'Active Batches', value: stats.activeBatches, icon: PresentationIcon, iconTone: 'neutral' },
        {
          label: 'Conversions',
          value: stats.totalEnrollments,
          tone: 'text-ok',
          icon: CheckCircleIcon,
          iconTone: 'ok',
          progress: stats.demoTaken > 0 ? (stats.totalEnrollments / stats.demoTaken) * 100 : undefined,
        },
        { label: 'Pending Demos', value: stats.pendingDemos, tone: stats.pendingDemos > 0 ? 'text-warn' : 'text-ink', icon: ClockIcon, iconTone: stats.pendingDemos > 0 ? 'warn' : 'neutral' },
      ];

  // The KPI band already carries every headcount (users, students, instructors,
  // batches, conversions, pending demos), so restating them here was the second
  // equal-weight wall a director scrolled past. This rail now holds only what
  // the band cannot show: the catalogue and the demo pipeline. The counts moved
  // here are the same figures the band prints — nothing is lost, nothing is
  // printed twice. Bars stay proportional so the list still reads as a chart.
  const metricRows = isPartner
    ? [
        { label: 'Enrolled Students', value: stats.students },
        { label: 'Active Batches', value: stats.activeBatches },
      ]
    : [
        { label: 'Active Courses', value: stats.totalLanguages },
        { label: 'Curriculum Sub-Courses', value: stats.totalLevels },
        { label: 'Demos Conducted', value: stats.demoTaken },
      ];
  const metricMax = Math.max(1, ...metricRows.map(row => Number(row.value) || 0));

  // `loading` was set on mount and never read, so the KPI band and the whole grid
  // rendered once with every number at its 0-initialised placeholder and then
  // snapped to real values. Skeletons avoid the flash. The pulse classes match
  // the base used by components/Skeleton.jsx.
  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto space-y-6">
          <div className="pb-2 border-b border-hair space-y-2">
            <SkeletonLine width="w-40" height="h-3" />
            <SkeletonLine width="w-64" height="h-7" />
            <SkeletonLine width="w-80" height="h-3" />
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {[...Array(6)].map((_, i) => (
              <div key={i} className="animate-pulse bg-tile rounded-card h-24 border border-hair" />
            ))}
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-8 animate-pulse bg-tile rounded h-64 border border-hair" />
            <div className="lg:col-span-4 animate-pulse bg-tile rounded h-64 border border-hair" />
          </div>
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Pinned Announcements / Urgent Alerts (Polish 6) */}
        <PinnedAnnouncementBanner />

        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div className="min-w-0">
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Operations</p>
            <h1 className="text-page-title font-bold text-ink font-display break-words">
              {isPartner ? 'Partner Dashboard' : isSubAdmin ? 'Manager Dashboard' : 'Admin Operations Hub'}
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              {isPartner ? 'Monitor your assigned batches and student progress' : isSubAdmin ? 'Manage assigned permissions and operations' : 'Platform governance, batch lifecycle, user directory, and financial ledger'}
            </p>
          </div>
          {/* Cohorts are the route an admin takes first, so it keeps the header
              slot — but only for someone whose sidebar also offers it. Until now
              the button showed for a manager with no batches permission and
              bounced them. */}
          {can('batches') && (
            <div className="flex flex-wrap items-center gap-2 shrink-0 sm:justify-end">
              <Button size="sm" onClick={() => navigate('/admin/batches')}>
                <span>Manage Batches</span>
              </Button>
            </div>
          )}
        </div>

        {/* Sliced KPI Band (§5 C01) */}
        <OnboardingChecklist stats={stats} />
        <StatBand stats={kpiStats} className="animate-[fadeIn_.45s_ease-out_both] motion-reduce:animate-none" />

        {/* Layout Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 animate-[fadeIn_.45s_ease-out_both] [animation-delay:70ms] motion-reduce:animate-none">
          {/* Left Section — today's exceptions first, shortcuts second */}
          <div className="lg:col-span-8 space-y-6">
            {(user?.role === 'admin' || user?.role === 'sub_admin') && <AdminExceptionsQueue />}
            {quickLinks.length > 0 && (
              <Card title="Quick actions" sub="Two routes that need a decision, then the screens that are also in the sidebar" depth="raised" padded={false}>
                <div className="divide-y divide-hair border-t border-hair">
                  {priorityLinks.length > 0 && (
                    <div className="flex flex-col gap-2 px-5 py-3.5 sm:flex-row sm:items-center sm:gap-4">
                      <p className="sm:w-24 shrink-0 text-micro font-mono uppercase tracking-[0.12em] text-ink-4">
                        Needs you
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        {priorityLinks.map((link) => {
                          const IconComp = link.icon;
                          return (
                            <button
                              key={link.title}
                              type="button"
                              onClick={() => navigate(link.path)}
                              className="inline-flex h-8 items-center gap-1.5 rounded-full border border-hair bg-inset px-3 text-micro font-semibold text-ink-2 whitespace-nowrap hover:border-acc/40 hover:bg-acc-tint/60 hover:text-acc-ink active:scale-[0.98] transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 motion-reduce:active:scale-100"
                            >
                              <IconComp className="w-3.5 h-3.5 shrink-0" />
                              <span>{link.title}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {referenceLinks.length > 0 && (
                    <div className="flex flex-col gap-2 px-5 py-3.5 sm:flex-row sm:items-center sm:gap-4">
                      <p className="sm:w-24 shrink-0 text-micro font-mono uppercase tracking-[0.12em] text-ink-4">
                        Also here
                      </p>
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
                        {referenceLinks.map((link) => (
                          <button
                            key={link.title}
                            type="button"
                            onClick={() => navigate(link.path)}
                            className="text-micro font-semibold text-ink-3 whitespace-nowrap underline-offset-2 hover:text-acc hover:underline active:opacity-70 transition-colors duration-150 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                          >
                            {link.title}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </Card>
            )}
          </div>
 
          {/* Right Section - counts the KPI band above cannot carry */}
          <div className="lg:col-span-4 space-y-6">
            <Card
              title={isPartner ? 'Partner Metrics' : 'Catalogue & Demo Pipeline'}
              sub={isPartner ? 'System counts and status' : 'Curriculum depth and demos run — every headcount is already in the band above'}
              depth="inset"
            >
              <div className="divide-y divide-hair mt-2">
                {metricRows.map((row, idx) => {
                  const numericValue = Number(row.value) || 0;
                  const pct = numericValue > 0 ? Math.max(6, Math.round((numericValue / metricMax) * 100)) : 0;
                  return (
                    <div key={idx} className="flex items-center gap-3 py-2.5">
                      <span className="text-xs text-ink-3 font-medium truncate">{row.label}</span>
                      <span className="ml-auto hidden sm:block h-1 w-16 shrink-0 rounded-full bg-tiledeep overflow-hidden" aria-hidden="true">
                        <span
                          className="block h-full rounded-full bg-acc"
                          style={{ width: `${pct}%` }}
                        />
                      </span>
                      <span className="w-12 text-right text-xs font-bold text-ink font-mono tabular-nums">{row.value}</span>
                    </div>
                  );
                })}
              </div>
            </Card>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}