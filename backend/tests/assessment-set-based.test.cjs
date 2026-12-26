/**
 * assessment-set-based.test.cjs — grading, publishing and financial reconcile
 * must write a batch in ONE statement, not one statement per student/question.
 *
 * WHY THIS TEST EXISTS
 * ---------------------------------------------------------------------------
 * Three hot loops were O(rows) round-trips while holding a transaction open:
 *
 *   - gradeAttempt()        UPDATE attempt_responses once per graded question
 *   - publishResults()      UPDATE assessment_attempts.is_best once per student,
 *                           then INSERT assessment_results once per student
 *   - reconcileBatch...()   SELECT the before row + a full syncStudentFinancials
 *                           call (≈9 statements) once per student
 *
 * The fake clients below count statements by shape and only script the SQL each
 * path needs. With a 3-student / 3-question fixture the old code issues 3, 3,
 * 3 and 4+ statements; the set-based rewrites issue exactly ONE each. The
 * response payloads are also checked so the rewrite cannot quietly drop marks,
 * ranks, notifications or the idempotency of a second reconcile.
 *
 * No database: the pool, scope and notification service are replaced from the
 * module cache before the controller is required, house style.
 *
 * Run: node tests/assessment-set-based.test.cjs
 */

'use strict';

const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const backendRoot = path.resolve(__dirname, '..');
const srcRoot = path.join(backendRoot, 'src');
const dbPath = path.join(srcRoot, 'config', 'database.js');
const scopePath = path.join(srcRoot, 'middleware', 'scope.js');
const notificationPath = path.join(srcRoot, 'services', 'notificationService.js');
const deviceIdentityPath = path.join(srcRoot, 'services', 'deviceIdentity.js');
const cachePath = path.join(srcRoot, 'utils', 'cache.js');
const invalidatedKeys = [];

const notifications = [];
require.cache[notificationPath] = {
  id: notificationPath,
  filename: notificationPath,
  loaded: true,
  exports: {
    notify: async (payload) => { notifications.push(payload); return { ok: true }; },
  },
};
require.cache[deviceIdentityPath] = {
  id: deviceIdentityPath,
  filename: deviceIdentityPath,
  loaded: true,
  exports: { looksLikeDeviceToken: () => false, hashToken: () => null },
};
require.cache[scopePath] = {
  id: scopePath,
  filename: scopePath,
  loaded: true,
  exports: {
    canAccessBatch: async () => true,
    isPrivileged: () => true,
    tenantIdOf: () => 1,
    getTenantSetting: async (_tenant, _key, fallback) => fallback,
  },
};

const noopCache = () => {};
require.cache[cachePath] = {
  id: cachePath,
  filename: cachePath,
  loaded: true,
  exports: {
    get: () => null, set: noopCache, del: noopCache, stats: () => ({}),
    getOrSet: async (_key, fallback) => fallback(),
    invalidate: (key) => invalidatedKeys.push(key),
    tenantKey: (key) => key,
    getFor: () => null, setFor: noopCache, invalidateTenant: noopCache,
  },
};

let activeHarness = null;
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: (...args) => activeHarness.pool.query(...args),
    connect: () => activeHarness.pool.connect(),
  },
};

const controller = require('../src/controllers/assessmentController');
const { reconcileBatchFinancials } = require('../src/services/financialSyncService');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}
function resStub() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.payload = data; return this; },
  };
}
const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

