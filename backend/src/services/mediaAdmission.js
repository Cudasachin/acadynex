/**
 * mediaAdmission.js — the single place that decides whether a live class may
 * start, on which media node, and whether it is allowed to record.
 *
 * ── Why the LMS has to do this at all (verified in the vendored sources) ──
 * plugNmeet does not enforce recorder capacity. It only reports it:
 *   - plugNmeet-recorder `pkg/services/nats/recorder.go:55` writes
 *     `max_limit` + `current_progress` into the NATS KV. The recorder never
 *     refuses work.
 *   - plugNmeet-server `pkg/models/recording_dispatch.go:197-252`
 *     (`calculateRecorderScore` / `selectRecorder`) sorts recorders by
 *     progress/max_limit and dispatches to the first one anyway. There is no
 *     `current_progress >= max_limit -> reject` branch.
 *     `notifications.no-recorder-available` fires when the recorder is OFFLINE,
 *     never when it is FULL.
 * So a third concurrent recording on a `max_limit: 2` box is accepted silently
 * and then degrades: Chrome + FFmpeg fight over the container's 0.4 vCPU share
 * per slot and the live room stutters for the students who are watching.
 * Counting slots is therefore the LMS's job, and this module is the only place
 * that does it.
 *
 * ── Why reservations are in Postgres, not in a Map ──
 * A recorder slot is a physical resource held for the length of a class
 * (minutes to hours). An in-process counter would release every slot on restart
 * (fine) but would also LEAK every slot if the process died holding them and
 * nothing re-ran the release (each crashed backend permanently shrinking the
 * pool). So each booking is a durable row with `expires_at`, and `reapExpired()`
 * (cron, every minute) reclaims anything whose owner stopped renewing it. The
 * state machine is:
 *
 *   reserved  (short TTL — the window between deciding and plugNmeet answering)
 *      ↓ createRoom succeeded
 *   active    (TTL ~= class length, extended by the teacher's heartbeat)
 *      ↓ endClass / autoExpire / webhook
 *   released  (slot returned, counters recomputed)
 *
 * Anything that never reaches `released` is caught twice over: by `expires_at`
 * and by the join to `live_classes.status` inside reapExpired().
 *
 * ── Concurrency ──
 * Correctness does not depend on this module being careful. Two partial unique
 * indexes in 012_media_nodes.sql are the guarantee:
 *   uq_media_bookings_live_class  one live booking per class  (idempotent reserve)
 *   uq_media_bookings_slot        one live booking per (node, slot)
 * The row lock (`FOR UPDATE` on the node) keeps the slot search and the insert
 * together; the unique indexes are what hold even if a future caller forgets
 * the lock. Node counters are DERIVED (recomputed from live bookings) rather
 * than incremented, so a crash cannot leave them permanently wrong.
 *
 * ── Env ──
 *   MEDIA_ADMISSION_ENABLED          default true. Set false to bypass
 *                                    admission entirely (pre-012 behaviour).
 *   MEDIA_RESERVATION_TTL_SECONDS    default 120 — how long an unconfirmed
 *                                    reservation holds a slot.
 *   MEDIA_ACTIVE_TTL_SECONDS         default 14400 (4h) — ceiling on a live
 *                                    room with no heartbeat.
 *   MEDIA_ALLOW_UNRECORDED           default true — see the degradation policy
 *                                    in reserveForClass().
 *   MEDIA_MAX_NODE_CANDIDATES        default 5
 */

'use strict';

const pool = require('../config/database');

const REASONS = Object.freeze({
  // No online node can take this room at its size.
  NO_CAPACITY: 'no_capacity',
  // tenants.max_concurrent_rooms (011) is exhausted for this institute.
  PLAN_LIMIT: 'plan_limit',
  // Rooms are available but every recorder slot is held. Distinct from
  // no_capacity on purpose: the answer is different (wait / run unrecorded /
  // add a recorder node), and the teacher must be told which one.
  NO_RECORDER_SLOT: 'no_recorder_slot',
  // Admission could not decide (schema missing, DB down). Fail closed — see
  // unavailable(): starting a class we cannot account for is how slots leak.
  UNAVAILABLE: 'admission_unavailable',
});

const LIVE_STATES = "'reserved','active'";

function positiveInt(raw) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

function envInt(name, fallback) {
  return positiveInt(process.env[name]) || fallback;
}

function envFlag(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  return !String(raw).toLowerCase().startsWith('f'); // 'false'|'0' → off
}

function reservationTtlSeconds() {
  return envInt('MEDIA_RESERVATION_TTL_SECONDS', 120);
}

function activeTtlSeconds() {
  return envInt('MEDIA_ACTIVE_TTL_SECONDS', 4 * 60 * 60);
}

/** plugNmeet room id for an LMS class — same function the adapter uses. */
function roomIdFor(classId) {
  try {
    return require('./plugnmeetAdapter').toRoomId(classId);
  } catch {
    return `acadynex-class-${classId}`;
  }
}

// ── transaction helper ───────────────────────────────────────────────────────
async function withTx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

