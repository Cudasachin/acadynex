'use strict';
/**
 * capture_screens_4k.js — the Acadynex 4K screen-capture suite.
 *
 * Captures the live product at 1920x1200 CSS x DSF 2 = 3840x2400 physical,
 * in light theme (plus a dark set), with filenames that say what the screen is:
 *
 *   acadynex-<role>-<feature>-<state>-<theme>-3840x2400.png
 *
 * Files land in Brand_design/motion_graphics_assets/08_screen_captures_hidpi
 * (editable deliverable) and are mirrored to the web tree. The manifest and
 * catalog merge across runs, so a partial run never erases earlier entries.
 *
 * Run all:       node scripts/capture_screens_4k.js
 * One group:     node scripts/capture_screens_4k.js --only=public
 * Local target:  CAPTURE_BASE_URL=http://localhost:8080 node scripts/capture_screens_4k.js
 */
const puppeteer = require('puppeteer-core');
const path = require('path');
const fs = require('fs');

const BASE_URL = (process.env.CAPTURE_BASE_URL || 'https://acadynex.vita-m.com').replace(/\/+$/, '');
const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const PASSWORD = process.env.CAPTURE_PASSWORD || 'Acadynex@2026!';

const BD_ROOT = path.join(__dirname, '../Brand_design/motion_graphics_assets/08_screen_captures_hidpi');
const PUB_ROOT = path.join(__dirname, '../frontend/public/motion_graphics_assets/08_screen_captures_hidpi');
const IMAGES = path.join(__dirname, '../frontend/public/images');

const GROUPS = {
  public: '01_public_and_auth',
  admin: '02_admin_console',
  teacher: '03_teacher_portal',
  student: '04_student_portal',
  states: '05_specialized_states_and_modals',
  dark: '06_dark_theme',
  classroom: '07_live_classroom',
};

const onlyArg = process.argv.find((a) => a.startsWith('--only='));
const ONLY = onlyArg ? new Set(onlyArg.slice(7).split(',').map((s) => s.trim())) : null;
const shouldRun = (group) => !ONLY || ONLY.has(group);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log(...args);

for (const dir of Object.values(GROUPS)) {
  fs.mkdirSync(path.join(BD_ROOT, dir), { recursive: true });
  fs.mkdirSync(path.join(PUB_ROOT, dir), { recursive: true });
}

let page;
let currentTheme = 'light';
const entries = [];

async function applyTheme(theme = currentTheme) {
  currentTheme = theme;
  await page.evaluate((value) => {
    try { localStorage.setItem('acadynex_theme', value); } catch (e) {}
    document.documentElement.classList.toggle('dark', value === 'dark');
    document.documentElement.style.colorScheme = value;
  }, theme).catch(() => {});
  await delay(220);
}

async function stashTheme(theme = currentTheme) {
  // The zustand store reads localStorage at module init. Setting it on the
  // page we are LEAVING makes the next full load hydrate the same theme, so
  // the logo variant and the forced CSS class can never disagree.
  await page.evaluate((value) => {
    try { localStorage.setItem('acadynex_theme', value); } catch (e) {}
  }, theme).catch(() => {});
}

async function go(route, { wait = 2300 } = {}) {
  await stashTheme();
  try {
    await page.goto(`${BASE_URL}${route}`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (err) {
    log(`  ! navigation slow: ${route} — ${err.message}`);
  }
  await page.evaluate(() => document.fonts?.ready).catch(() => {});
  await applyTheme();
  await delay(wait);
}

async function clearSession() {
  const client = await page.target().createCDPSession();
  await client.send('Network.clearBrowserCookies').catch(() => {});
  await client.send('Storage.clearDataForOrigin', { origin: BASE_URL, storageTypes: 'all' }).catch(() => {});
}

async function login(email) {
  log(`  key: ${email}`);
  await clearSession();
  await stashTheme();
  await page.goto(`${BASE_URL}/login`, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await page.waitForSelector('input[type="email"]', { timeout: 15000 });
  await page.click('input[type="email"]', { clickCount: 3 });
  await page.keyboard.press('Backspace');
  await page.type('input[type="email"]', email, { delay: 8 });
  await page.click('input[type="password"]', { clickCount: 3 });
  await page.keyboard.press('Backspace');
  await page.type('input[type="password"]', PASSWORD, { delay: 8 });
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {}),
    page.click('button[type="submit"]'),
  ]);
  await delay(2600);
  log(`  -> ${page.url()}`);
}

