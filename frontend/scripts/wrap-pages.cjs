/**
 * wrap-pages.cjs — one-shot: make the given pages embeddable (PageShell).
 *
 * For each file: default export gains `{ embedded = false } = {}`; every
 * <DashboardLayout> pair becomes <PageShell embedded={embedded}>; the direct
 * DashboardLayout import is replaced by the PageShell import.
 *
 * Fails loudly (prints MISS) rather than guessing, so nothing half-wraps.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const FILES = [
  'StudentTestsPage',
  'ProgressPathPage',
  'PronunciationPage',
  'StudentCertificatesPage',
  'GamificationPage',
  'TeacherAssignmentsPage',
  'TeacherStudyMaterials',
  'TeacherH5PManagement',
  'ParentDashboardPage',
  'ParentPaymentsPage',
];

const DIR = path.resolve(__dirname, '../src/pages');
let failures = 0;

for (const name of FILES) {
  const file = path.join(DIR, `${name}.jsx`);
  if (!fs.existsSync(file)) { console.log(`MISS file ${name}`); failures++; continue; }
  let s = fs.readFileSync(file, 'utf8');
  if (s.includes('<PageShell')) { console.log(`skip ${name} (already wrapped)`); continue; }

  const sigCandidates = [
    `export default function ${name}()`,
    `export default function ${name} ()`,
  ];
  const sig = sigCandidates.find((c) => s.includes(c));
  if (!sig) { console.log(`MISS signature ${name}`); failures++; continue; }
  s = s.replace(sig, `export default function ${name}({ embedded = false } = {})`);

  const open = s.split('<DashboardLayout>').length - 1;
  const close = s.split('</DashboardLayout>').length - 1;
  if (open !== close) { console.log(`MISS unbalanced ${name} ${open}/${close}`); failures++; continue; }
  s = s.split('<DashboardLayout>').join('<PageShell embedded={embedded}>');
  s = s.split('</DashboardLayout>').join('</PageShell>');

  if (!s.includes("from '../components/PageShell'")) {
    const m = s.match(/^import .*from 'react';\n/m);
    const imp = "import PageShell from '../components/PageShell';\n";
    s = m ? s.replace(m[0], m[0] + imp) : imp + s;
  }
  // The direct layout import is now dead.
  s = s.replace(/^import DashboardLayout from '\.\.\/layouts\/DashboardLayout';\n/m, '');

  fs.writeFileSync(file, s);
  console.log(`wrapped ${name} (${open} shell${open === 1 ? '' : 's'})`);
}

process.exit(failures ? 1 : 0);
