/**
 * FALLBACK_CATALOGUE — a local copy of the manager (sub_admin) permission
 * catalogue, shaped byte-for-byte like the payload served by
 * `GET /api/admin/permission-catalogue`.
 *
 * THE SERVER IS AUTHORITATIVE. This file is the fallback the UI renders when
 * that endpoint is unreachable (offline box, backend mid-restart, an older
 * image that predates the route). `usePermissionCatalogue` prefers the server
 * copy whenever it responds and exposes `fromServer` so a dialog can say so.
 *
 * WHY A COPY EXISTS AT ALL
 * The repository previously carried two hand-maintained module lists inside
 * `AdminUsersPage.jsx` (a 7-entry boolean grid and a 5-entry read/write
 * dialog) while the sidebar gated `payroll` and `settings`, which the old
 * backend catalogue did not know. They drifted silently: a manager granted
 * everything in the dialog was still refused by the nav, and modules the
 * backend enforced had no checkbox to grant them. That bug class is the reason
 * `backend/src/permissions/catalogue.js` became the single source of truth and
 * the reason the endpoint exists.
 *
 * So: edit this ONLY to mirror the backend, and prefer adding the endpoint
 * over editing it. If the two disagree, the server wins and this file is a bug.
 *
 * Levels are 'none' | 'read' | 'write'. `toggle: 'single'` means one
 * Access / No Access switch whose value is stored as { read: true, write: true }.
 * `sensitive` marks a module whose grant is a deliberate act (money, security,
 * institute settings, AI spend).
 */

