/**
 * recording-authz.test.cjs — the per-COURSE recording lookup must authorise
 * in constant queries, not one round trip per row.
 *
 * Pinned behaviour (docs/upgrade/08, F6-adjacent N+1):
 *
 *   canReadClassRecordingsBatch()
 *     - the decision tree is IDENTICAL to the single-row canReadClassRecordings:
 *       admin pass, instructor pass, batch-teacher pass, then the student
 *       enrolment ladder (missing → not-enrolled, deactivated →
 *       ACCESS_RESTRICTED, locked non-demo → ACCESS_LOCKED, else pass), then
 *       the deny for any other role
 *     - the relationship lookups run ONCE per SET of classes: N class rows
 *       cost at most one batch_teachers query and one batch_students query,
 *       regardless of N. A regression back to the per-row loop shows up here
 *       as a query count that grows with N.
 *     - an admin set costs ZERO relationship queries.
 *
 *   GET /recordings/course/:courseId (getCourseRecordings)
 *     -25 rows for a student → at most 4 pool calls total (list, teachers,
 *       enrolments, hydrate);25 rows for an admin →2. The old code issued
 *       1–4 calls PER ROW (25–100 calls) plus the two fixed ones.
 *     - when every row is denied, the response still surfaces the most
 *       specific verdict (ACCESS_LOCKED / ACCESS_RESTRICTED / not-enrolled).
 *
 * No database: `src/config/database.js` is replaced from the module cache
 * before the controller is required, as tests/comms.test.cjs does.
 *
 * Run: node tests/recording-authz.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');

// ── Scriptable fake pool ─────────────────────────────────────────────────────
// Every query is recorded so the N+1 assertion can count them, and routed by
// SQL shape to the fixture the scenario needs.
const db = { calls: [], handler: null };
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (sql, params) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      db.calls.push({ sql: flat, params });
      if (!db.handler) throw new Error('test: no database handler installed');
      return db.handler(flat, params || []);
    },
    connect: async () => { throw new Error('test: recording authz must not open a client'); },
  },
};

const recordingController = require('../src/controllers/recordingController');
const { canReadClassRecordingsBatch } = recordingController;

// ── Assertion harness (house style) ─────────────────────────────────────────
let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}
function resetDb(handler) {
  db.calls = [];
  db.handler = handler;
}

function resStub() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.payload = data; return this; },
  };
}

/** Fixture: three classes across two batches. */
const CLASSES = [
  { class_id: 101, batch_id: 11, instructor_id: 500 },
  { class_id: 102, batch_id: 11, instructor_id: 500 },
  { class_id: 103, batch_id: 12, instructor_id: 501 },
];

const TEACHER_OF_11 = { role: 'teacher', id: 700 };
const STRANGER = { role: 'teacher', id: 701 };
const STUDENT = { role: 'student', id: 800 };
const ADMIN = { role: 'admin', id: 1 };
const INSTRUCTOR = { role: 'teacher', id: 500 };

/** Route the fake pool by SQL shape for the batched authorizer. */
function authzHandler({ taughtBatches = [], enrollments = [] } = {}) {
  return (sql) => {
    if (sql.includes('FROM batch_teachers')) {
      return { rows: taughtBatches.map((b) => ({ batch_id: b })) };
    }
    if (sql.includes('FROM batch_students')) {
      return { rows: enrollments };
    }
    if (sql.includes('FROM live_classes WHERE id = $1')) {
      return { rows: [{ batch_id: 11, instructor_id: 500 }] };
    }
    throw new Error(`test: unexpected query: ${sql}`);
  };
}

