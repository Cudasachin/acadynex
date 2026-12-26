/**
 * bulk-import-batch.test.cjs — the batched bulk-import writes + hash pool.
 *
 * The importer used to run ~3 queries per student (1500 for a 500-row file) with
 * a sequential bcrypt hash between each. It now hashes with a bounded worker pool
 * and writes users / batch_students / enrollments with three unnest statements.
 * These checks pin the exact SQL (multi-arg unnest, ON CONFLICT, RETURNING) and
 * the hash-pool index alignment.
 *
 * Run: node backend/tests/bulk-import-batch.test.cjs
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');
const bcrypt = require('bcryptjs');

const migDir = path.join(path.resolve(__dirname, '..'), 'src', 'migrations');
let passed = 0; let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

(async () => {
  console.log('\n=== Bulk import: unnest writes + hash pool ===\n');
  const db = new PGlite(); await db.waitReady;
  for (const f of fs.readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(migDir, f), 'utf8')); } catch (e) { /* skip */ }
  }
  const seed = async (sql, p) => (await db.query(sql, p || [])).rows;

  await seed(`INSERT INTO tenants (id,name,slug,plan) VALUES (1,'A','a','institute') ON CONFLICT (id) DO NOTHING`);
  await seed(`INSERT INTO courses (id,title,language,level,tenant_id) VALUES (1,'C','Physics','JEE',1) ON CONFLICT (id) DO NOTHING`);
  await seed(`INSERT INTO batches (id,course_id,name,price,total_classes,tenant_id,is_active,start_date,end_date)
              VALUES (1,1,'B',1500,20,1,true,CURRENT_DATE-30,CURRENT_DATE+60) ON CONFLICT (id) DO NOTHING`);
  await seed(`INSERT INTO users (id,name,email,role,password,tenant_id) VALUES (900,'Existing','dup@t.test','student','x',1) ON CONFLICT (id) DO NOTHING`);

  // ── hash pool alignment (the exact worker-pool from the route) ───────────
  const toInsert = [
    { name: 'Ana', email: 'ana@t.test', password: 'p1', phone: '111' },
    { name: 'Bala', email: 'bala@t.test', password: 'p2', phone: null },
    { name: 'Cara', email: 'dup@t.test', password: 'p3', phone: '333' }, // racing duplicate
    { name: 'Dev', email: 'dev@t.test', password: 'p4', phone: '444' },
  ];
  const HASH_CONCURRENCY = 8;
  const hashes = new Array(toInsert.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(HASH_CONCURRENCY, toInsert.length) }, async () => {
    while (cursor < toInsert.length) {
      const i = cursor += 1;
      hashes[i - 1] = await bcrypt.hash(toInsert[i - 1].password, 10);
    }
  }));
  let aligned = true;
  for (let i = 0; i < toInsert.length; i += 1) {
    if (!(await bcrypt.compare(toInsert[i].password, hashes[i]))) aligned = false;
  }
  check('every hash matches its own password (pool index alignment)', aligned);

  // ── users unnest insert (exact route SQL) ────────────────────────────────
  const userRes = await seed(
    `INSERT INTO users (name, email, password, role, phone, branch_id, tenant_id)
     SELECT u.name, u.email, u.password, 'student', u.phone, $5, $6
     FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS u(name, email, password, phone)
     ON CONFLICT (email) DO NOTHING
     RETURNING id, name, email, phone, role`,
    [toInsert.map(s => s.name), toInsert.map(s => s.email), hashes, toInsert.map(s => s.phone || null), null, 1]);
  check('3 of 4 users created (racing duplicate skipped)', userRes.length === 3, `created=${userRes.length}`);
  check('RETURNING omits the conflicting email', !userRes.some(r => r.email === 'dup@t.test'));
  const ana = userRes.find(r => r.email === 'ana@t.test');
  check('phone and role are carried through', ana && ana.phone === '111' && ana.role === 'student');
  const bala = userRes.find(r => r.email === 'bala@t.test');
  check('a null phone stays null', bala && bala.phone === null);

  // ── batch_students + enrollments unnest (exact route SQL) ────────────────
  const enrolledRows = userRes.map(r => ({ batchId: 1, studentId: r.id, units: 20, price: 1500, courseId: 1 }));
  await seed(
    `INSERT INTO batch_students
       (batch_id, student_id, enrolled_by, total_units, remaining_units, granted_units, used_units,
        total_course_price, pending_amount, paid_amount, payment_status, payment_type, access_status, status, tenant_id)
     SELECT x.batch_id, x.student_id, $5, x.units, x.units, x.units, 0, x.price, x.price, 0, 'pending', 'full', 'active', 'active', $6
     FROM unnest($1::int[], $2::int[], $3::int[], $4::numeric[]) AS x(batch_id, student_id, units, price)
     ON CONFLICT (batch_id, student_id) DO NOTHING`,
    [enrolledRows.map(r => r.batchId), enrolledRows.map(r => r.studentId), enrolledRows.map(r => r.units), enrolledRows.map(r => r.price), 900, 1]);
  const bs = await seed(`SELECT total_units, granted_units, remaining_units, pending_amount FROM batch_students WHERE batch_id=1 AND student_id=ANY($1::int[])`, [enrolledRows.map(r => r.studentId)]);
  check('one batch_students row per created user', bs.length === 3, `rows=${bs.length}`);
  check('the 023 invariant holds (total_units = granted_units)', bs.every(r => Number(r.total_units) === Number(r.granted_units)));
  check('pending_amount equals the batch price', bs.every(r => Number(r.pending_amount) === 1500));

  await seed(
    `INSERT INTO enrollments (user_id, course_id, is_active, payment_status, payment_amount, tenant_id)
     SELECT x.user_id, x.course_id, true, 'pending', 0, $3
     FROM unnest($1::int[], $2::int[]) AS x(user_id, course_id)
     ON CONFLICT (user_id, course_id) DO NOTHING`,
    [enrolledRows.map(r => r.studentId), enrolledRows.map(r => r.courseId), 1]);
  const enr = await seed(`SELECT COUNT(*)::int AS n FROM enrollments WHERE user_id=ANY($1::int[])`, [enrolledRows.map(r => r.studentId)]);
  check('one enrollment per created user', enr[0].n === 3, `n=${enr[0].n}`);

  // ── empty arrays insert nothing ──────────────────────────────────────────
  const empty = await seed(
    `INSERT INTO users (name,email,password,role,phone,branch_id,tenant_id)
     SELECT u.name,u.email,u.password,'student',u.phone,$5,$6
     FROM unnest($1::text[],$2::text[],$3::text[],$4::text[]) AS u(name,email,password,phone)
     ON CONFLICT (email) DO NOTHING RETURNING id`,
    [[], [], [], [], null, 1]);
  check('an empty cohort inserts zero rows', empty.length === 0);

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => { console.error('bulk-import-batch test crashed:', err); process.exit(1); });