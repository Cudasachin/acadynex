/**
 * branchController.js — Multi-Branch Franchise & Sub-Center Controller
 *
 * Provides enterprise management across multiple coaching centers:
 *   - Multi-branch switcher & centralized metrics
 *   - Branch-level fee collection & batch analytics
 *   - Inter-branch student transfers with full audit trail
 *
 * Tenancy: `branches`, `branch_transfers`, `batches`, `users`, `payments` and
 * `demo_requests` all carry `tenant_id` (011_tenancy.sql), so every statement
 * here is constrained by it. Branches are the unit an institute is *organised
 * into*, so a second institute's branch list, revenue roll-up and transfer log
 * must be invisible to the first — the MD dashboard previously read
 * `FROM branches b` with no predicate at all, which leaked both the branch
 * roster and the per-branch ₹ across institutes.
 */

'use strict';

const pool = require('../config/database');
const { tenantIdOf, tenantClause } = require('../middleware/scope');

/**
 * List all branches.
 */
exports.getAllBranches = async (req, res) => {
  try {
    // $1 is the caller's tenant and is reused by every subquery; the tenantClause
    // helper supplies the outer predicate in the house idiom.
    const tenant = tenantIdOf(req.user);
    const params = [tenant];
    const t = tenantClause(req, 'b', params);
    if (!t) return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });

    const result = await pool.query(
      // payments.branch_id is not written by any insert path yet, so revenue is attributed
      // through the owning batch and COALESCE keeps working once that column is populated.
      // Every subquery is tenant-pinned as well: the outer predicate only proves
      // the branch is ours, not that the money / students counted into it are.
      `SELECT b.*,
              (SELECT COUNT(*) FROM users u
                WHERE u.branch_id = b.id AND u.role = 'student' AND u.tenant_id = $1) AS student_count,
              (SELECT COUNT(*) FROM batches bt
                WHERE bt.branch_id = b.id AND bt.is_active = true AND bt.tenant_id = $1) AS active_batch_count,
              (SELECT COALESCE(SUM(p.amount), 0)
                 FROM payments p
                 JOIN batches pb ON p.batch_id = pb.id
                WHERE COALESCE(p.branch_id, pb.branch_id) = b.id
                  AND p.payment_status = 'completed'
                  AND p.tenant_id = $1
                  AND pb.tenant_id = $1) AS total_revenue
         FROM branches b
        WHERE ${t}
        ORDER BY b.id ASC`,
      params
    );

    res.json({
      branches: result.rows.map(b => ({
        ...b,
        student_count: parseInt(b.student_count, 10),
        active_batch_count: parseInt(b.active_batch_count, 10),
        total_revenue: parseFloat(b.total_revenue)
      }))
    });
  } catch (err) {
    console.error('[BRANCHES] Get all branches error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve branches' });
  }
};

/**
 * Multi-Branch Master Dashboard for Managing Directors.
 * Aggregates revenue, admissions pipeline, active batches, and faculty by branch.
 */
