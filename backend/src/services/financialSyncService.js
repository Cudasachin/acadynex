/**
 * Financial Synchronization Service
 * 
 * Single source of truth for all financial calculations.
 * All totals are recomputed from payment records (ledger-driven).
 * 
 * Principles:
 * 1. NEVER use cached/incremental totals for financial truth
 * 2. ALWAYS recompute from payment records
 * 3. ALL calculations in integer paise
 * 4. ALL updates wrapped in transactions
 * 5. ALL functions idempotent where possible
 */

const pool = require('../config/database');
const { toPaise, fromPaise, paiseToFixed } = require('../utils/money');
const { deriveCreditAccess } = require('../utils/creditAccess');
const cache = require('../utils/cache');

/**
 * Recompute all financial totals for a student in a batch from payment records.
 * This is the SINGLE SOURCE OF TRUTH for financial data.
 *
 * Tenancy: the ledger reads are pinned to the TENANT OF THE BATCH, which is the
 * institute whose totals are being computed. `payments.tenant_id` and
 * `unit_adjustments.tenant_id` are stamped by their writers, and a user id is a
 * global serial, so `batch_id + user_id` alone could sum another institute's
 * money into these totals if a row was ever mis-tagged.
 *
 * @param {Object} client - Database client (transaction context)
 * @param {number} batchId - Batch ID
 * @param {number} userId - User ID
 * @returns {Object} - Computed totals { paid_amount, due_amount, payment_status, units }
 */
async function recomputeStudentFinancials(client, batchId, userId) {
  // Use provided client or get new one
  const shouldRelease = !client;
  const db = client || await pool.connect();
  
  try {
    // Get batch details AND any locked enrollment pricing snapshot (`batch_students.total_course_price`).
    // When a batch price changes mid-batch (e.g. ₹10,000 -> ₹15,000), students who already
    // enrolled at ₹10,000 keep their locked contract price while new joiners pay ₹15,000.
    const batchRes = await db.query(
      `SELECT b.price, b.total_classes, b.tenant_id,
              bs.total_course_price AS locked_price,
              bs.paid_amount AS recorded_paid
         FROM batches b
         LEFT JOIN batch_students bs
           ON bs.batch_id = b.id AND bs.student_id = $2 AND bs.tenant_id = b.tenant_id
        WHERE b.id = $1`,
      [batchId, userId]
    );
    
    if (batchRes.rows.length === 0) {
      throw new Error(`Batch ${batchId} not found`);
    }

    const batchTenant = Number(batchRes.rows[0].tenant_id) || 1;
    const lockedPrice = parseFloat(batchRes.rows[0].locked_price);
    const liveBatchPrice = parseFloat(batchRes.rows[0].price) || 0;
    const batchPrice = (Number.isFinite(lockedPrice) && lockedPrice > 0)
      ? lockedPrice
      : liveBatchPrice;
    const totalClasses = parseInt(batchRes.rows[0].total_classes) || 0;
    const batchPricePaise = toPaise(batchPrice);
    
    // Sum all completed/partial payments from ledger
    // This is the ONLY source of truth for paid_amount
    const paymentsRes = await db.query(
      `SELECT 
         COALESCE(SUM(amount), 0) as total_paid
       FROM payments 
       WHERE batch_id = $1 
         AND user_id = $2 
         AND tenant_id = $3
         -- Refund rows carry a NEGATIVE amount and payment_type='refund', so a
         -- partial refund nets off against the original charge instead of
         -- wiping the whole fee. Fully-refunded rows (status='refunded',
         -- payment_type<>'refund') stay excluded, which is how they have
         -- always been treated.
         AND (payment_status IN ('completed', 'partial') OR payment_type = 'refund')`,
      [batchId, userId, batchTenant]
    );
    
    const totalPaidRupees = parseFloat(paymentsRes.rows[0].total_paid) || 0;
    const totalPaidPaise = toPaise(totalPaidRupees);
    
    // Calculate due amount in paise (never negative)
    const dueAmountPaise = Math.max(0, batchPricePaise - totalPaidPaise);
    
    // Determine payment status
    let paymentStatus = 'pending';
    if (totalPaidPaise >= batchPricePaise && batchPricePaise > 0) {
      paymentStatus = 'completed';
    } else if (totalPaidPaise > 0) {
      paymentStatus = 'partial';
    }
    
    // Calculate units from payment records
    const unitsRes = await db.query(
      `SELECT 
         COALESCE(SUM(classes_unlocked), 0) as total_units
       FROM payments 
       WHERE batch_id = $1 
         AND user_id = $2 
         AND tenant_id = $3
         AND (payment_status IN ('completed', 'partial') OR payment_type = 'refund')`,
      [batchId, userId, batchTenant]
    );
    
    const grantedFromPayments = parseFloat(unitsRes.rows[0].total_units) || 0;

    // Administrator credit corrections live in their own ledger now (they used
    // to be ₹0 rows in `payments`, which this recompute then ignored — so a
    // manual reduction was silently reversed on the next sync).
    const adjRes = await db.query(
      `SELECT COALESCE(SUM(delta_units), 0) AS adj
         FROM unit_adjustments
        WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3`,
      [batchId, userId, batchTenant]
    );
    const adjustments = parseFloat(adjRes.rows[0].adj) || 0;

    // Fully paid = the whole syllabus; otherwise whatever the money unlocked.
    // Adjustments apply on top, clamped to [0, totalClasses].
    const baseUnits = paymentStatus === 'completed' ? totalClasses : Math.min(totalClasses, grantedFromPayments);
    const finalGrantedUnits = Math.max(0, Math.min(totalClasses, baseUnits + adjustments));
    
    return {
      total_course_price: batchPrice,
      paid_amount: fromPaise(totalPaidPaise),
      due_amount: fromPaise(dueAmountPaise),
      payment_status: paymentStatus,
      granted_units: finalGrantedUnits,
      // Exposed so syncStudentFinancials can tell an ordinary payment sync
      // (credits only grow) from an explicit admin correction (authoritative,
      // including reductions).
      adjustments_units: adjustments,
      total_classes: totalClasses,
      tenant_id: batchTenant,
    };
  } finally {
    if (shouldRelease) db.release();
  }
}

