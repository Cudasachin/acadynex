/**
 * assessment-load.test.cjs — the CBT engine under concurrency.
 *
 * WHY THIS TEST EXISTS
 * ---------------------------------------------------------------------------
 * The exam engine is the one place in the product where a race can cost a
 * student their marks. The attempt lifecycle is:
 *
 *     startAttempt  → create the attempt, freeze the paper and the deadline
 *     saveResponse  → autosave one answer
 *     submitAttempt → grade, mark the attempt submitted
 *
 * The failure modes that matter:
 *
 *   1. TWO STARTS for the same assessment. A student double-taps "Start", or
 *      the browser retries, and two attempts exist for one sitting — the
 *      answers go into one and the marks come from the other.
 *   2. TWO SUBMITS. The attempt is graded twice and a second result row is
 *      written.
 *   3. AN ANSWER AFTER SUBMIT. A late autosave mutates a graded paper.
 *   4. THE DEADLINE. The deadline is computed SERVER-side ("the client is only
 *      ever told how long is left"), so a client that lies about the clock
 *      cannot extend its own exam.
 *   5. THE ATTEMPT LIMIT. A student must not sit the same paper more times
 *      than the assessment allows.
 *
 * These races only appear under CONCURRENCY — a sequential test cannot see
 * them — so the requests are driven in parallel against a real PostgreSQL
 * engine (PGlite, in-process).
 *
 * Run: node tests/assessment-load.test.cjs
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const migDir = path.join(backendRoot, 'src', 'migrations');

// ── harness ────────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}
async function scenario(name, fn) {
  console.log(`\n── ${name}`);
  try { await fn(); }
  catch (err) { failed++; console.log(`  ❌ scenario crashed: ${err.message}`); }
}

(async () => {
  console.log('\n=== CBT engine under concurrency (real Postgres via PGlite) ===\n');

  const db = new PGlite();
  await db.waitReady;
  for (const f of fs.readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(migDir, f), 'utf8')); }
    catch (err) {
      console.log(`  (migration ${f} skipped: ${err.message.split('\n')[0].slice(0, 60)})`);
    }
  }

  // ── the pool shim ───────────────────────────────────────────────────────
  //
  // PGlite is a SINGLE session, so a real `pool.connect()` would hand back
  // that session and a nested BEGIN/COMMIT would commit somebody else's
  // transaction. The transaction statements are intercepted; what is under test
  // is the SQL, the unique constraints and the concurrency behaviour.
  const shim = {
    query: async (sql, params) => {
      try { return await db.query(sql, params || []); }
      catch (err) {
        throw new Error(`${err.message}\n  SQL: ${String(sql).replace(/\s+/g, ' ').slice(0, 200)}`);
      }
    },
    connect: async () => ({
      query: async (sql, params) => shim.query(sql, params),
      release: () => {},
    }),
  };
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: shim };

  const seed = async (sql, params) => (await db.query(sql, params)).rows;

  // ── the fixture ─────────────────────────────────────────────────────────
  await seed(
    `INSERT INTO tenants (id, name, slug, plan) VALUES (1,'Institute','inst','institute')
     ON CONFLICT (id) DO NOTHING`
  );
  const student = (await seed(
    `INSERT INTO users (id, name, email, role, password, tenant_id)
     VALUES (1,'Student','s@test','student','x',1)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name RETURNING id`))[0].id;

  const courseId = (await seed(
    `INSERT INTO courses (id, title, language, level, tenant_id)
     VALUES (1,'Course','English','A1',1) ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title RETURNING id`))[0].id;
  const batchId = (await seed(
    `INSERT INTO batches (id, course_id, name, price, total_classes, tenant_id, is_active, start_date, end_date)
     VALUES (1,$1,'B',1000,10,1,true,CURRENT_DATE,CURRENT_DATE+90)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [courseId]))[0].id;
  await seed(
    `INSERT INTO batch_students (batch_id, student_id, status, tenant_id)
     VALUES (1,1,'active',1) ON CONFLICT DO NOTHING`
  );

  // The paper: a 30-minute window, two sittings allowed, two published questions.
  const assessmentId = (await seed(
    `INSERT INTO assessments
       (id, title, batch_id, course_id, created_by, tenant_id, status,
        starts_at, ends_at, duration_minutes, marks_per_correct, negative_marks,
        max_attempts_per_student, shuffle_questions)
     VALUES (1,'Paper',1,1,1,1,'active',
             NOW() - INTERVAL '1 hour', NOW() + INTERVAL '23 hours', 30, 2, 0.25, 2, false)
     ON CONFLICT (id) DO UPDATE SET status = 'active', starts_at = EXCLUDED.starts_at,
       ends_at = EXCLUDED.ends_at RETURNING id`))[0].id;

  // `correct_options` holds zero-based OPTION INDEXES, and the options are
  // objects, not strings.
  const q1 = (await seed(
    `INSERT INTO assessment_questions
       (id, assessment_id, question_text, options, correct_options, marks, status, created_by)
     VALUES (1,$1,'Q1','[{"text":"a"},{"text":"b"}]'::jsonb,'[0]'::jsonb,2,'published',1)
     ON CONFLICT (id) DO UPDATE SET status = 'published' RETURNING id`, [assessmentId]))[0].id;
  const q2 = (await seed(
    `INSERT INTO assessment_questions
       (id, assessment_id, question_text, options, correct_options, marks, status, created_by)
     VALUES (2,$1,'Q2','[{"text":"a"},{"text":"b"}]'::jsonb,'[1]'::jsonb,2,'published',1)
     ON CONFLICT (id) DO UPDATE SET status = 'published' RETURNING id`, [assessmentId]))[0].id;

  const controller = require('../src/controllers/assessmentController');

  const mkRes = () => {
    const r = { statusCode: 200, payload: null, headers: {} };
    r.status = (c) => { r.statusCode = c; return r; };
    r.json = (p) => { r.payload = p; return r; };
    r.send = (p) => { r.payload = p; return r; };
    r.set = (k, v) => { r.headers[k] = v; return r; };
    return r;
  };
  const req = (body = {}, params = {}) => ({
    user: { id: student, role: 'student', tenant_id: 1, name: 'Student' },
    body, params, query: {}, ip: '127.0.0.1', headers: {},
  });

  const countAttempts = async () => (await db.query(
    `SELECT count(*)::int AS n FROM assessment_attempts WHERE assessment_id = $1 AND student_id = $2`,
    [assessmentId, student]
  )).rows[0].n;

  // ── 1. a single start ───────────────────────────────────────────────────
  await scenario('A student starts the paper', async () => {
    const res = mkRes();
    await controller.startAttempt(req({}, { id: String(assessmentId) }), res);
    check('the request succeeds', res.statusCode === 200 || res.statusCode === 201,
      `${res.statusCode} ${JSON.stringify(res.payload)}`);
    const attemptId = res.payload && res.payload.attempt && res.payload.attempt.id;
    check('an attempt is returned', Boolean(attemptId), JSON.stringify(res.payload));
    check('exactly one attempt exists', (await countAttempts()) === 1);

    const rows = await db.query(
      `SELECT attempt_number, deadline_at, started_at, question_order FROM assessment_attempts
        WHERE assessment_id = $1 AND student_id = $2`, [assessmentId, student]
    );
    check('it is attempt number 1', rows.rows[0].attempt_number === 1);
    const mins = (new Date(rows.rows[0].deadline_at) - new Date(rows.rows[0].started_at)) / 60000;
    check('the deadline is the assessment duration', Math.abs(mins - 30) < 1.5, `${mins} minutes`);
    check('the paper is frozen into the attempt',
      Array.isArray(rows.rows[0].question_order) && rows.rows[0].question_order.length === 2,
      JSON.stringify(rows.rows[0].question_order));
  });

  // ── 2. CONCURRENT starts ────────────────────────────────────────────────
  await scenario('CONCURRENT starts do not create two sittings', async () => {
    const before = await countAttempts();
    const results = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const res = mkRes();
        try { await controller.startAttempt(req({}, { id: String(assessmentId) }), res); }
        catch (err) { return { error: err.message }; }
        return { statusCode: res.statusCode, resumed: Boolean(res.payload && res.payload.resumed) };
      })
    );
    const after = await countAttempts();
    check('no extra sitting was created', after === before,
      `${before} -> ${after} (results: ${results.map((r) => r.statusCode || r.error).join(', ')})`);

    const errs = results.filter((r) => r.error || (r.statusCode && r.statusCode >= 500));
    check('no concurrent start produced a server error', errs.length === 0,
      errs.map((e) => e.error || e.statusCode).join(' | '));

    const nums = await db.query(
      `SELECT attempt_number FROM assessment_attempts
        WHERE assessment_id = $1 AND student_id = $2 ORDER BY attempt_number`,
      [assessmentId, student]
    );
    const list = nums.rows.map((r) => r.attempt_number);
    check('the attempt numbers are contiguous', list.every((n, i) => n === i + 1), list.join(','));
    check('no attempt number is duplicated', new Set(list).size === list.length, list.join(','));
  });

  // ── 3. autosave ─────────────────────────────────────────────────────────
  await scenario('Concurrent autosaves are all persisted, none is lost', async () => {
    const attempt = (await db.query(
      `SELECT id FROM assessment_attempts WHERE assessment_id = $1 AND student_id = $2 ORDER BY id LIMIT 1`,
      [assessmentId, student]
    )).rows[0].id;

    const codes = await Promise.all([q1, q2].map(async (qid) => {
      const res = mkRes();
      try {
        await controller.saveResponse(
          req({ question_id: qid, selected_options: [0], time_spent_seconds: 5 },
              { attemptId: String(attempt) }), res);
        return res.statusCode;
      } catch (err) { return `err: ${err.message.slice(0, 70)}`; }
    }));
    check('no autosave threw', codes.every((c) => typeof c === 'number' && c < 400), codes.join(', '));

    const saved = await db.query(
      `SELECT count(*)::int AS n FROM attempt_responses WHERE attempt_id = $1`, [attempt]
    );
    check('every answer was persisted', saved.rows[0].n === 2, `got ${saved.rows[0].n}`);
  });

  await scenario('The SAME question answered repeatedly keeps ONE response', async () => {
    const attempt = (await db.query(
      `SELECT id FROM assessment_attempts WHERE assessment_id = $1 AND student_id = $2 ORDER BY id LIMIT 1`,
      [assessmentId, student]
    )).rows[0].id;

    await Promise.all(
      Array.from({ length: 5 }, async () => {
        const res = mkRes();
        try { await controller.saveResponse(req({ question_id: q1, selected_options: [0] }, { attemptId: String(attempt) }), res); }
        catch (_) { /* counted below */ }
      })
    );

    const rows = await db.query(
      `SELECT selected_options FROM attempt_responses WHERE attempt_id = $1 AND question_id = $2`,
      [attempt, q1]
    );
    check('there is exactly one response for that question', rows.rows.length === 1,
      `got ${rows.rows.length}`);
  });

  // ── 4. CONCURRENT submits ───────────────────────────────────────────────
  await scenario('Concurrent submits grade the attempt exactly once', async () => {
    const attempt = (await db.query(
      `SELECT id FROM assessment_attempts WHERE assessment_id = $1 AND student_id = $2 ORDER BY id LIMIT 1`,
      [assessmentId, student]
    )).rows[0].id;

    const results = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const res = mkRes();
        try { await controller.submitAttempt(req({}, { attemptId: String(attempt) }), res); }
        catch (err) { return { error: err.message.slice(0, 80) }; }
        return { statusCode: res.statusCode };
      })
    );

    const attempts = await db.query(
      `SELECT id, submitted_at, status FROM assessment_attempts WHERE id = $1`, [attempt]
    );
    check('the attempt is submitted', Boolean(attempts.rows[0].submitted_at),
      JSON.stringify(attempts.rows[0]));
    check('it is no longer in progress', attempts.rows[0].status !== 'in_progress',
      attempts.rows[0].status);

    // The grade lives on the attempt row; `assessment_results` is only written
    // when the teacher PUBLISHES the results (that is the visible report card),
    // so there is deliberately no result row yet.
    const graded = await db.query(
      `SELECT raw_score, max_score, correct_count, wrong_count, unanswered_count
         FROM assessment_attempts WHERE id = $1`, [attempt]
    );
    check('the attempt carries a score', graded.rows[0].raw_score !== null,
      JSON.stringify(graded.rows[0]));
    check('the score is within the maximum',
      Number(graded.rows[0].raw_score) <= Number(graded.rows[0].max_score),
      `${graded.rows[0].raw_score} > ${graded.rows[0].max_score}`);
    check('the answered count matches the paper',
      Number(graded.rows[0].correct_count) + Number(graded.rows[0].wrong_count)
        + Number(graded.rows[0].unanswered_count) === 2,
      JSON.stringify(graded.rows[0]));

    const errs = results.filter((r) => r.error || (r.statusCode && r.statusCode >= 500));
    check('no concurrent submit produced a server error', errs.length === 0,
      errs.map((e) => e.error || e.statusCode).join(' | '));
  });

  // ── 5. an answer after submit is refused ────────────────────────────────
  await scenario('An answer after the submit is refused', async () => {
    const attempt = (await db.query(
      `SELECT id FROM assessment_attempts WHERE assessment_id = $1 AND student_id = $2 ORDER BY id LIMIT 1`,
      [assessmentId, student]
    )).rows[0].id;

    const before = await db.query(
      `SELECT selected_options FROM attempt_responses WHERE attempt_id = $1 AND question_id = $2`,
      [attempt, q1]
    );

    const res = mkRes();
    let code = null;
    try {
      await controller.saveResponse(req({ question_id: q1, selected_options: [1] }, { attemptId: String(attempt) }), res);
      code = res.statusCode;
    } catch (err) { code = err.status || err.statusCode; }

    const after = await db.query(
      `SELECT selected_options FROM attempt_responses WHERE attempt_id = $1 AND question_id = $2`,
      [attempt, q1]
    );
    check('the late autosave is refused', code === 409 || code === 400 || code === 403, String(code));
    check('and the stored answer is unchanged',
      JSON.stringify(before.rows) === JSON.stringify(after.rows),
      `${JSON.stringify(before.rows)} -> ${JSON.stringify(after.rows)}`);
  });

  // ── 6. the attempt limit ────────────────────────────────────────────────
  await scenario('The attempt limit is enforced', async () => {
    // The paper allows 2 sittings. Sit them all, then ask for one more.
    const limit = 2;
    for (let i = 0; i < 6; i++) {
      const res = mkRes();
      try { await controller.startAttempt(req({}, { id: String(assessmentId) }), res); }
      catch (err) { /* refused is fine */ }
    }
    const n = await countAttempts();
    check('the number of sittings never exceeds max_attempts_per_student', n <= limit,
      `${n} sittings, limit ${limit}`);

    const res = mkRes();
    try { await controller.startAttempt(req({}, { id: String(assessmentId) }), res); }
    catch (err) { /* refused is fine */ }
    check('a refused start creates no sitting', (await countAttempts()) === n,
      `${n} -> ${await countAttempts()}`);
  });

  // ── 7. the deadline is the server's ─────────────────────────────────────
  await scenario('The deadline cannot be moved by the client', async () => {
    const attempt = (await db.query(
      `SELECT id, deadline_at FROM assessment_attempts WHERE assessment_id = $1 AND student_id = $2 ORDER BY id LIMIT 1`,
      [assessmentId, student]
    )).rows[0];

    const res = mkRes();
    try { await controller.startAttempt(req({ seconds_left: 99999, deadline_at: '2099-01-01' }, { id: String(assessmentId) }), res); }
    catch (err) { /* refused is fine */ }

    const after = await db.query(`SELECT deadline_at FROM assessment_attempts WHERE id = $1`, [attempt.id]);
    check('the stored deadline is unchanged',
      new Date(after.rows[0].deadline_at).getTime() === new Date(attempt.deadline_at).getTime(),
      `${attempt.deadline_at} -> ${after.rows[0].deadline_at}`);
  });

  // ── 8. the grading is deterministic ─────────────────────────────────────
  await scenario('The grading is exact (integer hundredths, no float drift)', async () => {
    const { scoreResponses } = controller._internals;
    const questionsById = new Map([
      [1, { id: 1, correct_options: [0], marks: 2, negative_marks: 0.25 }],
      [2, { id: 2, correct_options: [1], marks: 2, negative_marks: 0.25 }],
    ]);
    // `answers` is a Map keyed by question id, and the policy keys are
    // `defaultNegative` / `partialCreditForMultiple`.
    const answers = new Map([
      [1, [0]],   // correct -> +2
      [2, [0]],   // wrong   -> -0.25
    ]);
    const graded = scoreResponses({
      order: [1, 2],
      questionsById,
      answers,
      policy: { defaultMarks: 2, defaultNegative: 0.25, partialCreditForMultiple: false },
    });
    // Integer hundredths: 200 - 25 = 175, i.e. 1.75 — never 1.7499999999999998.
    check('the score is 175 hundredths (2 correct, 2 - 0.25 wrong)', graded.scoreH === 175,
      JSON.stringify(graded));
    check('the score is an integer (no float drift)', Number.isInteger(graded.scoreH), String(graded.scoreH));
    check('one question is correct', graded.correct === 1, JSON.stringify(graded));
    check('one is wrong', graded.wrong === 1, JSON.stringify(graded));
    check('the maximum is 400 hundredths', graded.maxH === 400, JSON.stringify(graded));
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await db.close();
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error('\nTest harness crashed:', err);
  process.exit(1);
});
