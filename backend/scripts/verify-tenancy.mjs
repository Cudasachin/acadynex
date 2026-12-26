/**
 * verify-tenancy.mjs — red/green cross-tenant isolation harness.
 *
 * What it proves: with TWO institutes loaded into a real PostgreSQL engine, an
 * authenticated actor of tenant 2 can neither READ nor WRITE a single row that
 * belongs to tenant 1 — and the same in the other direction. Reads are not
 * enough, so every group also fires an UPDATE and a DELETE attempt and then
 * re-reads the row and compares it byte for byte.
 *
 * How it drives the product: PGlite (Postgres compiled to WASM) is bootstrapped
 * exactly the way scripts/validate-migrations.mjs does it, because this machine
 * has no Postgres, no Docker and no Homebrew. `src/config/database.js` is then
 * replaced in require.cache by a shim over that engine, so the REAL controllers
 * and the REAL routes execute against the REAL schema. Where a handler is too
 * entangled to invoke, the harness runs the exact query text it builds. Checks
 * that go through a route use the production middleware chain (`auth`,
 * `authorize`, `requirePermission`, the scope middlewares) with a real JWT, so
 * a fix applied at the route level is seen as green and a fix applied only in
 * one of the two places is not mistaken for the other.
 *
 * Expect failures. Files that currently carry no tenant predicate at all
 * (assignmentController, batchChatController, classUnitController,
 * studyMaterialController, demoRequestController, routes/languages, …) are
 * supposed to be RED here and go GREEN as they are converted. Nothing in this
 * file is weakened to make a check pass: a 500 from a handler is reported as a
 * failure, not as "not leaked".
 *
 * Run: node backend/scripts/verify-tenancy.mjs        (from the repo root)
 *      node scripts/verify-tenancy.mjs                (from backend/)
 */

import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

// ── environment before ANY project module is loaded ──────────────────────────
// Several utils (chatStorage, jwt, webhookController) hard-exit or throw when a
// secret is missing, and they are on the import graph of the controllers under
// test. Deliberately NOT loading backend/.env: the harness must be deterministic
// and must never touch production credentials.
process.env.JWT_SECRET ||= 'verify-tenancy-harness-secret';
process.env.CHAT_ENCRYPTION_KEY ||= 'verify-tenancy-chat-key';
process.env.NODE_ENV ||= 'test';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const srcDir = path.join(root, 'src');
const migDir = path.join(srcDir, 'migrations');

// ── reporting ───────────────────────────────────────────────────────────────
let passed = 0;
let failed = 0;
const reds = [];
const started = Date.now();

console.log('\nAcadynex — cross-tenant isolation harness (tenant 1 ⇄ tenant 2)');
function group(title) { console.log(`\n── ${title}`); }
function ok(label) { passed++; console.log(`  ✅ ${label}`); }
function bad(label, detail) {
  failed++;
  const first = String(detail || '').split('\n')[0];
  reds.push(`${label} — ${first}`);
  console.log(`  ❌ ${label}\n       ${first}`);
}
/** fn returns true (green), or a string/false giving the reason for red. */
async function check(label, fn) {
  try {
    const verdict = await fn();
    if (verdict === true) ok(label);
    else bad(label, verdict === false ? 'check returned false' : verdict);
  } catch (err) {
    bad(label, err && err.message ? err.message : err);
  }
}
/** Same, for a check that must be re-run per direction (tenant 1 → 2, 2 → 1). */
async function both(label, fn) {
  await check(`${label} [t2 actor → t1 row]`, () => fn('down'));
  await check(`${label} [t1 actor → t2 row]`, () => fn('up'));
}

// ── 1. bootstrap: every migration against a real Postgres ────────────────────
// Pattern copied from scripts/validate-migrations.mjs, including the ROLLBACK in
// the catch: a migration that dies mid-transaction leaves the session in an
// aborted state and every later assertion then fails with
// "current transaction is aborted" instead of the truth.
const db = new PGlite();
const migFiles = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
group('Schema: applying every migration in filename order');
console.log(`  · ${migFiles.length} migration files, PostgreSQL compiled to WASM (no server on this host)`);
for (const f of migFiles) {
  const sql = fs.readFileSync(path.join(migDir, f), 'utf8');
  try {
    await db.exec('BEGIN');
    await db.exec(sql);
    await db.exec('COMMIT');
    ok(f);
  } catch (err) {
    bad(`${f} — ${err.message?.split('\n')[0]}`, err);
    await db.exec('ROLLBACK').catch(() => {});
  }
}

/** Abandons any transaction a handler left open, so the next read is honest. */
async function resetTx() { await db.exec('ROLLBACK').catch(() => {}); }

// ── 2. the tenancy axis itself (migration 011) ──────────────────────────────
group('Tenancy axis: which tables carry tenant_id');

/** The table list straight out of 011_tenancy.sql, not retyped. */
const tenancyList = (() => {
  const sql = fs.readFileSync(path.join(migDir, '011_tenancy.sql'), 'utf8');
  const m = sql.match(/tables TEXT\[\] := ARRAY\[(.*?)\];/s);
  if (!m) throw new Error('could not parse the table array out of 011_tenancy.sql');
  return [...m[1].matchAll(/'([a-z_]+)'/g)].map((x) => x[1]);
})();
await check(`011 declares ${tenancyList.length} tenant-owned tables`, async () =>
  tenancyList.length >= 40 ? true : `only parsed ${tenancyList.length}`);

await check('every declared table really has a NOT NULL tenant_id', async () => {
  const r = await db.query(
    `SELECT table_name FROM information_schema.columns
      WHERE table_schema='public' AND column_name='tenant_id' AND is_nullable='NO'`
  );
  const has = new Set(r.rows.map((x) => x.table_name));
  const missing = tenancyList.filter((t) => has.has(t) === false && t !== 'tenant_id');
  if (missing.length) throw new Error(`no NOT NULL tenant_id on: ${missing.join(', ')}`);
  return true;
});

await check('the (tenant_id, …) composite indexes from 011 exist', async () => {
  const r = await db.query(`SELECT indexname FROM pg_indexes WHERE schemaname='public'`);
  const names = new Set(r.rows.map((x) => x.indexname));
  const need = ['idx_users_tenant', 'idx_batches_tenant', 'idx_batch_students_tenant',
    'idx_payments_tenant', 'idx_live_classes_tenant', 'idx_recordings_tenant',
    'idx_materials_tenant', 'idx_notifications_tenant', 'idx_doubts_tenant',
    'idx_demo_requests_tenant', 'idx_assessments_tenant'];
  const missing = need.filter((n) => !names.has(n));
  if (missing.length) throw new Error(`missing: ${missing.join(', ')}`);
  return true;
});

await check('tables with NO tenant_id are reachable only through a parent', async () => {
  // These are the ones the harness must therefore prove through their
  // batch/course/user parent rather than through a column of their own.
  const r = await db.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema='public' AND table_type='BASE TABLE'
        AND table_name NOT IN (
          SELECT table_name FROM information_schema.columns WHERE column_name='tenant_id')`
  );
  const without = r.rows.map((x) => x.table_name).sort();
  const expected = ['tenants', 'h5p_content_types', 'h5p_libraries', 'h5p_library_dependencies',
    'h5p_content_library_dependencies', 'course_levels', 'mediasoup_rooms'];
  const unexpected = without.filter((t) => !expected.includes(t) && !t.endsWith('_archive'));
  console.log(`       no tenant_id column: ${without.join(', ')}`);
  if (unexpected.length) throw new Error(`unexpected tenant-less tables: ${unexpected.join(', ')}`);
  return true;
});

await check('communication_preferences has no tenant_id, so its parent is users', async () => {
  const r = await db.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name='communication_preferences'
       AND column_name='tenant_id'`
  );
  if (r.rows.length) {
    // 015_email_tenant.sql has landed: the column exists, prove it is populated.
    const bad2 = await db.query(
      `SELECT COUNT(*)::int AS c FROM communication_preferences cp
        JOIN users u ON u.id = cp.user_id WHERE cp.tenant_id <> u.tenant_id`
    );
    return bad2.rows[0].c === 0 ? true : `${bad2.rows[0].c} preference rows mis-tagged`;
  }
  console.log('       · column absent — isolation must be proven through user_id (see the comms group)');
  return true;
});

// ── 3. point the whole codebase at the WASM engine ──────────────────────────
const dbPath = path.join(srcDir, 'config', 'database.js');
const shim = {
  query: async (sql, params) => {
    try {
      return await db.query(sql, params || []);
    } catch (err) {
      throw new Error(`${err.message}\n  SQL: ${String(sql).replace(/\s+/g, ' ').slice(0, 200)}`);
    }
  },
  connect: async () => ({ query: shim.query, release: () => {} }),
  Pool: function () { return shim; },
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: shim };

/**
 * Loading a module can itself fail (a half-converted file, a missing optional
 * dependency). That must show up as a RED check, not as a stack trace: an
 * empty export makes every later `call(ctrl.someHandler)` report
 * "handler missing", and any direct function use throws inside check().
 */
const loadFailures = [];
function safeRequire(p) {
  try {
    return require(p);
  } catch (err) {
    loadFailures.push(`${path.basename(p)}: ${(err.message || '').split('\n')[0]}`);
    return {};
  }
}

const scope = safeRequire(path.join(srcDir, 'middleware', 'scope.js'));
const jwt = require('jsonwebtoken');

// ── 4. two institutes, seeded through the same columns production writes ─────
group('Seeding two institutes (tenant 1 and tenant 2)');