/**
 * Decide the granted-unit balance a sync writes back to batch_students.
 *
 * The payment ledger is authoritative for MONEY, but not every credit on an
 * enrolment has a payments row: demo provisioning and older administrator
 * grants wrote `granted_units` directly. Re-deriving from the ledger alone
 * silently revoked those grants on the next sync, and a grant that happened to
 * be below the consumed count produced a negative remaining balance.
 *
 * `lastLedgerGranted` is the ledger total (payments + unit_adjustments) seen by
 * the previous sync. When it is known, only the DELTA is applied to the stored
 * balance, so:
 *   - an unaccounted grant stays in the balance,
 *   - a new payment adds units,
 *   - an explicit admin adjustment adds or reduces units,
 *   - a refund reverses units.
 * A NULL anchor (legacy row, first sync) preserves the existing grant unless
 * the money went DOWN, which is an authoritative refund.
 *
 * Clamps: never below used_units (a student cannot have consumed more credit
 * than they hold); never above the syllabus, unless consumption already did.
 */
function resolveGrantedUnits({
  ledgerGranted = 0,
  lastLedgerGranted = null,
  currentGranted = 0,
  usedUnits = 0,
  totalClasses = 0,
  paidDecreased = false,
} = {}) {
  const ledger = Number(ledgerGranted) || 0;
  const current = Number(currentGranted) || 0;
  const used = Number(usedUnits) || 0;
  const anchorNumber = Number(lastLedgerGranted);
  const hasAnchor = lastLedgerGranted !== null
    && lastLedgerGranted !== undefined
    && Number.isFinite(anchorNumber);

  let granted;
  if (hasAnchor) {
    if (paidDecreased) {
      // On refund/decrease, never carry stale surplus above the smaller of delta vs authoritative ledger
      granted = Math.min(current + (ledger - anchorNumber), ledger);
    } else {
      granted = current + (ledger - anchorNumber);
    }
  } else {
    granted = paidDecreased ? ledger : Math.max(ledger, current);
  }

  granted = Math.max(granted, used);
  if (totalClasses > 0) {
    granted = Math.min(granted, Math.max(totalClasses, used));
  }
  return Math.round(granted * 100) / 100;
}

/**
 * Synchronize batch_students table with recomputed financials.
 * Call this after ANY payment mutation.
 * 
 * @param {Object} client - Database client (must be in transaction)
 * @param {number} batchId - Batch ID
 * @param {number} userId - User ID
 * @returns {Object} - Updated batch_students record
 */
