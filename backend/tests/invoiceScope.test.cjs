/**
 * invoiceScope.test.cjs — invoice role-scoping pure rule. No database:
 * invoiceScopeClause() only builds a WHERE fragment + params.
 * Run: node tests/invoiceScope.test.cjs
 */

'use strict';

const { invoiceScopeClause } = require('../src/services/features/invoiceRules');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== invoice role scoping (no DB) ===\n');

check('student scope pins student_id to the caller',
  (() => {
    const s = invoiceScopeClause('student', 42, 2);
    return s.clause === 'AND i.student_id = $2' && s.params.length === 1 && s.params[0] === 42;
  })());

check('teacher scope limits to taught students via batch_teachers',
  (() => {
    const s = invoiceScopeClause('teacher', 7, 2);
    return s.clause.includes('batch_teachers')
      && s.clause.includes('bt.teacher_id = $2')
      && s.params.length === 1 && s.params[0] === 7;
  })());

check('admin/sub_admin get no extra clause (tenant filter only)',
  (() => {
    const a = invoiceScopeClause('admin', 1, 2);
    const m = invoiceScopeClause('sub_admin', 1, 2);
    return a.clause === '' && a.params.length === 0 && m.clause === '' && m.params.length === 0;
  })());

check('unknown role gets no clause (route gate still denies)',
  (() => {
    const s = invoiceScopeClause('channel_partner', 9, 2);
    return s.clause === '' && s.params.length === 0;
  })());

check('placeholder index threads correctly after the tenant param',
  (() => {
    const s = invoiceScopeClause('student', 5, 4);
    return s.clause === 'AND i.student_id = $4';
  })());

check('bad userId and bad startIdx throw RangeError (no SQL injection path)',
  (() => {
    try { invoiceScopeClause('student', 'abc', 2); return false; } catch (e) {
      if (!(e instanceof RangeError)) return false;
    }
    try { invoiceScopeClause('teacher', 7, 0); return false; } catch (e) {
      return e instanceof RangeError;
    }
    return false;
  })());

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
