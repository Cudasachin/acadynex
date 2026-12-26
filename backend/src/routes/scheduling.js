/**
 * scheduling.js — SMART SCHEDULING slice (platform-wide, per-tenant flag).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/scheduling', require('./routes/scheduling'));
 *
 * Flag key: system_settings 'schedule.smart' = 'true' per tenant.
 * Enable per tenant:
 *   INSERT INTO system_settings (tenant_id, key, value, description)
 *   VALUES (<tenant>, 'schedule.smart', 'true', 'Smart scheduling board (056)')
 *   ON CONFLICT (tenant_id, key) DO UPDATE SET value = 'true';
 *
 * Time: UTC storage always. `starts_at`/`ends_at` accept ISO datetimes
 * (explicit offset or Z trusted; naive strings read as UTC). Display
 * conversion is GET /display-time (Intl/Date only, no new deps).
 *
 * Tenancy: every table carries tenant_id; every query pins it via
 * scope.js tenantIdOf. rooms.branch_id is FK-less by design (see 056 header).
 *
 * Subject proxy: users has no subject column, so "same subject" for
 * substitute suggestions means "teaches the same course_id" (via
 * batch_teachers -> batches.course_id). Documented gap, not a guess.
 */

'use strict';

const express = require('express');
const router = express.Router();

// Every primary key in this schema is an integer: a non-numeric id answers
// 404 here instead of failing a Postgres integer cast as a 500.
const { numericIdParam } = require('../utils/params');

router.param('id', numericIdParam('id'));

const pool = require('../config/database');
const { auth, authorize } = require('../middleware/auth');
const { tenantIdOf, getTenantSetting } = require('../middleware/scope');
const {
  DEFAULT_TIMEZONE,
  bestFitRoom,
  eligibleSubstitutes,
  isValidTimeZone,
  convertToZone,
} = require('../services/features/schedulingRules');

const FLAG_KEY = 'schedule.smart';
const STAFF = ['admin', 'sub_admin', 'teacher', 'channel_partner'];
const SUB_STATUSES = new Set(['open', 'assigned', 'declined', 'cancelled']);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function toInt(value) {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) ? n : null;
}

function toDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  let s = String(value).trim();
  // Naive wall clock (exactly what a datetime-local input sends) reads as UTC.
  // `new Date(s)` would resolve it against the HOST clock instead, which is
  // only correct while the server runs TZ=UTC — the defect utils/timezone.js
  // documents. Clients convert their own zone to an explicit instant first.
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(s)) s += 'Z';
  const d = new Date(s.replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Per-tenant kill switch. Default OFF — unknown tenants fail closed. */
async function requireSmartFlag(req, res, next) {
  try {
    const raw = await getTenantSetting(tenantIdOf(req.user), FLAG_KEY, 'false');
    if (String(raw).trim().toLowerCase() !== 'true') {
      console.warn(`🚫 [SCHED] flag ${FLAG_KEY} off for tenant ${tenantIdOf(req.user)} — ${req.method} ${req.path} denied`);
      return res.status(403).json({
        error: 'Smart scheduling is not enabled for this institute',
        code: 'FLAG_DISABLED',
      });
    }
    next();
  } catch (error) {
    console.error('📅 [SCHED] flag check failed:', error.message);
    res.status(500).json({ error: 'Could not verify feature access' });
  }
}

// Flag: featureFlags contract first (platform-wide kill-switch table),
// fallback to the legacy system_settings check above (mirrors parent.js).
let smartFlagCheck = requireSmartFlag;
try {
  smartFlagCheck = require('../services/featureFlags').requireFlag(FLAG_KEY);
} catch (_) { /* fallback: requireSmartFlag */ }

router.use(auth, smartFlagCheck);

// ── GET /api/scheduling/conflicts ───────────────────────────────────────────
// Overlap of a proposed window vs live_classes (+ room_bookings when room_id).
router.get('/conflicts', authorize(...STAFF), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    let batchId = toInt(req.query.batch_id);
    let teacherId = toInt(req.query.teacher_id);
    const roomId = toInt(req.query.room_id);
    const excludeClassId = toInt(req.query.exclude_class_id);
    const startsAt = toDate(req.query.starts_at);
    const endsAt = toDate(req.query.ends_at);

    if (!startsAt || !endsAt) {
      return res.status(400).json({ error: 'starts_at and ends_at are required (ISO datetime)' });
    }
    if (!(endsAt > startsAt)) {
      return res.status(400).json({ error: 'ends_at must be after starts_at' });
    }
    // A teacher may only probe their own diary — otherwise this is a way to
    // read a colleague's whole timetable (same rule as liveClasses/conflicts).
    if (req.user.role === 'teacher') {
      if (teacherId && teacherId !== Number(req.user.id)) {
        return res.status(403).json({ error: 'You can only check your own schedule', code: 'OUT_OF_SCOPE' });
      }
      if (!teacherId && !batchId && !roomId) teacherId = Number(req.user.id);
    }
    if (!batchId && !teacherId && !roomId) {
      return res.status(400).json({ error: 'At least one of batch_id, teacher_id or room_id is required' });
    }
    if (batchId) {
      const b = await pool.query('SELECT id FROM batches WHERE id = $1 AND tenant_id = $2', [batchId, tenantId]);
      if (!b.rows.length) return res.status(404).json({ error: 'Batch not found' });
    }

    const conflicts = [];

    if (batchId || teacherId) {
      const conds = [];
      const params = [tenantId, startsAt, endsAt, excludeClassId];
      let sameBatchIdx = null;
      let sameTeacherIdx = null;
      if (batchId) { params.push(batchId); sameBatchIdx = params.length; conds.push(`lc.batch_id = $${params.length}`); }
      if (teacherId) { params.push(teacherId); sameTeacherIdx = params.length; conds.push(`lc.instructor_id = $${params.length}`); }
      const cls = await pool.query(
        `SELECT lc.id, lc.title, lc.batch_id, lc.instructor_id, lc.scheduled_at, lc.duration,
                lc.status, b.name AS batch_name, u.name AS instructor_name
           FROM live_classes lc
           LEFT JOIN batches b ON b.id = lc.batch_id
           LEFT JOIN users u ON u.id = lc.instructor_id
          WHERE lc.tenant_id = $1
            AND lc.status IN ('scheduled', 'live')
            AND ($4::int IS NULL OR lc.id <> $4)
            AND (${conds.join(' OR ')})
            AND lc.scheduled_at < $3
            AND lc.scheduled_at + (lc.duration * INTERVAL '1 minute') > $2
          ORDER BY lc.scheduled_at ASC
          LIMIT 20`,
        params
      );
      for (const r of cls.rows) {
        conflicts.push({
          kind: 'class',
          id: r.id,
          title: r.title,
          batch_name: r.batch_name,
          instructor_name: r.instructor_name,
          scheduled_at: r.scheduled_at,
          duration: r.duration,
          status: r.status,
          reasons: [
            sameTeacherIdx && Number(r.instructor_id) === teacherId ? 'same teacher' : null,
            sameBatchIdx && Number(r.batch_id) === batchId ? 'same batch' : null,
          ].filter(Boolean),
        });
      }
    }

    if (roomId) {
      const rb = await pool.query(
        `SELECT rb.id, rb.room_id, rb.live_class_id, rb.starts_at, rb.ends_at, r.name AS room_name
           FROM room_bookings rb
           JOIN rooms r ON r.id = rb.room_id
          WHERE rb.tenant_id = $1 AND rb.room_id = $2
            AND rb.starts_at < $4 AND rb.ends_at > $3
          ORDER BY rb.starts_at ASC
          LIMIT 20`,
        [tenantId, roomId, startsAt, endsAt]
      );
      for (const r of rb.rows) {
        conflicts.push({
          kind: 'room',
          id: r.id,
          room_id: r.room_id,
          room_name: r.room_name,
          live_class_id: r.live_class_id,
          starts_at: r.starts_at,
          ends_at: r.ends_at,
          reasons: ['room booked'],
        });
      }
    }

    console.log(`📅 [SCHED] conflicts checked tenant ${tenantId}: ${conflicts.length} clash(es)`);
    res.json({
      conflicts,
      checked: {
        batch_id: batchId,
        teacher_id: teacherId,
        room_id: roomId,
        starts_at: startsAt.toISOString(),
        ends_at: endsAt.toISOString(),
      },
    });
  } catch (error) {
    console.error('📅 [SCHED] conflicts error:', error);
    res.status(500).json({ error: 'Could not check the schedule right now' });
  }
});