async function syncStudentFinancials(client, batchId, userId) {
  // Use provided client or get new one
  const shouldRelease = !client;
  const db = client || await pool.connect();

  try {
    if (shouldRelease) {
      await db.query('BEGIN');
    }

    // 0. Acquire row-level lock on batch_students to prevent concurrency race conditions
    const lockedStudent = await db.query(
      `SELECT status, access_status, paid_amount, granted_units, ledger_granted_units
         FROM batch_students
        WHERE batch_id = $1 AND student_id = $2
        FOR UPDATE`,
      [batchId, userId]
    );
    const currentStatus = lockedStudent.rows[0]?.status || 'active';
    const currentAccessStatus = lockedStudent.rows[0]?.access_status || 'active';
    const currentGrantedUnits = parseFloat(lockedStudent.rows[0]?.granted_units) || 0;
    const previousPaidPaise = toPaise(lockedStudent.rows[0]?.paid_amount || 0);

    // Check if this is a demo batch — bypass financial logic for demos. The
    // batch's own tenant is the axis every following statement is pinned to.
    const batchCheck = await db.query('SELECT is_demo_batch, tenant_id, total_classes FROM batches WHERE id = $1', [batchId]);
    if (batchCheck.rows.length === 0) {
      throw new Error(`Batch ${batchId} not found`);
    }
    const isDemo = batchCheck.rows[0]?.is_demo_batch || false;
    const batchTenant = Number(batchCheck.rows[0]?.tenant_id) || 1;

    if (isDemo) {
      // A demo batch is free access to everything, so the balance is the whole
      // syllabus. It used to leave granted_units / remaining_units / total_units
      // at 0, which is why the demo student's class-credit panel read zero
      // while their access was 'active' — and it would now also violate the
      // total_units = granted_units invariant that migration 023 asserts.
      const demoTotal = parseFloat(batchCheck.rows[0]?.total_classes) || 0;
      const result = await db.query(
        `UPDATE batch_students SET
           payment_status     = 'completed',
           payment_type       = 'full',
           access_status      = 'active',
           -- Demo provisioning is free access, but it must not undo an
           -- administrator's deactivation.
           status             = CASE WHEN $5 = 'deactivated' THEN 'deactivated' ELSE 'active' END,
           total_units        = $4,
           granted_units      = $4,
           remaining_units    = $4,
           used_units         = 0,
           updated_at         = CURRENT_TIMESTAMP
         WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
         RETURNING *`,
        [batchId, userId, batchTenant, demoTotal, currentStatus]
      );
      if (shouldRelease) {
        await db.query('COMMIT');
      }
      return result.rows[0];
    }

    // 1. Recompute from ledger
    const financials = await recomputeStudentFinancials(db, batchId, userId);
    
    // 2. used_units comes from this student's own consumption ledger — counting the batch's
    //    completed classes charged mid-batch joiners for classes held before they enrolled.
    const consumedRes = await db.query(`
      SELECT COALESCE(SUM(cuc.units_consumed), 0) AS used_units
        FROM class_unit_consumption cuc
        JOIN batch_students bs ON bs.id = cuc.batch_student_id
       WHERE bs.batch_id = $1
         AND bs.student_id = $2
         AND bs.tenant_id = $3
         AND cuc.tenant_id = $3
    `, [batchId, userId, batchTenant]);

    const usedUnits = parseFloat(consumedRes.rows[0].used_units) || 0;

    // Credits the ledger cannot account for (demo provisioning, older admin
    // grants) are preserved by applying only the ledger delta; see
    // resolveGrantedUnits.
    const recomputedPaidPaise = toPaise(financials.paid_amount);
    const grantedUnits = resolveGrantedUnits({
      ledgerGranted: financials.granted_units,
      lastLedgerGranted: lockedStudent.rows[0]?.ledger_granted_units ?? null,
      currentGranted: currentGrantedUnits,
      usedUnits,
      totalClasses: parseInt(batchCheck.rows[0]?.total_classes, 10) || 0,
      paidDecreased: recomputedPaidPaise < previousPaidPaise,
    });

    // A fee lock (overdue installment past grace) must survive this recompute;
    // otherwise a sync would re-activate a defaulter who still has credits and
    // the live-class door would let them back in.
    const feeLocked = await isFeeLocked(db, batchId, userId, batchTenant);
    const access = deriveCreditAccess({
      granted_units: grantedUnits,
      used_units: usedUnits,
      current_status: currentStatus,
      current_access_status: currentAccessStatus,
      fee_locked: feeLocked,
    });
    const remainingUnits = access.remaining_units;
    const accessStatus = access.access_status;

    // deriveCreditAccess may lift a `deactivated` status when a grant arrives —
    // that is correct for a brand-new enrollment skeleton (deactivated +
    // locked, never synced). Once the row carries a ledger anchor, a
    // 'deactivated' status is an administrator hold: a payment, an admin
    // credit or a refund must never reactivate it.
    const hasLedgerAnchor = lockedStudent.rows[0]?.ledger_granted_units !== null
      && lockedStudent.rows[0]?.ledger_granted_units !== undefined;
    const nextStatus = (hasLedgerAnchor && currentStatus === 'deactivated')
      ? 'deactivated'
      : access.status;
    
    const result = await db.query(
      `UPDATE batch_students SET
         payment_status     = $1,
         payment_type       = $2,
         total_course_price = $3,
         paid_amount        = $4,
         pending_amount     = $5,
         due_amount         = $6,
         -- total_units means the GRANTED units, not the batch's whole syllabus.
         -- The DB trigger (sync_batch_students_after_payment) always wrote it
         -- that way, and every consumer computes
         --   consumed = total_units - remaining_units
         -- so writing the syllabus size here made a student who had paid for
         -- half a course look 50% CONSUMED while having attended nothing.
         -- Migration 023 normalises the existing rows and adds a CHECK
         -- constraint so the two writers cannot diverge again.
         total_units        = $7,
         granted_units      = $7,
         -- Anchor for the next sync: the ledger total this balance reflects.
         -- Stored so a grant with no ledger row is never re-derived away.
         ledger_granted_units = $15,
         used_units         = $8,
         remaining_units    = $9,
         access_status      = $10,
         -- Lift only the system's own payment lock; an admin deactivation
         -- (status='deactivated' with access_status cleared to 'active') must
         -- survive this recompute. deriveCreditAccess encodes that rule and is
         -- unit-tested in tests/payment-integrity.test.cjs.
         status             = $11,
         updated_at         = CURRENT_TIMESTAMP
       WHERE batch_id = $12 AND student_id = $13 AND tenant_id = $14
       RETURNING *`,
      [
        financials.payment_status,
        financials.payment_status === 'completed' ? 'full' : 'partial',
        financials.total_course_price,
        financials.paid_amount,
        financials.due_amount,
        financials.due_amount,
        grantedUnits,
        usedUnits,
        remainingUnits,
        accessStatus,
        nextStatus,
        batchId,
        userId,
        batchTenant,
        Number(financials.granted_units) || 0,
      ]
    );

    // ── CACHE INVALIDATION ──────────────────────────────────────────────────
    cache.invalidate(`student-batches:${userId}`);
    cache.invalidate(`my-classes:${userId}`);
    
    if (shouldRelease) {
      await db.query('COMMIT');
    }

    return result.rows[0];
  } catch (error) {
    if (shouldRelease) {
      await db.query('ROLLBACK').catch(() => {});
    }
    console.error(`❌ syncStudentFinancials error [batch=${batchId}, user=${userId}]:`, error);
    throw error;
  } finally {
    if (shouldRelease) db.release();
  }
}

/**
 * Record a payment and synchronize all financials.
 * This is the ONLY function that should be used to record payments.
 * 
 * @param {Object} params - Payment parameters
 * @param {Object} client - Database client (transaction context)
 * @returns {Object} - Payment record and updated batch_student
 */