// ── grading + publish fixture ───────────────────────────────────────────────
const now = Date.now();
const attempt = {
  id: 10,
  assessment_id: 1,
  student_id: 501,
  status: 'in_progress',
  question_order: [101, 102, 103],
  started_at: new Date(now - 60000).toISOString(),
  deadline_at: new Date(now + 3600000).toISOString(),
  marks_per_correct: '4',
  negative_marks: '1',
  partial_credit_for_multiple: false,
  passing_percent: '40',
  tenant_id: 1,
  device_token_hash: null,
  results_published_at: null,
};
const questions = [101, 102, 103].map((id) => ({
  id,
  options: [{ text: 'a' }, { text: 'b' }],
  correct_options: [0],
  answer_type: 'single',
  marks: '4',
  negative_marks: '1',
}));
const responses = [
  { question_id: 101, selected_options: [0] }, // correct
  { question_id: 102, selected_options: [1] }, // wrong
];
const bestRows = [
  { id: 11, student_id: 501, raw_score: '12.00', max_score: '20.00', time_spent_seconds: 60 },
  { id: 12, student_id: 502, raw_score: '8.00', max_score: '20.00', time_spent_seconds: 90 },
  { id: 13, student_id: 503, raw_score: '12.00', max_score: '20.00', time_spent_seconds: 70 },
];
const assessment = {
  id: 1,
  batch_id: 7,
  tenant_id: 1,
  title: 'Paper',
  status: 'active',
  passing_percent: '40',
  results_published_at: null,
};

function makeAssessmentHarness() {
  const counts = { responseUpdate: 0, isBestUpdate: 0, resultInsert: 0 };
  const sqlLog = [];
  const sqlCalls = [];
  let responseWriteParams = null;
  const publishedRows = bestRows.map((b, i) => ({
    student_id: b.student_id,
    name: `S${i}`,
    email: `s${i}@test`,
    score: b.raw_score,
    max_score: b.max_score,
    percentage: '60.00',
    rank: i + 1,
    percentile: '50.00',
    outcome: 'pass',
  }));

  const client = {
    query: async (sql, params = []) => {
      const s = flat(sql);
      sqlLog.push(s);
      sqlCalls.push({ sql: String(sql), params });
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };
      if (/SELECT at\.\*, a\.id AS aid/.test(s)) return { rows: [{ ...attempt }] };
      if (/marks_per_correct/.test(s) && /FROM assessment_attempts at/.test(s)) {
        return { rows: [{ ...attempt }] };
      }
      if (/FROM assessment_questions/.test(s)) return { rows: questions.map((q) => ({ ...q })) };
      if (/FROM attempt_responses WHERE attempt_id/.test(s)) return { rows: responses.map((r) => ({ ...r })) };
      if (/^UPDATE attempt_responses/.test(s)) {
        counts.responseUpdate++;
        responseWriteParams = params;
        return { rows: [] };
      }
      if (/^UPDATE assessment_attempts SET status = 'submitted'/.test(s)) return { rows: [] };
      if (/^UPDATE assessment_attempts SET auto_submitted_at/.test(s)) return { rows: [] };
      if (/SELECT DISTINCT ON \(student_id\)/.test(s)) return { rows: bestRows.map((b) => ({ ...b })) };
      if (/^UPDATE assessment_attempts[\s\S]*is_best/.test(s)) {
        counts.isBestUpdate++;
        return { rows: [] };
      }
      if (/INSERT INTO assessment_results/.test(s)) {
        counts.resultInsert++;
        return { rows: [] };
      }
      if (/UPDATE assessments SET results_published_at/.test(s)) return { rows: [] };
      return { rows: [] };
    },
    release: () => {},
  };

  const pool = {
    query: async (sql) => {
      const s = flat(sql);
      sqlLog.push(`[pool] ${s}`);
      if (/FROM assessments a/.test(s)) return { rows: [{ ...assessment }] };
      if (/FROM assessment_results ar/.test(s)) {
        // Model the LIMIT 500 cap: never hand the notification loop more rows.
        return { rows: publishedRows.slice(0, 500) };
      }
      if (/SELECT name FROM batches/.test(s)) return { rows: [{ name: 'Batch 7' }] };
      return { rows: [] };
    },
    connect: async () => client,
  };

  return { client, pool, counts, sqlLog, sqlCalls, getResponseWriteParams: () => responseWriteParams };
}

