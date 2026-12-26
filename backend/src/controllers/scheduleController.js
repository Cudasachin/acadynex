'use strict';

/**
 * scheduleController — the weekly timetable that feeds live_classes.
 *
 * A cohort owns a set of weekly slots (day, time, duration, room). Sessions are
 * MATERIALISED into `live_classes` by an explicit generate action rather than a
 * cron, so the admin can see exactly what will be created and when. Generation
 * is idempotent through `uq_live_classes_slot_occurrence`, so pressing the
 * button twice creates nothing new and a cancelled session is never resurrected
 * (its row keeps the slot/occurrence pair).
 *
 * Nothing here deletes or rewrites an existing session. The only destructive
 * option — `replaceFuture` — removes untouched FUTURE generated sessions for
 * this batch so a changed pattern can take effect; it will not touch a session
 * that is live, completed, cancelled, in the past, or has any participant row.
 */

const pool = require('../config/database');
const { tenantIdOf } = require('../middleware/scope');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_WEEKS = 26;
const MAX_SLOTS = 40;
const STATUS_SET = new Set(['present', 'late', 'absent']);

/** Today in the institute's scheduling clock (IST), as YYYY-MM-DD. */
function todayIST() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** YYYY-MM-DD `days` days after an anchor YYYY-MM-DD. */
function addDays(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  return new Date(d.getTime() + days * DAY_MS).toISOString().slice(0, 10);
}

function toInt(value, fallback = null) {
  const n = Number.parseInt(value, 10);
  return Number.isInteger(n) ? n : fallback;
}

/** 0=Sun … 6=Sat; accepts the integer the client sends. */
function validDay(value) {
  const n = toInt(value, null);
  return n !== null && n >= 0 && n <= 6 ? n : null;
}

function validTime(value) {
  const s = String(value || '').trim();
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : null;
}