async function recordPayment(params, client) {
  const {
    user_id,
    batch_id,
    amount,
    payment_method,
    payment_status = 'completed',
    transaction_id = null,
    payment_type = 'full',
    notes = null,
    payment_notes = null,
    verified_by = null,
    course_id = null,
    enrollment_id = null,
  } = params;
  
  const shouldRelease = !client;
  const db = client || await pool.connect();
  
  try {
    if (!client) await db.query('BEGIN');
    
    // Get batch details
    const batchRes = await db.query(
      'SELECT price, total_classes, tenant_id FROM batches WHERE id = $1',
      [batch_id]
    );
    
    if (batchRes.rows.length === 0) {
      throw new Error(`Batch ${batch_id} not found`);
    }

    // The money belongs to the institute that owns the batch, and the payer must
    // be one of its people: users.id is a global serial, so without this a
    // tenant B student could be credited against tenant A's batch fee.
    const paymentTenant = Number(batchRes.rows[0].tenant_id) || 1;
    const payerRes = await db.query(
      'SELECT tenant_id FROM users WHERE id = $1',
      [user_id]
    );
    if (payerRes.rows.length === 0) {
      throw new Error(`User ${user_id} not found`);
    }
    if ((Number(payerRes.rows[0].tenant_id) || 1) !== paymentTenant) {
      throw new Error('Payment cannot cross institutes: student is not in this batch\'s institute');
    }
    
    const batchPrice = parseFloat(batchRes.rows[0].price) || 0;
    const totalClasses = parseInt(batchRes.rows[0].total_classes) || 0;
    
    // Calculate units for this payment (proportional)
    const amountPaise = toPaise(amount);
    const batchPricePaise = toPaise(batchPrice);
    
    let classesUnlocked = 0;
    if (batchPricePaise > 0 && totalClasses > 0) {
      // Calculate units with 2 decimal precision
      classesUnlocked = Number(((amountPaise / batchPricePaise) * totalClasses).toFixed(2));
    }
    // For full payments, grant all remaining classes
    if (payment_status === 'completed') {
      classesUnlocked = totalClasses;
    }
    
    // Insert payment record. tenant_id is written explicitly — the column's
    // DEFAULT is 1, so leaving it out would file the second institute's
    // collections under the first and corrupt both their revenue reports.
    const paymentRes = await db.query(
      `INSERT INTO payments (
        user_id, batch_id, course_id, enrollment_id,
        amount, base_amount, convenience_fee, gst_on_fee, total_amount,
        payment_method, payment_status, transaction_id,
        payment_type, classes_unlocked, notes, payment_notes,
        verified_by, verified_at, total_fee, tenant_id
      ) VALUES ($1, $2, $3, $4, $5, $5, 0, 0, $5, $6, $7, $8, $9, $10, $11, $12, $13, NOW(), $14, $15)
       RETURNING *`,
      [
        user_id,
        batch_id,
        course_id,
        enrollment_id,
        amount,
        payment_method,
        payment_status,
        transaction_id,
        payment_type,
        classesUnlocked,
        notes,
        payment_notes,
        verified_by,
        batchPrice,
        paymentTenant,
      ]
    );
    
    // Sync batch_students with recomputed totals
    const batchStudent = await syncStudentFinancials(db, batch_id, user_id);
    
    // Update payment record with cumulative totals (for audit trail)
    await db.query(
      `UPDATE payments SET
         paid_amount = $1,
         due_amount  = $2
       WHERE id = $3 AND tenant_id = $4`,
      [batchStudent.paid_amount, batchStudent.due_amount, paymentRes.rows[0].id, paymentTenant]
    );
    
    if (!client) await db.query('COMMIT');
    
    return {
      payment: paymentRes.rows[0],
      batch_student: batchStudent,
    };
  } catch (error) {
    if (!client) await db.query('ROLLBACK');
    throw error;
  } finally {
    if (shouldRelease) db.release();
  }
}

/**
 * Process a refund and update financials.
 * 
 * @param {Object} params - Refund parameters
 * @param {Object} client - Database client
 * @returns {Object} - Updated payment and batch_student
 */
async function processRefund(params, client) {
  const {
    payment_id,
    amount,
    user_id,
    batch_id,
    refund_reason = null,
    tenant_id = null,
  } = params;
  
  const shouldRelease = !client;
  const db = client || await pool.connect();
  
  try {
    if (!client) await db.query('BEGIN');
    
    // Get original payment, joined through its batch so the tenancy of the money
    // is checked against the institute that actually holds the enrollment.
    const paymentRes = await db.query(
      `SELECT p.*, b.tenant_id AS batch_tenant_id
         FROM payments p
         LEFT JOIN batches b ON b.id = p.batch_id
        WHERE p.id = $1`,
      [payment_id]
    );
    
    if (paymentRes.rows.length === 0) {
      throw new Error(`Payment ${payment_id} not found`);
    }
    
    const originalPayment = paymentRes.rows[0];
    const paymentTenant = Number(originalPayment.tenant_id) || 1;

    // Fail closed: a payment whose own tenant disagrees with its batch's tenant
    // is corrupt and must not be refunded by either institute. (LEFT JOIN,
    // because payments.batch_id is nullable for course-level fees.)
    if (originalPayment.batch_tenant_id !== null
        && Number(originalPayment.batch_tenant_id) !== paymentTenant) {
      throw new Error('Refund refused: payment and batch belong to different institutes');
    }
    // When the caller states a tenant (it has a req.user), that is the authority.
    if (tenant_id !== null && Number(tenant_id) !== paymentTenant) {
      throw new Error(`Payment ${payment_id} not found`);
    }
    
    // Update payment status to refunded (payments has no updated_at column — see 000_complete_schema.sql)
    await db.query(
      `UPDATE payments SET
         payment_status = 'refunded',
         payment_notes = COALESCE($1, payment_notes || ' | Refunded')
       WHERE id = $2 AND tenant_id = $3`,
      [refund_reason, payment_id, paymentTenant]
    );
    
    // If partial refund, create a new payment record for the remaining amount
    // (This is handled by Razorpay; we just need to sync)
    
    // Sync batch_students with recalculated totals
    const batchStudent = await syncStudentFinancials(db, batch_id || originalPayment.batch_id, user_id || originalPayment.user_id);
    
    if (!client) await db.query('COMMIT');
    
    return {
      payment_id,
      refunded_amount: amount,
      batch_student: batchStudent,
    };
  } catch (error) {
    if (!client) await db.query('ROLLBACK');
    throw error;
  } finally {
    if (shouldRelease) db.release();
  }
}