let gradingHarness = null;
let publishHarness = null;
let reconcileHarness = null;

async function gradingTests() {
  console.log('\nsubmitAttempt — one UPDATE for all graded questions');
  notifications.length = 0;
  activeHarness = makeAssessmentHarness();
  gradingHarness = activeHarness;
  const res = resStub();
  await controller.submitAttempt({ params: { attemptId: '10' }, user: { id: 501 }, body: {}, headers: {} }, res);

  const { counts } = activeHarness;
  check('submission succeeds', res.statusCode === 200, JSON.stringify(res.payload));
  check('one statement writes every question mark (not 3)', counts.responseUpdate === 1,
    `response UPDATE statements=${counts.responseUpdate}`);
  check('the marks are unchanged: +4, -1, 0 → score 3',
    res.payload?.score === 3 && res.payload?.correct === 1
      && res.payload?.wrong === 1 && res.payload?.unanswered === 1, JSON.stringify(res.payload));
  const write = activeHarness.sqlLog.find((s) => /^UPDATE attempt_responses/.test(s));
  const writeParams = activeHarness.getResponseWriteParams() || [];
  const marks = (() => { try { return JSON.parse(writeParams[0]); } catch { return []; } })();
  check('the single statement still targets the attempt and all question ids',
    /attempt_id = \$2/.test(write || '') && writeParams[1] === 10
      && marks.map((m) => m.question_id).join(',') === '101,102,103',
    `${write || 'no UPDATE'} params=${JSON.stringify(writeParams)}`);
}

async function publishTests() {
  console.log('\npublishResults — one is_best UPDATE and one results INSERT');
  notifications.length = 0;
  activeHarness = makeAssessmentHarness();
  publishHarness = activeHarness;
  const res = resStub();
  await controller.publishResults({ params: { id: '1' }, user: { id: 3, role: 'admin' } }, res);

  const { counts } = activeHarness;
  check('publish succeeds', res.statusCode === 200, JSON.stringify(res.payload));
  check('one statement flags the best attempt for all students (not 3)', counts.isBestUpdate === 1,
    `is_best UPDATE statements=${counts.isBestUpdate}`);
  check('one statement writes all result rows (not 3)', counts.resultInsert === 1,
    `result INSERT statements=${counts.resultInsert}`);
  check('result payload still reports 3 students', res.payload?.students === 3, JSON.stringify(res.payload));
  check('notification cap is still applied at 500 rows in the read-back query',
    activeHarness.sqlLog.some((s) => /FROM assessment_results ar/.test(s) && /LIMIT 500/.test(s)));
  check('all 3 result notifications are still sent', notifications.length === 3,
    `notifications=${notifications.length}`);
  check('reported notified count matches', res.payload?.notified === 3, JSON.stringify(res.payload));
}

