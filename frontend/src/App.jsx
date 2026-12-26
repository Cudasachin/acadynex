import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { lazy, Suspense, useEffect } from 'react';
import { Toaster } from 'react-hot-toast';
import ProtectedRoute from './components/ProtectedRoute';
import AcadynexLoader from './components/AcadynexLoader';
import { ConfirmProvider } from './components/ConfirmDialog';
import { useAuthStore } from './stores/authStore';

// ─── Lazy-loaded pages ────────────────────────────────────────────────────────
// Each page becomes its own JS chunk. The browser only downloads the code for
// the page the user is actually visiting, not the entire app upfront.
// This cuts initial bundle size significantly and speeds up first load.

const LandingPage               = lazy(() => import('./pages/LandingPage'));
const LoginPage                 = lazy(() => import('./pages/LoginPage'));
const ResetPasswordPage         = lazy(() => import('./pages/ResetPasswordPage'));
const CertificateVerifyPage     = lazy(() => import('./pages/CertificateVerifyPage'));
const PayLinkPage               = lazy(() => import('./pages/PayLinkPage'));
const AdminRevenuePage            = lazy(() => import('./pages/AdminRevenuePage'));
const AdminPayrollPage            = lazy(() => import('./pages/AdminPayrollPage'));
const AdminAiPage                 = lazy(() => import('./pages/AdminAiPage'));
const SettingsPage                = lazy(() => import('./pages/SettingsPage'));
const ProfilePage                 = lazy(() => import('./pages/ProfilePage'));
const AttendanceQrPage            = lazy(() => import('./pages/AttendanceQrPage'));
const TeacherStudentsPage         = lazy(() => import('./pages/TeacherStudentsPage'));
const StudentDashboard          = lazy(() => import('./pages/StudentDashboard'));
const TeacherDashboard          = lazy(() => import('./pages/TeacherDashboard'));
const AdminDashboard            = lazy(() => import('./pages/AdminDashboard'));
const CoursesPage               = lazy(() => import('./pages/CoursesPage'));
const LiveClassPage             = lazy(() => import('./pages/LiveClassPage'));
const AssignmentsPage           = lazy(() => import('./pages/AssignmentsPage'));
const DoubtsPage                = lazy(() => import('./pages/DoubtsPage'));
const TeacherLiveClassPage      = lazy(() => import('./pages/TeacherLiveClassPage'));
const AdminUsersPage            = lazy(() => import('./pages/AdminUsersPage'));
const AdminDeviceLocksPage      = lazy(() => import('./pages/AdminDeviceLocksPage'));
const AdminCoursesPage          = lazy(() => import('./pages/AdminCoursesPage'));
const AdminPaymentsPage         = lazy(() => import('./pages/AdminPaymentsPage'));
const FinanceHub                = lazy(() => import('./pages/FinanceHub'));
const AdminDemoRequestsPage     = lazy(() => import('./pages/AdminDemoRequestsPage'));
const AdminRecordingsPage       = lazy(() => import('./pages/AdminRecordingsPage'));
const AdminBatchesPage          = lazy(() => import('./pages/AdminBatchesPage'));
const AdminBatchDetailsPage     = lazy(() => import('./pages/AdminBatchDetailsPage'));
const StudentPaymentsPage       = lazy(() => import('./pages/StudentPaymentsPage'));
const BatchChatPage             = lazy(() => import('./pages/BatchChatPage'));
const BatchChatRedirect         = lazy(() => import('./pages/BatchChatPage').then((module) => ({ default: module.BatchChatRedirect })));
const DemoDashboardPage         = lazy(() => import('./pages/DemoDashboardPage'));
const StudentH5PContent         = lazy(() => import('./pages/StudentH5PContent'));
const TeacherH5PManagement      = lazy(() => import('./pages/TeacherH5PManagement'));
const StudentStudyMaterials     = lazy(() => import('./pages/StudentStudyMaterials'));
const StudentStudyMaterialsRedirect = lazy(() => import('./pages/StudentStudyMaterialsRedirect'));
const TeacherStudyMaterials     = lazy(() => import('./pages/TeacherStudyMaterials'));
const TeacherDemoBatchesPage    = lazy(() => import('./pages/TeacherDemoBatchesPage'));
const StudentAssessmentsHub     = lazy(() => import('./pages/StudentAssessmentsHub'));
const StudentProgressHub        = lazy(() => import('./pages/StudentProgressHub'));
const TeacherCourseworkHub      = lazy(() => import('./pages/TeacherCourseworkHub'));
const TeacherAssessmentsPage    = lazy(() => import('./pages/TeacherAssessmentsPage'));
const ReportCardsPage           = lazy(() => import('./pages/ReportCardsPage'));
const UiKitPage                 = lazy(() => import('./pages/UiKitPage'));
const NotFoundPage              = lazy(() => import('./pages/NotFoundPage'));