// ── Rooms ───────────────────────────────────────────────────────────────────
router.get('/rooms', authorize(...STAFF), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const branchId = toInt(req.query.branch_id);
    const params = [tenantId];
    let where = 'r.tenant_id = $1';
    if (branchId) { params.push(branchId); where += ` AND r.branch_id = $${params.length}`; }
    if (req.query.active === 'true') where += ' AND r.active IS NOT FALSE';
    if (req.query.active === 'false') where += ' AND r.active IS FALSE';
    const r = await pool.query(
      `SELECT r.id, r.tenant_id, r.branch_id, r.name, r.capacity, r.active,
              b.name AS branch_name, b.code AS branch_code
         FROM rooms r
         LEFT JOIN branches b ON b.id = r.branch_id
        WHERE ${where}
        ORDER BY r.name ASC`,
      params
    );
    res.json({ rooms: r.rows });
  } catch (error) {
    console.error('🪑 [SCHED] rooms list error:', error);
    res.status(500).json({ error: 'Could not load rooms' });
  }
});

router.post('/rooms', authorize('admin', 'sub_admin'), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const name = String(req.body && req.body.name || '').trim();
    const branchId = req.body && req.body.branch_id !== undefined && req.body.branch_id !== null && req.body.branch_id !== ''
      ? toInt(req.body.branch_id)
      : null;
    const capacity = req.body && req.body.capacity !== undefined && req.body.capacity !== null && req.body.capacity !== ''
      ? toInt(req.body.capacity)
      : null;
    if (!name) return res.status(400).json({ error: 'Room name is required' });
    if (capacity !== null && capacity < 0) return res.status(400).json({ error: 'Capacity cannot be negative' });
    if (branchId) {
      const b = await pool.query('SELECT id FROM branches WHERE id = $1 AND tenant_id = $2', [branchId, tenantId]);
      if (!b.rows.length) return res.status(400).json({ error: 'Branch not found in this institute' });
    }
    const r = await pool.query(
      `INSERT INTO rooms (tenant_id, branch_id, name, capacity, active)
       VALUES ($1, $2, $3, $4, true) RETURNING *`,
      [tenantId, branchId, name.slice(0, 200), capacity]
    );
    console.log(`🪑 [SCHED] room created tenant ${tenantId}: ${r.rows[0].id} (${name})`);
    res.status(201).json({ room: r.rows[0] });
  } catch (error) {
    console.error('🪑 [SCHED] room create error:', error);
    res.status(500).json({ error: 'Could not create the room' });
  }
});

router.patch('/rooms/:id', authorize('admin', 'sub_admin'), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const id = toInt(req.params.id);
    const patch = {};
    if (req.body && req.body.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) return res.status(400).json({ error: 'Room name cannot be empty' });
      patch.name = name.slice(0, 200);
    }
    if (req.body && req.body.capacity !== undefined) {
      const capacity = req.body.capacity === null || req.body.capacity === '' ? null : toInt(req.body.capacity);
      if (capacity !== null && capacity < 0) return res.status(400).json({ error: 'Capacity cannot be negative' });
      patch.capacity = capacity;
    }
    if (req.body && req.body.active !== undefined) patch.active = !!req.body.active;
    if (req.body && req.body.branch_id !== undefined) {
      const branchId = req.body.branch_id === null || req.body.branch_id === '' ? null : toInt(req.body.branch_id);
      if (branchId) {
        const b = await pool.query('SELECT id FROM branches WHERE id = $1 AND tenant_id = $2', [branchId, tenantId]);
        if (!b.rows.length) return res.status(400).json({ error: 'Branch not found in this institute' });
      }
      patch.branch_id = branchId;
    }
    const keys = Object.keys(patch);
    if (!keys.length) return res.status(400).json({ error: 'Nothing to update' });
    const sets = keys.map((k, i) => `${k} = $${i + 1}`);
    const r = await pool.query(
      `UPDATE rooms SET ${sets.join(', ')} WHERE id = $${keys.length + 1} AND tenant_id = $${keys.length + 2} RETURNING *`,
      [...keys.map((k) => patch[k]), id, tenantId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Room not found' });
    console.log(`🪑 [SCHED] room ${id} updated tenant ${tenantId}`);
    res.json({ room: r.rows[0] });
  } catch (error) {
    console.error('🪑 [SCHED] room update error:', error);
    res.status(500).json({ error: 'Could not update the room' });
  }
});