// ── reconcile fixture ───────────────────────────────────────────────────────
function makeReconcileHarness() {
  const counts = {
    beforeSelect: 0, batchInfo: 0, payments: 0, adjustments: 0,
    consumption: 0, feeLocks: 0, update: 0, locks: 0,
  };
  const sqlLog = [];
  const sqlCalls = [];
  const before = () => ({
    payment_status: 'pending', paid_amount: '0.00', due_amount: '10000.00',
    granted_units: '0', remaining_units: '0', used_units: '0',
    access_status: 'locked', status: 'active', ledger_granted_units: null,
  });
  const students = [501, 502, 503, 504].map((student_id) => ({ student_id, ...before() }));

  function applyAfter(after) {
    const target = students.find((s) => s.student_id === Number(after.student_id));
    if (!target) return;
    for (const key of ['payment_status', 'paid_amount', 'due_amount', 'granted_units',
      'remaining_units', 'used_units', 'access_status', 'status', 'ledger_granted_units']) {
      if (after[key] !== undefined) target[key] = after[key];
    }
  }

  const client = {
    query: async (sql, params = []) => {
      const s = flat(sql);
      sqlLog.push(s);
      sqlCalls.push({ sql: String(sql), params });
      if (/FOR UPDATE/.test(s)) counts.locks++;
      if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };
      if (/FROM batches/.test(s)) {
        counts.batchInfo++;
        return { rows: [{ tenant_id: 1, is_demo_batch: false, total_classes: '40', price: '10000' }] };
      }
      // Roster read: all students in the batch (one statement in both shapes).
      if (/SELECT student_id FROM batch_students WHERE batch_id = \$1 AND tenant_id = \$2/.test(s)) {
        return { rows: students.map((s) => ({ student_id: s.student_id })) };
      }
      // Old per-student before read, and the new one-shot read.
      if (/SELECT \* FROM batch_students WHERE batch_id = \$1 AND student_id = \$2 AND tenant_id = \$3/.test(s)) {
        counts.beforeSelect++;
        const row = students.find((x) => x.student_id === Number(params[1]));
        return { rows: row ? [{ ...row }] : [] };
      }
      if (/SELECT \* FROM batch_students WHERE batch_id = \$1 AND tenant_id = \$2/.test(s)) {
        counts.beforeSelect++;
        return { rows: students.map((x) => ({ ...x })) };
      }
      // The service's old locked read per student.
      if (/FROM batch_students[\s\S]*FOR UPDATE/.test(s)) {
        const row = students.find((x) => x.student_id === Number(params[1]));
        return { rows: row ? [{ ...row }] : [] };
      }
      if (/FROM payments/.test(s)) {
        counts.payments++;
        if (/GROUP BY user_id/.test(s)) {
          return { rows: students.map((s) => ({
            user_id: s.student_id, total_paid: '10000', total_units: '40',
          })) };
        }
        return { rows: [{ total_paid: '10000', total_units: '40' }] };
      }
      if (/FROM unit_adjustments/.test(s)) {
        counts.adjustments++;
        if (/GROUP BY student_id/.test(s)) {
          return { rows: students.map((s) => ({ student_id: s.student_id, adj: '0' })) };
        }
        return { rows: [{ adj: '0' }] };
      }
      if (/FROM class_unit_consumption/.test(s)) {
        counts.consumption++;
        if (/GROUP BY bs.student_id/.test(s)) {
          return { rows: students.map((s) => ({ student_id: s.student_id, used_units: '0' })) };
        }
        return { rows: [{ used_units: '0' }] };
      }
      if (/FROM fee_installments/.test(s)) {
        counts.feeLocks++;
        return { rows: [] };
      }
      if (/^UPDATE batch_students/.test(s)) {
        counts.update++;
        if (typeof params[0] === 'string' && params[0].trim().startsWith('[')) {
          // Set-based form: jsonb_to_recordset($1::jsonb).
          for (const after of JSON.parse(params[0])) applyAfter(after);
          return { rows: JSON.parse(params[0]) };
        }
        // Old per-student UPDATE ... RETURNING *: positional params from
        // syncStudentFinancials.
        const after = {
          student_id: params[12], payment_status: params[0], paid_amount: params[3],
          due_amount: params[5], granted_units: params[6], used_units: params[7],
          remaining_units: params[8], access_status: params[9], status: params[10],
          ledger_granted_units: params[14],
        };
        applyAfter(after);
        return { rows: [after] };
      }
      return { rows: [] };
    },
    release: () => {},
  };

  const pool = { query: async () => ({ rows: [] }), connect: async () => client };
  return { client, pool, counts, sqlLog, sqlCalls, students };
}