exports.getBranchDashboard = async (req, res) => {
  try {
    const tenant = tenantIdOf(req.user);

    const aggRes = await pool.query(
      `SELECT b.id, b.name, b.code, b.city, b.is_active,
              COALESCE(rev.total_revenue, 0) AS total_revenue,
              COALESCE(rev.payment_count, 0)::int AS payment_count,
              COALESCE(st.students, 0)::int AS students,
              COALESCE(bt.active_batches, 0)::int AS active_batches,
              COALESCE(ld.pending_leads, 0)::int AS pending_leads
         FROM branches b
         LEFT JOIN (
           SELECT COALESCE(p.branch_id, pb.branch_id) AS branch_id,
                  SUM(p.amount) AS total_revenue,
                  COUNT(p.id) AS payment_count
             FROM payments p
             JOIN batches pb ON p.batch_id = pb.id
            WHERE p.payment_status = 'completed' AND p.tenant_id = $1 AND pb.tenant_id = $1
            GROUP BY COALESCE(p.branch_id, pb.branch_id)
         ) rev ON rev.branch_id = b.id
         LEFT JOIN (
           SELECT branch_id, COUNT(*) AS students
             FROM users
            WHERE role = 'student' AND tenant_id = $1 AND branch_id IS NOT NULL
            GROUP BY branch_id
         ) st ON st.branch_id = b.id
         LEFT JOIN (
           SELECT branch_id, COUNT(*) AS active_batches
             FROM batches
            WHERE is_active = true AND tenant_id = $1 AND branch_id IS NOT NULL
            GROUP BY branch_id
         ) bt ON bt.branch_id = b.id
         LEFT JOIN (
           SELECT branch_id, COUNT(*) AS pending_leads
             FROM demo_requests
            WHERE status = 'pending' AND tenant_id = $1 AND branch_id IS NOT NULL
            GROUP BY branch_id
         ) ld ON ld.branch_id = b.id
        WHERE b.tenant_id = $1
        ORDER BY b.id ASC`,
      [tenant]
    );

    const branchStats = aggRes.rows.map((branch) => ({
      id: branch.id,
      name: branch.name,
      code: branch.code,
      city: branch.city,
      isActive: branch.is_active,
      totalRevenue: parseFloat(branch.total_revenue),
      totalPayments: parseInt(branch.payment_count, 10),
      studentCount: parseInt(branch.students, 10),
      activeBatchCount: parseInt(branch.active_batches, 10),
      pendingLeadsCount: parseInt(branch.pending_leads, 10),
    }));

    // Global summary — across THIS tenant's branches only.
    const totalRev = branchStats.reduce((sum, b) => sum + b.totalRevenue, 0);
    const totalStudents = branchStats.reduce((sum, b) => sum + b.studentCount, 0);
    const totalBatches = branchStats.reduce((sum, b) => sum + b.activeBatchCount, 0);

    res.json({
      summary: {
        totalRevenue: totalRev,
        totalStudents: totalStudents,
        totalActiveBatches: totalBatches,
        branchCount: branchStats.length,
        tenantId: tenant
      },
      branches: branchStats
    });
  } catch (err) {
    console.error('[BRANCHES] Dashboard error:', err.message);
    res.status(500).json({ error: 'Failed to generate branch analytics' });
  }
};

/**
 * Create a new branch.
 */
exports.createBranch = async (req, res) => {
  try {
    const { name, code, address, city, phone, email } = req.body;
    if (!name || !code) {
      return res.status(400).json({ error: 'Branch name and code are required' });
    }

    const cleanCode = code.trim().toUpperCase();
    const tenant = tenantIdOf(req.user);

    // Uniqueness is checked per tenant, which is the rule an institute expects
    // ("my second centre is HQ-02"). NOTE: branches.code is still UNIQUE across
    // the whole table (004_enterprise_features.sql predates tenancy), so a code
    // already used by another institute surfaces as 23505 and is reported below
    // rather than as a silently successful create. Re-making that constraint
    // (tenant_id, code) is a schema change and is flagged for the main thread.
    const existing = await pool.query(
      'SELECT 1 FROM branches WHERE code = $1 AND tenant_id = $2',
      [cleanCode, tenant]
    );
    if (existing.rows.length > 0) {
      return res.status(409).json({ error: 'Branch code already in use' });
    }

    const result = await pool.query(
      `INSERT INTO branches (name, code, address, city, phone, email, is_active, active, tenant_id)
       VALUES ($1, $2, $3, $4, $5, $6, true, true, $7)
       RETURNING *`,
      [name.trim(), cleanCode, address || null, city || null, phone || null, email || null, tenant]
    );

    res.status(201).json({ branch: result.rows[0], message: 'Branch created successfully' });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(409).json({ error: 'Branch code already in use' });
    }
    console.error('[BRANCHES] Create branch error:', err.message);
    res.status(500).json({ error: 'Failed to create branch' });
  }
};

/**
 * Update an existing branch.
 */