function isMissingSchema(err) {
  const msg = String(err && err.message || '');
  return /media_nodes|media_bookings/i.test(msg) && /does not exist|relation/i.test(msg);
}

// ── node counter derivation ─────────────────────────────────────────────────
// Occupancy is COUNTED from live bookings, never incremented. An increment is
// wrong forever after one crash; a recount is wrong for at most one cron tick.
// NOTE the asymmetry: the recount uses `expires_at > NOW()` (a slot whose owner
// stopped renewing is already released in practice), while the slot SEARCH does
// not — see freeRecorderSlot(). Conservative where it matters.
async function recomputeNodeCounters(client, nodeIds = null) {
  const sql = nodeIds && nodeIds.length
    ? `UPDATE media_nodes n
            SET recorder_slots_used = (
                  SELECT COUNT(*) FROM media_bookings b
                   WHERE b.node_id = n.id
                     AND b.state IN (${LIVE_STATES})
                     AND b.expires_at > NOW()
                     AND b.recorder_slot IS NOT NULL
                ),
                updated_at = NOW()
          WHERE n.id = ANY($1::int[])`
    : `UPDATE media_nodes n
            SET recorder_slots_used = (
                  SELECT COUNT(*) FROM media_bookings b
                   WHERE b.node_id = n.id
                     AND b.state IN (${LIVE_STATES})
                     AND b.expires_at > NOW()
                     AND b.recorder_slot IS NOT NULL
                ),
                updated_at = NOW()
          WHERE n.status <> 'offline'`;
  await client.query(sql, nodeIds ? [nodeIds] : []);
}

// ── registry bootstrap ──────────────────────────────────────────────────────
/**
 * A deployment with an empty registry would refuse every class, which is worse
 * than the pre-admission behaviour. If media_nodes has no rows, adopt the node
 * this process already talks to (PLUGNMEET_SERVER_URL / _CLIENT_URL) so slot
 * counting starts working with zero operator action, and say so loudly — the
 * auto-seeded row from 012 is normally already here, so reaching this path
 * means someone truncated the registry.
 */
let _registryWarned = false;
async function ensureRegistry(client) {
  const count = await client.query('SELECT COUNT(*)::int AS c FROM media_nodes');
  if (Number(count.rows[0].c) > 0) return;

  const baseUrl = (process.env.PLUGNMEET_SERVER_URL || 'http://localhost:7880').replace(/\/+$/, '');
  const signallingUrl = process.env.PLUGNMEET_CLIENT_URL || baseUrl;
  const slots = envInt('PLUGNMEET_RECORDER_SLOTS', 2); // recorder-config.yaml max_limit
  const ceiling = envInt('PLUGNMEET_MAX_PARTICIPANTS_CEILING', 150);

  await client.query(
    `INSERT INTO media_nodes (node_key, tenant_id, base_url, signalling_url, recorder_id,
                              recorder_slots_total, max_participants_ceiling, status, notes)
     VALUES ($1, NULL, $2, $3, $4, $5, $6, 'online', $7)
     ON CONFLICT (node_key) DO NOTHING`,
    ['pnm_env_primary', baseUrl, signallingUrl, 'acadynex_recorder_01', slots, ceiling,
      'Adopted from environment because the registry was empty — review and replace with the real node.']);

  if (!_registryWarned) {
    _registryWarned = true;
    console.warn(
      `[MEDIA-ADMISSION] media_nodes was EMPTY; adopted ${baseUrl} with ${slots} recorder slot(s). ` +
      'Edit that row (012_media_nodes.sql seeds the real one) — until then admission is only as good as these env values.'
    );
  }
}

// ── tenant plan limits ──────────────────────────────────────────────────────
/**
 * tenants.max_concurrent_rooms / max_students_per_room (migration 011) — the
 * limits the price book sells. Missing row or NULL means "unknown", which is
 * treated as unbounded WITH a warning rather than as zero, because refusing
 * every class because of an un-migrated tenants table is an outage, not a plan
 * enforcement. A value that IS present is enforced exactly.
 */
async function planLimits(client, tenantId) {
  try {
    const res = await client.query(
      `SELECT max_concurrent_rooms, max_students_per_room, plan, status
         FROM tenants WHERE id = $1`,
      [tenantId]
    );
    if (!res.rows.length) {
      console.warn(`[MEDIA-ADMISSION] tenants row ${tenantId} not found — plan limits not enforced for this tenant`);
      return { tenantFound: false, maxConcurrentRooms: null, maxStudentsPerRoom: null, plan: null, status: null };
    }
    const row = res.rows[0];
    return {
      tenantFound: true,
      maxConcurrentRooms: positiveInt(row.max_concurrent_rooms),
      maxStudentsPerRoom: positiveInt(row.max_students_per_room),
      plan: row.plan,
      status: row.status,
    };
  } catch (err) {
    console.warn(`[MEDIA-ADMISSION] could not read plan limits for tenant ${tenantId}: ${err.message}`);
    return { tenantFound: false, maxConcurrentRooms: null, maxStudentsPerRoom: null, plan: null, status: null };
  }
}