async function reconcileTests() {
  console.log('\nreconcileBatchFinancials — one read/aggregate/update per batch');
  activeHarness = makeReconcileHarness();
  reconcileHarness = activeHarness;
  invalidatedKeys.length = 0;
  const report = await reconcileBatchFinancials(7);
  firstPassCalls = activeHarness.sqlCalls.slice();

  const { counts } = activeHarness;
  check('report keeps its shape and all 4 students', report.total_students === 4 && report.results.length === 4,
    `total=${report.total_students}`);
  check('one before-read for the whole batch (not 4)', counts.beforeSelect === 1,
    `before reads=${counts.beforeSelect}`);
  check('one set-based write for the whole batch (not 4)', counts.update === 1,
    `UPDATE statements=${counts.update}`);
  check('payment ledger aggregated once (not once per student)', counts.payments === 1,
    `payment queries=${counts.payments}`);
  check('all 4 students are reported as changed on the first pass', report.changed_count === 4,
    `changed=${report.changed_count}`);
  const expectedCacheKeys = activeHarness.students.flatMap((s) => [
    `student-batches:${s.student_id}`, `my-classes:${s.student_id}`,
  ]);
  check('reconcile invalidates every affected student cache after commit',
    expectedCacheKeys.every((key) => invalidatedKeys.includes(key)),
    `expected=${expectedCacheKeys.join(',')} actual=${invalidatedKeys.join(',')}`);
  check('after values are computed, not copied',
    report.results.every((r) => r.after.payment_status === 'completed'
      && Number(r.after.paid_amount) === 10000 && Number(r.after.granted_units) === 40),
    JSON.stringify(report.results[0]?.after));

  console.log('\nreconcileBatchFinancials — a second pass is a no-op');
  const beforeCounts = { ...activeHarness.counts };
  const report2 = await reconcileBatchFinancials(7);
  check('second pass reports no changes (idempotent)', report2.changed_count === 0,
    `changed=${report2.changed_count} ${JSON.stringify(report2.results[0])}`);
  check('second pass is still one statement per batch',
    activeHarness.counts.beforeSelect - beforeCounts.beforeSelect === 1
      && activeHarness.counts.update - beforeCounts.update === 1,
    `before=${activeHarness.counts.beforeSelect} update=${activeHarness.counts.update}`);
}

let firstPassCalls = null;