// ── POST /api/scheduling/allocate-room ──────────────────────────────────────
// Best-fit free room for a window; optionally books it onto a class.
router.post('/allocate-room', authorize('admin', 'sub_admin', 'teacher'), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const startsAt = toDate(req.body && req.body.starts_at);
    const endsAt = toDate(req.body && req.body.ends_at);
    const seats = req.body && req.body.required_seats !== undefined ? toInt(req.body.required_seats) : 0;
    const branchId = req.body && req.body.branch_id !== undefined && req.body.branch_id !== null && req.body.branch_id !== ''
      ? toInt(req.body.branch_id)
      : null;
    const liveClassId = req.body && req.body.live_class_id ? toInt(req.body.live_class_id) : null;
    const book = !!(req.body && req.body.book);

    if (!startsAt || !endsAt) return res.status(400).json({ error: 'starts_at and ends_at are required (ISO datetime)' });
    if (!(endsAt > startsAt)) return res.status(400).json({ error: 'ends_at must be after starts_at' });
    if (book && !liveClassId) return res.status(400).json({ error: 'live_class_id is required when book is true' });

    const roomParams = [tenantId];
    let roomWhere = 'tenant_id = $1 AND active IS NOT FALSE';
    if (branchId) { roomParams.push(branchId); roomWhere += ` AND branch_id = $${roomParams.length}`; }
    const roomsRes = await pool.query(
      `SELECT id, tenant_id, branch_id, name, capacity, active FROM rooms WHERE ${roomWhere} ORDER BY capacity ASC NULLS LAST`,
      roomParams
    );
    const busy = await pool.query(
      `SELECT room_id FROM room_bookings
        WHERE tenant_id = $1 AND starts_at < $3 AND ends_at > $2`,
      [tenantId, startsAt, endsAt]
    );
    const bookedIds = busy.rows.map((r) => r.room_id);
    const room = bestFitRoom(roomsRes.rows, seats || 0, bookedIds);

    if (!room) {
      console.log(`🪑 [SCHED] allocate tenant ${tenantId}: no free room for ${seats || 0} seat(s)`);
      return res.status(409).json({ error: 'No free room fits that window', alternatives: [] });
    }
    const alternatives = roomsRes.rows
      .filter((r) => Number(r.id) !== Number(room.id) && !bookedIds.map(Number).includes(Number(r.id)))
      .slice(0, 3);

    let booking = null;
    if (book) {
      const cls = await pool.query(
        'SELECT id FROM live_classes WHERE id = $1 AND tenant_id = $2',
        [liveClassId, tenantId]
      );
      if (!cls.rows.length) return res.status(404).json({ error: 'Class not found' });
      // Re-check inside the write: two allocators may race on the same room.
      const clash = await pool.query(
        `SELECT id FROM room_bookings
          WHERE tenant_id = $1 AND room_id = $2 AND starts_at < $4 AND ends_at > $3 LIMIT 1`,
        [tenantId, room.id, startsAt, endsAt]
      );
      if (clash.rows.length) {
        return res.status(409).json({ error: 'That room was just booked — pick another', alternatives });
      }
      const ins = await pool.query(
        `INSERT INTO room_bookings (tenant_id, room_id, live_class_id, starts_at, ends_at)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [tenantId, room.id, liveClassId, startsAt, endsAt]
      );
      booking = ins.rows[0];
    }

    console.log(`🪑 [SCHED] allocate tenant ${tenantId}: room ${room.id} (${room.name})${booking ? ` booked for class ${liveClassId}` : ' suggested'}`);
    res.json({ room, alternatives, booking });
  } catch (error) {
    console.error('🪑 [SCHED] allocate error:', error);
    res.status(500).json({ error: 'Could not allocate a room' });
  }
});

// ── Substitute requests ─────────────────────────────────────────────────────
router.get('/substitutes', authorize(...STAFF), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const params = [tenantId];
    let where = 'sr.tenant_id = $1';
    if (req.query.status) {
      if (!SUB_STATUSES.has(String(req.query.status))) {
        return res.status(400).json({ error: 'Unknown status' });
      }
      params.push(String(req.query.status));
      where += ` AND sr.status = $${params.length}`;
    }
    const liveClassId = toInt(req.query.live_class_id);
    if (liveClassId) { params.push(liveClassId); where += ` AND sr.live_class_id = $${params.length}`; }
    const r = await pool.query(
      `SELECT sr.*, lc.title AS class_title, lc.scheduled_at, lc.duration,
              b.name AS batch_name,
              ua.name AS absent_teacher_name, us.name AS substitute_teacher_name
         FROM substitute_requests sr
         LEFT JOIN live_classes lc ON lc.id = sr.live_class_id
         LEFT JOIN batches b ON b.id = lc.batch_id
         LEFT JOIN users ua ON ua.id = sr.absent_teacher_id
         LEFT JOIN users us ON us.id = sr.substitute_teacher_id
        WHERE ${where}
        ORDER BY sr.created_at DESC
        LIMIT 100`,
      params
    );
    res.json({ substitutes: r.rows });
  } catch (error) {
    console.error('🔁 [SCHED] substitutes list error:', error);
    res.status(500).json({ error: 'Could not load substitute requests' });
  }
});

/** Eligible cover teachers for a class: same course, not the absentee, not busy. */
router.get('/substitutes/eligible', authorize(...STAFF), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const liveClassId = toInt(req.query.live_class_id);
    if (!liveClassId) return res.status(400).json({ error: 'live_class_id is required' });

    const cls = await pool.query(
      `SELECT lc.id, lc.instructor_id, lc.scheduled_at, lc.duration, lc.course_id, b.course_id AS batch_course_id
         FROM live_classes lc
         LEFT JOIN batches b ON b.id = lc.batch_id
        WHERE lc.id = $1 AND lc.tenant_id = $2`,
      [liveClassId, tenantId]
    );
    if (!cls.rows.length) return res.status(404).json({ error: 'Class not found' });
    const klass = cls.rows[0];
    const courseId = klass.batch_course_id || klass.course_id;
    const startsAt = new Date(klass.scheduled_at);
    const endsAt = new Date(startsAt.getTime() + (Number(klass.duration) || 60) * 60000);

    // Teachers already teaching OR already assigned as a substitute inside this window cannot cover it.
    const busy = await pool.query(
      `SELECT DISTINCT teacher_id FROM (
         SELECT instructor_id AS teacher_id
           FROM live_classes
          WHERE tenant_id = $1 AND status IN ('scheduled', 'live')
            AND instructor_id IS NOT NULL
            AND id <> $4
            AND scheduled_at < $3
            AND scheduled_at + (duration * INTERVAL '1 minute') > $2
         UNION
         SELECT sr.substitute_teacher_id AS teacher_id
           FROM substitute_requests sr
           JOIN live_classes lc ON lc.id = sr.live_class_id
          WHERE sr.tenant_id = $1 AND sr.status IN ('open', 'assigned')
            AND sr.substitute_teacher_id IS NOT NULL
            AND lc.id <> $4
            AND lc.status IN ('scheduled', 'live')
            AND lc.scheduled_at < $3
            AND lc.scheduled_at + (lc.duration * INTERVAL '1 minute') > $2
       ) busy_teachers`,
      [tenantId, startsAt, endsAt, liveClassId]
    );
    const conflictingIds = busy.rows.map((r) => r.teacher_id);

    // Same-subject proxy: teachers on batches of the same course.
    const teachers = await pool.query(
      `SELECT u.id, u.name, u.is_active,
              COALESCE(ARRAY_AGG(DISTINCT b.course_id) FILTER (WHERE b.course_id IS NOT NULL), '{}') AS course_ids
         FROM users u
         LEFT JOIN batch_teachers bt ON bt.teacher_id = u.id AND bt.tenant_id = u.tenant_id
         LEFT JOIN batches b ON b.id = bt.batch_id
        WHERE u.tenant_id = $1 AND u.role = 'teacher'
        GROUP BY u.id, u.name, u.is_active
        ORDER BY u.name ASC`,
      [tenantId]
    );
    const eligible = eligibleSubstitutes(teachers.rows, {
      absentTeacherId: klass.instructor_id,
      conflictingTeacherIds: conflictingIds,
      onlyCourseIds: courseId ? [courseId] : null,
    });

    console.log(`🔁 [SCHED] eligible subs for class ${liveClassId} tenant ${tenantId}: ${eligible.length} candidate(s)`);
    res.json({
      eligible,
      excluded_conflicting: conflictingIds.length,
      subject_proxy: 'course_id',
      course_id: courseId,
      window: { starts_at: startsAt.toISOString(), ends_at: endsAt.toISOString() },
    });
  } catch (error) {
    console.error('🔁 [SCHED] eligible error:', error);
    res.status(500).json({ error: 'Could not suggest substitutes' });
  }
});

router.post('/substitutes', authorize('admin', 'sub_admin', 'teacher'), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const liveClassId = toInt(req.body && req.body.live_class_id);
    if (!liveClassId) return res.status(400).json({ error: 'live_class_id is required' });

    const cls = await pool.query(
      'SELECT id, instructor_id, scheduled_at, duration FROM live_classes WHERE id = $1 AND tenant_id = $2',
      [liveClassId, tenantId]
    );
    if (!cls.rows.length) return res.status(404).json({ error: 'Class not found' });
    const klass = cls.rows[0];

    const isAdmin = req.user.role === 'admin' || req.user.role === 'sub_admin';
    const absentId = req.body && req.body.absent_teacher_id ? toInt(req.body.absent_teacher_id) : Number(klass.instructor_id) || null;
    if (!isAdmin && Number(klass.instructor_id) !== Number(req.user.id)) {
      return res.status(403).json({ error: 'You can only request cover for your own classes' });
    }

    let substituteId = req.body && req.body.substitute_teacher_id ? toInt(req.body.substitute_teacher_id) : null;
    if (substituteId) {
      const ok = await substituteConflictCheck(tenantId, substituteId, klass);
      if (ok === 'missing') return res.status(400).json({ error: 'Substitute teacher not found in this institute' });
      if (ok === 'busy') return res.status(409).json({ error: 'That teacher is already teaching in this window' });
      if (absentId && substituteId === absentId) {
        return res.status(400).json({ error: 'The substitute cannot be the absent teacher' });
      }
    }

    const r = await pool.query(
      `INSERT INTO substitute_requests (tenant_id, live_class_id, absent_teacher_id, substitute_teacher_id, status)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [tenantId, liveClassId, absentId, substituteId, substituteId ? 'assigned' : 'open']
    );
    console.log(`🔁 [SCHED] substitute request ${r.rows[0].id} opened tenant ${tenantId} for class ${liveClassId}`);
    res.status(201).json({ substitute: r.rows[0] });
  } catch (error) {
    console.error('🔁 [SCHED] substitute create error:', error);
    res.status(500).json({ error: 'Could not open the substitute request' });
  }
});

