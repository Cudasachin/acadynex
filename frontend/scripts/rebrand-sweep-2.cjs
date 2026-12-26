'use strict';
/**
 * rebrand-sweep-2.cjs — the second pass of the Acadynex name sweep.
 *
 * Covers the strings the first pass deliberately left alone because they sit
 * inside files whose other occurrences are INTERNAL identifiers:
 *
 *   - localStorage keys (theme, sidebar, branch, device id, page size) are
 *     PRESERVED: renaming them would reset every existing user's saved
 *     preferences and silently drop their branch filter.
 *   - the 'edusuite:class-state' DOM event and the
 *     'edusuite-drm-watermark' element id are PRESERVED: they are contracts
 *     between the meeting room, the class controller and the tamper detector.
 *   - the deployment domains (edusuiteos.vita-m.com/privacy-policy/…) are
 *     PRESERVED: a domain is not a brand label, and pointing a footer link at
 *     a hostname that does not resolve would break the page.
 *
 * What IS replaced here is user-facing copy and the two DISPLAY-only
 * fallbacks (a student ID card's website line and a share note's product
 * name) that would otherwise put the old name in front of a parent.
 *
 * Run: node scripts/rebrand-sweep-2.cjs [--dry]
 */
const fs = require('fs');
const path = require('path');

const DRY = process.argv.includes('--dry');
const ROOT = path.resolve(__dirname, '..', '..');

const REPLACEMENTS = {
  'frontend/src/components/StudentIDCardModal.jsx': [
    ["student.batch_name || 'EduSuite'", "student.batch_name || 'Acadynex'"],
    // A DISPLAY fallback on the ID card (the institute's own website is
    // configurable; this is only what shows when it is blank).
    ["'edusuite.vita-m.com'", "'acadynex.io'"],
  ],
  'frontend/src/utils/share.js': [
    ["institute.name || 'EduSuite'", "institute.name || 'Acadynex'"],
    ['Generated from the EduSuite OS', 'Generated from the Acadynex'],
  ],
  'frontend/src/components/Modal.jsx': [
    ['Reusable Modal component for EduSuite.', 'Reusable Modal component for Acadynex.'],
  ],
  'frontend/src/components/DynamicWatermark.jsx': [
    ['EduSuite DRM', 'Acadynex DRM'],
  ],
  'frontend/src/pages/LandingPage.jsx': [
    // ── copy ────────────────────────────────────────────────────────────────
    ['EDUSUITE.', 'ACADYNEX.'],
    ['EduSuite was designed from the ground up', 'Acadynex was designed from the ground up'],
    ['hosted on\n            EduSuite OS.', 'hosted on\n            Acadynex.'],
    ['EduSuite scales without friction', 'Acadynex scales without friction'],
    ['TRANSFORM YOUR ACADEMIC OPERATIONS WITH EDUSUITE OS', 'TRANSFORM YOUR ACADEMIC OPERATIONS WITH ACADYNEX'],
    ['© 2026 EduSuite OS. Universal Learning Operating System.', '© 2026 Acadynex. The Operating System for Modern Coaching Institutes.'],
    // ── mail subjects (visible in the visitor's mail client) ────────────────
    ['EduSuite%20Demo%20Inquiry', 'Acadynex%20Demo%20Inquiry'],
    ['EduSuite%20Enterprise%20Demo%20Request', 'Acadynex%20Enterprise%20Demo%20Request'],
    ['EduSuite%20Academic%20Inquiry', 'Acadynex%20Academic%20Inquiry'],
    ['EduSuite%20Walkthrough%20%26%20Demo%20Request', 'Acadynex%20Walkthrough%20%26%20Demo%20Request'],
  ],
};

let total = 0;
let files = 0;
for (const [rel, pairs] of Object.entries(REPLACEMENTS)) {
  const file = path.join(ROOT, rel);
  if (!fs.existsSync(file)) { console.log(`  skip (missing) ${rel}`); continue; }
  let src = fs.readFileSync(file, 'utf8');
  let hits = 0;
  for (const [from, to] of pairs) {
    if (!from) continue;
    const parts = src.split(from);
    if (parts.length > 1) { hits += parts.length - 1; src = parts.join(to); }
  }
  if (hits > 0) {
    total += hits; files += 1;
    console.log(`  ${rel}  (${hits})`);
    if (!DRY) fs.writeFileSync(file, src);
  }
}
console.log(`\n${total} replacement(s) across ${files} file(s)${DRY ? ' (dry run)' : ''}.`);