async function sqlExecutionTests() {
  console.log('\nSQL emitted by the rewrites executes on real Postgres (PGlite)');
  const db = new PGlite();
  await db.waitReady;
  await db.exec(`
    CREATE TABLE batches (id int PRIMARY KEY, tenant_id int, is_demo_batch boolean, total_classes int, price numeric);
    CREATE TABLE batch_students (
      id serial PRIMARY KEY, batch_id int, student_id int, tenant_id int,
      status text, access_status text, payment_status text, payment_type text,
      total_course_price numeric, paid_amount numeric, pending_amount numeric, due_amount numeric,
      total_units numeric, granted_units numeric, ledger_granted_units numeric,
      used_units numeric, remaining_units numeric, updated_at timestamptz
    );
    CREATE TABLE payments (
      id serial PRIMARY KEY, batch_id int, user_id int, tenant_id int, amount numeric,
      classes_unlocked numeric, payment_status text, payment_type text
    );
    CREATE TABLE unit_adjustments (
      id serial PRIMARY KEY, batch_id int, student_id int, tenant_id int, delta_units numeric
    );
    CREATE TABLE class_unit_consumption (
      id serial PRIMARY KEY, batch_student_id int, tenant_id int, units_consumed numeric
    );
    CREATE TABLE fee_installments (
      id serial PRIMARY KEY, batch_id int, student_id int, tenant_id int,
      status text, due_date date, grace_period_days int
    );
    CREATE TABLE attempt_responses (
      attempt_id int, question_id int, is_correct boolean, marks_awarded numeric,
      PRIMARY KEY (attempt_id, question_id)
    );
    CREATE TABLE assessment_attempts (
      id int PRIMARY KEY, assessment_id int, student_id int, is_best boolean
    );
    CREATE TABLE assessment_results (
      assessment_id int, student_id int, tenant_id int, attempt_id int,
      score numeric, max_score numeric, percentage numeric, rank int,
      percentile numeric, outcome text, computed_at timestamptz,
      PRIMARY KEY (assessment_id, student_id)
    );
  `);

  await db.query(
    `INSERT INTO batches (id, tenant_id, is_demo_batch, total_classes, price)
     VALUES (7, 1, false, 40, 10000)`
  );
  await db.query(
    `INSERT INTO batch_students (batch_id, student_id, tenant_id, status, access_status, payment_status, paid_amount, due_amount, granted_units)
     SELECT 7, s, 1, 'active', 'locked', 'pending', 0, 10000, 0 FROM generate_series(501, 504) s`
  );
  await db.query(
    `INSERT INTO payments (batch_id, user_id, tenant_id, amount, classes_unlocked, payment_status, payment_type)
     SELECT 7, s, 1, 10000, 40, 'completed', 'full' FROM generate_series(501, 504) s`
  );
  await db.query(
    `INSERT INTO attempt_responses (attempt_id, question_id, is_correct, marks_awarded)
     VALUES (10, 101, null, null), (10, 102, null, null), (10, 103, null, null)`
  );
  await db.query(
    `INSERT INTO assessment_attempts (id, assessment_id, student_id, is_best)
     VALUES (11, 1, 501, false), (12, 1, 502, false),
            (13, 1, 503, false), (14, 1, 501, true)`
  );

  const gradeWrite = gradingHarness.sqlCalls.find((c) => /^UPDATE attempt_responses/.test(flat(c.sql)));
  await db.query(gradeWrite.sql, gradeWrite.params);
  const written = await db.query(
    'SELECT question_id, is_correct, marks_awarded FROM attempt_responses ORDER BY question_id'
  );
  check('grading UPDATE is valid SQL and writes all 3 marks',
    written.rows.length === 3 && Number(written.rows[0].marks_awarded) === 4
      && Number(written.rows[1].marks_awarded) === -1 && Number(written.rows[2].marks_awarded) === 0,
    JSON.stringify(written.rows));

  const isBestWrite = publishHarness.sqlCalls.find((c) => /^UPDATE assessment_attempts[\s\S]*is_best/.test(flat(c.sql)));
  const resultInsert = publishHarness.sqlCalls.find((c) => /^INSERT INTO assessment_results/.test(flat(c.sql)));
  await db.query(isBestWrite.sql, isBestWrite.params);
  await db.query(resultInsert.sql, resultInsert.params);
  const best = await db.query('SELECT id, is_best FROM assessment_attempts ORDER BY id');
  const results = await db.query('SELECT student_id, rank, outcome FROM assessment_results ORDER BY rank');
  check('is_best UPDATE is valid SQL: one best attempt per student',
    best.rows.filter((r) => r.is_best).map((r) => r.id).join(',') === '11,12,13',
    JSON.stringify(best.rows));
  check('results INSERT is valid SQL: 3 ranked rows',
    results.rows.length === 3 && results.rows.map((r) => r.rank).join(',') === '1,2,3'
      && results.rows[0].student_id === 501, JSON.stringify(results.rows));

  for (const call of firstPassCalls) {
    // Includes BEGIN / COMMIT, so the captured locking read is exercised under
    // the same transaction boundary production uses.
    // eslint-disable-next-line no-await-in-loop
    await db.query(call.sql, call.params);
  }
  const reconciled = await db.query(
    'SELECT student_id, payment_status, paid_amount, granted_units FROM batch_students ORDER BY student_id'
  );
  check('all reconcile statements are valid SQL and update all 4 students',
    reconciled.rows.length === 4 && reconciled.rows.every((r) => r.payment_status === 'completed'
      && Number(r.paid_amount) === 10000 && Number(r.granted_units) === 40),
    JSON.stringify(reconciled.rows));
}

(async () => {
  await gradingTests();
  await publishTests();
  await reconcileTests();
  await sqlExecutionTests();
  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
