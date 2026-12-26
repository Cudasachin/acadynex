/**
 * media-admission.test.cjs — the recorder-slot gate.
 *
 * plugNmeet does not enforce its own recorder capacity: the recorder only
 * ADVERTISES max_limit into the NATS KV (plugNmeet-recorder
 * pkg/services/nats/recorder.go:55) and plugNmeet-server scores recorders then
 * dispatches to the best-scoring one anyway (plugNmeet-server
 * pkg/models/recording_dispatch.go:197-252 — there is no
 * "progress >= max_limit -> reject" branch). With every class auto-recording,
 * slots are the binding constraint on tenants-per-box, so the LMS counts them.
 * This file pins that count.
 *
 * WHAT IS REALLY EXECUTED: the service's SQL runs against PGlite — Postgres
 * compiled to WASM, the same engine scripts/validate-migrations.mjs uses. That
 * is deliberate: the guarantee being tested is Postgres' partial unique index
 * (uq_media_bookings_slot), generate_series() slot search and make_interval()
 * TTL arithmetic. A regex-matching fake pool would test my guesses about the
 * queries instead of the queries. Only the two things that must not be real are
 * stubbed, injected through the module cache exactly as
 * tests/payment-integrity.test.cjs does:
 *   - src/config/database.js   -> a PGlite shim
 *   - src/services/meetingProvider.js -> a counting fake (so "no room created"
 *     is an observable fact, not an inference)
 *
 * Verifies:
 *   - node selection: one node / two nodes with the first full / all full
 *   - recorder-slot exhaustion returns the TYPED reason, and no booking row is
 *     created and no room is requested
 *   - the two nodes' slots cannot be double-booked even by direct SQL
 *   - TTL reaping frees a reservation whose owner died
 *   - a tenant at tenants.max_concurrent_rooms is refused while a different
 *     tenant still gets in
 *   - release/re-reserve idempotency and counter derivation
 *   - auto-record degradation: full recorder => class runs unrecorded and the
 *     moderator is told; MEDIA_ALLOW_UNRECORDED=false => refused
 *   - room size = min(batch, tenant plan, env ceiling, node ceiling), and the
 *     clamp warning names the limit that won
 *
 * Run: node tests/media-admission.test.cjs
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const providerPath = path.join(backendRoot, 'src', 'services', 'meetingProvider.js');
const migDir = path.join(backendRoot, 'src', 'migrations');

// ── tiny harness (house style) ──────────────────────────────────────────────
let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}
async function scenario(name, fn) {
  console.log(`\n${name}`);
  try { await fn(); }
  catch (err) { failed++; console.log(`  ❌ scenario crashed: ${err.message}\n${err.stack?.split('\n')[1] || ''}`); }
}

const ENV_KEYS = [
  'MEDIA_ADMISSION_ENABLED', 'MEDIA_ALLOW_UNRECORDED', 'MEDIA_RESERVATION_TTL_SECONDS',
  'MEDIA_ACTIVE_TTL_SECONDS', 'MEDIA_MAX_NODE_CANDIDATES',
  'PLUGNMEET_MAX_PARTICIPANTS', 'PLUGNMEET_MAX_PARTICIPANTS_CEILING', 'PLUGNMEET_AUTO_RECORD',
];
function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(vars)) {
    if (v === null || v === undefined) delete process.env[k];
    else process.env[k] = String(v);
  }
  return Promise.resolve(fn()).finally(() => {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
}

// ── 1. real Postgres engine + every migration, in order ─────────────────────
const db = new PGlite();
const migFiles = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();

(async () => {
  console.log('\n=== media admission tests (PGlite: real Postgres engine) ===\n');

  for (const f of migFiles) {
    await db.exec(fs.readFileSync(path.join(migDir, f), 'utf8'));
  }
  check(`all ${migFiles.length} migrations apply, including 012_media_nodes.sql`, migFiles.includes('012_media_nodes.sql'));

  const tables = await db.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema='public'
       AND table_name IN ('media_nodes','media_bookings')`
  );
  check('media_nodes and media_bookings exist', tables.rows.length === 2, JSON.stringify(tables.rows));

  const idx = await db.query(
    `SELECT indexname FROM pg_indexes WHERE tablename IN ('media_nodes','media_bookings')`
  );
  const idxNames = idx.rows.map((r) => r.indexname);
  check('the slot-enforcement partial unique index exists', idxNames.includes('uq_media_bookings_slot'), idxNames.join(','));
  check('one-live-booking-per-class unique index exists', idxNames.includes('uq_media_bookings_live_class'));
  check('an index serves "find a node with a free slot"', idxNames.includes('idx_media_nodes_free_slot'));
  check('reapExpired has an expiry index to scan', idxNames.includes('idx_media_bookings_expiry'));

  const seeded = await db.query(`SELECT node_key, recorder_slots_total FROM media_nodes`);
  check('012 seeds the box this deployment actually has', seeded.rows.length === 1 && seeded.rows[0].recorder_slots_total === 2,
    JSON.stringify(seeded.rows));

  // ── 2. inject the pool shim BEFORE requiring anything that touches the DB ──
  //
  // PGlite gives us ONE session. If pool.connect() handed back that same session
  // for real transactions, a nested BEGIN/COMMIT (endClass -> processClassCompletion
  // -> mediaAdmission.release) would commit or roll back somebody else's
  // transaction and silently drop writes. On a real pool `pg` hands out distinct
  // connections and that nesting is genuine; here the transaction control
  // statements are intercepted so what is under test is the SQL and the index
  // semantics, not session artifacts.
  let txDepth = 0;
  let maxTxDepth = 0;
  const shim = {
    query: async (sql, params) => {
      try { return await db.query(sql, params || []); }
      catch (err) {
        throw new Error(`${err.message}\n  SQL: ${String(sql).replace(/\s+/g, ' ').slice(0, 200)}`);
      }
    },
    connect: async () => ({
      query: async (sql, params) => {
        const verb = String(sql).trim().split(/\s+/)[0].toUpperCase();
        if (verb === 'BEGIN') { txDepth++; maxTxDepth = Math.max(maxTxDepth, txDepth); return { rows: [] }; }
        if (verb === 'COMMIT' || verb === 'ROLLBACK') { txDepth = Math.max(0, txDepth - 1); return { rows: [] }; }
        return shim.query(sql, params);
      },
      release: () => {},
    }),
  };
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: shim };

  // Counting fake for the provider: proves whether a room was requested.
  const providerCalls = { createRoom: [], endRoom: 0, joinCredentials: 0 };
  let providerBehavior = 'ok';
  require.cache[providerPath] = {
    id: providerPath,
    filename: providerPath,
    loaded: true,
    exports: {
      PROVIDER_NAME: 'plugnmeet',
      isAcadynexMeeting: () => true,
      getProvider: () => ({
        shouldAutoRecord: () => true,
        async createRoom(classId, batchId, options) {
          providerCalls.createRoom.push({ classId, batchId, options });
          if (providerBehavior === 'throw') throw new Error('plugnmeet refused: connection reset');
          return { roomId: `acadynex-class-${classId}`, externalRoomId: `acadynex-class-${classId}`,
            maxParticipants: options.maxParticipants || 150, autoRecord: options.autoRecord !== false,
            roomSize: { source: 'env_ceiling', value: options.maxParticipants || 150 } };
        },
        async getJoinCredentials() {
          providerCalls.joinCredentials++;
          if (providerBehavior === 'throw-join-timeout') {
            const e = new Error('plugnmeet.getJoinToken timed out after 10000ms (plugNmeet-server unreachable or stalled)');
            e.code = 'PLUGNMEET_TIMEOUT';
            throw e;
          }
          return { joinUrl: 'https://x/meet/', token: 'T', isModerator: true };
        },
        async isRoomActive() { return providerBehavior !== 'room-active'; },
        async endRoom() { providerCalls.endRoom++; return { ok: true }; },
      }),
    },
  };

  const media = require('../src/services/mediaAdmission');
  const adapter = require('../src/services/plugnmeetAdapter');
  const controller = require('../src/controllers/liveClassController');

  // ── fixtures ───────────────────────────────────────────────────────────────
  async function q(sql, params) { return shim.query(sql, params); }

  const fix = {};
  async function seedFixtures() {
    await q(`DELETE FROM media_bookings`);
    await q(`DELETE FROM media_nodes`);
    await q(`DELETE FROM class_participants`);
    await q(`DELETE FROM live_classes`);
    await q(`DELETE FROM batch_students`);
    await q(`DELETE FROM batch_teachers`);
    await q(`DELETE FROM batches`);
    await q(`DELETE FROM courses`);
    await q(`DELETE FROM notifications`);
    await q(`DELETE FROM users`);
    await q(`DELETE FROM tenants`);
    // tenant 1 = the seeded institute; 2 recorder slots is what 012 documents
    await q(`INSERT INTO tenants (id, name, slug, plan, max_concurrent_rooms, max_students_per_room)
             VALUES (1,'Main Institute','main','institute',3,150),
                    (2,'Chain Branch','branch','pilot',1,40),
                    (3,'Big Institute','big','chain',5,150)`);
    await q(`SELECT setval(pg_get_serial_sequence('tenants','id'), 100)`);

    const u = await q(`INSERT INTO users (email, password, name, role, tenant_id)
             VALUES ('t1@main.local','x','Teacher One','teacher',1),
                    ('t2@branch.local','x','Teacher Two','teacher',2),
                    ('t3@big.local','x','Teacher Three','teacher',3)
             RETURNING id, name, tenant_id`);
    fix.t1 = u.rows[0]; fix.t2 = u.rows[1]; fix.t3 = u.rows[2];

    const c = await q(`INSERT INTO courses (title, language, level, price, is_published, status, tenant_id)
             VALUES ('English Core','English','Class 10',3000,true,'published',1),
                    ('Tamil Core','Tamil','Class 10',3000,true,'published',2),
                    ('Hindi Core','Hindi','Class 10',3000,true,'published',3)
             RETURNING id, tenant_id`);
    fix.courses = Object.fromEntries(c.rows.map((r) => [r.tenant_id, r.id]));

    const b = await q(`INSERT INTO batches (course_id, name, start_date, end_date, total_classes, price, max_students, is_active, tenant_id)
             VALUES ($1,'Main Batch',CURRENT_DATE-5,CURRENT_DATE+60,30,3000,120,true,1),
                    ($2,'Branch Batch',CURRENT_DATE-5,CURRENT_DATE+60,30,3000,35,true,2),
                    ($3,'Big Batch',CURRENT_DATE-5,CURRENT_DATE+60,30,3000,140,true,3)
             RETURNING id, tenant_id, max_students`,
      [fix.courses[1], fix.courses[2], fix.courses[3]]);
    fix.batches = Object.fromEntries(b.rows.map((r) => [r.tenant_id, r.id]));

    await q(`INSERT INTO batch_teachers (batch_id, teacher_id, assigned_at)
             VALUES ($1,$2,NOW()),($3,$4,NOW()),($5,$6,NOW())`,
      [fix.batches[1], fix.t1.id, fix.batches[2], fix.t2.id, fix.batches[3], fix.t3.id]);
  }

  async function addClass(tenantId, title = 'Lecture') {
    const ins = await q(`INSERT INTO live_classes (batch_id, instructor_id, title, scheduled_at, duration, status, tenant_id)
             VALUES ($1,$2,$3,NOW(),60,'scheduled',$4) RETURNING id`,
      [fix.batches[tenantId], tenantId === 1 ? fix.t1.id : tenantId === 2 ? fix.t2.id : fix.t3.id, title, tenantId]);
    return ins.rows[0].id;
  }

  async function addNode(key, opts = {}) {
    const r = await q(`INSERT INTO media_nodes (node_key, tenant_id, base_url, signalling_url, recorder_id,
                            recorder_slots_total, viewer_capacity, max_participants_ceiling, status)
                       VALUES ($1,$2,$3,$4,$5,$6,$7,$8, COALESCE($9,'online')) RETURNING id`,
      [key, opts.tenantId ?? null, opts.baseUrl || `http://${key}:7880`, `https://${key}/meet/`,
        opts.recorderId ?? key, opts.slots ?? 2, opts.viewerCapacity ?? 150,
        opts.ceiling ?? 150, opts.status ?? 'online']);
    return r.rows[0].id;
  }

  async function resetLedger() {
    await q(`DELETE FROM media_bookings`);
    await q(`UPDATE media_nodes SET recorder_slots_used = 0`);
    providerCalls.createRoom.length = 0;
    providerCalls.endRoom = 0;
    providerCalls.joinCredentials = 0;
    providerBehavior = 'ok';
  }

  async function occupancy(nodeId) {
    const r = await q(`SELECT recorder_slots_used FROM media_nodes WHERE id = $1`, [nodeId]);
    return Number(r.rows[0].recorder_slots_used);
  }

  // ── 3. node selection ──────────────────────────────────────────────────────
  await scenario('node selection: one node, two slots', async () => {
    await seedFixtures();
    await resetLedger();
    const n1 = await addNode('n1', { slots: 2 });
    const c1 = await addClass(1); const c2 = await addClass(1); const c3 = await addClass(1);
    const a = await media.reserveForClass(1, c1, { needsRecording: true });
    check('first class placed on the only node', a.ok === true && a.node.nodeKey === 'n1', JSON.stringify(a));
    check('it took recorder slot 1', a.recorderSlot === 1, String(a.recorderSlot));
    check('reservation carries the node URLs for room creation',
      a.node.baseUrl === 'http://n1:7880' && /\/meet\/$/.test(a.node.signallingUrl), JSON.stringify(a.node));
    check('state is reserved with a TTL', a.state === 'reserved' && a.ttlSeconds === 120, `${a.state}/${a.ttlSeconds}`);

    const b = await media.reserveForClass(1, c2, { needsRecording: true });
    check('second class takes slot 2', b.ok === true && b.recorderSlot === 2, JSON.stringify({ ok: b.ok, slot: b.recorderSlot }));

    await withEnv({ MEDIA_ALLOW_UNRECORDED: 'false' }, async () => {
      const c = await media.reserveForClass(1, c3, { needsRecording: true });
      check('strict mode: third class is refused with the TYPED reason',
        c.ok === false && c.reason === 'no_recorder_slot', JSON.stringify({ ok: c.ok, reason: c.reason, slot: c.recorderSlot }));
      check('refusal is actionable (advice + retry), not a bare no',
        !!(c.error && c.advice && c.retryAfterSeconds) && /recording slot|recorder/i.test(c.error + ' ' + c.advice), JSON.stringify(c).slice(0, 200));
      check('refusal says it could degrade, so the caller has a choice', c.degradable === true);
      check('the refusal reports how many slots exist', c.census && c.census.recorderSlots.total === 2 && c.census.recorderSlots.used === 2,
        JSON.stringify(c.census));
      check('no booking was written for the refused class',
        (await q(`SELECT COUNT(*)::int AS c FROM media_bookings WHERE class_id = $1`, [c3])).rows[0].c === 0);
    });

    check('node counter says 2 of 2 used', await occupancy(n1) === 2, String(await occupancy(n1)));

    // Default policy is the opposite: keep the class, lose the replay, say so.
    const d = await media.reserveForClass(1, c3, { needsRecording: true });
    check('default policy: the same class is admitted UNRECORDED instead of refused',
      d.ok === true && d.recording.degraded === true && d.recorderSlot === null, JSON.stringify(d.recording || d.reason));
    check('and the degraded booking is marked as having wanted recording',
      d.recording.wanted === true && d.recording.started === false);
    check('degrading consumes no recorder slot', await occupancy(n1) === 2, String(await occupancy(n1)));
  });

  await scenario('node selection: two nodes, and what happens as they fill', async () => {
    await seedFixtures();
    await resetLedger();
    const busy = await addNode('busy', { slots: 1, viewerCapacity: 150 });
    const roomy = await addNode('roomy', { slots: 2, viewerCapacity: 300 });

    const c1 = await addClass(3);
    const a = await media.reserveForClass(3, c1, { needsRecording: true, expectedParticipants: 120 });
    check('with both nodes idle, the best-fitting node is chosen (not the biggest)',
      a.ok === true && a.node.nodeKey === 'busy', JSON.stringify({ ok: a.ok, node: a.node && a.node.nodeKey }));
    check('the seat commitment is recorded on the booking',
      a.seatsReserved === 120 && a.node.seatsUsedBefore === 0, JSON.stringify({ seats: a.seatsReserved, before: a.node.seatsUsedBefore }));

    const c2 = await addClass(3);
    const b = await media.reserveForClass(3, c2, { needsRecording: true, expectedParticipants: 120 });
    check('once that recorder slot is gone the next class moves to the other node',
      b.ok === true && b.node.nodeKey === 'roomy', JSON.stringify({ ok: b.ok, node: b.node && b.node.nodeKey }));

    const c3 = await addClass(3);
    const c = await media.reserveForClass(3, c3, { needsRecording: true, expectedParticipants: 120 });
    check('both nodes carry traffic: roomy still has a free slot and free seats',
      c.ok === true && c.node.nodeKey === 'roomy' && c.recorderSlot === 2, JSON.stringify({ node: c.node && c.node.nodeKey, slot: c.recorderSlot }));
    check('node counters track the ledger, not increments',
      await occupancy(busy) === 1 && await occupancy(roomy) === 2, `${await occupancy(busy)}/${await occupancy(roomy)}`);

    const c4 = await addClass(3);
    const z = await media.reserveForClass(3, c4, { needsRecording: true, expectedParticipants: 400 });
    check('a batch bigger than any node can seat is refused as no_capacity',
      z.ok === false && z.reason === 'no_capacity' && /seat/i.test(z.detail || ''),
      JSON.stringify({ ok: z.ok, reason: z.reason, detail: z.detail }));
    check('and it is refused BEFORE any slot is taken',
      (await q(`SELECT COUNT(*)::int AS c FROM media_bookings WHERE class_id = $1`, [c4])).rows[0].c === 0);

    // The egress wall on its own: plenty of recorder slots, no bandwidth left.
    await resetLedger();
    await q(`DELETE FROM media_nodes`);
    const small = await addNode('small', { slots: 3, viewerCapacity: 70 });
    const s1 = await addClass(3);
    const s2 = await addClass(3);
    const r1 = await media.reserveForClass(3, s1, { needsRecording: true, expectedParticipants: 60 });
    const r2 = await media.reserveForClass(3, s2, { needsRecording: true, expectedParticipants: 60 });
    check('a node with 3 FREE recorder slots but no free seats is not over-subscribed',
      r1.ok === true && r2.ok === false && r2.reason === 'no_capacity',
      JSON.stringify({ r1: r1.ok, r2: r2.ok, reason: r2.reason }));
    check('and the advice calls it the bandwidth wall it is', /egress|seats/i.test(r2.advice || ''), r2.advice);
    void small;
  });

  await scenario('all nodes full: no room, no booking, honest error', async () => {
    await seedFixtures();
    await resetLedger();
    const n1 = await addNode('only', { slots: 1 });
    const c1 = await addClass(1); const c2 = await addClass(1);
    await withEnv({ MEDIA_ALLOW_UNRECORDED: 'false' }, async () => {
      const a = await media.reserveForClass(1, c1, { needsRecording: true });
      const b = await media.reserveForClass(1, c2, { needsRecording: true });
      check('strict mode refuses rather than starting unrecorded', a.ok === true && b.ok === false && b.reason === 'no_recorder_slot',
        JSON.stringify({ a: a.ok, b: b.ok, reason: b.reason }));
      check('the refusal names the recorder, not the room', /recording slot/i.test(b.error || ''), b.error);
    });
    check('draining/offline nodes are never placed on', await (async () => {
      await q(`UPDATE media_nodes SET status='draining'`);
      const c3 = await addClass(1);
      const r = await media.reserveForClass(1, c3, { needsRecording: false });
      return r.ok === false && r.reason === 'no_capacity';
    })());
    void n1;
  });

  await scenario('auto-record degradation: full recorder, class still runs', async () => {
    await seedFixtures();
    await resetLedger();
    await addNode('single', { slots: 1 });
    const c1 = await addClass(1); const c2 = await addClass(1);
    const a = await media.reserveForClass(1, c1, { needsRecording: true });
    const b = await media.reserveForClass(1, c2, { needsRecording: true });

    check('degraded to unrecorded instead of silently dropped or refused',
      b.ok === true && b.recording.degraded === true && b.recorderSlot === null, JSON.stringify(b.recording));
    check('the moderator gets an explicit notice with the reason',
      b.notice && b.notice.code === 'CLASS_WILL_NOT_RECORD' && /no replay/i.test(b.notice.text), JSON.stringify(b.notice));
    check('the booking records that recording WAS wanted (audit trail for a missing replay)', await (async () => {
      const r = await q(`SELECT recording_wanted, recorder_slot FROM media_bookings WHERE class_id = $1`, [c2]);
      return r.rows[0].recording_wanted === true && r.rows[0].recorder_slot === null;
    })());
    check('no extra slot was consumed by the degraded class', await occupancy((await q(`SELECT id FROM media_nodes`)).rows[0].id) === 1);
    void a;
  });

  // ── 4. the index, not the application, is the guarantee ────────────────────
  await scenario('double-booking a slot is refused by Postgres itself', async () => {
    await seedFixtures();
    await resetLedger();
    const n1 = await addNode('uq', { slots: 2 });
    const cA = await addClass(1); const cB = await addClass(1);

    let blocked = false;
    try {
      await q(`INSERT INTO media_bookings (tenant_id, class_id, room_id, node_id, recorder_slot, recording_wanted, state, expires_at)
               VALUES (1,$1,'r-a',$2,1,true,'active', NOW() + interval '1 hour'),
                      (1,$3,'r-b',$2,1,true,'active', NOW() + interval '1 hour')`,
        [cA, n1, cB]);
    } catch (err) {
      blocked = /uq_media_bookings_slot|unique|duplicate/i.test(err.message);
    }
    check('two live bookings cannot hold the same (node, slot)', blocked);

    let twoRooms = false;
    try {
      await q(`INSERT INTO media_bookings (tenant_id, class_id, room_id, node_id, state, expires_at)
               VALUES (1,$1,'r-dup',$2,'active', NOW() + interval '1 hour'),
                      (1,$1,'r-dup2',$2,'active', NOW() + interval '1 hour')`, [cA, n1]);
    } catch (err) {
      twoRooms = /uq_media_bookings_live_class|unique|duplicate/i.test(err.message);
    }
    check('one class cannot hold two live bookings (idempotency is enforced, not hoped for)', twoRooms);
    await q(`DELETE FROM media_bookings`);
  });

  // ── 5. crash safety ────────────────────────────────────────────────────────
  await scenario('TTL reaping frees a reservation whose process died', async () => {
    await seedFixtures();
    await resetLedger();
    const n1 = await addNode('reap', { slots: 1 });
    const crashed = await addClass(1);
    const r = await media.reserveForClass(1, crashed, { needsRecording: true });
    check('the crashed class did hold the only slot', r.ok === true && await occupancy(n1) === 1, JSON.stringify({ ok: r.ok }));

    // Simulate the process dying between reserve and createRoom: no markActive,
    // no release, and the lease runs out.
    await q(`UPDATE media_bookings SET expires_at = NOW() - interval '1 second' WHERE class_id = $1`, [crashed]);
    const next = await addClass(1);
    const before = await withEnv({ MEDIA_ALLOW_UNRECORDED: 'false' }, () =>
      media.reserveForClass(1, next, { needsRecording: true }));
    check('an expired-but-unreaped booking still blocks the slot (never double-book)',
      before.ok === false && before.reason === 'no_recorder_slot', JSON.stringify({ ok: before.ok, reason: before.reason }));

    const reaped = await media.reapExpired();
    check('reapExpired reclaimed exactly the leaked booking', reaped.ok === true && reaped.expired === 1, JSON.stringify({ exp: reaped.expired, end: reaped.ended }));
    check('the node counter is back to zero', await occupancy(n1) === 0, String(await occupancy(n1)));

    const after = await withEnv({ MEDIA_ALLOW_UNRECORDED: 'false' }, () =>
      media.reserveForClass(1, next, { needsRecording: true }));
    check('the next class gets the reclaimed slot', after.ok === true && after.recorderSlot === 1, JSON.stringify({ ok: after.ok, slot: after.recorderSlot }));

    // Second leak path: the class ended underneath us (cron/webhook) but nobody
    // called release().
    await q(`UPDATE live_classes SET status='completed' WHERE id = $1`, [next]);
    const reaped2 = await media.reapExpired();
    check('a booking whose class is completed in live_classes is also reaped', reaped2.ended >= 1, JSON.stringify({ end: reaped2.ended }));
    check('and the slot is free again', await occupancy(n1) === 0, String(await occupancy(n1)));
  });

  await scenario('release is idempotent and heartbeat extends the lease', async () => {
    await seedFixtures();
    await resetLedger();
    const n1 = await addNode('rel', { slots: 1 });
    const c1 = await addClass(1);
    await media.reserveForClass(1, c1, { needsRecording: true });
    await media.markActive(c1, { durationMinutes: 60 });

    const active = await q(`SELECT state, expires_at FROM media_bookings WHERE class_id = $1`, [c1]);
    check('markActive turns reserved into active with a class-length lease',
      active.rows[0].state === 'active', active.rows[0].state);

    const touched = await media.touch(c1);
    check('touch renews an active lease', touched.ok === true && touched.renewed === true, JSON.stringify(touched));

    const r1 = await media.release(c1, { reason: 'teacher_ended' });
    const r2 = await media.release(c1, { reason: 'teacher_ended' });
    check('first release frees the slot', r1.released === true && r1.freedSlots === 1, JSON.stringify(r1));
    check('second release is a harmless no-op', r2.released === false, JSON.stringify(r2));
    check('node counter drops to 0', await occupancy(n1) === 0, String(await occupancy(n1)));
    const c2 = await addClass(1);
    const again = await media.reserveForClass(1, c2, { needsRecording: true });
    check('released slot is immediately reservable', again.ok === true && again.recorderSlot === 1, JSON.stringify({ ok: again.ok }));
  });

  await scenario('re-reserving the same class does not take a second slot', async () => {
    await seedFixtures();
    await resetLedger();
    await addNode('idem', { slots: 2 });
    const c1 = await addClass(1);
    const a = await media.reserveForClass(1, c1, { needsRecording: true });
    const b = await media.reserveForClass(1, c1, { needsRecording: true });
    check('a teacher refreshing the join page reuses its booking',
      a.ok && b.ok && b.reused === true && b.node.nodeKey === a.node.nodeKey && b.recorderSlot === a.recorderSlot,
      JSON.stringify({ reused: b.reused, slot: b.recorderSlot }));
    const rows = await q(`SELECT COUNT(*)::int AS c FROM media_bookings WHERE class_id = $1`, [c1]);
    check('still exactly one live booking for that class', rows.rows[0].c === 1, String(rows.rows[0].c));
  });

  // ── 6. tenants.max_concurrent_rooms is real ────────────────────────────────
  await scenario('plan limit: one tenant is refused, another still gets in', async () => {
    await seedFixtures();
    await resetLedger();
    await addNode('pool', { slots: 5, viewerCapacity: 500 });
    // tenant 2 has max_concurrent_rooms = 1 (set in seedFixtures)
    const b1 = await addClass(2, 'Branch class A');
    const b2 = await addClass(2, 'Branch class B');
    const first = await media.reserveForClass(2, b1, { needsRecording: true, expectedParticipants: 35 });
    check('the first room for a 1-room plan is admitted', first.ok === true, JSON.stringify(first.reason || first.node));

    const second = await media.reserveForClass(2, b2, { needsRecording: true, expectedParticipants: 35 });
    check('the second is refused with reason plan_limit (not no_capacity)',
      second.ok === false && second.reason === 'plan_limit', JSON.stringify({ ok: second.ok, reason: second.reason }));
    check('the refusal reports the census it enforced', second.census && second.census.used === 1 && second.census.limit === 1,
      JSON.stringify(second.census));
    check('and it mentions the plan, so it reads as a billing conversation',
      /plan|end another/i.test(second.error + ' ' + (second.advice || '')), second.advice || second.error);

    const other = await addClass(1, 'Main class A');
    const third = await media.reserveForClass(1, other, { needsRecording: true });
    check('a different tenant is NOT blocked by the first one hitting its ceiling', third.ok === true, JSON.stringify(third.reason || third.node));

    const census1 = await media.tenantRoomCensus(1);
    check('census counts rooms and recording slots separately',
      census1.ok && census1.rooms === 1 && census1.recording === 1 && census1.limit === 3 && census1.remaining === 2,
      JSON.stringify(census1));
    const census2 = await media.tenantRoomCensus(2);
    check('census says tenant 2 is at its limit', census2.atLimit === true && census2.remaining === 0, JSON.stringify(census2));

    // freeing the refused tenant's room must let it back in
    await media.release(b1, { reason: 'teacher_ended' });
    const after = await media.reserveForClass(2, b2, { needsRecording: true, expectedParticipants: 35 });
    check('ending a class frees the plan slot', after.ok === true, JSON.stringify(after.reason || after.node));
  });

  await scenario('a class whose institute row is missing is refused with the real cause', async () => {
    await seedFixtures();
    await resetLedger();
    await addNode('legacy', { slots: 1 });
    const cX = await addClass(1);
    // tenants row 99 does not exist: the booking cannot be accounted for, so
    // admission must say WHICH data is broken instead of pretending it is full.
    const r = await media.reserveForClass(99, cX, { needsRecording: true });
    check('a dangling live_classes.tenant_id is refused, not silently allowed through',
      r.ok === false && r.reason === 'admission_unavailable', JSON.stringify({ ok: r.ok, reason: r.reason }));
    check('and the message names the missing institute', /99/.test((r.detail || '') + (r.error || '')), r.error);
    const census = await media.tenantRoomCensus(99);
    check('the census still reports the limit as unknown rather than 0', census.ok && census.limit === null && census.atLimit === false,
      JSON.stringify(census));
  });

  // ── 7. the controller: what the teacher actually gets ──────────────────────
  function mkRes() {
    const res = { statusCode: 200, payload: null, headers: {},
      status(c) { res.statusCode = c; return res; },
      json(p) { res.payload = p; return res; },
      set(k, v) { res.headers[k] = v; return res; } };
    return res;
  }
  async function join(classId, user) {
    const res = mkRes();
    await controller.joinClass({ params: { id: String(classId) }, body: {}, user, ip: '127.0.0.1', query: {}, protocol: 'https', get: (h) => (h === 'host' ? 'localhost:5001' : undefined) }, res);
    return res;
  }

  await scenario('joinClass refuses loudly when the box is full (and creates no room)', async () => {
    await seedFixtures();
    await resetLedger();
    await addNode('ctrl', { slots: 1, viewerCapacity: 600 });
    const c1 = await addClass(1);
    const c2 = await addClass(1);

    const ok = await join(c1, { id: fix.t1.id, role: 'teacher', tenant_id: 1 });
    check('first teacher joins normally', ok.statusCode === 200 && !!ok.payload.joinUrl, `${ok.statusCode} ${JSON.stringify(ok.payload && ok.payload.error)}`);
    check('the room was requested exactly once', providerCalls.createRoom.length === 1, String(providerCalls.createRoom.length));
    check('the join response tells the teacher which node/slot the class got',
      ok.payload.media && ok.payload.media.recorder_slot === 1 && ok.payload.media.node === 'ctrl', JSON.stringify(ok.payload.media));

    await withEnv({ MEDIA_ALLOW_UNRECORDED: 'false' }, async () => {
      const refused = await join(c2, { id: fix.t1.id, role: 'teacher', tenant_id: 1 });
      check('second teacher gets 503, not 500 and not a silently unrecorded class',
        refused.statusCode === 503, `${refused.statusCode} ${JSON.stringify(refused.payload)}`);
      check('the body is typed and actionable',
        refused.payload.code === 'NO_RECORDER_SLOT' && refused.payload.reason === 'no_recorder_slot'
        && !!refused.payload.advice && refused.payload.can_run_unrecorded === true,
        JSON.stringify(refused.payload));
      check('Retry-After is set so the client can back off', refused.headers['Retry-After'] === '120', JSON.stringify(refused.headers));
      check('NO room was created for the refused class', providerCalls.createRoom.length === 1,
        `createRoom called ${providerCalls.createRoom.length} times`);
      const rows = await q(`SELECT COUNT(*)::int AS c FROM media_bookings WHERE class_id = $1`, [c2]);
      check('and no booking row was left behind', rows.rows[0].c === 0);
      const cls = await q(`SELECT status FROM live_classes WHERE id = $1`, [c2]);
      check('the class was not flipped to live', cls.rows[0].status === 'scheduled', cls.rows[0].status);
    });

    // default policy: degrade, tell, and still create the room
    await withEnv({ MEDIA_ALLOW_UNRECORDED: 'true' }, async () => {
      providerCalls.createRoom.length = 0;
      const degraded = await join(c2, { id: fix.t1.id, role: 'teacher', tenant_id: 1 });
      check('degraded path still starts the class (200)', degraded.statusCode === 200, `${degraded.statusCode} ${JSON.stringify(degraded.payload)}`);
      check('and hands the moderator an explicit warning',
        degraded.payload.notice && degraded.payload.notice.code === 'CLASS_WILL_NOT_RECORD', JSON.stringify(degraded.payload.notice));
      check('recording was switched OFF at plugNmeet, not left to chance',
        providerCalls.createRoom[0]?.options.autoRecord === false, JSON.stringify(providerCalls.createRoom[0]?.options));
      const note = await q(`SELECT COUNT(*)::int AS c FROM notifications WHERE type='warning' AND reference_id = $1`, [c2]);
      check('the instructor also gets it in the notification bell', note.rows[0].c === 1, String(note.rows[0].c));
    });
  });

  await scenario('joinClass creates no room when the plan limit is breached', async () => {
    await seedFixtures();
    await resetLedger();
    await addNode('plan', { slots: 5, viewerCapacity: 500 });
    const c1 = await addClass(2);
    const c2 = await addClass(2);
    await join(c1, { id: fix.t2.id, role: 'teacher', tenant_id: 2 });
    providerCalls.createRoom.length = 0;
    const refused = await join(c2, { id: fix.t2.id, role: 'teacher', tenant_id: 2 });
    check('403 + PLAN_LIMIT_EXCEEDED, not a capacity error',
      refused.statusCode === 403 && refused.payload.code === 'PLAN_LIMIT_EXCEEDED',
      `${refused.statusCode} ${JSON.stringify(refused.payload)}`);
    check('a plan breach never passes silently and never books a room',
      providerCalls.createRoom.length === 0);
  });

  await scenario('a plugNmeet failure after reserving gives the slot back', async () => {
    await seedFixtures();
    await resetLedger();
    const n1 = await addNode('boom', { slots: 1 });
    const c1 = await addClass(1); const c2 = await addClass(1);
    providerBehavior = 'throw';
    const failedJoin = await join(c1, { id: fix.t1.id, role: 'teacher', tenant_id: 1 });
    check('teacher is told the classroom server did not answer (502)',
      failedJoin.statusCode === 502 && failedJoin.payload.code === 'MEDIA_SERVER_UNREACHABLE',
      `${failedJoin.statusCode} ${JSON.stringify(failedJoin.payload)}`);
    check('the slot was returned immediately instead of waiting for the TTL',
      await occupancy(n1) === 0, String(await occupancy(n1)));
    providerBehavior = 'ok';
    const retry = await join(c2, { id: fix.t1.id, role: 'teacher', tenant_id: 1 });
    check('the next teacher can start straight away', retry.statusCode === 200 && retry.payload.media.recorder_slot === 1,
      `${retry.statusCode} ${JSON.stringify(retry.payload.media || retry.payload)}`);
  });

  await scenario('a join-token timeout is a typed 502 without leaked detail (F8)', async () => {
    await seedFixtures();
    await resetLedger();
    await addNode('tmo', { slots: 2 });
    const c1 = await addClass(1);
    providerBehavior = 'throw-join-timeout';
    const failed = await join(c1, { id: fix.t1.id, role: 'teacher', tenant_id: 1 });
    check('join answers 502 MEETING_SERVER_UNAVAILABLE',
      failed.statusCode === 502 && failed.payload && failed.payload.code === 'MEETING_SERVER_UNAVAILABLE',
      `${failed.statusCode} ${JSON.stringify(failed.payload)}`);
    check('the body does not leak the internal timeout text',
      !JSON.stringify(failed.payload || {}).includes('timed out'));
    check('no room-recreate was attempted after a timeout',
      providerCalls.createRoom.length <= 1, String(providerCalls.createRoom.length));
    providerBehavior = 'ok';
  });

  await scenario('a fresh teacher heartbeat exempts a class from scheduled-end force close (F2)', async () => {
    await seedFixtures();
    await resetLedger();
    await addNode('hb', { slots: 2 });
    const c1 = await addClass(1);
    await join(c1, { id: fix.t1.id, role: 'teacher', tenant_id: 1 });
    // scheduled window long gone; teacher present (joined_at + fresh heartbeat)
    await q(`UPDATE live_classes SET status='live', scheduled_at = NOW() - interval '4 hours',
                   started_at = NOW() - interval '4 hours',
                   teacher_joined_at = NOW() - interval '4 hours'
             WHERE id = $1`, [c1]);
    const hb = mkRes();
    await controller.heartbeat({ params: { id: String(c1) }, user: { id: fix.t1.id, role: 'teacher', tenant_id: 1 }, body: {} }, hb);
    check('instructor heartbeat is accepted',
      hb.statusCode === 200 && hb.payload && hb.payload.ok === true, JSON.stringify(hb.payload));
    await controller.autoExpireClasses();
    check('fresh heartbeat keeps the class alive past its scheduled end (F2)',
      (await q(`SELECT status FROM live_classes WHERE id = $1`, [c1])).rows[0].status === 'live');
    // presence goes stale (teacher gone) => the grace window closes it again
    await q(`UPDATE live_classes SET teacher_last_seen_at = NOW() - interval '16 minutes' WHERE id = $1`, [c1]);
    await controller.autoExpireClasses();
    check('stale presence lets the grace window close the class',
      (await q(`SELECT status FROM live_classes WHERE id = $1`, [c1])).rows[0].status === 'completed');
  });

  await scenario('heartbeat: only the instructor stamps presence, admins only renew the lease (F13)', async () => {
    await seedFixtures();
    await resetLedger();
    await addNode('hb2', { slots: 2 });
    const c1 = await addClass(1);
    await join(c1, { id: fix.t1.id, role: 'teacher', tenant_id: 1 });
    await q(`UPDATE live_classes SET status='live', teacher_last_seen_at = NULL WHERE id = $1`, [c1]);
    const adminHb = mkRes();
    await controller.heartbeat({ params: { id: String(c1) }, user: { id: 99999, role: 'admin', tenant_id: 1 }, body: {} }, adminHb);
    const seenAfterAdmin = (await q(`SELECT teacher_last_seen_at FROM live_classes WHERE id = $1`, [c1])).rows[0].teacher_last_seen_at;
    check('an admin heartbeat does NOT stamp teacher presence',
      adminHb.statusCode === 200 && seenAfterAdmin === null,
      JSON.stringify({ code: adminHb.statusCode, seen: seenAfterAdmin }));
    const teacherHb = mkRes();
    await controller.heartbeat({ params: { id: String(c1) }, user: { id: fix.t1.id, role: 'teacher', tenant_id: 1 }, body: {} }, teacherHb);
    const seenAfterTeacher = (await q(`SELECT teacher_last_seen_at FROM live_classes WHERE id = $1`, [c1])).rows[0].teacher_last_seen_at;
    check('the instructor heartbeat stamps presence',
      teacherHb.statusCode === 200 && !!seenAfterTeacher,
      JSON.stringify({ code: teacherHb.statusCode, seen: !!seenAfterTeacher }));
  });

  await scenario('endClass releases the recorder slot', async () => {
    await seedFixtures();
    await resetLedger();
    const n1 = await addNode('end', { slots: 1 });
    const c1 = await addClass(1);
    await join(c1, { id: fix.t1.id, role: 'teacher', tenant_id: 1 });
    check('slot in use', await occupancy(n1) === 1);
    const res = mkRes();
    await controller.endClass({ params: { id: String(c1) }, body: {}, user: { id: fix.t1.id, role: 'teacher', tenant_id: 1 }, query: {} }, res);
    const booked = await q(`SELECT state, release_reason FROM media_bookings WHERE class_id = $1`, [c1]);
    check('ending the class releases the booking',
      booked.rows.length === 1 && booked.rows[0].state === 'released' && booked.rows[0].release_reason === 'teacher_ended',
      JSON.stringify(booked.rows));
    check('and the node counter follows', await occupancy(n1) === 0, String(await occupancy(n1)));
  });

  await scenario('the expiry cron path releases slots too', async () => {
    await seedFixtures();
    await resetLedger();
    const n1 = await addNode('cron', { slots: 1 });
    const c1 = await addClass(1);
    await join(c1, { id: fix.t1.id, role: 'teacher', tenant_id: 1 });
    // A live class whose scheduled window is long gone: autoExpireClasses closes
    // it without any teacher pressing end.
    await q(`UPDATE live_classes SET status='live', scheduled_at = NOW() - interval '4 hours', started_at = NOW() - interval '4 hours' WHERE id = $1`, [c1]);
    await controller.autoExpireClasses();
    check('auto-expire completed the class', (await q(`SELECT status FROM live_classes WHERE id = $1`, [c1])).rows[0].status === 'completed');
    check('auto-expire released the recorder slot', await occupancy(n1) === 0, String(await occupancy(n1)));
  });

  // ── 8. room size = min(batch, tenant, env, node) ───────────────────────────
  await scenario('room size clamping across batch / tenant / env / node', async () => {
    await withEnv({ PLUGNMEET_MAX_PARTICIPANTS: null, PLUGNMEET_MAX_PARTICIPANTS_CEILING: null }, async () => {
      check('batch 120, no tenant/node limit, env ceiling 150 => 120',
        adapter.resolveMaxParticipants({ maxParticipants: 120 }) === 120);
      check('batch 120 + tenant plan 50 => 50 (the plan wins over the batch)',
        adapter.resolveMaxParticipants({ maxParticipants: 120, tenantMaxStudentsPerRoom: 50 }) === 50);
      check('batch 40 + tenant plan 50 => 40 (the batch is smaller, so it is not inflated)',
        adapter.resolveMaxParticipants({ maxParticipants: 40, tenantMaxStudentsPerRoom: 50 }) === 40);
      check('tenant plan 50 + node ceiling 30 => 30 (smallest of all applies)',
        adapter.resolveMaxParticipants({ maxParticipants: 120, tenantMaxStudentsPerRoom: 50, nodeMaxParticipantsCeiling: 30 }) === 30);
      check('node ceiling 200 does NOT raise a request above the env ceiling',
        adapter.resolveMaxParticipants({ maxParticipants: 500, nodeMaxParticipantsCeiling: 200 }) === 150);
      check('binding limit is reported as media_node when the node is smallest',
        adapter.bindingRoomSizeLimit({ maxParticipants: 120, tenantMaxStudentsPerRoom: 50, nodeMaxParticipantsCeiling: 30 }).source === 'media_node');
      check('binding limit is reported as tenant_plan when the plan is smallest',
        adapter.bindingRoomSizeLimit({ maxParticipants: 120, tenantMaxStudentsPerRoom: 50, nodeMaxParticipantsCeiling: 150 }).source === 'tenant_plan');

      await withEnv({ PLUGNMEET_MAX_PARTICIPANTS: '60' }, async () => {
        check('no batch value => tenant default 60, plan 100 => 60',
          adapter.resolveMaxParticipants({ tenantMaxStudentsPerRoom: 100 }) === 60);
        check('no batch value => tenant default 60, plan 45 => 45 (plan beats env default)',
          adapter.resolveMaxParticipants({ tenantMaxStudentsPerRoom: 45 }) === 45);
      });

      await withEnv({ PLUGNMEET_MAX_PARTICIPANTS_CEILING: '100' }, async () => {
        check('env ceiling 100 with plan 150 => 100 (env ceiling still binds)',
          adapter.resolveMaxParticipants({ maxParticipants: 150, tenantMaxStudentsPerRoom: 150 }) === 100);
      });

      // The clamp has to say WHICH limit won — "using 50" alone is not an answer.
      const warnings = [];
      const realWarn = console.warn;
      console.warn = (...args) => warnings.push(args.join(' '));
      try {
        adapter.resolveMaxParticipants({ maxParticipants: 120, tenantMaxStudentsPerRoom: 50, nodeMaxParticipantsCeiling: 150 });
        adapter.resolveMaxParticipants({ maxParticipants: 400, nodeMaxParticipantsCeiling: 30 });
      } finally { console.warn = realWarn; }
      check('the warning names the tenant plan as the winning limit',
        warnings.some((w) => /BINDING LIMIT: tenant plan limit tenants.max_students_per_room=50/.test(w)),
        warnings.join(' | ').slice(0, 300));
      check('the warning also lists the limits that did NOT win',
        warnings.some((w) => /other limits considered/.test(w)), warnings.join(' | ').slice(0, 200));
      check('the warning says the batch was the source of the request',
        warnings.some((w) => /per-batch, from batches.max_students/.test(w)), warnings.join(' | ').slice(0, 200));
    });

    // createRoom must pass the clamped number to plugNmeet, not the raw batch.
    await withEnv({ PLUGNMEET_MAX_PARTICIPANTS: null, PLUGNMEET_MAX_PARTICIPANTS_CEILING: null }, async () => {
      // a clean registry: this sub-block is about WHICH ceiling reaches the
      // adapter, so no leftover node from an earlier scenario may compete.
      await seedFixtures();
      await resetLedger();
      const jsonBefore = providerCalls.createRoom.length;
      const n1 = await addNode('size', { slots: 1, ceiling: 80, viewerCapacity: 600 });
      const cls = await q(`INSERT INTO live_classes (batch_id, instructor_id, title, scheduled_at, duration, status, tenant_id)
               VALUES ($1,$2,'Size probe',NOW(),60,'scheduled',1) RETURNING id`, [fix.batches[1], fix.t1.id]);
      const res = await join(cls.rows[0].id, { id: fix.t1.id, role: 'teacher', tenant_id: 1 });
      const sent = providerCalls.createRoom[jsonBefore].options;
      check('the controller forwards the tenant plan ceiling to the adapter',
        sent.tenantMaxStudentsPerRoom === 150 && sent.nodeMaxParticipantsCeiling === 80, JSON.stringify(sent));
      check('and admission told it which node ceiling to use', res.payload.media.node === 'size', JSON.stringify(res.payload.media));
      void n1;
    });
  });

  await scenario('admission kill switch', async () => {
    await seedFixtures();
    await resetLedger();
    await addNode('off', { slots: 0 });
    const c1 = await addClass(1);
    await withEnv({ MEDIA_ADMISSION_ENABLED: 'false' }, async () => {
      const r = await media.reserveForClass(1, c1, { needsRecording: true });
      check('MEDIA_ADMISSION_ENABLED=false bypasses placement (pre-012 behaviour)',
        r.ok === true && r.disabled === true && r.node === null, JSON.stringify({ ok: r.ok, disabled: r.disabled }));
      const rows = await q(`SELECT COUNT(*)::int AS c FROM media_bookings`);
      check('and books nothing, so the ledger stays clean for when it is switched back on',
        rows.rows[0].c === 0, String(rows.rows[0].c));
    });
  });

  await scenario('an all-offline plane fails closed with a nameable cause', async () => {
    await seedFixtures();
    await resetLedger();
    await addNode('dark', { slots: 2, viewerCapacity: 600 });
    await q(`UPDATE media_nodes SET status='offline'`);
    const c1 = await addClass(1);
    const r = await media.reserveForClass(1, c1, { needsRecording: true });
    check('an all-offline plane is no_capacity, not a crash', r.ok === false && r.reason === 'no_capacity', JSON.stringify({ ok: r.ok, reason: r.reason }));
    check('and the advice points at the registry', /media_nodes|node/i.test(r.advice || ''), r.advice);
  });

  // ── 9. contract integrity: the adapter's exports are unchanged ─────────────
  await scenario('provider contract intact (meetingProvider + adapter exports)', async () => {
    const provider = require('../src/services/plugnmeetAdapter');
    for (const fn of ['createRoom', 'endRoom', 'getJoinCredentials', 'startRecording', 'stopRecording',
      'isRoomActive', 'fetchRecordings', 'getRecordingDownloadToken', 'toRoomId', 'getPnm',
      'buildRoomMetadata', 'resolveMaxParticipants', 'shouldAutoRecord']) {
      check(`adapter still exports ${fn}()`, typeof provider[fn] === 'function');
    }
    check('DEFAULT_MAX_PARTICIPANTS and the ceiling are still published',
      provider.DEFAULT_MAX_PARTICIPANTS === 150 && provider.MAX_PARTICIPANTS_CEILING === 150);
    const mp = require('../src/services/meetingProvider');
    check('meetingProvider still exposes getProvider/PROVIDER_NAME/isAcadynexMeeting',
      typeof mp.getProvider === 'function' && typeof mp.PROVIDER_NAME === 'string' && typeof mp.isAcadynexMeeting === 'function');
    check('room ids stay deterministic so webhooks still resolve the class',
      provider.toRoomId(7) === 'acadynex-class-7' && media.roomIdFor(7) === 'acadynex-class-7');
    check('a degraded room really turns plugNmeet auto-recording off',
      provider.buildRoomMetadata(1, 1, { autoRecord: false }).roomFeatures.recordingFeatures.enableAutoCloudRecording === false &&
      provider.buildRoomMetadata(1, 1, {}).roomFeatures.recordingFeatures.enableAutoCloudRecording === true);
    // The durability claim in mediaAdmission's header is that a reservation and
    // its node-counter update commit together. Nothing would have noticed if the
    // transactions had been quietly absent.
    check('admission does write inside a transaction (BEGIN/COMMIT issued)', maxTxDepth >= 1, String(maxTxDepth));
    check('and nothing nests a transaction inside another (depth stays 1)',
      maxTxDepth === 1, `max depth ${maxTxDepth}`);
  });

  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed\n`);
  await db.close();
  process.exit(failed ? 1 : 0);
})().catch(async (err) => {
  console.error('Test harness crashed:', err);
  try { await db.close(); } catch {}
  process.exit(1);
});
