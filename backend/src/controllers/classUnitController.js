const pool = require('../config/database');
const { isPrivileged, sameTenant, tenantIdOf, assertSameTenant, canAccessBatch, batchIdForBatchStudent } = require('../middleware/scope');
const { isFeeLocked } = require('../services/financialSyncService');

/**
 * Class Unit Controller
 * Manages class unit consumption and tracking for batch-based enrollment
 *
 * Tenancy: `batch_students`, `class_unit_consumption`, `unit_adjustments` and
 * `payments` all carry `tenant_id` (011_tenancy.sql), and a batch_student id is
 * a global serial — so every statement below is pinned to the caller's
 * institute, and every INSERT stamps it. Consumption moves a student's credit
 * balance, which is money: an unscoped `WHERE id = $1` let one institute deduct
 * (or grant) units on another institute's enrollment.
 */

/**
 * The enrollment a `:batch_student_id` refers to, verified as the caller's.
 * A foreign institute's enrollment answers 404 — indistinguishable from one that
 * does not exist — and only then does the batch-membership rule apply.
 *
 * routes/classUnits.js already mounts requireBatchStudentScope() on the read
 * endpoints, but /consume does not, and a controller that moves credits should
 * not depend on the mount being there.
 */
async function loadScopedEnrollment(req, batchStudentId) {
  const ref = await batchIdForBatchStudent(batchStudentId);
  if (!ref) return { ok: false, status: 404, error: 'Enrollment not found' };

  const b = await pool.query('SELECT tenant_id FROM batches WHERE id = $1', [ref.batch_id]);
  if (!b.rows.length || !sameTenant(req.user, b.rows[0])) {
    return { ok: false, status: 404, error: 'Enrollment not found' };
  }
  if (String(req.user.id) === String(ref.student_id)) {
    return { ok: true, batchId: ref.batch_id, studentId: ref.student_id };
  }
  if (await canAccessBatch(req.user, ref.batch_id)) {
    return { ok: true, batchId: ref.batch_id, studentId: ref.student_id };
  }
  return { ok: false, status: 403, error: 'Access denied' };
}