router.patch('/substitutes/:id', authorize('admin', 'sub_admin', 'teacher'), async (req, res) => {
  const client = await pool.connect();
  try {
    const tenantId = tenantIdOf(req.user);
    const id = toInt(req.params.id);
    const existing = await client.query(
      `SELECT sr.*, lc.instructor_id AS class_instructor, lc.scheduled_at, lc.duration
         FROM substitute_requests sr
         JOIN live_classes lc ON lc.id = sr.live_class_id
        WHERE sr.id = $1 AND sr.tenant_id = $2`,
      [id, tenantId]
    );
    if (!existing.rows.length) return res.status(404).json({ error: 'Substitute request not found' });
    const row = existing.rows[0];

    const isAdmin = req.user.role === 'admin' || req.user.role === 'sub_admin';
    if (!isAdmin && Number(row.class_instructor) !== Number(req.user.id)) {
      return res.status(403).json({ error: 'Only the class teacher or an admin can assign cover' });
    }

    let status = req.body && req.body.status ? String(req.body.status) : null;
    if (status && !SUB_STATUSES.has(status)) return res.status(400).json({ error: 'Unknown status' });
    let substituteId = req.body && req.body.substitute_teacher_id !== undefined
      ? (req.body.substitute_teacher_id === null || req.body.substitute_teacher_id === '' ? null : toInt(req.body.substitute_teacher_id))
      : undefined;
    if (substituteId) {
      const klass = { scheduled_at: row.scheduled_at, duration: row.duration };
      const ok = await substituteConflictCheck(tenantId, substituteId, klass, row.live_class_id);
      if (ok === 'missing') return res.status(400).json({ error: 'Substitute teacher not found in this institute' });
      if (ok === 'busy') return res.status(409).json({ error: 'That teacher is already teaching in this window' });
      if (row.absent_teacher_id && substituteId === Number(row.absent_teacher_id)) {
        return res.status(400).json({ error: 'The substitute cannot be the absent teacher' });
      }
      if (!status) status = 'assigned';
    }
    if (substituteId === undefined && !status) return res.status(400).json({ error: 'Nothing to update' });

    await client.query('BEGIN');
    const sets = [];
    const params = [];
    if (substituteId !== undefined) { params.push(substituteId); sets.push(`substitute_teacher_id = $${params.length}`); }
    if (status) { params.push(status); sets.push(`status = $${params.length}`); }
    params.push(id, tenantId);
    const r = await client.query(
      `UPDATE substitute_requests SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND tenant_id = $${params.length} RETURNING *`,
      params
    );

    const updated = r.rows[0];
    // Hand ownership of the class to the assigned substitute so they can join,
    // end the session, mark roll-call attendance, and receive payroll credit.
    if (updated.substitute_teacher_id && updated.status === 'assigned') {
      await client.query(
        `UPDATE live_classes SET instructor_id = $1 WHERE id = $2 AND tenant_id = $3 AND status IN ('scheduled', 'live')`,
        [updated.substitute_teacher_id, updated.live_class_id, tenantId]
      );
    } else if (updated.status === 'cancelled' && updated.absent_teacher_id) {
      await client.query(
        `UPDATE live_classes SET instructor_id = $1 WHERE id = $2 AND tenant_id = $3 AND status = 'scheduled'`,
        [updated.absent_teacher_id, updated.live_class_id, tenantId]
      );
    }
    await client.query('COMMIT');

    console.log(`🔁 [SCHED] substitute request ${id} updated tenant ${tenantId} -> ${updated.status}`);
    res.json({ substitute: updated });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('🔁 [SCHED] substitute update error:', error);
    res.status(500).json({ error: 'Could not update the substitute request' });
  } finally {
    client.release();
  }
});