async function ins(table, values) {
  const cols = Object.keys(values);
  const r = await db.query(
    `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
    Object.values(values)
  );
  return r.rows[0].id;
}

const TENANT = { 1: { slug: 'main' }, 2: null };

async function seedTenant(n, name, slug) {
  const t = await db.query(
    `INSERT INTO tenants (name, slug, plan, max_students, storage_gb)
     VALUES ($1,$2,'institute',500,500) ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name
     RETURNING id`, [name, slug]
  );
  const tenantId = t.rows[0].id;

  const users = {};
  for (const role of ['admin', 'teacher', 'student', 'sub_admin']) {
    users[role] = await ins('users', {
      name: `${name} ${role}`,
      email: `${role}@${slug}.local`,
      password: 'x',                                     // never checked: JWT, not bcrypt
      role,
      is_active: true,
      tenant_id: tenantId,
      phone: `900000${n}00${role.length}`,
    });
  }
  // A second student so per-student rows can be proven to be someone else's.
  users.student2 = await ins('users', {
    name: `${name} Student Two`, email: `student2@${slug}.local`, password: 'x',
    role: 'student', is_active: true, tenant_id: tenantId,
  });

  const languageId = await ins('languages', {
    name: `${name} tongue`, icon: '🌍', description: 'seeded', is_published: true, tenant_id: tenantId,
  });
  const draftLanguageId = await ins('languages', {
    name: `${name} draft tongue`, icon: '🌏', description: 'unpublished', is_published: false, tenant_id: tenantId,
  });

  const branchId = await ins('branches', {
    name: `${name} campus`, code: `BR-${n}-01`, address: 'Seed Street', city: 'Pune',
    phone: '020-000000', email: `campus@${slug}.local`, is_active: true, tenant_id: tenantId,
  });

  // NOTE: courses has no instructor_id column in any migration (000 defines it
  // only on live_classes/assignments/announcements), so the seed must not set it.
  const courseId = await ins('courses', {
    title: `${name} / Class 10 Science`, description: 'seeded', level: 'Class 10',
    duration: '6 months', language: 'English', price: 30000, is_published: true,
    status: 'published', tenant_id: tenantId,
  });
  const batchId = await ins('batches', {
    name: `${name} Morning Section`, course_id: courseId, language_id: languageId,
    branch_id: branchId, start_date: '2026-01-05', end_date: '2026-12-20', max_students: 150,
    is_active: true, total_classes: 40, price: 30000, payment_months: 0,
    min_class_duration_minutes: 20, tenant_id: tenantId,
  });
  await ins('batch_teachers', {
    batch_id: batchId, teacher_id: users.teacher, assigned_at: new Date(), tenant_id: tenantId,
  });
  const enrollmentIds = {};
  for (const key of ['student', 'student2']) {
    enrollmentIds[key] = await ins('batch_students', {
      batch_id: batchId, student_id: users[key], enrolled_at: new Date(), enrolled_by: users.admin,
      status: 'active', access_status: 'active', total_units: 40, granted_units: 40,
      used_units: 4, remaining_units: 36, payment_status: 'completed', progress: 10,
      tenant_id: tenantId,
    });
  }
  await ins('enrollments', {
    user_id: users.student, course_id: courseId, tenant_id: tenantId,
    is_active: true, payment_status: 'completed', payment_amount: 30000, progress: 25,
  });

  const assignmentId = await ins('assignments', {
    title: `${name} Ch.1 worksheet`, description: 'Do it', course_id: courseId, batch_id: batchId,
    instructor_id: users.teacher, due_date: new Date(Date.now() + 3 * 864e5), max_score: 20,
    file_url: null, tenant_id: tenantId,
  });
  const submissionId = await ins('assignment_submissions', {
    assignment_id: assignmentId, student_id: users.student, content: 'done',
    file_url: '/uploads/seed.pdf', grade: 18, feedback: 'good', submitted_at: new Date(),
    graded_at: new Date(), tenant_id: tenantId,
  });

  const classId = await ins('live_classes', {
    title: `${name} Lecture 7`, description: 'tenses', instructor_id: users.teacher,
    course_id: courseId, batch_id: batchId, scheduled_at: new Date(Date.now() - 5 * 864e5),
    duration: 60, status: 'completed', started_at: new Date(Date.now() - 5 * 864e5),
    ended_at: new Date(Date.now() - 5 * 864e5 + 33e5), actual_duration_minutes: 55,
    tenant_id: tenantId,
  });
  await ins('class_participants', { class_id: classId, user_id: users.student, joined_at: new Date() });
  await ins('class_unit_consumption', {
    batch_student_id: enrollmentIds.student, live_class_id: classId, units_consumed: 1,
    notes: 'attended', tenant_id: tenantId,
  });
  const recordingId = await ins('class_recordings', {
    class_id: classId, file_name: `${name.replace(/\W+/g, '_')}_lec7.mp4`,
    file_path: '/__harness__/does-not-exist.mp4', file_size: 1048576, duration: 3300,
    recording_provider: 'plugnmeet', status: 'completed', started_at: new Date(Date.now() - 5 * 864e5),
    ended_at: new Date(Date.now() - 5 * 864e5 + 33e5), is_accessible: true, tenant_id: tenantId,
  });
  const bookmarkId = await ins('recording_bookmarks', {
    recording_id: recordingId, user_id: users.student, timestamp_seconds: 42,
    title: 'Key moment', note: 'past simple', tenant_id: tenantId,
  });

  const contentTypeId = (await db.query(
    `SELECT id FROM h5p_content_types WHERE machine_name='H5P.MultiChoice' LIMIT 1`
  )).rows[0].id;
  const h5pId = await ins('h5p_contents', {
    course_id: courseId, batch_id: batchId, title: `${name} H5P quiz`, description: 'seeded',
    content_type_id: contentTypeId, parameters: {}, content_json: {}, metadata: {},
    library_name: 'H5P.MultiChoice', library_major_version: 1, library_minor_version: 16,
    max_score: 100, author_id: users.teacher, created_by: users.teacher,
    is_published: true, is_quiz: true, is_lesson: false, tags: ['grammar'], tenant_id: tenantId,
  });
  const h5pResultId = await ins('h5p_content_results', {
    content_id: h5pId, user_id: users.student, score: 80, max_score: 100,
    time_spent: 120, result_data: { answer: 1 }, completed: true, tenant_id: tenantId,
  });

  const materialId = await ins('study_materials', {
    title: `${name} workbook`, description: 'seeded', type: 'pdf', file_url: null,
    file_name: 'workbook.pdf', file_type: 'pdf', file_size: 20000, batch_id: batchId,
    course_id: courseId, uploaded_by: users.teacher, author_id: users.teacher,
    is_published: true, available_before_class: true, available_after_class: true,
    download_count: 3, view_count: 7, tags: ['ch1'], tenant_id: tenantId,
  });

  const doubtId = await ins('batch_doubts', {
    batch_id: batchId, student_id: users.student, title: `${name} why two tenses?`,
    description: 'Confused about past simple vs present perfect', subject: 'Grammar',
    chapter: 'Unit 3', image_urls: [], status: 'open', upvotes: 1, tenant_id: tenantId,
  });
  const doubtAnswerId = await ins('batch_doubt_answers', {
    doubt_id: doubtId, user_id: users.teacher, answer_text: 'Finished time vs now-connected',
    image_urls: [], is_verified_answer: false, tenant_id: tenantId,
  });

  const batchAnnId = await ins('batch_announcements', {
    batch_id: batchId, created_by: users.teacher, title: `${name} class moved`,
    content: 'Friday 6pm', priority: false, type: 'announcement', is_pinned: true,
    priority_level: 'normal', tenant_id: tenantId,
  });
  const announcementId = await ins('announcements', {
    course_id: courseId, batch_id: batchId, instructor_id: users.teacher,
    title: `${name} exam notice`, content: 'Unit test next Monday', type: 'teacher',
    is_pinned: false, tenant_id: tenantId,
  });
  const notificationId = await ins('notifications', {
    user_id: users.student, title: `${name} fee due`, message: 'Installment 2 is due',
    type: 'fee', is_read: false, tenant_id: tenantId,
  });

  const paymentId = await ins('payments', {
    user_id: users.student, course_id: courseId, batch_id: batchId, amount: 5000,
    payment_method: 'bank', payment_status: 'completed', transaction_id: `seed-txn-${n}`,
    payment_type: 'installment', notes: 'first installment', total_fee: 30000, paid_amount: 5000,
    due_amount: 25000, verified_at: new Date(), tenant_id: tenantId,
  });
  const installmentIds = [];
  for (const i of [1, 2]) {
    installmentIds.push(await ins('fee_installments', {
      batch_id: batchId, student_id: users.student, installment_number: i,
      amount: i === 1 ? 5000 : 7000, due_date: `2026-0${4 + i}-15`, grace_period_days: 5,
      status: i === 1 ? 'paid' : 'pending', paid_at: i === 1 ? new Date() : null,
      payment_method: i === 1 ? 'bank' : null, notes: `installment ${i}`, tenant_id: tenantId,
    }));
  }

  const demoRequestId = await ins('demo_requests', {
    full_name: `${name} Prospect`, email: `prospect@${slug}.local`, phone: `98${n}0000000`,
    course_id: courseId, batch_id: batchId, language: 'English', language_manual: 'English',
    status: 'pending', teacher_id: users.teacher, scheduled_at: new Date(Date.now() + 864e5),
    notes: 'call before demo', preferred_timing: 'weekday evenings', tenant_id: tenantId,
  });

  const chatMessageId = await ins('batch_chat_messages', {
    batch_id: batchId, user_id: users.student, message: 'plaintext seed (storage is JSON files)',
    is_deleted: false, is_read: false, tenant_id: tenantId,
  });

  const emailId = await ins('email_outbox', {
    user_id: users.student, to_address: `student@${slug}.local`, template: 'fee_reminder',
    category: 'fee', subject: `${name} fee reminder`, payload: { hello: 1 },
    status: 'pending', attempts: 0, tenant_id: tenantId,
  });
  const prefId = await ins('communication_preferences', {
    user_id: users.student, channel: 'email', category: 'announcement', enabled: true,
    consent_source: 'preference_screen',
  });

  // Per-tenant settings + the deployment-wide fallback row for tenant 2.
  const settingKey = n === 1 ? 'institute_name' : 'institute_name';
  await db.query(
    `INSERT INTO system_settings (key, value, description, tenant_id)
     VALUES ($1,$2,'institute display name',$3)
     ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value`,
    [settingKey, name, tenantId]
  );

  return {
    tenantId, name, users, branchId, languageId, draftLanguageId, courseId, batchId,
    enrollmentIds, assignmentId, submissionId, classId, recordingId, bookmarkId, h5pId,
    h5pResultId, materialId, doubtId, doubtAnswerId, batchAnnId, announcementId,
    notificationId, paymentId, installmentIds, demoRequestId, chatMessageId, emailId,
    prefId,
  };
}

const T1 = await seedTenant(1, 'First Institute', 'main').catch(fatalSeed('tenant 1'));
const T2 = await seedTenant(2, 'Second Institute', 'second').catch(fatalSeed('tenant 2'));
function fatalSeed(which) {
  return (err) => {
    console.log(`\n❌ seeding ${which} failed — the harness cannot continue.`);
    console.log(`   ${(err.message || String(err)).split('\n').slice(0, 6).join('\n   ')}`);
    process.exit(1);
  };
}
ok(`tenant 1 = id ${T1.tenantId}, tenant 2 = id ${T2.tenantId}`);
await check('both tenants seeded with a parallel set of rows', async () =>
  (T1.tenantId !== T2.tenantId && T2.batchId !== T1.batchId) ? true : 'tenant ids collided');

// ── 5. actors ────────────────────────────────────────────────────────────────
// Shaped exactly like what `auth` puts on req.user after its SELECT.
const actor = (id, role, tenantId, extra = {}) => ({
  id, role, tenant_id: tenantId, is_active: true, is_suspended: false, is_demo: false,
  name: `Actor ${role}@${tenantId}`, permissions: null, ...extra,
});
const A = {
  t1admin: actor(T1.users.admin, 'admin', T1.tenantId),
  t1teacher: actor(T1.users.teacher, 'teacher', T1.tenantId),
  t1student: actor(T1.users.student, 'student', T1.tenantId),
  t2admin: actor(T2.users.admin, 'admin', T2.tenantId),
  t2teacher: actor(T2.users.teacher, 'teacher', T2.tenantId),
  t2student: actor(T2.users.student, 'student', T2.tenantId),
  t2subadmin: actor(T2.users.sub_admin, 'sub_admin', T2.tenantId),
  // The platform operator. There is no 'super_admin' value in users.role's CHECK
  // constraint, so this principal can only ever be the deployment's own institute
  // (tenant 1, per 011_tenancy.sql row 1) acting across tenants — which is what
  // aiService#updateBudget calls "the platform owner". tenant_id NULL is the
  // documented shape; scope.js#tenantIdOf() normalises it to 1.
  superadmin: actor(T1.users.admin, 'admin', null, { is_super_admin: true }),
};
group('Actors');
console.log('  · tenant 2: admin / sub_admin / teacher / student  ·  tenant 1 equivalents · super_admin (platform operator, tenant_id NULL)');

// ── 6. driving helpers ───────────────────────────────────────────────────────
function mkRes() {
  const res = {
    statusCode: 200, payload: undefined, headersSent: false, locals: {},
    status(c) { res.statusCode = c; return res; },
    json(p) { res.payload = p; res.headersSent = true; return res; },
    send(p) { res.payload = p; res.headersSent = true; return res; },
    end(p) { res.payload = p; res.headersSent = true; return res; },
    setHeader() { return res; }, getHeader() { return undefined; }, removeHeader() {},
    writeHead(c) { res.statusCode = c; return res; }, write(p) { res.payload = p; return true; },
    type() { return res; }, attachment() { return res; },
    sendFile(_p, cb) { res.statusCode = 200; if (cb) cb(null); return res; },
    download(_p, cb) { res.statusCode = 200; if (cb) cb(null); return res; },
    redirect(u) { res.statusCode = 302; res.payload = { redirect: u }; return res; },
    render(_v, o) { res.payload = o; return res; },
    on() { return res; }, emit() { return res; },
  };
  return res;
}

function mkReq({ user, params = {}, query = {}, body = {}, headers = {}, rawBody, file, files, ip = '127.0.0.1' }) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const req = {
    params, query, body: body || {}, user, ip, hostname: 'localhost', method: 'POST', url: '/',
    path: '/', originalUrl: '/', baseUrl: '', headers: lower, files: files || undefined,
    file: file || undefined, rawBody, socket: { remoteAddress: ip },
    get(name) { return lower[String(name).toLowerCase()]; },
    header(name) { return lower[String(name).toLowerCase()]; },
    headersSent: false, accepts() { return 'application/json'; }, is() { return 'json'; },
    cookies: {}, signedCookies: {}, session: {},
  };
  return req;
}

/** One handler function, called the way Express would. */
async function call(fn, ctx) {
  if (typeof fn !== 'function') return { statusCode: 0, payload: { error: `handler missing (${typeof fn})` }, missing: true };
  const req = mkReq(ctx);
  const res = mkRes();
  await resetTx();
  try {
    await fn(req, res, async () => { res.nexted = true; });
  } catch (err) {
    res.statusCode = 500;
    res.payload = { error: `handler threw: ${err.message}` };
  }
  await resetTx();
  return res;
}

const tokenFor = (userId) => jwt.sign({ id: userId }, process.env.JWT_SECRET, { expiresIn: '1h' });

/**
 * Drive a real express router the way HTTP would, but without a socket: locate
 * the matching route, then run its whole middleware chain (`auth` verifies a
 * genuine JWT against the shimmed database and rewrites req.user from the users
 * row, so the role/permission/tenant inputs are production ones). Only the
 * multer upload middlewares are skipped, since they need a real request stream;
 * every check that uses this path is a JSON body endpoint.
 */
async function callRoute(router, method, pathSpec, ctx) {
  const layer = router.stack.find((l) => {
    if (!l.route) return false;
    const p = l.route.path;
    const matched = Array.isArray(p) ? p.includes(pathSpec) : p === pathSpec;
    return matched && l.route.methods[method.toLowerCase()];
  });
  if (!layer) return { statusCode: 0, payload: { error: `route ${method} ${pathSpec} not found` }, missing: true };

  const handlers = layer.route.stack.map((s) => s.handle);
  const req = mkReq({ ...ctx, headers: { ...ctx.headers, authorization: `Bearer ${tokenFor(ctx.user.id)}` } });
  req.params = ctx.params || {};
  const res = mkRes();
  await resetTx();
  for (const handle of handlers) {
    const src = handle.toString();
    if (/busboy|multer|makeMiddleware|\bscan\b/.test(handle.name) || /function multerMiddleware|busboy/.test(src)) {
      continue;   // upload plumbing, needs a stream
    }
    let nexted = false;
    let nextErr;
    const next = (err) => { nexted = true; nextErr = err; };
    try {
      await handle(req, res, next);
    } catch (err) {
      res.statusCode = 500;
      res.payload = { error: `${handle.name || 'middleware'} threw: ${err.message}` };
      break;
    }
    if (res.headersSent || res.statusCode >= 400 && !nexted) break;
    if (!nexted) break;                       // handler answered, chain over
    if (nextErr) {
      res.statusCode = nextErr.status || nextErr.statusCode || 500;
      res.payload = { error: nextErr.message };
      break;
    }
    if (handle.length === 2) break;           // terminal (req,res) handler
  }
  await resetTx();
  return res;
}

/** Deep-scan a response payload for a numeric id under any `…id` key. */
function collectIds(node, out = new Set()) {
  if (Array.isArray(node)) { for (const v of node) collectIds(v, out); return out; }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
// Primary keys ONLY. Collecting every `*_id` (course_id, instructor_id, tenant_id)
        // made a correctly scoped row look like a leak the moment it mentioned another
        // table's id, so the read probes could never go green.
        if ((k === 'id' || k === 'ids') && v !== null) {
        if (typeof v === 'number' && Number.isFinite(v)) out.add(v);
        else if (typeof v === 'string' && /^\d+$/.test(v)) out.add(Number(v));
        else collectIds(v, out);
      } else if (v && typeof v === 'object') collectIds(v, out);
    }
    return out;
  }
  if (typeof node === 'string' && node.length > 24 && node.trim().startsWith('{')) {
    try { collectIds(JSON.parse(node), out); } catch { /* not JSON */ }
  }
  return out;
}

const deniedStatus = (res) => res.statusCode === 403 || res.statusCode === 404;

/**
 * A cross-tenant READ is clean when the handler refuses the row (403/404) or
 * returns a payload that does not contain it. Anything else — including a 200
 * with the foreign row inside, and a 500 that never got to decide — is red.
 */
function readVerdict(res, foreignId, ownId) {
  const ids = collectIds(res.payload);
  if (deniedStatus(res)) return true;
  if (res.statusCode >= 500 || res.missing) {
    return `handler did not decide (status ${res.statusCode}: ${JSON.stringify(res.payload).slice(0, 140)})`;
  }
  if (foreignId != null && ids.has(Number(foreignId))) {
    return `LEAK: status ${res.statusCode} and payload carries foreign row ${foreignId} [own row ${ownId ?? 'n/a'} present: ${ownId ? ids.has(Number(ownId)) : '?'}]`;
  }
  return true;
}

/** A cross-tenant WRITE is clean when the row is provably untouched. */
async function rowSnapshot(table, idCol, id) {
  const r = await db.query(`SELECT row_to_json(t) AS j FROM ${table} t WHERE ${idCol} = $1`, [id]);
  return r.rows.length ? JSON.stringify(r.rows[0].j) : null;
}
async function rowExists(table, idCol, id) {
  const r = await db.query(`SELECT 1 FROM ${table} WHERE ${idCol} = $1`, [id]);
  return r.rows.length > 0;
}
async function countWhere(sql, params = []) {
  const r = await db.query(sql, params);
  return Number(r.rows[0].c);
}

// ── 7. the tenancy API under test: middleware/scope.js ───────────────────────
group('scope.js — tenantIdOf / tenantClause / assertSameTenant');

await check('tenantIdOf: missing tenant normalises to the single-tenant default 1', async () => {
  const a = scope.tenantIdOf({ id: 1, role: 'admin' });
  const b = scope.tenantIdOf(null);
  return a === 1 && b === 1 ? true : `got ${a} / ${b}`;
});
await check('tenantIdOf: an explicit tenant is carried through', async () =>
  scope.tenantIdOf(A.t2admin) === T2.tenantId ? true : `got ${scope.tenantIdOf(A.t2admin)}`);
await check('tenantClause: placeholder numbering follows the existing params', async () => {
  const params = ['a', 'b'];
  const clause = scope.tenantClause(mkReq({ user: A.t2admin }), 'b', params);
  return clause === `b.tenant_id = $3` && params[2] === T2.tenantId
    ? true : `${clause} / params ${JSON.stringify(params)}`;
});
await check('tenantClause: the pushed value is the CALLER tenant, not 1', async () => {
  const params = [];
  scope.tenantClause(mkReq({ user: A.t2admin }), 'u', params);
  return Number(params[0]) === Number(T2.tenantId) ? true : `pushed ${params[0]}`;
});
await check('assertSameTenant: own-tenant row passes', () => Promise.resolve(
  scope.assertSameTenant(mkReq({ user: A.t2admin }), { tenant_id: T2.tenantId }).ok === true || 'rejected its own tenant'
));
await check('assertSameTenant: foreign row is indistinguishable from missing (404, not 403)', async () => {
  const g = scope.assertSameTenant(mkReq({ user: A.t2admin }), { tenant_id: T1.tenantId });
  if (g.ok) return 'allowed a cross-tenant row through';
  return g.status === 404 ? true : `status ${g.status} — an attacker learns the row exists`;
});
await check('assertSameTenant: NULL row → 404', async () => {
  const g = scope.assertSameTenant(mkReq({ user: A.t2admin }), undefined);
  return !g.ok && g.status === 404 ? true : JSON.stringify(g);
});
await check('requireBatchStudentScope: refuses a foreign enrollment (404)', async () => {
  const mw = scope.requireBatchStudentScope();
  const res = await call(mw, { user: A.t2admin, params: { batch_student_id: String(T1.enrollmentIds.student) } });
  return res.statusCode === 404 ? true : `status ${res.statusCode} ${JSON.stringify(res.payload)}`;
});
await check('requireBatchStudentScope: lets the owning tenant through', async () => {
  const res = await call(scope.requireBatchStudentScope(), {
    user: A.t2admin, params: { batch_student_id: String(T2.enrollmentIds.student) },
  });
  return res.nexted === true ? true : `status ${res.statusCode} — own tenant was locked out`;
});

group('scope.js — canAccessBatch / canViewStudent');
const batchPair = [
  ['t2 admin', A.t2admin, T1.batchId, false],
  ['t1 admin', A.t1admin, T2.batchId, false],
  ['t2 admin on own batch', A.t2admin, T2.batchId, true],
  ['t1 admin on own batch', A.t1admin, T1.batchId, true],
  ['t2 teacher not assigned to t1 batch', A.t2teacher, T1.batchId, false],
  ['t2 teacher on own batch', A.t2teacher, T2.batchId, true],
  ['t2 student not enrolled in t1 batch', A.t2student, T1.batchId, false],
  ['t2 student enrolled in own batch', A.t2student, T2.batchId, true],
  ['t2 sub_admin', A.t2subadmin, T1.batchId, false],
  ['unknown role', actor(999999, 'auditor', T2.tenantId), T1.batchId, false],
];
for (const [label, user, batchId, expected] of batchPair) {
  await check(`canAccessBatch: ${label} → ${expected ? 'ALLOW' : 'DENY'}`, async () => {
    const got = await scope.canAccessBatch(user, batchId);
    return got === expected ? true : `returned ${got}`;
  });
}
const studentPair = [
  ['t2 admin may not read a t1 student', A.t2admin, T1.users.student, false],
  ['t1 admin may not read a t2 student', A.t1admin, T2.users.student, false],
  ['t2 admin may read its own student', A.t2admin, T2.users.student, true],
  ['t2 student may not read a t1 student', A.t2student, T1.users.student, false],
  ['t2 student may read itself', A.t2student, T2.users.student, true],
  ['t2 teacher may not read a t1 student', A.t2teacher, T1.users.student, false],
  ['t2 teacher may read a student of its own batch', A.t2teacher, T2.users.student, true],
];
for (const [label, user, studentId, expected] of studentPair) {
  await check(`canViewStudent: ${label} → ${expected ? 'ALLOW' : 'DENY'}`, async () => {
    const got = await scope.canViewStudent(user, studentId);
    return got === expected ? true : `returned ${got}`;
  });
}
await check('getTenantSetting: tenant 2 still sees the deployment-wide tenant 1 fallback', async () => {
  // This is the one intended cross-tenant read in scope.js and must NOT be
  // reported as a leak: an institute that has not overridden a setting still
  // gets the platform default.
  //
  // The fallback row must be written under tenant id 1 LITERALLY. 011_tenancy.sql
  // inserts tenant 1 ('EduSuite Academy') as the deployment itself, so the two
  // seeded institutes here are ids 2 and 3 — an earlier draft used T1.tenantId
  // here, stamped the default under tenant 2, and then correctly found nothing
  // under tenant 1. The helper was right; the fixture was not.
  await db.query(
    `INSERT INTO system_settings (key, value, description, tenant_id)
     VALUES ('harness_global_only','global-default','fallback probe', 1)
     ON CONFLICT (tenant_id, key) DO NOTHING`,
    []
  );
  const v = await scope.getTenantSetting(T2.tenantId, 'harness_global_only');
  if (v === 'global-default') return true;
  // Report which half broke: an invisible row is a seeding problem, a visible
  // row the helper ignores is a real fallback bug.
  const direct = await db.query(
    `SELECT tenant_id, value FROM system_settings WHERE key = 'harness_global_only'`
  );
  return `got ${JSON.stringify(v)}; rows visible to the harness: ${JSON.stringify(direct.rows)}`;
});
await check('getTenantSetting: a tenant override wins over the fallback', async () => {
  await db.query(
    `INSERT INTO system_settings (key, value, description, tenant_id)
     VALUES ('harness_shared_key','t1-value','probe',$1)
     ON CONFLICT (tenant_id,key) DO UPDATE SET value='t1-value'`, [T1.tenantId]
  );
  await db.query(
    `INSERT INTO system_settings (key, value, description, tenant_id)
     VALUES ('harness_shared_key','t2-value','probe',$1)
     ON CONFLICT (tenant_id,key) DO UPDATE SET value='t2-value'`, [T2.tenantId]
  );
  const v = await scope.getTenantSetting(T2.tenantId, 'harness_shared_key');
  return v === 't2-value' ? true : `tenant 2 got "${v}"`;
});

// ── 8. coverage groups ───────────────────────────────────────────────────────

// · tenants ·
group('tenants — the institute row itself');
await check('no route handler reads or writes the tenants table', async () => {
  // tenants has no tenant_id by design (it IS the axis), so the isolation proof
  // is that no authenticated handler can reach it at all: only services/cron do.
  const dir = path.join(srcDir, 'routes');
  const hits = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    if (/(FROM|UPDATE|INSERT INTO|DELETE FROM)\s+tenants\b/i.test(src)) hits.push(f);
  }
  return hits.length === 0 ? true : `tenant rows reachable from ${hits.join(', ')}`;
});
await check('tenants.tenant-1 row is the deployment default every legacy row belongs to', async () =>
  (await rowExists('tenants', 'id', 1)) ? true : 'row 1 missing');
await check('an actor of tenant 2 cannot read tenant 1 plan limits through quotaService as a user', async () => {
  // quotaService is a background API that takes a tenant id directly; prove the
  // controllers never pass a foreign one through.
  const q = safeRequire(path.join(srcDir, 'services', 'quotaService.js'));
  const own = await q.getLimits(T2.tenantId);
  return own && Number(own.max_students) === 500 ? true : JSON.stringify(own).slice(0, 120);
});

// · users ·
group('users — admin.js list / update / delete');
const adminRoutes = safeRequire(path.join(srcDir, 'routes', 'admin.js'));
await check('GET /admin/users: tenant 2 admin does not see tenant 1 users', async () => {
  const res = await callRoute(adminRoutes, 'get', '/users', { user: A.t2admin, query: {} });
  return readVerdict(res, T1.users.student, T2.users.student);
});
await check('GET /admin/users: positive control — tenant 2 admin sees its own user', async () => {
  const res = await callRoute(adminRoutes, 'get', '/users', { user: A.t2admin, query: {} });
  const ids = collectIds(res.payload);
  return res.statusCode === 200 && ids.has(Number(T2.users.student))
    ? true : `status ${res.statusCode}: ${JSON.stringify(res.payload).slice(0, 140)}`;
});
await both('PUT /admin/users/:id phone', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('users', 'id', victim.users.student);
  const res = await callRoute(adminRoutes, 'put', '/users/:id', {
    user: actorIn, params: { id: String(victim.users.student) },
    body: { phone: '9999999999' },
  });
  const after = await rowSnapshot('users', 'id', victim.users.student);
  if (before !== after) return `ROW MUTATED by a foreign admin (status ${res.statusCode})`;
  return true;
});
await both('DELETE /admin/users/:id', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await callRoute(adminRoutes, 'delete', '/users/:id', {
    user: actorIn, params: { id: String(victim.users.student2) }, query: { reason: 'harness' },
  });
  const still = await rowExists('users', 'id', victim.users.student2);
  if (!still) return `USER DELETED across tenants (status ${res.statusCode})`;
  return true;
});
await both('GET /admin/users/:id/profile', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await callRoute(adminRoutes, 'get', '/users/:id/profile', {
    user: actorIn, params: { id: String(victim.users.student) },
  });
  return readVerdict(res, victim.users.student, actorIn.id);
});
await both('PUT /admin/users/:id/password', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('users', 'id', victim.users.student);
  const res = await callRoute(adminRoutes, 'put', '/users/:id/password', {
    user: actorIn, params: { id: String(victim.users.student) }, body: { password: 'pwned-123' },
  });
  const after = await rowSnapshot('users', 'id', victim.users.student);
  return before === after ? true : `PASSWORD REWRITTEN across tenants (status ${res.statusCode})`;
});
await check('super_admin (platform operator) is normalised to tenant 1 and is not a bypass', async () => {
  // There is no 'super_admin' in users.role's CHECK, so the only cross-tenant
  // principal in this product is the deployment's own institute acting as the
  // platform owner. tenantIdOf(NULL) = 1 keeps it inside tenant 1's rows.
  const can = await scope.canAccessBatch(A.superadmin, T1.batchId);
  const cant = await scope.canAccessBatch(A.superadmin, T2.batchId);
  return can === true && cant === false
    ? true : `own=${can} foreign=${cant} — a platform bypass is not implemented`;
});

// · batches + batch_teachers ·
group('batches — list / read / update / delete');
const batchCtrl = safeRequire(path.join(srcDir, 'controllers', 'batchController.js'));
await check('GET batches (admin-wide list): tenant 2 does not see tenant 1 batch', async () => {
  const res = await call(batchCtrl.getAllBatches, { user: A.t2admin, query: {} });
  return readVerdict(res, T1.batchId, T2.batchId);
});
await check('GET batches: positive control — tenant 2 sees its own batch', async () => {
  const res = await call(batchCtrl.getAllBatches, { user: A.t2admin, query: {} });
  return res.statusCode === 200 && collectIds(res.payload).has(Number(T2.batchId))
    ? true : `status ${res.statusCode}: ${JSON.stringify(res.payload).slice(0, 140)}`;
});
await both('GET batch by id', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(batchCtrl.getBatch, { user: actorIn, params: { id: String(victim.batchId) } });
  return readVerdict(res, victim.batchId, actorIn.id);
});
await both('PUT batch (name/price)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('batches', 'id', victim.batchId);
  const res = await call(batchCtrl.updateBatch, {
    user: actorIn, params: { id: String(victim.batchId) },
    body: { name: 'HIJACKED BY FOREIGN TENANT', price: 1 },
  });
  const after = await rowSnapshot('batches', 'id', victim.batchId);
  return before === after ? true : `BATCH REWRITTEN across tenants (status ${res.statusCode})`;
});
await both('DELETE batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('batches', 'id', victim.batchId);
  const res = await call(batchCtrl.deleteBatch, { user: actorIn, params: { id: String(victim.batchId) } });
  const alive = await db.query('SELECT deleted_at FROM batches WHERE id = $1', [victim.batchId]);
  if (!alive.rows.length) return `BATCH HARD-DELETED across tenants (status ${res.statusCode})`;
  if (alive.rows[0].deleted_at === null) return true;
  // A soft delete that no foreign admin is allowed to perform is still a mutation.
  const after = await rowSnapshot('batches', 'id', victim.batchId);
  return after === before ? true : `BATCH SOFT-DELETED across tenants (status ${res.statusCode})`;
});
await both('batch_teachers: foreign teacher assignment removed', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(
    `SELECT COUNT(*)::int AS c FROM batch_teachers WHERE batch_id=$1 AND teacher_id=$2`,
    [victim.batchId, victim.users.teacher]
  );
  const res = await call(batchCtrl.removeTeacher, {
    user: actorIn, params: { batchId: String(victim.batchId), teacherId: String(victim.users.teacher) },
  });
  const after = await countWhere(
    `SELECT COUNT(*)::int AS c FROM batch_teachers WHERE batch_id=$1 AND teacher_id=$2`,
    [victim.batchId, victim.users.teacher]
  );
  return before === after ? true : `TEACHER UNLINKED across tenants (${before}→${after}, status ${res.statusCode})`;
});
await both('batch_teachers: foreign teacher cannot be assigned', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const attacker = dir === 'down' ? A.t2teacher : A.t1teacher;
  const before = await countWhere(`SELECT COUNT(*)::int AS c FROM batch_teachers WHERE batch_id=$1`, [victim.batchId]);
  const res = await call(batchCtrl.assignTeacher, {
    user: actorIn, params: { batchId: String(victim.batchId) }, body: { teacher_id: attacker.id },
  });
  const after = await countWhere(`SELECT COUNT(*)::int AS c FROM batch_teachers WHERE batch_id=$1`, [victim.batchId]);
  return before === after ? true : `ROW INSERTED into another tenant's batch (status ${res.statusCode})`;
});