// ─── Roadmap pages (feat/platform-roadmap-all) ──────────────────────────────────
const ManageSubscriptionPage    = lazy(() => import('./pages/ManageSubscriptionPage'));
const InvoicesPage              = lazy(() => import('./pages/InvoicesPage'));
const VisaTrackingPage          = lazy(() => import('./pages/VisaTrackingPage'));
const ProctorDashboardPage      = lazy(() => import('./pages/ProctorDashboardPage'));
const ExamSimulatorPage         = lazy(() => import('./pages/ExamSimulatorPage'));
const PayrollPage               = lazy(() => import('./pages/PayrollPage'));
const SchedulingBoardPage       = lazy(() => import('./pages/SchedulingBoardPage'));
const CommunicationStudioPage   = lazy(() => import('./pages/CommunicationStudioPage'));
const CommunityPage             = lazy(() => import('./pages/CommunityPage'));
const NcrfPage                  = lazy(() => import('./pages/NcrfPage'));
const WhatsAppSenderPage        = lazy(() => import('./pages/WhatsAppSenderPage'));
const DrmPoliciesPage           = lazy(() => import('./pages/DrmPoliciesPage'));

// ─── Minimal page-level loading fallback ─────────────────────────────────────
// Shown while a lazy chunk is downloading. Keeps the screen from going blank.
function PageLoader() {
  const { pathname } = useLocation();
  const publicPath = pathname.replace(/\/+$/, '') || '/';

  if (['/', '/login', '/reset-password'].includes(publicPath)) {
    return <div className="min-h-dvh bg-canvas" role="status" aria-label="Loading page" />;
  }

  return <PageLoaderSkeleton />;
}

function PageLoaderSkeleton() {
  // A lazy chunk used to blank the entire screen — sidebar, header and all —
  // and put a spinner where the product had been, so every route change
  // looked like the app had restarted. This reserves the shell's own
  // geometry instead: the same rail, the same header band and a content
  // column of lines roughly where the page's will be. §15: a skeleton
  // mirrors the settled shape.
  return (
    <div className="grid h-dvh grid-cols-1 overflow-hidden bg-canvas text-ink lg:grid-cols-[264px_minmax(0,1fr)]" role="status" aria-live="polite">
      <div className="hidden min-h-0 flex-col gap-3 border-r border-hair bg-slab p-3 lg:flex">
        <div className="h-10 rounded-ctrl bg-tile shimmer" />
        <div className="mt-3 h-4 w-24 rounded-seg bg-tile shimmer" />
        {Array.from({ length: 7 }).map((_, index) => (
          <div key={index} className="h-10 rounded-ctrl bg-tile shimmer" />
        ))}
      </div>
      <div className="flex h-full min-h-0 flex-col">
        <div className="hidden h-16 shrink-0 items-center gap-4 border-b border-hair px-8 lg:flex">
          <div className="h-9 w-56 rounded-ctrl bg-tile shimmer" />
          <div className="ml-auto h-9 w-9 rounded-ctrl bg-tile shimmer" />
          <div className="h-9 w-9 rounded-ctrl bg-tile shimmer" />
        </div>
        <div className="min-h-0 flex-1 space-y-4 overflow-hidden p-6">
          <div className="flex items-center gap-3 text-ink">
            <AcadynexLoader size="sm" label="Loading page" />
          </div>
          <div className="h-8 w-64 rounded-ctrl bg-tile shimmer" />
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="h-24 rounded-card bg-tile shimmer" />
            ))}
          </div>
          <div className="h-72 rounded-card bg-tile shimmer" />
        </div>
      </div>
      <span className="sr-only">Loading page</span>
    </div>
  );
}