// ── the live ledger for one class ───────────────────────────────────────────
async function liveBookingFor(client, classId) {
  const res = await client.query(
    `SELECT b.id, b.node_id, b.room_id, b.recorder_slot, b.state, b.recording_wanted,
            b.expires_at, b.tenant_id,
            n.node_key, n.base_url, n.signalling_url, n.recorder_id,
            n.max_participants_ceiling, n.viewer_capacity
       FROM media_bookings b
       JOIN media_nodes n ON n.id = b.node_id
      WHERE b.class_id = $1
        AND b.state IN (${LIVE_STATES})
      ORDER BY b.id DESC
      LIMIT 1`,
    [classId]
  );
  return res.rows[0] || null;
}

function bookingToDecision(row, extra = {}) {
  return {
    ok: true,
    reused: true,
    roomId: row.room_id,
    node: {
      id: row.node_id,
      nodeKey: row.node_key,
      baseUrl: row.base_url,
      signallingUrl: row.signalling_url,
      recorderId: row.recorder_id,
      maxParticipantsCeiling: row.max_participants_ceiling,
      viewerCapacity: row.viewer_capacity,
    },
    recorderSlot: row.recorder_slot,
    recording: {
      wanted: !!row.recording_wanted,
      started: row.recorder_slot !== null && row.recorder_slot !== undefined,
      degraded: !!row.recording_wanted && (row.recorder_slot === null || row.recorder_slot === undefined),
      slot: row.recorder_slot,
    },
    state: row.state,
    expiresAt: row.expires_at,
    ...extra,
  };
}

// ── node selection ─────────────────────────────────────────────────────────
/**
 * Candidate nodes, least-loaded first.
 *
 * Two occupancy predicates, on purpose:
 *   1. `n.recorder_slots_used < n.recorder_slots_total` — the advisory column.
 *      Indexable (idx_media_nodes_free_slot) and conservative when it drifts
 *      high; when it drifts low it simply lets a candidate through that (2)
 *      will reject.
 *   2. `COALESCE(l.slots,0) < n.recorder_slots_total` — counted from live
 *      bookings, authoritative.
 * A node has to clear both. The final guarantee is still the unique index, not
 * either predicate.
 *
 * `needsSlot: false` drops the recorder predicates — that is the "could this
 * room be SEATED at all?" query, and it is what separates a genuine no_capacity
 * from a no_recorder_slot. The distinction matters: the first means "add a node
 * or wait", the second means "run unrecorded or add a recorder", and a teacher
 * told the wrong one learns nothing actionable.
 *
 * viewer_capacity is enforced as a SEAT BUDGET (seats already placed here + this
 * room must fit) because bandwidth, not RAM, is the wall: a 150-seat room costs
 * ~1.6 Mbps downstream per viewer, so two full rooms on one 150-seat node are
 * over-subscribed even when neither records.
 */
async function candidateNodes(client, { tenantId, expectedParticipants, needsSlot, limit }) {
  const sql = `
    WITH live AS (
      SELECT node_id,
             COUNT(*)::int                         AS rooms,
             COUNT(recorder_slot)::int             AS slots,
             COALESCE(SUM(seats_reserved), 0)::int AS seats
        FROM media_bookings
       WHERE state IN (${LIVE_STATES})
       GROUP BY node_id
    )
    SELECT n.id, n.node_key, n.base_url, n.signalling_url, n.recorder_id,
           n.recorder_slots_total, n.recorder_slots_used, n.viewer_capacity,
           n.max_participants_ceiling, n.status,
           COALESCE(l.rooms, 0)::int AS live_rooms,
           COALESCE(l.slots, 0)::int AS live_slots,
           COALESCE(l.seats, 0)::int AS live_seats
      FROM media_nodes n
      LEFT JOIN live l ON l.node_id = n.id
     WHERE n.status = 'online'
       AND (n.tenant_id IS NULL OR n.tenant_id = $1::int)
       AND ($2::int IS NULL OR n.viewer_capacity IS NULL
            OR n.viewer_capacity - COALESCE(l.seats, 0) >= $2::int)
       AND ($3::boolean = false
            OR (n.recorder_slots_used < n.recorder_slots_total
                AND COALESCE(l.slots, 0) < n.recorder_slots_total))
     ORDER BY COALESCE(l.rooms, 0) ASC,
              n.viewer_capacity ASC NULLS LAST,
              n.id ASC
     LIMIT $4::int`;

  const res = await client.query(sql, [
    tenantId ?? 1,
    expectedParticipants ?? null,
    !!needsSlot,
    limit,
  ]);
  return res.rows;
}

/**
 * Lowest free slot on a node.
 *
 * Deliberately does NOT ignore expired bookings: an unreaped row still holds
 * its slot in the index, so claiming it would double-book the recorder until
 * reapExpired runs. Leaking a slot for one cron tick is acceptable; recording
 * two classes into one Chrome instance is not.
 */