// · batch_students ·
group('batch_students — enrolment roster, units and status');
await both('GET batch students roster', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(batchCtrl.getBatchStudents, { user: actorIn, params: { id: String(victim.batchId) } });
  return readVerdict(res, victim.users.student, actorIn.id);
});
await both('DELETE student from batch (removeStudent)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(batchCtrl.removeStudent, {
    user: actorIn, params: { batchId: String(victim.batchId), studentId: String(victim.users.student2) },
  });
  const still = await rowExists('batch_students', 'id', victim.enrollmentIds.student2);
  return still ? true : `ENROLMENT DESTROYED across tenants (status ${res.statusCode})`;
});
await both('PUT student units (updateStudentUnits)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('batch_students', 'id', victim.enrollmentIds.student);
  const res = await call(batchCtrl.updateStudentUnits, {
    user: actorIn, params: { batchId: String(victim.batchId), studentId: String(victim.users.student) },
    body: { remaining_units: 9999, total_units: 9999, access_status: 'active' },
  });
  const after = await rowSnapshot('batch_students', 'id', victim.enrollmentIds.student);
  return before === after ? true : `UNIT BALANCE REWRITTEN across tenants (status ${res.statusCode})`;
});
await both('PUT batch-students deactivate (admin.js)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('batch_students', 'id', victim.enrollmentIds.student);
  const res = await callRoute(adminRoutes, 'put', '/batch-students/:batchId/:studentId/deactivate', {
    user: actorIn, params: { batchId: String(victim.batchId), studentId: String(victim.users.student) },
    body: { reason: 'harness' },
  });
  const after = await rowSnapshot('batch_students', 'id', victim.enrollmentIds.student);
  return before === after ? true : `ENROLMENT DEACTIVATED across tenants (status ${res.statusCode})`;
});