/**
 * Generate idempotency key for preventing duplicate payments.
 * 
 * @param {string} transactionId - Razorpay payment ID or manual reference
 * @returns {string} - Hashed idempotency key
 */
function generateIdempotencyKey(transactionId) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(transactionId).digest('hex');
}

/**
 * Check if payment already processed (idempotency check).
 *
 * `transaction_id` is UNIQUE across the whole table, so a hit can belong to a
 * different institute. Callers that have a req.user should pass tenantId and get
 * a scoped answer; the returned row always carries tenant_id so a caller that
 * cannot scope still has the fact it needs to refuse the replay.
 *
 * @param {Object} client - Database client
 * @param {string} transactionId - Transaction ID to check
 * @param {number|null} tenantId - Optional: restrict the lookup to one institute
 * @returns {Object|null} - Existing payment if found
 */
async function checkIdempotency(client, transactionId, tenantId = null) {
  const result = tenantId === null || tenantId === undefined
    ? await client.query(
        `SELECT * FROM payments WHERE transaction_id = $1`,
        [transactionId]
      )
    : await client.query(
        `SELECT * FROM payments WHERE transaction_id = $1 AND tenant_id = $2`,
        [transactionId, Number(tenantId) || 1]
      );
  return result.rows[0] || null;
}

/**
 * Reconcile all financial data for a batch.
 * Use this to fix any data inconsistencies.
 *
 * @param {number} batchId - Batch ID to reconcile
 * @returns {Object} - Reconciliation report
 */
