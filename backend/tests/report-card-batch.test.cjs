/**
 * report-card-batch.test.cjs — the batched mark sheet, against real Postgres.
 *
 * getBatchReportCards used to call buildReportCard per student (5 queries each:
 * two tenant settings + attendance + homework + assessments). The batched path
 * reads the settings once and groups each component over the whole roster. These
 * checks pin that it is (a) result-identical to the per-student path and (b) a
 * constant number of queries regardless of cohort size.
 *
 * Run: node backend/tests/report-card-batch.test.cjs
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

(async () => {
  console.log('\n=== Batch report cards (real Postgres via PGlite) ===\n');

  const db = new PGlite();
  await db.waitReady;
  for (const f of fs.readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(migDir, f), 'utf8')); }
    catch (err) { /* some migrations are environment-specific; skip */ }
  }

  let queryCount = 0;
  const shim = {
    query: async (sql, params) => {
      queryCount += 1;
      try { return await db.query(sql, params || []); }
      catch (err) { throw new Error(`${err.message}\n  SQL: ${String(sql).replace(/\s+/g, ' ').slice(0, 260)}`); }
    },
    connect: async () => ({ query: async (sql, params) => shim.query(sql, params), release: () => {} }),
  };
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: shim };

  const scopePath = require.resolve('../src/middleware/scope');
  require.cache[scopePath] = {
    id: scopePath, filename: scopePath, loaded: true,
    exports: {
      getTenantSetting: async (tenantId, key, fallback = null) => {
        const r = await shim.query(
          'SELECT value FROM system_settings WHERE key = $1 AND (tenant_id = $2 OR tenant_id = 1) ORDER BY tenant_id DESC LIMIT 1',
          [key, Number(tenantId) || 1]
        );
        return r.rows.length ? r.rows[0].value : fallback;
      },
      canAccessBatch: async () => true,
      isPrivileged: () => true,
      tenantIdOf: (u) => Number(u && u.tenant_id) || 1,
    },
  };
  const integPath = require.resolve('../src/services/features/assessmentIntegrity');
  require.cache[integPath] = { id: integPath, filename: integPath, loaded: true, exports: {} };

  const ac = require('../src/controllers/assessmentController');
  const seed = async (sql, params) => (await db.query(sql, params || [])).rows;

  // ── fixture ──────────────────────────────────────────────────────────────
  await seed(`INSERT INTO tenants (id,name,slug,plan) VALUES (1,'A','a','institute') ON CONFLICT (id) DO NOTHING`);
  const courseId = (await seed(
    `INSERT INTO courses (id,title,language,level,tenant_id) VALUES (1,'C','Physics','JEE',1)
     ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title RETURNING id`))[0].id;
  const batchId = (await seed(
    `INSERT INTO batches (id,course_id,name,price,total_classes,tenant_id,is_active,start_date,end_date)
     VALUES (1,$1,'Batch A',1000,10,1,true,CURRENT_DATE-30,CURRENT_DATE+60)
     ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name RETURNING id`, [courseId]))[0].id;

  const mkUser = async (id, name) => (await seed(
    `INSERT INTO users (id,name,email,role,password,tenant_id) VALUES ($1,$2,$3,'student','x',1)
     ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name RETURNING id`, [id, name, `${name.toLowerCase()}@t.test`]))[0].id;
  await mkUser(1, 'Ana'); await mkUser(2, 'Bala'); await mkUser(3, 'Cara');
  await seed(
    `INSERT INTO batch_students (batch_id,student_id,status,tenant_id,remaining_units,granted_units,total_units,access_status)
     VALUES (1,1,'active',1,8,10,10,'active'), (1,2,'active',1,8,10,10,'active'), (1,3,'active',1,8,10,10,'active')
     ON CONFLICT (batch_id,student_id) DO NOTHING`
  );

  // Four completed classes. Ana attends 2, Bala 4, Cara 0.
  const classIds = [];
  for (let i = 1; i <= 4; i += 1) {
    const r = await seed(
      `INSERT INTO live_classes (id,title,course_id,batch_id,scheduled_at,duration,status,tenant_id,started_at,ended_at)
       VALUES ($1,$2,$3,$4,NOW() - interval '${i} days',60,'completed',1,NOW(),NOW())
       ON CONFLICT (id) DO UPDATE SET status='completed' RETURNING id`, [i, `Class ${i}`, courseId, batchId]);
    classIds.push(r[0].id);
  }
  await seed(
    `INSERT INTO class_participants (class_id,user_id,joined_at,left_at,status,tenant_id)
     VALUES ($1,1,NOW(),NOW(),'present',1), ($2,1,NOW(),NOW(),'present',1),
            ($3,2,NOW(),NOW(),'present',1), ($4,2,NOW(),NOW(),'present',1),
            ($5,2,NOW(),NOW(),'present',1), ($6,2,NOW(),NOW(),'present',1)`,
    [classIds[0], classIds[1], classIds[0], classIds[1], classIds[2], classIds[3]]
  );

  // Two assignments; Bala submits one with a grade.
  await seed(
    `INSERT INTO assignments (id,title,course_id,batch_id,tenant_id,due_date,max_score)
     VALUES (1,'HW1',$1,$2,1,NOW()-interval '5 days',100), (2,'HW2',$1,$2,1,NOW()-interval '4 days',100)
     ON CONFLICT (id) DO NOTHING`, [courseId, batchId]);
  await seed(
    `INSERT INTO assignment_submissions (assignment_id,student_id,content,grade,submitted_at,tenant_id)
     VALUES (1,2,'done',80,NOW(),1) ON CONFLICT (assignment_id,student_id) DO NOTHING`);

  // Two published assessments (different start times, to pin ordering).
  for (const [id, subj, days] of [[1, 'Physics', 10], [2, 'Chemistry', 5]]) {
    await seed(
      `INSERT INTO assessments (id,title,batch_id,course_id,subject,starts_at,ends_at,duration_minutes,tenant_id,status,results_published_at)
       VALUES ($1,$2,$3,$4,$5,NOW()-interval '${days} days',NOW()+interval '10 days',60,1,'closed',NOW())
       ON CONFLICT (id) DO UPDATE SET title=EXCLUDED.title`, [id, `Test ${id}`, batchId, courseId, subj]);
  }
  await seed(
    `INSERT INTO assessment_results (assessment_id,student_id,score,max_score,percentage,outcome)
     VALUES (1,1,60,100,60,'pass'), (2,1,70,100,70,'pass'),
            (1,2,90,100,90,'pass'), (2,2,80,100,80,'pass')
     ON CONFLICT (assessment_id,student_id) DO NOTHING`);

  // ── single-student path (the reference) ──────────────────────────────────
  const single = [];
  for (const id of [1, 2, 3]) single.push(await ac.buildReportCard(id, batchId, 1));

  // ── batched path ─────────────────────────────────────────────────────────
  queryCount = 0;
  const batch = await ac._internals.buildBatchReportCards(batchId, 1, [{ id: 1 }, { id: 2 }, { id: 3 }]);
  check('batched mark sheets use a constant 5 queries (settings once + 3 grouped)', queryCount === 5, `queries=${queryCount}`);

  const norm = (c) => { const { generated_at, ...rest } = c; return rest; };
  for (let i = 0; i < 3; i += 1) {
    check(`batch card for student ${i + 1} is identical to the per-student card`,
      JSON.stringify(norm(batch[i])) === JSON.stringify(norm(single[i])),
      `batch=${JSON.stringify(norm(batch[i]))} single=${JSON.stringify(norm(single[i]))}`);
  }

  // A student who attended nothing and submitted nothing still gets a real
  // (zero) composite — attendance/homework are present components at 0%.
  check('a student with no participation scores a zero composite', single[2].composite_percentage === 0);
  check('the zero-composite student is handled identically in the batch', batch[2].composite_percentage === 0);
  check('attendance component reflects 2 of 4 classes for Ana',
    single[0].components[0].detail.present === 2 && single[0].components[0].detail.held === 4);

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => { console.error('report-card-batch test crashed:', err); process.exit(1); });