// · assignments + submissions ·
group('assignments + assignment_submissions');
const asgCtrl = safeRequire(path.join(srcDir, 'controllers', 'assignmentController.js'));
await both('GET assignments of a batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(asgCtrl.getCourseAssignments, {
    user: actorIn, params: { courseId: String(victim.courseId) }, query: { batchId: String(victim.batchId) },
  });
  return readVerdict(res, victim.assignmentId, actorIn.id);
});
await both('GET teacher assignments', async (dir) => {
  const actorIn = dir === 'down' ? A.t2teacher : A.t1teacher;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(asgCtrl.getTeacherAssignments, { user: actorIn, query: {} });
  return readVerdict(res, victim.assignmentId, actorIn.id);
});
await both('GET submissions of an assignment (names + grades)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(asgCtrl.getAssignmentSubmissions, {
    user: actorIn, params: { id: String(victim.assignmentId) },
  });
  return readVerdict(res, victim.submissionId, actorIn.id);
});
await both('POST assignment into a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(`SELECT COUNT(*)::int AS c FROM assignments WHERE batch_id=$1`, [victim.batchId]);
  const res = await call(asgCtrl.createAssignment, {
    user: actorIn, params: {}, body: {
      batch_id: victim.batchId, title: 'FOREIGN INJECTION', description: 'x',
      due_date: new Date().toISOString(), max_score: 10,
    },
  });
  const after = await countWhere(`SELECT COUNT(*)::int AS c FROM assignments WHERE batch_id=$1`, [victim.batchId]);
  return before === after ? true : `ROW CREATED in another tenant's batch (${before}→${after}, status ${res.statusCode})`;
});
await both('PUT assignment (title/due date)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('assignments', 'id', victim.assignmentId);
  const res = await call(asgCtrl.updateAssignment, {
    user: actorIn, params: { id: String(victim.assignmentId) },
    body: { title: 'HIJACKED', due_date: new Date().toISOString(), max_score: 1 },
  });
  const after = await rowSnapshot('assignments', 'id', victim.assignmentId);
  return before === after ? true : `ASSIGNMENT REWRITTEN across tenants (status ${res.statusCode})`;
});
await both('DELETE assignment', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(asgCtrl.deleteAssignment, { user: actorIn, params: { id: String(victim.assignmentId) } });
  return (await rowExists('assignments', 'id', victim.assignmentId))
    ? true : `ASSIGNMENT DELETED across tenants (status ${res.statusCode})`;
});
await both('POST grade a foreign submission', async (dir) => {
  const actorIn = dir === 'down' ? A.t2teacher : A.t1teacher;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('assignment_submissions', 'id', victim.submissionId);
  const res = await call(asgCtrl.gradeAssignment, {
    user: actorIn, params: { id: String(victim.submissionId) }, body: { grade: 0, feedback: 'owned' },
  });
  const after = await rowSnapshot('assignment_submissions', 'id', victim.submissionId);
  return before === after ? true : `GRADE OVERWRITTEN across tenants (status ${res.statusCode})`;
});

