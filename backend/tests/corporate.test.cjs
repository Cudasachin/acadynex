/**
 * corporate.test.cjs — CORPORATE + BRANCH + PAYROLL pure rules. No database:
 * corporateRules.js is pure, so every check runs without pg.
 *
 * Run: node tests/corporate.test.cjs
 */

'use strict';

const {
  normalizeCurrency,
  majorToMinor,
  contractsOverlap,
  validateContractWindow,
  contractStatus,
  clampProgress,
  seatCounts,
  progressRollup,
  transferEligibility,
  decideEligibility,
  payrollLine,
  payrollRunTotals,
  parseCorporateCsv,
  validateEnrollmentRow,
} = require('../src/services/features/corporateRules');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== corporate + branch + payroll rules (no DB) ===\n');

// Money (2)
check('normalizeCurrency trims/uppercases, rejects junk',
  normalizeCurrency(' inr ') === 'INR'
  && (() => { try { normalizeCurrency('USDD'); return false; } catch { return true; } })());
check('majorToMinor half-up rounds 10.005→1001, rejects negatives',
  majorToMinor('10.005') === 1001
  && (() => { try { majorToMinor(-1); return false; } catch { return true; } })());

// Contracts (4)
check('contractsOverlap: overlapping windows true, disjoint false',
  contractsOverlap({ start: '2026-01-01', end: '2026-06-30' }, { start: '2026-06-01', end: '2026-12-31' }) === true
  && contractsOverlap({ start: '2026-01-01', end: '2026-03-31' }, { start: '2026-04-01', end: '2026-12-31' }) === false);
check('contractsOverlap: open-ended end runs forever',
  contractsOverlap({ start: '2026-01-01', end: null }, { start: '2030-01-01', end: '2030-12-31' }) === true);
check('validateContractWindow rejects end-before-start + missing start',
  validateContractWindow({ start: '2026-06-01', end: '2026-01-01' }).ok === false
  && validateContractWindow({ end: '2026-01-01' }).ok === false
  && validateContractWindow({ start: '2026-01-01', end: null }).ok === true);
check('contractStatus splits upcoming/active/expired (UTC)',
  contractStatus({ start: '2030-01-01', end: null }, new Date('2026-06-01T00:00:00.000Z')) === 'upcoming'
  && contractStatus({ start: '2026-01-01', end: '2026-12-31' }, new Date('2026-06-01T00:00:00.000Z')) === 'active'
  && contractStatus({ start: '2025-01-01', end: '2025-12-31' }, new Date('2026-06-01T00:00:00.000Z')) === 'expired');

// Seats / progress (3)
check('clampProgress bounds + 2dp',
  clampProgress(150) === 100 && clampProgress(-5) === 0 && clampProgress(33.335) === 33.34 && clampProgress('x') === 0);
check('seatCounts splits total/completed/certified/inProgress',
  (() => { const s = seatCounts([
    { progress_pct: 100, certificate_issued: true }, { progress_pct: 50 }, { progress_pct: 0, completion_date: '2026-01-01' },
  ]); return s.total === 3 && s.completed === 2 && s.certified === 1 && s.inProgress === 1; })());
check('progressRollup averages, empty → zeros',
  (() => { const r = progressRollup([{ progress_pct: 100 }, { progress_pct: 50 }]);
    const e = progressRollup([]);
    return r.count === 2 && r.avgProgress === 75 && r.completed === 1 && e.count === 0 && e.avgProgress === 0; })());

// Transfers (2)
check('transferEligibility requires to_branch + rejects same-branch',
  transferEligibility({ fromBranchId: 1, toBranchId: 2 }).ok === true
  && transferEligibility({ fromBranchId: 2, toBranchId: 2 }).ok === false
  && transferEligibility({}).ok === false);
check('decideEligibility only pending is decidable',
  decideEligibility({ status: 'pending' }).ok === true
  && decideEligibility({ status: 'approved' }).ok === false);

// Payroll (2)
check('payrollLine integer minor: 10 classes @50000 + 2.5h @100000',
  (() => { const l = payrollLine({ classes: 10, hours: 2.5, perClassMinor: 50000, perHourMinor: 100000 });
    return l.classMinor === 500000 && l.hourMinor === 250000 && l.totalMinor === 750000; })());
check('payrollRunTotals sums grand + counts teachers',
  (() => { const t = payrollRunTotals([
    { teacher_id: 7, classes: 2, perClassMinor: 100 }, { teacher_id: 7, classes: 3, perClassMinor: 100 }, { teacher_id: 9, classes: 1, perClassMinor: 100 },
  ]); return t.grandMinor === 600 && t.teacherCount === 2 && t.lines.length === 3; })());

// CSV import (3)
check('parseCorporateCsv handles quotes, BOM, blank lines',
  (() => { const { headers, rows } = parseCorporateCsv('\uFEFFemployee_email,course_id\n"a@x.com",1\n\nb@x.com,2\n');
    return headers[0] === 'employee_email' && rows.length === 2 && rows[0].employee_email === 'a@x.com'; })());
check('validateEnrollmentRow accepts email+ids, flags bad email/ids',
  validateEnrollmentRow({ __rowNo: 2, employee_email: 'a@x.com', course_id: '3' }).errors.length === 0
  && validateEnrollmentRow({ __rowNo: 3, employee_email: 'bad', course_id: 'x' }).errors.length === 2
  && validateEnrollmentRow({ __rowNo: 4 }).errors.length === 1);
check('validateEnrollmentRow clamps progress + rejects out-of-range',
  validateEnrollmentRow({ __rowNo: 2, employee_id: '5', progress_pct: '50' }).value.progress_pct === 50
  && validateEnrollmentRow({ __rowNo: 3, employee_id: '5', progress_pct: '101' }).errors.length === 1);

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
