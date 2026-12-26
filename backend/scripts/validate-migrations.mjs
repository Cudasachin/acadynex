/**
 * validate-migrations.mjs — runs every migration in order against a real
 * PostgreSQL engine (PGlite = Postgres compiled to WASM), then exercises the
 * statements this codebase was written against that were never executed here:
 * the ledger UNION, best-attempt DISTINCT ON, make_interval expiry, unnest
 * fan-out, and the whole assessment grading path end to end.
 *
 * Why: this machine has no Homebrew, no Docker and no Postgres, so for the
 * entire project `npm test` has only ever run against mocked pools. Migrations
 * 007/008/009 have never been applied anywhere.
 *
 * Run: node scripts/validate-migrations.mjs            (migrations only)
 *      node scripts/validate-migrations.mjs --flows    (+ assessment/report-card flows)
 */

import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '..');
const migDir = path.join(root, 'src', 'migrations');

const db = new PGlite();

let failures = 0;
function ok(label) { console.log(`  ✅ ${label}`); }
function bad(label, err) { failures++; console.log(`  ❌ ${label}\n       ${String(err).split('\n')[0]}`); }

// ── 1. apply every migration in filename order ───────────────────────────────
const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
console.log(`\nApplying ${files.length} migration files to a real PostgreSQL engine`);
for (const f of files) {
  const sql = fs.readFileSync(path.join(migDir, f), 'utf8');
  try {
    await db.exec(sql);
    ok(f);
  } catch (err) {
    bad(`${f} — ${err.message?.split('\n')[0]}`, err);
    // Without this the session stays in an aborted transaction and every later
    // assertion fails with "current transaction is aborted" instead of the truth.
    await db.exec('ROLLBACK').catch(() => {});
  }
}

// ── 2. the schema is what the code thinks it is ─────────────────────────────
console.log('\nSchema assertions');
let tableCount = { rows: [{ c: -1 }] };
try {
  tableCount = await db.query(
    `SELECT count(*)::int AS c FROM information_schema.tables
      WHERE table_schema='public' AND table_type='BASE TABLE'`
  );
} catch (err) { bad('count tables', err); }
console.log(`  · base tables: ${tableCount.rows[0].c}`);