const MODULES = [
  // ── Academics ──────────────────────────────────────────────────────────────
  {
    key: 'users',
    label: 'People directory',
    description: 'Students, teachers and managers: add, edit, reset passwords, photos.',
    group: 'Academics',
    defaultLevels: { read: true, write: false },
  },
  {
    key: 'batches',
    label: 'Batches & timetable',
    description: 'Create cohorts, assign teachers and students, set the weekly timetable and generate classes.',
    group: 'Academics',
    defaultLevels: { read: true, write: false },
  },
  {
    key: 'courses',
    label: 'Courses & curriculum',
    description: 'Courses, sub-courses, syllabus structure and the content attached to them.',
    group: 'Academics',
    defaultLevels: { read: true, write: false },
  },
  {
    key: 'assessments',
    label: 'Tests & question bank',
    description: 'Author papers, curate the shared question bank, bulk-import questions, run item analysis and publish marks.',
    group: 'Academics',
    defaultLevels: { read: true, write: false },
  },
  {
    key: 'assignments',
    label: 'Assignments & study material',
    description: 'Set and grade assignments, upload study material and H5P activities.',
    group: 'Academics',
    defaultLevels: { read: true, write: false },
  },
  {
    key: 'attendance',
    label: 'Attendance',
    description: 'Attendance register, roll call and QR-based classroom check-in.',
    group: 'Academics',
    defaultLevels: { read: true, write: true },
  },

  // ── Results ────────────────────────────────────────────────────────────────
  {
    key: 'report_cards',
    label: 'Report cards & mark sheets',
    description: 'Build mark sheets, set the grading policy (weights and grade bands) and record score overrides.',
    group: 'Results',
    defaultLevels: { read: true, write: false },
  },
  {
    key: 'certificates',
    label: 'Certificates',
    description: 'Issue certificates and the verification codes printed on them.',
    group: 'Results',
    defaultLevels: { read: true, write: false },
  },
  {
    key: 'integrity',
    label: 'Exam integrity review',
    description: 'See proctoring signals and clear or flag a suspicious attempt. Sensitive: this is an accusation about a student.',
    group: 'Results',
    defaultLevels: { read: false, write: false },
    sensitive: true,
  },

  // ── Teaching ───────────────────────────────────────────────────────────────
  {
    key: 'live_classes',
    label: 'Live classes',
    description: 'Schedule sessions, start and end classes, and run the classroom.',
    group: 'Teaching',
    defaultLevels: { read: true, write: false },
  },
  {
    key: 'recordings',
    label: 'Class recordings',
    description: 'Watch, publish and delete recorded sessions.',
    group: 'Teaching',
    defaultLevels: { read: true, write: false },
  },

  // ── Communication ──────────────────────────────────────────────────────────
  {
    key: 'chats',
    label: 'Cohort chats',
    description: 'Post and moderate cohort group chats, including as staff.',
    group: 'Communication',
    defaultLevels: { read: true, write: false },
  },
  {
    key: 'doubts',
    label: 'Doubt board',
    description: 'Answer student doubts and see the institute-wide backlog of unanswered questions.',
    group: 'Communication',
    defaultLevels: { read: true, write: true },
  },
  {
    key: 'announcements',
    label: 'Announcements',
    description: 'Broadcast notices to the institute or to a single cohort, and pin them.',
    group: 'Communication',
    defaultLevels: { read: true, write: false },
    // A single Access / No Access switch rather than a read-write pair.
    toggle: 'single',
  },

  // ── Money ──────────────────────────────────────────────────────────────────
  {
    key: 'payments',
    label: 'Payments & fees',
    description: 'Collect fees, record payments, refunds, dues, instalments, receipts and payment links.',
    group: 'Money',
    defaultLevels: { read: false, write: false },
    sensitive: true,
  },
  {
    key: 'revenue',
    label: 'Revenue & financial reporting',
    description: 'Revenue dashboards, ageing buckets, gateway fees, GST breakdowns and exports.',
    group: 'Money',
    defaultLevels: { read: false, write: false },
    sensitive: true,
  },
  {
    key: 'payroll',
    label: 'Faculty payroll',
    description: 'Salary structure, payslips and disbursement for teaching staff.',
    group: 'Money',
    defaultLevels: { read: false, write: false },
    sensitive: true,
  },

  // ── Growth ─────────────────────────────────────────────────────────────────
  {
    key: 'demo_requests',
    label: 'Demo enquiries',
    description: 'The lead pipeline: trial requests, follow-ups, conversions and rejections.',
    group: 'Growth',
    defaultLevels: { read: true, write: true },
  },
  {
    key: 'marketing',
    label: 'Marketing & channel partners',
    description: 'Campaigns, coupon codes, referral and partner reporting.',
    group: 'Growth',
    defaultLevels: { read: false, write: false },
  },

  // ── Security ───────────────────────────────────────────────────────────────
  {
    key: 'device_security',
    label: 'Device & IP security',
    description: 'See enrolled devices, retire one, reset a student, and manage IP locks. Signing students out is disruptive, so write access is deliberate.',
    group: 'Security',
    defaultLevels: { read: true, write: false },
    sensitive: true,
  },

  // ── Administration ─────────────────────────────────────────────────────────
  {
    key: 'settings',
    label: 'Institute settings',
    description: 'Branding, invoicing details, GSTIN, notification templates and the platform kill switches.',
    group: 'Administration',
    defaultLevels: { read: false, write: false },
    sensitive: true,
  },
  {
    key: 'ai',
    label: 'AI controls',
    description: 'LLM provider settings, token spend caps, question generation and risk briefings.',
    group: 'Administration',
    defaultLevels: { read: false, write: false },
    sensitive: true,
  },
  {
    key: 'reports',
    label: 'Analytics & insights',
    description: 'Institute-wide dashboards, learning analytics and exception queues.',
    group: 'Administration',
    defaultLevels: { read: true, write: false },
  },
];

const GROUPS = ['Academics', 'Results', 'Teaching', 'Communication', 'Money', 'Growth', 'Security', 'Administration'];

export const FALLBACK_CATALOGUE = {
  levels: ['none', 'read', 'write'],
  groups: GROUPS.map((name) => ({
    name,
    modules: MODULES.filter((m) => m.group === name).map((m) => ({
      key: m.key,
      label: m.label,
      description: m.description,
      toggle: m.toggle || 'pair',
      sensitive: Boolean(m.sensitive),
      defaultLevels: m.defaultLevels,
    })),
  })),
  keys: MODULES.map((m) => m.key),
};

export default FALLBACK_CATALOGUE;