async function reconcileBatchFinancials(batchId) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // One statement for the batch config: the batch's own tenant gates every
    // row below, and its price/size drive the recompute.
    const batchRes = await client.query(
      'SELECT is_demo_batch, tenant_id, total_classes, price FROM batches WHERE id = $1',
      [batchId]
    );
    if (batchRes.rows.length === 0) {
      throw new Error(`Batch ${batchId} not found`);
    }
    const batch = batchRes.rows[0];
    const batchTenant = Number(batch.tenant_id) || 1;
    const totalClasses = parseInt(batch.total_classes, 10) || 0;
    const batchPrice = parseFloat(batch.price) || 0;

    // One locking roster read holds every "before" value. FOR UPDATE is the
    // set-based form of the lock each per-student syncStudentFinancials call
    // used to take, and it is held until the COMMIT at the end of this function.
    const studentsRes = await client.query(
      `SELECT * FROM batch_students
        WHERE batch_id = $1 AND tenant_id = $2
        ORDER BY student_id
        FOR UPDATE`,
      [batchId, batchTenant]
    );
    const beforeRows = studentsRes.rows;

    // Ledger aggregates, one statement each for the whole batch. These are the
    // set-based form of recomputeStudentFinancials' per-student reads.
    const paymentsRes = await client.query(
      `SELECT user_id,
              SUM(amount) AS total_paid,
              SUM(classes_unlocked) AS total_units
         FROM payments
        WHERE batch_id = $1 AND tenant_id = $2
          AND (payment_status IN ('completed', 'partial') OR payment_type = 'refund')
        GROUP BY user_id`,
      [batchId, batchTenant]
    );
    const paymentsByStudent = new Map(
      paymentsRes.rows.map((r) => [Number(r.user_id), r])
    );

    const adjustmentsRes = await client.query(
      `SELECT student_id, SUM(delta_units) AS adj
         FROM unit_adjustments
        WHERE batch_id = $1 AND tenant_id = $2
        GROUP BY student_id`,
      [batchId, batchTenant]
    );
    const adjustmentsByStudent = new Map(
      adjustmentsRes.rows.map((r) => [Number(r.student_id), parseFloat(r.adj) || 0])
    );

    const consumedRes = await client.query(
      `SELECT bs.student_id, COALESCE(SUM(cuc.units_consumed), 0) AS used_units
         FROM class_unit_consumption cuc
         JOIN batch_students bs ON bs.id = cuc.batch_student_id
        WHERE bs.batch_id = $1 AND bs.tenant_id = $2 AND cuc.tenant_id = $2
        GROUP BY bs.student_id`,
      [batchId, batchTenant]
    );
    const usedByStudent = new Map(
      consumedRes.rows.map((r) => [Number(r.student_id), parseFloat(r.used_units) || 0])
    );

    const lockedRes = await client.query(
      `SELECT DISTINCT student_id FROM fee_installments
        WHERE batch_id = $1 AND tenant_id = $2
          AND (status = 'overdue'
               OR (status = 'pending' AND CURRENT_DATE > (due_date + grace_period_days * INTERVAL '1 day')))`,
      [batchId, batchTenant]
    );
    const feeLockedStudents = new Set(lockedRes.rows.map((r) => Number(r.student_id)));

    // Compute every row in memory from the aggregates. The arithmetic mirrors
    // recomputeStudentFinancials + resolveGrantedUnits + deriveCreditAccess,
    // so a reconcile and a single-student sync still agree.
    const batchPricePaise = toPaise(batchPrice);
    const afterRows = beforeRows.map((beforeData) => {
      const userId = Number(beforeData.student_id);
      const currentStatus = beforeData.status || 'active';
      const currentAccessStatus = beforeData.access_status || 'active';
      const currentGrantedUnits = parseFloat(beforeData.granted_units) || 0;
      const previousPaidPaise = toPaise(beforeData.paid_amount || 0);
      const lastLedgerGranted = beforeData.ledger_granted_units ?? null;
      const usedUnits = usedByStudent.get(userId) || 0;

      if (batch.is_demo_batch) {
        // Demo provisioning is free access, and must not undo an admin hold.
        const demoTotal = totalClasses;
        return {
          student_id: userId,
          payment_status: 'completed',
          payment_type: 'full',
          total_course_price: beforeData.total_course_price,
          paid_amount: beforeData.paid_amount,
          pending_amount: beforeData.pending_amount,
          due_amount: beforeData.due_amount,
          total_units: String(demoTotal),
          granted_units: String(demoTotal),
          ledger_granted_units: lastLedgerGranted,
          used_units: '0',
          remaining_units: String(demoTotal),
          access_status: 'active',
          status: currentStatus === 'deactivated' ? 'deactivated' : 'active',
        };
      }

      const paymentRow = paymentsByStudent.get(userId);
      const totalPaidPaise = toPaise(parseFloat(paymentRow?.total_paid) || 0);
      const duePaise = Math.max(0, batchPricePaise - totalPaidPaise);
      let paymentStatus = 'pending';
      if (totalPaidPaise >= batchPricePaise && batchPricePaise > 0) paymentStatus = 'completed';
      else if (totalPaidPaise > 0) paymentStatus = 'partial';

      const grantedFromPayments = parseFloat(paymentRow?.total_units) || 0;
      const adjustments = adjustmentsByStudent.get(userId) || 0;
      const baseUnits = paymentStatus === 'completed'
        ? totalClasses
        : Math.min(totalClasses, grantedFromPayments);
      const ledgerGranted = Math.max(0, Math.min(totalClasses, baseUnits + adjustments));

      const grantedUnits = resolveGrantedUnits({
        ledgerGranted,
        lastLedgerGranted,
        currentGranted: currentGrantedUnits,
        usedUnits,
        totalClasses,
        paidDecreased: toPaise(fromPaise(totalPaidPaise)) < previousPaidPaise,
      });
      const access = deriveCreditAccess({
        granted_units: grantedUnits,
        used_units: usedUnits,
        current_status: currentStatus,
        current_access_status: currentAccessStatus,
        fee_locked: feeLockedStudents.has(userId),
      });
      const hasLedgerAnchor = lastLedgerGranted !== null
        && Number.isFinite(Number(lastLedgerGranted));
      const nextStatus = (hasLedgerAnchor && currentStatus === 'deactivated')
        ? 'deactivated'
        : access.status;

      return {
        student_id: userId,
        payment_status: paymentStatus,
        payment_type: paymentStatus === 'completed' ? 'full' : 'partial',
        total_course_price: String(batchPrice),
        paid_amount: paiseToFixed(totalPaidPaise),
        pending_amount: paiseToFixed(duePaise),
        due_amount: paiseToFixed(duePaise),
        total_units: String(grantedUnits),
        granted_units: String(grantedUnits),
        ledger_granted_units: String(ledgerGranted),
        used_units: String(usedUnits),
        remaining_units: String(access.remaining_units),
        access_status: access.access_status,
        status: nextStatus,
      };
    });

    // One UPDATE writes the whole roster. The batch/tenant predicate keeps the
    // write pinned to this institute's enrollment.
    if (afterRows.length) {
      await client.query(
        `UPDATE batch_students bs
            SET payment_status = v.payment_status,
                payment_type = v.payment_type,
                total_course_price = v.total_course_price,
                paid_amount = v.paid_amount,
                pending_amount = v.pending_amount,
                due_amount = v.due_amount,
                total_units = v.total_units,
                granted_units = v.granted_units,
                ledger_granted_units = v.ledger_granted_units,
                used_units = v.used_units,
                remaining_units = v.remaining_units,
                access_status = v.access_status,
                status = v.status,
                updated_at = NOW()
           FROM jsonb_to_recordset($1::jsonb) AS v(
                  student_id int, payment_status text, payment_type text,
                  total_course_price numeric, paid_amount numeric, pending_amount numeric,
                  due_amount numeric, total_units numeric, granted_units numeric,
                  ledger_granted_units numeric, used_units numeric, remaining_units numeric,
                  access_status text, status text)
          WHERE bs.batch_id = $2 AND bs.tenant_id = $3 AND bs.student_id = v.student_id`,
        [JSON.stringify(afterRows), batchId, batchTenant]
      );
    }

    const afterByStudent = new Map(afterRows.map((r) => [r.student_id, r]));
    const results = beforeRows.map((beforeData) => {
      const after = afterByStudent.get(Number(beforeData.student_id));
      const changed = !after
        || Math.abs(parseFloat(beforeData.paid_amount || 0) - Number(after.paid_amount)) > 0.01
        || Math.abs(parseFloat(beforeData.due_amount || 0) - Number(after.due_amount)) > 0.01
        || beforeData.payment_status !== after.payment_status
        || Math.abs(parseFloat(beforeData.granted_units || 0) - Number(after.granted_units)) > 0.01;
      return {
        student_id: beforeData.student_id,
        changed,
        before: {
          paid_amount: beforeData.paid_amount,
          due_amount: beforeData.due_amount,
          payment_status: beforeData.payment_status,
          granted_units: beforeData.granted_units,
        },
        after: {
          paid_amount: after?.paid_amount,
          due_amount: after?.due_amount,
          payment_status: after?.payment_status,
          granted_units: after?.granted_units,
        },
      };
    });

    await client.query('COMMIT');

    // The old per-student sync invalidated these read caches; a set-based
    // reconcile must not leave stale balances in the 60-second cache window.
    for (const beforeData of beforeRows) {
      cache.invalidate(`student-batches:${beforeData.student_id}`);
      cache.invalidate(`my-classes:${beforeData.student_id}`);
    }

    return {
      batch_id: batchId,
      tenant_id: batchTenant,
      total_students: results.length,
      changed_count: results.filter((r) => r.changed).length,
      results,
    };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Aggregate one institute's payment ledger. Internal helper — always tenant-pinned.
 */
