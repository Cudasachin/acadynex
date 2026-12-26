/**
 * catalogue.js — the one definition of what a manager (sub_admin) may be granted.
 *
 * WHY THIS FILE EXISTS
 * There were two hand-maintained lists of modules in the frontend and seven
 * keys recognised by the backend, and they had already drifted: the sidebar
 * gated `payroll` and `settings`, neither of which the backend knew, so a
 * manager granted "everything" in the permissions dialog was still refused by
 * the nav and by any route that later adopted those keys. Adding a feature
 * meant remembering to edit three places, and two of them were silent.
 *
 * This is now the single source of truth. The API serves it at
 * `GET /api/admin/permission-catalogue`, the permissions dialog renders it,
 * and the sidebar looks its keys up from the same list. A module that is not
 * here cannot be granted, which makes the omission loud rather than quiet.
 *
 * Levels are 'none' | 'read' | 'write'. `defaultLevels` is what a newly created
 * manager gets when an admin checks nothing: conservative everywhere, and
 * explicitly nothing for money, security and settings.
 */

'use strict';

const MODULES = [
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
  },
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
  {
    key: 'device_security',
    label: 'Device & IP security',
    description: 'See enrolled devices, retire one, reset a student, and manage IP locks. Signing students out is disruptive, so write access is deliberate.',
    group: 'Security',
    defaultLevels: { read: true, write: false },
    sensitive: true,
  },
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

const byKey = new Map(MODULES.map((m) => [m.key, m]));

function isKnownModule(key) {
  return byKey.has(String(key));
}

/**
 * The payload served to the UI. Grouped so the dialog can render sections
 * without inventing its own ordering, and with the defaults included so the
 * "grant nothing" state is defined in one place rather than per form.
 */
function toPublicCatalogue() {
  return {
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
}

/**
 * Normalise a stored permissions object against the catalogue.
 *
 * Two jobs. First, an entry for a module that no longer exists is dropped, so
 * the UI cannot offer a permission that nothing enforces. Second, a module the
 * catalogue knows but the account never had gets an explicit none — which is
 * what makes a newly added feature default to DENIED for existing managers
 * instead of accidentally open.
 */
function normalisePermissions(permissions) {
  const out = {};
  if (permissions && typeof permissions === 'object') {
    if (permissions.all === true) return { ...permissions };
    for (const [key, value] of Object.entries(permissions)) {
      if (!isKnownModule(key)) continue;
      if (value === true) out[key] = { read: true, write: true };
      else if (value === false || value === null || value === undefined) out[key] = { read: false, write: false };
      else if (typeof value === 'object') {
        out[key] = { read: Boolean(value.read), write: Boolean(value.write) };
      }
    }
  }
  for (const module of MODULES) {
    if (!out[module.key]) out[module.key] = { read: false, write: false };
  }
  return out;
}

/** What a brand new manager account starts with. */
function defaultPermissions() {
  const out = {};
  for (const module of MODULES) {
    out[module.key] = {
      read: Boolean(module.defaultLevels && module.defaultLevels.read),
      write: Boolean(module.defaultLevels && module.defaultLevels.write),
    };
  }
  return out;
}

module.exports = {
  MODULES,
  GROUPS,
  byKey,
  isKnownModule,
  toPublicCatalogue,
  normalisePermissions,
  defaultPermissions,
};