async function freezeTour() {
  // The tour auto-advances every 4.2s; a still must show one slide, not a
  // cross-fade of two. Pin the first slide before the hero shot.
  await page.evaluate(() => {
    const slides = [...document.querySelectorAll('img[src*="/images/tour/"]')];
    slides.forEach((img, index) => {
      img.style.transition = 'none';
      img.style.opacity = index === 0 ? '1' : '0';
      img.style.transform = 'none';
    });
  }).catch(() => {});
}

async function clickText(text) {
  const clicked = await page.evaluate((needle) => {
    const re = new RegExp(needle, 'i');
    const nodes = [...document.querySelectorAll('button, a, [role="tab"], [role="button"], [role="menuitem"]')];
    const el = nodes.find((node) => re.test((node.innerText || '').trim()));
    if (!el) return false;
    el.scrollIntoView({ block: 'center' });
    el.click();
    return true;
  }, text).catch(() => false);
  if (clicked) await delay(1300);
  return clicked;
}

async function shot(group, name, purpose, { scrollTo = null, wait = 900, theme = currentTheme } = {}) {
  if (scrollTo) {
    await page.evaluate((id) => document.getElementById(id)?.scrollIntoView({ behavior: 'instant', block: 'start' }), scrollTo).catch(() => {});
    await delay(750);
  }
  await applyTheme(theme);
  await delay(wait);
  const dir = path.join(BD_ROOT, GROUPS[group]);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  await page.screenshot({ path: file, type: 'png' });
  entries.push({
    group: GROUPS[group],
    name,
    purpose,
    theme,
    width: 3840,
    height: 2400,
    capturedFrom: BASE_URL,
  });
  const kb = (fs.statSync(file).size / 1024).toFixed(0);
  log(`  [${group}] ${name} (${kb} KB)`);
}

// ─── Public ─────────────────────────────────────────────────────────────────
async function captureLanding(theme) {
  log(`\n== landing (${theme}) ==`);
  currentTheme = theme;
  await clearSession();
  await stashTheme(theme);
  await applyTheme(theme);
  await go('/', { wait: 3600 });
  await freezeTour();

  const name = (slug) => `acadynex-public-landing-${slug}-${theme}-3840x2400.png`;
  const opts = (extra = {}) => ({ theme, ...extra });

  await shot('public', name('hero-platform-tour'),
    'Landing hero: three-line promise, proof chips and the five-view product preview.', opts());
  await shot('public', name('learning-spheres'),
    'Landing domain index and learning spheres.', opts({ scrollTo: 'domains' }));
  await shot('public', name('capabilities-grid'),
    'Landing capability matrix: classroom, H5P, device security, fee ledger.', opts({ scrollTo: 'features', wait: 700 }));
  await shot('public', name('programs-pricing'),
    'Landing programs directory and filters.', opts({ scrollTo: 'programs', wait: 700 }));
  await shot('public', name('trust-benefits'),
    'Landing cross-platform adoption section.', opts({ scrollTo: 'benefits', wait: 700 }));
  await shot('public', name('proof-band'),
    'Landing proof band: participants, spheres, per-seat fees, platform count.', opts({ scrollTo: 'proof', wait: 900 }));
  await shot('public', name('launch-sequence'),
    'Landing launch timeline: provision, enrol, teach.', opts({ scrollTo: 'launch', wait: 700 }));
  await shot('public', name('faq'),
    'Landing FAQ: hosting, migration, classrooms, fees, branding.', opts({ scrollTo: 'faq', wait: 700 }));
  await shot('public', name('final-cta'),
    'Landing final CTA: walkthrough or email.', opts({ scrollTo: 'start', wait: 700 }));
}