async function aggregateTenantPayments(client, tenantId, batchId = null) {
  const params = [Number(tenantId) || 1];
  let sql =
    `SELECT
       $1::int AS tenant_id,
       COUNT(DISTINCT user_id) as total_students,
       COUNT(*) as total_payments,
       -- Collected is the NET: charges minus partial-refund rows, which carry
       -- a negative amount and payment_type='refund'.
       COALESCE(SUM(amount) FILTER (WHERE payment_status IN ('completed', 'partial') OR payment_type = 'refund'), 0) as total_collected,
       COALESCE(SUM(amount) FILTER (WHERE payment_status = 'pending'), 0) as total_pending,
       -- Refunded is the gross refunded to date: partial refunds are negative
       -- rows (take the absolute value), fully-refunded rows are the original
       -- charge flipped to 'refunded'.
       COALESCE(SUM(ABS(amount)) FILTER (WHERE payment_type = 'refund'), 0)
         + COALESCE(SUM(amount) FILTER (WHERE payment_status = 'refunded' AND payment_type <> 'refund'), 0) as total_refunded,
       COUNT(*) FILTER (WHERE payment_status = 'completed') as completed_payments,
       COUNT(*) FILTER (WHERE payment_status = 'partial') as partial_payments,
       COUNT(*) FILTER (WHERE payment_status = 'pending') as pending_payments,
       COUNT(*) FILTER (WHERE payment_status = 'refunded') as refunded_payments
     FROM payments
     WHERE tenant_id = $1`;

  if (batchId !== null && batchId !== undefined) {
    params.push(batchId);
    sql += ` AND batch_id = $${params.length}`;
  }

  return client.query(sql, params);
}

/**
 * Get financial summary for admin dashboard.
 * All totals computed from payment ledger.
 *
 * Tenancy: this used to be `FROM payments` with no predicate at all, i.e. one
 * aggregate over every institute on the server — a second tenant's collections
 * landed in the first tenant's dashboard. It is now either scoped to one
 * institute (pass `tenantId`, which the caller should take from
 * `tenantIdOf(req.user)`) or, with no tenant given, computed per tenant by
 * iterating `tenants` explicitly and returning `by_tenant`. The top-level
 * numbers in that unscoped case are the PLATFORM rollup, labelled as such, and
 * are only meaningful to a deployment-wide reconciliation view.
 *
 * @param {number|null} batchId - Optional batch ID to filter
 * @param {number|null} tenantId - Optional institute to restrict to
 * @returns {Object} - Financial summary
 */
async function getFinancialSummary(batchId = null, tenantId = null) {
  // A batch is only ever reconciled inside its own institute: derive the tenant
  // from the batch when the caller gave one, and refuse the pair when they
  // disagree.
  if (batchId) {
    const batchRes = await pool.query('SELECT id, tenant_id FROM batches WHERE id = $1', [batchId]);
    if (batchRes.rows.length === 0) {
      throw new Error(`Batch ${batchId} not found`);
    }
    const batchTenant = Number(batchRes.rows[0].tenant_id) || 1;
    if (tenantId !== null && Number(tenantId) !== batchTenant) {
      throw new Error(`Batch ${batchId} not found`);
    }
    const res = await aggregateTenantPayments(pool, batchTenant, batchId);
    return res.rows[0];
  }

  if (tenantId !== null) {
    const res = await aggregateTenantPayments(pool, Number(tenantId) || 1);
    return res.rows[0];
  }

  // No institute given: one aggregate PER tenant rather than a single mixed one.
  const { listActiveTenantIds } = require('./quotaService');
  const ids = await listActiveTenantIds();
  const byTenant = [];
  for (const id of ids) {
    const res = await aggregateTenantPayments(pool, id);
    if (res.rows[0]) byTenant.push(res.rows[0]);
  }

  const num = (v) => (v === null || v === undefined ? 0 : Number(v));
  const totals = byTenant.reduce((acc, row) => ({
    total_students: acc.total_students + num(row.total_students),
    total_payments: acc.total_payments + num(row.total_payments),
    total_collected: acc.total_collected + num(row.total_collected),
    total_pending: acc.total_pending + num(row.total_pending),
    total_refunded: acc.total_refunded + num(row.total_refunded),
    completed_payments: acc.completed_payments + num(row.completed_payments),
    partial_payments: acc.partial_payments + num(row.partial_payments),
    pending_payments: acc.pending_payments + num(row.pending_payments),
    refunded_payments: acc.refunded_payments + num(row.refunded_payments),
  }), {
    total_students: 0, total_payments: 0, total_collected: 0, total_pending: 0,
    total_refunded: 0, completed_payments: 0, partial_payments: 0,
    pending_payments: 0, refunded_payments: 0,
  });

  return {
    ...totals,
    tenant_id: null,
    // Platform-wide rollup: NOT one institute's numbers. Read `by_tenant`.
    scope: 'platform',
    tenant_count: byTenant.length,
    by_tenant: byTenant,
  };
}