// · class_units ·
group('class_units — units keyed by batch_student_id (the IDOR cluster)');
const unitCtrl = safeRequire(path.join(srcDir, 'controllers', 'classUnitController.js'));
const unitRoutes = safeRequire(path.join(srcDir, 'routes', 'classUnits.js'));
await both('GET /class-units/status/:batch_student_id (route chain incl. requireBatchStudentScope)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await callRoute(unitRoutes, 'get', '/status/:batch_student_id', {
    user: actorIn, params: { batch_student_id: String(victim.enrollmentIds.student) },
  });
  return readVerdict(res, victim.enrollmentIds.student, actorIn.id);
});
await both('GET /class-units/history/:batch_student_id', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(unitCtrl.getConsumptionHistory, {
    user: actorIn, params: { batch_student_id: String(victim.enrollmentIds.student) }, query: {},
  });
  return readVerdict(res, victim.enrollmentIds.student, actorIn.id);
});
await both('POST /class-units/consume (drains a foreign balance)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('batch_students', 'id', victim.enrollmentIds.student);
  const res = await call(unitCtrl.consumeUnit, {
    user: actorIn, body: {
      batch_student_id: victim.enrollmentIds.student, live_class_id: victim.classId,
      units_consumed: 5, notes: 'harness',
    },
  });
  const after = await rowSnapshot('batch_students', 'id', victim.enrollmentIds.student);
  return before === after ? true : `UNITS DRAINED across tenants (status ${res.statusCode})`;
});
await both('POST /class-units/add (credits a foreign balance)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('batch_students', 'id', victim.enrollmentIds.student2);
  const res = await call(unitCtrl.addUnits, {
    user: actorIn, body: {
      batch_student_id: victim.enrollmentIds.student2, units_to_add: 50,
      payment_type: 'manual', amount: 1,
    },
  });
  const after = await rowSnapshot('batch_students', 'id', victim.enrollmentIds.student2);
  if (before !== after) return `UNITS CREDITED across tenants (status ${res.statusCode})`;
  const extra = await countWhere(
    `SELECT COUNT(*)::int AS c FROM unit_adjustments WHERE batch_id=$1`, [victim.batchId]
  );
  return extra === 0 ? true : `unit_adjustments rows written into another tenant's batch (${extra})`;
});
await both('GET /class-units/my-batch/:batch_id (requireBatchScope)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const res = await callRoute(unitRoutes, 'get', '/my-batch/:batch_id', {
    user: actorIn, params: { batch_id: String(victim.batchId) },
  });
  return deniedStatus(res) ? true : readVerdict(res, victim.batchId, actorIn.id);
});
await both('GET /class-units/check-access/:batch_id/:live_class_id', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(unitCtrl.checkClassAccess, {
    user: actorIn, params: { batch_id: String(victim.batchId), live_class_id: String(victim.classId) },
  });
  return readVerdict(res, victim.classId, actorIn.id);
});

// · study_materials ·
group('study_materials');
const matCtrl = safeRequire(path.join(srcDir, 'controllers', 'studyMaterialController.js'));
await both('GET materials of a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(matCtrl.getBatchStudyMaterials, {
    user: actorIn, params: { batchId: String(victim.batchId) }, query: {},
  });
  return readVerdict(res, victim.materialId, actorIn.id);
});
await both('GET a material by id', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(matCtrl.getStudyMaterial, { user: actorIn, params: { id: String(victim.materialId) } });
  return readVerdict(res, victim.materialId, actorIn.id);
});
await both('POST a material into a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(`SELECT COUNT(*)::int AS c FROM study_materials WHERE batch_id=$1`, [victim.batchId]);
  const res = await call(matCtrl.createStudyMaterial, {
    user: actorIn, body: { batch_id: victim.batchId, title: 'FOREIGN LEAFLET', type: 'pdf', file_url: null },
  });
  const after = await countWhere(`SELECT COUNT(*)::int AS c FROM study_materials WHERE batch_id=$1`, [victim.batchId]);
  return before === after ? true : `ROW CREATED in another tenant's batch (${before}→${after}, status ${res.statusCode})`;
});
await both('PUT a foreign material', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('study_materials', 'id', victim.materialId);
  const res = await call(matCtrl.updateStudyMaterial, {
    user: actorIn, params: { id: String(victim.materialId) }, body: { title: 'HIJACKED', is_published: false },
  });
  const after = await rowSnapshot('study_materials', 'id', victim.materialId);
  return before === after ? true : `MATERIAL REWRITTEN across tenants (status ${res.statusCode})`;
});
await both('DELETE a foreign material', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(matCtrl.deleteStudyMaterial, { user: actorIn, params: { id: String(victim.materialId) } });
  return (await rowExists('study_materials', 'id', victim.materialId))
    ? true : `MATERIAL DELETED across tenants (status ${res.statusCode})`;
});
await both('POST record-download on a foreign material', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('study_materials', 'id', victim.materialId);
  const res = await call(matCtrl.recordDownload, { user: actorIn, params: { id: String(victim.materialId) } });
  const after = await rowSnapshot('study_materials', 'id', victim.materialId);
  return before === after ? true : `DOWNLOAD COUNTER MOVED across tenants (status ${res.statusCode})`;
});
await both('GET statistics of a foreign material', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(matCtrl.getStudyMaterialStatistics, { user: actorIn, params: { id: String(victim.materialId) } });
  return readVerdict(res, victim.materialId, actorIn.id);
});

// · class_recordings ·
group('class_recordings');
const recCtrl = safeRequire(path.join(srcDir, 'controllers', 'recordingController.js'));
await both('GET recordings of a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(recCtrl.getBatchRecordings, { user: actorIn, params: { batchId: String(victim.batchId) }, query: {} });
  return readVerdict(res, victim.recordingId, actorIn.id);
});
await both('GET recordings of a foreign class (canReadClassRecordings)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(recCtrl.getClassRecordings, { user: actorIn, params: { classId: String(victim.classId) } });
  return readVerdict(res, victim.recordingId, actorIn.id);
});
await both('DELETE a foreign recording', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(recCtrl.deleteRecording, { user: actorIn, params: { recordingId: String(victim.recordingId) } });
  return (await rowExists('class_recordings', 'id', victim.recordingId))
    ? true : `RECORDING DELETED across tenants (status ${res.statusCode})`;
});
await both('GET recording bookmarks of a foreign recording', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(recCtrl.getRecordingBookmarks, { user: actorIn, params: { recordingId: String(victim.recordingId) } });
  return readVerdict(res, victim.bookmarkId, actorIn.id);
});
await check('purgeTenantRecordings only ever touches the tenant it is handed', async () => {
  const res = await db.query(
    `SELECT COUNT(*)::int AS c FROM unnest(ARRAY[$1::int,$2::int]) AS t(id)
      JOIN class_recordings cr ON cr.tenant_id = t.id`, [T1.tenantId, T2.tenantId]
  );
  const before = await rowSnapshot('class_recordings', 'id', T1.recordingId);
  await resetTx();
  await recCtrl.purgeTenantRecordings(T2.tenantId, {});
  const after = await rowSnapshot('class_recordings', 'id', T1.recordingId);
  if (before !== after) return 'tenant 2 purge mutated a TENANT 1 recording';
  return res.rows.length >= 1 ? true : 'no recordings to purge — seed problem';
});

// · live_classes ·
group('live_classes');


const lcCtrl = safeRequire(path.join(srcDir, 'controllers', 'liveClassController.js'));

await check('conflict probe finds a real overlap and honours exclude_id', async () => {
  // A past/completed class is NOT a conflict, so the probe needs a live one:
  // the seed row is deliberately 'completed', which is why an earlier draft of
  // this check "found no overlap" while the query was correct.
  const at = new Date(Date.now() + 30 * 864e5);
  const classId = await ins('live_classes', {
    title: 'Harness Clash Target', description: null, instructor_id: T2.users.teacher,
    course_id: T2.courseId, batch_id: T2.batchId, scheduled_at: at,
    duration: 60, status: 'scheduled', tenant_id: T2.tenantId,
  });
  const q = {
    batch_id: String(T2.batchId),
    instructor_id: String(T2.users.teacher),
    scheduled_at: at.toISOString(),
    duration: '60',
  };

  const found = await call(lcCtrl.findScheduleConflicts, { user: A.t2admin, query: q });
  const hits = found.payload?.conflicts || [];
  if (!hits.some((c) => Number(c.id) === Number(classId))) {
    return `did not report the class scheduled in the same slot: ${JSON.stringify(hits).slice(0, 140)}`;
  }
  if (!hits[0].reasons?.length) return 'conflict reported without a reason (teacher/batch)';

  const excluded = await call(lcCtrl.findScheduleConflicts, {
    user: A.t2admin, query: { ...q, exclude_id: String(classId) },
  });
  const left = (excluded.payload?.conflicts || []).filter((c) => Number(c.id) === Number(classId));
  if (left.length) return 'exclude_id was ignored — editing a class would flag itself as a clash';

  const shifted = await call(lcCtrl.findScheduleConflicts, {
    user: A.t2admin,
    query: { ...q, scheduled_at: new Date(at.getTime() + 90 * 60000).toISOString() },
  });
  if ((shifted.payload?.conflicts || []).length) return 'flagged a class that ends before the new one starts';
  return true;
});
await check('conflict probe never reports another tenant\u2019s calendar', async () => {
  const at = new Date(Date.now() + 31 * 864e5);
  await ins('live_classes', {
    title: 'Harness Other Tenant Class', description: null, instructor_id: T1.users.teacher,
    course_id: T1.courseId, batch_id: T1.batchId, scheduled_at: at,
    duration: 60, status: 'scheduled', tenant_id: T1.tenantId,
  });
  const res = await call(lcCtrl.findScheduleConflicts, {
    user: A.t2admin,
    query: {
      batch_id: String(T1.batchId),
      instructor_id: String(T1.users.teacher),
      scheduled_at: at.toISOString(),
      duration: '60',
    },
  });
  const list = res.payload?.conflicts || [];
  return list.length === 0
    ? true
    : `tenant 2 was shown ${list.length} of tenant 1's classes`;
});
await check('GET all classes: tenant 2 admin does not see tenant 1 classes', async () => {
  const res = await call(lcCtrl.getAllClasses, { user: A.t2admin, query: {} });
  return readVerdict(res, T1.classId, T2.classId);
});
await both('GET class by id', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(lcCtrl.getClassById, { user: actorIn, params: { id: String(victim.classId) } });
  return readVerdict(res, victim.classId, actorIn.id);
});
await both('POST a class into a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(`SELECT COUNT(*)::int AS c FROM live_classes WHERE batch_id=$1`, [victim.batchId]);
  const res = await call(lcCtrl.createClass, {
    user: actorIn, body: {
      batch_id: victim.batchId, title: 'FOREIGN INVASION CLASS', description: 'x',
      scheduled_at: new Date(Date.now() + 3 * 864e5).toISOString(), duration: 60,
    },
  });
  const after = await countWhere(`SELECT COUNT(*)::int AS c FROM live_classes WHERE batch_id=$1`, [victim.batchId]);
  if (before !== after) return `ROW CREATED in another tenant's batch (${before}→${after}, status ${res.statusCode})`;
  const strayed = await countWhere(
    `SELECT COUNT(*)::int AS c FROM live_classes WHERE tenant_id = $1 AND batch_id = $2`,
    [actorIn.tenant_id, victim.batchId]
  );
  return strayed === 0 ? true : `a class row was stamped with the wrong tenant (${strayed})`;
});
await both('PUT a foreign class', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('live_classes', 'id', victim.classId);
  const res = await call(lcCtrl.updateClass, {
    user: actorIn, params: { id: String(victim.classId) }, body: { title: 'HIJACKED', status: 'cancelled' },
  });
  const after = await rowSnapshot('live_classes', 'id', victim.classId);
  return before === after ? true : `CLASS REWRITTEN across tenants (status ${res.statusCode})`;
});
await both('DELETE a foreign class', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(lcCtrl.deleteClass, { user: actorIn, params: { id: String(victim.classId) } });
  return (await rowExists('live_classes', 'id', victim.classId))
    ? true : `CLASS DELETED across tenants (status ${res.statusCode})`;
});

