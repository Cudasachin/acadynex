import { useState, useEffect, useRef } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';
import { useThemeStore } from '../stores/themeStore';
import Modal from '../components/Modal';
import GlobalSearch from '../components/GlobalSearch';
import NotificationBell from '../components/NotificationBell';
import LanguageSwitcher from '../components/LanguageSwitcher';
import { useLocale } from '../i18n/locale';
import BranchSwitcher from '../components/BranchSwitcher';
import { LogoFull, LogoMark } from '../components/Logo';
import {
  HomeIcon,
  UsersIcon,
  BookIcon,
  VideoIcon,
  DocumentIcon,
  CreditCardIcon,
  ChartIcon,
  UserTeacherIcon,
  CheckCircleIcon,
  SparklesIcon,
  ChatIcon,
  LightBulbIcon,
  LockIcon,
  SunIcon,
  MoonIcon,
  KeyIcon,
  Bars3Icon,
  SidebarCollapseIcon,
  ChevronDownIcon,
  ProfileIcon,
  LogoutIcon,
} from '../components/Icon';
import { storageGet, storageSet } from '../utils/storageKeys';
import { usePermissions } from '../hooks/usePermissions';

// Tailwind's `lg` breakpoint is 1024px. The JS match must use the same value or
// 769–1023px viewports get the mobile drawer with no desktop nav/header.
const LG_BREAKPOINT = 1024;

// ── Sidebar collapse preference (persisted) ─────────────────────────────────
const SIDEBAR_KEY = 'acadynex_sidebar_collapsed';
function getSidebarCollapsed() {
  if (typeof window === 'undefined') return false;
  const stored = storageGet(SIDEBAR_KEY);
  return stored === null ? false : stored === 'true';
}

// ── Breadcrumb labels for the shell header ─────────────────────────────────
const SEGMENT_LABELS = {
  dashboard: 'Dashboard',
  users: 'Users',
  courses: 'Courses',
  batches: 'Batches',
  payments: 'Payments',
  'demo-requests': 'Demo Requests',
  recordings: 'Recordings',
  classes: 'Live Classes',
  assignments: 'Assignments',
  'study-materials': 'Study Materials',
  h5p: 'Interactive Learning',
  'h5p-content': 'H5P Content',
  'my-payments': 'My Payments',
  'device-locks': 'Device Locks',
  chat: 'Chat',
  meeting: 'Meeting',
  admin: 'Admin',
  'manage-subscription': 'My Subscription',
  invoices: 'Invoices',
  parent: 'Parent',
  visa: 'Visa Tracking',
  proctor: 'Proctor',
  'exam-simulator': 'Exam Simulator',
  'payroll-runs': 'Payroll Runs',
  'scheduling-board': 'Scheduling',
  'communication-studio': 'Comms Studio',
  gamification: 'Gamification',
  community: 'Community',
  doubts: 'Doubts',
  'progress-path': 'Progress Path',
  pronunciation: 'Pronunciation',
  ncrf: 'NCRF Credits',
  drm: 'Video DRM',
  'whatsapp-sender': 'WA Sender',
};

function useBreadcrumbs() {
  const { pathname } = useLocation();
  const segments = pathname.split('/').filter(Boolean).slice(0, 3);
  return segments.map((segment, index) => ({
    label: SEGMENT_LABELS[segment] || (segment.length > 14 ? segment.slice(0, 12) + '…' : segment),
    last: index === segments.length - 1,
  }));
}

// ── Password field with a show/hide reveal ─────────────────────────────────
function PasswordInput({ label, value, onChange, placeholder, required }) {
  const [show, setShow] = useState(false);
  return (
    <div>
      <label className="block text-[13px] font-semibold mb-1.5 text-ink-2">{label}</label>
      <div className="relative">
        <input
          type={show ? 'text' : 'password'}
          required={required}
          value={value}
          onChange={onChange}
          className="w-full h-11 px-3.5 pr-10 rounded-ctrl border border-hairS bg-card text-ink text-sm focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc transition-all duration-200 placeholder:text-ink-4"
          placeholder={placeholder}
        />
        <button
          type="button"
          aria-label={show ? 'Hide password' : 'Show password'}
          aria-pressed={show}
          onClick={() => setShow(v => !v)}
          className="absolute right-3 top-1/2 -translate-y-1/2 text-ink-4 hover:text-ink-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 rounded-ctrl transition-colors p-1 cursor-pointer"
        >
          {show ? (
            <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 4.411m0 0L21 21" />
            </svg>
          ) : (
            <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z" />
            </svg>
          )}
        </button>
      </div>
    </div>
  );
}