async function freeRecorderSlot(client, nodeId, slotsTotal) {
  const res = await client.query(
    `SELECT s AS slot
       FROM generate_series(1, $1::int) AS s
      WHERE NOT EXISTS (
              SELECT 1 FROM media_bookings b
               WHERE b.node_id = $2::int
                 AND b.recorder_slot = s
                 AND b.state IN (${LIVE_STATES})
            )
      ORDER BY s
      LIMIT 1`,
    [slotsTotal, nodeId]
  );
  return res.rows.length ? Number(res.rows[0].slot) : null;
}

// ── failure shape ──────────────────────────────────────────────────────────
/**
 * Every refusal carries what the teacher/caller needs to ACT: why, what to do,
 * and when to come back. A bare 500 is not an acceptable answer for a full box.
 */
function fail(reason, detail, opts = {}) {
  const messages = {
    [REASONS.NO_CAPACITY]:
      'All media nodes are at capacity right now, so this class cannot be started. End any class you are no longer using, or try again shortly.',
    [REASONS.NO_RECORDER_SLOT]:
      'Every recording slot on this box is busy, so this class cannot be recorded right now.',
    [REASONS.PLAN_LIMIT]:
      `Your plan's limit for simultaneous live rooms has been reached. End another class or upgrade to start more than one at a time.`,
    [REASONS.UNAVAILABLE]:
      'Media admission could not be checked, so the class was not started. This is a configuration or database problem, not a capacity problem.',
  };
  return {
    ok: false,
    reason,
    error: opts.error || messages[reason] || 'Live class refused: media capacity.',
    detail,
    advice: opts.advice || null,
    retryAfterSeconds: opts.retryAfterSeconds ?? null,
    census: opts.census || null,
    // Only the recorder is full: a room CAN start, it just cannot record. The
    // caller decides between degrading and refusing (see MEDIA_ALLOW_UNRECORDED).
    degradable: reason === REASONS.NO_RECORDER_SLOT,
  };
}

// ── the two ways a box can be full ─────────────────────────────────────────
/**
 * No node can SEAT the room: every online node's viewer seats are already
 * committed, or nothing is online at all. This is the BANDWIDTH wall, not the
 * recorder — telling a teacher "no recording slots" here would be a lie, and
 * the fix ("end a class / add a node") is a different fix.
 */
async function noRoomReply(client, tenant, expectedParticipants) {
  const anyOnline = await client.query(
    `SELECT COUNT(*)::int AS c
       FROM media_nodes
      WHERE status = 'online' AND (tenant_id IS NULL OR tenant_id = $1::int)`,
    [tenant]
  );
  if (!Number(anyOnline.rows[0].c)) {
    return fail(REASONS.NO_CAPACITY, 'no media node is online for this tenant', {
      advice: 'A plugNmeet node is missing, or every row in media_nodes is offline/draining. Check the registry and whether the container is up.',
    });
  }
  return fail(REASONS.NO_CAPACITY,
    expectedParticipants
      ? `no online node has ${expectedParticipants} viewer seat(s) free`
      : 'every online node is fully seated',
    {
      advice: 'The seats on every online node are already committed to running rooms. End a live class or add a media node — this is the egress wall (~1.6 Mbps downstream per viewer), not a recorder limit.',
      retryAfterSeconds: 120,
    });
}

/**
 * Rooms can be seated but no RECORDER SLOT is free. Distinct reason, distinct
 * advice, because the fix is a recorder node or an unrecorded class — not an
 * empty room.
 */
async function noSlotReply(client, tenant, seatable) {
  let total = 0;
  let used = 0;
  try {
    const res = await client.query(
      `SELECT COALESCE(SUM(n.recorder_slots_total), 0)::int AS total,
              COALESCE(SUM((SELECT COUNT(*) FROM media_bookings b
                             WHERE b.node_id = n.id
                               AND b.state IN (${LIVE_STATES})
                               AND b.recorder_slot IS NOT NULL)), 0)::int AS used
         FROM media_nodes n
        WHERE n.status = 'online' AND (n.tenant_id IS NULL OR n.tenant_id = $1::int)`,
      [tenant]
    );
    total = Number(res.rows[0].total);
    used = Number(res.rows[0].used);
  } catch (err) {
    console.warn(`[MEDIA-ADMISSION] could not summarise recorder slots: ${err.message}`);
  }
  return fail(REASONS.NO_RECORDER_SLOT,
    `all ${total || (seatable || []).length} recorder slot(s) on the online nodes are busy (${used} in use)`,
    {
      census: { recorderSlots: { total, used } },
      advice: 'End another recorded class, add a recorder node (a second container needs its own row in media_nodes), or set MEDIA_ALLOW_UNRECORDED=true to let this class run live without a replay.',
      retryAfterSeconds: 120,
    });
}

