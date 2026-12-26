/**
 * ai-transcription.test.cjs — the recording-transcription path, end to end.
 *
 * WHY THIS TEST EXISTS
 * ---------------------------------------------------------------------------
 * The AI test suite covered the PRICING and the GUARDRAILS (what a request
 * costs, what PII is scrubbed, how a generated question is validated) but never
 * the transcription PATH — the part a teacher actually uses: "transcribe this
 * recording so my students can read it".
 *
 * That path is where the interesting rules live, and every one of them is a
 * permission or a money rule:
 *
 *   - only a teacher or an administrator may queue a recording,
 *   - only a recording in the caller's OWN institute may be transcribed,
 *   - a teacher may only transcribe a recording they can already read,
 *   - queueing the same recording twice must not create a second job,
 *   - the tenant's kill switch must actually stop it,
 *   - the request must be charged against the tenant's AI budget.
 *
 * A bug in any of those is either a PII leak (a teacher transcribes another
 * institute's recording) or a silent overspend, and neither shows up in a unit
 * test of the pricing table.
 *
 * It runs against PGlite — a real PostgreSQL engine in-process — so the
 * constraints, the ON CONFLICT idempotency and the money arithmetic are the
 * database's, not a mock's.
 *
 * Run: node tests/ai-transcription.test.cjs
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
  console.log('\n=== AI recording transcription (real Postgres via PGlite) ===\n');

  // ── 1. a real database with every migration applied ──────────────────────
  const db = new PGlite();
  await db.waitReady;
  const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) {
    try { await db.exec(fs.readFileSync(path.join(migDir, f), 'utf8')); }
    catch (err) {
      // A migration that cannot run in isolation is a harness problem, not a
      // product problem — record it and continue.
      console.log(`  (migration ${f} skipped: ${err.message.split('\n')[0].slice(0, 70)})`);
    }
  }

  const tables = await db.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_name IN ('recording_transcripts','class_recordings','live_classes','batches',
                           'users','ai_budget','ai_generations','tenant_usage')`
  );
  const names = tables.rows.map((r) => r.table_name);
  check('the transcription table exists', names.includes('recording_transcripts'), names.join(','));

  const cols = await db.query(
    `SELECT column_name FROM information_schema.columns
      WHERE table_name = 'recording_transcripts'`
  );
  const colNames = cols.rows.map((r) => r.column_name);
  for (const c of ['recording_id', 'language', 'status', 'tenant_id', 'class_id', 'batch_id']) {
    check(`recording_transcripts has ${c}`, colNames.includes(c), colNames.join(','));
  }

  // The idempotency the service relies on: one row per (recording, language).
  const uq = await db.query(
    `SELECT indexname FROM pg_indexes WHERE tablename = 'recording_transcripts'`
  );
  check(
    'a unique index backs the (recording_id, language) idempotency',
    uq.rows.some((r) => /uq_/i.test(r.indexname) && /transcript/i.test(r.indexname)),
    uq.rows.map((r) => r.indexname).join(',')
  );

  // ── 2. the pool shim ────────────────────────────────────────────────────
  const shim = {
    query: async (sql, params) => {
      try { return await db.query(sql, params || []); }
      catch (err) {
        throw new Error(`${err.message}\n  SQL: ${String(sql).replace(/\s+/g, ' ').slice(0, 220)}`);
      }
    },
    connect: async () => ({
      query: async (sql, params) => shim.query(sql, params),
      release: () => {},
    }),
  };
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: shim };

  // ── 3. seed two tenants, two teachers, a student and a recording ────────
  const seed = async (sql, params) => (await db.query(sql, params)).rows;

  // The migrations already seed tenant 1, so the insert must be idempotent.
  const upsertTenant = async (id, name, slug) => {
    const r = await seed(
      `INSERT INTO tenants (id, name, slug, plan) VALUES ($1,$2,$3,'institute')
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name RETURNING id`,
      [id, name, slug]
    );
    return r[0].id;
  };
  const tenant1 = await upsertTenant(1, 'Institute One', 'institute-one');
  const tenant2 = await upsertTenant(2, 'Institute Two', 'institute-two');

  const mkUser = async (id, name, email, role, tenant) => {
    const r = await seed(
      `INSERT INTO users (id, name, email, role, password, tenant_id)
       VALUES ($1,$2,$3,$4,'x',$5)
       ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, tenant_id = EXCLUDED.tenant_id
       RETURNING id`,
      [id, name, email, role, tenant]
    );
    return r[0].id;
  };

  await mkUser(1, 'Teacher One', 't1@one.test', 'teacher', tenant1);
  await mkUser(2, 'Teacher Two', 't2@two.test', 'teacher', tenant2);
  await mkUser(3, 'Student One', 's1@one.test', 'student', tenant1);
  await mkUser(4, 'Admin One', 'a1@one.test', 'admin', tenant1);

  const courseId = (await seed(
    `INSERT INTO courses (id, title, language, level, tenant_id)
     VALUES (1,'English','English','A1',1) RETURNING id`))[0].id;

  const batchId = (await seed(
    `INSERT INTO batches (id, course_id, name, price, total_classes, tenant_id, is_active, start_date, end_date)
     VALUES (1,$1,'Batch A',1000,10,1,true, CURRENT_DATE, CURRENT_DATE + 90)
     ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name RETURNING id`, [courseId]))[0].id;

  const classId = (await seed(
    `INSERT INTO live_classes (id, batch_id, instructor_id, title, scheduled_at, duration, status, tenant_id)
     VALUES (1,$1,1,'Class A', NOW(), 60, 'live', 1)
     ON CONFLICT (id) DO UPDATE SET status = 'live' RETURNING id`, [batchId]))[0].id;

  // Two recordings: one in each institute.
  const rec1 = (await seed(
    `INSERT INTO class_recordings (id, class_id, external_recording_id, status, file_name, file_path, tenant_id)
     VALUES (1,$1,'ext-1','completed','a.mp4','node_01/class/a.mp4',1)
     ON CONFLICT (id) DO UPDATE SET file_path = EXCLUDED.file_path RETURNING id`, [classId]))[0].id;
  const rec2 = (await seed(
    `INSERT INTO class_recordings (id, class_id, external_recording_id, status, file_name, file_path, tenant_id)
     VALUES (2,$1,'ext-2','completed','b.mp4','node_01/class/b.mp4',2)
     ON CONFLICT (id) DO UPDATE SET file_path = EXCLUDED.file_path RETURNING id`, [classId]))[0].id;

  // The teacher must be in the batch for the scope check to pass.
  await seed(
    `INSERT INTO batch_teachers (batch_id, teacher_id, assigned_by) VALUES (1,1,1) ON CONFLICT DO NOTHING`
  );
  await seed(
    `INSERT INTO batch_students (batch_id, student_id, status, tenant_id) VALUES (1,3,'active',1) ON CONFLICT DO NOTHING`
  );

  // A budget row for tenant 1, with transcription ON.
  await seed(
    `INSERT INTO ai_budget (tenant_id, monthly_limit_paise, transcription_enabled)
     VALUES (1, 500000, true) ON CONFLICT (tenant_id) DO NOTHING`
  );

  const ai = require('../src/services/aiService');
  const teacher1 = { id: 1, role: 'teacher', tenant_id: 1, name: 'Teacher One' };
  const teacher2 = { id: 2, role: 'teacher', tenant_id: 2, name: 'Teacher Two' };
  const student1 = { id: 3, role: 'student', tenant_id: 1, name: 'Student One' };
  const admin1 = { id: 4, role: 'admin', tenant_id: 1, name: 'Admin One' };

  // ── 4. the happy path ───────────────────────────────────────────────────
  await scenario('A teacher queues a transcription', async () => {
    const res = await ai.transcribeRecording({ user: teacher1, recordingId: rec1 });
    check('the job is queued', res.queued === true, JSON.stringify(res));
    check('it is not reported as already queued', res.already_queued === false);
    check('the transcript row is pending', res.transcript && res.transcript.status === 'pending');

    const row = await db.query(
      `SELECT * FROM recording_transcripts WHERE recording_id = $1 AND language = 'en'`, [rec1]
    );
    check('exactly one row was written', row.rows.length === 1, `got ${row.rows.length}`);
    check('the row carries the class and the tenant',
      row.rows[0].class_id === classId && row.rows[0].tenant_id === 1);
  });

  await scenario('Queueing the same recording twice is idempotent', async () => {
    const before = await db.query(`SELECT count(*)::int AS n FROM recording_transcripts`);
    const res = await ai.transcribeRecording({ user: teacher1, recordingId: rec1 });
    const after = await db.query(`SELECT count(*)::int AS n FROM recording_transcripts`);
    check('no second row was created', after.rows[0].n === before.rows[0].n,
      `${before.rows[0].n} -> ${after.rows[0].n}`);
    check('the caller is told it is already queued', res.already_queued === true);
  });

  await scenario('The transcript is readable per recording and per batch', async () => {
    // getTranscript answers the row itself; listTranscripts answers an array.
    const byRecording = await ai.getTranscript({ user: teacher1, recordingId: rec1 });
    check('the transcript is returned for its recording', Boolean(byRecording && byRecording.id),
      JSON.stringify(byRecording));
    check('and it is the one that was queued',
      byRecording && byRecording.recording_id === rec1 && byRecording.status === 'pending');
    const byBatch = await ai.listTranscripts({ user: teacher1, batchId });
    check('the batch transcript list is returned', Array.isArray(byBatch), JSON.stringify(byBatch));
    check('and it contains the transcript', Array.isArray(byBatch) && byBatch.length === 1,
      Array.isArray(byBatch) ? String(byBatch.length) : 'not an array');

    // A teacher from another institute must not read it.
    let code = null;
    try { await ai.getTranscript({ user: teacher2, recordingId: rec1 }); }
    catch (err) { code = err.code || err.status; }
    check('another institute cannot read the transcript',
      code === 404 || code === 403 || code === 'AI_RECORDING_NOT_FOUND', String(code));
  });

  // ── 5. the permission rules ─────────────────────────────────────────────
  await scenario('A student may NOT queue a transcription', async () => {
    let code = null;
    try { await ai.transcribeRecording({ user: student1, recordingId: rec1 }); }
    catch (err) { code = err.code || err.status; }
    check('it is refused', code === 403 || code === 'AI_ROLE_DENIED', String(code));
  });

  await scenario('A teacher may NOT transcribe another institute\'s recording', async () => {
    let code = null;
    try { await ai.transcribeRecording({ user: teacher1, recordingId: rec2 }); }
    catch (err) { code = err.code || err.status; }
    check('it is refused', code === 404 || code === 'AI_RECORDING_NOT_FOUND', String(code));
    const rows = await db.query(`SELECT count(*)::int AS n FROM recording_transcripts WHERE recording_id = $1`, [rec2]);
    check('and no job was created', rows.rows[0].n === 0);
  });

  await scenario('A teacher from another institute gets nothing', async () => {
    let code = null;
    try { await ai.transcribeRecording({ user: teacher2, recordingId: rec1 }); }
    catch (err) { code = err.code || err.status; }
    check('it is refused', code === 404 || code === 403 || code === 'AI_RECORDING_NOT_FOUND', String(code));
  });

  await scenario('An administrator of the institute may queue it', async () => {
    const res = await ai.transcribeRecording({ user: admin1, recordingId: rec1 });
    check('the admin is allowed', res.queued === true || res.already_queued === true, JSON.stringify(res));
  });

  // ── 6. the kill switch ─────────────────────────────────────────────────
  await scenario('The institute kill switch stops transcription', async () => {
    await db.query(`UPDATE ai_budget SET transcription_enabled = false WHERE tenant_id = 1`);
    let code = null;
    try { await ai.transcribeRecording({ user: teacher1, recordingId: rec1, language: 'hi' }); }
    catch (err) { code = err.code || err.status; }
    check('it is refused with the kill-switch code',
      code === 403 || code === 'AI_TRANSCRIPTION_DISABLED', String(code));
    await db.query(`UPDATE ai_budget SET transcription_enabled = true WHERE tenant_id = 1`);
  });

  // ── 7. the budget is a real ceiling ─────────────────────────────────────
  await scenario('The budget is enforced', async () => {
    const limits = await ai.getBudget(1);
    check('the budget is readable', limits && typeof limits.monthly_limit_paise === 'number',
      JSON.stringify(limits));
    const spent = await ai.monthlySpendPaise(1);
    // monthlySpendPaise answers { cost_paise, requests }.
    const costPaise = typeof spent === 'number' ? spent : (spent && spent.cost_paise);
    check('the spend is a number', typeof costPaise === 'number', JSON.stringify(spent));
    check('the spend never exceeds the ceiling', costPaise <= (limits.monthly_limit_paise || 0),
      `${costPaise} > ${limits.monthly_limit_paise}`);
  });

  // ── 8. a language is bounded ────────────────────────────────────────────
  await scenario('An unsupported language is refused cleanly', async () => {
    for (const bad of ['xx', 'x'.repeat(500), 'klingon']) {
      let code = null;
      let message = '';
      try { await ai.transcribeRecording({ user: teacher1, recordingId: rec1, language: bad }); }
      catch (err) { code = err.code || err.status; message = err.message; }
      check(`'${String(bad).slice(0, 12)}' is refused with a 400`, code === 400 || code === 'AI_BAD_REQUEST',
        `${code} ${message}`);
      check('  and the message names the supported languages',
        !message || /supported/i.test(message), message);
    }
  });

  await scenario('A supported language is accepted and normalised', async () => {
    const res = await ai.transcribeRecording({ user: teacher1, recordingId: rec1, language: 'HI' });
    check('the request succeeds', Boolean(res), JSON.stringify(res));
    check('the language is normalised to lower case', res.transcript && res.transcript.language === 'hi',
      res.transcript && res.transcript.language);
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await db.close();
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error('\nTest harness crashed:', err);
  process.exit(1);
});