async function runPublic() {
  log('\n== public ==');
  await captureLanding('light');
  await go('/login', { wait: 2000 });
  await shot('public', 'acadynex-public-login-branded-authentication-light-3840x2400.png',
    'Branded sign-in surface with the light lockup.', { wait: 600 });
  await go('/verify/ACAD-CERT-2026-NEET-01', { wait: 2800 });
  await shot('public', 'acadynex-public-certificate-verification-valid-light-3840x2400.png',
    'Public certificate verification page in the verified state.');
}

// ─── Admin ──────────────────────────────────────────────────────────────────
async function runAdmin() {
  log('\n== admin ==');
  currentTheme = 'light';
  await login('admin@acadynex.com');
  await go('/dashboard', { wait: 3000 });
  await shot('admin', 'acadynex-admin-operations-hub-kpi-overview-light-3840x2400.png',
    'Admin operations hub: institute KPIs, announcements and quick actions.');

  await go('/dashboard/users', { wait: 2600 });
  await shot('admin', 'acadynex-admin-user-directory-roster-light-3840x2400.png',
    'Multi-role user directory with status and fee chips.');
  try {
    await page.click('table tbody tr:first-child');
    await delay(1200);
    await shot('admin', 'acadynex-admin-user-profile-360-drawer-light-3840x2400.png',
      'User 360 drawer: role, devices, enrolments and permissions.');
    await page.keyboard.press('Escape');
    await delay(500);
  } catch (e) { log('  ! user drawer unavailable'); }

  await go('/admin/batches', { wait: 2600 });
  await shot('admin', 'acadynex-admin-cohort-batches-directory-light-3840x2400.png',
    'Cohort directory with faculty, strength and progress.');
  await go('/admin/batches/1', { wait: 2800 });
  await shot('admin', 'acadynex-admin-batch-overview-milestones-light-3840x2400.png',
    'Cohort overview: milestone tracker and schedule.');
  for (const [tab, name, purpose] of [
    ['Timetable', 'acadynex-admin-batch-timetable-weekly-grid-light-3840x2400.png', 'Weekly cohort timetable grid.'],
    ['Attendance', 'acadynex-admin-batch-attendance-register-light-3840x2400.png', 'Cohort attendance register and heatmap.'],
    ['Students', 'acadynex-admin-batch-students-fee-status-light-3840x2400.png', 'Enrolled students with fee status.'],
    ['Doubt', 'acadynex-admin-batch-doubt-board-resolved-light-3840x2400.png', 'Cohort doubt board with verified answers.'],
    ['Recording', 'acadynex-admin-batch-recordings-analytics-light-3840x2400.png', 'Cohort recordings and analytics tab.'],
  ]) {
    if (await clickText(tab)) await shot('admin', name, purpose, { wait: 700 });
  }

  await go('/dashboard/courses', { wait: 2600 });
  await shot('admin', 'acadynex-admin-course-catalog-pricing-light-3840x2400.png',
    'Course catalog with modules and pricing.');

  await go('/dashboard/payments', { wait: 2800 });
  await shot('admin', 'acadynex-admin-payments-ledger-collections-light-3840x2400.png',
    'Payments ledger: collections, receipts and dues.');
  await go('/dashboard/money', { wait: 2800 });
  await shot('admin', 'acadynex-admin-revenue-mrr-dunning-light-3840x2400.png',
    'Revenue, MRR and dunning analytics.');
  await go('/dashboard/payroll', { wait: 2600 });
  await shot('admin', 'acadynex-admin-faculty-payroll-ledger-light-3840x2400.png',
    'Faculty payroll timesheets and vouchers.');
  await go('/dashboard/payroll-runs', { wait: 2600 });
  await shot('admin', 'acadynex-admin-payroll-runs-rate-card-light-3840x2400.png',
    'Class-count payroll runs and rate cards.');
  await go('/dashboard/device-locks', { wait: 2600 });
  await shot('admin', 'acadynex-admin-device-locks-hardware-sentry-light-3840x2400.png',
    'Device lock console: hardware fingerprints and releases.');
  await go('/dashboard/recordings', { wait: 2600 });
  await shot('admin', 'acadynex-admin-cloud-recordings-library-light-3840x2400.png',
    'Cloud recordings library and storage usage.');
  await go('/dashboard/demo-requests', { wait: 2600 });
  await shot('admin', 'acadynex-admin-demo-requests-pipeline-light-3840x2400.png',
    'Demo request CRM pipeline.');
  await go('/dashboard/report-cards', { wait: 2600 });
  await shot('admin', 'acadynex-admin-report-card-templates-light-3840x2400.png',
    'Report card template editor.');
  await go('/dashboard/ai', { wait: 2600 });
  await shot('admin', 'acadynex-admin-ai-copilot-controls-light-3840x2400.png',
    'AI copilot controls and transcription settings.');
  await go('/dashboard/analytics', { wait: 2600 });
  await shot('admin', 'acadynex-admin-institute-analytics-pulse-light-3840x2400.png',
    'Institute analytics: learning and revenue pulse.');
  await go('/dashboard/crm', { wait: 2600 });
  await shot('admin', 'acadynex-admin-crm-funnel-health-light-3840x2400.png',
    'CRM funnel health overview.');
  await go('/dashboard/leads', { wait: 2600 });
  await shot('admin', 'acadynex-admin-lead-workbench-light-3840x2400.png',
    'Lead workbench with counselors and stages.');
  await go('/dashboard/affiliates', { wait: 2600 });
  await shot('admin', 'acadynex-admin-affiliates-conversions-payouts-light-3840x2400.png',
    'Affiliate conversions and payout ledger.');
  await go('/dashboard/corporate', { wait: 2600 });
  await shot('admin', 'acadynex-admin-corporate-clients-overview-light-3840x2400.png',
    'Corporate client accounts overview.');
  await go('/dashboard/branches', { wait: 2600 });
  await shot('admin', 'acadynex-admin-branch-network-light-3840x2400.png',
    'Multi-campus branch network.');
  await go('/dashboard/scheduling-board', { wait: 2600 });
  await shot('admin', 'acadynex-admin-scheduling-board-week-light-3840x2400.png',
    'Weekly room and faculty scheduling board.');
  await go('/dashboard/communication-studio', { wait: 2600 });
  await shot('admin', 'acadynex-admin-communication-studio-templates-light-3840x2400.png',
    'Communication studio templates and campaigns.');
  await go('/dashboard/parent', { wait: 2600 });
  await shot('admin', 'acadynex-admin-parent-portal-children-light-3840x2400.png',
    'Parent portal: children overview.');
  await go('/dashboard/parent/payments', { wait: 2600 });
  await shot('admin', 'acadynex-admin-parent-payments-approvals-light-3840x2400.png',
    'Parent payment approvals workflow.');
}