exports.updateBranch = async (req, res) => {
  try {
    const { id } = req.params;
    const { name, address, city, phone, email, is_active } = req.body;

    // Tenant pinned in the WHERE, so a foreign branch id updates zero rows and
    // returns the same 404 as a branch that does not exist — no existence leak.
    const result = await pool.query(
      `UPDATE branches
          SET name = COALESCE($1, name),
              address = COALESCE($2, address),
              city = COALESCE($3, city),
              phone = COALESCE($4, phone),
              email = COALESCE($5, email),
              is_active = COALESCE($6, is_active),
              active = COALESCE($6, active),
              updated_at = NOW()
        WHERE id = $7 AND tenant_id = $8
        RETURNING *`,
      [name, address, city, phone, email, is_active, id, tenantIdOf(req.user)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Branch not found' });
    }

    res.json({ branch: result.rows[0], message: 'Branch updated successfully' });
  } catch (err) {
    console.error('[BRANCHES] Update branch error:', err.message);
    res.status(500).json({ error: 'Failed to update branch' });
  }
};

/**
 * Inter-Branch Student Transfer.
 * Moves a student between branches with complete historical audit trail.
 */
exports.transferStudent = async (req, res) => {
  const client = await pool.connect();
  try {
    const { studentId, toBranchId, reason } = req.body;
    const adminId = req.user.id;
    const tenant = tenantIdOf(req.user);

    if (!studentId || !toBranchId) {
      return res.status(400).json({ error: 'Student ID and target branch ID are required' });
    }

    await client.query('BEGIN');

    // Verify student exists — and is ours. Reading another institute's student
    // and rewriting their branch_id would move a person between centres that do
    // not belong to the caller.
    const studentRes = await client.query(
      'SELECT id, name, branch_id, tenant_id FROM users WHERE id = $1 AND tenant_id = $2',
      [studentId, tenant]
    );
    if (studentRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Student not found' });
    }

    const currentBranchId = studentRes.rows[0].branch_id;
    if (String(currentBranchId) === String(toBranchId)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Student is already enrolled in this branch' });
    }

    // Verify destination branch exists — in this tenant. A cross-tenant branch id
    // is answered with the same 404 as a missing one.
    const targetBranchRes = await client.query(
      'SELECT name FROM branches WHERE id = $1 AND is_active = true AND tenant_id = $2',
      [toBranchId, tenant]
    );
    if (targetBranchRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Target branch does not exist or is inactive' });
    }

    // The branch the student is LEAVING must be ours too, otherwise the audit row
    // records a from_branch belonging to a different institute.
    if (currentBranchId) {
      const fromBranchRes = await client.query(
        'SELECT 1 AS ok FROM branches WHERE id = $1 AND tenant_id = $2',
        [currentBranchId, tenant]
      );
      if (fromBranchRes.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Student not found' });
      }
    }

    // Log the transfer
    await client.query(
      `INSERT INTO branch_transfers
         (student_id, from_branch_id, to_branch_id, transferred_by, reason, tenant_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [studentId, currentBranchId, toBranchId, adminId, reason || 'Inter-branch re-allocation', tenant]
    );

    // Update student's branch_id
    await client.query(
      'UPDATE users SET branch_id = $1 WHERE id = $2 AND tenant_id = $3',
      [toBranchId, studentId, tenant]
    );

    await client.query('COMMIT');

    res.json({
      message: `Student successfully transferred to ${targetBranchRes.rows[0].name}`,
      studentId,
      fromBranchId: currentBranchId,
      toBranchId
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[BRANCHES] Transfer student error:', err.message);
    res.status(500).json({ error: 'Failed to process student transfer' });
  } finally {
    client.release();
  }
};

/**
 * Get transfer history for a student or branch.
 */
exports.getTransferHistory = async (req, res) => {
  try {
    const { studentId, branchId } = req.query;

    const params = [];
    const t = tenantClause(req, 'bt', params);
    if (!t) return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });

    let query = `
      SELECT bt.*,
             u.name AS student_name,
             u.email AS student_email,
             b_from.name AS from_branch_name,
             b_to.name AS to_branch_name,
             admin_u.name AS transferred_by_name
        FROM branch_transfers bt
        JOIN users u ON bt.student_id = u.id AND u.tenant_id = bt.tenant_id
   LEFT JOIN branches b_from ON bt.from_branch_id = b_from.id
        JOIN branches b_to ON bt.to_branch_id = b_to.id
   LEFT JOIN users admin_u ON bt.transferred_by = admin_u.id
       WHERE ${t}
    `;

    if (studentId) {
      params.push(studentId);
      query += ` AND bt.student_id = $${params.length}`;
    }
    if (branchId) {
      params.push(branchId);
      query += ` AND (bt.from_branch_id = $${params.length} OR bt.to_branch_id = $${params.length})`;
    }

    query += ' ORDER BY bt.transferred_at DESC LIMIT 100';

    const result = await pool.query(query, params);
    res.json({ transfers: result.rows });
  } catch (err) {
    console.error('[BRANCHES] Transfer history error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve transfer history' });
  }
};
