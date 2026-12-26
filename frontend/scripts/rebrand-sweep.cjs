'use strict';
/**
 * rebrand-sweep.cjs — the Acadynex name sweep.
 *
 * EXPLICIT replacements only. Nothing is done by pattern, because the word
 * "EduSuite" appears in this repository in two very different roles:
 *
 *   USER-FACING BRAND   -> replaced. A receipt, a certificate, a mail, the
 *                          browser title, the meeting chrome, the product
 *                          name in marketing copy.
 *
 *   INTERNAL IDENTIFIER -> PRESERVED. Room ids ("edusuite-class-42"), the
 *                          plugNmeet extraData keys, localStorage keys, the
 *                          chat-encryption salt, env-var defaults, S3 bucket
 *                          names, demo seed credentials and email addresses,
 *                          and the deployment domains. Renaming any of those
 *                          breaks live integrations, changes API contracts or
 *                          invalidates existing data — and none of them is
 *                          something a customer sees.
 *
 * Run: node scripts/rebrand-sweep.cjs [--dry]
 */
const fs = require('fs');
const path = require('path');

const DRY = process.argv.includes('--dry');
const ROOT = path.resolve(__dirname, '..', '..');

// file (relative to the repo root) -> [ [from, to], ... ]
const REPLACEMENTS = {
  // ── frontend: user-facing brand ───────────────────────────────────────────
  'frontend/src/components/BulkStudentImportModal.jsx': [
    ['EduSuite_Students_Bulk_Import_Template.csv', 'Acadynex_Students_Bulk_Import_Template.csv'],
  ],
  'frontend/src/components/CertificateModal.jsx': [
    ["'EduSuite Academy'", "'Acadynex Academy'"],
  ],
  'frontend/src/components/DemoRequestModal.jsx': [
    ['Direct%20EduSuite%20Inquiry', 'Direct%20Acadynex%20Inquiry'],
  ],
  'frontend/src/components/DynamicWatermark.jsx': [
    ["'EduSuite Protected Session'", "'Acadynex Protected Session'"],
    ['EduSuite DRM Session ID', 'Acadynex DRM Session ID'],
  ],
  'frontend/src/components/ExportButton.jsx': [
    ['ask your EduSuite installer', 'ask your Acadynex installer'],
  ],
  'frontend/src/components/FeeInstallmentSchedule.jsx': [
    ["merchant: 'EduSuite Tuition'", "merchant: 'Acadynex'"],
  ],
  'frontend/src/components/FeeReceiptModal.jsx': [
    ['EduSuite\n                Accounts', 'Acadynex\n                Accounts'],
    ['EduSuite Accounts', 'Acadynex Accounts'],
  ],
  'frontend/src/components/StudentIDCardModal.jsx': [
    ["'EduSuite Academy'", "'Acadynex Academy'"],
  ],
  'frontend/src/hooks/useRazorpay.js': [
    ["raw || '#0047FF'", "raw || '#2B4162'"],
    ["merchant = 'EduSuite'", "merchant = 'Acadynex'"],
    ['(default \'EduSuite\')', '(default \'Acadynex\')'],
  ],
  'frontend/src/pages/CoursesPage.jsx': [
    ["merchant: 'EduSuite OS'", "merchant: 'Acadynex'"],
  ],
  'frontend/src/pages/LoginPage.jsx': [
    ['learning a language at EduSuite.', 'learning a language at Acadynex.'],
  ],
  'frontend/src/pages/SettingsPage.jsx': [
    ["'#0047FF'", "'#2B4162'"],
    ['e.g. EduSuite Language Academy', 'e.g. Acadynex Language Academy'],
  ],
  'frontend/src/pages/AttendanceQrPage.jsx': [
    ['var(--acc,#0047FF)', 'var(--acc,#2B4162)'],
  ],
  'frontend/src/pages/StudentIDCardModal.jsx': [],

  // ── backend: user-facing brand ────────────────────────────────────────────
  'backend/src/controllers/assessmentController.js': [
    ["'EduSuite Academy'", "'Acadynex Academy'"],
  ],
  'backend/src/controllers/paymentController.js': [
    ["'EduSuite Academy'", "'Acadynex Academy'"],
    ["'EduSuite Hub, 4th Floor, Tech Innovation Park, Bengaluru, KA 560103'",
      "'Acadynex Hub, 4th Floor, Tech Innovation Park, Bengaluru, KA 560103'"],
    ["'finance@edusuite.io'", "'finance@acadynex.io'"],
  ],
  'backend/src/routes/admin.js': [
    ["'EduSuite Academy'", "'Acadynex Academy'"],
    ["'EduSuite Hub, 4th Floor, Tech Innovation Park, Bengaluru, KA 560103'",
      "'Acadynex Hub, 4th Floor, Tech Innovation Park, Bengaluru, KA 560103'"],
    ["'finance@edusuite.io'", "'finance@acadynex.io'"],
    ["'contact@edusuite.com'", "'contact@acadynex.com'"],
    // A DISPLAY fallback on the student ID card (the institute's own website
    // is configurable; this is only what shows when it is blank). The
    // functional domains — BACKEND_URL, FRONTEND_URL, nginx, the room-id
    // convention — are NOT touched.
    ["'https://edusuite.vita-m.com'\n", "'https://acadynex.io'\n"],
  ],
  'backend/src/services/features/exportService.js': [
    ['EduSuite OS', 'Acadynex'],
  ],
  'backend/src/services/features/facultyPayroll.js': [
    ['EduSuite OS never executes a faculty', 'Acadynex never executes a faculty'],
  ],
  'backend/src/services/features/usageMeter.js': [
    ['EduSuite OS adds', 'Acadynex adds'],
  ],
  'backend/src/services/features/settlementTransparency.js': [
    ['EduSuite OS', 'Acadynex'],
  ],
  'backend/src/routes/payroll.js': [
    ['outside EduSuite OS.', 'outside Acadynex.'],
  ],
  'backend/src/controllers/whatsappController.js': [
    ['Hello from EduSuite OS!', 'Hello from Acadynex!'],
  ],
  'backend/src/services/meetingProvider.js': [
    ['EduSuite runs on plugNmeet', 'Acadynex runs on plugNmeet'],
    ['function isEduSuiteMeeting()', 'function isAcadynexMeeting()'],
    ['isEduSuiteMeeting,', 'isAcadynexMeeting,'],
  ],
  'backend/src/services/plugnmeetAdapter.js': [
    ['plugNmeet SDK integration for EduSuite LMS.', 'plugNmeet SDK integration for the Acadynex LMS.'],
    ['The EduSuite class/batch mapping', 'The Acadynex class/batch mapping'],
    ['@param {number|string} classId - EduSuite live_classes.id', '@param {number|string} classId - live_classes.id'],
    ['@param {number|string} batchId - EduSuite batches.id', '@param {number|string} batchId - batches.id'],
  ],
  'backend/src/controllers/classUnitController.js': [
    ['`EduSuiteMeetingRoom` joins it', '`AcadynexMeetingRoom` joins it'],
  ],
  'backend/src/middleware/security.js': [
    ['(EduSuiteMeetingRoom.jsx)', '(AcadynexMeetingRoom.jsx)'],
  ],
  'backend/src/seeds/seed_demo_data.js': [
    ['SEEDING EDUSUITE COMPLETE DUMMY DATA', 'SEEDING ACADYNEX COMPLETE DUMMY DATA'],
    ['EduSuite Complete Deployment Dummy Data Seeder', 'Acadynex Complete Deployment Dummy Data Seeder'],
  ],
};

let total = 0;
let files = 0;
for (const [rel, pairs] of Object.entries(REPLACEMENTS)) {
  const file = path.join(ROOT, rel);
  if (!fs.existsSync(file)) {
    console.log(`  skip (missing) ${rel}`);
    continue;
  }
  let src = fs.readFileSync(file, 'utf8');
  let hits = 0;
  for (const [from, to] of pairs) {
    if (!from) continue;
    const parts = src.split(from);
    if (parts.length > 1) {
      hits += parts.length - 1;
      src = parts.join(to);
    }
  }
  if (hits > 0) {
    total += hits;
    files += 1;
    console.log(`  ${rel}  (${hits})`);
    if (!DRY) fs.writeFileSync(file, src);
  }
}
console.log(`\n${total} replacement(s) across ${files} file(s)${DRY ? ' (dry run — nothing written)' : ''}.`);