// ── public: reserve ────────────────────────────────────────────────────────
/**
 * The decision point. Called BEFORE the room exists.
 *
 * @param {number} tenantId   institute the class belongs to (live_classes.tenant_id)
 * @param {number|string} classId
 * @param {object}  [opts]
 * @param {boolean} [opts.needsRecording=true]  auto-record this class?
 * @param {number}  [opts.expectedParticipants] batch size, used to filter nodes
 *                                             by viewer_capacity. NULL = unknown.
 * @returns {Promise<object>} { ok:true, ...} | { ok:false, reason, error, ... }
 *
 * Auto-record degradation policy (decided here, not scattered across callers):
 * a full RECORDER does not stop the class — the room is placed unrecorded,
 * `recording.degraded` is true and a notice is returned for the moderator,
 * because 150 students watching live is worth more than nobody watching live
 * plus one missing replay. It is LOUD: the response carries the reason, the
 * booking row carries `recording_wanted=true, recorder_slot=NULL` so the class
 * is permanently visible as "ran with no replay", and `MEDIA_ALLOW_UNRECORDED=
 * false` flips the policy to a hard refusal for institutes that sell replays.
 * A PLAN breach or a full media plane is never degraded into silence: those
 * refuse outright.
 */
async function reserveForClass(tenantId, classId, opts = {}) {
  const tenant = Number(tenantId) || 1;
  const needsRecording = opts.needsRecording !== false;
  const expectedParticipants = positiveInt(opts.expectedParticipants);
  const allowUnrecorded = envFlag('MEDIA_ALLOW_UNRECORDED', true);
  const maxCandidates = envInt('MEDIA_MAX_NODE_CANDIDATES', 5);
  const roomId = opts.roomId || roomIdFor(classId);

  if (!envFlag('MEDIA_ADMISSION_ENABLED', true)) {
    console.warn('[MEDIA-ADMISSION] disabled by MEDIA_ADMISSION_ENABLED — class is starting without a slot count.');
    return {
      ok: true,
      disabled: true,
      roomId,
      node: null,
      recorderSlot: null,
      recording: { wanted: needsRecording, started: false, degraded: false, skipped: 'admission_disabled', slot: null },
      plan: {},
    };
  }

  try {
    return await withTx(async (client) => {
      await ensureRegistry(client);

      // 1. Idempotent: a teacher refreshing the join page, a double-tap, or a
      //    retried request must NOT take a second slot.
      const existing = await liveBookingFor(client, classId);
      if (existing) {
        const limits = await planLimits(client, tenant);
        return bookingToDecision(existing, {
          plan: { maxStudentsPerRoom: limits.maxStudentsPerRoom },
          notice: existing.recording_wanted && existing.recorder_slot == null
            ? unrecordedNotice() : null,
        });
      }

      // 2. Plan limit: tenants.max_concurrent_rooms, counted from the ledger.
      const limits = await planLimits(client, tenant);
      if (!limits.tenantFound) {
        // The booking row has a real FK onto tenants(id), so a class whose
        // institute row is missing cannot be accounted for at all. Refuse with
        // the actual cause instead of letting Postgres' FK surface as a 500:
        // this is a data-integrity problem (live_classes.tenant_id points at a
        // tenants row that does not exist), never a capacity problem.
        return fail(REASONS.UNAVAILABLE, `tenants row ${tenant} does not exist`, {
          error: `This class belongs to institute ${tenant}, which has no row in the tenants table, so its plan limits cannot be enforced and its booking cannot be recorded.`,
          advice: 'Repair the data: live_classes.tenant_id must reference a real tenants row (migration 011 seeds tenant 1). Do not bypass admission to hide it.',
        });
      }
      if (limits.maxConcurrentRooms !== null) {
        const usedRes = await client.query(
          `SELECT COUNT(*)::int AS used
             FROM media_bookings
            WHERE tenant_id = $1::int
              AND state IN (${LIVE_STATES})
              AND expires_at > NOW()
              AND class_id <> $2`,
          [tenant, classId]
        );
        const used = Number(usedRes.rows[0].used);
        if (used >= limits.maxConcurrentRooms) {
          return fail(REASONS.PLAN_LIMIT, `tenant ${tenant} holds ${used} of ${limits.maxConcurrentRooms} concurrent rooms`, {
            census: { tenantId: tenant, used, limit: limits.maxConcurrentRooms },
            advice: `End another live class, or ask the institute to raise max_concurrent_rooms (currently ${limits.maxConcurrentRooms}${limits.plan ? `, plan ${limits.plan}` : ''}).`,
            retryAfterSeconds: 60,
          });
        }
      }

      // 3. Could this room be SEATED anywhere at all? This query deliberately
      //    ignores recorders, so an empty result means "the box has no room for
      //    this batch" — advice like "add a recorder node" would be a lie.
      const seatable = await candidateNodes(client, {
        tenantId: tenant,
        expectedParticipants,
        needsSlot: false,
        limit: maxCandidates,
      });

      if (!seatable.length) {
        return await noRoomReply(client, tenant, expectedParticipants);
      }

      /**
       * Place one room on one node. Returns the decision, or null when this node
       * cannot take it (row vanished / no free recorder slot).
       * `degraded` is the recorded fact that the room WANTED recording and is
       * starting without it.
       */
      const book = async (node, withSlot, degraded) => {
        // Serialise placement on one node: the slot search and the insert have
        // to be one step. The unique indexes are the real guarantee.
        const locked = await client.query(
          'SELECT id FROM media_nodes WHERE id = $1 FOR UPDATE',
          [node.id]
        );
        if (!locked.rows.length) return null;

        let slot = null;
        if (withSlot) {
          slot = await freeRecorderSlot(client, node.id, node.recorder_slots_total);
          if (slot === null) return null; // the advisory column let a full node through
        }

        const ttl = reservationTtlSeconds();
        const inserted = await client.query(
          `INSERT INTO media_bookings
             (tenant_id, class_id, room_id, node_id, recorder_slot, recording_wanted,
              seats_reserved, state, reserved_at, expires_at)
           VALUES ($1::int, $2, $3, $4::int, $5::int, $6::boolean, $7::int, 'reserved',
                   NOW(), NOW() + make_interval(secs => $8::int))
           ON CONFLICT (class_id) WHERE state IN (${LIVE_STATES}) DO NOTHING
           RETURNING id, node_id, recorder_slot, expires_at`,
          [tenant, classId, roomId, node.id, slot, needsRecording, expectedParticipants ?? null, ttl]
        );

        if (!inserted.rows.length) {
          // Lost the race to a concurrent reserve for the SAME class — hand
          // back the booking that won instead of taking a second slot.
          const winner = await liveBookingFor(client, classId);
          if (winner) return bookingToDecision(winner, { plan: { maxStudentsPerRoom: limits.maxStudentsPerRoom } });
          throw new Error('media_bookings conflict with no live booking');
        }

        await recomputeNodeCounters(client, [node.id]);

        return {
          ok: true,
          reused: false,
          roomId,
          bookingId: inserted.rows[0].id,
          node: {
            id: node.id,
            nodeKey: node.node_key,
            baseUrl: node.base_url,
            signallingUrl: node.signalling_url,
            recorderId: node.recorder_id,
            recorderSlotsTotal: node.recorder_slots_total,
            recorderSlotsUsedBefore: node.live_slots,
            viewerCapacity: node.viewer_capacity,
            seatsUsedBefore: node.live_seats,
            maxParticipantsCeiling: node.max_participants_ceiling,
          },
          recorderSlot: slot,
          seatsReserved: expectedParticipants ?? null,
          recording: {
            wanted: needsRecording,
            started: slot !== null,
            degraded: !!degraded,
            slot,
          },
          // What the adapter needs to clamp the room BEFORE plugNmeet clamps it
          // silently server-side (create_room.go:166-174).
          tenantMaxStudentsPerRoom: limits.maxStudentsPerRoom,
          nodeMaxParticipantsCeiling: node.max_participants_ceiling,
          plan: { maxConcurrentRooms: limits.maxConcurrentRooms, maxStudentsPerRoom: limits.maxStudentsPerRoom },
          state: 'reserved',
          expiresAt: inserted.rows[0].expires_at,
          ttlSeconds: ttl,
          notice: degraded ? unrecordedNotice() : null,
        };
      };

      if (needsRecording) {
        // Phase 1 — a room WITH a recorder slot. The normal path.
        for (const node of seatable) {
          const placed = await book(node, true, false);
          if (placed) return placed;
        }

        // Phase 2 — every seatable node is out of recording slots. Two honest
        // answers exist and the operator picks one with MEDIA_ALLOW_UNRECORDED.
        if (!allowUnrecorded) {
          return await noSlotReply(client, tenant, seatable);
        }
        // Default: the class runs UNRECORDED and the moderator is told. 150
        // students in a live lesson beats a lesson nobody gets, and a missing
        // replay is visible (notice + recording_wanted/NULL slot + a 502-free
        // path) rather than smuggled.
        for (const node of seatable) {
          const placed = await book(node, false, true);
          if (placed) return placed;
        }
      } else {
        const placed = await book(seatable[0], false, false);
        if (placed) return placed;
      }

      return fail(REASONS.NO_CAPACITY, 'a seatable node disappeared mid-placement', {
        advice: 'Retry the class.', retryAfterSeconds: 5,
      });
    });
  } catch (err) {
    return unavailable(err, classId);
  }
}