// ─── Teacher ────────────────────────────────────────────────────────────────
async function runTeacher() {
  log('\n== teacher ==');
  currentTheme = 'light';
  await login('physics.faculty@acadynex.com');
  await go('/dashboard', { wait: 2900 });
  await shot('teacher', 'acadynex-teacher-instructor-studio-overview-light-3840x2400.png',
    'Teacher studio overview with teaching KPIs.');
  await go('/dashboard/classes', { wait: 2800 });
  await shot('teacher', 'acadynex-teacher-live-classroom-launchpad-light-3840x2400.png',
    'Live classroom launchpad and weekly timetable.');
  await go('/dashboard/my-students', { wait: 2600 });
  await shot('teacher', 'acadynex-teacher-my-students-progress-light-3840x2400.png',
    'Teacher student roster with progress.');
  await go('/dashboard/assessments', { wait: 2800 });
  await shot('teacher', 'acadynex-teacher-assessment-papers-light-3840x2400.png',
    'Assessment papers and attempts.');
  if (await clickText('Question Bank')) {
    await shot('teacher', 'acadynex-teacher-question-bank-authoring-light-3840x2400.png',
      'Question bank authoring with difficulty and tags.');
  }
  if (await clickText('Item Analysis|Analysis')) {
    await shot('teacher', 'acadynex-teacher-item-analysis-psychometrics-light-3840x2400.png',
      'Psychometric item analysis (p-value, discrimination).');
  }
  await go('/dashboard/h5p/manage', { wait: 2800 });
  await shot('teacher', 'acadynex-teacher-h5p-courseware-manager-light-3840x2400.png',
    'H5P courseware manager.');
  await go('/dashboard/study-materials/manage', { wait: 2600 });
  await shot('teacher', 'acadynex-teacher-study-materials-library-light-3840x2400.png',
    'Study materials library and uploads.');
  await go('/dashboard/assignments', { wait: 2600 });
  await shot('teacher', 'acadynex-teacher-assignment-evaluation-light-3840x2400.png',
    'Assignment submissions and grading.');
  await go('/dashboard/attendance-qr', { wait: 2600 });
  await clickText('Generate');
  await shot('teacher', 'acadynex-teacher-attendance-qr-code-light-3840x2400.png',
    'Attendance QR code for classroom check-in.');
  await go('/dashboard/chat', { wait: 2600 });
  await shot('teacher', 'acadynex-teacher-cohort-chat-light-3840x2400.png',
    'Cohort chat and discussions.');
  await go('/dashboard/doubts', { wait: 2600 });
  await shot('teacher', 'acadynex-teacher-doubt-resolution-board-light-3840x2400.png',
    'Doubt resolution queue.');
}

