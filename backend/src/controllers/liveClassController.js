const pool = require('../config/database');
const { tenantIdOf } = require('../middleware/scope');
const { fromISTString, formatIST, isUpcoming, isPast, toUTCFromIST } = require('../utils/timezone');
const { notifyBatchStudents } = require('../utils/notifications');
const { notifyBatch } = require('../services/notificationService');
const { getIo } = require('../utils/socketInstance');
const cache = require('../utils/cache');

// Shared IST parser (utils/timezone.js). The local copy appended ":00" even
// when the input already had seconds, producing an invalid date.
exports.toUTCFromIST = toUTCFromIST;

/**
 * Get the count of completed classes for a batch that met the minimum duration.
 * This is used to initialize used_units for new students.
 * 
 * @param {number} batchId 
 * @param {Object} [client] - Optional database client for transaction
 * @returns {Promise<number>}
 */
async function getCompletedClassesCount(batchId, client = pool) {
  const result = await client.query(`
    SELECT COUNT(*) 
    FROM live_classes lc
    JOIN batches b ON lc.batch_id = b.id
    WHERE lc.batch_id = $1 
      AND lc.status = 'completed'
      AND (
        b.min_class_duration_minutes IS NULL 
        OR b.min_class_duration_minutes = 0
        OR COALESCE(lc.actual_duration_minutes, EXTRACT(EPOCH FROM (COALESCE(lc.ended_at, lc.scheduled_at + (lc.duration * INTERVAL '1 minute')) - COALESCE(lc.started_at, lc.scheduled_at))) / 60) >= b.min_class_duration_minutes
      )
  `, [batchId]);
  return parseInt(result.rows[0].count);
}
exports.getCompletedClassesCount = getCompletedClassesCount;

/**
 * Auto-expire stale classes:
 * 1. Any LIVE class where the teacher has been absent for more than 15 minutes.
 * 2. Any LIVE class where scheduled end time + 2 hours grace has passed.
 * 3. Any SCHEDULED class where scheduled start time + 24 hours has passed (never started).
 */
async function autoExpireClasses() {
  try {
    const expired = await pool.query(`
      UPDATE live_classes
      SET status = 'completed',
          ended_at = CASE WHEN ended_at IS NULL THEN NOW() ELSE ended_at END,
          actual_duration_minutes = CASE
            WHEN started_at IS NOT NULL AND ended_at IS NULL
            THEN EXTRACT(EPOCH FROM (NOW() - started_at)) / 60
            ELSE actual_duration_minutes
          END
      WHERE status IN ('live', 'scheduled')
        AND (
          -- Rule 1: Live class where the teacher has been absent for 15m (Task 29C)
          -- Modified: teacher_last_seen_at check only triggers if teacher was ever there.
          -- Extra guard: never fire inside the scheduled window. teacher_last_seen_at is
          -- only written by participant_joined (once) and the client heartbeat, so a long
          -- lecture with no re-join event would otherwise be force-completed 15 minutes
          -- into a 60-minute class and the room killed mid-teaching.
          (status = 'live' AND teacher_last_seen_at IS NOT NULL AND teacher_last_seen_at < NOW() - INTERVAL '15 minutes'
            AND (scheduled_at + (duration * INTERVAL '1 minute')) < NOW())
          OR
          -- Rule 1.0b: Live class where teacher explicitly left the room via webhook and did not return within 15m
          (status = 'live' AND teacher_left_at IS NOT NULL AND teacher_left_at < NOW() - INTERVAL '15 minutes'
            AND (teacher_last_seen_at IS NULL OR teacher_last_seen_at < teacher_left_at))
          OR
          -- Rule 1.1: Live class where teacher NEVER joined within 15m of start
          (status = 'live' AND teacher_joined_at IS NULL AND started_at < NOW() - INTERVAL '15 minutes')
          OR
          -- Rule 2: Live class where scheduled end time + 15 minutes grace has
          -- passed — UNLESS the teacher is demonstrably still teaching. The
          -- heartbeat refreshes teacher_last_seen_at while the classroom tab is
          -- open, so a legitimately long lecture is not killed mid-sentence
          -- (docs/upgrade/04 F2). Once the teacher is gone the heartbeat stops,
          -- the signal goes stale, and this fires 15 minutes later as before.
          (status = 'live' AND (scheduled_at + (duration * INTERVAL '1 minute')) < NOW() - INTERVAL '15 minutes'
            AND (teacher_last_seen_at IS NULL OR teacher_last_seen_at < NOW() - INTERVAL '15 minutes'))
          OR
          -- Rule 3: Scheduled class that never started and is now 24 hours past its START time
          (status = 'scheduled' AND scheduled_at < NOW() - INTERVAL '24 hours')
          OR
          -- Rule 4: Overlapping live classes (keep only the most recently started one per batch)
          (status = 'live' AND id IN (
             SELECT id FROM (
               SELECT id, ROW_NUMBER() OVER (PARTITION BY batch_id ORDER BY started_at DESC NULLS LAST, id DESC) as rank
               FROM live_classes WHERE status = 'live'
             ) t WHERE rank > 1
          ))
          OR
          -- Rule 5: A newer class is scheduled and its time has arrived (within 1 min)
          (status = 'live' AND EXISTS (
             SELECT 1 FROM live_classes lc2
             WHERE lc2.batch_id = live_classes.batch_id
               AND (lc2.status = 'live' OR lc2.status = 'scheduled')
               AND (lc2.scheduled_at <= NOW() + INTERVAL '1 minute' OR lc2.started_at IS NOT NULL)
               AND lc2.id > live_classes.id
          ))
        )
      RETURNING id, batch_id
    `);

    if (expired.rows.length > 0) {
      console.log(`🏁 autoExpireClasses: marked ${expired.rows.length} class(es) as completed: [${expired.rows.map(r => r.id).join(', ')}]`);
    } else {
      console.log('🏁 autoExpireClasses: no classes to expire');
    }

    // Await each deduction sequentially — fire-and-forget hides failures silently
    const { processClassCompletion } = require('./classUnitController');
    for (const cls of expired.rows) {
      // This cron is the path a class ends WITHOUT a teacher pressing "end", so
      // it is also where a recorder slot would leak if nobody freed it. Release
      // before the (slow) completion work so a crash mid-loop cannot strand the
      // scarcest resource on the box; mediaAdmission.release is idempotent and
      // reapExpired() is the backstop if this call itself fails.
      try {
        const media = require('../services/mediaAdmission');
        const freed = await media.release(cls.id, { reason: 'auto_expired' });
        if (freed && freed.freedSlots) {
          console.log(`[MEDIA] auto-expire released ${freed.freedSlots} recorder slot(s) from class ${cls.id}`);
        }
      } catch (err) {
        console.error(`[MEDIA] auto-expire release(${cls.id}) failed: ${err.message}`);
      }

      if (cls.batch_id) {
        console.log(`[AUTO-PURGE] Triggering completion logic for class ${cls.id}`);
        try {
          await processClassCompletion(cls.id, false);
        } catch (err) {
          console.error(`❌ Auto-purge failed for class ${cls.id}:`, err.message);
        }
      }
    }
  } catch (err) {
    console.warn('autoExpireClasses error:', err.message);
  }
}
exports.autoExpireClasses = autoExpireClasses;

/**
 * Heartbeat for teacher presence tracking (Task 29B/C)
 */