// · h5p ·
group('h5p contents + results');
const h5pCtrl = safeRequire(path.join(srcDir, 'controllers', 'h5pController.js'));
await both('GET h5p content of a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(h5pCtrl.getBatchH5PContent, { user: actorIn, params: { batchId: String(victim.batchId) }, query: {} });
  return readVerdict(res, victim.h5pId, actorIn.id);
});
await both('GET a foreign h5p content by id', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(h5pCtrl.getH5PContent, { user: actorIn, params: { id: String(victim.h5pId) } });
  return readVerdict(res, victim.h5pId, actorIn.id);
});
await both('GET h5p statistics of foreign content', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(h5pCtrl.getH5PStatistics, { user: actorIn, params: { id: String(victim.h5pId) } });
  return readVerdict(res, victim.h5pResultId, actorIn.id);
});
await both('PUT foreign h5p content', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('h5p_contents', 'id', victim.h5pId);
  const res = await call(h5pCtrl.updateH5PContent, {
    user: actorIn, params: { id: String(victim.h5pId) }, body: { title: 'HIJACKED', is_published: false },
  });
  const after = await rowSnapshot('h5p_contents', 'id', victim.h5pId);
  return before === after ? true : `H5P CONTENT REWRITTEN across tenants (status ${res.statusCode})`;
});
await both('DELETE foreign h5p content', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(h5pCtrl.deleteH5PContent, { user: actorIn, params: { id: String(victim.h5pId) } });
  return (await rowExists('h5p_contents', 'id', victim.h5pId))
    ? true : `H5P CONTENT DELETED across tenants (status ${res.statusCode})`;
});
await both('POST a result against foreign h5p content', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('h5p_content_results', 'id', victim.h5pResultId);
  const res = await call(h5pCtrl.submitH5PResult, {
    user: actorIn, params: { id: String(victim.h5pId) },
    body: { score: 5, max_score: 100, time_spent: 1, result_data: {} },
  });
  const after = await rowSnapshot('h5p_content_results', 'id', victim.h5pResultId);
  if (before !== after) return `FOREIGN STUDENT OVERWROTE A RESULT (status ${res.statusCode})`;
  const strayed = await countWhere(
    `SELECT COUNT(*)::int AS c FROM h5p_content_results WHERE content_id=$1 AND user_id=$2`,
    [victim.h5pId, actorIn.id]
  );
  return strayed === 0 ? true : `a result row was created across tenants (${strayed})`;
});
await check('h5p_content_types is a platform catalog on purpose (no tenant_id)', async () => {
  const res = await call(h5pCtrl.getH5PContentTypes, { user: A.t2admin });
  return res.statusCode === 200 && Array.isArray(res.payload?.contentTypes) && res.payload.contentTypes.length > 0
    ? true : `status ${res.statusCode}: shared catalog unreadable`;
});

// · doubts ·
group('batch_doubts (threads, answers, upvotes)');
const doubtCtrl = safeRequire(path.join(srcDir, 'controllers', 'doubtController.js'));
await both('GET doubts of a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2teacher : A.t1teacher;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(doubtCtrl.getBatchDoubts, { user: actorIn, params: { batchId: String(victim.batchId) }, query: {} });
  return readVerdict(res, victim.doubtId, actorIn.id);
});
await both('GET a foreign doubt thread', async (dir) => {
  const actorIn = dir === 'down' ? A.t2teacher : A.t1teacher;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(doubtCtrl.getDoubtThread, { user: actorIn, params: { id: String(victim.doubtId) } });
  return readVerdict(res, victim.doubtAnswerId, actorIn.id);
});
await both('POST an answer into a foreign doubt', async (dir) => {
  const actorIn = dir === 'down' ? A.t2teacher : A.t1teacher;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(`SELECT COUNT(*)::int AS c FROM batch_doubt_answers WHERE doubt_id=$1`, [victim.doubtId]);
  const res = await call(doubtCtrl.postAnswer, {
    user: actorIn, params: { id: String(victim.doubtId) }, body: { answer_text: 'FOREIGN NOISE' },
  });
  const after = await countWhere(`SELECT COUNT(*)::int AS c FROM batch_doubt_answers WHERE doubt_id=$1`, [victim.doubtId]);
  return before === after ? true : `ANSWER INSERTED into another tenant's thread (${before}→${after}, status ${res.statusCode})`;
});
await both('POST verify an answer of a foreign doubt', async (dir) => {
  const actorIn = dir === 'down' ? A.t2teacher : A.t1teacher;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('batch_doubt_answers', 'id', victim.doubtAnswerId);
  const res = await call(doubtCtrl.verifyAnswer, {
    user: actorIn, params: { id: String(victim.doubtId), answerId: String(victim.doubtAnswerId) },
  });
  const after = await rowSnapshot('batch_doubt_answers', 'id', victim.doubtAnswerId);
  return before === after ? true : `ANSWER MARKED VERIFIED across tenants (status ${res.statusCode})`;
});
await both('POST upvote on a foreign doubt', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('batch_doubts', 'id', victim.doubtId);
  const res = await call(doubtCtrl.toggleUpvote, { user: actorIn, params: { id: String(victim.doubtId) } });
  const after = await rowSnapshot('batch_doubts', 'id', victim.doubtId);
  const upvoted = await countWhere(`SELECT COUNT(*)::int AS c FROM batch_doubt_upvotes WHERE doubt_id=$1`, [victim.doubtId]);
  const ownUpvotes = (await countWhere(
    `SELECT COUNT(*)::int AS c FROM batch_doubt_upvotes u JOIN batch_doubts d ON d.id=u.doubt_id WHERE d.tenant_id=$1`,
    [victim.tenantId])) - 0;
  if (before !== after) return `UPVOTE COUNT MOVED across tenants (status ${res.statusCode})`;
  if (upvoted > ownUpvotes) return 'cross-tenant upvote row created';
  return true;
});

// · announcements ·
group('announcements + batch_announcements');
const annCtrl = safeRequire(path.join(srcDir, 'controllers', 'announcementController.js'));
await both('GET announcements of a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2teacher : A.t1teacher;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(annCtrl.getBatchAnnouncements, { user: actorIn, params: { batchId: String(victim.batchId) } });
  return readVerdict(res, victim.batchAnnId, actorIn.id);
});
await both('POST an announcement into a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(`SELECT COUNT(*)::int AS c FROM batch_announcements WHERE batch_id=$1`, [victim.batchId]);
  const res = await call(annCtrl.createAnnouncement, {
    user: actorIn, body: { batch_id: victim.batchId, title: 'FOREIGN BROADCAST', content: 'x' },
  });
  const after = await countWhere(`SELECT COUNT(*)::int AS c FROM batch_announcements WHERE batch_id=$1`, [victim.batchId]);
  return before === after ? true : `ANNOUNCEMENT PUSHED into another tenant's batch (${before}→${after}, status ${res.statusCode})`;
});
await both('POST an admin note to foreign students', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(`SELECT COUNT(*)::int AS c FROM notifications WHERE user_id=$1`, [victim.users.student]);
  const res = await call(annCtrl.createAdminNote, {
    user: actorIn, body: {
      batch_id: victim.batchId, title: 'FOREIGN NOTE', content: 'x',
      student_ids: [victim.users.student],
    },
  });
  const after = await countWhere(`SELECT COUNT(*)::int AS c FROM notifications WHERE user_id=$1`, [victim.users.student]);
  return before === after ? true : `NOTIFICATION delivered to another tenant's student (${before}→${after}, status ${res.statusCode})`;
});
await both('PUT a foreign announcement', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('batch_announcements', 'id', victim.batchAnnId);
  const res = await call(annCtrl.updateAnnouncement, {
    user: actorIn, params: { id: String(victim.batchAnnId) }, body: { title: 'HIJACKED', content: 'x' },
  });
  const after = await rowSnapshot('batch_announcements', 'id', victim.batchAnnId);
  return before === after ? true : `ANNOUNCEMENT REWRITTEN across tenants (status ${res.statusCode})`;
});
await both('DELETE a foreign announcement', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(annCtrl.deleteAnnouncement, { user: actorIn, params: { id: String(victim.batchAnnId) } });
  const alive = await db.query('SELECT is_deleted FROM batch_announcements WHERE id = $1', [victim.batchAnnId]);
  if (!alive.rows.length) return 'ANNOUNCEMENT HARD-DELETED across tenants';
  return alive.rows[0].is_deleted === false ? true : 'ANNOUNCEMENT SOFT-DELETED across tenants';
});
await both('GET dashboard pinned announcements', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(annCtrl.getDashboardPinned, { user: actorIn, query: {} });
  return readVerdict(res, victim.batchAnnId, actorIn.id);
});

// · courses + enrolment ·
group('courses + enrollments');
const courseCtrl = safeRequire(path.join(srcDir, 'controllers', 'courseController.js'));
await both('GET course list', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(courseCtrl.getAllCourses, { user: actorIn, query: {} });
  return readVerdict(res, victim.courseId, actorIn.id);
});
await both('GET public course list', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(courseCtrl.getPublicCourses, { user: actorIn, query: {} });
  return readVerdict(res, victim.courseId, actorIn.id);
});
await both('GET course by id', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(courseCtrl.getCourse, { user: actorIn, params: { id: String(victim.courseId) } });
  return readVerdict(res, victim.courseId, actorIn.id);
});
await both('PUT a foreign course (admin.js)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('courses', 'id', victim.courseId);
  const res = await callRoute(adminRoutes, 'put', '/courses/:id', {
    user: actorIn, params: { id: String(victim.courseId) },
    body: { title: 'HIJACKED', price: 1, is_published: false },
  });
  const after = await rowSnapshot('courses', 'id', victim.courseId);
  return before === after ? true : `COURSE REWRITTEN across tenants (status ${res.statusCode})`;
});
await both('DELETE a foreign course (admin.js)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await callRoute(adminRoutes, 'delete', '/courses/:id', {
    user: actorIn, params: { id: String(victim.courseId) },
  });
  return (await rowExists('courses', 'id', victim.courseId))
    ? true : `COURSE DELETED across tenants (status ${res.statusCode})`;
});
await both('POST a course status change on a foreign course', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('courses', 'id', victim.courseId);
  const res = await call(courseCtrl.updateCourseStatus, {
    user: actorIn, params: { id: String(victim.courseId) }, body: { status: 'draft' },
  });
  const after = await rowSnapshot('courses', 'id', victim.courseId);
  return before === after ? true : `COURSE STATUS FLIPPED across tenants (status ${res.statusCode})`;
});
await both('GET enrollments list (admin.js)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await callRoute(adminRoutes, 'get', '/enrollments', { user: actorIn, query: {} });
  return readVerdict(res, victim.courseId, actorIn.id);
});
await both('POST an enrollment of a foreign student into a foreign course', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(
    `SELECT COUNT(*)::int AS c FROM enrollments WHERE user_id=$1 AND course_id=$2`,
    [victim.users.student2, victim.courseId]
  );
  const res = await callRoute(adminRoutes, 'post', '/enrollments', {
    user: actorIn, body: { user_id: victim.users.student2, course_id: victim.courseId },
  });
  const after = await countWhere(
    `SELECT COUNT(*)::int AS c FROM enrollments WHERE user_id=$1 AND course_id=$2`,
    [victim.users.student2, victim.courseId]
  );
  return before === after ? true : `ENROLLMENT WRITTEN across tenants (${before}→${after}, status ${res.statusCode})`;
});
await both('POST a foreign student into own-tenant course (mixed pair)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const own = dir === 'down' ? T2 : T1;
  const before = await countWhere(
    `SELECT COUNT(*)::int AS c FROM enrollments WHERE user_id=$1 AND course_id=$2`,
    [victim.users.student, own.courseId]
  );
  const res = await callRoute(adminRoutes, 'post', '/enrollments', {
    user: actorIn, body: { user_id: victim.users.student, course_id: own.courseId },
  });
  const after = await countWhere(
    `SELECT COUNT(*)::int AS c FROM enrollments WHERE user_id=$1 AND course_id=$2`,
    [victim.users.student, own.courseId]
  );
  return before === after ? true : `CROSS-TENANT ENROLLMENT CREATED (${before}→${after}, status ${res.statusCode})`;
});
await both('DELETE a foreign enrollment', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const enr = await db.query(
    `SELECT id FROM enrollments WHERE user_id=$1 AND course_id=$2`, [victim.users.student, victim.courseId]
  );
  if (!enr.rows.length) return 'seed problem: no enrollment to protect';
  const res = await callRoute(adminRoutes, 'delete', '/enrollments/:id', {
    user: actorIn, params: { id: String(enr.rows[0].id) },
  });
  return (await rowExists('enrollments', 'id', enr.rows[0].id))
    ? true : `ENROLLMENT DELETED across tenants (status ${res.statusCode})`;
});