// ── Collapsed-rail tooltip (CSS-only, §4.3A: white R10 e-pill 12/500 delay120) ─
function RailTooltip({ label }) {
  return (
    <span
      role="tooltip"
      className="pointer-events-none absolute left-full top-1/2 -translate-y-1/2 ml-2 z-popover invisible opacity-0 group-hover:visible group-hover:opacity-100 group-focus-visible:visible group-focus-visible:opacity-100 whitespace-nowrap rounded-ctrl bg-card text-ink text-fine font-medium px-2.5 py-1.5 shadow-e-pill border border-hair transition-opacity duration-120 ease-soft"
      style={{ transitionDelay: '120ms' }}
    >
      {label}
    </span>
  );
}

// ── Sidebar ───────────────────────────────────────────────────────────────────
function Sidebar({ collapsed, setCollapsed, isMobileMenuOpen, setIsMobileMenuOpen, onOpenChangePassword, onOpenLogout }) {
  const location = useLocation();
  const user = useAuthStore((state) => state.user);
  const { theme } = useThemeStore();
  const { t } = useLocale();
  // One permission policy for the sidebar and the route guards in App.jsx.
  // canRead() handles full admins, sub_admin grants (legacy booleans, read/write
  // objects and the catalogue's `all` flag) and deny-by-default.
  const { canRead } = usePermissions();
  // The logo artwork is drawn for one surface: navy on light, light on dark.
  const variant = theme === 'dark' ? 'dark' : 'light';

  // /dashboard/device-locks is guarded by the same `users` key in App.jsx.
  const showDeviceLocks = () => canRead('users');

  const getMenuGroups = () => {
    if (user?.role === 'admin' || user?.role === 'sub_admin') {
      const groups = [
        { label: t('nav.groupOverview', 'Overview'), items: [{ icon: HomeIcon, label: t('nav.dashboard', 'Dashboard'), path: '/dashboard', always: true }] },
        {
          label: t('nav.groupManage', 'Manage'),
          items: [
            { icon: UsersIcon, label: t('nav.users', 'Users'), path: '/dashboard/users', permKey: 'users' },
            { icon: BookIcon, label: t('nav.courses', 'Courses'), path: '/dashboard/courses', permKey: 'batches' },
            { icon: BookIcon, label: t('nav.batches', 'Batches'), path: '/admin/batches', permKey: 'batches' },
            // App.jsx guards /dashboard/payroll with `payments`, not `payroll`.
            { icon: UserTeacherIcon, label: t('nav.facultyPayroll', 'Faculty payroll'), path: '/dashboard/payroll', permKey: 'payments' },
            // Catalogue key `ai`; App.jsx's /dashboard/ai route uses the same one.
            { icon: SparklesIcon, label: t('nav.aiControls', 'AI controls'), path: '/dashboard/ai', permKey: 'ai' },
          ],
        },
        {
          // Papers, bank, item analysis, simulator and proctoring are tabs of
          // one Assessments hub now.
          label: 'Academics',
          items: [
            { icon: DocumentIcon, label: 'Assessments', path: '/dashboard/assessments?tab=papers', always: true },
          ],
        },
        {
          label: t('nav.groupContent', 'Content'),
          items: [
            { icon: DocumentIcon, label: t('nav.demoRequests', 'Demo Requests'), path: '/dashboard/demo-requests', permKey: 'demo_requests' },
            { icon: VideoIcon, label: t('nav.recordings', 'Recordings'), path: '/dashboard/recordings', permKey: 'recordings' },
            { icon: DocumentIcon, label: t('nav.reportCards', 'Report Cards'), path: '/dashboard/report-cards', always: true },
            { icon: ChatIcon, label: t('nav.cohortChats', 'Cohort Chats'), path: '/dashboard/chat', always: true },
            { icon: LightBulbIcon, label: t('nav.doubts', 'Doubts'), path: '/dashboard/doubts', always: true },
          ],
        },
        {
          label: t('nav.groupGrowth', 'Growth'),
          items: [
            { icon: ChatIcon, label: t('nav.commsStudio', 'Comms studio'), path: '/dashboard/communication-studio', always: true },
          ],
        },
        {
          // Payments, money & usage, invoices, credits and payroll runs are
          // tabs of FinanceHub; the old routes redirect into it.
          label: 'Finance',
          items: [
            { icon: CreditCardIcon, label: 'Money', path: '/dashboard/finance?tab=payments', permKey: 'payments' },
          ],
        },
        {
          label: t('nav.groupOperations', 'Operations'),
          items: [
            { icon: CheckCircleIcon, label: t('nav.scheduling', 'Scheduling'), path: '/dashboard/scheduling-board', always: true },
            // App.jsx gates /dashboard/drm on `courses`; keep the nav in step.
            { icon: LockIcon, label: t('nav.videoDrm', 'Video DRM'), path: '/dashboard/drm', permKey: 'courses' },
          ],
        },
        {
          label: t('nav.groupPlatform', 'Platform'),
          items: [
            { icon: ChatIcon, label: t('nav.waSender', 'WA sender'), path: '/dashboard/whatsapp-sender', always: true },
            { icon: DocumentIcon, label: t('nav.visaCases', 'Visa cases'), path: '/dashboard/visa', always: true },
          ],
        },
      ];
      if (showDeviceLocks()) {
        groups[groups.length - 1].items.push({ icon: LockIcon, label: 'Device Locks', path: '/dashboard/device-locks', always: true });
      }
      return groups
        .map(g => ({ ...g, items: g.items.filter(item => item.always || canRead(item.permKey)) }))
        .filter(g => g.items.length > 0);
    } else if (user?.role === 'channel_partner') {
      return [
        { label: t('nav.groupOverview', 'Overview'), items: [{ icon: HomeIcon, label: t('nav.dashboard', 'Dashboard'), path: '/dashboard' }] },
        {
          label: t('nav.groupManage', 'Manage'),
          items: [
            { icon: BookIcon, label: t('nav.myBatches', 'My Batches'), path: '/admin/batches' },
            { icon: CreditCardIcon, label: t('nav.payments', 'Payments'), path: '/dashboard/payments' },
          ],
        },
      ];
    } else if (user?.role === 'teacher') {
      return [
        { label: t('nav.groupOverview', 'Overview'), items: [{ icon: HomeIcon, label: t('nav.dashboard', 'Dashboard'), path: '/dashboard' }] },
        {
          label: t('nav.groupTeaching', 'Teaching'),
          items: [
            { icon: BookIcon, label: t('nav.myBatches', 'My Batches'), path: '/dashboard/courses' },
            { icon: UsersIcon, label: t('nav.myStudents', 'My Students'), path: '/dashboard/my-students' },
            { icon: VideoIcon, label: t('nav.liveClasses', 'Live Classes'), path: '/dashboard/classes' },
            // The roll-call console existed but had no link for teachers, so the
            // only way in was to guess the URL.
            { icon: CheckCircleIcon, label: t('nav.attendance', 'Attendance'), path: '/dashboard/attendance-qr' },
            // Assignments, study materials and H5P are tabs of Coursework.
            { icon: DocumentIcon, label: 'Coursework', path: '/dashboard/assignments', always: true },
            { icon: DocumentIcon, label: t('nav.assessments', 'Tests & Question Bank'), path: '/dashboard/assessments', always: true },
            { icon: DocumentIcon, label: t('nav.reportCards', 'Report Cards'), path: '/dashboard/report-cards', always: true },
            { icon: CheckCircleIcon, label: t('nav.scheduling', 'Scheduling'), path: '/dashboard/scheduling-board' },
            // Proctor and the exam simulator are tabs inside Assessments now.
          ],
        },
        {
          label: t('nav.groupCommunication', 'Communication'),
          items: [
            { icon: ChatIcon, label: t('nav.cohortChats', 'Cohort Chats'), path: '/dashboard/chat' },
            { icon: LightBulbIcon, label: t('nav.doubts', 'Doubts'), path: '/dashboard/doubts' },
          ],
        },
      ];
    } else if (user?.role === 'parent') {
      // The parent portal was removed (2026-11-18): it is not a product this
      // institute licenses. A parent account that still exists gets an empty
      // menu rather than a dead route; delete such accounts.
      return [];
    } else {
      return [
        { label: t('nav.groupOverview', 'Overview'), items: [{ icon: HomeIcon, label: t('nav.home', 'Home'), path: '/dashboard' }] },
        {
          label: t('nav.groupLearning', 'Learning'),
          items: [
            { icon: BookIcon, label: t('nav.myCourses', 'My Courses'), path: '/dashboard/courses' },
            { icon: VideoIcon, label: t('nav.liveClasses', 'Live Classes'), path: '/dashboard/classes' },
            { icon: DocumentIcon, label: t('nav.assignments', 'Assignments'), path: '/dashboard/assignments' },
            // Tests, the simulator and one's own proctoring flags: one hub.
            { icon: DocumentIcon, label: t('nav.tests', 'Tests'), path: '/dashboard/tests' },
            { icon: DocumentIcon, label: t('nav.interactiveLearning', 'Interactive Learning'), path: '/dashboard/h5p' },
            { icon: DocumentIcon, label: t('nav.studyMaterials', 'Study Materials'), path: '/dashboard/study-materials' },
            { icon: ChatIcon, label: t('nav.community', 'Community'), path: '/dashboard/community' },
            // Learning path, pronunciation, certificates and points: one hub.
            { icon: ChartIcon, label: 'Progress', path: '/dashboard/progress-path' },
          ],
        },
        {
          label: t('nav.groupCommunication', 'Communication'),
          items: [
            { icon: ChatIcon, label: t('nav.cohortChats', 'Cohort Chats'), path: '/dashboard/chat' },
            { icon: LightBulbIcon, label: t('nav.doubts', 'Doubts'), path: '/dashboard/doubts' },
          ],
        },
        {
          label: t('nav.groupBilling', 'Billing'),
          items: [
            { icon: CreditCardIcon, label: t('nav.myPayments', 'My Payments'), path: '/dashboard/my-payments' },
            { icon: CreditCardIcon, label: t('nav.mySubscription', 'My subscription'), path: '/dashboard/manage-subscription' },
          ],
        },
      ];
    }
  };

  const menuGroups = getMenuGroups();
  const isActive = (path) => {
    if (path === '/dashboard') return location.pathname === '/dashboard';
    if (path === '/dashboard/study-materials') {
      return location.pathname === '/dashboard/study-materials' ||
             location.pathname.startsWith('/dashboard/study-materials/') ||
             /^\/dashboard\/batches\/\d+\/materials/.test(location.pathname);
    }
    if (path === '/dashboard/study-materials/manage') {
      return location.pathname === '/dashboard/study-materials/manage' ||
             /^\/dashboard\/batches\/\d+\/materials\/manage/.test(location.pathname);
    }
    return location.pathname === path || location.pathname.startsWith(path + '/');
  };

  const handleToggleCollapse = () => {
    const next = !collapsed;
    setCollapsed(next);
    storageSet(SIDEBAR_KEY, next);
  };

  const navRow = (active) =>
    `group relative flex items-center gap-2.5 h-9 rounded-ctrl text-[13.5px] font-medium tracking-tight transition-colors duration-120 ease-soft ${
      collapsed ? 'justify-center px-2' : 'px-2.5'
    } ${
      active
        ? 'bg-card text-ink font-semibold shadow-e-pill'
        : 'text-ink-2 hover:text-ink hover:bg-tile'
    }`;

  return (
    <>
      {/* Backdrop overlay for mobile drawer */}
      {isMobileMenuOpen && (
        <div className="lg:hidden fixed inset-0 bg-scrim backdrop-blur-md z-drawer" onClick={() => setIsMobileMenuOpen(false)} />
      )}

      <div className={`h-full min-h-0 flex-col bg-slab border-r border-hair z-drawer fixed inset-y-0 left-0 lg:static lg:z-auto flex transition-[width,transform] duration-300 ease-soft ${collapsed ? 'w-[76px]' : 'w-[264px]'} ${isMobileMenuOpen ? 'translate-x-0 shadow-e-float !w-[264px]' : '-translate-x-full lg:translate-x-0'}`}>
        {/* Brand row */}
        <div className={`flex items-center h-16 shrink-0 border-b border-hair ${collapsed ? 'justify-center px-3' : 'justify-between pl-5 pr-3'}`}>
          <Link to="/dashboard" className="flex items-center min-w-0">
            {collapsed
              ? <LogoMark className="w-8 h-8" variant={variant} />
              : <LogoFull variant={variant} width={140} />}
          </Link>
          {!collapsed && (
            <button
              onClick={handleToggleCollapse}
              aria-label="Collapse sidebar"
              className="hidden lg:flex w-8 h-8 items-center justify-center rounded-full text-ink-3 hover:text-ink hover:bg-tile transition-colors duration-120 cursor-pointer"
            >
              <SidebarCollapseIcon className="w-[18px] h-[18px]" />
            </button>
          )}
        </div>

        {/* Branch switcher on mobile drawer for admins/sub-admins */}
        {['admin', 'sub_admin'].includes(user?.role) && isMobileMenuOpen && (
          <div className="lg:hidden px-3 pt-2.5 pb-1 shrink-0">
            <BranchSwitcher />
          </div>
        )}

        {/* Scrollable menu region. No fade mask: it clipped the last rows into
            invisibility and read as "missing pages". A thin, always-visible
            scrollbar on overflow is the honest affordance instead.
            No identity card: the header user menu already shows the name, role
            and account actions; repeating them here was noise. */}
        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 py-2.5 nav-scroll">
          <nav className="space-y-3">
            {menuGroups.map((group) => (
              <div key={group.label}>
                {!collapsed && (
                  <div className="px-3 pt-1.5 pb-1 text-[10px] font-medium uppercase tracking-[0.14em] text-ink-4 font-mono">
                    {group.label}
                  </div>
                )}
                <div className="space-y-0.5">
                  {group.items.map((item) => {
                    const IconComponent = item.icon;
                    const active = isActive(item.path);
                    return (
                      <Link
                        key={item.path}
                        to={item.path}
                        onClick={() => setIsMobileMenuOpen(false)}
                        aria-current={active ? 'page' : undefined}
                        className={navRow(active)}
                      >
                        {active && !collapsed && (
                          <span className="absolute left-0 top-1/2 -translate-y-1/2 h-4 w-[3px] rounded-full bg-acc" />
                        )}
                        <IconComponent className={`w-[18px] h-[18px] shrink-0 ${active ? 'text-acc' : 'text-ink-4 group-hover:text-ink-3'}`} />
                        {!collapsed && <span className="truncate">{item.label}</span>}
                        {collapsed && <RailTooltip label={item.label} />}
                      </Link>
                    );
                  })}
                </div>
              </div>
            ))}
          </nav>
        </div>

        {/* Account actions on MOBILE only. The header's user menu already has
            Profile, Settings, Change password and Sign out, so the desktop
            sidebar does not repeat them (Device Locks moved into the menu). */}
        <div className={`shrink-0 p-3 space-y-1 ${collapsed ? 'border-t border-hair' : 'border-t border-hair lg:hidden'}`}>
          {collapsed && (
            <button
              onClick={handleToggleCollapse}
              className="group relative w-full h-10 flex items-center justify-center rounded-ctrl text-ink-3 hover:text-ink hover:bg-tile transition-colors duration-120 cursor-pointer"
            >
              <SidebarCollapseIcon className="w-[18px] h-[18px] rotate-180" />
              <RailTooltip label="Expand" />
            </button>
          )}

          <button onClick={onOpenChangePassword} className={`${navRow(false)} w-full`}>
            <KeyIcon className="w-[18px] h-[18px] shrink-0" />
            {!collapsed && <span>Password</span>}
            {collapsed && <RailTooltip label="Password" />}
          </button>

          <button
            onClick={onOpenLogout}
            className={`group relative flex items-center gap-2.5 h-10 rounded-ctrl text-sm font-medium transition-colors duration-120 w-full ${collapsed ? 'justify-center px-2' : 'px-2.5'} text-bad-ink hover:bg-bad-tint`}
          >
            <LogoutIcon className="w-[18px] h-[18px] shrink-0" />
            {!collapsed && <span>Sign Out</span>}
            {collapsed && <RailTooltip label="Sign Out" />}
          </button>
        </div>
      </div>
    </>
  );
}

