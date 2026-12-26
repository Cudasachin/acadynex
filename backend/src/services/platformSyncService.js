/**
 * Platform Synchronization Service
 * 
 * CENTRALIZED ORCHESTRATION for all data synchronization across the platform.
 * 
 * PURPOSE:
 * When ANY mutation occurs (user deletion, student removal, batch changes, payments),
 * this service ensures ALL dependent systems are updated consistently.
 * 
 * KEY PRINCIPLES:
 * 1. ALL mutations happen within database transactions
 * 2. ALL dependent data is updated atomically
 * 3. ALL cache invalidations happen automatically
 * 4. ALL real-time updates are emitted
 * 5. ALL changes are logged for audit
 * 
 * USE THIS SERVICE FOR:
 * - User deletion with full cascade
 * - Student removal from batch
 * - Batch updates affecting multiple students
 * - Financial recalculations
 * - Data consistency repairs
 */

const pool = require('../config/database');
const cache = require('../utils/cache');
const { maskEmail } = require('../utils/privacy');
const { listActiveTenantIds } = require('./quotaService');

/** Which institute owns a batch? 1 when the row is missing (the deployment default). */
async function batchTenantOf(client, batchId) {
  const res = await client.query('SELECT tenant_id FROM batches WHERE id = $1', [batchId]);
  return res.rows.length ? (Number(res.rows[0].tenant_id) || 1) : 1;
}

/**
 * Tenancy: this service is the cascade engine — a delete here touches every
 * tenant-owned table at once, so it runs strictly inside ONE institute. The
 * institute is taken from the row being deleted (users.tenant_id / batches.tenant_id)
 * and cross-checked against the actor's, and every archive INSERT stamps
 * tenant_id so the audit trail says which institute the money belonged to.
 */

/**
 * Delete a user with FULL platform-wide synchronization.
 * 
 * This is the ONLY safe way to delete a user.
 * It handles:
 * - Archiving payment history for financial reporting
 * - Archiving enrollment history
 * - Removing from all batches
 * - Cleaning up class participation records
 * - Invalidating all caches
 * - Emitting real-time events
 * - Preserving audit trail
 * 
 * @param {number} userId - User ID to delete
 * @param {number} deletedBy - Admin user ID performing the deletion
 * @param {string} reason - Reason for deletion (for audit log)
 * @returns {Object} - Deletion summary
 */