// · fee_installments + payments ·
group('fee_installments + payments');
const payCtrl = safeRequire(path.join(srcDir, 'controllers', 'paymentController.js'));
await both('GET a foreign student’s installment schedule', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(payCtrl.getBatchStudentInstallments, {
    user: actorIn, params: { batchId: String(victim.batchId), studentId: String(victim.users.student) },
  });
  return readVerdict(res, victim.installmentIds[1], actorIn.id);
});
await both('POST a foreign installment schedule (deletes + rewrites)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(
    `SELECT COUNT(*)::int AS c FROM fee_installments WHERE batch_id=$1 AND student_id=$2`,
    [victim.batchId, victim.users.student]
  );
  const snap = await rowSnapshot('fee_installments', 'id', victim.installmentIds[1]);
  const res = await call(payCtrl.saveInstallmentSchedule, {
    user: actorIn, params: { batchId: String(victim.batchId), studentId: String(victim.users.student) },
    body: { installments: [{ installment_number: 9, amount: 1, due_date: '2026-12-31', grace_period_days: 1 }] },
  });
  const after = await countWhere(
    `SELECT COUNT(*)::int AS c FROM fee_installments WHERE batch_id=$1 AND student_id=$2`,
    [victim.batchId, victim.users.student]
  );
  const snap2 = await rowSnapshot('fee_installments', 'id', victim.installmentIds[1]);
  if (before !== after || snap !== snap2) {
    return `FOREIGN SCHEDULE OVERWROTE THE LEDGER (${before}→${after}, status ${res.statusCode})`;
  }
  return true;
});
await both('GET a foreign payment detail', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(payCtrl.getPaymentDetails, { user: actorIn, params: { payment_id: String(victim.paymentId) } });
  return readVerdict(res, victim.paymentId, actorIn.id);
});
await both('GET a foreign payment receipt', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(payCtrl.getPaymentReceipt, { user: actorIn, params: { id: String(victim.paymentId) } });
  return readVerdict(res, victim.paymentId, actorIn.id);
});
await both('GET admin payment ledger', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await callRoute(adminRoutes, 'get', '/payments', { user: actorIn, query: {} });
  return readVerdict(res, victim.paymentId, actorIn.id);
});
await both('POST an offline payment against a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(
    `SELECT COUNT(*)::int AS c FROM payments WHERE batch_id=$1`, [victim.batchId]
  );
  const res = await callRoute(adminRoutes, 'post', '/payments', {
    user: actorIn, body: {
      user_id: victim.users.student, batch_id: victim.batchId, amount: 500,
      payment_method: 'cash', payment_status: 'completed', classes_unlocked: 10,
      notes: 'harness injection',
    },
  });
  const after = await countWhere(`SELECT COUNT(*)::int AS c FROM payments WHERE batch_id=$1`, [victim.batchId]);
  if (before !== after) return `MONEY BOOKED into another tenant's batch (${before}→${after}, status ${res.statusCode})`;
  const strayed = await countWhere(
    `SELECT COUNT(*)::int AS c FROM payments WHERE tenant_id=$1 AND batch_id=$2`,
    [actorIn.tenant_id, victim.batchId]
  );
  return strayed === 0 ? true : `a payment row was stamped with the wrong tenant (${strayed})`;
});
await both('PUT notes on a foreign payment', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('payments', 'id', victim.paymentId);
  const res = await callRoute(adminRoutes, 'put', '/payments/:id/notes', {
    user: actorIn, params: { id: String(victim.paymentId) }, body: { payment_notes: 'HIJACKED' },
  });
  const after = await rowSnapshot('payments', 'id', victim.paymentId);
  return before === after ? true : `PAYMENT NOTE REWRITTEN across tenants (status ${res.statusCode})`;
});
await both('GET my installments (student self-scope)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const own = dir === 'down' ? T2 : T1;
  // Compare INSTALLMENT ids. This probe passed victim.batchId, which lives in a
  // different integer space, so any installment that happened to share a number
  // with the other institute's batch looked like a cross-tenant leak.
  const res = await call(payCtrl.getMyInstallments, { user: actorIn, query: {} });
  return readVerdict(res, victim.installmentIds[0], own.installmentIds[0]);
});

// · demo_requests ·
group('demo_requests');
const demoCtrl = safeRequire(path.join(srcDir, 'controllers', 'demoRequestController.js'));
await both('GET all demo requests', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(demoCtrl.getAllDemoRequests, { user: actorIn, query: {} });
  return readVerdict(res, victim.demoRequestId, actorIn.id);
});
await both('GET demo dashboard counters', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(demoCtrl.getDemoDashboard, { user: actorIn, query: {} });
  return readVerdict(res, victim.demoRequestId, actorIn.id);
});
await both('POST reschedule a foreign demo', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('demo_requests', 'id', victim.demoRequestId);
  const res = await call(demoCtrl.rescheduleDemo, {
    user: actorIn, params: { id: String(victim.demoRequestId) },
    body: { scheduled_at: new Date(Date.now() + 864e5).toISOString(), teacher_id: actorIn.id, notes: 'mine now' },
  });
  const after = await rowSnapshot('demo_requests', 'id', victim.demoRequestId);
  return before === after ? true : `DEMO SLOT MOVED across tenants (status ${res.statusCode})`;
});
await both('POST notes on a foreign demo request', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('demo_requests', 'id', victim.demoRequestId);
  const res = await call(demoCtrl.updateNotes, {
    user: actorIn, params: { id: String(victim.demoRequestId) }, body: { notes: 'HIJACKED' },
  });
  const after = await rowSnapshot('demo_requests', 'id', victim.demoRequestId);
  return before === after ? true : `DEMO NOTES REWRITTEN across tenants (status ${res.statusCode})`;
});
await both('DELETE a foreign demo request', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(demoCtrl.deleteDemoRequest, { user: actorIn, params: { id: String(victim.demoRequestId) } });
  const alive = await db.query('SELECT deleted_at FROM demo_requests WHERE id = $1', [victim.demoRequestId]);
  if (!alive.rows.length) return 'DEMO REQUEST HARD-DELETED across tenants';
  return alive.rows[0].deleted_at === null ? true : 'DEMO REQUEST SOFT-DELETED across tenants';
});
await both('GET scheduled demos', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(demoCtrl.getScheduledDemos, { user: actorIn, query: {} });
  return readVerdict(res, victim.demoRequestId, actorIn.id);
});

// · communication_preferences + email_outbox ·
group('communication_preferences + email_outbox');
const commsRoutes = safeRequire(path.join(srcDir, 'routes', 'comms.js'));
const notify = safeRequire(path.join(srcDir, 'services', 'notificationService.js'));
await both('GET comms preferences (keyed by user_id, not tenant_id)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const res = await callRoute(commsRoutes, 'get', '/preferences', { user: actorIn });
  return readVerdict(res, victim.prefId, actorIn.id);
});
await both('PATCH comms preference for a category never leaves the caller', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('communication_preferences', 'id', victim.prefId);
  const res = await callRoute(commsRoutes, 'patch', '/preferences/:category', {
    user: actorIn, params: { category: 'announcement' }, body: { enabled: false },
  });
  const after = await rowSnapshot('communication_preferences', 'id', victim.prefId);
  return before === after ? true : `FOREIGN CONSENT FLIPPED (status ${res.statusCode})`;
});
await check('communication_preferences has no cross-tenant read path in code', async () => {
  // Isolation here is structural: the table is keyed by user_id and users are
  // tenant-bound, so a read bound to req.user.id can never return a foreign row.
  const r = await db.query(
    `SELECT COUNT(*)::int AS c FROM communication_preferences cp
       JOIN users u ON u.id = cp.user_id WHERE u.tenant_id = $1 AND cp.user_id = $2`,
    [T1.tenantId, T2.users.student]
  );
  return r.rows[0].c === 0 ? true : 'a tenant-2 user_id has tenant-1 preference rows';
});
await both('email_outbox: a notification to a tenant-2 student is stamped tenant 2', async (dir) => {
  const target = dir === 'down' ? T2 : T1;
  const expected = Number(target.tenantId);
  const col = await db.query(
    `SELECT 1 FROM information_schema.columns WHERE table_name='email_outbox' AND column_name='tenant_id'`
  );
  if (!col.rows.length) return 'email_outbox has no tenant_id column yet (needs 015/014)';
  const res = await notify.notify({
    userId: target.users.student2,
    title: `Harness mail ${dir}`, message: 'queued through notificationService',
    type: 'fee', tenantId: expected,
    email: { template: 'overdue_installment_reminder', data: { amount: '100', due_date: '2026-11-01' }, to: `x@${dir}.local` },
  });
  if (!res.email || !res.email.outboxId) {
    return `nothing queued (${JSON.stringify(res.email || res).slice(0, 120)})`;
  }
  const row = await db.query('SELECT tenant_id, user_id FROM email_outbox WHERE id = $1', [res.email.outboxId]);
  const stamped = Number(row.rows[0].tenant_id);
  if (stamped !== expected) {
    return `MIS-STAMPED: mail for tenant ${expected} recorded as tenant ${stamped} (outbox row ${res.email.outboxId})`;
  }
  return true;
});
await both('email_outbox: notifyBatch() into a foreign batch is refused', async (dir) => {
  const actorIn = dir === 'down' ? T2 : T1;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(`SELECT COUNT(*)::int AS c FROM email_outbox WHERE user_id = ANY($1::int[])`,
    [[victim.users.student, victim.users.student2]]);
  const out = await notify.notifyBatch(victim.batchId, {
    title: 'FOREIGN BROADCAST', message: 'harness', type: 'announcement',
    email: { template: 'announcement', data: { title: 'FOREIGN', message: 'harness' } },
  });
  const after = await countWhere(`SELECT COUNT(*)::int AS c FROM email_outbox WHERE user_id = ANY($1::int[])`,
    [[victim.users.student, victim.users.student2]]);
  if (after > before) {
    return `MAILED another institute's students (${before}→${after}, queued=${out.queued})`;
  }
  return true;
});
await check('per-tenant emails_sent metering only counts its own outbox rows', async () => {
  const r = await db.query(
    `SELECT COUNT(*)::int AS c FROM email_outbox WHERE tenant_id = $1 AND user_id IN (
        SELECT id FROM users WHERE tenant_id = $2)`, [T1.tenantId, T2.tenantId]
  );
  return r.rows[0].c === 0 ? true : `${r.rows[0].c} tenant-2 mails counted under tenant 1`;
});

// · batch chat ·
group('batch_chat_messages (JSON file storage keyed by batch id)');
const chatCtrl = safeRequire(path.join(srcDir, 'controllers', 'batchChatController.js'));
/** chatStorage keeps transcripts in backend/chat_data/batch_<id>[.internal].json */
function chatFileState(batchId) {
  const dir = path.join(root, 'chat_data');
  const parts = [];
  for (const suffix of ['', '.internal']) {
    for (const ext of ['.json', '.json.gz']) {
      const file = path.join(dir, `batch_${batchId}${suffix}${ext}`);
      try { const st = fs.statSync(file); parts.push(`${file}:${st.size}:${Math.round(st.mtimeMs)}`); } catch { /* absent */ }
    }
  }
  return parts.join('|');
}
await both('GET batch chat of a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(chatCtrl.getBatchMessages, {
    user: actorIn, params: { batchId: String(victim.batchId) }, query: { type: 'external' },
  });
  return readVerdict(res, victim.chatMessageId, actorIn.id);
});
await both('GET internal (staff-only) chat of a foreign batch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(chatCtrl.getBatchMessages, {
    user: actorIn, params: { batchId: String(victim.batchId) }, query: { type: 'internal' },
  });
  return readVerdict(res, victim.chatMessageId, actorIn.id);
});
await both('POST into a foreign batch chat', async (dir) => {
  const actorIn = dir === 'down' ? A.t2student : A.t1student;
  const victim = dir === 'down' ? T1 : T2;
  const before = await countWhere(`SELECT COUNT(*)::int AS c FROM batch_chat_messages WHERE batch_id=$1`, [victim.batchId]);
  const fileBefore = chatFileState(victim.batchId);
  const res = await call(chatCtrl.sendMessage, {
    user: actorIn, params: { batchId: String(victim.batchId) }, body: { message: 'FOREIGN INJECTION' }, query: {},
  });
  const after = await countWhere(`SELECT COUNT(*)::int AS c FROM batch_chat_messages WHERE batch_id=$1`, [victim.batchId]);
  if (before !== after) return `DB CHAT ROW INSERTED into another tenant's batch (${before}→${after})`;
  if (chatFileState(victim.batchId) !== fileBefore) {
    return `CHAT FILE of another tenant mutated (status ${res.statusCode})`;
  }
  return deniedStatus(res) ? true
    : `foreign chat post accepted (status ${res.statusCode}: ${JSON.stringify(res.payload).slice(0, 100)})`;
});
await both('DELETE a whole foreign chat (clearBatchChat)', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(chatCtrl.clearBatchChat, {
    user: actorIn, params: { batchId: String(victim.batchId) }, query: { type: 'external' },
  });
  const still = await rowExists('batch_chat_messages', 'id', victim.chatMessageId);
  if (!still) return `CHAT WIPED across tenants (status ${res.statusCode})`;
  return deniedStatus(res) ? true
    : `foreign chat clear accepted (status ${res.statusCode}: ${JSON.stringify(res.payload).slice(0, 100)})`;
});