/** 'ok' | 'busy' | 'missing' — is this teacher free for the class window? */
async function substituteConflictCheck(tenantId, teacherId, klass, excludeLiveClassId = 0) {
  const t = await pool.query(
    "SELECT id FROM users WHERE id = $1 AND tenant_id = $2 AND role = 'teacher' AND is_active IS NOT FALSE",
    [teacherId, tenantId]
  );
  if (!t.rows.length) return 'missing';
  const startsAt = new Date(klass.scheduled_at);
  const endsAt = new Date(startsAt.getTime() + (Number(klass.duration) || 60) * 60000);
  const busy = await pool.query(
    `SELECT 1 FROM live_classes
      WHERE tenant_id = $1 AND instructor_id = $2 AND status IN ('scheduled', 'live')
        AND id <> $5
        AND scheduled_at < $4
        AND scheduled_at + (duration * INTERVAL '1 minute') > $3
     UNION ALL
     SELECT 1 FROM substitute_requests sr
       JOIN live_classes lc ON lc.id = sr.live_class_id
      WHERE sr.tenant_id = $1 AND sr.substitute_teacher_id = $2
        AND sr.status IN ('open', 'assigned')
        AND lc.id <> $5
        AND lc.status IN ('scheduled', 'live')
        AND lc.scheduled_at < $4
        AND lc.scheduled_at + (lc.duration * INTERVAL '1 minute') > $3
      LIMIT 1`,
    [tenantId, teacherId, startsAt, endsAt, Number(excludeLiveClassId) || 0]
  );
  return busy.rows.length ? 'busy' : 'ok';
}