function validDate(value) {
  const s = String(value || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

/**
 * Normalise and validate the slot list a client sends. Returns
 * `{ slots, error }`; the caller turns a non-null error into a 400.
 */
function parseSlots(body) {
  if (!Array.isArray(body)) return { error: 'A list of slots is required' };
  if (body.length > MAX_SLOTS) return { error: `At most ${MAX_SLOTS} slots per cohort` };

  const slots = [];
  for (const raw of body) {
    const day = validDay(raw.day_of_week);
    const start = validTime(raw.start_time);
    const duration = toInt(raw.duration_minutes, 60);
    const from = validDate(raw.effective_from);
    const to = raw.effective_to ? validDate(raw.effective_to) : null;

    if (day === null) return { error: 'Each slot needs a weekday (0 = Sunday … 6 = Saturday)' };
    if (!start) return { error: 'Each slot needs a start time in HH:MM (24h)' };
    if (!from) return { error: 'Each slot needs an effective-from date' };
    if (raw.effective_to && !to) return { error: 'Effective-to must be a date' };
    if (to && to < from) return { error: 'Effective-to cannot be before effective-from' };
    if (duration < 5 || duration > 600) return { error: 'Duration must be between 5 and 600 minutes' };

    const teacherId = raw.teacher_id === null || raw.teacher_id === undefined || raw.teacher_id === ''
      ? null
      : toInt(raw.teacher_id, NaN);
    if (teacherId !== null && !Number.isInteger(teacherId)) return { error: 'Teacher id must be a number' };

    const room = raw.room_code ? String(raw.room_code).trim().slice(0, 100) : null;

    slots.push({
      id: toInt(raw.id, null),
      teacher_id: teacherId,
      day_of_week: day,
      start_time: start,
      duration_minutes: duration,
      room_code: room || null,
      effective_from: from,
      effective_to: to,
      is_active: raw.is_active === undefined ? true : !!raw.is_active,
    });
  }

  // A pattern that overlaps itself would generate two classes at once for the
  // same cohort. Cheaper to refuse here than to explain the clash later.
  const active = slots.filter((s) => s.is_active);
  for (let i = 0; i < active.length; i += 1) {
    for (let j = i + 1; j < active.length; j += 1) {
      const a = active[i];
      const b = active[j];
      if (a.day_of_week !== b.day_of_week) continue;
      const aStart = timeToMinutes(a.start_time);
      const bStart = timeToMinutes(b.start_time);
      const aEnd = aStart + a.duration_minutes;
      const bEnd = bStart + b.duration_minutes;
      if (aStart < bEnd && bStart < aEnd) {
        return {
          error: `Two slots overlap on the same weekday (${a.start_time} and ${b.start_time}). A cohort cannot be in two classes at once.`,
        };
      }
    }
  }

  return { slots };
}

function timeToMinutes(hhmm) {
  const parts = String(hhmm).split(':');
  return Number(parts[0]) * 60 + Number(parts[1]);
}

/** The batch row, or null when it is not in this tenant / is deleted. */
async function loadBatch(batchId, tenantId) {
  const r = await pool.query(
    `SELECT id, tenant_id, name, course_id, start_date, end_date, is_active,
            is_demo_batch, total_classes, deleted_at
       FROM batches
      WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
    [batchId, tenantId]
  );
  return r.rows[0] || null;
}

/** The teacher a slot will actually use: its own, else the batch's first. */
async function resolveTeachers(batchId, tenantId) {
  const r = await pool.query(
    `SELECT teacher_id FROM batch_teachers
      WHERE batch_id = $1 AND tenant_id = $2 ORDER BY id ASC LIMIT 1`,
    [batchId, tenantId]
  );
  return r.rows[0] ? Number(r.rows[0].teacher_id) : null;
}

/**
 * Conflicts for the CURRENT active pattern over [from, to].
 *
 * Three overlaps matter: the same teacher teaching two classes at once, one
 * cohort scheduled twice at once, and two cohorts sharing a room at once.
 */
async function findClashes(tenantId, batchId, from, to) {
  const r = await pool.query(
    `
    WITH days AS (
      SELECT gs::date AS day
        FROM generate_series($3::date, $4::date, interval '1 day') AS gs
    ),
    proposed AS (
      SELECT s.id AS slot_id,
             s.batch_id,
             s.room_code,
             COALESCE(s.teacher_id, fb.teacher_id) AS teacher_id,
             (d.day::timestamp + s.start_time) AT TIME ZONE 'Asia/Kolkata' AS starts_at,
             s.duration_minutes
        FROM batch_schedule_slots s
        CROSS JOIN days d
        LEFT JOIN LATERAL (
          SELECT bt.teacher_id FROM batch_teachers bt
           WHERE bt.batch_id = s.batch_id AND bt.tenant_id = s.tenant_id
           ORDER BY bt.id ASC LIMIT 1
        ) fb ON TRUE
       WHERE s.batch_id = $1
         AND s.is_active
         AND EXTRACT(DOW FROM d.day) = s.day_of_week
         AND d.day >= GREATEST(s.effective_from, $3::date)
         AND d.day <= LEAST(COALESCE(s.effective_to, $4::date), $4::date)
    )
    SELECT p.slot_id,
           p.starts_at,
           lc.id AS class_id,
           lc.title,
           lc.scheduled_at,
           lc.status,
           ob.name AS other_batch,
           ou.name AS other_teacher,
           (lc.batch_id = p.batch_id) AS same_batch,
           (lc.instructor_id = p.teacher_id) AS same_teacher,
           (p.room_code IS NOT NULL AND lc.room_code = p.room_code) AS same_room
      FROM proposed p
      JOIN live_classes lc
        ON lc.tenant_id = $2
       AND lc.status IN ('scheduled', 'live')
       AND lc.scheduled_at <  p.starts_at + (p.duration_minutes * INTERVAL '1 minute')
       AND lc.scheduled_at + (lc.duration * INTERVAL '1 minute') > p.starts_at
       AND (
             lc.batch_id = p.batch_id
          OR (p.teacher_id IS NOT NULL AND lc.instructor_id = p.teacher_id)
          OR (p.room_code IS NOT NULL AND lc.room_code = p.room_code)
           )
       AND NOT (lc.slot_id IS NOT NULL AND lc.slot_id = p.slot_id AND lc.scheduled_at = p.starts_at)
      JOIN batches ob ON ob.id = lc.batch_id
      LEFT JOIN users ou ON ou.id = lc.instructor_id
     ORDER BY p.starts_at ASC
     LIMIT 100
    `,
    [batchId, tenantId, from, to]
  );

  return r.rows.map((row) => ({
    slot_id: Number(row.slot_id),
    starts_at: row.starts_at,
    class_id: row.class_id,
    with_title: row.title,
    with_batch: row.other_batch,
    with_teacher: row.other_teacher,
    reasons: [
      row.same_teacher ? 'same teacher' : null,
      row.same_batch ? 'same cohort' : null,
      row.same_room ? 'same room' : null,
    ].filter(Boolean),
  }));
}

// ── GET /batches/:id/schedule ────────────────────────────────────────────────
exports.getSchedule = async (req, res) => {
  try {
    const batchId = toInt(req.params.id, null);
    const tenantId = tenantIdOf(req.user);
    if (!batchId) return res.status(400).json({ error: 'Invalid batch id' });

    const batch = await loadBatch(batchId, tenantId);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });

    const slots = await pool.query(
      `SELECT s.*, u.name AS teacher_name
         FROM batch_schedule_slots s
         LEFT JOIN users u ON u.id = s.teacher_id
        WHERE s.batch_id = $1 AND s.tenant_id = $2
        ORDER BY s.day_of_week ASC, s.start_time ASC`,
      [batchId, tenantId]
    );

    // How far the materialised schedule reaches, so the UI can warn before it
    // runs dry. Only generated sessions count — hand-made ones say nothing about
    // the pattern's horizon.
    const horizon = await pool.query(
      `SELECT MAX(scheduled_at) AS last_generated
         FROM live_classes
        WHERE batch_id = $1 AND slot_id IS NOT NULL AND scheduled_at > NOW()`,
      [batchId]
    );

    const teachers = await pool.query(
      `SELECT bt.teacher_id, u.name
         FROM batch_teachers bt
         JOIN users u ON u.id = bt.teacher_id
        WHERE bt.batch_id = $1 AND bt.tenant_id = $2
        ORDER BY u.name ASC`,
      [batchId, tenantId]
    );

    res.json({
      slots: slots.rows,
      teachers: teachers.rows,
      batch: {
        id: batch.id,
        name: batch.name,
        start_date: batch.start_date,
        end_date: batch.end_date,
      },
      last_generated_at: horizon.rows[0] ? horizon.rows[0].last_generated : null,
      today: todayIST(),
    });
  } catch (error) {
    console.error('Get schedule error:', error);
    res.status(500).json({ error: 'Could not load the timetable' });
  }
};

// ── PUT /batches/:id/schedule ────────────────────────────────────────────────
exports.saveSchedule = async (req, res) => {
  const client = await pool.connect();
  try {
    const batchId = toInt(req.params.id, null);
    const tenantId = tenantIdOf(req.user);
    if (!batchId) return res.status(400).json({ error: 'Invalid batch id' });

    const batch = await loadBatch(batchId, tenantId);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });

    const parsed = parseSlots(req.body && req.body.slots);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const incoming = parsed.slots;

    // Slots are written as a set: anything the client omitted is deactivated,
    // not deleted, so the sessions it already produced keep a readable parent.
    await client.query('BEGIN');

    const keepIds = incoming.filter((s) => s.id).map((s) => s.id);
    await client.query(
      `UPDATE batch_schedule_slots
          SET is_active = FALSE, updated_at = NOW()
        WHERE batch_id = $1 AND tenant_id = $2
          AND ($3::int[] IS NULL OR NOT (id = ANY($3::int[])))`,
      [batchId, tenantId, keepIds.length ? keepIds : null]
    );

    const saved = [];
    for (const slot of incoming) {
      if (slot.id) {
        const upd = await client.query(
          `UPDATE batch_schedule_slots
              SET teacher_id = $1, day_of_week = $2, start_time = $3,
                  duration_minutes = $4, room_code = $5, effective_from = $6,
                  effective_to = $7, is_active = $8, updated_at = NOW()
            WHERE id = $9 AND batch_id = $10 AND tenant_id = $11
            RETURNING *`,
          [
            slot.teacher_id, slot.day_of_week, slot.start_time, slot.duration_minutes,
            slot.room_code, slot.effective_from, slot.effective_to, slot.is_active,
            slot.id, batchId, tenantId,
          ]
        );
        if (upd.rows.length) { saved.push(upd.rows[0]); continue; }
        // Fall through to insert when the id no longer belongs to this batch.
      }

      const ins = await client.query(
        `INSERT INTO batch_schedule_slots
           (tenant_id, batch_id, teacher_id, day_of_week, start_time,
            duration_minutes, room_code, effective_from, effective_to, is_active, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (batch_id, day_of_week, start_time, effective_from)
         DO UPDATE SET teacher_id = EXCLUDED.teacher_id,
                       duration_minutes = EXCLUDED.duration_minutes,
                       room_code = EXCLUDED.room_code,
                       effective_to = EXCLUDED.effective_to,
                       is_active = EXCLUDED.is_active,
                       updated_at = NOW()
         RETURNING *`,
        [
          tenantId, batchId, slot.teacher_id, slot.day_of_week, slot.start_time,
          slot.duration_minutes, slot.room_code, slot.effective_from, slot.effective_to,
          slot.is_active, req.user.id,
        ]
      );
      saved.push(ins.rows[0]);
    }

    await client.query('COMMIT');

    const from = todayIST();
    const to = addDays(from, 56);
    const conflicts = await findClashes(tenantId, batchId, from, to);

    res.json({
      message: 'Timetable saved',
      slots: saved,
      conflicts,
      note: conflicts.length
        ? 'Saved. This pattern conflicts with existing sessions — see conflicts.'
        : 'Saved. No conflicts in the next 8 weeks.',
    });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    console.error('Save schedule error:', error);
    res.status(500).json({ error: 'Could not save the timetable' });
  } finally {
    client.release();
  }
};

// ── POST /batches/:id/schedule/generate ──────────────────────────────────────
exports.generateSessions = async (req, res) => {
  const client = await pool.connect();
  try {
    const batchId = toInt(req.params.id, null);
    const tenantId = tenantIdOf(req.user);
    if (!batchId) return res.status(400).json({ error: 'Invalid batch id' });

    const batch = await loadBatch(batchId, tenantId);
    if (!batch) return res.status(404).json({ error: 'Batch not found' });

    const weeks = Math.min(Math.max(toInt(req.body && req.body.weeks, 8) || 8, 1), MAX_WEEKS);
    const replaceFuture = !!(req.body && req.body.replace_future);

    const from = todayIST();
    const horizon = addDays(from, weeks * 7);
    const to = batch.end_date && String(batch.end_date).slice(0, 10) < horizon
      ? String(batch.end_date).slice(0, 10)
      : horizon;

    if (to < from) {
      return res.status(400).json({ error: 'This cohort has already ended, so there is nothing to generate.' });
    }

    const active = await pool.query(
      `SELECT COUNT(*)::int AS n FROM batch_schedule_slots
        WHERE batch_id = $1 AND tenant_id = $2 AND is_active`,
      [batchId, tenantId]
    );
    if (active.rows[0].n === 0) {
      return res.status(400).json({ error: 'Add at least one weekly slot before generating sessions.' });
    }

    const fallbackTeacher = await resolveTeachers(batchId, tenantId);
    const unassigned = await pool.query(
      `SELECT COUNT(*)::int AS n FROM batch_schedule_slots
        WHERE batch_id = $1 AND tenant_id = $2 AND is_active AND teacher_id IS NULL`,
      [batchId, tenantId]
    );
    if (!fallbackTeacher && unassigned.rows[0].n > 0) {
      return res.status(400).json({
        error: 'This cohort has no teacher. Assign a teacher to the cohort, or pick one on the slot, before generating.',
      });
    }

    const conflicts = await findClashes(tenantId, batchId, from, to);

    await client.query('BEGIN');

    let replaced = 0;
    if (replaceFuture) {
      // Only untouched future sessions this generator owns. A session with any
      // participant row, a live/completed status, or a manual edit is not ours
      // to remove.
      const del = await client.query(
        `DELETE FROM live_classes lc
          WHERE lc.batch_id = $1
            AND lc.tenant_id = $2
            AND lc.slot_id IS NOT NULL
            AND lc.status = 'scheduled'
            AND lc.scheduled_at > NOW()
            AND NOT EXISTS (SELECT 1 FROM class_participants cp WHERE cp.class_id = lc.id)
            AND NOT EXISTS (
              SELECT 1 FROM batch_schedule_slots s
               WHERE s.id = lc.slot_id
                 AND s.is_active
                 AND EXTRACT(DOW FROM (lc.scheduled_at AT TIME ZONE 'Asia/Kolkata')) = s.day_of_week
                 AND TO_CHAR(lc.scheduled_at AT TIME ZONE 'Asia/Kolkata', 'HH24:MI') = TO_CHAR(s.start_time, 'HH24:MI')
            )
          RETURNING lc.id`,
        [batchId, tenantId]
      );
      replaced = del.rows.length;
    }

    const batchTotalClasses = parseInt(batch.total_classes, 10) || 0;
    let remainingSlotsLimit = null;
    if (!batch.is_demo_batch && batchTotalClasses > 0) {
      const existingCountRes = await client.query(
        `SELECT COUNT(*)::int AS cnt
           FROM live_classes
          WHERE batch_id = $1 AND tenant_id = $2 AND status <> 'cancelled'`,
        [batchId, tenantId]
      );
      remainingSlotsLimit = Math.max(0, batchTotalClasses - (existingCountRes.rows[0]?.cnt || 0));
    }

    const created = remainingSlotsLimit === 0
      ? { rows: [] }
      : await client.query(
      `
      INSERT INTO live_classes
        (batch_id, course_id, tenant_id, title, instructor_id, scheduled_at,
         duration, slot_id, room_code)
      SELECT b.id,
             b.course_id,
             b.tenant_id,
             b.name,
             COALESCE(s.teacher_id, $5::int),
             (d.day::timestamp + s.start_time) AT TIME ZONE 'Asia/Kolkata',
             s.duration_minutes,
             s.id,
             s.room_code
        FROM batch_schedule_slots s
        JOIN batches b ON b.id = s.batch_id AND b.tenant_id = s.tenant_id
        CROSS JOIN LATERAL generate_series($3::date, $4::date, interval '1 day') AS d(day)
       WHERE s.batch_id = $1
         AND s.tenant_id = $2
         AND s.is_active
         AND EXTRACT(DOW FROM d.day) = s.day_of_week
         AND d.day::date >= GREATEST(s.effective_from, $3::date)
         AND d.day::date <= LEAST(COALESCE(s.effective_to, $4::date), $4::date)
         AND b.deleted_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM live_classes lc0
            WHERE lc0.slot_id = s.id
              AND lc0.scheduled_at = (d.day::timestamp + s.start_time) AT TIME ZONE 'Asia/Kolkata'
         )
       ORDER BY d.day ASC, s.start_time ASC
       ${remainingSlotsLimit !== null ? `LIMIT ${remainingSlotsLimit}` : ''}
      ON CONFLICT (slot_id, scheduled_at) WHERE slot_id IS NOT NULL DO NOTHING
      RETURNING id
      `,
      [batchId, tenantId, from, to, fallbackTeacher]
    );

    await client.query('COMMIT');

    const last = await pool.query(
      `SELECT MAX(scheduled_at) AS last_generated
         FROM live_classes
        WHERE batch_id = $1 AND slot_id IS NOT NULL AND scheduled_at > NOW()`,
      [batchId]
    );

    console.log(`[SCHEDULE] batch ${batchId}: generated ${created.rows.length} session(s) for ${from}..${to}, replaced ${replaced}`);

    res.json({
      message: created.rows.length
        ? `Added ${created.rows.length} session(s).`
        : 'Every session in this window already exists.',
      created: created.rows.length,
      replaced,
      window: { from, to },
      conflicts,
      last_generated_at: last.rows[0] ? last.rows[0].last_generated : null,
    });
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* already rolled back */ }
    console.error('Generate sessions error:', error);
    res.status(500).json({ error: 'Could not generate sessions' });
  } finally {
    client.release();
  }
};