// ─── Student ────────────────────────────────────────────────────────────────
async function runStudent() {
  log('\n== student ==');
  currentTheme = 'light';
  await login('aarav.sharma@student.acadynex.com');
  await go('/dashboard', { wait: 3000 });
  await shot('student', 'acadynex-student-learning-hub-overview-light-3840x2400.png',
    'Student learning hub: classes, progress and fees.');
  if (await clickText('ID Card')) {
    await shot('student', 'acadynex-student-digital-id-card-light-3840x2400.png',
      'Student digital ID card modal.');
    await page.keyboard.press('Escape');
    await delay(500);
  }
  await go('/dashboard/courses', { wait: 2600 });
  await shot('student', 'acadynex-student-enrolled-courses-roadmap-light-3840x2400.png',
    'Enrolled courses and learning roadmap.');
  await go('/dashboard/classes', { wait: 2600 });
  await shot('student', 'acadynex-student-live-classes-join-light-3840x2400.png',
    'Student live classes and join surface.');
  await go('/dashboard/tests', { wait: 2600 });
  await shot('student', 'acadynex-student-cbt-mock-exams-light-3840x2400.png',
    'CBT mock exam catalog.');
  await go('/dashboard/tests?view=run&assessment=1', { wait: 3600 });
  await shot('student', 'acadynex-student-cbt-exam-runner-light-3840x2400.png',
    'CBT exam runner: question palette and timer.');
  await go('/dashboard/h5p?batchId=1', { wait: 2800 });
  await shot('student', 'acadynex-student-h5p-interactive-courseware-light-3840x2400.png',
    'Interactive H5P courseware for the student.');
  await go('/dashboard/batches/1/materials', { wait: 2600 });
  await shot('student', 'acadynex-student-study-materials-dpps-light-3840x2400.png',
    'Study materials and daily practice problems.');
  await go('/dashboard/my-payments', { wait: 2600 });
  await shot('student', 'acadynex-student-tuition-installments-light-3840x2400.png',
    'Tuition installments, receipts and payment history.');
  await go('/dashboard/certificates', { wait: 2600 });
  await shot('student', 'acadynex-student-certificates-verified-light-3840x2400.png',
    'Verified certificates and credentials.');
  await go('/dashboard/progress-path', { wait: 2600 });
  await shot('student', 'acadynex-student-progress-path-gamification-light-3840x2400.png',
    'Progress path, streaks and XP.');
  await go('/dashboard/doubts', { wait: 2600 });
  await shot('student', 'acadynex-student-doubt-forum-light-3840x2400.png',
    'Student doubt forum with peer answers.');
  await go('/dashboard/chat', { wait: 2600 });
  await shot('student', 'acadynex-student-cohort-chat-light-3840x2400.png',
    'Student cohort chat.');
}