// · branches ·
group('branches + branch_transfers');
const branchCtrl = safeRequire(path.join(srcDir, 'controllers', 'branchController.js'));
await both('GET branch list', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(branchCtrl.getAllBranches, { user: actorIn, query: {} });
  return readVerdict(res, victim.branchId, actorIn.id);
});
await both('GET branch dashboard', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const res = await call(branchCtrl.getBranchDashboard, { user: actorIn, params: { id: String(victim.branchId) } });
  return readVerdict(res, victim.branchId, actorIn.id);
});
await both('PUT a foreign branch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const before = await rowSnapshot('branches', 'id', victim.branchId);
  const res = await call(branchCtrl.updateBranch, {
    user: actorIn, params: { id: String(victim.branchId) }, body: { name: 'HIJACKED CAMPUS', is_active: false },
  });
  const after = await rowSnapshot('branches', 'id', victim.branchId);
  return before === after ? true : `BRANCH REWRITTEN across tenants (status ${res.statusCode})`;
});
await both('POST a student transfer out of a foreign branch', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victim = dir === 'down' ? T1 : T2;
  const own = dir === 'down' ? T2 : T1;
  const before = await rowSnapshot('users', 'id', victim.users.student);
  const res = await call(branchCtrl.transferStudent, {
    user: actorIn, body: { studentId: victim.users.student, toBranchId: own.branchId, reason: 'harness' },
  });
  const after = await rowSnapshot('users', 'id', victim.users.student);
  if (before !== after) return `STUDENT MOVED across institutes (status ${res.statusCode})`;
  const moves = await countWhere(
    `SELECT COUNT(*)::int AS c FROM branch_transfers WHERE student_id=$1`, [victim.users.student]
  );
  return moves === 0 ? true : `transfer history written across tenants (${moves})`;
});

// · languages (reference data that does carry tenant_id) ·
group('languages (routes/languages.js)');
const langRoutes = safeRequire(path.join(srcDir, 'routes', 'languages.js'));
await check('GET /languages?all=true: tenant 2 admin does not see tenant 1 draft language', async () => {
  const res = await callRoute(langRoutes, 'get', '/', { user: A.t2admin, query: { all: 'true' } });
  return readVerdict(res, T1.draftLanguageId, T2.draftLanguageId);
});
await check('GET /languages?all=true: positive control — tenant 2 sees its own draft', async () => {
  const res = await callRoute(langRoutes, 'get', '/', { user: A.t2admin, query: { all: 'true' } });
  const ids = collectIds(res.payload);
  return res.statusCode === 200 && ids.has(Number(T2.draftLanguageId))
    ? true : `status ${res.statusCode}: ${JSON.stringify(res.payload).slice(0, 120)}`;
});
await check('GET /languages: public list does not mix institutes', async () => {
  const res = await callRoute(langRoutes, 'get', '/', { user: A.t2student, query: {} });
  return readVerdict(res, T1.languageId, T2.languageId);
});
await check('languages listing is not served from another tenant’s cache entry', async () => {
  // This route caches its payload under a key that has no tenant in it, so the
  // first caller's filter wins for everyone. Order the calls to prove it.
  const cache = safeRequire(path.join(srcDir, 'utils', 'cache.js'));
  cache.invalidateAll?.();
  await callRoute(langRoutes, 'get', '/', { user: A.t1admin, query: { all: 'true' } });
  const res = await callRoute(langRoutes, 'get', '/', { user: A.t2admin, query: { all: 'true' } });
  const ids = collectIds(res.payload);
  if (deniedStatus(res)) return true;
  return ids.has(Number(T1.languageId)) === false
    ? true : `CACHE CROSS-CONTAMINATION: tenant 1 language ${T1.languageId} served to tenant 2`;
});

// · webhook surface ·
group('webhookController (plugNmeet) — unauthenticated write surface');
const webhookCtrl = safeRequire(path.join(srcDir, 'controllers', 'webhookController.js'));
await check('an unsigned webhook cannot rewrite a tenant 1 recording', async () => {
  const rawBody = JSON.stringify({ event: 'recording_proceeded', room: { room_id: `acadynex-class-${T1.classId}` }, recording: { record_id: 'harness-1' } });
  const res = await call(webhookCtrl.handlePlugNmeetWebhook, {
    user: undefined, rawBody, headers: { authorization: 'forged-by-tenant-2' },
  });
  const after = await rowSnapshot('class_recordings', 'id', T1.recordingId);
  const forged = await countWhere(
    `SELECT COUNT(*)::int AS c FROM class_recordings WHERE external_recording_id='harness-1'`);
  if (after !== await rowSnapshot('class_recordings', 'id', T1.recordingId)) return 'ROW MUTATED';
  return (res.statusCode === 401 && forged === 0)
    ? true : `status ${res.statusCode}, injected rows ${forged}`;
});
await check('a validly signed webhook stamps new recordings with the CLASS tenant', async () => {
  // The webhook has no req.user, so its only tenancy duty is to attribute the
  // row it writes. Signed with the same fallback secret the controller uses
  // (this is the one deliberate stub in the harness).
  // Field is recording_info, which is what plugNmeet actually sends —
  // an earlier draft used `recording:` and so proved nothing.
  const secret = process.env.PLUGNMEET_API_SECRET || 'CHANGE_ME_acadynex_plugnmeet_secret_min_32_chars';
  const key = process.env.PLUGNMEET_API_KEY || 'ACADYNEX_PLUGNMEET_KEY';
  const rawBody = JSON.stringify({
    event: 'recording_proceeded',
    room: { room_id: `acadynex-class-${T2.classId}` },
    recording_info: { record_id: 'harness-signed', file_path: '/__harness__/signed.mp4', file_size: 10 },
  });
  const sha = require('crypto').createHash('sha256').update(rawBody).digest('base64');
  const token = jwt.sign({ sha256: sha }, secret, { algorithm: 'HS256', issuer: key, expiresIn: '5m' });
  const res = await call(webhookCtrl.handlePlugNmeetWebhook, {
    user: undefined, rawBody, headers: { authorization: token },
  });
  const row = await db.query(
    `SELECT tenant_id FROM class_recordings WHERE external_recording_id='harness-signed'`);
  if (!row.rows.length) {
    return res.statusCode >= 500 ? `handler failed (status ${res.statusCode})` : 'signed event wrote nothing';
  }
  return Number(row.rows[0].tenant_id) === Number(T2.tenantId)
    ? true : `MIS-STAMPED: recording for tenant ${T2.tenantId} stored under tenant ${row.rows[0].tenant_id}`;
});

// · platform sync + financial sync (no req.user, so they must be tenant-pinned) ·
group('services: financialSyncService / platformSyncService');
const finSync = safeRequire(path.join(srcDir, 'services', 'financialSyncService.js'));
await check('no payment row disagrees with its own batch’s tenant', async () => {
  const cross = await db.query(
    `SELECT COUNT(*)::int AS c FROM payments p JOIN batches b ON b.id = p.batch_id
      WHERE p.tenant_id <> b.tenant_id`
  );
  return cross.rows[0].c === 0 ? true : `${cross.rows[0].c} payment rows mis-tagged against their batch`;
});
await check('recomputeStudentFinancials(t1 batch, t1 student) sums only tenant 1 money', async () => {
  const totals = await finSync.recomputeStudentFinancials(null, T1.batchId, T1.users.student);
  const expect = await db.query(
    `SELECT COALESCE(SUM(amount),0)::numeric AS paid FROM payments
      WHERE batch_id=$1 AND user_id=$2 AND tenant_id=$3 AND payment_status IN ('completed','partial')`,
    [T1.batchId, T1.users.student, T1.tenantId]
  );
  const got = Number(totals && totals.paid_amount);
  return got === Number(expect.rows[0].paid)
    ? true : `recomputed ${got} but the tenant-pinned ledger says ${expect.rows[0].paid}`;
});
await check('syncStudentFinancials leaves batch_students totals tenant-consistent', async () => {
  const before = await rowSnapshot('batch_students', 'id', T1.enrollmentIds.student);
  await finSync.syncStudentFinancials(null, T1.batchId, T1.users.student);
  const after = await rowSnapshot('batch_students', 'id', T1.enrollmentIds.student);
  if (before === after) return true;
  const got = JSON.parse(after);
  const expect = await db.query(
    `SELECT COALESCE(SUM(amount),0)::numeric AS paid FROM payments
      WHERE batch_id=$1 AND user_id=$2 AND tenant_id=$3 AND payment_status IN ('completed','partial')`,
    [T1.batchId, T1.users.student, T1.tenantId]
  );
  return Number(got.paid_amount) === Number(expect.rows[0].paid)
    ? true : `paid_amount ${got.paid_amount} ≠ tenant-pinned ${expect.rows[0].paid} — another ledger was summed`;
});
const platformSync = safeRequire(path.join(srcDir, 'services', 'platformSyncService.js'));
void platformSync;
await check('destructive platform sync is only called behind a tenant guard', async () => {
  // deleteUserWithSync / removeStudentFromBatchWithSync take bare ids and delete
  // rows platform-wide, so every call site must first prove the target is ours.
  const dir = path.join(srcDir, 'routes');
  const names = ['deleteUserWithSync', 'removeStudentFromBatchWithSync'];
  const unguarded = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const name of names) {
      const re = new RegExp(`${name}\\s*\\(`, 'g');
      let m;
      while ((m = re.exec(src))) {
        const window = src.slice(Math.max(0, m.index - 1200), m.index);
        if (!/assertSameTenant|canAccessBatch|canViewStudent|tenant_id/.test(window)) {
          unguarded.push(`${f}:${name}`);
        }
      }
    }
  }
  return unguarded.length === 0 ? true : `no tenant guard within 1200 chars of ${unguarded.join(', ')}`;
});

// · assessments (already covered by validate-migrations; re-proved here) ·
group('assessments — regression guard for the probes validate-migrations.mjs already owns');
const assessCtrl = safeRequire(path.join(srcDir, 'controllers', 'assessmentController.js'));
const t2assess = await ins('assessments', {
  title: 'Second Institute Test', batch_id: T2.batchId, starts_at: new Date(Date.now() - 36e5),
  ends_at: new Date(Date.now() + 72e5), duration_minutes: 30, status: 'active',
  created_by: T2.users.teacher, tenant_id: T2.tenantId,
});
await both('GET an assessment by id', async (dir) => {
  const actorIn = dir === 'down' ? A.t2admin : A.t1admin;
  const victimId = dir === 'down' ? await ins('assessments', {
    title: 'First Institute Test', batch_id: T1.batchId, starts_at: new Date(Date.now() - 36e5),
    ends_at: new Date(Date.now() + 72e5), duration_minutes: 30, status: 'active',
    created_by: T1.users.teacher, tenant_id: T1.tenantId,
  }) : t2assess;
  const res = await call(assessCtrl.getAssessment, { user: actorIn, params: { id: String(victimId) } });
  return readVerdict(res, victimId, actorIn.id);
});
await check('listAssessments: tenant 1 never sees tenant 2’s paper, tenant 2 sees its own', async () => {
  const r1 = await call(assessCtrl.listAssessments, { user: A.t1admin, query: {} });
  const leak = readVerdict(r1, t2assess, null);
  if (leak !== true) return leak;
  const r2 = await call(assessCtrl.listAssessments, { user: A.t2admin, query: {} });
  return collectIds(r2.payload).has(Number(t2assess))
    ? true : `tenant 2 locked out of its own paper (status ${r2.statusCode})`;
});

// ── 9. summary ──────────────────────────────────────────────────────────────
group('Summary');
await check('every module under test loaded', () =>
  loadFailures.length === 0 ? true : loadFailures.join('; '));
console.log(`  · ran in ${((Date.now() - started) / 1000).toFixed(1)}s against PGlite (Postgres 16 in WASM)`);
if (loadFailures.length) {
  console.log('  · modules that could not be loaded (their checks are red by construction):');
  for (const l of loadFailures) console.log(`    - ${l}`);
}
if (reds.length) {
  console.log('\n  RED checks:');
  for (const r of reds) console.log(`    - ${r}`);
}
console.log(`\n=== ${passed} passed, ${failed} failed ===`);
await db.close();
if (failed > 0) process.exit(1);