async function deleteUserWithSync(userId, deletedBy, reason = 'Admin deletion', actorTenantId = null) {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    
    // Get user details for archiving
    const userRes = await client.query(
      'SELECT * FROM users WHERE id = $1',
      [userId]
    );
    
    if (userRes.rows.length === 0) {
      throw new Error('User not found');
    }
    
    const user = userRes.rows[0];
    const userTenant = Number(user.tenant_id) || 1;

    // Tenancy: the caller's institute (routes/admin.js passes tenantIdOf(req.user)
    // after its own assertSameTenant check) is the authority. A mismatch is
    // refused here rather than archived, because everything below is a cascade of
    // DELETEs across this person's rows.
    if (actorTenantId !== null && actorTenantId !== undefined
        && Number(actorTenantId) !== userTenant) {
      throw new Error('User not found');
    }
    
    // Prevent deleting admin accounts
    if (user.role === 'admin') {
      throw new Error('Cannot delete admin accounts');
    }
    
    console.log(`[PlatformSync] Starting deletion cascade for user ${userId} (${maskEmail(user.email)}) in tenant ${userTenant}`);
    
    // ============================================================
    // 1. ARCHIVE PAYMENT HISTORY
    // ============================================================
    // Preserve all payment records for financial reporting
    const paymentsRes = await client.query(
      `SELECT p.*, b.name as batch_name, c.title as course_title
       FROM payments p
       LEFT JOIN batches b ON p.batch_id = b.id AND b.tenant_id = p.tenant_id
       LEFT JOIN courses c ON p.course_id = c.id AND c.tenant_id = p.tenant_id
       WHERE p.user_id = $1 AND p.tenant_id = $2`,
      [userId, userTenant]
    );
    
    for (const payment of paymentsRes.rows) {
      await client.query(
        `INSERT INTO payment_audit_archive (
          original_payment_id, user_id, user_email, user_name,
          batch_id, batch_name, course_id, course_title,
          amount, payment_method, payment_status, transaction_id,
          payment_date, total_fee, paid_amount, due_amount,
          classes_unlocked, notes, payment_notes,
          archived_by, deletion_context, tenant_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)`,
        [
          payment.id, payment.user_id, user.email, user.name,
          payment.batch_id, payment.batch_name, payment.course_id, payment.course_title,
          payment.amount, payment.payment_method, payment.payment_status, payment.transaction_id,
          payment.payment_date, payment.total_fee, payment.paid_amount, payment.due_amount,
          payment.classes_unlocked, payment.notes, payment.payment_notes,
          deletedBy, reason, Number(payment.tenant_id) || userTenant
        ]
      );
    }
    
    console.log(`[PlatformSync] Archived ${paymentsRes.rows.length} payment records`);
    
    // ============================================================
    // 2. ARCHIVE BATCH ENROLLMENTS
    // ============================================================
    const enrollmentsRes = await client.query(
      `SELECT bs.*, b.name as batch_name, u.email as student_email, u.name as student_name
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id AND b.tenant_id = bs.tenant_id
       JOIN users u ON bs.student_id = u.id AND u.tenant_id = bs.tenant_id
       WHERE bs.student_id = $1 AND bs.tenant_id = $2`,
      [userId, userTenant]
    );
    
    for (const enrollment of enrollmentsRes.rows) {
      await client.query(
        `INSERT INTO batch_students_archive (
          original_batch_student_id, batch_id, batch_name,
          student_id, student_email, student_name,
          enrolled_at, enrolled_by, status,
          total_units, remaining_units, granted_units, used_units,
          total_course_price, paid_amount, due_amount,
          payment_status, access_status,
          archive_reason, archived_by, tenant_id
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)`,
        [
          enrollment.id, enrollment.batch_id, enrollment.batch_name,
          enrollment.student_id, enrollment.student_email, enrollment.student_name,
          enrollment.enrolled_at, enrollment.enrolled_by, enrollment.status,
          enrollment.total_units, enrollment.remaining_units, enrollment.granted_units, enrollment.used_units,
          enrollment.total_course_price, enrollment.paid_amount, enrollment.due_amount,
          enrollment.payment_status, enrollment.access_status,
          'user_deletion', deletedBy, Number(enrollment.tenant_id) || userTenant
        ]
      );
    }
    
    console.log(`[PlatformSync] Archived ${enrollmentsRes.rows.length} enrollment records`);
    
    // ============================================================
    // 3. GET AFFECTED BATCHES FOR STATISTICS UPDATE
    // ============================================================
    const affectedBatches = [...new Set(enrollmentsRes.rows.map(e => e.batch_id))];
    
    // ============================================================
    // 4. DELETE FROM BATCH_TEACHERS (if teacher)
    // ============================================================
    if (user.role === 'teacher') {
      const teacherBatchesRes = await client.query(
        'DELETE FROM batch_teachers WHERE teacher_id = $1 AND tenant_id = $2 RETURNING batch_id',
        [userId, userTenant]
      );
      console.log(`[PlatformSync] Removed teacher from ${teacherBatchesRes.rows.length} batches`);
    }
    
    // ============================================================
    // 5. CLEAN UP CLASS PARTICIPATION
    // ============================================================
    // The FK has ON DELETE CASCADE, but let's log it
    const participationRes = await client.query(
      'DELETE FROM class_participants WHERE user_id = $1 AND tenant_id = $2 RETURNING id',
      [userId, userTenant]
    );
    console.log(`[PlatformSync] Removed ${participationRes.rows.length} class participation records`);
    
    // ============================================================
    // 6. CLEAN UP UNIT CONSUMPTION (via batch_students cascade)
    // ============================================================
    // class_unit_consumption references batch_students which will cascade
    
    // ============================================================
    // 7. CLEAN UP CHAT MESSAGES (soft delete or anonymize)
    // ============================================================
    await client.query(
      `UPDATE batch_chat_messages 
       SET message = '[Message deleted - user removed]', is_deleted = true
       WHERE user_id = $1 AND tenant_id = $2`,
      [userId, userTenant]
    );
    
    // ============================================================
    // 8. CLEAN UP NOTIFICATIONS
    // ============================================================
    await client.query('DELETE FROM notifications WHERE user_id = $1 AND tenant_id = $2', [userId, userTenant]);
    
    // ============================================================
    // 9. CLEAN UP MESSAGES
    // ============================================================
    await client.query(
      `DELETE FROM messages
        WHERE tenant_id = $2
          AND (sender_id = $1 OR receiver_id = $1)`,
      [userId, userTenant]
    );
    
    // ============================================================
    // 10. CLEAN UP USER SESSIONS
    // ============================================================
    await client.query('DELETE FROM user_sessions WHERE user_id = $1 AND tenant_id = $2', [userId, userTenant]);
    
    // ============================================================
    // 11. CLEAN UP H5P RESULTS
    // ============================================================
    await client.query('DELETE FROM h5p_content_results WHERE user_id = $1 AND tenant_id = $2', [userId, userTenant]);
    await client.query('DELETE FROM h5p_content_access WHERE user_id = $1 AND tenant_id = $2', [userId, userTenant]);
    
    // ============================================================
    // 12. CLEAN UP STUDY MATERIAL ACCESS
    // ============================================================
    await client.query('DELETE FROM study_material_access WHERE user_id = $1 AND tenant_id = $2', [userId, userTenant]);
    
    // ============================================================
    // 13. CLEAN UP DEMO REQUESTS
    // ============================================================
    // Set demo_user_id to NULL for demo requests referencing this user
    await client.query(
      'UPDATE demo_requests SET demo_user_id = NULL WHERE demo_user_id = $1 AND tenant_id = $2',
      [userId, userTenant]
    );
    
    // ============================================================
    // 14. CLEAN UP ASSIGNMENT SUBMISSIONS
    // ============================================================
    // Archive or delete - depends on business requirement
    // For now, we'll keep the submissions but anonymize
    await client.query(
      `UPDATE assignment_submissions 
       SET content = '[Submission archived - user deleted]'
       WHERE student_id = $1 AND tenant_id = $2`,
      [userId, userTenant]
    );
    
    // ============================================================
    // 15. DELETE USER
    // ============================================================
    await client.query('DELETE FROM users WHERE id = $1', [userId]);
    
    console.log(`[PlatformSync] User ${userId} deleted`);
    
    // ============================================================
    // 16. COMMIT TRANSACTION
    // ============================================================
    await client.query('COMMIT');
    
    // ============================================================
    // 17. INVALIDATE CACHES
    // ============================================================
    cache.invalidate(`user:${userId}`);
    cache.invalidate(`student-batches:${userId}`);
    cache.invalidate(`my-classes:${userId}`);
    cache.invalidate('batches:');
    cache.invalidate('users:');
    for (const batchId of affectedBatches) {
      cache.invalidate(`batch:${batchId}`);
      cache.invalidate(`batch-students:${batchId}`);
    }
    
    // ============================================================
    // 18. EMIT REAL-TIME EVENTS
    // ============================================================
    try {
      const { getIo } = require('../utils/socketInstance');
      const io = getIo();
      if (io) {
        // Notify the deleted user (in case they have a session)
        io.to(`user-${userId}`).emit('account-deleted', { message: 'Your account has been deleted' });
        
        // Notify admins
        io.to('admins').emit('user-deleted', { userId, email: user.email });
        
        // Notify affected batches
        for (const batchId of affectedBatches) {
          io.to(`batch-${batchId}`).emit('batch-updated', { batchId });
        }
      }
    } catch (socketError) {
      console.error('[PlatformSync] Socket emit error:', socketError.message);
    }
    
    return {
      success: true,
      userId,
      email: user.email,
      role: user.role,
      paymentsArchived: paymentsRes.rows.length,
      enrollmentsArchived: enrollmentsRes.rows.length,
      affectedBatches,
    };
    
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('[PlatformSync] Delete user error:', error);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Remove a student from a batch with full synchronization.
 * 
 * Handles:
 * - Archiving enrollment history
 * - Recalculating batch statistics
 * - Invalidating caches
 * - Emitting real-time events
 * 
 * @param {number} batchId - Batch ID
 * @param {number} studentId - Student ID
 * @param {number} removedBy - Admin user ID performing the removal
 * @param {string} reason - Reason for removal
 * @returns {Object} - Removal summary
 */
async function removeStudentFromBatchWithSync(batchId, studentId, removedBy, reason = 'Admin removal', actorTenantId = null) {
  const client = await pool.connect();
  
  try {
    await client.query('BEGIN');
    
    // Get enrollment details for archiving — the batch is the tenant authority,
    // and the caller's institute (when given) has to agree with it.
    const enrollmentRes = await client.query(
      `SELECT bs.*, b.name as batch_name, b.tenant_id as batch_tenant_id,
              u.email as student_email, u.name as student_name
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id AND b.tenant_id = bs.tenant_id
       JOIN users u ON bs.student_id = u.id
       WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.tenant_id = $3`,
      [batchId, studentId, Number(actorTenantId) || (await batchTenantOf(client, batchId))]
    );
    
    if (enrollmentRes.rows.length === 0) {
      throw new Error('Student not enrolled in this batch');
    }
    
    const enrollment = enrollmentRes.rows[0];
    const enrollmentTenant = Number(enrollment.tenant_id) || Number(enrollment.batch_tenant_id) || 1;

    // A caller that states an institute may not remove a student from another
    // institute's batch; the enrollment lookup above is already tenant-pinned, so
    // this is the second, explicit refusal.
    if (actorTenantId !== null && actorTenantId !== undefined
        && Number(actorTenantId) !== enrollmentTenant) {
      throw new Error('Student not enrolled in this batch');
    }
    
    // Archive the enrollment
    await client.query(
      `INSERT INTO batch_students_archive (
        original_batch_student_id, batch_id, batch_name,
        student_id, student_email, student_name,
        enrolled_at, enrolled_by, status,
        total_units, remaining_units, granted_units, used_units,
        total_course_price, paid_amount, due_amount,
        payment_status, access_status,
        archive_reason, archived_by, tenant_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)`,
      [
        enrollment.id, enrollment.batch_id, enrollment.batch_name,
        enrollment.student_id, enrollment.student_email, enrollment.student_name,
        enrollment.enrolled_at, enrollment.enrolled_by, enrollment.status,
        enrollment.total_units, enrollment.remaining_units, enrollment.granted_units, enrollment.used_units,
        enrollment.total_course_price, enrollment.paid_amount, enrollment.due_amount,
        enrollment.payment_status, enrollment.access_status,
        reason, removedBy, enrollmentTenant
      ]
    );
    
    // Remove from batch_students
    await client.query(
      'DELETE FROM batch_students WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3',
      [batchId, studentId, enrollmentTenant]
    );
    
    await client.query('COMMIT');
    
    // Invalidate caches
    cache.invalidate(`student-batches:${studentId}`);
    cache.invalidate(`my-classes:${studentId}`);
    cache.invalidate(`batch:${batchId}`);
    cache.invalidate(`batch-students:${batchId}`);
    cache.invalidate('batches:');
    
    // Emit real-time events
    try {
      const { getIo } = require('../utils/socketInstance');
      const io = getIo();
      if (io) {
        io.to(`user-${studentId}`).emit('batch-removed', { batchId });
        io.to(`batch-${batchId}`).emit('student-removed', { studentId });
      }
    } catch (socketError) {
      console.error('[PlatformSync] Socket emit error:', socketError.message);
    }
    
    return {
      success: true,
      batchId,
      studentId,
      enrollmentArchived: true,
    };
    
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Repair data inconsistencies across the platform.
 *
 * Checks for and fixes:
 * - Orphan records
 * - Mismatched totals
 * - Stale cache references
 *
 * Tenancy: these are DELETE statements over whole tables, so they used to run
 * once for the entire server — institute A's repair could delete rows that
 * belonged to institute B's import that was mid-flight. The repair now iterates
 * the active tenants explicitly (quotaService.listActiveTenantIds()) and applies
 * each cleanup inside one institute, so progress on one tenant is not lost when
 * another throws, and no statement is ever tenant-free. Pass `tenantIds` to
 * repair a single institute (routes/admin.js should pass tenantIdOf(req.user)).
 *
 * @param {Object} options - { tenantIds?: number[] }
 * @returns {Object} - Repair summary
 */
async function repairDataConsistency(options = {}) {
  const client = await pool.connect();
  const results = {
    orphansRemoved: 0,
    totalsRecomputed: 0,
    cacheInvalidated: 0,
    errors: [],
    byTenant: [],
  };
  
  try {
    const tenants = Array.isArray(options.tenantIds) && options.tenantIds.length
      ? options.tenantIds.map((t) => Number(t) || 1)
      : await listActiveTenantIds();

    // Check for orphan records (platform view: the view has no tenant axis, so it
    // is a gate, not a work list — the work list is built per tenant below).
    const orphanCheck = await client.query('SELECT * FROM orphan_records');

    if (orphanCheck.rows.length > 0) {
      console.log(`[PlatformSync] Found ${orphanCheck.rows.length} orphan records across ${tenants.length} tenant(s)`);

      for (const tenantId of tenants) {
        const one = { tenant_id: tenantId, orphansRemoved: 0, error: null };

        try {
          // Clean orphan batch_students (users deleted but records remain)
          const orphanStudents = await client.query(
            `DELETE FROM batch_students
             WHERE tenant_id = $1
               AND student_id NOT IN (SELECT id FROM users WHERE deleted_at IS NULL)
             RETURNING id`,
            [tenantId]
          );
          one.orphansRemoved += orphanStudents.rowCount;

          // Clean orphan class_participants
          const orphanParticipants = await client.query(
            `DELETE FROM class_participants
             WHERE tenant_id = $1
               AND user_id NOT IN (SELECT id FROM users WHERE deleted_at IS NULL)
             RETURNING id`,
            [tenantId]
          );
          one.orphansRemoved += orphanParticipants.rowCount;

          // Clean orphan unit consumption
          const orphanUnits = await client.query(
            `DELETE FROM class_unit_consumption cuc
             WHERE cuc.tenant_id = $1
               AND cuc.batch_student_id NOT IN (SELECT id FROM batch_students)
             RETURNING cuc.id`,
            [tenantId]
          );
          one.orphansRemoved += orphanUnits.rowCount;
        } catch (tenantErr) {
          // One institute's repair failing must not abort the others, and must
          // not be reported as a success either.
          one.error = tenantErr.message;
          results.errors.push(`tenant ${tenantId}: ${tenantErr.message}`);
        }

        results.orphansRemoved += one.orphansRemoved;
        results.byTenant.push(one);
      }
    }
    
    // Invalidate all caches to force fresh data
    cache.invalidate('batches:');
    cache.invalidate('users:');
    results.cacheInvalidated = 1;
    
    return results;
    
  } catch (error) {
    results.errors.push(error.message);
    throw error;
  } finally {
    client.release();
  }
}

/**
 * Run full platform consistency check.
 *
 * Tenancy: the counts are reported per institute (iterating
 * listActiveTenantIds()) as well as overall, so a chain of institutes on one
 * server can see WHICH branch is broken instead of getting one mixed number.
 *
 * @param {Object} options - { tenantIds?: number[] }
 * @returns {Object} - Consistency report
 */
async function checkPlatformConsistency(options = {}) {
  const client = await pool.connect();
  
  try {
    // Run the consistency check function
    const consistencyRes = await client.query('SELECT * FROM check_data_consistency()');
    
    // Check for orphan records
    const orphanRes = await client.query('SELECT * FROM orphan_records');

    const tenants = Array.isArray(options.tenantIds) && options.tenantIds.length
      ? options.tenantIds.map((t) => Number(t) || 1)
      : await listActiveTenantIds();

    // Same three orphan shapes as repairDataConsistency, counted per institute.
    const perTenant = [];
    for (const tenantId of tenants) {
      const counts = await client.query(
        `SELECT
           (SELECT COUNT(*) FROM batch_students bs
             WHERE bs.tenant_id = $1
               AND bs.student_id NOT IN (SELECT id FROM users WHERE deleted_at IS NULL)) AS orphan_enrollments,
           (SELECT COUNT(*) FROM batch_students bs
             WHERE bs.tenant_id = $1
               AND bs.batch_id NOT IN (SELECT id FROM batches)) AS orphan_batch_links,
           (SELECT COUNT(*) FROM class_participants cp
             WHERE cp.tenant_id = $1
               AND cp.user_id NOT IN (SELECT id FROM users WHERE deleted_at IS NULL)) AS orphan_participants,
           (SELECT COUNT(*) FROM class_unit_consumption cuc
             WHERE cuc.tenant_id = $1
               AND cuc.batch_student_id NOT IN (SELECT id FROM batch_students)) AS orphan_units`,
        [tenantId]
      );
      const row = counts.rows[0] || {};
      perTenant.push({
        tenant_id: tenantId,
        orphan_enrollments: Number(row.orphan_enrollments) || 0,
        orphan_batch_links: Number(row.orphan_batch_links) || 0,
        orphan_participants: Number(row.orphan_participants) || 0,
        orphan_units: Number(row.orphan_units) || 0,
      });
    }

    return {
      checks: consistencyRes.rows,
      orphanCount: orphanRes.rowCount,
      orphans: orphanRes.rows.slice(0, 20), // First 20 orphans
      // Platform-wide (every institute on this server), then broken down.
      tenants_checked: perTenant.length,
      orphans_by_tenant: perTenant,
      overallStatus: orphanRes.rowCount === 0 ? 'HEALTHY' : 'NEEDS_REPAIR',
    };
    
  } finally {
    client.release();
  }
}

module.exports = {
  deleteUserWithSync,
  removeStudentFromBatchWithSync,
  repairDataConsistency,
  checkPlatformConsistency,
};