// ─── Specialized states ─────────────────────────────────────────────────────
async function runStates() {
  log('\n== states ==');
  currentTheme = 'light';
  await login('diya.patel@student.acadynex.com');
  await go('/dashboard', { wait: 3000 });
  await shot('states', 'acadynex-student-grace-period-banner-light-3840x2400.png',
    'Student dashboard in the amber grace-period state.');
  await login('rohan.verma@student.acadynex.com');
  await go('/dashboard', { wait: 3000 });
  await shot('states', 'acadynex-student-fee-lockout-gate-light-3840x2400.png',
    'Student dashboard in the overdue fee-lockout state.');
}

// ─── Dark theme ─────────────────────────────────────────────────────────────
async function runDark() {
  log('\n== dark ==');
  currentTheme = 'dark';
  await clearSession();
  await stashTheme('dark');
  await applyTheme('dark');
  await captureLanding('dark');
  await login('admin@acadynex.com');
  await applyTheme('dark');
  await go('/dashboard', { wait: 3000 });
  await shot('dark', 'acadynex-admin-operations-hub-kpi-overview-dark-3840x2400.png',
    'Admin operations hub in the dark theme.', { theme: 'dark' });
  await go('/dashboard/money', { wait: 2800 });
  await shot('dark', 'acadynex-admin-revenue-mrr-dunning-dark-3840x2400.png',
    'Revenue analytics in the dark theme.', { theme: 'dark' });
  await go('/dashboard/device-locks', { wait: 2800 });
  await shot('dark', 'acadynex-admin-device-locks-hardware-sentry-dark-3840x2400.png',
    'Device lock console in the dark theme.', { theme: 'dark' });

  await login('physics.faculty@acadynex.com');
  await applyTheme('dark');
  await go('/dashboard', { wait: 2800 });
  await shot('dark', 'acadynex-teacher-instructor-studio-overview-dark-3840x2400.png',
    'Teacher studio in the dark theme.', { theme: 'dark' });

  await login('aarav.sharma@student.acadynex.com');
  await applyTheme('dark');
  await go('/dashboard', { wait: 3000 });
  await shot('dark', 'acadynex-student-learning-hub-overview-dark-3840x2400.png',
    'Student hub in the dark theme.', { theme: 'dark' });
  await go('/dashboard/tests?view=run&assessment=1', { wait: 3200 });
  await shot('dark', 'acadynex-student-cbt-exam-runner-dark-3840x2400.png',
    'CBT exam runner in the dark theme.', { theme: 'dark' });
  await applyTheme('light');
}

