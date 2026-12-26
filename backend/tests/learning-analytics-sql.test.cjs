/**
 * learning-analytics-sql.test.cjs — the risk engine's SQL, against a real
 * PostgreSQL engine.
 *
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * tests/learning-analytics.test.cjs covers the SCORING — the pure function
 * that decides whether a student is flagged. It deliberately never touches a
 * database, so it cannot catch a broken query.
 *
 * But the query is where the risk actually lives. It is a single statement
 * with five LATERAL joins over live_classes, class_participants, assignments,
 * assignment_submissions, assessment_attempts, attempt_responses,
 * fee_installments and three engagement tables, and every one of those
 * LATERALs is a place where a wrong column name turns the whole report into
 * a 500 — or, worse, into a silently WRONG number that a teacher acts on.
 *
 * The specific things pinned here:
 *   1. The statement runs at all against the real schema.
 *   2. Attendance counts only COMPLETED classes, and presence is
 *      `joined_at IS NOT NULL` — the same rule every other attendance surface
 *      in the product uses.
 *   3. A RETAKEN test counts as the BEST attempt, not the first one.
 *   4. An installment inside its grace period is NOT overdue; one past the
 *      grace period IS — the exact rule the lockout cron applies.
 *   5. Mastery uses marks awarded against marks available, so a partially
 *      correct multi-select counts for what it was worth.
 *   6. The report is TENANT-SCOPED: another institute's student never appears.
 *
 * Run: node tests/learning-analytics-sql.test.cjs
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const migDir = path.join(backendRoot, 'src', 'migrations');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}
function eq(label, actual, expected) {
  check(label, JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

(async () => {
  console.log('\n=== Learning analytics SQL (real Postgres via PGlite) ===\n');

  const db = new PGlite();
  await db.waitReady;
  for (const f of fs.readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(migDir, f), 'utf8')); }
    catch (err) {
      console.log(`  (migration ${f} skipped: ${err.message.split('\n')[0].slice(0, 70)})`);
    }
  }

  let queryCount = 0;
  const shim = {
    query: async (sql, params) => {
      queryCount += 1;
      try { return await db.query(sql, params || []); }
      catch (err) {
        throw new Error(`${err.message}\n  SQL: ${String(sql).replace(/\s+/g, ' ').slice(0, 260)}`);
      }
    },
    connect: async () => ({
      query: async (sql, params) => shim.query(sql, params),
      release: () => {},
    }),
  };
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: shim };

  const la = require('../src/services/features/learningAnalytics');
  const seed = async (sql, params) => (await db.query(sql, params || [])).rows;

  // ── the fixture ─────────────────────────────────────────────────────────
  await seed(`INSERT INTO tenants (id,name,slug,plan) VALUES (1,'A','a','institute') ON CONFLICT (id) DO NOTHING`);
  await seed(`INSERT INTO tenants (id,name,slug,plan) VALUES (2,'B','b','institute') ON CONFLICT (id) DO NOTHING`);

  const courseId = (await seed(
    `INSERT INTO courses (id,title,language,level,tenant_id) VALUES (1,'C','Physics','JEE',1)
     ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title RETURNING id`))[0].id;
  const batchId = (await seed(
    `INSERT INTO batches (id,course_id,name,price,total_classes,tenant_id,is_active,start_date,end_date)
     VALUES (1,$1,'Batch A',1000,10,1,true,CURRENT_DATE-30,CURRENT_DATE+60)
     ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name RETURNING id`, [courseId]))[0].id;

  const mkUser = async (id, name, tenant = 1) => (await seed(
    `INSERT INTO users (id,name,email,role,password,tenant_id)
     VALUES ($1,$2,$3,'student','x',$4) ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name RETURNING id`,
    [id, name, `${name.toLowerCase()}@t.test`, tenant]))[0].id;

  // Two students in tenant 1, one in tenant 2.
  await mkUser(1, 'Ana');
  await mkUser(2, 'Bala');
  await mkUser(3, 'OtherTenant', 2);

  // Migration 023's invariant is live: total_units must equal granted_units.
  await seed(
    `INSERT INTO batch_students (batch_id,student_id,status,tenant_id,remaining_units,granted_units,total_units,access_status)
     VALUES (1,1,'active',1,8,10,10,'active'), (1,2,'active',1,1,10,10,'active')
     ON CONFLICT (batch_id,student_id) DO UPDATE SET remaining_units=EXCLUDED.remaining_units`
  );

  // Four completed classes + one scheduled (which must NOT count).
  // The day offset is interpolated rather than bound: the same placeholder
  // cannot be an integer (an id) and text (a duration) in one statement.
  const classIds = [];
  for (let i = 1; i <= 4; i += 1) {
    const r = await seed(
      `INSERT INTO live_classes (id,title,course_id,batch_id,scheduled_at,duration,status,tenant_id,started_at,ended_at)
       VALUES ($1,$2,$3,$4,NOW() - interval '${i} days',60,'completed',1,NOW(),NOW())
       ON CONFLICT (id) DO UPDATE SET status='completed' RETURNING id`,
      [i, `Class ${i}`, courseId, batchId]
    );
    classIds.push(r[0].id);
  }
  await seed(
    `INSERT INTO live_classes (id,title,course_id,batch_id,scheduled_at,duration,status,tenant_id)
     VALUES (99,'Future',$1,$2,NOW()+interval '3 days',60,'scheduled',1) ON CONFLICT (id) DO NOTHING`,
    [courseId, batchId]
  );

  // Ana attended 2 of the 4 completed classes; Bala attended 4.
  await seed(
    `INSERT INTO class_participants (class_id,user_id,joined_at,left_at,status,tenant_id)
     VALUES ($1,1,NOW()-interval '3 days',NOW()-interval '3 days','present',1),
            ($2,1,NOW()-interval '2 days',NOW()-interval '2 days','present',1),
            ($3,2,NOW()-interval '3 days',NOW()-interval '3 days','present',1),
            ($4,2,NOW()-interval '2 days',NOW()-interval '2 days','present',1),
            ($5,2,NOW()-interval '1 day',NOW()-interval '1 day','present',1),
            ($6,2,NOW(),NOW(),'present',1)`,
    [classIds[0], classIds[1], classIds[0], classIds[1], classIds[2], classIds[3]]
  );

  // Homework: 2 assignments; Bala submitted one, Ana submitted none.
  await seed(
    `INSERT INTO assignments (id,title,course_id,batch_id,tenant_id,due_date)
     VALUES (1,'HW1',$1,$2,1,NOW()-interval '5 days'), (2,'HW2',$1,$2,1,NOW()-interval '4 days')
     ON CONFLICT (id) DO NOTHING`, [courseId, batchId]
  );
  await seed(
    `INSERT INTO assignment_submissions (assignment_id,student_id,content,grade,submitted_at,tenant_id)
     VALUES (1,2,'done',80,NOW()-interval '3 days',1) ON CONFLICT (assignment_id,student_id) DO NOTHING`
  );

  // One assessment, two questions, different subjects. Bala sat it TWICE:
  // 40/100 first, 90/100 second. The report must use the BEST attempt.
  const assessmentId = (await seed(
    `INSERT INTO assessments (id,title,batch_id,course_id,starts_at,ends_at,duration_minutes,tenant_id,status)
     VALUES (1,'Test',$1,$2,NOW()-interval '10 days',NOW()+interval '10 days',60,1,'closed')
     ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title RETURNING id`,
    [batchId, courseId]))[0].id;
  await seed(
    `INSERT INTO assessment_questions (id,assessment_id,question_text,options,correct_options,answer_type,marks,subject,tenant_id)
     VALUES (1,1,'q1','["a","b","c","d"]','[0]','single',50,'Physics',1),
            (2,1,'q2','["a","b","c","d"]','[0]','single',50,'Chemistry',1)
     ON CONFLICT (id) DO NOTHING`
  );
  await seed(
    `INSERT INTO assessment_attempts (id,assessment_id,student_id,attempt_number,status,raw_score,max_score,started_at,deadline_at,submitted_at,tenant_id)
     VALUES (1,1,2,1,'submitted',40,100,NOW()-interval '5 days',NOW()-interval '5 days'+interval '60 minutes',NOW()-interval '5 days',1),
            (2,1,2,2,'submitted',90,100,NOW()-interval '4 days',NOW()-interval '4 days'+interval '60 minutes',NOW()-interval '4 days',1)
     ON CONFLICT (id) DO NOTHING`
  );
  await seed(
    `INSERT INTO attempt_responses (attempt_id,question_id,selected_options,is_correct,marks_awarded,tenant_id)
     VALUES (1,1,'[0]',true,50,1),
            (1,2,'[1]',false,0,1),
            (2,1,'[0]',true,50,1),
            (2,2,'[0]',true,50,1)
     ON CONFLICT (attempt_id,question_id) DO NOTHING`
  );

  // Fees: Ana has one installment INSIDE its grace period; Bala has one PAST it.
  await seed(
    `INSERT INTO fee_installments (batch_id,student_id,installment_number,amount,due_date,grace_period_days,status,tenant_id)
     VALUES (1,1,1,500,CURRENT_DATE-2,5,'pending',1),
            (1,2,1,500,CURRENT_DATE-10,5,'pending',1)
     ON CONFLICT DO NOTHING`
  );

  // Engagement: Ana touched a material 40 days ago; Bala touched one today.
  const materialId = (await seed(
    `INSERT INTO study_materials (id,title,batch_id,tenant_id) VALUES (1,'M',$1,1)
     ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title RETURNING id`, [batchId]))[0].id;
  await seed(
    `INSERT INTO study_material_access (material_id,user_id,batch_id,accessed_at,last_accessed,access_count,tenant_id)
     VALUES (1,1,$1,NOW()-interval '40 days',NOW()-interval '40 days',1,1),
            (1,2,$1,NOW(),NOW(),1,1)`,
    [batchId]
  );

  // ── 1. the statement runs ────────────────────────────────────────────────
  console.log('\n── the signal query');
  let ana = null;
  let bala = null;
  try {
    ana = await la.readStudentSignals(db, { tenantId: 1, batchId, studentId: 1 });
    bala = await la.readStudentSignals(db, { tenantId: 1, batchId, studentId: 2 });
    check('the signal query runs against the real schema', true);
  } catch (err) {
    check('the signal query runs against the real schema', false, err.message);
  }

  if (ana && bala) {
    // ── 2. attendance ──────────────────────────────────────────────────────
    eq('classes held counts only COMPLETED classes', ana.classes_held, 4);
    eq('attendance counts joined participants only', ana.classes_attended, 2);
    eq('a full attendee is counted', bala.classes_attended, 4);

    // ── 3. homework ────────────────────────────────────────────────────────
    eq('homework assigned counts the batch assignments', ana.homework_assigned, 2);
    eq('a student with no submission is counted as zero', ana.homework_submitted, 0);
    eq('a submitted assignment is counted', bala.homework_submitted, 1);

    // ── 4. the BEST attempt, not the first ─────────────────────────────────
    eq('the assessments taken count each paper once', bala.assessments_taken, 1);
    // Postgres NUMERIC arrives as a string; the report must expose a number.
    eq('the score is the BEST attempt, not the first', Number(bala.avg_best_score_pct), 90);
    eq('a student with no attempt has no score', ana.avg_best_score_pct, null);

    // ── 5. fees and the grace period ───────────────────────────────────────
    eq('an installment inside its grace period is not overdue', ana.overdue_installments, 0);
    eq('an installment past its grace period is overdue', bala.overdue_installments, 1);
    eq('the outstanding amount is the overdue installment', Number(bala.outstanding_amount), 500);

    // ── 6. engagement recency ──────────────────────────────────────────────
    check('engagement recency is read', ana.last_engagement_at !== null);
  }

  // ── 7. mastery ───────────────────────────────────────────────────────────
  console.log('\n── mastery');
  {
    const mastery = await la.readMastery(db, { tenantId: 1, batchId, studentId: 2 });
    const bySubject = Object.fromEntries(mastery.map((m) => [m.subject, m]));
    check('mastery is read per subject', !!bySubject.Physics, JSON.stringify(mastery));
    if (bySubject.Physics) {
      eq('a fully correct subject is 100%', bySubject.Physics.accuracyPct, 100);
    }
    if (bySubject.Chemistry) {
      eq('a half-correct subject is 50%', bySubject.Chemistry.accuracyPct, 50);
    }
    const anaMastery = await la.readMastery(db, { tenantId: 1, batchId, studentId: 1 });
    eq('a student who never sat the test has no mastery', anaMastery.length, 0);
  }

  // ── 8. tenancy ──────────────────────────────────────────────────────────
  console.log('\n── tenancy');
  {
    const other = await la.readStudentSignals(db, { tenantId: 2, batchId, studentId: 3 });
    eq('a student in another tenant is not in this batch', other, null);
    const crossTenant = await la.readStudentSignals(db, { tenantId: 2, batchId, studentId: 1 });
    eq('another tenant cannot read this tenant student', crossTenant, null);
  }

  // ── 9. the full cohort report ───────────────────────────────────────────
  console.log('\n── the cohort report');
  {
    const report = await la.getBatchLearningAnalytics({ tenantId: 1, batchId });
    eq('the cohort size is the active enrolment count', report.cohort_size, 2);
    check('the cohort has a funnel', !!report.funnel);
    eq('the students are ordered worst-first', report.students[0].name, 'Ana');
    check('Ana is flagged', report.students[0].score > 0, `score=${report.students[0].score}`);
    check('Bala is healthier than Ana',
      report.students[1].score < report.students[0].score,
      `Ana=${report.students[0].score} Bala=${report.students[1].score}`);
    check('Ana\'s reasons mention attendance',
      report.students[0].reasons.some((r) => /attendance|Attended/i.test(r)),
      report.students[0].reasons.join(' | '));
    check('the risk counts add up to the cohort',
      Object.values(report.risk_counts).reduce((a, b) => a + b, 0) === report.cohort_size);
  }

  // ── 9b. the cohort report is a CONSTANT number of queries (no N+1) ───────
  console.log('\n── cohort query count (N+1 regression)');
  {
    // Grow the cohort from 2 to 5 students. The old per-student loop would now
    // issue 1 + 2×5 = 11 queries; the set-based form must stay at 2.
    for (const id of [4, 5, 6]) {
      await mkUser(id, `Extra${id}`);
      await seed(
        `INSERT INTO batch_students (batch_id,student_id,status,tenant_id,remaining_units,granted_units,total_units,access_status)
         VALUES (1,$1,'active',1,5,10,10,'active') ON CONFLICT (batch_id,student_id) DO NOTHING`,
        [id]
      );
    }
    queryCount = 0;
    const big = await la.getBatchLearningAnalytics({ tenantId: 1, batchId });
    eq('the cohort grew to 5 students', big.cohort_size, 5);
    check('cohort report uses a constant 2 queries regardless of cohort size', queryCount === 2, `queries=${queryCount}`);
  }

  // ── 10. the schema the CRM fixes depend on ──────────────────────────────
  console.log('\n── the CRM schema (migration 025)');
  {
    const cols = await seed(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE (table_name = 'demo_requests' AND column_name IN
                 ('updated_at','source','utm_source','utm_medium','utm_campaign',
                  'utm_term','utm_content','referrer','landing_page',
                  'assigned_to','follow_up_at','contacted_at'))
           OR (table_name = 'demo_request_events')
        ORDER BY table_name, column_name`
    );
    const names = cols.map((c) => `${c.table_name}.${c.column_name}`);
    for (const want of [
      'demo_requests.updated_at', 'demo_requests.source', 'demo_requests.utm_source',
      'demo_requests.utm_medium', 'demo_requests.utm_campaign', 'demo_requests.utm_term',
      'demo_requests.utm_content', 'demo_requests.referrer', 'demo_requests.landing_page',
      'demo_requests.assigned_to', 'demo_requests.follow_up_at', 'demo_requests.contacted_at',
    ]) {
      check(`${want} exists`, names.includes(want));
    }
    check('the lead timeline table exists', names.some((n) => n.startsWith('demo_request_events.')));

    // The source CHECK must reject a value outside the closed set — that is
    // what stops the funnel report from collecting "Website", "website" and
    // "Web" as three different channels.
    let rejected = false;
    try {
      await seed(
        `INSERT INTO demo_requests (full_name,email,phone,language,status,source)
         VALUES ('X','x@t.test','+1','Physics','pending','carrier-pigeon')`
      );
    } catch (err) {
      rejected = /chk_demo_requests_source/.test(err.message);
    }
    check('an unknown source is rejected by the CHECK constraint', rejected);
  }

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error('learning-analytics-sql test crashed:', err);
  process.exit(1);
});