function unrecordedNotice() {
  return {
    level: 'warning',
    code: 'CLASS_WILL_NOT_RECORD',
    audience: 'moderator',
    text:
      'This class is starting WITHOUT recording — every recording slot on this box is busy. ' +
      'The live session works normally, but there will be no replay for these students. ' +
      'End a recorded class to free a slot, then start this one again if a replay is required.',
  };
}

function unavailable(err, classId) {
  const missing = isMissingSchema(err);
  console.error(`[MEDIA-ADMISSION] refused to decide for class ${classId}: ${err.message}`);
  return fail(REASONS.UNAVAILABLE, err.message, {
    error: missing
      ? 'Live classes are blocked because the media-node registry (migration 012_media_nodes.sql) is not applied to this database.'
      : 'Live class admission could not be checked (database unavailable), so the class was not started.',
    advice: missing
      ? 'Restart the backend so migrations run, or apply src/migrations/012_media_nodes.sql. MEDIA_ADMISSION_ENABLED=false is the temporary bypass.'
      : 'Retry in a moment; if this persists, check the Postgres connection.',
  });
}

// ── public: confirm / renew ────────────────────────────────────────────────
/**
 * Room created — the reservation becomes a live room. Called immediately after
 * provider.createRoom() succeeds. If this never runs (crash), the short
 * reservation TTL frees the slot.
 */