// ── Header (desktop) ────────────────────────────────────────────────────────
function Header({ user, scrolled, onOpenChangePassword, onOpenLogout }) {
  const { theme, toggleTheme } = useThemeStore();
  const { t } = useLocale();
  const breadcrumbs = useBreadcrumbs();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return;
    const handleClickOutside = (e) => {
      menuRef.current && !menuRef.current.contains(e.target) && setMenuOpen(false);
    };
    const handleEscape = (e) => {
      e.key === 'Escape' && setMenuOpen(false);
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [menuOpen]);

  const getUserInitials = () => {
    if (typeof user?.name !== 'string') return '?';
    return user.name.trim().split(/\s+/).filter(Boolean).map(n => n[0] || '').join('').toUpperCase() || '?';
  };

  const getRoleBadge = () => {
    const role = user?.role || 'student';
    if (role === 'admin') return 'Admin';
    if (role === 'sub_admin') return 'Sub-Admin';
    if (role === 'channel_partner') return 'Partner';
    if (role === 'teacher') return 'Teacher';
    return 'Student';
  };

  return (
    <header
      data-scrolled={scrolled}
      className={`hidden lg:flex h-16 shrink-0 items-center justify-between gap-4 px-8 bg-[var(--blur-band)] backdrop-blur-md border-b border-hair sticky top-0 z-30 transition-shadow duration-160 ease-soft ${scrolled ? 'shadow-e-card' : ''}`}
    >
      {/* Breadcrumbs */}
      <div className="flex items-center gap-2 min-w-0 text-sm">
        {breadcrumbs.map((crumb, index) => (
          <span key={index} className="flex items-center gap-2 min-w-0">
            {index > 0 && <span className="text-ink-4">/</span>}
            <span className={crumb.last ? 'font-semibold text-ink truncate' : 'font-medium text-ink-2 truncate'}>
              {crumb.label}
            </span>
          </span>
        ))}
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {['admin', 'sub_admin'].includes(user?.role) && <BranchSwitcher />}

        <span className="hidden xl:flex items-center gap-2 h-10 px-3.5 rounded-full bg-card border border-hair shadow-e-pill text-[12.5px] font-medium text-ink-2">
          <span className="w-1.5 h-1.5 rounded-full bg-ok" />
          <span>{getRoleBadge()}</span>
        </span>

        <GlobalSearch />
        <NotificationBell />
        <LanguageSwitcher />

        <button
          onClick={toggleTheme}
          aria-label="Toggle theme"
          className="w-10 h-10 flex items-center justify-center rounded-full bg-card border border-hair shadow-e-pill text-ink-2 hover:text-ink hover:bg-tile transition-colors duration-120 cursor-pointer"
        >
          {theme === 'dark' ? <SunIcon className="w-[18px] h-[18px]" /> : <MoonIcon className="w-[18px] h-[18px]" />}
        </button>

        {/* User menu */}
        <div className="relative" ref={menuRef}>
          <button
            onClick={() => setMenuOpen(v => !v)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            className="group flex items-center gap-2.5 h-10 pl-1.5 pr-2.5 rounded-inner bg-card border border-hair shadow-e-pill hover:bg-tile transition-colors duration-120 cursor-pointer"
          >
            <span className="w-7 h-7 rounded-chip bg-acc text-on-acc flex items-center justify-center text-micro font-semibold font-mono">
              {getUserInitials()}
            </span>
            <span className="hidden xl:flex flex-col items-start min-w-0 max-w-[120px]">
              <span className="text-[12.5px] font-semibold text-ink truncate w-full text-left">{user?.name || 'User'}</span>
              <span className="text-[10.5px] text-ink-3">{getRoleBadge()}</span>
            </span>
            <ChevronDownIcon className={`w-3.5 h-3.5 text-ink-4 transition-transform duration-120 ${menuOpen ? 'rotate-180' : ''}`} />
          </button>

          {menuOpen && (
            <div role="menu" className="absolute right-0 top-full mt-2 min-w-[180px] rounded-inner bg-card border border-hair shadow-e-float p-2 z-popover">
              {[['/dashboard/profile', t('common.profile', 'Profile')], ['/dashboard/settings', t('common.settings', 'Settings')]].map(([to, label]) => (
                <Link
                  key={to}
                  to={to}
                  role="menuitem"
                  onClick={() => setMenuOpen(false)}
                  className="w-full h-9 px-3 rounded-ctrl flex items-center gap-2.5 text-[13px] font-medium text-ink-2 hover:bg-inset transition-colors duration-120 cursor-pointer"
                >
                  <ProfileIcon className="w-4 h-4 text-ink-4" /> {label}
                </Link>
              ))}
              <div className="h-px bg-hair my-2" />
              <button
                role="menuitem"
                onClick={() => { setMenuOpen(false); onOpenChangePassword(); }}
                className="w-full h-9 px-3 rounded-ctrl flex items-center gap-2.5 text-[13px] font-medium text-ink-2 hover:bg-inset transition-colors duration-120 cursor-pointer"
              >
                <KeyIcon className="w-4 h-4 text-ink-4" /> Change password
              </button>
              <div className="h-px bg-hair my-2" />
              <button
                role="menuitem"
                onClick={() => { setMenuOpen(false); onOpenLogout(); }}
                className="w-full h-9 px-3 rounded-ctrl flex items-center gap-2.5 text-[13px] font-medium text-bad-ink hover:bg-bad-tint transition-colors duration-120 cursor-pointer"
              >
                <LogoutIcon className="w-4 h-4" /> Sign out
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}

// ── Dashboard shell ──────────────────────────────────────────────────────────
export default function DashboardLayout({ children }) {
  const location = useLocation();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const user = useAuthStore((state) => state.user);
  const logout = useAuthStore((state) => state.logout);
  const { theme, toggleTheme } = useThemeStore();
  // The logo artwork is drawn for one surface: navy on light, light on dark.
  const variant = theme === 'dark' ? 'dark' : 'light';

  const [collapsed, setCollapsed] = useState(getSidebarCollapsed);
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(typeof window !== 'undefined' ? window.innerWidth < LG_BREAKPOINT : false);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  const [showChangePassword, setShowChangePassword] = useState(false);
  const [passwordForm, setPasswordForm] = useState({
    currentPassword: '',
    newPassword: '',
    confirmPassword: '',
  });
  const [passwordLoading, setPasswordLoading] = useState(false);
  const mainRef = useRef(null);
  const [scrolled, setScrolled] = useState(false);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handleResize = () => {
      const mobile = window.innerWidth < LG_BREAKPOINT;
      setIsMobile(mobile);
      if (!mobile) setIsMobileMenuOpen(false);
    };
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  const handleChangePassword = async (e) => {
    e.preventDefault();
    if (passwordForm.newPassword !== passwordForm.confirmPassword) {
      toast.error('Passwords do not match');
      return;
    }
    if (passwordForm.newPassword.length < 8) {
      toast.error('Password must be at least 8 characters');
      return;
    }
    if (!/[A-Za-z]/.test(passwordForm.newPassword) || !/[0-9]/.test(passwordForm.newPassword)) {
      toast.error('Password must include both letters and numbers');
      return;
    }
    setPasswordLoading(true);
    try {
      await api.put('/auth/change-password', {
        currentPassword: passwordForm.currentPassword,
        newPassword: passwordForm.newPassword,
      });
      toast.success('Password changed successfully');
      setShowChangePassword(false);
      setPasswordForm({ currentPassword: '', newPassword: '', confirmPassword: '' });
    } catch (err) {
      toast.error(err?.response?.data?.message || 'Failed to change password');
    } finally {
      setPasswordLoading(false);
    }
  };

  const handleLogout = async () => {
    try {
      await api.post('/auth/logout').catch(() => {});
      await import('../utils/pushClient').then((m) => m.unsubscribePush?.()).catch(() => {});
    } catch { /* ignore */ }
    logout();
    navigate('/');
  };

  const showFloatingBackButton = isMobile && window.history.length <= 1 && location.pathname !== '/dashboard';
  const isSlabFrame = searchParams.get('frame') === 'slab';

  const shell = (
    <div className={`app-shell grid h-dvh grid-cols-1 ${collapsed ? 'lg:grid-cols-[76px_minmax(0,1fr)]' : 'lg:grid-cols-[264px_minmax(0,1fr)]'} overflow-hidden bg-canvas text-ink antialiased transition-colors duration-200`}>
      <Sidebar
        collapsed={collapsed}
        setCollapsed={setCollapsed}
        isMobileMenuOpen={isMobileMenuOpen}
        setIsMobileMenuOpen={setIsMobileMenuOpen}
        onOpenChangePassword={() => setShowChangePassword(true)}
        onOpenLogout={() => setShowLogoutConfirm(true)}
      />

      <div className="flex h-full min-w-0 min-h-0 flex-col">
        {/* Mobile top bar — in the column's flow, not `fixed`. Pinned to the
            viewport it needed `padding-top: 68px` on <main> to clear itself,
            a magic number that broke the moment the bar grew a line: content
            slid under it and the header overlapped the first card. */}
        <div className="lg:hidden sticky top-0 z-sticky flex shrink-0 items-center justify-between gap-2 border-b border-hair bg-[var(--blur-band)] px-3 py-2.5 sm:px-4 sm:py-3 backdrop-blur-md">
          <Link to="/dashboard" className="min-w-0 shrink">
            <LogoFull variant={variant} width={118} />
          </Link>
          <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
            <NotificationBell />
            <button
              onClick={toggleTheme}
              className="w-10 h-10 flex items-center justify-center rounded-full text-ink-2 hover:bg-tile transition-colors cursor-pointer"
              aria-label="Toggle theme"
            >
              {theme === 'dark' ? <SunIcon className="w-5 h-5" /> : <MoonIcon className="w-5 h-5" />}
            </button>
            <button
              onClick={() => setIsMobileMenuOpen(!isMobileMenuOpen)}
              className="w-10 h-10 flex items-center justify-center rounded-full bg-tile text-ink-2 hover:bg-tiledeep transition-colors cursor-pointer"
              aria-label="Toggle navigation menu"
            >
              {isMobileMenuOpen ? (
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              ) : (
                <Bars3Icon className="w-5 h-5" />
              )}
            </button>
          </div>
        </div>

        {/* Desktop header — band, blur-on-scroll shadow */}
        <Header scrolled={scrolled} user={user} onOpenChangePassword={() => setShowChangePassword(true)} onOpenLogout={() => setShowLogoutConfirm(true)} />

        {/* Main — independent scroll zone (§4.2) */}
        <main
          ref={mainRef}
          onScroll={(e) => {
            const next = e.currentTarget.scrollTop > 8;
            if (next !== scrolled) setScrolled(next);
          }}
          className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-3.5 pb-24 pt-4 sm:px-6 sm:pb-12 lg:px-8 lg:pt-6"
        >
          {/* One cap for every page. Most pages also set `max-w-7xl` on
              themselves; the shell used to allow 1400px, so pages that set a
              cap and pages that did not rendered at two different widths in
              the same product. */}
          {/* R-23: this key intentionally stays. It resets local state on every
              path change (including same-route query/param navigations between
              tabs such as /dashboard/finance?tab=…), and several pages still
              rely on that reset. Removing it requires the page-level state
              reset tests the roadmap calls for; none exist in this frontend. */}
          <div key={location.pathname} className="mx-auto w-full min-w-0 max-w-7xl animate-page-in">
            {children}
          </div>
        </main>
      </div>

      {showFloatingBackButton && (
        <button
          onClick={() => navigate('/dashboard')}
          className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-4 z-drawer w-11 h-11 rounded-full bg-clay text-white shadow-e-float flex items-center justify-center hover:bg-clay-2 active:scale-95 transition-all cursor-pointer"
          title="Back to Dashboard"
          aria-label="Back to Dashboard"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2.5}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
          </svg>
        </button>
      )}
    </div>
  );

  return (
    <>
      <Modal
        open={showLogoutConfirm}
        onClose={() => setShowLogoutConfirm(false)}
        size="sm"
        hideClose
      >
        <div className="text-center">
          <div className="w-14 h-14 bg-bad-tint text-bad-ink rounded-2xl flex items-center justify-center mx-auto mb-4 border border-hair">
            <LogoutIcon className="w-7 h-7" />
          </div>
          <h3 className="text-h4 font-bold text-ink mb-1">Confirm Logout</h3>
          <p className="text-sm text-ink-3 mb-5">Are you sure you want to sign out of your account?</p>
          <div className="flex gap-2.5">
            <button
              onClick={handleLogout}
              className={`flex-1 h-10 bg-bad hover:bg-bad-ink active:scale-[0.98] text-on-bad rounded-ctrl font-semibold text-sm transition-all shadow-e-pill cursor-pointer`}
            >
              Yes, Sign Out
            </button>
            <button
              onClick={() => setShowLogoutConfirm(false)}
              className="flex-1 h-10 bg-tile hover:bg-tiledeep text-ink-2 rounded-ctrl font-semibold text-sm transition-all cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </div>
      </Modal>

      <Modal
        open={showChangePassword}
        onClose={() => setShowChangePassword(false)}
        title="Change Password"
        subtitle="Update your account password"
        size="sm"
      >
        <form onSubmit={handleChangePassword} className="space-y-4">
          <PasswordInput
            label="Current Password"
            value={passwordForm.currentPassword}
            onChange={(e) => setPasswordForm(prev => ({ ...prev, currentPassword: e.target.value }))}
            placeholder="Enter current password"
            required
          />
          <PasswordInput
            label="New Password"
            value={passwordForm.newPassword}
            onChange={(e) => setPasswordForm(prev => ({ ...prev, newPassword: e.target.value }))}
            placeholder="Enter new password"
            required
          />
          <PasswordInput
            label="Confirm New Password"
            value={passwordForm.confirmPassword}
            onChange={(e) => setPasswordForm(prev => ({ ...prev, confirmPassword: e.target.value }))}
            placeholder="Confirm new password"
            required
          />
          <div className="flex gap-2.5 pt-2">
            <button
              type="submit"
              disabled={passwordLoading}
              className="flex-1 h-10 bg-acc hover:bg-acc-ink active:scale-[0.98] text-on-acc rounded-ctrl font-semibold text-sm transition-all shadow-e-pill disabled:opacity-50 cursor-pointer"
            >
              {passwordLoading ? 'Saving...' : 'Update Password'}
            </button>
            <button
              type="button"
              onClick={() => setShowChangePassword(false)}
              className="flex-1 h-10 bg-tile hover:bg-tiledeep text-ink-2 rounded-ctrl font-semibold text-sm transition-all cursor-pointer"
            >
              Cancel
            </button>
          </div>
        </form>
      </Modal>

      {isSlabFrame ? (
        <div className="h-dvh bg-canvas p-6">
          <div className="h-full rounded-slab bg-slab shadow-e-slab overflow-hidden border border-hair">
            {shell}
          </div>
        </div>
      ) : shell}
    </>
  );
}