// ── GET /api/scheduling/day — multi-location day view ───────────────────────
// ?date=YYYY-MM-DD (default today UTC) &branch_id (omitted = all branches) &tz.
router.get('/day', async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const rawDate = String(req.query.date || '').trim();
    const date = rawDate || new Date().toISOString().slice(0, 10);
    if (!DATE_RE.test(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    const branchId = toInt(req.query.branch_id);
    const tz = String(req.query.tz || '').trim() || null;
    if (tz && !isValidTimeZone(tz)) return res.status(400).json({ error: 'Unknown timezone — use an IANA name like Asia/Kolkata' });

    const dayStart = new Date(`${date}T00:00:00Z`);
    const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);

    const params = [tenantId, dayStart, dayEnd];
    let classWhere = 'lc.tenant_id = $1 AND lc.status IN (\'scheduled\', \'live\') AND lc.scheduled_at >= $2 AND lc.scheduled_at < $3';
    let bookWhere = 'rb.tenant_id = $1 AND rb.starts_at < $3 AND rb.ends_at > $2';
    if (branchId) {
      params.push(branchId);
      classWhere += ` AND b.branch_id = $${params.length}`;
      bookWhere += ` AND r.branch_id = $${params.length}`;
    }
    // Students see only their own enrolled batches' classes.
    if (req.user.role === 'student' || req.user.is_demo) {
      params.push(req.user.id);
      classWhere += ` AND EXISTS (
        SELECT 1 FROM batch_students bs
         WHERE bs.batch_id = lc.batch_id AND bs.student_id = $${params.length}
           AND bs.status IN ('active', 'completed'))`;
    }

    const classes = await pool.query(
      `SELECT lc.id, lc.title, lc.batch_id, lc.instructor_id, lc.scheduled_at, lc.duration,
              lc.status, b.name AS batch_name, b.branch_id,
              br.name AS branch_name, br.code AS branch_code,
              u.name AS instructor_name
         FROM live_classes lc
         LEFT JOIN batches b ON b.id = lc.batch_id
         LEFT JOIN branches br ON br.id = b.branch_id
         LEFT JOIN users u ON u.id = lc.instructor_id
        WHERE ${classWhere}
        ORDER BY lc.scheduled_at ASC
        LIMIT 200`,
      params
    );
    const bookings = await pool.query(
      `SELECT rb.id, rb.room_id, rb.live_class_id, rb.starts_at, rb.ends_at,
              r.name AS room_name, r.branch_id,
              br.name AS branch_name, lc.title AS class_title
         FROM room_bookings rb
         JOIN rooms r ON r.id = rb.room_id
         LEFT JOIN branches br ON br.id = r.branch_id
         LEFT JOIN live_classes lc ON lc.id = rb.live_class_id
        WHERE ${bookWhere}
        ORDER BY rb.starts_at ASC
        LIMIT 200`,
      branchId ? params.slice(0, 4) : params.slice(0, 3)
    );

    const withDisplay = (rows, key) => rows.map((row) => ({
      ...row,
      display: tz ? convertToZone(row[key], tz) : null,
    }));

    console.log(`📅 [SCHED] day view tenant ${tenantId} ${date}${branchId ? ` branch ${branchId}` : ' all branches'}: ${classes.rows.length} class(es)`);
    res.json({
      date,
      branch_id: branchId,
      tz: tz || DEFAULT_TIMEZONE,
      classes: withDisplay(classes.rows, 'scheduled_at'),
      room_bookings: withDisplay(bookings.rows, 'starts_at'),
    });
  } catch (error) {
    console.error('📅 [SCHED] day view error:', error);
    res.status(500).json({ error: 'Could not load the day view' });
  }
});

// ── GET /api/scheduling/display-time ────────────────────────────────────────
// Server-side UTC -> IANA-zone display. Nothing is stored; UTC stays canonical.
// Preferred tz: users has NO timezone/meta column (verified against 000/006/016/
// 031), so the caller passes ?tz=; fallback is the tenant's display_timezone
// setting, then Asia/Kolkata.
router.get('/display-time', async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const at = toDate(req.query.at);
    if (!at) return res.status(400).json({ error: 'at is required (ISO datetime, UTC)' });
    let tz = String(req.query.tz || '').trim();
    if (!tz) {
      tz = String(await getTenantSetting(tenantId, 'display_timezone', DEFAULT_TIMEZONE));
    }
    if (!isValidTimeZone(tz)) {
      return res.status(400).json({ error: 'Unknown timezone — use an IANA name like Asia/Kolkata' });
    }
    const converted = convertToZone(at, tz);
    if (!converted) return res.status(400).json({ error: 'Could not convert that time' });
    res.json(converted);
  } catch (error) {
    console.error('🌍 [SCHED] display-time error:', error);
    res.status(500).json({ error: 'Could not convert that time' });
  }
});

module.exports = router;