// ─── Role-based routing helpers ───────────────────────────────────────────────

function LogoutHandler() {
  const logout = useAuthStore((state) => state.logout);

  useEffect(() => {
    logout();
  }, [logout]);

  return <Navigate to="/" replace />;
}

function DashboardRouter() {
  const user = useAuthStore((state) => state.user);
  const _hasHydrated = useAuthStore((state) => state._hasHydrated);

  if (!_hasHydrated) {
    return (
      <div className="min-h-dvh flex items-center justify-center bg-inset">
        <AcadynexLoader size="lg" label="Starting your workspace…" />
      </div>
    );
  }

  if (!user) return <Navigate to="/login" replace />;

  if (user.is_demo) return <DemoDashboardPage />;

  if (user.role === 'admin' || user.role === 'sub_admin' || user.role === 'channel_partner') return <AdminDashboard />;
  if (user.role === 'teacher') return <TeacherDashboard />;
  // The parent portal was removed; a leftover parent account lands on the
  // public site instead of a student dashboard it has no data for.
  if (user.role === 'parent') return <Navigate to="/" replace />;
  return <StudentDashboard />;
}

function CoursesPageRouter() {
  const user = useAuthStore((state) => state.user);

  if (!user) return <Navigate to="/login" replace />;

  if (user.role === 'admin' || user.role === 'sub_admin') return <AdminCoursesPage />;
  return <CoursesPage />;
}

function LiveClassPageRouter() {
  const user = useAuthStore((state) => state.user);

  if (!user) return <Navigate to="/login" replace />;

  if (user.role === 'teacher') return <TeacherLiveClassPage />;
  return <LiveClassPage />;
}

function AssignmentsPageRouter() {
  const user = useAuthStore((state) => state.user);

  if (!user) return <Navigate to="/login" replace />;

  if (user.role === 'teacher') return <TeacherCourseworkHub />;
  return <AssignmentsPage />;
}

function NotFoundRoute() {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const _hasHydrated = useAuthStore((state) => state._hasHydrated);

  // Wait for the persisted session to load before deciding where an unknown URL
  // goes — otherwise a hard refresh on a bad link would bounce a signed-in user
  // to the marketing site.
  if (!_hasHydrated) return <PageLoader />;

  // Not logged in: keep the old behaviour, an unknown URL is just a wrong
  // marketing link, so send them to the landing page.
  if (!isAuthenticated) return <Navigate to="/" replace />;

  // Logged in: an in-app 404 inside the dashboard chrome, never the landing page.
  return (
    <ProtectedRoute>
      <NotFoundPage />
    </ProtectedRoute>
  );
}

// ─── App ──────────────────────────────────────────────────────────────────────