exports.heartbeat = async (req, res) => {
  try {
    const { id } = req.params;

    // Load the class so the teacher-presence check below knows who the
    // instructor is. The tenant guard (R-27) stops a caller who knows another
    // institute's class id from keeping its presence stamp and recorder lease
    // warm — a class id alone is not a capability.
    const classRow = await pool.query(
      'SELECT id, instructor_id, tenant_id, status FROM live_classes WHERE id = $1 AND tenant_id = $2',
      [id, tenantIdOf(req.user)]
    );
    if (classRow.rows.length === 0) {
      return res.status(404).json({ error: 'Class not found' });
    }
    const liveClassRow = classRow.rows[0];

    // The heartbeat only refreshes the presence stamp while the teacher is
    // ACTUALLY in the room.
    //
    // The stamp used to be refreshed by the page's heartbeat alone, so it kept
    // saying "the teacher is here" for as long as the TAB was open — even after
    // the teacher closed plugNmeet's own toolbar and left the room. The 15-minute
    // absence rule could then never fire, and a class whose teacher had walked
    // away stayed "live" with the recording still running and students in a
    // room with nobody in it.
    //
    // plugNmeet's participant_left webhook is the authoritative signal, and it
    // is what clears the stamp — so the heartbeat must not immediately put it
    // back. A participation row with left_at set means the teacher has left.
    const isTeacher = String(liveClassRow.instructor_id || '') === String(req.user.id);
    if (isTeacher) {
      const presence = await pool.query(
        `SELECT 1 FROM class_participants
          WHERE class_id = $1 AND user_id = $2 AND left_at IS NOT NULL
          LIMIT 1`,
        [id, req.user.id]
      );
      if (presence.rows.length > 0) {
        // The teacher has left the room. Keep the recorder lease alive (the
        // class may still be running for the students) but do NOT claim the
        // teacher is present.
        try {
          await require('../services/mediaAdmission').touch(id);
        } catch (err) {
          console.warn(`[MEDIA] heartbeat touch(${id}) failed: ${err.message}`);
        }
        return res.json({ ok: true, teacher_present: false });
      }
    }

    // Presence stamp: only the INSTRUCTOR of a LIVE class refreshes it. The
    // old `OR admin` arm let any tenant admin keep teacher_last_seen_at warm
    // for any class without being in the room — which delayed the absence rule
    // indefinitely — and stamping completed classes was equally pointless
    // (docs/upgrade/04 F13).
    const isAdminRole = req.user.role === 'admin' || req.user.role === 'sub_admin';
    if (!isTeacher && !isAdminRole) {
      return res.status(404).json({ error: 'Class not found or unauthorized' });
    }
    let teacherPresent = false;
    if (isTeacher && liveClassRow.status === 'live') {
      const result = await pool.query(
        'UPDATE live_classes SET teacher_last_seen_at = NOW() WHERE id = $1 AND instructor_id = $2 AND status = $3 RETURNING id',
        [id, req.user.id, 'live']
      );
      teacherPresent = result.rows.length > 0;
    }

    // The heartbeat doubles as the admission lease renewal: while a moderator
    // is demonstrably in the room, the booking's expires_at keeps moving, so
    // reapExpired() cannot cut a long class's recorder slot mid-lecture. Any
    // authorized heartbeat renews — an admin babysitting a class whose
    // teacher's tab crashed must not lose the recording — but a COMPLETED
    // class renews nothing (the slot was already released at completion).
    if (liveClassRow.status !== 'completed') {
      try {
        await require('../services/mediaAdmission').touch(id);
      } catch (err) {
        console.warn(`[MEDIA] heartbeat touch(${id}) failed: ${err.message}`);
      }
    }
    res.json({ ok: true, teacher_present: teacherPresent });
  } catch (error) {
    console.error('Heartbeat error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// LIVE POLLS (Phase 8 #5)
// ============================================

/** Longest question / option the meeting client renders without wrapping badly. */
const POLL_MAX_QUESTION = 500;
const POLL_MAX_OPTION = 200;
const POLL_MAX_OPTIONS = 6;

/**
 * Validate a poll body at the boundary. Returns { error } for a bad request or
 * { poll } for a normalized one, so the handler has a single branch each way.
 */
function parsePollBody(body) {
  const question = String((body && body.question) || '').trim();
  if (!question) return { error: 'The poll needs a question.' };
  if (question.length > POLL_MAX_QUESTION) {
    return { error: `The question is too long (max ${POLL_MAX_QUESTION} characters).` };
  }

  const options = (Array.isArray(body && body.options) ? body.options : [])
    .map((o) => String(o == null ? '' : o).trim())
    .filter(Boolean);
  if (options.length < 2) return { error: 'A poll needs at least two options.' };
  if (options.length > POLL_MAX_OPTIONS) {
    return { error: `A poll can have at most ${POLL_MAX_OPTIONS} options.` };
  }
  for (const o of options) {
    if (o.length > POLL_MAX_OPTION) {
      return { error: `Each option is limited to ${POLL_MAX_OPTION} characters.` };
    }
  }

  // plugNmeet rejects a duration above 3600s itself; clamping here keeps the
  // error message ours rather than the meeting server's.
  let duration = Number(body && body.duration) || 0;
  if (!Number.isFinite(duration) || duration < 0) duration = 0;
  duration = Math.min(Math.floor(duration), 3600);

  return {
    poll: {
      question,
      options,
      duration,
      isAnonymous: !!(body && body.isAnonymous),
      isMultiple: !!(body && body.isMultiple),
      isQuiz: !!(body && body.isQuiz),
      correctIndexes: Array.isArray(body && body.correctIndexes)
        ? body.correctIndexes.map(Number).filter(Number.isInteger)
        : [],
    },
  };
}

/**
 * Push a poll into the class's live room.
 *
 * Authorization is the same ownership rule as ending the class or taking
 * attendance: the instructor of THIS class, or an admin in the tenant. The
 * meeting server has the last word — it only accepts a poll for a room that is
 * currently active, and that answer is passed straight through so the teacher
 * sees "the class has not started yet" instead of a generic failure.
 */
exports.createClassPoll = async (req, res) => {
  try {
    const classId = Number(req.params.id);
    if (!Number.isInteger(classId)) return res.status(400).json({ error: 'Invalid class id' });

    const parsed = parsePollBody(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });

    const clsRes = await pool.query(
      'SELECT id, tenant_id, instructor_id, status FROM live_classes WHERE id = $1',
      [classId]
    );
    if (clsRes.rows.length === 0) return res.status(404).json({ error: 'Class not found' });
    const liveClass = clsRes.rows[0];
    if (Number(liveClass.tenant_id) !== tenantIdOf(req.user)) {
      return res.status(404).json({ error: 'Class not found' });
    }

    const isAdmin = req.user.role === 'admin' || req.user.role === 'sub_admin';
    const isInstructor = Number(liveClass.instructor_id) === Number(req.user.id);
    if (!isAdmin && !isInstructor) {
      return res.status(403).json({ error: 'Only the class instructor can push a poll' });
    }

    const provider = require('../services/meetingProvider').getProvider();
    const active = await provider.isRoomActive(classId);
    if (!active) {
      return res.status(409).json({
        error: 'This class is not in a live session yet, so there is nobody to poll.',
        code: 'ROOM_NOT_ACTIVE',
      });
    }

    const result = await provider.createPoll(classId, { ...parsed.poll, userId: req.user.id });
    if (!result.ok) {
      return res.status(502).json({ error: result.msg || 'The meeting server refused the poll.' });
    }
    res.status(201).json({ poll_id: result.pollId });
  } catch (error) {
    console.error('Create class poll error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * Deduct 1 class credit from every active, non-demo student in a batch
 * when a class is completed.
 *
 * Rules:
 *  - Students with status = 'active' are processed (regardless of access_status).
 *    access_status = 'locked' means they already hit zero — we still record the
 *    consumption event so history is accurate, but we don't go below 0.
 *  - Demo users (is_demo = true) are never deducted.
 *  - Idempotent: INSERT ... ON CONFLICT DO NOTHING prevents double-deduction.
 *  - After deduction, if remaining_units reaches 0, access_status is set to 'locked'.
 *
 * @param {number} classId
 * @param {number} batchId
 */
/**
 * @param {Object}  [options]
 * @param {boolean} [options.manualEnd] the teacher pressed "End class". The
 *   minimum-duration guard exists so that a class abandoned by a dropped
 *   connection is not charged, but a teacher who deliberately ends the session
 *   has decided the class happened. Without this flag the outer check forced
 *   the call and the inner guard silently vetoed it, so a teacher could end
 *   every class after a minute and nobody was ever charged.
 */
async function consumeUnitsForClass(classId, batchId, externalClient = null, options = {}) {
  const manualEnd = options.manualEnd === true;
  console.log(`🚨 consumeUnitsForClass START — class ${classId}, batch ${batchId}`);

  const client = externalClient || await pool.connect();
  const isExternal = !!externalClient;
  const notifyStudentIds = [];

  try {
    if (!isExternal) {
      await client.query('BEGIN');
    }

    // 1. Lock the live_class row using SELECT FOR UPDATE to serialize parallel consumption requests
    const classLockRes = await client.query(
      `SELECT id, status, is_backlog, started_at, teacher_joined_at, teacher_last_seen_at, actual_duration_minutes, scheduled_at, duration
       FROM live_classes WHERE id = $1 FOR UPDATE`,
      [classId]
    );
    if (classLockRes.rows.length === 0) {
      console.log(`⏭  consumeUnitsForClass SKIPPED — class ${classId} not found`);
      if (!isExternal) await client.query('COMMIT');
      return;
    }

    const liveClass = classLockRes.rows[0];

    // Guard: Class was NEVER started by teacher — do NOT deduct credits
    if (!liveClass.started_at && !liveClass.teacher_joined_at) {
      console.log(`⏭  consumeUnitsForClass SKIPPED — class ${classId} was never started (started_at is NULL)`);
      if (!isExternal) await client.query('COMMIT');
      return;
    }

    // 2. Lock the batch details using FOR SHARE to ensure price/demo configurations don't change
    const batchCheck = await client.query(
      'SELECT is_demo_batch, min_class_duration_minutes FROM batches WHERE id = $1 FOR SHARE',
      [batchId]
    );
    if (batchCheck.rows[0]?.is_demo_batch) {
      console.log(`⏭  consumeUnitsForClass SKIPPED — batch ${batchId} is a demo batch, no unit deduction`);
      if (!isExternal) await client.query('COMMIT');
      return;
    }

    // 3. Backlog class guard
    if (liveClass.is_backlog) {
      console.log(`⏭  consumeUnitsForClass SKIPPED — class ${classId} is a backlog class, no unit deduction`);
      if (!isExternal) await client.query('COMMIT');
      return;
    }

    // 4. Minimum duration threshold check
    const minDuration = parseInt(batchCheck.rows[0]?.min_class_duration_minutes || 0, 10);
    if (minDuration > 0) {
      const classCheck = await client.query(
        `SELECT actual_duration_minutes, started_at, ended_at,
                EXTRACT(EPOCH FROM (COALESCE(ended_at, NOW()) - COALESCE(started_at, scheduled_at))) / 60 AS computed_minutes
         FROM live_classes WHERE id = $1`,
        [classId]
      );
      if (classCheck.rows.length > 0) {
        const cls = classCheck.rows[0];
        const actualMinutes = parseFloat(cls.actual_duration_minutes || cls.computed_minutes || 0);
        if (actualMinutes < minDuration && !manualEnd) {
          console.log(`⏭  consumeUnitsForClass SKIPPED — class ${classId} ran ${actualMinutes.toFixed(1)} min, threshold is ${minDuration} min`);
          if (!isExternal) await client.query('COMMIT');
          return;
        }
        if (actualMinutes < minDuration && manualEnd) {
          console.log(`✅ Duration check overridden — class ${classId} ran ${actualMinutes.toFixed(1)} min (threshold ${minDuration} min) but the teacher ended it manually`);
        }
        console.log(`✅ Duration check passed — class ${classId} ran ${actualMinutes.toFixed(1)} min (threshold: ${minDuration} min)`);
      }
    }

    // 5. Deduct one unit from every active, non-demo student in the batch.
    //
    // This used to be a per-student INSERT + UPDATE under a FOR UPDATE lock on
    // the whole roster: 150 students meant 300 sequential round-trips held open
    // for the entire completion, blocking payments for the length of the
    // teacher's "End class" request. It is now two set-based statements.
    //
    // Idempotency comes from the insert: ON CONFLICT ... DO NOTHING RETURNING
    // yields a row ONLY for students this transaction actually claimed, so a
    // repeated or concurrent completion updates nothing.
    const claimed = await client.query(
      `INSERT INTO class_unit_consumption (batch_student_id, live_class_id, tenant_id, units_consumed, notes)
       SELECT bs.id, $2, bs.tenant_id, 1, 'auto-deducted on class completion'
         FROM batch_students bs
         JOIN users u ON bs.student_id = u.id
        WHERE bs.batch_id = $1
          AND bs.status = 'active'
          AND (u.is_demo IS NULL OR u.is_demo = false)
       ON CONFLICT (batch_student_id, live_class_id) DO NOTHING
       RETURNING batch_student_id`,
      [batchId, classId]
    );

    const claimedIds = claimed.rows.map((r) => r.batch_student_id);
    let deducted = 0;
    let skipped = 0;

    if (claimedIds.length > 0) {
      // remaining floors at 0 (an overrun shows as used > granted, never as a
      // negative on screen) but the LOCK compares the true balance, so a 0.5
      // credit still locks.
      const updated = await client.query(
        `UPDATE batch_students bs
            SET remaining_units = GREATEST(0, COALESCE(bs.remaining_units, 0) - 1),
                used_units      = COALESCE(bs.used_units, 0) + 1,
                access_status   = CASE
                  WHEN (COALESCE(bs.remaining_units, 0) - 1) < 1.0 THEN 'locked'
                  ELSE 'active'
                END,
                updated_at = NOW()
          WHERE bs.id = ANY($1::int[])
          RETURNING bs.student_id`,
        [claimedIds]
      );
      deducted = updated.rows.length;
      for (const row of updated.rows) notifyStudentIds.push(row.student_id);
    }

    if (!isExternal) {
      await client.query('COMMIT');
    }
    console.log(`✅ consumeUnitsForClass DONE — class ${classId} batch ${batchId}: ${deducted} deducted, ${skipped} skipped`);
  } catch (err) {
    if (!isExternal) {
      await client.query('ROLLBACK').catch(() => {});
    }
    console.error(`❌ consumeUnitsForClass FAILED — class ${classId} batch ${batchId}:`, err.message);
    throw err;
  } finally {
    if (!isExternal) {
      client.release();
    }
  }

  // ── Emit real-time socket event to each affected student ──────────────────
  // This fires AFTER the transaction commits so the DB is consistent before
  // the frontend re-fetches. Students listening on their user room will
  // immediately call fetchBatches() to show the updated remaining_units.
  const io = getIo();
  if (io && notifyStudentIds.length > 0) {
    for (const studentId of notifyStudentIds) {
      io.to(`user-${studentId}`).emit('units-updated', {
        batch_id: batchId,
        class_id: classId,
      });
      console.log(`   📡 Emitted units-updated → user-${studentId}`);
      // Invalidate per-student caches so the next HTTP fetch is fresh
      cache.invalidate(`student-batches:${studentId}`);
      cache.invalidate(`my-classes:${studentId}`);
    }
  }
}
exports.consumeUnitsForClass = consumeUnitsForClass;

// Get all live classes
// Admin/sub_admin: sees all classes.
// Teacher: sees only classes in batches they are assigned to.
// Channel Partner: sees only classes in batches they are assigned to.
exports.getAllClasses = async (req, res) => {
  try {
    const { status, courseId, batchId } = req.query;
    const isTeacher = req.user.role === 'teacher';
    const isPartner = req.user.role === 'channel_partner';

    let query = `
      SELECT lc.*, c.title as course_title, c.thumbnail,
      b.name as batch_name, b.id as batch_id,
      u.name as instructor_name,
      (SELECT COUNT(*) FROM class_participants WHERE class_id = lc.id) as participant_count
      FROM live_classes lc
      LEFT JOIN batches b ON lc.batch_id = b.id
      LEFT JOIN courses c ON b.course_id = c.id
      LEFT JOIN users u ON lc.instructor_id = u.id
      WHERE 1=1
    `;
    const params = [];

    // Pushed first so the role branches below still self-number off
    // `params.length`. An admin-wide class list is the whole institute's list,
    // not the platform's.
    params.push(tenantIdOf(req.user));
    query += ` AND b.tenant_id = $${params.length}`;

    // Teachers only see classes in their assigned batches
    if (isTeacher) {
      params.push(req.user.id);
      query += ` AND EXISTS (
        SELECT 1 FROM batch_teachers bt
        WHERE bt.batch_id = lc.batch_id AND bt.teacher_id = $${params.length}
      )`;
    }

    // Channel Partners only see classes in their assigned batches
    if (isPartner) {
      params.push(req.user.id);
      query += ` AND EXISTS (
        SELECT 1 FROM channel_partner_batches cpb
        WHERE cpb.batch_id = lc.batch_id AND cpb.partner_id = $${params.length}
      )`;
    }

    // Students only see classes in batches they are enrolled in.
    //
    // The role narrowing below covered teachers and channel partners but not
    // students, so a student was handed every class in the institute — title,
    // description, batch name, instructor name and participant count — and
    // could enumerate the whole teaching staff and timetable.
    if (req.user.role === 'student' || req.user.is_demo) {
      params.push(req.user.id);
      query += ` AND EXISTS (
        SELECT 1 FROM batch_students bs
        WHERE bs.batch_id = lc.batch_id
          AND bs.student_id = $${params.length}
          AND bs.status IN ('active', 'completed')
      )`;
    }

    if (status) {
      params.push(status);
      query += ` AND lc.status = $${params.length}`;
    }

    if (courseId) {
      params.push(courseId);
      query += ` AND c.id = $${params.length}`;
    }

    if (batchId) {
      // For teachers, verify they are assigned to the requested batch before filtering
      if (isTeacher) {
        const assignCheck = await pool.query(
          'SELECT id FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2',
          [batchId, req.user.id]
        );
        if (assignCheck.rows.length === 0) {
          return res.status(403).json({ error: 'You are not assigned to this batch' });
        }
      }
      if (isPartner) {
        const cpCheck = await pool.query(
          'SELECT 1 FROM channel_partner_batches WHERE partner_id = $1 AND batch_id = $2',
          [req.user.id, batchId]
        );
        if (cpCheck.rows.length === 0) {
          return res.status(403).json({ error: 'Access denied. You are not assigned to this batch.' });
        }
      }
      params.push(batchId);
      query += ` AND lc.batch_id = $${params.length}`;
    }

    query += ' ORDER BY lc.scheduled_at ASC';

    const result = await pool.query(query, params);

    const classesWithIST = result.rows.map(cls => {
      const isClassUpcoming = isUpcoming(cls.scheduled_at);
      const isClassPast = isPast(cls.scheduled_at, cls.duration);
      return {
        ...cls,
        scheduled_at_ist: formatIST(cls.scheduled_at),
        is_upcoming: isClassUpcoming,
        is_past: isClassPast,
        display_category: isClassUpcoming ? 'upcoming' : (isClassPast ? 'past' : 'live'),
      };
    });

    res.json({ classes: classesWithIST });
  } catch (error) {
    console.error('Get classes error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get my enrolled classes (student - from batches)
exports.getMyClasses = async (req, res) => {
  try {
    // Fetch student's active or deactivated batches and their access status
    const studentBatches = await pool.query(
      `SELECT batch_id, access_status, status FROM batch_students WHERE student_id = $1 AND status IN ('active', 'deactivated', 'completed')`,
      [req.user.id]
    );

    const relevantBatchIds = studentBatches.rows
      .map(b => b.batch_id);

    if (relevantBatchIds.length === 0) {
      return res.json({ classes: [] });
    }

    // Serve from cache if available
    const cacheKey = `my-classes:${req.user.id}`;
    const hit = cache.get(cacheKey);
    if (hit) return res.json(hit);

    const result = await pool.query(
      `SELECT lc.*,
      b.name as batch_name, b.id as batch_id, b.is_demo_batch as batch_is_demo, b.end_date as batch_end_date,
      c.title as course_title, c.thumbnail, c.language,
      u.name as instructor_name,
      (SELECT COUNT(*) FROM class_participants WHERE class_id = lc.id) as participant_count,
      cp.joined_at as my_joined_at,
      bs.access_status as batch_access_status,
      bs.status as batch_status,
      -- legacy rows can still hold a negative balance; students never see one
      GREATEST(0, bs.remaining_units) as batch_remaining_units,
      bs.used_units as batch_used_units,
      bs.total_units as batch_total_units
      FROM live_classes lc
      JOIN batches b ON lc.batch_id = b.id
      JOIN courses c ON b.course_id = c.id
      LEFT JOIN users u ON lc.instructor_id = u.id
      JOIN batch_students bs ON b.id = bs.batch_id AND bs.student_id = $1 AND bs.status IN ('active', 'deactivated', 'completed')
      LEFT JOIN class_participants cp ON lc.id = cp.class_id AND cp.user_id = $1
      WHERE lc.batch_id = ANY($2)
        AND (lc.scheduled_at >= NOW() - INTERVAL '30 days'
          OR lc.status IN ('live', 'scheduled'))
        AND NOT (
          (bs.status = 'completed' OR b.end_date < NOW() OR (bs.total_units > 0 AND bs.used_units >= bs.total_units))
          AND (
            SELECT COUNT(*) 
            FROM class_recordings cr 
            JOIN live_classes lc2 ON cr.class_id = lc2.id 
            WHERE lc2.batch_id = b.id 
              AND cr.file_path IS NOT NULL 
              AND cr.is_accessible = true 
              AND cr.status != 'failed'
          ) = 0
        )
      ORDER BY
        CASE WHEN lc.status = 'live' THEN 0
             WHEN lc.status = 'scheduled' THEN 1
             ELSE 2 END,
        lc.scheduled_at ASC`,
      [req.user.id, relevantBatchIds]
    );
    
    console.log('Student classes query result:', result.rows.length, 'classes found for user', req.user.id);
    
    // Add IST formatted time and categorize as upcoming/past
    const classesWithIST = result.rows.map(cls => {
      const isClassUpcoming = isUpcoming(cls.scheduled_at);
      const isClassPast = isPast(cls.scheduled_at, cls.duration);
      
      return {
        ...cls,
        scheduled_at_ist: formatIST(cls.scheduled_at),
        is_upcoming: isClassUpcoming,
        is_past: isClassPast,
        display_category: isClassUpcoming ? 'upcoming' : (isClassPast ? 'past' : 'live')
      };
    });

    const payload = { classes: classesWithIST };
    // Cache for 30s — short TTL because class status can change (live → completed)
    cache.set(cacheKey, payload, 30);
    res.json(payload);
  } catch (error) {
    console.error('Get my classes error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get single class by ID
exports.getClassById = async (req, res) => {
  try {
    const { id } = req.params;
    
    const result = await pool.query(
      `SELECT lc.*, 
      b.name as batch_name, b.id as batch_id,
      c.title as course_title, c.thumbnail, c.language,
      u.name as instructor_name,
      (SELECT COUNT(*) FROM class_participants WHERE class_id = lc.id) as participant_count
      FROM live_classes lc
      LEFT JOIN batches b ON lc.batch_id = b.id
      LEFT JOIN courses c ON b.course_id = c.id
      LEFT JOIN users u ON lc.instructor_id = u.id
      WHERE lc.id = $1 AND lc.tenant_id = $2`,
      [id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Class not found' });
    }
    
    const cls = result.rows[0];
    const isClassUpcoming = isUpcoming(cls.scheduled_at);
    const isClassPast = isPast(cls.scheduled_at, cls.duration);
    
    const classWithIST = {
      ...cls,
      scheduled_at_ist: formatIST(cls.scheduled_at),
      is_upcoming: isClassUpcoming,
      is_past: isClassPast,
      display_category: isClassUpcoming ? 'upcoming' : (isClassPast ? 'past' : 'live')
    };
    
    res.json({ class: classWithIST });
  } catch (error) {
    console.error('Get class by ID error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get teacher classes (teacher only - from batches) - last 25 classes with duration
exports.getTeacherClasses = async (req, res) => {
  try {
    // Teacher presence and recording state are read from the database rather
    // than from in-process meeting state. The plugNmeet `participant_joined` /
    // `participant_left` webhooks maintain live_classes.teacher_last_seen_at and
    // teacher_joined_at, and the recording webhooks maintain class_recordings,
    // so those columns are the source of truth for the UI.
    const result = await pool.query(
      `SELECT lc.*,
      b.name as batch_name, b.id as batch_id,
      c.title as course_title, c.language, c.level,
      (SELECT COUNT(*) FROM class_participants WHERE class_id = lc.id) as participant_count,
      (SELECT cr.status FROM class_recordings cr
        WHERE cr.class_id = lc.id
        ORDER BY cr.created_at DESC LIMIT 1) as latest_recording_status
      FROM live_classes lc
      JOIN batches b ON lc.batch_id = b.id
      JOIN courses c ON b.course_id = c.id
      WHERE (lc.instructor_id = $1 OR lc.batch_id IN (SELECT batch_id FROM batch_teachers WHERE teacher_id = $1))
        AND lc.tenant_id = $2
        AND (
          lc.status IN ('scheduled', 'live')
          OR lc.scheduled_at >= NOW() - INTERVAL '30 days'
        )
      ORDER BY
        CASE WHEN lc.status IN ('scheduled', 'live') THEN 0 ELSE 1 END ASC,
        lc.scheduled_at ASC`,
      [req.user.id, tenantIdOf(req.user)]
    );
    
    // Add IST formatted time and categorize as upcoming/past
    const classesWithIST = result.rows.map(cls => {
      const isClassUpcoming = isUpcoming(cls.scheduled_at);
      const isClassPast = isPast(cls.scheduled_at, cls.duration);
      
      // Check if class is orphaned (live but teacher not in room)
      let isOrphaned = false;
      let graceRemainingSeconds = null;

      if (cls.status === 'live') {
        // A live class whose teacher has not been seen in the plugNmeet room for
        // over a minute is "orphaned": either their tab crashed, or the room
        // ended without the LMS being told. autoExpireClasses() closes these
        // after 15 minutes; this field drives the countdown in the teacher UI.
        const lastSeenTime = cls.teacher_last_seen_at
          ? new Date(cls.teacher_last_seen_at).getTime()
          : (cls.started_at ? new Date(cls.started_at).getTime() : 0);

        if (lastSeenTime > 0) {
          const diffMs = Date.now() - lastSeenTime;
          const fifteenMinMs = 15 * 60 * 1000;
          const oneMinMs = 60 * 1000;

          if (diffMs > oneMinMs) {
            isOrphaned = true;
            graceRemainingSeconds = Math.max(0, Math.ceil((fifteenMinMs - diffMs) / 1000));
          }
        }
      }

      const recStatus = cls.latest_recording_status || null;

      return {
        ...cls,
        latest_recording_status: recStatus,
        scheduled_at_ist: formatIST(cls.scheduled_at),
        is_upcoming: isClassUpcoming,
        is_past: isClassPast,
        display_category: isClassUpcoming ? 'upcoming' : (isClassPast ? 'past' : 'live'),
        is_orphaned: isOrphaned,
        grace_remaining_seconds: graceRemainingSeconds
      };
    });
    
    res.json({ classes: classesWithIST });
  } catch (error) {
    console.error('Get teacher classes error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get notifications for current user
exports.getNotifications = async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT * FROM notifications 
       WHERE user_id = $1 
       ORDER BY created_at DESC 
       LIMIT 50`,
      [req.user.id]
    );
    res.json({ notifications: result.rows });
  } catch (error) {
    console.error('Get notifications error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Mark a notification as read
exports.markNotificationRead = async (req, res) => {
  try {
    await pool.query(
      'UPDATE notifications SET is_read = TRUE WHERE id = $1 AND user_id = $2',
      [req.params.id, req.user.id]
    );
    res.json({ message: 'Notification marked as read' });
  } catch (error) {
    console.error('Mark notification read error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Mark all notifications as read
exports.markAllNotificationsRead = async (req, res) => {
  try {
    await pool.query(
      'UPDATE notifications SET is_read = TRUE WHERE user_id = $1',
      [req.user.id]
    );
    res.json({ message: 'All notifications marked as read' });
  } catch (error) {
    console.error('Mark all notifications read error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * Split a batch's roster into N groups for the room's pre-assigned breakout
 * list (Phase 8 #5).
 *
 * Round-robin over the roster ordered by name: the point of pre-assignment is
 * that groups are already filled when the moderator opens the breakout panel,
 * not that the split is clever. plugNmeet refuses a createRoom where a user
 * appears in two rooms (room_create.go), so each student is pushed exactly
 * once, and N is clamped to both the roster size and the room's own
 * allowed_number_rooms — an empty or oversized group would fail the class
 * start for everyone.
 *
 * The user ids are the `acadynex-user-*` identifiers the join token carries,
 * which is what the meeting client matches a participant against.
 *
 * Never throws: a class must start even if the roster query fails.
 *
 * @param {number|null} batchId
 * @param {number} requested group count the teacher asked for
 * @param {number} maxRooms the room will be created with
 * @returns {Promise<Array<{title: string, userIds: string[]}>>}
 */
async function buildBreakoutGroups(batchId, requested, maxRooms) {
  try {
    const { toUserId } = require('../services/plugnmeetAdapter');
    if (!batchId) return [];
    const wanted = Math.floor(Number(requested) || 0);
    if (wanted < 2) return [];

    const roster = await pool.query(
      `SELECT bs.student_id
         FROM batch_students bs
         JOIN users u ON u.id = bs.student_id
        WHERE bs.batch_id = $1
          AND bs.status = 'active'
        ORDER BY u.name, bs.student_id`,
      [batchId]
    );
    const students = roster.rows.map((r) => r.student_id);
    if (students.length < 2) return [];

    const count = Math.min(wanted, Number(maxRooms) || 6, students.length);
    if (count < 2) return [];

    const groups = Array.from({ length: count }, (_, i) => ({
      title: `Group ${i + 1}`,
      userIds: [],
    }));
    students.forEach((studentId, idx) => {
      groups[idx % count].userIds.push(toUserId(studentId));
    });
    return groups;
  } catch (err) {
    console.warn(`[BREAKOUT] could not pre-assign groups for batch ${batchId}: ${err.message}`);
    return [];
  }
}

// Join class — returns room info and access token
exports.joinClass = async (req, res) => {
  // These two flags are read by the catch block below, so they MUST be
  // declared OUTSIDE the try. `let` is block-scoped, and a declaration inside
  // the try body is not visible in the catch — so the cleanup path threw a
  // ReferenceError ("mediaReservationTaken is not defined") instead of
  // releasing the recorder slot, which is exactly what that path exists to do.
  // The slot was then stranded until its lease expired.
  let mediaReservationTaken = false;
  let classMarkedLive = false;

  try {
    const { id } = req.params;

    // Check if class exists
    const classResult = await pool.query(
      `SELECT lc.*, b.id as batch_id, b.name as batch_name, b.is_demo_batch, c.language 
       FROM live_classes lc 
       LEFT JOIN batches b ON lc.batch_id = b.id 
       LEFT JOIN courses c ON b.course_id = c.id 
       WHERE lc.id = $1 AND lc.tenant_id = $2`,
      [id, tenantIdOf(req.user)]
    );

    if (classResult.rows.length === 0) {
      return res.status(404).json({ error: 'Class not found' });
    }

    const liveClass = classResult.rows[0];
    const isDemoBatch = liveClass.is_demo_batch;

    // Check if user is enrolled in the batch or is the instructor
    let isInstructor = String(liveClass.instructor_id) === String(req.user.id);
    const isAdmin = req.user.role === 'admin' || req.user.role === 'sub_admin';
    let isEnrolled = false;
    let batchStudent = null;

    if (liveClass.batch_id) {
      // The enrolment row is fetched for ANY status, not just 'active'.
      //
      // It used to be filtered to status='active', so a student the admin had
      // DEACTIVATED had `isEnrolled === false` — and the credit check below was
      // written as `isEnrolled && remaining_units < 1`, so it was skipped
      // entirely. Meanwhile `canAccessBatch` allows a 'deactivated' enrolment,
      // so the student passed the membership check, walked into the room for
      // free, and `consumeUnitsForClass` (which only charges 'active' rows)
      // never charged them. Every other module — chat, assignments, recordings,
      // materials — refuses a deactivated student; this was the one hole.
      const enrollmentResult = await pool.query(
        `SELECT id, access_status, remaining_units, status
           FROM batch_students
          WHERE student_id = $1 AND batch_id = $2`,
        [req.user.id, liveClass.batch_id]
      );
      if (enrollmentResult.rows.length > 0) {
        isEnrolled = true;
        batchStudent = enrollmentResult.rows[0];
      }
    }

    const isDemoUser = req.user.is_demo;

    // Demo expiry check
    if (isDemoUser && req.user.demo_expires_at && new Date(req.user.demo_expires_at) < new Date()) {
      return res.status(403).json({ error: 'Your demo session has expired.', code: 'DEMO_EXPIRED' });
    }

    // Membership check. This previously exempted teachers, channel partners and
    // demo accounts entirely — so any teacher could enter any batch's room, and
    // a 48-hour trial demo account could join a paying institute's live class.
    if (!isInstructor && !isAdmin) {
      const { canAccessBatch } = require('../middleware/scope');
      const allowed = liveClass.batch_id ? await canAccessBatch(req.user, liveClass.batch_id) : false;
      if (!allowed) {
        return res.status(403).json({ error: 'Not enrolled in this batch', code: 'OUT_OF_SCOPE' });
      }
      if (req.user.role === 'teacher') {
        isInstructor = true;
      }
    }

    // ── Credit / access check (students only, not demo, not teacher, not admin) ──
    // A student is only turned away at the DOOR. Once inside, they stay and the
    // class is deducted on completion, which can leave them a fraction of a
    // credit overdrawn; that overrun is recorded in used_units and the balance
    // is clamped to 0, never shown as a negative number.
    //
    // The check is NOT conditional on `isEnrolled` any more. It used to be, and
    // a deactivated student (whose row is not 'active') therefore skipped the
    // credit check and entered for free. A student with no enrolment row at all
    // is already refused by the membership check above.
    if (req.user.role === 'student' && !isDemoUser && !isDemoBatch && batchStudent) {
      if (batchStudent.status === 'deactivated') {
        return res.status(403).json({
          error: 'Your access to this batch has been suspended. Please contact us for help.',
          code: 'ACCESS_RESTRICTED',
        });
      }

      // Already consumed this class (a reconnect, or the teacher restarting
      // the session): the class has been paid for, so the door is open even
      // though the balance now reads zero. `check-access` already answers
      // `can_join: true, reason: 'already_paid'` for this case, and the two
      // must not disagree.
      const alreadyConsumed = await pool.query(
        `SELECT 1 FROM class_unit_consumption
          WHERE batch_student_id = $1 AND live_class_id = $2 LIMIT 1`,
        [batchStudent.id, liveClass.id]
      );

      if (alreadyConsumed.rows.length === 0) {
        // The live class is the core paid resource and must honor the same
        // payment/credit lock as every other resource. access_status='locked'
        // means credits are exhausted OR an installment is overdue past grace.
        // The door used to ignore it, so a fee-defaulter with credits joined.
        if (batchStudent.access_status === 'locked') {
          return res.status(403).json({
            error: 'Your class access is locked. Please clear your pending fees to continue.',
            code: 'ACCESS_LOCKED',
            batch_id: liveClass.batch_id,
          });
        }
        if (parseFloat(batchStudent.remaining_units) < 1.0) {
          return res.status(403).json({
            error: 'Insufficient class credits. You need at least 1 credit to join.',
            code: 'INSUFFICIENT_CREDITS',
            remaining_units: Math.max(0, parseFloat(batchStudent.remaining_units) || 0),
            batch_id: liveClass.batch_id,
          });
        }
      }
    }

    console.log(`✅ User ${req.user.id} (${req.user.role}) joining class ${id} - ${liveClass.batch_name || 'No batch'}`);

    // Record participation
    await pool.query(
      `INSERT INTO class_participants (class_id, user_id, tenant_id)
      VALUES ($1, $2, $3)
      ON CONFLICT (class_id, user_id) DO UPDATE
        SET joined_at = CURRENT_TIMESTAMP,
            left_at = NULL`,
      [id, req.user.id, liveClass.tenant_id]
    );

    const isModerator = isInstructor || isAdmin;
    const provider = require('../services/meetingProvider').getProvider();
    // What admission decided about this room (node, recorder slot, degraded
    // recording). Only set on the moderator path; returned to the teacher so
    // the UI can show WHY a class is running without a replay.
    let mediaOutcome = null;
    if (isModerator) {
      // Teacher/admin: create or ensure room exists.
      // The LMS is authoritative for the class; plugNmeet only gets the room.
      //
      // Capacity follows the batch size and the adapter clamps it to the
      // configured ceiling. The previous hard-coded `maxParticipants: 25` was
      // priority #1 in the adapter's resolution order, so it silently overrode
      // PLUGNMEET_MAX_PARTICIPANTS and kept every room at 25 no matter what the
      // deployment was tuned for.
      let roomCapacity;
      let batchAutoRecord = true;
      if (liveClass.batch_id) {
        const b = await pool.query('SELECT max_students, COALESCE(auto_record, true) AS auto_record FROM batches WHERE id = $1', [liveClass.batch_id]);
        roomCapacity = Number(b.rows[0]?.max_students) || undefined;
        batchAutoRecord = b.rows[0]?.auto_record !== false;
      }

      // ── MEDIA ADMISSION — the LMS counts recorder slots, plugNmeet does not ──
      // recorder-config.yaml `max_limit` is only an INPUT to plugNmeet's
      // recorder SCORING (recording_dispatch.go:197-252 has no reject branch),
      // so a third concurrent recording would be dispatched anyway and the
      // live room would degrade for everyone. Selective per-batch/per-class
      // `auto_record` lets unrecorded classes run without burning recorder slots.
      const media = require('../services/mediaAdmission');
      const tenantId = Number(liveClass.tenant_id) || Number(req.user.tenant_id) || 1;
      const effectiveAutoRecord =
        liveClass.auto_record !== null && liveClass.auto_record !== undefined
          ? Boolean(liveClass.auto_record)
          : batchAutoRecord;
      const wantsRecording = effectiveAutoRecord
        && (typeof provider.shouldAutoRecord === 'function'
          ? provider.shouldAutoRecord({ autoRecord: effectiveAutoRecord })
          : true);

      const decision = await media.reserveForClass(tenantId, id, {
        needsRecording: wantsRecording,
        expectedParticipants: roomCapacity,
      });

      if (!decision.ok) {
        // Actionable refusal, never a silent unrecorded class and never a 500.
        return respondWithMediaRefusal(res, decision, { classId: id, user: req.user });
      }
      mediaReservationTaken = true;

      // Create the room on the node admission picked, with the node's and the
      // tenant's ceilings attached so the adapter clamps the room size itself
      // and names the limit that won (plugNmeet clamps silently server-side).
      //
      // Pre-assigned breakout groups (Phase 8 #5) ride along only when the
      // teacher asked for them on THIS start — groups are a property of one
      // session, not a stored setting, and only a moderator reaches this
      // branch, so there is nothing to authorize beyond the join itself.
      const breakoutRooms = await buildBreakoutGroups(
        liveClass.batch_id,
        req.body && req.body.breakout_groups,
        provider.MAX_BREAKOUT_ROOMS
      );
      const roomOptions = {
        title: liveClass.title,
        broadcastMode: !!liveClass.broadcast_mode,
        ...(roomCapacity ? { maxParticipants: roomCapacity } : {}),
        ...(breakoutRooms.length ? { breakoutRooms } : {}),
        ...(decision.tenantMaxStudentsPerRoom ? { tenantMaxStudentsPerRoom: decision.tenantMaxStudentsPerRoom } : {}),
        ...(decision.node && decision.node.maxParticipantsCeiling
          ? { nodeMaxParticipantsCeiling: decision.node.maxParticipantsCeiling } : {}),
      };

      // AUTO-RECORD DEGRADATION (policy lives in mediaAdmission, stated here):
      // no recorder slot free ⇒ the class still runs, UNRECORDED, and the
      // moderator is told. A live class with no replay beats a class that never
      // happened; a plan-limit or media-plane breach is a hard refusal instead.
      // `MEDIA_ALLOW_UNRECORDED=false` flips this to refuse.
      if (!wantsRecording || (decision.recording && decision.recording.degraded)) {
        roomOptions.autoRecord = false;
      }

      let created;
      try {
        created = await provider.createRoom(id, liveClass.batch_id, roomOptions);
      } catch (roomErr) {
        // plugNmeet did not answer: hand the slot straight back instead of
        // making the next teacher wait for the TTL.
        await media.release(id, { reason: 'room_create_failed' });
        console.error(`[MEDIA] createRoom failed for class ${id}; reservation released:`, roomErr.message);
        return res.status(502).json({
          error: 'The classroom server did not accept the room, so the class could not start. Your recording slot has been released — please try again.',
          code: 'MEDIA_SERVER_UNREACHABLE',
          detail: roomErr.message,
        });
      }

      // Room exists → the reservation becomes a live room with a class-length
      // TTL, extended by the teacher heartbeat (POST /:id/heartbeat).
      await media.markActive(id, { durationMinutes: Number(liveClass.duration) || undefined });

      // Update class status to live and store external room ID + provider.
      // NOTE: do not pass an unused placeholder (e.g. `[null, id, ...]`) — the
      // driver binds it as $1 and Postgres errors with
      // "could not determine data type of parameter $1".
      await pool.query(
        `UPDATE live_classes
            SET status = 'live',
                started_at = COALESCE(started_at, NOW()),
                external_room_id = COALESCE(external_room_id, $2),
                meeting_provider = $3
          WHERE id = $1`,
        [id, created.externalRoomId, require('../services/meetingProvider').PROVIDER_NAME]
      );
      classMarkedLive = true;

      // Degraded recording is a promise the institute is not keeping, so it
      // goes to the teacher's notification bell as well as the join response —
      // it must not be a line in a log nobody reads. Only on the transition:
      // a reused booking (page refresh) would otherwise re-notify every reload.
      if (decision.notice && decision.notice.code === 'CLASS_WILL_NOT_RECORD'
          && !decision.reused && liveClass.instructor_id) {
        try {
          await pool.query(
            `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type)
             VALUES ($1, $2, $3, 'warning', $4, 'live_class')`,
            [liveClass.instructor_id, 'Class will NOT be recorded', decision.notice.text, id]
          );
        } catch (nErr) {
          console.error('[MEDIA] could not notify the instructor about the unrecorded class:', nErr.message);
        }
      }

      mediaOutcome = {
        node: decision.node ? decision.node.nodeKey : null,
        recorder_slot: decision.recorderSlot ?? null,
        recording: decision.recording || null,
        room_size: created.roomSize || null,
        notice: decision.notice || null,
      };
    } else {
      // Student: ensure class is live before allowing join
      if (liveClass.status !== 'live') {
        return res.status(403).json({ error: 'Class is not live yet. Please wait for the instructor to start.' });
      }
    }

    // Get join credentials via provider abstraction (auto-recover room if plugNmeet container restarted)
    //
    // The origin the LMS is being served on is passed through so the classroom
    // iframe is same-origin with the page that embeds it. Without it the join
    // URL always pointed at the single configured PLUGNMEET_CLIENT_URL, and on
    // any other host (the Android app's default server, a second domain, a
    // preview environment) nginx's `X-Frame-Options: SAMEORIGIN` on /meet/
    // made the browser refuse the frame — a blank classroom.
    // `req.get` is an Express method; a bare mock (and any non-Express caller)
    // may not have it, so the origin is derived defensively.
    const requestHost = typeof req.get === 'function' ? req.get('host') : null;
    const requestOrigin = requestHost
      ? `${req.protocol || 'https'}://${requestHost}`
      : null;
    let creds;
    try {
      creds = await provider.getJoinCredentials(id, req.user, isModerator, {
        origin: requestOrigin,
        broadcastMode: !!liveClass.broadcast_mode,
      });
    } catch (joinErr) {
      // Only a moderator may recreate a room. A student used to trigger
      // createRoom here too, bypassing media admission and its recorder lease —
      // an unaccounted room and an unaccounted recording.
      //
      // Whether the room ended is answered by a TYPED isRoomActive() probe, not
      // by matching the server's message text: the 2.5.x line reworded those
      // errors, and message matching silently disabled the auto-recreate
      // (docs/upgrade/04 F8). A timed-out call (F1) never attempts a recreate —
      // the server is unreachable, not the room.
      const mayRecreate =
        isModerator && liveClass.status === 'live' && joinErr.code !== 'PLUGNMEET_TIMEOUT';
      if (mayRecreate) {
        const active =
          typeof provider.isRoomActive === 'function'
            ? await provider.isRoomActive(id).catch(() => false)
            : false;
        if (active) throw joinErr;
        await provider.createRoom(id, liveClass.batch_id, {
          title: liveClass.title,
          broadcastMode: !!liveClass.broadcast_mode,
        });
        creds = await provider.getJoinCredentials(id, req.user, isModerator, {
          origin: requestOrigin,
          broadcastMode: !!liveClass.broadcast_mode,
        });
      } else {
        throw joinErr;
      }
    }

    res.json({
      ...creds, // { joinUrl, token, isModerator } from the plugNmeet provider
      is_moderator: isModerator,
      class: liveClass,
      ...(mediaOutcome ? { media: mediaOutcome } : {}),
      ...(mediaOutcome && mediaOutcome.notice ? { notice: mediaOutcome.notice } : {}),
    });
  } catch (error) {
    console.error('Join class error:', error);
    // A throw AFTER the reservation was taken but BEFORE the class was marked
    // live would otherwise strand a recorder slot until the lease expired (up to
    // MEDIA_ACTIVE_TTL_SECONDS). Hand it back now; reapExpired() stays the
    // backstop for a process that dies rather than throwing.
    if (mediaReservationTaken && !classMarkedLive) {
      try {
        await require('../services/mediaAdmission').release(id, { reason: 'join_failed' });
        console.warn(`[MEDIA] join for class ${id} failed after reserving; slot returned to the pool`);
      } catch (relErr) {
        console.error(`[MEDIA] could not release class ${id} after a failed join: ${relErr.message}`);
      }
    }
    // A stalled/unreachable meeting server is a 502 with a stable code, not an
    // opaque 500: the frontend can tell "try again later" from "broken" and no
    // internal message is leaked (docs/upgrade/04 F8, F14).
    if (
      error.code === 'PLUGNMEET_TIMEOUT' ||
      /ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|socket disconnect/i.test(
        error.message || ''
      )
    ) {
      return res.status(502).json({
        error: 'Meeting server unavailable. Please try again in a moment.',
        code: 'MEETING_SERVER_UNAVAILABLE',
      });
    }
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * Turn a mediaAdmission refusal into an answer a teacher can act on.
 *
 * Each reason maps to a different status and a different advice line, because
 * "your institute is at its plan limit" (a billing conversation) and "this box
 * is full" (a capacity conversation) are not the same problem. `code` is stable
 * for the frontend; `error` is the human sentence; `Retry-After` is set when
 * waiting actually helps.
 */
function respondWithMediaRefusal(res, decision, { classId, user } = {}) {
  const statusFor = {
    plan_limit: 403,
    no_capacity: 503,
    no_recorder_slot: 503,
    admission_unavailable: 503,
  };
  const codeFor = {
    plan_limit: 'PLAN_LIMIT_EXCEEDED',
    no_capacity: 'MEDIA_CAPACITY_UNAVAILABLE',
    no_recorder_slot: 'NO_RECORDER_SLOT',
    admission_unavailable: 'MEDIA_ADMISSION_UNAVAILABLE',
  };
  const status = statusFor[decision.reason] || 503;
  const payload = {
    error: decision.error || 'This class cannot start right now — the classroom is at capacity.',
    code: codeFor[decision.reason] || 'MEDIA_CAPACITY_UNAVAILABLE',
    reason: decision.reason,
    advice: decision.advice || null,
    // Internal diagnostics (data-quality texts, capacity internals) are for
    // staff only — students get the stable code/reason/advice contract
    // (docs/upgrade/04 F14).
    ...(user && ['admin', 'sub_admin', 'teacher'].includes(user.role)
      ? { detail: decision.detail || null }
      : {}),
    retry_after_seconds: decision.retryAfterSeconds || null,
    class_id: classId || null,
    // Never let a class be silently unrecorded: when the room is placeable but
    // the recorder is not, the teacher is offered the explicit choice.
    can_run_unrecorded: decision.reason === 'no_recorder_slot' || undefined,
  };
  if (decision.census) payload.census = decision.census;
  if (decision.retryAfterSeconds && typeof res.set === 'function') {
    res.set('Retry-After', String(decision.retryAfterSeconds));
  }
  console.warn(`[MEDIA] class ${classId} refused: ${decision.reason} — ${decision.detail || ''}`);
  return res.status(status).json(payload);
}
exports.respondWithMediaRefusal = respondWithMediaRefusal;


// Leave class
exports.leaveClass = async (req, res) => {
  try {
    const { id } = req.params;
    
    await pool.query(
      'UPDATE class_participants SET left_at = CURRENT_TIMESTAMP WHERE class_id = $1 AND user_id = $2',
      [id, req.user.id]
    );
    
    res.json({ message: 'Left class successfully' });
  } catch (error) {
    console.error('Leave class error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// End class (teacher/admin only)
// Marks the class completed, ends the meeting room (plugNmeet or legacy),
// stops/finalizes recording, consumes units and notifies students.
exports.endClass = async (req, res) => {
  try {
    const { id } = req.params;
    const isAdmin = req.user.role === 'admin' || req.user.role === 'sub_admin';

    const classRes = await pool.query(
      'SELECT * FROM live_classes WHERE id = $1 AND tenant_id = $2',
      [id, tenantIdOf(req.user)]
    );
    if (classRes.rows.length === 0) {
      return res.status(404).json({ error: 'Class not found' });
    }
    const cls = classRes.rows[0];

    if (!isAdmin && String(cls.instructor_id) !== String(req.user.id)) {
      return res.status(403).json({ error: 'Only the assigned teacher or an admin can end this class' });
    }

    if (cls.status !== 'live' && cls.status !== 'scheduled') {
      return res.status(400).json({ error: `Class is already ${cls.status}` });
    }

    // Ends the plugNmeet/legacy room + runs LMS completion (credits, attendance,
    // notifications). Idempotent — repeated calls are safe.
    const { processClassCompletion } = require('./classUnitController');
    const result = await processClassCompletion(id, true);

    // Hand the room — and its recorder slot — back to the pool. processClassCompletion
    // ends the plugNmeet room but is not allowed to know about admission (it is
    // shared with the cron and the webhooks), so the release lives here. If this
    // throws, reapExpired() reclaims the booking at `expires_at`; nothing leaks
    // permanently.
    if (result && result.roomEnded === false) {
      // The room never confirmed it closed, so the recorder may still be writing
      // to disk. Handing the slot back now would let the next class be admitted
      // onto a box that is still recording this one. Leave it booked; the lease
      // TTL (reapExpired) reclaims it once it provably lapses.
      console.warn(`[MEDIA] class ${id} ended but the room did not confirm closure; recorder slot left to the TTL`);
    } else {
      try {
        const media = require('../services/mediaAdmission');
        const freed = await media.release(id, { reason: 'teacher_ended' });
        if (freed && freed.freedSlots) {
          console.log(`[MEDIA] class ${id} released ${freed.freedSlots} recorder slot(s)`);
        }
        if (freed && freed.wasDegraded) {
          console.warn(`[MEDIA] class ${id} ended having run WITHOUT a recording — check why no slot was free`);
        }
      } catch (err) {
        console.error(`[MEDIA] release(${id}) failed; the TTL will reclaim it:`, err.message);
      }
    }

    console.log(`✅ Class ${id} ended by ${req.user.role} ${req.user.id}`);
    res.json({ message: 'Class ended successfully', ...result });
  } catch (error) {
    console.error('End class error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Create class (teacher only - for batch; admin can create on behalf of teacher)
exports.createClass = async (req, res) => {
  try {
    const { batch_id, title, description, scheduled_at, duration, instructor_id, is_backlog, is_english_class, broadcast_mode, auto_record } = req.body;
    
    if (!batch_id) {
      return res.status(400).json({ error: 'Batch ID is required' });
    }

    const isAdmin = req.user.role === 'admin' || req.user.role === 'sub_admin';
    
    // Determine the instructor: admin can pass instructor_id, teacher uses their own id
    let resolvedInstructorId = req.user.id;
    if (isAdmin && instructor_id) {
      resolvedInstructorId = instructor_id;
    }

    const tenantId = tenantIdOf(req.user);
    if (!isAdmin) {
      // Verify teacher is assigned to this batch
      const batchCheck = await pool.query(
        'SELECT id FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2 AND tenant_id = $3',
        [batch_id, req.user.id, tenantId]
      );
      if (batchCheck.rows.length === 0) {
        return res.status(403).json({ error: 'You are not assigned to this batch' });
      }
    } else if (instructor_id) {
      // Admin: verify the provided instructor is assigned to this batch (or assign them).
      // The teacher must belong to this institute as well.
      const teacherRes = await pool.query(
        'SELECT id FROM users WHERE id = $1 AND tenant_id = $2',
        [instructor_id, tenantId]
      );
      if (teacherRes.rows.length === 0) {
        return res.status(400).json({ error: 'Instructor not found in this institute' });
      }
      const batchCheck = await pool.query(
        'SELECT id FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2 AND tenant_id = $3',
        [batch_id, instructor_id, tenantId]
      );
      if (batchCheck.rows.length === 0) {
        // Auto-assign teacher to batch for demo purposes
        await pool.query(
          'INSERT INTO batch_teachers (batch_id, teacher_id, tenant_id, assigned_by) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING',
          [batch_id, instructor_id, tenantId, req.user.id]
        );
      }
    }
    
    // Convert scheduled_at to UTC.
    // The frontend sends a datetime-local string like "2026-04-22T18:09" which is IST.
    // If it has no timezone info, treat it as IST (UTC+5:30) and convert to UTC.
    const scheduledUTC = toUTCFromIST(scheduled_at);

    // FEATURE: Auto-end any currently live class in the same batch
    try {
      const liveClassRes = await pool.query(
        "SELECT id FROM live_classes WHERE batch_id = $1 AND status = 'live'",
        [batch_id]
      );
      if (liveClassRes.rows.length > 0) {
        const classUnitController = require('./classUnitController');
        for (const liveCls of liveClassRes.rows) {
          console.log(`[AUTO-END] Ending live class ${liveCls.id} in batch ${batch_id} before scheduling new class.`);
          await classUnitController.processClassCompletion(liveCls.id, true);
        }
      }
    } catch (err) {
      console.error('[AUTO-END] Error ending live classes:', err.message);
    }

    // Validate: scheduled class must belong to an active batch and stay within batch dates
    const batchRes = await pool.query(
      'SELECT name, start_date, end_date, is_active, is_demo_batch, course_id, tenant_id, auto_record FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
      [batch_id, tenantIdOf(req.user)]
    );
    if (batchRes.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }
    const batchData = batchRes.rows[0];
    if (batchData.is_active === false) {
      return res.status(400).json({ error: 'Cannot schedule classes for a paused or inactive batch.' });
    }
    const batchStartDate = new Date(batchData.start_date);
    const batchEndDate = batchData.end_date ? new Date(batchData.end_date) : null;
    const scheduledDate = new Date(scheduledUTC);

    // For demo batches, allow scheduling up to 24 hours before the batch start date for recovery
    const threshold = batchData.is_demo_batch 
      ? new Date(batchStartDate.getTime() - 24 * 60 * 60 * 1000)
      : batchStartDate;

    if (scheduledDate < threshold) {
      return res.status(400).json({
        error: `Class cannot be scheduled before the batch start date (${batchStartDate.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' })})`
      });
    }

    if (batchEndDate) {
      const effectiveEndLimit = batchData.is_demo_batch
        ? batchEndDate
        : new Date(Date.UTC(batchEndDate.getUTCFullYear(), batchEndDate.getUTCMonth(), batchEndDate.getUTCDate(), 23, 59, 59, 999));
      if (scheduledDate > effectiveEndLimit) {
        return res.status(400).json({
          error: batchData.is_demo_batch
            ? `Demo class cannot be scheduled after the batch expires (${batchEndDate.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: true })})`
            : `Class cannot be scheduled after the batch end date (${batchEndDate.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' })})`,
        });
      }
    }

    const resolvedAutoRecord = typeof auto_record === 'boolean' ? auto_record : null;
    const result = await pool.query(
      `INSERT INTO live_classes
         (batch_id, course_id, tenant_id, title, description, instructor_id, scheduled_at, duration, is_backlog, is_english_class, broadcast_mode, auto_record)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        batch_id,
        batchData.course_id,
        batchData.tenant_id,
        title,
        description,
        resolvedInstructorId,
        scheduledUTC,
        duration,
        is_backlog || false,
        is_english_class || false,
        broadcast_mode || false,
        resolvedAutoRecord,
      ]
    );

    const newClass = result.rows[0];

    // NOTIFICATION: Notify all students in the batch. notifyBatch keeps the
    // single batched in-app INSERT from utils/notifications and adds the
    // per-recipient email rows, queued (not sent inline) so class creation stays
    // fast and the drain cron does the SMTP work.
    try {
      const istTime = formatIST(newClass.scheduled_at);
      await notifyBatch(batch_id, {
        title: 'New Class Scheduled',
        message: `A new class "${title}" has been scheduled for ${istTime}.`,
        type: 'info',
        email: {
          template: 'class_scheduled',
          source: 'liveClassController.createClass',
          tenantId: req.user.tenant_id || null,
          data: {
            mode: 'scheduled',
            title,
            batchName: batchData.name,
            scheduledAt: newClass.scheduled_at,
            duration: newClass.duration,
          },
        }
      });
    } catch (nErr) {
      console.error('[NOTIFICATION-ERROR] Failed to notify about new class:', nErr.message);
    }

    res.status(201).json({ class: newClass });

    // Trigger auto-expiry immediately to purge any newly overlapping classes
    setImmediate(() => {
      autoExpireClasses().catch(e => console.error('[AUTO-EXPIRE] Immediate trigger failed:', e.message));
    });
  } catch (error) {
    console.error('Create class error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Update class (teacher only)
exports.updateClass = async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, scheduled_at, duration, status, is_backlog, is_english_class, broadcast_mode } = req.body;

    const isAdmin = req.user.role === 'admin' || req.user.role === 'sub_admin';

    // Convert IST naive string to UTC if needed
    const scheduledUTC = scheduled_at ? toUTCFromIST(scheduled_at) : null;

    // For teachers: verify they are still assigned to the batch this class belongs to.
    // This prevents editing a class after being removed from the batch.
    if (!isAdmin) {
      const assignmentCheck = await pool.query(
        `SELECT bt.id FROM live_classes lc
         JOIN batch_teachers bt ON lc.batch_id = bt.batch_id AND bt.teacher_id = $1
         WHERE lc.id = $2 AND lc.instructor_id = $1`,
        [req.user.id, id]
      );
      if (assignmentCheck.rows.length === 0) {
        return res.status(403).json({ error: 'You are not assigned to the batch for this class' });
      }
    }

    // Fetch previous status BEFORE the update so we can detect a transition to 'completed'.
    const prevResult = await pool.query('SELECT status, batch_id FROM live_classes WHERE id = $1', [id]);
    const previousStatus = prevResult.rows[0]?.status;
    const batch_id_for_validation = prevResult.rows[0]?.batch_id;

    // Validate scheduled date if it's being updated
    if (scheduledUTC && batch_id_for_validation) {
      const bRes = await pool.query('SELECT start_date, end_date, is_demo_batch, is_active FROM batches WHERE id = $1 AND tenant_id = $2', [batch_id_for_validation, tenantIdOf(req.user)]);
      if (bRes.rows.length > 0) {
        const bData = bRes.rows[0];
        if (bData.is_active === false) {
          return res.status(400).json({ error: 'Cannot reschedule classes inside a paused/inactive batch' });
        }
        const bStart = new Date(bData.start_date);
        const bEnd = bData.end_date ? new Date(bData.end_date) : null;
        const sched = new Date(scheduledUTC);

        const thresh = bData.is_demo_batch ? new Date(bStart.getTime() - 24 * 60 * 60 * 1000) : bStart;
        if (sched < thresh) {
          return res.status(400).json({ error: `Class cannot be scheduled before the batch start date (${bStart.toLocaleDateString()})` });
        }
        if (bEnd) {
          const endLimit = bData.is_demo_batch
            ? bEnd
            : new Date(Date.UTC(bEnd.getUTCFullYear(), bEnd.getUTCMonth(), bEnd.getUTCDate(), 23, 59, 59, 999));
          if (sched > endLimit) {
            return res.status(400).json({
              error: bData.is_demo_batch
                ? `Demo class cannot be scheduled after the batch expires (${bEnd.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })})`
                : `Class cannot be scheduled after the batch end date (${bEnd.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' })})`,
            });
          }
        }
      }
    }

    const classTenant = tenantIdOf(req.user);
    // ONE clause for both roles, and every placeholder referenced by it. An
    // earlier split (admin clause omitted the instructor param) made the update
    // fail with `could not determine data type of parameter $10`, because
    // Postgres cannot type a parameter the query text never mentions. Admins pass
    // null, which makes the predicate vacuous; a teacher is still confined to
    // their own classes.
    const whereClause = `WHERE id = $8 AND tenant_id = $9 AND ($10::int IS NULL OR instructor_id = $10::int)`;
    const broadcastValue = broadcast_mode === undefined ? null : !!broadcast_mode;
    const instructorFilter = isAdmin ? null : req.user.id;
    const params = [title, description, scheduledUTC, duration, status, is_backlog, is_english_class, id, classTenant, instructorFilter, broadcastValue];

    const result = await pool.query(
      `UPDATE live_classes SET
      title = COALESCE($1, title),
      description = COALESCE($2, description),
      scheduled_at = COALESCE($3, scheduled_at),
      duration = COALESCE($4, duration),
      status = COALESCE($5, status),
      is_backlog = COALESCE($6, is_backlog),
      is_english_class = COALESCE($7, is_english_class),
      broadcast_mode = COALESCE($11, broadcast_mode),
      ended_at = CASE WHEN $5 = 'completed' AND ended_at IS NULL THEN NOW() ELSE ended_at END,
      actual_duration_minutes = CASE
        WHEN $5 = 'completed' AND started_at IS NOT NULL AND ended_at IS NULL
        THEN EXTRACT(EPOCH FROM (NOW() - started_at)) / 60
        ELSE actual_duration_minutes
      END
      ${whereClause}
      RETURNING *`,
      params
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Class not found or unauthorized' });
    }

    const updatedClass = result.rows[0];

    // ── Unit consumption on class completion ──────────────────────────────────
    // Only trigger when the status is TRANSITIONING to 'completed' for the first time.
    // Checking previousStatus prevents a redundant call when editing an already-completed
    // class (e.g. fixing the title). consumeUnitsForClass is idempotent either way, but
    // this keeps logs clean and avoids unnecessary DB work.
    const isNewlyCompleted = status === 'completed' && previousStatus !== 'completed';
    if (isNewlyCompleted && updatedClass.batch_id) {
      console.log(`Processing class: ${updatedClass.id}`);
      // Invalidate class list cache for all students in this batch — their status changed
      cache.invalidate('my-classes:');
      try {
        // Marking a class completed from the edit form is a manual end. Without
        // this flag a teacher could run a class under the minimum duration,
        // edit it to completed, and never be charged.
        await consumeUnitsForClass(updatedClass.id, updatedClass.batch_id, null, { manualEnd: true });
      } catch (err) {
        console.error(`❌ Unit consumption (updateClass) failed for class ${updatedClass.id}:`, err.message);
      }
    }

    // NOTIFICATION: Notify all students in the batch if class is cancelled
    const isNewlyCancelled = status === 'cancelled' && previousStatus !== 'cancelled';

    // ── Slot bookkeeping on a status change ──
    // PUT /:id can complete or cancel a class without going through endClass, so
    // the recorder slot must come back here too. (DELETE /:id needs nothing:
    // media_bookings.class_id is ON DELETE CASCADE and reapExpired() rebuilds
    // every node counter from the ledger each tick, so a cascaded row can cost at
    // most one cron tick of drift, never a permanently stuck slot.)
    if (isNewlyCompleted || isNewlyCancelled) {
      try {
        const media = require('../services/mediaAdmission');
        await media.release(id, { reason: isNewlyCancelled ? 'class_cancelled' : 'class_completed' });
      } catch (err) {
        console.error(`[MEDIA] release(${id}) on status change failed: ${err.message}`);
      }
    }

    if (isNewlyCancelled && updatedClass.batch_id) {
      try {
        const istTime = formatIST(updatedClass.scheduled_at);
        await notifyBatchStudents(updatedClass.batch_id, {
          title: 'Class Cancelled',
          message: `The class "${updatedClass.title}" scheduled for ${istTime} has been cancelled.`,
          type: 'warning'
        });
      } catch (nErr) {
        console.error('[NOTIFICATION-ERROR] Failed to notify about cancelled class:', nErr.message);
      }
    }

    console.log(`✅ Class ${id} status updated to: ${status}`);

    res.json({ class: updatedClass });
  } catch (error) {
    console.error('Update class error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Delete class (teacher only)
exports.deleteClass = async (req, res) => {
  try {
    const { id } = req.params;

    const isAdmin = req.user.role === 'admin' || req.user.role === 'sub_admin';

    // For teachers: verify they are still assigned to the batch this class belongs to.
    if (!isAdmin) {
      const assignmentCheck = await pool.query(
        `SELECT bt.id FROM live_classes lc
         JOIN batch_teachers bt ON lc.batch_id = bt.batch_id AND bt.teacher_id = $1
         WHERE lc.id = $2 AND lc.instructor_id = $1 AND lc.tenant_id = $3`,
        [req.user.id, id, tenantIdOf(req.user)]
      );
      if (assignmentCheck.rows.length === 0) {
        return res.status(403).json({ error: 'You are not assigned to the batch for this class' });
      }
    }

    const whereClause = isAdmin
      ? `WHERE id = $1 AND tenant_id = $2`
      : `WHERE id = $1 AND instructor_id = $2 AND tenant_id = $3`;
    const params = isAdmin ? [id, tenantIdOf(req.user)] : [id, req.user.id, tenantIdOf(req.user)];

    // Deleting a live class would let the teacher skip "End class", skipping
    // credit consumption and leaving the room/recorder running. End it first.
    const liveCheck = await pool.query(`SELECT status FROM live_classes ${whereClause}`, params);
    if (!liveCheck.rows.length) {
      return res.status(404).json({ error: 'Class not found' });
    }
    if (liveCheck.rows[0].status === 'live') {
      return res.status(409).json({ error: 'End the live class before deleting it' });
    }

    // Get class info before deleting for notification
    const classRes = await pool.query(`SELECT title, batch_id, scheduled_at FROM live_classes ${whereClause}`, params);

    // ── The credit ledger has to go with the class ──────────────────────────
    // `class_unit_consumption.live_class_id` is the ONLY foreign key into
    // live_classes that does not cascade (every other table does), so a plain
    // DELETE failed with a 23503 for every class a student had actually
    // attended — which is every class that had run. The endpoint answered 500
    // and the teacher could never remove a completed session.
    //
    // Deleting the ledger rows is also the correct financial behaviour: the
    // ledger says "this student consumed a credit for this class", and the
    // class no longer exists.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const consumptionRes = await client.query(
        `SELECT bs.id AS batch_student_id, COALESCE(SUM(cuc.units_consumed), 0) AS removed
           FROM class_unit_consumption cuc
           JOIN batch_students bs ON bs.id = cuc.batch_student_id
          WHERE cuc.live_class_id = $1
          GROUP BY bs.id`,
        [id]
      );
      const affectedStudents = consumptionRes.rows;

      await client.query('DELETE FROM class_unit_consumption WHERE live_class_id = $1', [id]);
      await client.query(`DELETE FROM live_classes ${whereClause}`, params);

      // Give the credits back.
      //
      // ONLY what this class took is subtracted, and only the counter columns
      // are touched. Recomputing the counters from the whole ledger would
      // rewrite history the ledger does not actually hold — a demo enrolment
      // or an admin credit is stored as a counter with no ledger row behind
      // it, so a recompute would silently zero it. Deleting one class must
      // never take a student's whole grant, or their attendance record, with
      // it.
      if (affectedStudents.length > 0) {
        for (const s of affectedStudents) {
          await client.query(
            `UPDATE batch_students
                SET used_units      = GREATEST(0, used_units - $2),
                    remaining_units = GREATEST(0, granted_units - (used_units - $2)),
                    access_status   = CASE
                                        WHEN GREATEST(0, granted_units - (used_units - $2)) >= 1.0
                                        THEN 'active'
                                        ELSE 'locked'
                                      END,
                    -- Lift only the system's own payment lock; an admin
                    -- deactivation must survive this recompute.
                    status           = CASE
                                         WHEN GREATEST(0, granted_units - (used_units - $2)) >= 1.0
                                          AND status = 'deactivated'
                                          AND access_status = 'locked'
                                         THEN 'active'
                                         ELSE status
                                       END,
                    updated_at      = CURRENT_TIMESTAMP
              WHERE id = $1`,
            [s.batch_student_id, s.removed]
          );
        }
      }

      await client.query('COMMIT');
    } catch (delErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw delErr;
    } finally {
      client.release();
    }

    if (classRes.rows.length > 0) {
      const deletedClass = classRes.rows[0];
      try {
        const istTime = formatIST(deletedClass.scheduled_at);
        await notifyBatchStudents(deletedClass.batch_id, {
          title: 'Class Cancelled',
          message: `The class "${deletedClass.title}" scheduled for ${istTime} has been removed.`,
          type: 'warning'
        });
      } catch (nErr) {
        console.error('[NOTIFICATION-ERROR] Failed to notify about deleted class:', nErr.message);
      }
    }

    res.json({ message: 'Class deleted successfully' });
  } catch (error) {
    console.error('Delete class error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * GET /api/live-classes/conflicts
 *
 * Double-booking is the one timetable mistake that costs a class outright: two
 * batches told to join the same room at the same time, or a teacher scheduled
 * into two rooms. Nothing in this product checked, so the console accepted it.
 *
 * Overlap is [start, start+duration) against the same interval. `scheduled_at`
 * arrives as a naive IST string from the form, which is what toUTCFromIST() in
 * this file is for — the same rule every other write path already uses.
 */
exports.findScheduleConflicts = async (req, res) => {
  try {
    const requested = Number(req.query.instructor_id) || req.user.id;
    const isAdmin = req.user.role === 'admin' || req.user.role === 'sub_admin';
    // A teacher may only ask about their own diary; otherwise this endpoint is a
    // way to read a colleague's whole schedule.
    if (!isAdmin && requested !== Number(req.user.id)) {
      return res.status(403).json({ error: 'You can only check your own schedule', code: 'OUT_OF_SCOPE' });
    }
    const instructorId = requested;
    const batchId = Number(req.query.batch_id) || null;
    const excludeId = Number(req.query.exclude_id) || null;
    const duration = Math.max(5, Number(req.query.duration) || 60);
    const scheduledAt = toUTCFromIST(req.query.scheduled_at);

    if (!scheduledAt || Number.isNaN(new Date(scheduledAt).getTime())) {
      return res.status(400).json({ error: 'A date and time are required' });
    }

    const result = await pool.query(
      `SELECT lc.id, lc.title, lc.scheduled_at, lc.duration, lc.status,
              u.name AS instructor_name, b.name AS batch_name,
              (lc.instructor_id = $2) AS same_teacher,
              (lc.batch_id = $3)      AS same_batch
         FROM live_classes lc
         JOIN users u   ON u.id = lc.instructor_id
         JOIN batches b ON b.id = lc.batch_id
        WHERE lc.tenant_id = $1
          AND lc.status IN ('scheduled', 'live')
          AND ($6::int IS NULL OR lc.id <> $6)
          -- Only overlaps that actually concern this teacher or this cohort.
          -- Without this the reply listed every overlapping class in the
          -- institute, so a teacher could read other cohorts' timetables.
          AND (lc.instructor_id = $2 OR ($3::int <> -1 AND lc.batch_id = $3))
          AND lc.scheduled_at <  ($4::timestamptz + ($5 * INTERVAL '1 minute'))
          AND lc.scheduled_at + (lc.duration * INTERVAL '1 minute') > $4::timestamptz
        ORDER BY lc.scheduled_at ASC
        LIMIT 20`,
      [
        tenantIdOf(req.user),
        instructorId,
        batchId ?? -1,
        scheduledAt,
        duration,
        excludeId,
      ]
    );

    const conflicts = result.rows.map((r) => ({
      id: r.id,
      title: r.title,
      batch_name: r.batch_name,
      instructor_name: r.instructor_name,
      scheduled_at: r.scheduled_at,
      duration: r.duration,
      reasons: [
        r.same_teacher ? 'same teacher' : null,
        r.same_batch ? 'same batch' : null,
      ].filter(Boolean),
    }));

    res.json({
      conflicts,
      // Echo the window that was tested, so the UI can say what it compared
      // against instead of showing a bare "conflict".
      checked: {
        instructor_id: instructorId,
        batch_id: batchId,
        scheduled_at: scheduledAt,
        duration_minutes: duration,
      },
    });
  } catch (error) {
    console.error('Schedule conflict check failed:', error.message);
    res.status(500).json({ error: 'Could not check the schedule right now' });
  }
};

// ============================================
// TODAY'S AGENDA + ROLL CALL
// ============================================
//
// The daily loop: a teacher opens the dashboard and needs today's sessions and a
// way to mark the register without hunting for a URL. The register below writes
// into class_participants, which is the store the attendance register, risk
// engine, PTM report and parent digest already read — no parallel attendance
// model.

/**
 * GET /live-classes/today
 *
 * Today's sessions in the institute's scheduling clock (IST), scoped by role:
 * a teacher sees what they teach, a student what they are enrolled in, a partner
 * their assigned cohorts, an admin the whole tenant.
 */
exports.todayClasses = async (req, res) => {
  try {
    const { batchVisibilitySql } = require('../middleware/scope');
    const params = [tenantIdOf(req.user)];
    const scope = batchVisibilitySql(req.user, 'b', params);

    const result = await pool.query(
      `SELECT lc.id,
              lc.title,
              lc.scheduled_at,
              lc.duration,
              lc.status,
              lc.room_code,
              lc.broadcast_mode,
              lc.slot_id,
              b.id   AS batch_id,
              b.name AS batch_name,
              c.title AS course_title,
              u.name AS instructor_name,
              (SELECT COUNT(*)::int FROM batch_students bs
                WHERE bs.batch_id = lc.batch_id AND bs.status = 'active') AS roster_count,
              (SELECT COUNT(*)::int FROM class_participants cp
                WHERE cp.class_id = lc.id AND cp.status IS NOT NULL) AS marked_count,
              (SELECT COUNT(*)::int FROM class_participants cp
                WHERE cp.class_id = lc.id AND cp.status IN ('present','late')) AS present_count
         FROM live_classes lc
         JOIN batches b ON b.id = lc.batch_id
         LEFT JOIN courses c ON c.id = b.course_id
         LEFT JOIN users u ON u.id = lc.instructor_id
        WHERE lc.tenant_id = $1
          AND lc.status IN ('scheduled', 'live', 'completed')
          AND (lc.scheduled_at AT TIME ZONE 'Asia/Kolkata')::date
              = (NOW() AT TIME ZONE 'Asia/Kolkata')::date
          ${scope}
        ORDER BY lc.scheduled_at ASC`,
      params
    );

    res.json({
      classes: result.rows,
      today: new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10),
    });
  } catch (error) {
    console.error('Today classes error:', error);
    res.status(500).json({ error: 'Could not load today\'s classes' });
  }
};

/**
 * POST /live-classes/:id/attendance
 * Body: { entries: [{ student_id, status }] }  — status: present | late | absent
 *
 * One request per register, written as a single UNNEST upsert. `joined_at` is
 * deliberately NULL on a row created here: the teacher marking a student present
 * is not the student joining the room, and MAX(joined_at) is what "last active"
 * reports. Existing joined_at / left_at / duration_minutes are never overwritten.
 */
exports.saveAttendance = async (req, res) => {
  try {
    const classId = Number(req.params.id);
    if (!Number.isInteger(classId)) {
      return res.status(400).json({ error: 'Invalid class id' });
    }

    const entries = req.body && req.body.entries;
    if (!Array.isArray(entries) || entries.length === 0) {
      return res.status(400).json({ error: 'No attendance entries were sent' });
    }
    if (entries.length > 500) {
      return res.status(400).json({ error: 'Too many entries in one request' });
    }

    const ALLOWED = new Set(['present', 'late', 'absent']);
    const ids = [];
    const statuses = [];
    for (const entry of entries) {
      const studentId = Number(entry && entry.student_id);
      const status = String((entry && entry.status) || '').toLowerCase();
      if (!Number.isInteger(studentId)) {
        return res.status(400).json({ error: 'Every entry needs a numeric student_id' });
      }
      if (!ALLOWED.has(status)) {
        return res.status(400).json({ error: 'Status must be present, late or absent' });
      }
      ids.push(studentId);
      statuses.push(status);
    }

    const clsRes = await pool.query(
      `SELECT id, batch_id, tenant_id, instructor_id, scheduled_at, status
         FROM live_classes WHERE id = $1`,
      [classId]
    );
    if (clsRes.rows.length === 0) return res.status(404).json({ error: 'Class not found' });

    const liveClass = clsRes.rows[0];
    if (Number(liveClass.tenant_id) !== tenantIdOf(req.user)) {
      return res.status(404).json({ error: 'Class not found' });
    }

    const isAdmin = req.user.role === 'admin' || req.user.role === 'sub_admin';
    const isInstructor = Number(liveClass.instructor_id) === Number(req.user.id);
    if (!isAdmin && !isInstructor) {
      return res.status(403).json({ error: 'You can only mark attendance for a class you teach', code: 'OUT_OF_SCOPE' });
    }

    // A register for a future session would mark the whole cohort present before
    // the class has happened, and the attendance register would count it.
    const futureRes = await pool.query(
      `SELECT ($1::timestamptz AT TIME ZONE 'Asia/Kolkata')::date
              > (NOW() AT TIME ZONE 'Asia/Kolkata')::date AS is_future`,
      [liveClass.scheduled_at]
    );
    if (futureRes.rows[0].is_future) {
      return res.status(400).json({ error: 'Attendance cannot be marked for a class that has not happened yet' });
    }

    // Only students actually enrolled in this cohort may be marked, so a crafted
    // request cannot write rows for arbitrary users.
    const roster = await pool.query(
      `SELECT student_id FROM batch_students
        WHERE batch_id = $1 AND tenant_id = $2
          AND status IN ('active', 'completed', 'deactivated')`,
      [liveClass.batch_id, liveClass.tenant_id]
    );
    const allowed = new Set(roster.rows.map((r) => Number(r.student_id)));
    const outsiders = ids.filter((id) => !allowed.has(id));
    if (outsiders.length) {
      return res.status(400).json({ error: 'Some students are not enrolled in this cohort' });
    }

    const result = await pool.query(
      `INSERT INTO class_participants (class_id, user_id, status, tenant_id, joined_at)
       SELECT $1, e.student_id, e.status, $2, NULL
         FROM UNNEST($3::int[], $4::text[]) AS e(student_id, status)
       ON CONFLICT (class_id, user_id) DO UPDATE
         SET status = EXCLUDED.status
       RETURNING user_id, status`,
      [classId, liveClass.tenant_id, ids, statuses]
    );

    const present = result.rows.filter((r) => r.status === 'present' || r.status === 'late').length;

    res.json({
      message: 'Attendance saved',
      marked: result.rows.length,
      present,
      absent: result.rows.length - present,
    });

    // Best-effort parent absence WhatsApp alert for manual/offline roll call
    const absentIds = result.rows.filter((r) => r.status === 'absent').map((r) => Number(r.user_id));
    if (absentIds.length > 0) {
      setImmediate(async () => {
        try {
          const whatsappService = require('../services/whatsappService');
          const quotaService = require('../services/quotaService');
          const infoRes = await pool.query(
            `SELECT u.id, u.name,
                    COALESCE(NULLIF(BTRIM(u.guardian_phone), ''), u.phone) AS contact_phone,
                    lc.title AS class_title, lc.scheduled_at, b.name AS batch_name
               FROM users u
               JOIN live_classes lc ON lc.id = $2
               JOIN batches b ON b.id = lc.batch_id
              WHERE u.id = ANY($1::int[])
                AND COALESCE(NULLIF(BTRIM(u.guardian_phone), ''), u.phone) IS NOT NULL`,
            [absentIds, classId]
          );
          for (const st of infoRes.rows) {
            const dup = await pool.query(
              `SELECT 1 FROM whatsapp_logs
                WHERE student_id = $1 AND trigger_type = 'absence_alert'
                  AND sent_at >= CURRENT_DATE
                LIMIT 1`,
              [st.id]
            );
            if (dup.rows.length) continue;
            const sent = await whatsappService.triggerAbsenceAlert({
              tenantId: liveClass.tenant_id,
              studentId: st.id,
              studentName: st.name,
              parentPhone: st.contact_phone,
              className: st.class_title,
              batchName: st.batch_name,
              time: new Date(st.scheduled_at || Date.now()).toLocaleTimeString('en-IN', {
                hour: '2-digit', minute: '2-digit', hour12: true,
              }),
            });
            if (sent && !sent.skipped && !sent.mock && sent.success !== false) {
              await quotaService.recordUsage(liveClass.tenant_id, { whatsapp_sent: 1 });
            }
          }
        } catch (bgErr) {
          console.warn('[ROLL-CALL ABSENCE ALERT] non-fatal error:', bgErr.message);
        }
      });
    }
  } catch (error) {
    console.error('Save attendance error:', error);
    res.status(500).json({ error: 'Could not save attendance' });
  }
};