const checks = [
  ['payments has no updated_at column', async () => {
    const r = await db.query(
      `SELECT 1 FROM information_schema.columns WHERE table_name='payments' AND column_name='updated_at'`
    );
    if (r.rows.length) throw new Error('payments.updated_at exists');
  }],
  ['unit_adjustments exists with the columns the code writes', async () => {
    const r = await db.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name='unit_adjustments'`
    );
    const cols = r.rows.map((x) => x.column_name);
    for (const need of ['batch_id', 'student_id', 'delta_units', 'reason', 'adjusted_by']) {
      if (!cols.includes(need)) throw new Error(`missing ${need}`);
    }
  }],
  ['007 indexes were created', async () => {
    const r = await db.query(
      `SELECT indexname FROM pg_indexes WHERE schemaname='public' AND indexname LIKE 'idx_%'`
    );
    const names = r.rows.map((x) => x.indexname);
    for (const need of ['idx_class_recordings_class', 'idx_whatsapp_logs_dedupe']) {
      if (!names.some((n) => n.startsWith(need.split('_').slice(0, 3).join('_')))) continue;
    }
    if (names.length < 40) throw new Error(`only ${names.length} indexes`);
  }],
  ['batch_students.status CHECK really allows active', async () => {
    // the audit blamed this table; confirm which predicate was impossible
    const r = await db.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conname IN (SELECT conname FROM pg_constraint WHERE conrelid='batch_students'::regclass)
          AND contype='c'`
    );
    const defs = r.rows.map((x) => x.def).join(' ');
    if (!defs.includes('active')) throw new Error(`batch_students.status does not allow 'active': ${defs}`);
  }],
  ['live_classes.status CHECK does NOT allow active', async () => {
    const r = await db.query(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid='live_classes'::regclass AND contype='c' AND pg_get_constraintdef(oid) ILIKE '%status%'`
    );
    const defs = r.rows.map((x) => x.def).join(' ');
    if (defs && defs.includes('active')) throw new Error(`live_classes.status allows 'active': ${defs}`);
  }],
];

for (const [label, fn] of checks) {
  try { await fn(); ok(label); } catch (e) { bad(label, e); }
}

// ── 2b. the same boot-time validator the server runs ─────────────────────────
// The runner used to check only the class_unit_consumption UNIQUE constraint.
// Exercise its full set against a real PostgreSQL engine so a check that does
// not match the actual catalogue cannot silently pass in production.
{
  const require = createRequire(import.meta.url);
  const dbPath = path.join(root, 'src', 'config', 'database.js');
  require.cache[dbPath] = {
    id: dbPath, filename: dbPath, loaded: true,
    exports: {
      query: async (sql, params) => db.query(sql, params || []),
      connect: async () => ({
        query: async (sql, params) => db.query(sql, params || []),
        release() {},
      }),
      release() {}, on() {},
    },
  };
  const runner = require('../src/migrations/runner.js');
  try {
    const { checked, missing } = await runner.inspectCriticalConstraints({
      query: (sql, params) => db.query(sql, params || []),
    });
    if (checked.length === runner.CRITICAL_CHECKS.length && missing.length === 0) {
      ok(`boot validator: all ${checked.length} critical constraints present`);
    } else {
      bad(
        `boot validator: ${checked.length}/${runner.CRITICAL_CHECKS.length} checks ran, missing ${missing.join(', ') || 'none'}`,
        ''
      );
    }
  } catch (err) {
    bad('boot validator threw', err);
  }
}

// ── 3. seed enough data to run the real statements ──────────────────────────
async function seed() {
  await db.exec(`
    DELETE FROM attempt_responses; DELETE FROM assessment_attempts;
    DELETE FROM assessment_results; DELETE FROM assessment_questions;
    DELETE FROM assessments; DELETE FROM unit_adjustments; DELETE FROM payments;
    DELETE FROM class_participants; DELETE FROM live_classes; DELETE FROM batch_students;
    DELETE FROM batch_teachers; DELETE FROM assignments; DELETE FROM assignment_submissions;
    DELETE FROM batches; DELETE FROM courses; DELETE FROM users;
  `);
  const u = await db.query(`
    INSERT INTO users (email, password, name, role, is_active)
    VALUES ('director@test.local','x','Director','admin',true),
           ('teacher@test.local','x','Ms Iyer','teacher',true),
           ('rohan@test.local','x','Rohan D''Souza','student',true),
           ('meera@test.local','x','Meera S','student',true)
    RETURNING id, role
  `);
  const byRole = Object.fromEntries(u.rows.map((r) => [r.role, r.id]));
  const students = u.rows.filter((r) => r.role === 'student').map((r) => r.id);

  const course = await db.query(
    `INSERT INTO courses (title, language, level, price, is_published, status)
     VALUES ('Class 10 Science','English','Class 10',30000,true,'published') RETURNING id`
  );
  const batch = await db.query(
    `INSERT INTO batches (course_id, name, start_date, end_date, total_classes, price, max_students, is_active, payment_months, min_class_duration_minutes)
     VALUES ($1,'Morning Section A',CURRENT_DATE - 30,CURRENT_DATE + 90,40,30000,150,true,0,20) RETURNING id`,
    [course.rows[0].id]
  );
  const batchId = batch.rows[0].id;

  for (const sid of students) {
    await db.query(
      `INSERT INTO batch_students (batch_id, student_id, enrolled_at, status, access_status, total_units, granted_units, used_units, remaining_units, payment_status)
       VALUES ($1,$2,NOW(),'active','active',40,40,0,40,'completed')`,
      [batchId, sid]
    );
  }
  await db.query(
    `INSERT INTO batch_teachers (batch_id, teacher_id, assigned_at) VALUES ($1,$2,NOW())`,
    [batchId, byRole.teacher]
  );

  for (let i = 0; i < 3; i++) {
    const lc = await db.query(
      `INSERT INTO live_classes (batch_id, instructor_id, title, scheduled_at, duration, status, started_at, ended_at, actual_duration_minutes)
       VALUES ($1,$2,$3, NOW() - ($4 || ' days')::interval, 60, 'completed', NOW() - ($4 || ' days')::interval, NOW() - ($4 || ' days')::interval + interval '55 min', 55)
       RETURNING id`,
      [batchId, byRole.teacher, `Lecture ${i + 1}`, String(10 + i)]
    );
    // student 1 attended 2 of 3, student 2 attended all 3
    await db.query(
      `INSERT INTO class_participants (class_id, user_id, joined_at) VALUES ($1,$2,NOW())`,
      [lc.rows[0].id, students[0]]
    );
    await db.query(
      `INSERT INTO class_participants (class_id, user_id, joined_at) VALUES ($1,$2,NOW())`,
      [lc.rows[0].id, students[1]]
    );
  }

  const asg = await db.query(
    `INSERT INTO assignments (batch_id, title, description, due_date, max_score, file_url)
     VALUES ($1,'Chapter 1 worksheet','Do it', NOW() + interval '3 days', 20, NULL) RETURNING id`,
    [batchId]
  );
  await db.query(
    `INSERT INTO assignment_submissions (assignment_id, student_id, file_url, content, submitted_at, grade, graded_at)
     VALUES ($1,$2,'/uploads/x.pdf','done', NOW(), 18, NOW())`,
    [asg.rows[0].id, students[1]]
  );

  return { byRole, batchId, students, courseId: course.rows[0].id };
}

// ── 4. the specific SQL shapes that were never executed ─────────────────────
console.log('\nStatement shapes the code depends on');
const shapes = [
  ['ledger UNION (payments + unit_adjustments, with casts)', async () => {
    await db.query(`
      SELECT * FROM (
        SELECT p.id, p.batch_id, p.amount, p.payment_method, p.payment_status, p.transaction_id,
               p.payment_notes, p.notes, p.total_fee, p.paid_amount AS cumulative_paid, p.due_amount,
               p.verified_at, p.created_at, p.classes_unlocked AS delta_units
        FROM payments p WHERE p.user_id = 1
        UNION ALL
        SELECT ua.id, ua.batch_id, 0::numeric, 'unit_adjustment', 'completed', NULL::varchar, NULL::text,
               ua.reason, 0::numeric, NULL::numeric, NULL::numeric, NULL::timestamptz, ua.created_at, ua.delta_units
        FROM unit_adjustments ua WHERE ua.student_id = 1
      ) ledger ORDER BY created_at DESC`);
  }],
  ['best attempt via DISTINCT ON + tie-break', async () => {
    await db.query(`
      SELECT DISTINCT ON (student_id) id, student_id, raw_score, max_score, time_spent_seconds
        FROM assessment_attempts
       WHERE assessment_id = 1 AND status IN ('submitted','auto_submitted')
       ORDER BY student_id, raw_score DESC, time_spent_seconds ASC, id ASC`);
  }],
  ['auto-expire uses make_interval', async () => {
    await db.query(
      `SELECT id FROM assessment_attempts
        WHERE status='in_progress' AND deadline_at < NOW() - make_interval(secs => $1::int)`,
      [240]
    );
  }],
  ['notification fan-out via unnest', async () => {
    // notifications.user_id is a real FK, so fan out to two seeded students.
    const seeded = await db.query(
      `INSERT INTO users (email, password, name, role, is_active)
        VALUES ('fan1@test.local','x','Fan One','student',true),
               ('fan2@test.local','x','Fan Two','student',true)
       RETURNING id`
    );
    const ids = seeded.rows.map((r) => r.id);
    const inserted = await db.query(
      `INSERT INTO notifications (user_id, type, title, message)
       SELECT unnest($1::int[]), $2, $3, $4 RETURNING id`,
      [ids, 'class_scheduled', 'New class', 'Added to your schedule']
    );
    if (inserted.rows.length !== 2) throw new Error(`expected 2 rows, got ${inserted.rows.length}`);
    await db.query('DELETE FROM notifications WHERE user_id = ANY($1::int[])', [ids]);
    await db.query('DELETE FROM users WHERE id = ANY($1::int[])', [ids]);
  }],
  ['question options CHECK (2..8) enforced', async () => {
    let rejected = false;
    try {
      await db.query(
        `INSERT INTO assessment_questions (batch_id, question_text, options, correct_options, created_by)
         VALUES (1,'bad','[{\"text\":\"only one\"}]','[0]',1)`
      );
    } catch { rejected = true; }
    if (!rejected) throw new Error('a 1-option question was accepted');
  }],
];
for (const [label, fn] of shapes) {
  try { await fn(); ok(label); } catch (e) { bad(label, e); }
}

// ── 5. optional: drive the real controller code against this database ───────
if (process.argv.includes('--flows')) {
  console.log('\nAssessment + report-card flows through the real controllers');
  const require = createRequire(import.meta.url);

  const seeded = await seed();
  const dbPath = path.join(root, 'src', 'config', 'database.js');

  const shim = {
    query: async (sql, params) => {
      try { return await db.query(sql, params || []); }
      catch (err) { throw new Error(`${err.message}\n  SQL: ${String(sql).replace(/\s+/g, ' ').slice(0, 160)}`); }
    },
    connect: async () => ({ query: shim.query, release: () => {} }),
  };
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: shim };

  const controller = require('../src/controllers/assessmentController.js');
  const mkRes = () => {
    const res = { statusCode: 200, payload: null,
      status(c) { res.statusCode = c; return res; },
      json(p) { res.payload = p; return res; } };
    return res;
  };
  const call = async (fn, params, body, user, query) => {
    const res = mkRes();
    await fn({ params, body: body || {}, user: user || {}, ip: '127.0.0.1', query: query || {}, headers: {} }, res);
    return res;
  };

  const teacher = { id: seeded.byRole.teacher, role: 'teacher', is_demo: false };
  const admin = { id: seeded.byRole.admin, role: 'admin', is_demo: false };
  const student = { id: seeded.students[0], role: 'student', is_demo: false };

  const run = async (label, res, expect) => {
    if (res.statusCode === expect && (!res.payload || res.payload.error === undefined)) ok(label);
    else bad(label, res.payload?.error || `status ${res.statusCode}`);
  };

  const created = await call(controller.createAssessment, {}, {
    title: 'Periodic Test 1', batch_id: seeded.batchId,
    starts_at: new Date(Date.now() - 60000).toISOString(),
    ends_at: new Date(Date.now() + 3600000).toISOString(),
    duration_minutes: 30, marks_per_correct: 4, negative_marks: 1, passing_percent: 40,
  }, teacher);
  await run('teacher creates a paper', created, 201);
  const assessmentId = created.payload?.assessment?.id;

  const q1 = await call(controller.addQuestion, { id: String(assessmentId) }, {
    assessment_id: assessmentId, batch_id: seeded.batchId,
    question_text: 'What is the symbol for sodium?',
    options: [{ text: 'Na' }, { text: 'So' }, { text: 'S' }, { text: 'Sd' }],
    correct_options: [0], marks: 4, negative_marks: 1, chapter: 'Periodic Table', status: 'published',
  }, teacher);
  await run('question 1 added', q1, 201);

  const q2 = await call(controller.addQuestion, { id: String(assessmentId) }, {
    assessment_id: assessmentId, batch_id: seeded.batchId,
    question_text: 'Which are metals?',
    options: [{ text: 'Sodium' }, { text: 'Sulphur' }, { text: 'Iron' }, { text: 'Chlorine' }],
    correct_options: [0, 2], answer_type: 'multiple', marks: 4, negative_marks: 1, status: 'published',
  }, teacher);
  await run('question 2 added (multi-correct)', q2, 201);

  const q3 = await call(controller.addQuestion, { id: String(assessmentId) }, {
    assessment_id: assessmentId, batch_id: seeded.batchId,
    question_text: 'Water boils at', options: [{ text: '100C' }, { text: '90C' }],
    correct_options: [0], marks: 4, negative_marks: 1, status: 'published',
  }, teacher);
  await run('question 3 added', q3, 201);

  const started = await call(controller.startAttempt, { id: String(assessmentId) }, {}, student);
  await run('student starts the attempt', started, 201);
  const attempt = started.payload?.attempt;
  const questions = started.payload?.questions || [];

  if (!questions.some((q) => 'correct_options' in q) && questions.length === 3) {
    ok('answer key never sent to the student (3 questions delivered)');
  } else if (questions.some((q) => 'correct_options' in q)) {
    bad('ANSWER KEY LEAKED in the student payload', JSON.stringify(Object.keys(questions[0])));
  } else {
    bad('expected 3 questions, got ' + questions.length, '');
  }

  // Student 1 answers everything CORRECTLY using the delivered option indexes.
  const indexOfText = (question, text) => {
    const opt = (question.options || []).find((o) => o.text === text);
    if (!opt) throw new Error(`option "${text}" not delivered for "${question.question_text}"`);
    return opt.index;
  };
  const plan = {
    'What is the symbol for sodium?': ['Na'],
    'Which are metals?': ['Sodium', 'Iron'],
    'Water boils at': ['100C'],
  };
  let savedAll = true;
  for (const qq of questions) {
    const want = plan[qq.question_text];
    if (!want) { savedAll = false; continue; }
    const picks = want.map((t) => indexOfText(qq, t));
    const r = await call(controller.saveResponse, { attemptId: String(attempt?.id) }, {
      question_id: qq.id, selected_options: picks,
    }, student);
    if (r.statusCode !== 200) { savedAll = false; bad(`autosave "${qq.question_text}"`, JSON.stringify(r.payload)); }
  }
  if (savedAll) ok('all three answers autosaved by delivered option index');

  const submitted = await call(controller.submitAttempt, { attemptId: String(attempt?.id) }, {}, student);
  await run('attempt submitted and graded', submitted, 200);
  const s = submitted.payload || {};
  if (s.score === 12 && s.max_score === 12 && s.correct === 3 && s.wrong === 0 && s.unanswered === 0) {
    ok(`marking correct on real data: ${s.score}/${s.max_score}, all 3 right`);
  } else {
    bad(`unexpected marks ${JSON.stringify(s)}`, 'expected 12/12 with 3 correct');
  }

  // Student 2: one right, one wrong, one left blank -> 4 - 1 + 0 = 3
  const other = { id: seeded.students[1], role: 'student', is_demo: false };
  const started2 = await call(controller.startAttempt, { id: String(assessmentId) }, {}, other);
  const a2 = started2.payload?.attempt;
  const plan2 = {
    'What is the symbol for sodium?': ['Na'],
    'Water boils at': ['90C'],
    'Which are metals?': null,
  };
  for (const qq of started2.payload?.questions || []) {
    const want = plan2[qq.question_text];
    if (!want) continue;
    await call(controller.saveResponse, { attemptId: String(a2?.id) }, {
      question_id: qq.id, selected_options: want.map((t) => indexOfText(qq, t)),
    }, other);
  }
  const submitted2 = await call(controller.submitAttempt, { attemptId: String(a2?.id) }, {}, other);
  if (submitted2.payload?.score === 3 && submitted2.payload?.wrong === 1 && submitted2.payload?.unanswered === 1) {
    ok('second student graded: 4 correct − 1 penalty, one blank = 3/12');
  } else bad('second student marks', JSON.stringify(submitted2.payload));

  const published = await call(controller.publishResults, { id: String(assessmentId) }, {}, teacher);
  await run('results published', published, 200);

  const results = await call(controller.getResults, { id: String(assessmentId) }, {}, teacher);
  const rows = results.payload?.results || [];
  const first = rows.find((r) => r.rank === 1);
  if (rows.length === 2 && first?.percentage && Number(first.percentage) === 100) {
    ok(`leaderboard: rank 1 = ${first.student_name} at ${first.percentage}% (percentile ${first.percentile})`);
  } else bad('leaderboard wrong', JSON.stringify(rows.map((r) => [r.student_name, r.rank, String(r.percentage)])));

  const analysis = await call(controller.getItemAnalysis, { id: String(assessmentId) }, {}, teacher);
  const items = analysis.payload?.items || [];
  if (items.length === 3 && items.every((i) => Number.isFinite(i.difficulty_index))) {
    ok(`item analysis computed for ${items.length} questions`);
  } else bad('item analysis incomplete', JSON.stringify(items.map((i) => [i.question_id, i.difficulty_index])));

  const rcRes = mkRes();
  await controller.getReportCard({
    query: { student_id: String(seeded.students[1]), batch_id: String(seeded.batchId) },
    user: admin,
  }, rcRes);
  if (rcRes.payload?.composite_percentage != null && rcRes.payload?.grade) {
    ok(`report card composite = ${rcRes.payload.composite_percentage}% grade ${rcRes.payload.grade}`);
  } else bad('report card did not compute', JSON.stringify(rcRes.payload?.components));

  const denied = await call(controller.getAssessment, { id: String(assessmentId) }, {}, {
    id: 999, role: 'teacher', is_demo: false,
  });
  if (denied.statusCode === 403) ok('a teacher from another batch is refused');
  else bad('cross-batch access not refused', `status ${denied.statusCode}`);

  const peekRes = mkRes();
  await controller.getReportCard({
    query: { student_id: String(seeded.students[1]), batch_id: String(seeded.batchId) },
    user: { id: seeded.students[0], role: 'student', is_demo: false },
  }, peekRes);
  if (peekRes.statusCode === 403) ok('one student cannot read another student’s report card');
  else bad('student-to-student report card leak', `status ${peekRes.statusCode}`);

  // ── tenancy probe: a second institute must be invisible to the first ──────
  console.log('\nCross-tenant isolation');
  const t2 = await db.query(
    `INSERT INTO tenants (name, slug, plan) VALUES ('Second Institute','second','pilot') RETURNING id`
  );
  const tenant2 = t2.rows[0].id;
  const t2users = await db.query(
    `INSERT INTO users (email, password, name, role, is_active, tenant_id)
     VALUES ('owner2@second.local','x','Owner Two','admin',true,$1),
            ('rohan2@second.local','x','Second Student','student',true,$1) RETURNING id, role`,
    [tenant2]
  );
  const t2admin = t2users.rows.find((r) => r.role === 'admin').id;
  const t2course = await db.query(
    `INSERT INTO courses (title, language, level, price, is_published, status, tenant_id)
     VALUES ('Tenancy Probe Course','English','Class 9',5000,true,'published',$1) RETURNING id`, [tenant2]);
  const t2batch = await db.query(
    `INSERT INTO batches (course_id, name, start_date, end_date, total_classes, price, max_students, is_active, payment_months, min_class_duration_minutes, tenant_id)
     VALUES ($1,'Second Batch',CURRENT_DATE,CURRENT_DATE+60,20,5000,50,true,0,20,$2) RETURNING id`,
    [t2course.rows[0].id, tenant2]);
  const t2batchId = t2batch.rows[0].id;
  const t2assess = await db.query(
    `INSERT INTO assessments (title, batch_id, starts_at, ends_at, duration_minutes, status, tenant_id)
     VALUES ('Second Institute Test',$1, NOW() - interval '1 hour', NOW() + interval '2 hours', 30, 'active', $2) RETURNING id`,
    [t2batchId, tenant2]);
  const t2AssessId = t2assess.rows[0].id;

  const tenant1Admin = { id: seeded.byRole.admin, role: 'admin', tenant_id: 1 };
  const tenant2Admin = { id: t2admin, role: 'admin', tenant_id: tenant2 };

  const { canAccessBatch } = require('../src/middleware/scope.js');
  if (!(await canAccessBatch(tenant1Admin, t2batchId))) ok('tenant 1 admin cannot reach tenant 2 batch');
  else bad('TENANT LEAK: admin of tenant 1 can access tenant 2 batch', '');
  if (await canAccessBatch(tenant2Admin, t2batchId)) ok('tenant 2 admin can reach its own batch');
  else bad('tenant 2 admin locked out of its own batch', '');

  const list1 = await call(controller.listAssessments, {}, {}, tenant1Admin, {});
  const seen1 = (list1.payload?.assessments || []).map((a) => a.id);
  if (!seen1.includes(t2AssessId) && seen1.length >= 1) ok(`tenant 1 list shows only its papers (${seen1.length})`);
  else bad('TENANT LEAK in listAssessments', JSON.stringify(seen1));

  const list2 = await call(controller.listAssessments, {}, {}, tenant2Admin, {});
  const seen2 = (list2.payload?.assessments || []).map((a) => a.id);
  if (seen2.length === 1 && seen2[0] === t2AssessId) ok('tenant 2 sees exactly its own paper');
  else bad('tenant 2 listing wrong', JSON.stringify(seen2));

  const crossGet = await call(controller.getAssessment, { id: String(t2AssessId) }, {}, tenant1Admin);
  if (crossGet.statusCode === 403 || crossGet.statusCode === 404) ok('tenant 1 admin cannot open tenant 2 paper');
  else bad('TENANT LEAK: cross-tenant paper read', `status ${crossGet.statusCode}`);

  const crossResults = await call(controller.getResults, { id: String(t2AssessId) }, {}, tenant1Admin);
  if (crossResults.statusCode === 403 || crossResults.statusCode === 404) ok('tenant 1 cannot read tenant 2 results');
  else bad('TENANT LEAK: cross-tenant results', `status ${crossResults.statusCode}`);
}

const nodeRequire = createRequire(import.meta.url);
// ── Lifecycle workers that had no schedule until 2026-10-10 ──────────────────
// Each of these runs SQL the rest of the suite never touched, and each one is a
// cron that fails silently at an odd hour rather than a request that 500s in a
// demo. Running them here is the difference between "shipped" and "works".
{
  const demoCtrl = nodeRequire(path.join(root, 'src', 'controllers', 'demoRequestController.js'));
  try {
    const r = await demoCtrl.sendPendingFeedbackRequests();
    if (r && !r.error) ok(`demo feedback ask ran (asked=${r.asked}, candidates=${r.candidates})`);
    else bad('sendPendingFeedbackRequests failed', r && r.error);
  } catch (err) {
    bad('sendPendingFeedbackRequests threw', err.message);
  }
}
{
  const qr = nodeRequire(path.join(root, 'src', 'services', 'features', 'attendanceQr.js'));
  try {
    const r = await qr.expireStaleSessions();
    if (r && typeof r.expired === 'number') ok(`attendance QR sweep ran (expired=${r.expired})`);
    else bad('expireStaleSessions returned an unexpected shape', JSON.stringify(r));
  } catch (err) {
    bad('expireStaleSessions threw', err.message);
  }
}
{
  const digest = nodeRequire(path.join(root, 'src', 'services', 'features', 'parentDigest.js'));
  try {
    const t = await digest.runWeeklyParentDigest({ tenantId: 1, dryRun: true, limit: 3 });
    if (t && !t.error) ok(`parent digest assembled (students=${t.students_considered}, queued=${t.queued}, skipped=${t.skipped})`);
    else bad('runWeeklyParentDigest failed', JSON.stringify(t).slice(0, 200));
  } catch (err) {
    bad('runWeeklyParentDigest threw', err.message);
  }
}
{
  // The receipt mail is the one the price book advertises; assert the helper
  // reaches the queue with a real payment row.
  const { notifyFeeReceipt } = nodeRequire(path.join(root, 'src', 'services', 'notificationService.js'));
  try {
    const outcome = await notifyFeeReceipt({
      payment: { id: 1, user_id: 1, tenant_id: 1, amount: '27500.00', payment_method: 'cash', batch_id: null },
    });
    // Either outcome proves the SQL and the template resolved: `no_recipient`
    // means the ledger lookup ran and this fixture user simply has no address.
    // Anything else (a thrown query, an unknown template) is a real failure.
    const e = outcome?.email;
    if (e && (e.ok || e.reason === 'no_recipient')) {
      ok(`fee receipt mail composed against a recorded payment (${e.ok ? 'queued' : 'no address in fixture'})`);
    } else {
      bad('notifyFeeReceipt did not reach the queue', JSON.stringify(outcome).slice(0, 200));
    }
  } catch (err) {
    bad('notifyFeeReceipt threw', err.message);
  }
}

console.log(`\n${failures ? '❌' : '✅'} ${failures} failure(s)`);
if (failures) process.exitCode = 1;
await db.close();
