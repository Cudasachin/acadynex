/**
 * Insight endpoints for the dashboard grids.
 *
 * `/peek` is the drawer's one round trip. Access is decided here with the same
 * scope helpers the list endpoints use, so a caller can never peek a record
 * they could not already see in a list.
 */
'use strict';

const pool = require('../config/database');
const { tenantIdOf, canViewStudent } = require('../middleware/scope');
const { studentPeek, batchPeek, staffPeek } = require('../services/insights/peek');

function parseId(raw) {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

async function userPeek(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Not found' });

    const tenantId = tenantIdOf(req.user);
    const target = await pool.query(
      'SELECT role FROM users WHERE id = $1 AND tenant_id = $2',
      [id, tenantId]
    );
    if (target.rows.length === 0) return res.status(404).json({ error: 'Not found' });

    // Students are gated by the same rule as the list (tenant, shared batch or
    // assigned batch). Staff rows are only reachable by the staff-scoped
    // callers the route already allows, so the tenant check above is the gate.
    let payload;
    if (target.rows[0].role === 'student') {
      const allowed = await canViewStudent(req.user, id);
      if (!allowed) return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      payload = await studentPeek(tenantId, id);
    } else {
      payload = await staffPeek(tenantId, id);
    }

    if (!payload) return res.status(404).json({ error: 'Not found' });
    return res.json(payload);
  } catch (error) {
    console.error('userPeek error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
}

async function batchPeekHandler(req, res) {
  try {
    const id = parseId(req.params.id);
    if (!id) return res.status(404).json({ error: 'Not found' });

    const payload = await batchPeek(tenantIdOf(req.user), id);
    if (!payload) return res.status(404).json({ error: 'Not found' });
    return res.json(payload);
  } catch (error) {
    console.error('batchPeek error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
}

/**
 * A student's story, read from the teacher/admin roster. The batch scope check
 * already ran as middleware; this confirms the student is actually IN that
 * batch, so a scoped caller cannot read an unrelated student by pairing their
 * own batch id with someone else's user id.
 */
async function rosterPeek(req, res) {
  try {
    const batchId = parseId(req.params.id);
    const studentId = parseId(req.params.student_id ?? req.params.studentId);
    if (!batchId || !studentId) return res.status(404).json({ error: 'Not found' });

    const member = await pool.query(
      `SELECT 1 FROM batch_students
        WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
        LIMIT 1`,
      [batchId, studentId, tenantIdOf(req.user)]
    );
    if (member.rows.length === 0) return res.status(404).json({ error: 'Not found' });

    const payload = await studentPeek(tenantIdOf(req.user), studentId);
    if (!payload) return res.status(404).json({ error: 'Not found' });
    return res.json(payload);
  } catch (error) {
    console.error('rosterPeek error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
}

module.exports = { userPeek, batchPeek: batchPeekHandler, rosterPeek };