async function markActive(classId, opts = {}) {
  const ttl = positiveInt(opts.ttlSeconds)
    || (positiveInt(opts.durationMinutes) ? Number(opts.durationMinutes) * 60 + 30 * 60 : null)
    || activeTtlSeconds();
  try {
    return await withTx(async (client) => {
      const res = await client.query(
        `UPDATE media_bookings
            SET state = 'active',
                activated_at = COALESCE(activated_at, NOW()),
                expires_at = NOW() + make_interval(secs => $2::int)
          WHERE class_id = $1
            AND state = 'reserved'
          RETURNING id, node_id, expires_at`,
        [classId, ttl]
      );
      if (res.rows.length) {
        await recomputeNodeCounters(client, res.rows.map((r) => r.node_id));
      }
      return { ok: true, activated: res.rows.length > 0, ttlSeconds: ttl, alreadyActive: res.rows.length === 0 };
    });
  } catch (err) {
    console.error(`[MEDIA-ADMISSION] markActive(${classId}) failed: ${err.message} — the reservation will expire on its own TTL`);
    return { ok: false, error: err.message };
  }
}

/**
 * Teacher heartbeat: push the expiry out while the class is genuinely live.
 * Without this a long class would be reaped mid-lecture.
 */
async function touch(classId, opts = {}) {
  const ttl = positiveInt(opts.ttlSeconds) || activeTtlSeconds();
  try {
    const res = await pool.query(
      `UPDATE media_bookings
          SET expires_at = NOW() + make_interval(secs => $2::int)
        WHERE class_id = $1 AND state = 'active'
        RETURNING id`,
      [classId, ttl]
    );
    return { ok: true, renewed: res.rows.length > 0 };
  } catch (err) {
    console.warn(`[MEDIA-ADMISSION] touch(${classId}) failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

// ── public: release ────────────────────────────────────────────────────────
/**
 * Return the room (and its recorder slot). Idempotent — endClass, the class
 * expiry cron and a plugNmeet webhook can all call it and only the first one
 * does work. Safe to call for a class that was never booked.
 */
async function release(classId, opts = {}) {
  const reason = String(opts.reason || 'released').slice(0, 32);
  try {
    return await withTx(async (client) => {
      const res = await client.query(
        `UPDATE media_bookings
            SET state = 'released', released_at = NOW(), release_reason = $2
          WHERE class_id = $1 AND state IN (${LIVE_STATES})
          RETURNING id, node_id, recorder_slot, tenant_id, recording_wanted`,
        [classId, reason]
      );
      if (!res.rows.length) return { ok: true, released: false, freedSlots: 0 };

      const nodeIds = [...new Set(res.rows.map((r) => r.node_id))];
      await recomputeNodeCounters(client, nodeIds);
      return {
        ok: true,
        released: true,
        bookingIds: res.rows.map((r) => r.id),
        freedSlots: res.rows.filter((r) => r.recorder_slot != null).length,
        wasDegraded: res.rows.some((r) => r.recording_wanted && r.recorder_slot == null),
      };
    });
  } catch (err) {
    console.error(`[MEDIA-ADMISSION] release(${classId}) failed: ${err.message} — reapExpired() will reclaim it at expires_at`);
    return { ok: false, error: err.message };
  }
}

// ── public: reap ───────────────────────────────────────────────────────────
/**
 * Crash safety net, run every minute (see the cron line in server.js).
 * Three sweeps, because one is not enough:
 *   1. TTL expired  — the owner died between reserve and createRoom, or a
 *      long-dead class whose heartbeat stopped.
 *   2. The class itself is 'completed'/'cancelled' in live_classes — catches a
 *      release() that threw, a webhook-driven end, and deleteClass cascades.
 *   3. Rebuild every node counter from live bookings, so the advisory column
 *      can never drift away from the ledger permanently.
 * @returns {Promise<{ok:boolean, released:Array, expired:number, ended:number, nodes:number}>}
 */
async function reapExpired() {
  try {
    return await withTx(async (client) => {
      const expired = await client.query(
        `UPDATE media_bookings
            SET state = 'released', released_at = NOW(), release_reason = 'ttl_expired'
          WHERE state IN (${LIVE_STATES}) AND expires_at <= NOW()
          RETURNING id, node_id, class_id, tenant_id, recorder_slot`,
        []
      );

      const ended = await client.query(
        `UPDATE media_bookings b
            SET state = 'released', released_at = NOW(), release_reason = 'class_ended'
           FROM live_classes lc
          WHERE b.state IN (${LIVE_STATES})
            AND b.class_id = lc.id
            AND lc.status IN ('completed','cancelled')
          RETURNING b.id, b.node_id, b.class_id`,
        []
      );

      if (expired.rows.length || ended.rows.length) {
        const stale = [...expired.rows, ...ended.rows].filter((r) => r.recorder_slot != null);
        if (stale.length) {
          console.warn(
            `[MEDIA-ADMISSION] reaped ${expired.rows.length} expired + ${ended.rows.length} ended booking(s); ` +
            `${stale.length} recorder slot(s) reclaimed. If this repeats, a class is ending without calling release().`
          );
        }
      }

      await recomputeNodeCounters(client, null);
      const nodes = await client.query(`SELECT COUNT(*)::int AS c FROM media_nodes WHERE status <> 'offline'`);
      return {
        ok: true,
        released: [...expired.rows, ...ended.rows],
        expired: expired.rows.length,
        ended: ended.rows.length,
        nodes: Number(nodes.rows[0].c),
      };
    });
  } catch (err) {
    if (isMissingSchema(err)) {
      console.warn(`[MEDIA-ADMISSION] reapExpired skipped, registry missing: ${err.message}`);
      return { ok: false, error: err.message, released: [], expired: 0, ended: 0 };
    }
    console.error(`[MEDIA-ADMISSION] reapExpired failed: ${err.message}`);
    return { ok: false, error: err.message, released: [], expired: 0, ended: 0 };
  }
}

// ── public: census / reporting ─────────────────────────────────────────────
/**
 * What this institute is standing right now, against what its plan sells.
 * The enforcement path is inside reserveForClass; this is the read model for
 * dashboards, the admin "capacity" panel and the log line that explains a
 * refusal.
 */
async function tenantRoomCensus(tenantId) {
  const tenant = Number(tenantId) || 1;
  try {
    return await withTx(async (client) => {
      const limits = await planLimits(client, tenant);
      const res = await client.query(
        `SELECT COUNT(*)::int                                                        AS rooms,
                COUNT(*) FILTER (WHERE b.state = 'reserved')::int                   AS reserved,
                COUNT(*) FILTER (WHERE b.state = 'active')::int                     AS active,
                COUNT(b.recorder_slot)::int                                         AS recording,
                COUNT(*) FILTER (WHERE b.recording_wanted AND b.recorder_slot IS NULL)::int AS unrecorded
           FROM media_bookings b
          WHERE b.tenant_id = $1::int
            AND b.state IN (${LIVE_STATES})
            AND b.expires_at > NOW()`,
        [tenant]
      );
      const row = res.rows[0] || {};
      const rooms = Number(row.rooms || 0);
      const limit = limits.maxConcurrentRooms;
      return {
        ok: true,
        tenantId: tenant,
        rooms,
        reserved: Number(row.reserved || 0),
        active: Number(row.active || 0),
        recording: Number(row.recording || 0),
        unrecorded: Number(row.unrecorded || 0),
        limit,
        // null limit = tenants row missing; reported as unknown, never as 0.
        remaining: limit === null ? null : Math.max(0, limit - rooms),
        atLimit: limit !== null && rooms >= limit,
        plan: limits.plan || null,
        maxStudentsPerRoom: limits.maxStudentsPerRoom,
      };
    });
  } catch (err) {
    console.error(`[MEDIA-ADMISSION] tenantRoomCensus(${tenant}) failed: ${err.message}`);
    return { ok: false, error: err.message, tenantId: tenant, rooms: 0, limit: null };
  }
}

/** Registry + occupancy as an operator sees it. */
async function listNodes() {
  try {
    const res = await pool.query(
      `WITH live AS (
         SELECT node_id, COUNT(*)::int AS rooms, COUNT(recorder_slot)::int AS slots
           FROM media_bookings
          WHERE state IN (${LIVE_STATES}) AND expires_at > NOW()
          GROUP BY node_id
       )
       SELECT n.id, n.node_key, n.tenant_id, n.base_url, n.signalling_url, n.recorder_id,
              n.recorder_slots_total, n.recorder_slots_used, n.viewer_capacity,
              n.max_participants_ceiling, n.status, n.last_seen_at, n.notes,
              COALESCE(l.rooms, 0)::int AS live_rooms,
              COALESCE(l.slots, 0)::int AS live_slots,
              (n.recorder_slots_used <> COALESCE(l.slots, 0)) AS counter_drift
         FROM media_nodes n
         LEFT JOIN live l ON l.node_id = n.id
        ORDER BY n.id`
    );
    return res.rows;
  } catch (err) {
    console.error(`[MEDIA-ADMISSION] listNodes failed: ${err.message}`);
    return [];
  }
}

/**
 * Health ping bookkeeping. plugNmeet does not push node health to the LMS, so
 * until a node-probe cron exists the operator (or the webhook path) marks rows
 * seen. Kept here so there is one writer of last_seen_at.
 */
async function markNodeSeen(nodeId) {
  try {
    await pool.query(`UPDATE media_nodes SET last_seen_at = NOW() WHERE id = $1`, [nodeId]);
    return { ok: true };
  } catch (err) {
    console.warn(`[MEDIA-ADMISSION] markNodeSeen(${nodeId}) failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

module.exports = {
  REASONS,
  reserveForClass,
  markActive,
  touch,
  release,
  reapExpired,
  tenantRoomCensus,
  listNodes,
  markNodeSeen,
  // exported for tests / diagnostics
  roomIdFor,
  reservationTtlSeconds,
  activeTtlSeconds,
};
