/**
 * scope.js — shared data-access checks.
 *
 * `tenant_id` now exists on every tenant-owned table (migration 011/012), and
 * `auth` puts `req.user.tenant_id` on the request, so this module is the single
 * choke point where tenancy is enforced: `tenantClause()` builds the predicate
 * and `sameTenant()` is the guard. Batch-level checks were already correct for
 * staff and students; what they cannot cover is anything not reached through a
 * batch — admin-wide lists, per-tenant settings, cache keys and background
 * jobs. Those are what must call these helpers.
 *
 * Roles: admin (owner), sub_admin (treated as admin by middleware/auth),
 * teacher (assigned to batches), channel_partner (regional batches),
 * student (own rows only), demo student.
 */

'use strict';

const pool = require('../config/database');

function isPrivileged(user) {
  return user.role === 'admin' || user.role === 'sub_admin';
}

/** The tenant a request belongs to. Defaults to 1 (the single-tenant install). */
function tenantIdOf(user) {
  return Number(user?.tenant_id) || 1;
}

/** True only when both principals are in the same tenant. */
function sameTenant(user, row) {
  return tenantIdOf(user) === (Number(row?.tenant_id) || 1);
}

/**
 * SQL fragment builder for hand-written queries:
 *
 *   const t = tenantClause(req, 'b', params);   // -> 'b.tenant_id = $3'
 *   params.push(req.user.tenant_id);
 *   query += ` WHERE ${t} AND ...`;
 *
 * Returns null when the caller is not tenant-bound, so a missed conversion
 * fails loudly at the call site rather than silently returning every tenant's
 * rows. Push onto `params` happens inside so the placeholder stays in order.
 */
function tenantClause(req, alias, params) {
  const tenantId = tenantIdOf(req.user);
  if (!tenantId) return null;
  params.push(tenantId);
  return `${alias || 't'}.tenant_id = $${params.length}`;
}

/** Guard for single-row loads: fetch the row, then call this before using it. */
function assertSameTenant(req, row) {
  if (!row) return { ok: false, status: 404, error: 'Not found' };
  if (!sameTenant(req.user, row)) {
    // Same message as not-found on purpose: a different tenant's row must not be
    // distinguishable from a row that does not exist.
    return { ok: false, status: 404, error: 'Not found' };
  }
  return { ok: true };
}


/** Does this staff member own / work with this batch? */
async function canAccessBatch(user, batchId) {
  if (!batchId) return false;

  // Privileged short-circuit is the only branch that skips a query, so it is the
  // one where a second tenant's admin could otherwise reach the first tenant's
  // batch. Staff and student paths below are already joined through per-batch
  // membership rows, which cannot cross tenants by construction.
  if (isPrivileged(user)) {
    const t = await pool.query('SELECT tenant_id FROM batches WHERE id = $1', [batchId]);
    return t.rows.length > 0 && tenantIdOf(user) === (Number(t.rows[0].tenant_id) || 1);
  }

  if (user.role === 'teacher') {
    const r = await pool.query(
      'SELECT 1 AS ok FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2 AND tenant_id = $3 LIMIT 1',
      [batchId, user.id, tenantIdOf(user)]
    );
    return r.rows.length > 0;
  }

  if (user.role === 'channel_partner') {
    const r = await pool.query(
      'SELECT 1 AS ok FROM channel_partner_batches WHERE batch_id = $1 AND partner_id = $2 AND tenant_id = $3 LIMIT 1',
      [batchId, user.id, tenantIdOf(user)]
    );
    return r.rows.length > 0;
  }

  if (user.role === 'student' || user.is_demo) {
    const r = await pool.query(
      `SELECT 1 AS ok FROM batch_students
        WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
          AND status IN ('active','deactivated','completed') LIMIT 1`,
      [batchId, user.id, tenantIdOf(user)]
    );
    return r.rows.length > 0;
  }

  return false;
}

/**
 * The LIST counterpart of `canAccessBatch`: a SQL fragment that restricts a
 * `FROM batches <alias>` query to exactly the rows that user may see.
 *
 * Both are required. `canAccessBatch` guards one batch reached by id, but the
 * list endpoints (`GET /batches`, `/batches/live`, …) built their own query and
 * only ever added a tenant predicate — so a teacher's cohort picker listed
 * every batch in the institute, including the ones a colleague teaches. Keeping
 * the membership rules in one place is the point: a change to `canAccessBatch`
 * that forgets this function re-opens the leak.
 *
 * Returns '' for admin/sub_admin, who legitimately see the whole tenant, so
 * their queries and cache entries are unchanged. An unrecognised role gets a
 * false predicate rather than no predicate.
 *
 * Pushes its own values onto `params`, so the placeholder stays in order.
 */