async function batchTests() {
  console.log('\n1. canReadClassRecordingsBatch — decision tree parity');

  resetDb(authzHandler());
  let v = await canReadClassRecordingsBatch(ADMIN, CLASSES);
  check('admin: every class allowed', CLASSES.every((c) => v.get(String(c.class_id)).ok === true));
  check('admin: zero relationship queries', db.calls.length === 0, `got ${db.calls.length}`);

  resetDb(authzHandler());
  v = await canReadClassRecordingsBatch(INSTRUCTOR, CLASSES);
  check('instructor: own classes allowed, stranger batch denied',
    v.get('101').ok === true && v.get('102').ok === true && v.get('103').ok === false);
  check('instructor: deny reason is the generic Access denied',
    v.get('103').error === 'Access denied' && v.get('103').status === 403);

  resetDb(authzHandler({ taughtBatches: [11] }));
  v = await canReadClassRecordingsBatch(TEACHER_OF_11, CLASSES);
  check('batch teacher: taught batch allowed, other batch denied',
    v.get('101').ok === true && v.get('102').ok === true && v.get('103').ok === false);

  resetDb(authzHandler({ enrollments: [{ batch_id: 11, status: 'active', access_status: 'ok', is_demo_batch: false }] }));
  v = await canReadClassRecordingsBatch(STUDENT, CLASSES);
  check('student: enrolled batch allowed, other batch not-enrolled',
    v.get('101').ok === true && v.get('103').error === 'Not enrolled in this batch');

  resetDb(authzHandler({ enrollments: [{ batch_id: 11, status: 'deactivated', access_status: 'ok', is_demo_batch: false }] }));
  v = await canReadClassRecordingsBatch(STUDENT, CLASSES);
  check('student: deactivated → ACCESS_RESTRICTED with the contact message',
    v.get('101').code === 'ACCESS_RESTRICTED'
    && v.get('101').error.includes('restricted from this batch'));

  resetDb(authzHandler({ enrollments: [{ batch_id: 11, status: 'active', access_status: 'locked', is_demo_batch: false }] }));
  v = await canReadClassRecordingsBatch(STUDENT, CLASSES);
  check('student: locked non-demo → ACCESS_LOCKED', v.get('101').code === 'ACCESS_LOCKED');

  resetDb(authzHandler({ enrollments: [{ batch_id: 11, status: 'active', access_status: 'locked', is_demo_batch: true }] }));
  v = await canReadClassRecordingsBatch(STUDENT, CLASSES);
  check('student: locked DEMO batch still passes', v.get('101').ok === true);

  resetDb(authzHandler({ enrollments: [{ batch_id: 11, status: 'completed', access_status: 'locked', is_demo_batch: false }] }));
  v = await canReadClassRecordingsBatch(STUDENT, CLASSES);
  check('student: completed status ignores the lock', v.get('101').ok === true);

  const noBatch = [{ class_id: 200, batch_id: null, instructor_id: 599 }];
  resetDb(authzHandler());
  v = await canReadClassRecordingsBatch(STUDENT, noBatch);
  check('student: class without a batch → Access denied', v.get('200').error === 'Access denied');

  console.log('\n2. canReadClassRecordingsBatch — constant queries for N rows');

  const many = Array.from({ length: 50 }, (_, i) => ({
    class_id: 1000 + i,
    batch_id: (i % 2) + 11,
    instructor_id: 500,
  }));

  resetDb(authzHandler({ taughtBatches: [11], enrollments: [{ batch_id: 11, status: 'active', access_status: 'ok', is_demo_batch: false }] }));
  v = await canReadClassRecordingsBatch(TEACHER_OF_11, many);
  const teacherCalls = db.calls.length;
  check('teacher: 50 rows cost exactly 1 relationship query', teacherCalls === 1, `got ${teacherCalls}`);
  check('teacher: verdicts produced for all 50 rows', v.size === 50, `got ${v.size}`);

  resetDb(authzHandler({ enrollments: [{ batch_id: 11, status: 'active', access_status: 'ok', is_demo_batch: false }] }));
  v = await canReadClassRecordingsBatch(STUDENT, many);
  const studentCalls = db.calls.length;
  check('student: 50 rows cost exactly 2 relationship queries', studentCalls === 2, `got ${studentCalls}`);
  check('student: batch-12 rows denied as not-enrolled', v.get('1001').error === 'Not enrolled in this batch');
}