function App() {
  return (
    <BrowserRouter>
      {/* Defaults from react-hot-toast are a dark-grey pill at z-index 9999: a
          surface that ignores the theme and floats above every dialog in the
          product. The style below is written in CSS custom properties, so the
          toast follows the theme live, and the z token puts it where §3.12
          says it belongs. */}
      <Toaster
        position="top-right"
        gutter={12}
        zIndex={70}
        toastOptions={{
          duration: 4000,
          success: { duration: 3000 },
          style: {
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
            maxWidth: '26rem',
            padding: '12px 14px',
            borderRadius: '14px',
            background: 'var(--card)',
            color: 'var(--ink)',
            border: '1px solid var(--hair)',
            boxShadow: '0 32px 64px -24px rgba(23,32,47,.18)',
            fontSize: '0.875rem',
            fontWeight: 500,
            lineHeight: 1.45,
          },
          iconTheme: { iconPrimary: 'var(--acc)', iconSecondary: 'var(--card)' },
          error: { iconTheme: { iconPrimary: 'var(--bad)', iconSecondary: 'var(--card)' } },
        }}
      />
      {/* Suspense wraps all lazy routes — shows PageLoader while chunk downloads */}
      <ConfirmProvider>
        <Suspense fallback={<PageLoader />}>
        <Routes>
          <Route path="/" element={<LandingPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/verify/:code" element={<CertificateVerifyPage />} />
          {/* Public: the token in the URL is the only credential. */}
          <Route path="/pay/:token" element={<PayLinkPage />} />

          <Route
            path="/dashboard"
            element={
              <ProtectedRoute>
                <DashboardRouter />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/users"
            element={
              <ProtectedRoute allowedRoles={['admin', 'sub_admin']} requiredPermission="users">
                <AdminUsersPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/device-locks"
            element={
              <ProtectedRoute allowedRoles={['admin', 'sub_admin']} requiredPermission="users">
                <AdminDeviceLocksPage />
              </ProtectedRoute>
            }
          />

          <Route path="/dashboard/finance" element={<ProtectedRoute allowedRoles={['admin', 'sub_admin', 'channel_partner']} requiredPermission="payments"><FinanceHub /></ProtectedRoute>} />

          <Route path="/dashboard/payments" element={<Navigate to="/dashboard/finance?tab=payments" replace />} />

          <Route path="/dashboard/money" element={<Navigate to="/dashboard/finance?tab=usage" replace />} />

          {/* `payments` here matches the Faculty payroll link in DashboardLayout. */}
          <Route
            path="/dashboard/payroll"
            element={
              <ProtectedRoute allowedRoles={['admin', 'sub_admin']} requiredPermission="payments">
                <AdminPayrollPage />
              </ProtectedRoute>
            }
          />

          {/* Catalogue key `ai`; DashboardLayout's AI controls link uses it too. */}
          <Route
            path="/dashboard/ai"
            element={
              <ProtectedRoute allowedRoles={['admin', 'sub_admin', 'teacher', 'student']} requiredPermission="ai">
                <AdminAiPage />
              </ProtectedRoute>
            }
          />

          {/* Own-account surfaces: every role needs them, no permission key. */}
          <Route path="/dashboard/settings" element={<ProtectedRoute><SettingsPage /></ProtectedRoute>} />
          <Route path="/dashboard/profile" element={<ProtectedRoute><ProfilePage /></ProtectedRoute>} />
          <Route path="/dashboard/attendance-qr" element={<ProtectedRoute allowedRoles={['admin', 'sub_admin', 'teacher', 'student']}><AttendanceQrPage /></ProtectedRoute>} />
          <Route path="/dashboard/my-students" element={<ProtectedRoute allowedRoles={['teacher', 'admin', 'sub_admin']}><TeacherStudentsPage /></ProtectedRoute>} />

          <Route
            path="/dashboard/demo-requests"
            element={
              <ProtectedRoute allowedRoles={['admin', 'sub_admin', 'teacher', 'channel_partner']} requiredPermission="demo_requests">
                <AdminDemoRequestsPage />
              </ProtectedRoute>
            }
          />
          <Route path="/dashboard/crm" element={<Navigate to="/dashboard/demo-requests" replace />} />

          <Route
            path="/dashboard/recordings"
            element={
              <ProtectedRoute allowedRoles={['admin', 'sub_admin']} requiredPermission="recordings">
                <AdminRecordingsPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/admin/batches"
            element={
              <ProtectedRoute allowedRoles={['admin', 'sub_admin', 'channel_partner']} requiredPermission="batches">
                <AdminBatchesPage />
              </ProtectedRoute>
            }
          />
          <Route path="/dashboard/batches" element={<Navigate to="/admin/batches" replace />} />

          <Route
            path="/admin/batches/:id"
            element={
              <ProtectedRoute allowedRoles={['admin', 'sub_admin', 'channel_partner']} requiredPermission="batches">
                <AdminBatchDetailsPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/my-payments"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <StudentPaymentsPage />
              </ProtectedRoute>
            }
          />

          <Route path="/dashboard/certificates" element={<Navigate to="/dashboard/progress-path?tab=certificates" replace />} />

          <Route
            path="/dashboard/courses"
            element={
              <ProtectedRoute>
                <CoursesPageRouter />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/classes"
            element={
              <ProtectedRoute allowedRoles={['student', 'teacher']}>
                <LiveClassPageRouter />
              </ProtectedRoute>
            }
          />

          <Route path="/dashboard/assignments" element={<ProtectedRoute allowedRoles={['student', 'teacher']}><AssignmentsPageRouter /></ProtectedRoute>} />

          <Route
            path="/dashboard/doubts"
            element={
              <ProtectedRoute>
                <DoubtsPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/classes/:classId/chat"
            element={<Navigate to="/dashboard/classes" replace />}
          />

          <Route
            path="/dashboard/courses/:courseId/chat"
            element={<Navigate to="/dashboard/courses" replace />}
          />

          <Route
            path="/dashboard/chat"
            element={
              <ProtectedRoute allowedRoles={['student', 'teacher', 'admin', 'sub_admin', 'channel_partner']}>
                <BatchChatPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/chat/:key"
            element={
              <ProtectedRoute allowedRoles={['student', 'teacher', 'admin', 'sub_admin', 'channel_partner']}>
                <BatchChatPage />
              </ProtectedRoute>
            }
          />

          {/* Legacy chat links: resolve the numeric batch id to its opaque key
              server-side, then land on /dashboard/chat/:key. Both the documented
              old path and the dashboard's existing /batches/:id/chat links work. */}
          <Route
            path="/dashboard/batch-chat/:batchId"
            element={
              <ProtectedRoute allowedRoles={['student', 'teacher', 'admin', 'sub_admin', 'channel_partner']}>
                <BatchChatRedirect />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/batches/:batchId/chat"
            element={
              <ProtectedRoute allowedRoles={['student', 'teacher', 'admin', 'sub_admin', 'channel_partner']}>
                <BatchChatRedirect />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/courses/:courseId/h5p"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <StudentH5PContent />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/h5p"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <StudentH5PContent />
              </ProtectedRoute>
            }
          />

          <Route path="/dashboard/h5p/manage" element={<Navigate to="/dashboard/assignments?tab=h5p" replace />} />

          <Route
            path="/dashboard/courses/:courseId/h5p/manage"
            element={
              <ProtectedRoute allowedRoles={['teacher', 'admin']}>
                <TeacherH5PManagement />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/batches/:batchId/materials"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <StudentStudyMaterials />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/study-materials"
            element={
              <ProtectedRoute allowedRoles={['student']}>
                <StudentStudyMaterialsRedirect />
              </ProtectedRoute>
            }
          />

          <Route path="/dashboard/study-materials/manage" element={<Navigate to="/dashboard/assignments?tab=materials" replace />} />

          <Route
            path="/dashboard/batches/:batchId/materials/manage"
            element={
              <ProtectedRoute allowedRoles={['teacher', 'admin']}>
                <TeacherStudyMaterials />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/demo-batches"
            element={
              <ProtectedRoute allowedRoles={['teacher']}>
                <TeacherDemoBatchesPage />
              </ProtectedRoute>
            }
          />

          <Route path="/dashboard/tests" element={<ProtectedRoute allowedRoles={['student']}><StudentAssessmentsHub /></ProtectedRoute>} />

          <Route
            path="/dashboard/assessments"
            element={
              <ProtectedRoute allowedRoles={['teacher', 'admin', 'sub_admin']}>
                <TeacherAssessmentsPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/report-cards"
            element={
              <ProtectedRoute allowedRoles={['teacher', 'admin', 'sub_admin']}>
                <ReportCardsPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/ui-kit"
            element={
              <ProtectedRoute>
                <UiKitPage />
              </ProtectedRoute>
            }
          />

          <Route
            path="/dashboard/ui-kit"
            element={
              <ProtectedRoute>
                <UiKitPage />
              </ProtectedRoute>
            }
          />

          {/* ── Roadmap routes (feat/platform-roadmap-all) ───────────────────────────
              DoubtsPage intentionally NOT re-added: /dashboard/doubts already wired above.
              PayrollPage uses /dashboard/payroll-runs: /dashboard/payroll is taken by
              AdminPayrollPage (timesheets); PayrollPage is class-count payroll. */}
          <Route path="/dashboard/manage-subscription" element={<ProtectedRoute allowedRoles={['student']}><ManageSubscriptionPage /></ProtectedRoute>} />
          <Route path="/dashboard/invoices" element={<Navigate to="/dashboard/finance?tab=invoices" replace />} />
          <Route path="/dashboard/visa" element={<ProtectedRoute allowedRoles={['student', 'admin', 'sub_admin']}><VisaTrackingPage /></ProtectedRoute>} />
          <Route path="/dashboard/proctor" element={<ProtectedRoute allowedRoles={['teacher', 'admin', 'sub_admin', 'student']}><ProctorDashboardPage /></ProtectedRoute>} />
          <Route path="/dashboard/exam-simulator" element={<Navigate to="/dashboard/tests?tab=simulator" replace />} />
          <Route path="/dashboard/payroll-runs" element={<Navigate to="/dashboard/finance?tab=payroll" replace />} />
          <Route path="/dashboard/scheduling-board" element={<ProtectedRoute allowedRoles={['admin', 'sub_admin', 'teacher', 'student']}><SchedulingBoardPage /></ProtectedRoute>} />
          <Route path="/dashboard/communication-studio" element={<ProtectedRoute allowedRoles={['admin', 'sub_admin']}><CommunicationStudioPage /></ProtectedRoute>} />
          <Route path="/dashboard/comms" element={<Navigate to="/dashboard/communication-studio" replace />} />
          <Route path="/dashboard/gamification" element={<Navigate to="/dashboard/progress-path?tab=gamification" replace />} />
          <Route path="/dashboard/community" element={<ProtectedRoute allowedRoles={['student', 'teacher', 'admin', 'sub_admin']}><CommunityPage /></ProtectedRoute>} />
          <Route path="/dashboard/progress-path" element={<ProtectedRoute allowedRoles={['student']}><StudentProgressHub /></ProtectedRoute>} />
          <Route path="/dashboard/pronunciation" element={<Navigate to="/dashboard/progress-path?tab=pronunciation" replace />} />
          <Route path="/dashboard/ncrf" element={<ProtectedRoute allowedRoles={['student', 'teacher', 'admin', 'sub_admin']}><NcrfPage /></ProtectedRoute>} />
          {/* `courses` here matches the Video DRM link in DashboardLayout. */}
          <Route path="/dashboard/drm" element={<ProtectedRoute allowedRoles={['admin', 'sub_admin', 'teacher', 'student']} requiredPermission="courses"><DrmPoliciesPage /></ProtectedRoute>} />
          <Route path="/dashboard/whatsapp-sender" element={<ProtectedRoute allowedRoles={['admin', 'sub_admin']}><WhatsAppSenderPage /></ProtectedRoute>} />

          <Route path="/logout" element={<LogoutHandler />} />

          {/* Catch-all: signed-in users get a real in-app 404 instead of being
              dumped onto the public marketing site (see NotFoundRoute). */}
          <Route path="*" element={<NotFoundRoute />} />
        </Routes>
        </Suspense>
      </ConfirmProvider>
    </BrowserRouter>
  );
}

export default App;