// Consume a class unit after class completion
exports.consumeUnit = async (req, res) => {
  const client = await pool.connect();
  
  try {
    const { batch_student_id, live_class_id, units_consumed = 1, notes } = req.body;
    const tenant = tenantIdOf(req.user);
    
    if (!batch_student_id || !live_class_id) {
      return res.status(400).json({ error: 'batch_student_id and live_class_id are required' });
    }

    // `units_consumed` is a COUNT of credits, not a signed delta. It was taken
    // straight from the body, so a teacher could post `units_consumed: -100`
    // and have `remaining_units` go UP by 100 while a consumption row of -100
    // was written — and the next ledger recompute summed that negative value
    // into `used_units`, granting 100 free classes on top of what was paid for.
    // A non-numeric value wrote NaN into a NUMERIC column (500).
    const units = Number(units_consumed);
    if (!Number.isInteger(units) || units < 1 || units > 10) {
      return res.status(400).json({ error: 'units_consumed must be a whole number between 1 and 10' });
    }

    // `authorize('admin','teacher')` says nothing about WHICH institute, and the
    // route has no requireBatchStudentScope on it, so the enrollment is verified
    // here before a single unit moves.
    const scoped = await loadScopedEnrollment(req, batch_student_id);
    if (!scoped.ok) {
      return res.status(scoped.status).json({ error: scoped.error, code: 'OUT_OF_SCOPE' });
    }

    // The class being charged for must be in the same institute as the
    // enrollment, otherwise a foreign live_class id writes a consumption row.
    const classRes = await pool.query(
      'SELECT id, tenant_id FROM live_classes WHERE id = $1',
      [live_class_id]
    );
    const classGuard = assertSameTenant(req, classRes.rows[0]);
    if (!classGuard.ok) return res.status(classGuard.status).json({ error: classGuard.error });

    await client.query('BEGIN');
    
    // Get current unit status
    const studentResult = await client.query(
      `SELECT bs.*, b.name as batch_name, b.total_classes
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id
       WHERE bs.id = $1 AND bs.status = 'active' AND bs.tenant_id = $2 AND b.tenant_id = $2
       FOR UPDATE`,
      [batch_student_id, tenant]
    );
    
    if (studentResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Active batch student not found' });
    }
    
    const student = studentResult.rows[0];
    
    // Deduct units — idempotent via ON CONFLICT DO NOTHING (matches consumeUnitsForClass).
    // remaining_units is constrained to be non-negative in the schema, so an
    // over-consumption request must be rejected here with a clear 4xx rather
    // than letting the CHECK surface as a generic 500 after a partial write.
    const newRemaining = (parseFloat(student.remaining_units) || 0) - units;
    const newUsed = (parseFloat(student.used_units) || 0) + units;
    // Preserve the fee lock: consuming a unit must not re-activate a student
    // whose installment is overdue past grace, even if credits remain.
    const feeLocked = await isFeeLocked(client, student.batch_id, student.student_id, tenant);
    const newAccessStatus = (newRemaining < 1.0 || feeLocked) ? 'locked' : 'active';

    // A replayed completion request is still a success even when the current
    // balance cannot cover another unit — no second deduction is made.
    const already = await client.query(
      `SELECT 1 FROM class_unit_consumption
        WHERE batch_student_id = $1 AND live_class_id = $2 LIMIT 1`,
      [batch_student_id, live_class_id]
    );
    if (already.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.json({
        success: true,
        message: 'Unit already consumed for this class (idempotent)',
        remaining_units: student.remaining_units,
        payment_required: parseFloat(student.remaining_units || 0) <= 0,
      });
    }

    if (newRemaining < 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'Insufficient credits to consume this unit',
        code: 'INSUFFICIENT_UNITS',
        remaining_units: parseFloat(student.remaining_units) || 0,
        required_units: units,
      });
    }

    await client.query(
      `UPDATE batch_students 
       SET remaining_units = $1,
           used_units      = $2,
           access_status   = $3,
           updated_at      = CURRENT_TIMESTAMP
       WHERE id = $4 AND tenant_id = $5`,
      [newRemaining, newUsed, newAccessStatus, batch_student_id, tenant]
    );
    
    // Record consumption — idempotent, silently skips if already consumed for this class
    const inserted = await client.query(
      `INSERT INTO class_unit_consumption 
       (batch_student_id, live_class_id, units_consumed, notes, tenant_id)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (batch_student_id, live_class_id) DO NOTHING
       RETURNING id`,
      [batch_student_id, live_class_id, units, notes, tenant]
    );

    if (inserted.rows.length === 0) {
      // Already consumed — roll back the counter update and return success
      await client.query('ROLLBACK');
      return res.json({
        success: true,
        message: 'Unit already consumed for this class (idempotent)',
        remaining_units: student.remaining_units,
        payment_required: parseFloat(student.remaining_units || 0) <= 0
      });
    }
    
    await client.query('COMMIT');
    
    res.json({
      success: true,
      message: 'Unit consumed successfully',
      previous_units: student.remaining_units,
      consumed: units,
      remaining_units: newRemaining,
      payment_required: newRemaining <= 0
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Consume unit error:', error);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
};

// Get unit status for a batch student
exports.getUnitStatus = async (req, res) => {
  try {
    const { batch_student_id } = req.params;

    const scoped = await loadScopedEnrollment(req, batch_student_id);
    if (!scoped.ok) {
      return res.status(scoped.status).json({ error: scoped.error, code: 'OUT_OF_SCOPE' });
    }

    const result = await pool.query(
      `SELECT 
        bs.id,
        bs.batch_id,
        bs.student_id,
        bs.total_units,
        bs.remaining_units,
        bs.payment_type,
        bs.payment_status,
        b.name as batch_name,
        b.total_classes,
        b.price,
        u.name as student_name,
        (SELECT COUNT(*) FROM class_unit_consumption WHERE batch_student_id = bs.id) as classes_attended
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id
       JOIN users u ON bs.student_id = u.id AND u.tenant_id = bs.tenant_id
       WHERE bs.id = $1 AND bs.tenant_id = $2`,
      [batch_student_id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Batch student not found' });
    }
    
    const status = result.rows[0];
    
    // Calculate percentage
    // `remaining_units` and `total_units` are NUMERIC columns, so node-postgres
    // hands them over as STRINGS. `'0.00' === 0` is false, so `is_exhausted` was
    // ALWAYS false — a student who had used every credit was reported as not
    // exhausted. The same applies to the arithmetic: '15.00' - '0.00' is
    // NaN unless both are coerced.
    const totalUnits = parseFloat(status.total_units) || 0;
    const remainingUnits = parseFloat(status.remaining_units) || 0;
    const usedUnits = parseFloat(status.used_units) || 0;
    const consumedUnits = Math.max(0, totalUnits - remainingUnits);
    const consumptionPercentage = totalUnits > 0
      ? Math.round((consumedUnits / totalUnits) * 100)
      : 0;

    res.json({
      ...status,
      total_units: totalUnits,
      remaining_units: remainingUnits,
      used_units: usedUnits,
      consumed_units: consumedUnits,
      consumption_percentage: consumptionPercentage,
      is_exhausted: remainingUnits <= 0
    });
  } catch (error) {
    console.error('Get unit status error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get unit status for student's batch
exports.getStudentBatchUnitStatus = async (req, res) => {
  try {
    const { batch_id } = req.params;
    const student_id = req.user.id;
    
    const result = await pool.query(
      `SELECT 
        bs.id as batch_student_id,
        bs.batch_id,
        bs.total_units,
        bs.remaining_units,
        bs.payment_type,
        bs.payment_status,
        b.name as batch_name,
        b.total_classes,
        b.price,
        (SELECT COUNT(*) FROM class_unit_consumption WHERE batch_student_id = bs.id) as classes_attended
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id
       WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.status = 'active'
         AND bs.tenant_id = $3 AND b.tenant_id = $3`,
      [batch_id, student_id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Batch enrollment not found' });
    }
    
    const status = result.rows[0];
    
    res.json(status);
  } catch (error) {
    console.error('Get student batch unit status error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Add units after payment
exports.addUnits = async (req, res) => {
  const client = await pool.connect();
  
  try {
    const { batch_student_id, units_to_add, payment_id, payment_type } = req.body;
    const tenant = tenantIdOf(req.user);
    
    if (!batch_student_id || !units_to_add) {
      return res.status(400).json({ error: 'batch_student_id and units_to_add are required' });
    }

    // Grants classes, i.e. it spends the institute's revenue recognition, so the
    // enrollment is pinned to the caller's tenant before anything is locked.
    if (!isPrivileged(req.user)) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    await client.query('BEGIN');
    
    // Get current status
    const studentResult = await client.query(
      'SELECT * FROM batch_students WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
      [batch_student_id, tenant]
    );
    
    if (studentResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Batch student not found' });
    }
    
    const student = studentResult.rows[0];
    
    // Update payment record first (ledger entry)
    if (payment_id) {
      const unlocked = await client.query(
        `UPDATE payments 
         SET classes_unlocked = COALESCE(classes_unlocked, 0) + $1
         WHERE id = $2 AND tenant_id = $3
         RETURNING id`,
        [units_to_add, payment_id, tenant]
      );
      // The payment is part of the ledger this recompute reads, so attaching
      // units to another institute's row would move their money too.
      if (unlocked.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Payment not found' });
      }
    } else {
      // No payment to attach this to, so it is a credit correction, not money.
      // A ₹0 'completed' payments row would inflate financial summaries and get
      // re-derived away by the next sync; the adjustments ledger is its own home.
      await client.query(
        `INSERT INTO unit_adjustments (batch_id, student_id, delta_units, reason, adjusted_by, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [student.batch_id, student.student_id, units_to_add, 'Admin manual unit addition', req.user.id, tenant]
      );
    }

    // Now use the central sync service to compute the truth from the ledger
    const { syncStudentFinancials } = require('../services/financialSyncService');
    const updatedBs = await syncStudentFinancials(client, student.batch_id, student.student_id);
    
    await client.query('COMMIT');
    
    res.json({
      success: true,
      message: 'Units added successfully',
      previous_total: student.total_units,
      previous_remaining: student.remaining_units,
      units_added: units_to_add,
      new_total: updatedBs.total_units,
      new_remaining: updatedBs.remaining_units,
      used_units: updatedBs.used_units
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Add units error:', error);
    res.status(500).json({ error: 'Server error' });
  } finally {
    client.release();
  }
};

// Check if student can join a class
exports.checkClassAccess = async (req, res) => {
  try {
    const { batch_id, live_class_id } = req.params;
    const student_id = req.user.id;
    
    // Get batch student record
    const result = await pool.query(
      `SELECT bs.*, b.total_classes, b.price
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id
       WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.status = 'active'
         AND bs.tenant_id = $3 AND b.tenant_id = $3`,
      [batch_id, student_id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.json({ 
        can_join: false, 
        reason: 'not_enrolled',
        message: 'You are not enrolled in this batch'
      });
    }
    
    const student = result.rows[0];
    
    // Check if already consumed unit for this class
    const alreadyConsumed = await pool.query(
      'SELECT id FROM class_unit_consumption WHERE batch_student_id = $1 AND live_class_id = $2 AND tenant_id = $3',
      [student.id, live_class_id, tenantIdOf(req.user)]
    );
    
    if (alreadyConsumed.rows.length > 0) {
      return res.json({ 
        can_join: true, 
        reason: 'already_paid',
        remaining_units: student.remaining_units
      });
    }
    
    // Honor the payment/credit lock (fee overdue past grace, or no credits).
    // Must agree with the join door in liveClassController.joinClass.
    if (student.access_status === 'locked') {
      return res.json({
        can_join: false,
        reason: 'access_locked',
        message: 'Your class access is locked. Please clear your pending fees to continue.',
        remaining_units: student.remaining_units,
        payment_required: true
      });
    }

    // Check remaining units
    if (parseFloat(student.remaining_units || 0) < 1.0) {
      return res.json({ 
        can_join: false, 
        reason: 'no_units',
        message: 'No remaining class units. Please make a payment to continue.',
        remaining_units: student.remaining_units,
        total_units: student.total_classes,
        price: student.price,
        payment_required: true
      });
    }
    
    res.json({ 
      can_join: true, 
      reason: 'has_units',
      remaining_units: student.remaining_units,
      total_units: student.total_units,
      will_consume_unit: true
    });
  } catch (error) {
    console.error('Check class access error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get consumption history
exports.getConsumptionHistory = async (req, res) => {
  try {
    const { batch_student_id } = req.params;
    const { limit = 50, offset = 0 } = req.query;

    const scoped = await loadScopedEnrollment(req, batch_student_id);
    if (!scoped.ok) {
      return res.status(scoped.status).json({ error: scoped.error, code: 'OUT_OF_SCOPE' });
    }
    
    const result = await pool.query(
      `SELECT 
        cuc.id,
        cuc.units_consumed,
        cuc.consumed_at,
        cuc.notes,
        lc.id as live_class_id,
        lc.title as class_title,
        lc.scheduled_at
       FROM class_unit_consumption cuc
       JOIN live_classes lc ON cuc.live_class_id = lc.id AND lc.tenant_id = cuc.tenant_id
       WHERE cuc.batch_student_id = $1 AND cuc.tenant_id = $2
       ORDER BY cuc.consumed_at DESC
       LIMIT $3 OFFSET $4`,
      [batch_student_id, tenantIdOf(req.user), limit, offset]
    );
    
    res.json({ history: result.rows });
  } catch (error) {
    console.error('Get consumption history error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Complete a class and consume teacher units
exports.completeClass = async (req, res) => {
  const { classId } = req.params;
  try {
    const result = await exports.processClassCompletion(classId);
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};

// Internal logic to handle class completion — used by both REST and Sockets
exports.processClassCompletion = async (classId, manualEndByTeacher = false) => {
  const client = await pool.connect();
  
  try {
    console.log(`[CLASS-END] Processing completion for class ${classId} (manual: ${manualEndByTeacher})`);
    await client.query('BEGIN');

    // 1. Get class details. The class and the batch that owns it must be in the
    // SAME institute: this path runs from a webhook and from sockets with no
    // req.user to check, so tenancy is enforced from the rows themselves. A
    // mis-tagged live_classes row otherwise bills one institute's batch for
    // another's class.
    const classRes = await client.query(
      `SELECT c.*, b.min_class_duration_minutes, b.tenant_id AS batch_tenant_id
       FROM live_classes c
       JOIN batches b ON c.batch_id = b.id AND b.tenant_id = c.tenant_id
       WHERE c.id = $1`,
      [classId]
    );

    if (classRes.rows.length === 0) throw new Error('Class not found (or its batch belongs to another institute)');
    const classData = classRes.rows[0];

    // If the class is already 'completed', unit deduction is idempotent (the
    // INSERT ... ON CONFLICT DO NOTHING in consumeUnitsForClass will be a no-op
    // for any class that already has a consumption record), but we still want
    // to clean up the in-memory room + kick sockets on the off-chance the
    // previous end-of-class handler crashed before those side effects ran.
    const alreadyCompleted = classData.status === 'completed';
    if (alreadyCompleted) {
      console.log(`[CLASS-END] Class ${classId} is already marked as completed. Running side-effects only.`);
    }

    // 2. Calculate actual duration (Teacher Presence)
    // We use teacher_last_seen_at if they didn't manually end
    const endTime = new Date();
    const startTime = new Date(classData.teacher_joined_at || classData.started_at || classData.scheduled_at);
    const duration = Math.round((endTime - startTime) / 60000);

    console.log(`[CLASS-END] Final duration for class ${classId}: ${duration} min`);

    // 3. Update Class Status (no-op if already 'completed')
    if (!alreadyCompleted) {
      await client.query(
        `UPDATE live_classes
         SET status = 'completed',
             actual_duration_minutes = $1,
             ended_at = NOW()
         WHERE id = $2 AND tenant_id = $3`,
        [duration, classId, classData.tenant_id]
      );
    }

    console.log(`[CLASS-END] DB status updated to 'completed' for class ${classId}`);

    // 4. Consume Credits inside the transaction BEFORE releasing locks
    // Deduct unit IF:
    // a) Duration meets the threshold
    // b) OR the teacher manually ended the class (indicates completion)
    // c) AND it is NOT a backlog class (Backlog classes never deduct units)
    const threshold = classData.min_class_duration_minutes || 0;
    const isBacklog = !!classData.is_backlog;

    if (isBacklog) {
      console.log(`[CLASS-END] Class ${classId} is a BACKLOG class. Skipping unit deduction.`);
    }

    let unitsDeducted = false;
    if (!isBacklog && (duration >= threshold || manualEndByTeacher)) {
      const { consumeUnitsForClass } = require('./liveClassController');
      await consumeUnitsForClass(classId, classData.batch_id, client, { manualEnd: !!manualEndByTeacher });
      unitsDeducted = true;
    }

    await client.query('COMMIT');

    // 5. External meeting API + socket broadcast run AFTER COMMIT so DB row locks
    // are never held waiting on PlugNMeet/LiveKit HTTP latency.
    let roomEnded = true;
    const provider = require('../services/meetingProvider').getProvider();
    try {
      await provider.endRoom(classId);
    } catch (roomErr) {
      roomEnded = false;
      console.warn(`[CLASS-END] Non-fatal error closing room class-${classId}:`, roomErr.message);
    }

    const { getIo } = require('../utils/socketInstance');
    const io = getIo();
    if (io) {
      console.log(`[CLASS-END] Broadcasting end event to class-${classId}`);

      io.to(`class-${classId}`).emit('class-ended', {
        classId,
        reason: manualEndByTeacher ? 'ended_by_teacher' : 'ended_by_system',
        message: manualEndByTeacher
          ? 'The teacher has ended this class.'
          : 'This class has ended.',
        ended_at: new Date().toISOString(),
      });
    }

    return { ok: true, duration, units_deducted: unitsDeducted, roomEnded };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
};

// Stub kept only so any existing require() of this module path still resolves.
// The real deduction logic lives in liveClassController.consumeUnitsForClass and
// is invoked directly by processClassCompletion above.
async function consumeUnitsForClass(teacherId, classId, client) {
  // Defensive no-op: this is here for backwards-compat with any older code path.
  return { ok: true, skipped: true, note: 'see liveClassController.consumeUnitsForClass' };
}