function batchVisibilitySql(user, alias, params) {
  if (!user) return ' AND 1 = 0';
  if (isPrivileged(user)) return '';

  const a = alias || 'b';
  let table;
  let column;
  let extra = '';

  if (user.role === 'teacher') {
    table = 'batch_teachers';
    column = 'teacher_id';
  } else if (user.role === 'channel_partner') {
    table = 'channel_partner_batches';
    column = 'partner_id';
  } else if (user.role === 'student' || user.is_demo) {
    table = 'batch_students';
    column = 'student_id';
    extra = ` AND status IN ('active','deactivated','completed')`;
  } else {
    return ' AND 1 = 0';
  }

  params.push(user.id, tenantIdOf(user));
  return ` AND ${a}.id IN (SELECT batch_id FROM ${table} WHERE ${column} = $${params.length - 1} AND tenant_id = $${params.length}${extra})`;
}

/**
 * May this user read student `studentId`'s academic record?
 * Students and demo accounts only see themselves; staff only see students who
 * share one of their batches.
 */
async function canViewStudent(user, studentId) {
  if (!studentId) return false;
  if (isPrivileged(user)) {
    // Same reasoning as canAccessBatch: an admin of tenant A must not read a
    // tenant B student's record.
    const t = await pool.query('SELECT tenant_id FROM users WHERE id = $1', [studentId]);
    if (!t.rows.length) return false;
    return tenantIdOf(user) === (Number(t.rows[0].tenant_id) || 1);
  }
  if (String(user.id) === String(studentId)) return true;

  if (user.role === 'student' || user.is_demo) return false;

  // Explicit role branch: anything not recognised is denied. A catch-all here
  // previously let an unknown role read any student by matching the partner
  // query shape.
  let sql;
  if (user.role === 'teacher') {
    sql = `SELECT 1 AS ok
             FROM batch_students bs
             JOIN batch_teachers bt ON bt.batch_id = bs.batch_id
            WHERE bs.student_id = $1 AND bt.teacher_id = $2 LIMIT 1`;
  } else if (user.role === 'channel_partner') {
    sql = `SELECT 1 AS ok
             FROM batch_students bs
             JOIN channel_partner_batches cpb ON cpb.batch_id = bs.batch_id
            WHERE bs.student_id = $1 AND cpb.partner_id = $2 LIMIT 1`;
  } else {
    return false;
  }

  const r = await pool.query(sql, [studentId, user.id]);
  return r.rows.length > 0;
}

/** Resolve a batch_student row to its batch id (so membership can be checked). */
async function batchIdForBatchStudent(batchStudentId) {
  const r = await pool.query(
    'SELECT batch_id, student_id, tenant_id FROM batch_students WHERE id = $1',
    [batchStudentId]
  );
  return r.rows[0] || null;
}

/**
 * Express middleware factory for routes keyed by an enrolled-student row id
 * (`:batch_student_id`). Used by the class-units endpoints, which previously
 * took the id from the URL with only `auth` in front of them — any logged-in
 * account could read any other student's credit balance and attendance history.
 */
function requireBatchStudentScope() {
  return async (req, res, next) => {
    try {
      const row = await batchIdForBatchStudent(req.params.batch_student_id);
      if (!row) return res.status(404).json({ error: 'Enrollment not found' });

      // Another institute's enrolment answers exactly like a missing one, so the
      // id space is not a way to learn which accounts exist elsewhere.
      if (!sameTenant(req.user, row)) {
        return res.status(404).json({ error: 'Enrollment not found' });
      }

      if (String(req.user.id) === String(row.student_id)) return next();
      // `isPrivileged` alone was the hole: an admin of institute B is not an
      // administrator of institute A's enrolments. canAccessBatch checks the
      // batch's tenant for privileged roles, so this stays the only door.
      if (await canAccessBatch(req.user, row.batch_id)) return next();

      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    } catch (error) {
      console.error('Scope check failed:', error.message);
      return res.status(500).json({ error: 'Authorization check failed' });
    }
  };
}

/** Middleware factory for routes where the batch id sits in the URL path. */
function requireBatchScope(paramName = 'batch_id') {
  return async (req, res, next) => {
    try {
      if (await canAccessBatch(req.user, req.params[paramName])) return next();
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    } catch (error) {
      console.error('Batch scope check failed:', error.message);
      return res.status(500).json({ error: 'Authorization check failed' });
    }
  };
}

/**
 * Read a per-tenant setting with the global row as fallback, so a tenant that
 * has not overridden anything still sees the deployment defaults.
 */
async function getTenantSetting(tenantId, key, fallback = null) {
  const r = await pool.query(
    `SELECT value FROM system_settings WHERE key = $1 AND (tenant_id = $2 OR tenant_id = 1)
      ORDER BY tenant_id DESC LIMIT 1`,
    [key, Number(tenantId) || 1]
  );
  return r.rows.length ? r.rows[0].value : fallback;
}

module.exports = {
  isPrivileged,
  tenantIdOf,
  sameTenant,
  tenantClause,
  assertSameTenant,
  getTenantSetting,
  canAccessBatch,
  batchVisibilitySql,
  canViewStudent,
  batchIdForBatchStudent,
  requireBatchStudentScope,
  requireBatchScope,
};