// ─── Classroom (HTTPS production only) ─────────────────────────────────────
async function runClassroom() {
  log('\n== classroom ==');
  currentTheme = 'light';
  if (!BASE_URL.startsWith('https://')) {
    log('  skipped: classroom capture requires HTTPS (camera secure-context).');
    return;
  }
  await login('admin@acadynex.com');
  const joinUrl = await page.evaluate(async () => {
    function token() {
      for (let i = 0; i < localStorage.length; i += 1) {
        const value = localStorage.getItem(localStorage.key(i)) || '';
        const match = value.match(/eyJ[\w-]+\.[\w-]+\.[\w-]+/);
        if (match) return match[0];
      }
      return null;
    }
    const auth = token();
    if (!auth) return null;
    const listRes = await fetch('/api/live-classes', { headers: { Authorization: `Bearer ${auth}` } });
    const list = await listRes.json();
    const classes = Array.isArray(list) ? list : list.classes || list.data || [];
    const live = classes.find((c) => c.status === 'live') || classes[0];
    if (!live) return null;
    const joinRes = await fetch(`/api/live-classes/${live.id}/join`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    if (!joinRes.ok) return null;
    const body = await joinRes.json();
    return body.joinUrl || body.join_url || body.url || null;
  }).catch(() => null);

  if (!joinUrl) { log('  ! could not mint a classroom join URL'); return; }
  const clickInFrames = async (pattern, exclude = null, frameFilter = '/meet') => {
    for (const frame of page.frames()) {
      if (frameFilter && !frame.url().includes(frameFilter)) continue;
      const ok = await frame.evaluate(({ source, excludeSource }) => {
        const re = new RegExp(source, 'i');
        const ex = excludeSource ? new RegExp(excludeSource, 'i') : null;
        const nodes = [...document.querySelectorAll('button, [role="button"], a')];
        const el = nodes.find((node) => {
          const text = `${node.innerText || ''} ${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`.trim();
          return re.test(text) && (!ex || !ex.test(node.innerText || ''));
        });
        if (!el) return false;
        el.click();
        return true;
      }, { source: pattern.source, excludeSource: exclude ? exclude.source : null }).catch(() => false);
      if (ok) return true;
    }
    return false;
  };

  await page.goto(joinUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await delay(7000);
  await shot('classroom', 'acadynex-classroom-session-prejoin-light-3840x2400.png',
    'Live classroom pre-join surface (mic/camera check).', { wait: 800 });

  // Grant fake media, then join as a full participant (not a listener) so the
  // room shows a real tile.
  // Join as a listener: no fake-camera test pattern, and the participant
  // panel plus chat give the frame real product context.
  await clickInFrames(/listener/i);
  await delay(9000);
  await clickInFrames(/chat/i);
  await delay(1800);
  await shot('classroom', 'acadynex-classroom-session-live-room-light-3840x2400.png',
    'Live classroom room: participant avatar, controls, participant panel and chat.', { wait: 1000 });
}

// ─── Manifest / catalog / mirrors ──────────────────────────────────────────
function writeCatalog() {
  const manifestPath = path.join(BD_ROOT, 'manifest.json');
  let manifest = { generatedAt: null, entries: [] };
  if (fs.existsSync(manifestPath)) {
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch (e) {}
  }
  const byKey = new Map((manifest.entries || []).map((e) => [`${e.group}/${e.name}`, e]));
  for (const entry of entries) byKey.set(`${entry.group}/${entry.name}`, entry);
  manifest = { generatedAt: new Date().toISOString(), entries: [...byKey.values()] };

  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  fs.mkdirSync(PUB_ROOT, { recursive: true });
  fs.writeFileSync(path.join(PUB_ROOT, 'manifest.json'), JSON.stringify(manifest, null, 2));

  for (const entry of manifest.entries) {
    const src = path.join(BD_ROOT, entry.group, entry.name);
    const dest = path.join(PUB_ROOT, entry.group, entry.name);
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
    }
  }

  const byGroup = new Map();
  for (const entry of manifest.entries) {
    if (!byGroup.has(entry.group)) byGroup.set(entry.group, []);
    byGroup.get(entry.group).push(entry);
  }

  const labels = {
    '01_public_and_auth': 'Public & Authentication Experience',
    '02_admin_console': 'Admin Operations & Governance Console',
    '03_teacher_portal': 'Teacher Studio & Classroom Operations',
    '04_student_portal': 'Student Learning Hub',
    '05_specialized_states_and_modals': 'Specialized States & Modals',
    '06_dark_theme': 'Dark Theme',
    '07_live_classroom': 'Live Classroom (plugNmeet)',
  };

  let md = `# Acadynex — Master 4K Screen Capture Catalog

> **Editable deliverable**: \`Brand_design/motion_graphics_assets/08_screen_captures_hidpi/\`
> **Web mirror**: \`https://acadynex.vita-m.com/motion_graphics_assets/08_screen_captures_hidpi/\`
> **Resolution**: 3840 × 2400 physical (1920 × 1200 CSS at 2× DSF)
> **Naming**: \`acadynex-<role>-<feature>-<state>-<theme>-3840x2400.png\`
> **Total files**: ${manifest.entries.length}

Each filename states the surface and the state it captures; every row below adds the production purpose and a suggested motion-graphics treatment.

`;

  for (const [group, list] of [...byGroup.entries()].sort()) {
    md += `\n## ${labels[group] || group} (\`${group}\`)\n\n`;
    md += '| File | Purpose | Suggested motion treatment |\n|---|---|---|\n';
    for (const entry of list.sort((a, b) => a.name.localeCompare(b.name))) {
      md += `| \`${entry.name}\` | ${entry.purpose} | Slow push-in on the focal card; stagger metric count-ups; keep chrome static. |\n`;
    }
  }

  md += `\n---\n\n## Rebuilding\n\n\`\`\`bash\n# full suite against production\nnode scripts/capture_screens_4k.js\n\n# one group (merges into the manifest)\nnode scripts/capture_screens_4k.js --only=public\n\n# local stack\nCAPTURE_BASE_URL=http://localhost:8080 node scripts/capture_screens_4k.js --only=admin\n\`\`\`\n`;

  fs.writeFileSync(path.join(BD_ROOT, 'SCREEN_CAPTURES_CATALOG.md'), md);
  fs.writeFileSync(path.join(PUB_ROOT, 'SCREEN_CAPTURES_CATALOG.md'), md);
  log(`\nmanifest: ${manifest.entries.length} entries; catalog written to both trees`);
}

function copyLandingAssets() {
  fs.mkdirSync(path.join(IMAGES, 'tour'), { recursive: true });
  const copy = (group, name, destRel) => {
    const src = path.join(BD_ROOT, group, name);
    if (!fs.existsSync(src)) return false;
    const dest = path.join(IMAGES, destRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    log(`  -> images/${destRel}`);
    return true;
  };

  copy('02_admin_console', 'acadynex-admin-operations-hub-kpi-overview-light-3840x2400.png',
    'acadynex-admin-dashboard-3840x2400.png');
  copy('03_teacher_portal', 'acadynex-teacher-live-classroom-launchpad-light-3840x2400.png',
    'acadynex-teacher-live-classroom-3840x2400.png');
  copy('04_student_portal', 'acadynex-student-h5p-interactive-courseware-light-3840x2400.png',
    'acadynex-interactive-h5p-courseware-3840x2400.png');
  copy('04_student_portal', 'acadynex-student-cbt-exam-runner-light-3840x2400.png',
    'acadynex-cbt-exam-runner-3840x2400.png');

  copy('02_admin_console', 'acadynex-admin-operations-hub-kpi-overview-light-3840x2400.png',
    'tour/acadynex-tour-admin-dashboard.png');
  copy('02_admin_console', 'acadynex-admin-user-directory-roster-light-3840x2400.png',
    'tour/acadynex-tour-user-directory.png');
  copy('02_admin_console', 'acadynex-admin-payments-ledger-collections-light-3840x2400.png',
    'tour/acadynex-tour-payments-ledger.png');
  copy('02_admin_console', 'acadynex-admin-institute-analytics-pulse-light-3840x2400.png',
    'tour/acadynex-tour-institute-analytics.png');
  copy('04_student_portal', 'acadynex-student-learning-hub-overview-light-3840x2400.png',
    'tour/acadynex-tour-student-hub.png');
}

(async () => {
  log(`Capture target: ${BASE_URL}`);
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--force-device-scale-factor=2',
      '--force-color-profile=srgb',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
      // Set CAPTURE_BASE_URL to the Acadynex deployment (default
      // https://acadynex.vita-m.com). Add a --host-resolver-rules argument
      // only if that host is behind a challenge/CDN you need to bypass.
    ],
    defaultViewport: { width: 1920, height: 1200, deviceScaleFactor: 2 },
  });
  page = await browser.newPage();
  page.setDefaultTimeout(25000);
  await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);

  try {
    if (shouldRun('public')) await runPublic();
    if (shouldRun('admin')) await runAdmin();
    if (shouldRun('teacher')) await runTeacher();
    if (shouldRun('student')) await runStudent();
    if (shouldRun('states')) await runStates();
    if (shouldRun('dark')) await runDark();
    if (shouldRun('classroom')) await runClassroom();
  } catch (err) {
    console.error('Capture suite error:', err.message);
  } finally {
    await browser.close();
  }

  writeCatalog();
  // Web derivatives are produced separately by optimize_web_images.cjs; the
  // 4K masters stay in 08_screen_captures_hidpi only.
  log('done');
})();
