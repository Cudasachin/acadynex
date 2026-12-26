/**
 * digest-concurrency.test.cjs — the parent digest's bounded worker pool.
 *
 * The roster walk used to be a sequential for…await, so a 500-student tenant
 * took 500 serial query bursts. It now overlaps students with a small pool.
 * These checks pin that the pool (a) considers every roster row exactly once,
 * (b) queues one digest per student, (c) keeps summary.rows in roster order,
 * and (d) actually runs concurrently.
 *
 * Run: node backend/tests/digest-concurrency.test.cjs
 */

'use strict';

const path = require('path');
const backendRoot = path.resolve(__dirname, '..');
const resolve = (rel) => require.resolve(path.join(backendRoot, rel));

let passed = 0; let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const N = 10;
const queuedUserIds = [];
let inFlight = 0; let maxInFlight = 0;
let runIdSeq = 0;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const fakePool = {
  query: async (sql) => {
    const s = String(sql);
    if (/INSERT INTO parent_digest_runs/.test(s)) return { rows: [{ id: ++runIdSeq }] };
    if (/UPDATE parent_digest_runs/.test(s)) return { rows: [] };
    if (/UPDATE email_outbox/.test(s)) return { rows: [] };
    if (/FROM communication_preferences/.test(s)) return { rows: [] };
    if (/SELECT bs\.batch_id, bs\.student_id/.test(s)) {
      return { rows: Array.from({ length: N }, (_, i) => ({ batch_id: 7, student_id: i + 1 })) };
    }
    if (/AS held/.test(s)) return { rows: [{ held: 0, present: 0 }] };
    if (/FROM assessment_results/.test(s)) return { rows: [] };
    if (/FROM batch_announcements/.test(s)) return { rows: [] };
    if (/FROM fee_installments/.test(s)) return { rows: [{ overdue_count: 0, outstanding_amount: 0, next_due_date: null, next_due_amount: 0 }] };
    if (/FROM live_classes/.test(s)) return { rows: [] };
    return { rows: [] };
  },
};

// The student read needs the actual student_id from the bound params, so wrap
// query to capture values for that one branch.
const baseQuery = fakePool.query;
fakePool.query = async (sql, values = []) => {
  const s = String(sql);
  if (/SELECT u\.id, u\.name/.test(s)) {
    await delay(10);
    const studentId = values[2];
    return { rows: [{
      id: studentId, name: `Student ${studentId}`, roll_number: `R${studentId}`,
      email: `s${studentId}@t.test`, phone: null, guardian_email: `g${studentId}@t.test`, guardian_phone: null,
      tenant_id: 1, batch_id: 7, enrollment_status: 'active', access_status: 'active',
      total_course_price: 0, paid_amount: 0, pending_amount: 0, batch_name: 'B', course_title: 'C',
    }] };
  }
  return baseQuery(sql, values);
};

const cache = (p, exports) => { require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
cache(resolve('src/config/database.js'), fakePool);
cache(resolve('src/email/templates/index.js'), { registry: {} });
cache(resolve('src/email/templates/_layout.js'), {});
cache(resolve('src/email/preferences.js'), { emailAllowedFor: () => true });
cache(resolve('src/services/notificationService.js'), {
  queueEmail: async (args) => {
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    await delay(15);
    queuedUserIds.push(args.userId);
    inFlight -= 1;
    return { ok: true, status: 'pending', outboxId: 1000 + args.userId };
  },
});
cache(resolve('src/services/whatsappService.js'), { dispatchMessage: async () => ({ success: true, mock: true }) });
cache(resolve('src/services/quotaService.js'), { recordUsage: async () => {}, listActiveTenantIds: async () => [] });

const { runWeeklyParentDigest } = require('../src/services/features/parentDigest');

(async () => {
  console.log('\n=== Parent digest: bounded concurrency ===\n');

  const summary = await runWeeklyParentDigest({ tenantId: 1, channels: { email: true, whatsapp: false } });

  check('every roster row is considered', summary.students_considered === N, `considered=${summary.students_considered}`);
  check('one digest queued per student', summary.queued === N, `queued=${summary.queued}`);
  check('no failures / suppressions / no-recipient', summary.failed === 0 && summary.suppressed === 0 && summary.no_recipient === 0, JSON.stringify({ f: summary.failed, s: summary.suppressed, n: summary.no_recipient }));
  check('queueEmail called exactly once per student', queuedUserIds.length === N, `calls=${queuedUserIds.length}`);
  check('no student queued twice', new Set(queuedUserIds).size === N, `unique=${new Set(queuedUserIds).size}`);
  check('summary.rows keeps roster order', summary.rows.length === N && summary.rows.every((r, i) => r.student_id === i + 1), JSON.stringify(summary.rows.map((r) => r.student_id)));
  check('students actually overlapped (concurrency > 1)', maxInFlight > 1, `maxInFlight=${maxInFlight}`);

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => { console.error('digest-concurrency test crashed:', err); process.exit(1); });