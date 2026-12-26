/**
 * certificates.test.cjs — the pure rules behind verifiable certificates.
 * No database: the service opens a pg pool; the rules do not.
 */

'use strict';

const {
  CODE_ALPHABET,
  generateCertificateCode,
  isActive,
  publicCertificateView,
} = require('../src/services/features/certificateRules');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== certificate rules ===\n');

const deterministic = generateCertificateCode(() => Buffer.from([0, 1, 2, 3, 4, 5, 6, 7]));
check('code has the public shape', /^ACAD-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(deterministic), deterministic);
check('code uses the unambiguous alphabet', deterministic.slice(5).replace('-', '').split('').every((c) => CODE_ALPHABET.includes(c)));
check('two random codes differ', generateCertificateCode() !== generateCertificateCode());
check('the code is at most VARCHAR(24)', generateCertificateCode().length <= 24);

const row = {
  code: 'ACAD-ABCD-2345',
  title: 'Science Mock 1 — Certificate of Achievement',
  certificate_type: 'assessment_pass',
  recipient_name: 'Asha Rao',
  score: '84.00',
  max_score: '100.00',
  percentage: '84.00',
  issued_at: '2026-10-20T10:00:00.000Z',
  revoked_at: null,
  metadata: { institute_name: 'Example Academy', batch_name: 'JEE A', course_title: 'Physics' },
};
const publicView = publicCertificateView(row);
check('public view reports valid', publicView.status === 'valid');
check('numeric fields are numbers', publicView.score === 84 && publicView.max_score === 100 && publicView.percentage === 84);
check('institute and batch snapshot are present', publicView.institute_name === 'Example Academy' && publicView.batch_name === 'JEE A');
check('no student id leaks', publicView.student_id === undefined);
check('no email leaks', publicView.email === undefined && publicView.student_email === undefined);
check('revoked certificate is still visible with its status', publicCertificateView({ ...row, revoked_at: '2026-10-21T00:00:00.000Z' }).status === 'revoked');

check('isActive rejects null', !isActive(null));
check('isActive accepts a live certificate', isActive(row));
check('isActive rejects a revoked certificate', !isActive({ ...row, revoked_at: '2026-10-21T00:00:00.000Z' }));
check('isActive handles an expiry', isActive({ ...row, expires_at: '2030-01-01T00:00:00.000Z' }) && !isActive({ ...row, expires_at: '2020-01-01T00:00:00.000Z' }));

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