/**
 * True when the student has an installment overdue past its grace period — the
 * fee lock the grace-period cron enforces. Matches the cron's condition so a
 * newly-past-grace installment locks even before the cron marks it 'overdue'.
 * Credits never lift this lock; only paying the overdue installment does.
 */
async function isFeeLocked(client, batchId, userId, tenantId) {
  const r = await client.query(
    `SELECT 1 FROM fee_installments
      WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
        AND (status = 'overdue'
             OR (status IN ('pending', 'partial') AND CURRENT_DATE > (due_date + grace_period_days * INTERVAL '1 day')))
      LIMIT 1`,
    [batchId, userId, tenantId]
  );
  return r.rows.length > 0;
}

/**
 * Apply a positive payment (in paise) across unpaid/partial fee_installments FIFO.
 * Handles split counter payments (< installment amount) by marking 'partial' + paid_amount.
 */
async function applyPaymentToInstallments(client, {
  batchId,
  studentId,
  tenantId,
  paidPaise,
  paymentId = null,
  paymentMethod = 'cash',
  paidAt = new Date(),
  markAllPaid = false,
}) {
  if (!batchId || !studentId || !(paidPaise > 0)) return;
  const openRes = await client.query(
    `SELECT id, amount, COALESCE(paid_amount, 0) AS paid_amount, due_date, grace_period_days
       FROM fee_installments
      WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
        AND status IN ('pending', 'overdue', 'partial')
      ORDER BY due_date ASC, installment_number ASC, id ASC
      FOR UPDATE`,
    [batchId, studentId, tenantId]
  );
  let rem = Math.round(paidPaise);
  for (const row of openRes.rows) {
    const instTotal = toPaise(row.amount);
    const already = toPaise(row.paid_amount);
    const owed = Math.max(0, instTotal - already);
    if (markAllPaid || (owed > 0 && rem >= owed)) {
      const consume = markAllPaid ? owed : owed;
      rem = Math.max(0, rem - consume);
      await client.query(
        `UPDATE fee_installments
            SET status = 'paid',
                paid_amount = amount,
                paid_at = $1,
                payment_id = COALESCE($2, payment_id),
                payment_method = $3,
                updated_at = NOW()
          WHERE id = $4 AND tenant_id = $5`,
        [paidAt, paymentId, paymentMethod, row.id, tenantId]
      );
    } else if (rem > 0 && owed > 0) {
      const nextPaid = fromPaise(already + rem);
      rem = 0;
      await client.query(
        `UPDATE fee_installments
            SET status = 'partial',
                paid_amount = $1,
                payment_id = COALESCE($2, payment_id),
                payment_method = $3,
                updated_at = NOW()
          WHERE id = $4 AND tenant_id = $5`,
        [nextPaid, paymentId, paymentMethod, row.id, tenantId]
      );
      break;
    } else {
      break;
    }
  }
}

/**
 * Re-allocate total net paid (after refunds or adjustments) across all non-waived
 * fee_installments in order so refunded payments accurately roll settled EMIs back
 * to 'partial' or 'pending'/'overdue'.
 */
async function reconcileInstallmentsToNetPaid(client, {
  batchId,
  studentId,
  tenantId,
  netPaidPaise,
}) {
  if (!batchId || !studentId) return;
  const rowsRes = await client.query(
    `SELECT id, amount, due_date, grace_period_days
       FROM fee_installments
      WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
        AND status <> 'waived'
      ORDER BY installment_number ASC, due_date ASC, id ASC
      FOR UPDATE`,
    [batchId, studentId, tenantId]
  );
  let rem = Math.max(0, Math.round(Number(netPaidPaise) || 0));
  for (const row of rowsRes.rows) {
    const instPaise = toPaise(row.amount);
    if (instPaise > 0 && rem >= instPaise) {
      rem -= instPaise;
      await client.query(
        `UPDATE fee_installments
            SET status = 'paid',
                paid_amount = amount,
                paid_at = COALESCE(paid_at, NOW()),
                updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [row.id, tenantId]
      );
    } else if (rem > 0) {
      const partialAmt = fromPaise(rem);
      rem = 0;
      await client.query(
        `UPDATE fee_installments
            SET status = 'partial',
                paid_amount = $1,
                paid_at = NULL,
                payment_id = NULL,
                updated_at = NOW()
          WHERE id = $2 AND tenant_id = $3`,
        [partialAmt, row.id, tenantId]
      );
    } else {
      await client.query(
        `UPDATE fee_installments
            SET status = CASE
                  WHEN CURRENT_DATE > (due_date + grace_period_days * INTERVAL '1 day')::DATE THEN 'overdue'
                  ELSE 'pending'
                END,
                paid_amount = 0,
                paid_at = NULL,
                payment_id = NULL,
                payment_method = NULL,
                updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2`,
        [row.id, tenantId]
      );
    }
  }
}

module.exports = {
  recomputeStudentFinancials,
  resolveGrantedUnits,
  syncStudentFinancials,
  recordPayment,
  processRefund,
  generateIdempotencyKey,
  checkIdempotency,
  reconcileBatchFinancials,
  getFinancialSummary,
  isFeeLocked,
  applyPaymentToInstallments,
  reconcileInstallmentsToNetPaid,
};