async function handlerTests() {
  console.log('\n3. getCourseRecordings — query budget and denied-reason surfacing');

  const rows = Array.from({ length: 25 }, (_, i) => ({
    id: 9000 + i,
    class_id: 1000 + i,
    batch_id: 11,
    instructor_id: 500,
  }));

  // Admin path: list + hydrate only.
  resetDb((sql) => {
    if (sql.includes('lc.course_id = $1')) return { rows };
    if (sql.includes('cr.id = ANY')) return { rows: rows.map((r) => ({ ...r, class_title: 'T', scheduled_at: null })) };
    throw new Error(`test: unexpected query: ${sql}`);
  });
  let res = resStub();
  await recordingController.getCourseRecordings(
    { user: ADMIN, params: { courseId: 5 } },
    res
  );
  check('admin: 25 rows → exactly 2 queries (list + hydrate)',
    db.calls.length === 2, `got ${db.calls.length}`);
  check('admin: 25 rows returned', res.payload && res.payload.recordings.length === 25);

  // Student path: list + teachers + enrolments + hydrate =4, NOT 25+.
  const enroll = [{ batch_id: 11, status: 'active', access_status: 'ok', is_demo_batch: false }];
  resetDb((sql) => {
    if (sql.includes('lc.course_id = $1')) return { rows };
    if (sql.includes('FROM batch_teachers')) return { rows: [] };
    if (sql.includes('FROM batch_students')) return { rows: enroll };
    if (sql.includes('cr.id = ANY')) return { rows: rows.map((r) => ({ ...r, class_title: 'T', scheduled_at: null })) };
    throw new Error(`test: unexpected query: ${sql}`);
  });
  res = resStub();
  await recordingController.getCourseRecordings(
    { user: STUDENT, params: { courseId: 5 } },
    res
  );
  check('student: 25 rows → exactly 4 queries (list + 2 relationship + hydrate)',
    db.calls.length === 4, `got ${db.calls.length}`);
  check('student: enrolled rows returned', res.payload && res.payload.recordings.length === 25);

  // All-denied: the specific reason must survive to the response.
  resetDb((sql) => {
    if (sql.includes('lc.course_id = $1')) return { rows };
    if (sql.includes('FROM batch_teachers')) return { rows: [] };
    if (sql.includes('FROM batch_students')) return { rows: [] };
    throw new Error(`test: unexpected query: ${sql}`);
  });
  res = resStub();
  await recordingController.getCourseRecordings(
    { user: STUDENT, params: { courseId: 5 } },
    res
  );
  check('all-denied: 403 with the not-enrolled reason (not a generic deny)',
    res.statusCode === 403 && res.payload.error === 'Not enrolled in this batch',
    `got ${res.statusCode}/${JSON.stringify(res.payload)}`);
  check('all-denied: no hydrate query ran', !db.calls.some((c) => c.sql.includes('cr.id = ANY')));

  // Single-row helper still behaves (delegated callers: files, streaming, AI).
  resetDb((sql) => {
    if (sql.includes('FROM live_classes WHERE id = $1')) return { rows: [{ batch_id: 11, instructor_id: 500 }] };
    if (sql.includes('FROM batch_teachers')) return { rows: [{ batch_id: 11 }] };
    throw new Error(`test: unexpected query: ${sql}`);
  });
  const single = await recordingController.canReadClassRecordings(TEACHER_OF_11, 101);
  check('single-row helper: taught batch still passes', single.ok === true);

  resetDb((sql) => {
    if (sql.includes('FROM live_classes WHERE id = $1')) return { rows: [] };
    throw new Error(`test: unexpected query: ${sql}`);
  });
  const missing = await recordingController.canReadClassRecordings(ADMIN, 404);
  check('single-row helper: unknown class still 404s',
    missing.ok === false && missing.status === 404);
}

(async () => {
  await batchTests();
  await handlerTests();

  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
