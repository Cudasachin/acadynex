'use strict';

/**
 * parent.js — PARENT PORTAL routes (flag: portal.parent).
 *
 * Every child read is server-side link-scoped: a parent sees ONLY students
 * with a parent_student_links row, and only the areas the link permits
 * (portalRules.canViewChild). Admin/sub_admin pass with tenant scoping.
 * Pure rules live in services/features/portalRules.js (no DB there).
 */

const express = require('express');
const router = express.Router();

const { numericIdParam, parseId } = require('../utils/params');
router.param('id', numericIdParam('id'));
router.param('teacherId', numericIdParam('teacherId'));
router.param('approvalId', numericIdParam('approvalId'));

const pool = require('../config/database');
const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, sameTenant } = require('../middleware/scope');

// Flag: featureFlags contract first, portalFlags fallback, fail-open last
// (missing flag row = enabled, same as the billing-slice semantics).
let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('portal.parent');
} catch (_) {
  try {
    flagCheck = require('../middleware/portalFlags').requirePortalFlag('portal.parent');
  } catch (_) { /* fail open */ }
}

// Audit: billing-slice auditLog first, portalAudit fallback, silent last.
// A parent reading a linked MINOR's record is DPDP/GDPR-relevant: log it.
let _audit = null;
try {
  _audit = require('../services/auditLog').auditLog;
} catch (_) {
  try {
    const { auditPortalAccess } = require('../services/features/portalAudit');
    _audit = (a) => auditPortalAccess({
      tenantId: a.tenantId, userId: a.actorId, action: a.action,
      entityType: a.entity, entityId: a.entityId, detail: a.meta,
    });
  } catch (_) { _audit = null; }
}
function logParent(fields) {
  if (!_audit) return;
  Promise.resolve(_audit(fields)).catch((e) => console.warn('⚠️ [parent] audit failed:', e.message));
}

const {
  canViewChild, canDecideFeeApproval, parseAmountToMinor,
  isValidCurrency, sanitizeMessageBody, attendancePct,
} = require('../services/features/portalRules');

const PARENT = ['parent', 'admin', 'sub_admin'];

// ── helpers ──────────────────────────────────────────────────────────────────

async function linkFor(parentId, studentId, tenantId) {
  const r = await pool.query(
    'SELECT * FROM parent_student_links WHERE parent_id = $1 AND student_id = $2 AND tenant_id = $3 LIMIT 1',
    [parentId, studentId, tenantId]
  );
  return r.rows[0] || null;
}

// Guards one child read: tenant match + link/permission check. Sends the error.
async function guardChild(req, res, studentId, area) {
  try {
    const s = await pool.query('SELECT id, name, email, role, tenant_id FROM users WHERE id = $1 LIMIT 1', [studentId]);
    if (!s.rows.length || !sameTenant(req.user, s.rows[0])) {
      res.status(404).json({ error: 'Not found' });
      return null;
    }
    const link = req.user.role === 'parent' ? await linkFor(req.user.id, studentId, tenantIdOf(req.user)) : null;
    const v = canViewChild(req.user, studentId, link, area);
    if (!v.ok) {
      console.warn(`🚫 [parent] ${req.user.id} denied ${area || 'view'} on student ${studentId}: ${v.reason}`);
      res.status(403).json({ error: v.reason || 'Access denied' });
      return null;
    }
    return { link, student: s.rows[0] };
  } catch (err) {
    console.error('❌ [parent] guard failed:', err.message);
    res.status(500).json({ error: 'Authorization check failed' });
    return null;
  }
}

async function studentBatchIds(studentId, tenantId) {
  const r = await pool.query(
    `SELECT batch_id FROM batch_students
      WHERE student_id = $1 AND tenant_id = $2 AND status IN ('active','deactivated','completed')`,
    [studentId, tenantId]
  );
  return r.rows.map((x) => x.batch_id);
}

function auditRead(req, studentId, area) {
  logParent({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: `parent.view.${area}`, entity: 'student', entityId: studentId, meta: { area } });
}

// ── children ─────────────────────────────────────────────────────────────────

router.get('/children', auth, flagCheck, authorize(...PARENT), requireManagerPermission('users', 'read'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    if (req.user.role === 'parent') {
      const r = await pool.query(
        `SELECT u.id, u.name, u.email, l.relationship, l.permissions
           FROM parent_student_links l JOIN users u ON u.id = l.student_id
          WHERE l.parent_id = $1 AND l.tenant_id = $2 ORDER BY u.name`,
        [req.user.id, tid]
      );
      return res.json(r.rows);
    }
    const r = await pool.query(
      `SELECT id, name, email FROM users WHERE tenant_id = $1 AND role = 'student' ORDER BY name LIMIT 200`,
      [tid]
    );
    return res.json(r.rows);
  } catch (err) {
    console.error('❌ [parent] GET /children failed:', err.message);
    return res.status(500).json({ error: 'Failed to load children' });
  }
});

// ── per-child reads ──────────────────────────────────────────────────────────

router.get('/children/:id/attendance', auth, flagCheck, authorize(...PARENT), requireManagerPermission('users', 'read'), async (req, res) => {
  try {
    const g = await guardChild(req, res, req.params.id, 'attendance');
    if (!g) return;
    const tid = tenantIdOf(req.user);
    const batches = await studentBatchIds(g.student.id, tid);
    let total = 0, attended = 0, recent = [];
    if (batches.length) {
      const t = await pool.query(
        `SELECT COUNT(*)::int AS c FROM live_classes WHERE batch_id = ANY($1) AND tenant_id = $2 AND status = 'completed'`,
        [batches, tid]
      );
      total = t.rows[0].c;
      const a = await pool.query(
        `SELECT COUNT(DISTINCT cp.class_id)::int AS c FROM class_participants cp
          JOIN live_classes lc ON lc.id = cp.class_id
         WHERE cp.user_id = $1 AND cp.tenant_id = $2 AND lc.batch_id = ANY($3)`,
        [g.student.id, tid, batches]
      );
      attended = a.rows[0].c;
      const r = await pool.query(
        `SELECT lc.id, lc.title, lc.scheduled_at, lc.status,
                (cp.class_id IS NOT NULL) AS attended
           FROM live_classes lc LEFT JOIN class_participants cp
             ON cp.class_id = lc.id AND cp.user_id = $1
          WHERE lc.batch_id = ANY($2) AND lc.tenant_id = $3
          ORDER BY lc.scheduled_at DESC LIMIT 10`,
        [g.student.id, batches, tid]
      );
      recent = r.rows;
    }
    auditRead(req, g.student.id, 'attendance');
    return res.json({ student: { id: g.student.id, name: g.student.name }, summary: { total, attended, pct: attendancePct(attended, total) }, recent });
  } catch (err) {
    console.error('❌ [parent] attendance failed:', err.message);
    return res.status(500).json({ error: 'Failed to load attendance' });
  }
});

router.get('/children/:id/grades', auth, flagCheck, authorize(...PARENT), requireManagerPermission('users', 'read'), async (req, res) => {
  try {
    const g = await guardChild(req, res, req.params.id, 'grades');
    if (!g) return;
    const r = await pool.query(
      `SELECT s.grade, s.letter_grade, s.feedback, s.graded_at, a.title AS assignment
         FROM assignment_submissions s JOIN assignments a ON a.id = s.assignment_id
        WHERE s.student_id = $1 AND s.grade IS NOT NULL
        ORDER BY s.graded_at DESC NULLS LAST LIMIT 50`,
      [g.student.id]
    );
    const nums = r.rows.map((x) => Number(x.grade)).filter(Number.isFinite);
    const avg = nums.length ? Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 100) / 100 : null;
    auditRead(req, g.student.id, 'grades');
    return res.json({ student: { id: g.student.id, name: g.student.name }, average: avg, count: nums.length, grades: r.rows });
  } catch (err) {
    console.error('❌ [parent] grades failed:', err.message);
    return res.status(500).json({ error: 'Failed to load grades' });
  }
});

router.get('/children/:id/fees', auth, flagCheck, authorize(...PARENT), requireManagerPermission('users', 'read'), async (req, res) => {
  try {
    const g = await guardChild(req, res, req.params.id, 'fees');
    if (!g) return;
    const tid = tenantIdOf(req.user);
    const r = await pool.query(
      `SELECT id, batch_id, amount, paid_amount, due_amount, payment_status, payment_method, payment_date
         FROM payments WHERE user_id = $1 AND tenant_id = $2 ORDER BY payment_date DESC LIMIT 50`,
      [g.student.id, tid]
    );
    const sum = (k) => r.rows.reduce((a, x) => a + (Number(x[k]) || 0), 0);
    auditRead(req, g.student.id, 'fees');
    return res.json({
      student: { id: g.student.id, name: g.student.name },
      totals: { paid: sum('paid_amount'), due: sum('due_amount') },
      payments: r.rows,
    });
  } catch (err) {
    console.error('❌ [parent] fees failed:', err.message);
    return res.status(500).json({ error: 'Failed to load fees' });
  }
});

router.get('/children/:id/classes', auth, flagCheck, authorize(...PARENT), requireManagerPermission('users', 'read'), async (req, res) => {
  try {
    const g = await guardChild(req, res, req.params.id, 'classes');
    if (!g) return;
    const tid = tenantIdOf(req.user);
    const batches = await studentBatchIds(g.student.id, tid);
    let classes = [];
    if (batches.length) {
      const r = await pool.query(
        `SELECT lc.id, lc.title, lc.scheduled_at, lc.duration, lc.status, lc.batch_id,
                b.name AS batch_name, lc.instructor_id, u.name AS instructor_name
           FROM live_classes lc JOIN batches b ON b.id = lc.batch_id
           LEFT JOIN users u ON u.id = lc.instructor_id
          WHERE lc.batch_id = ANY($1) AND lc.tenant_id = $2
          ORDER BY lc.scheduled_at DESC LIMIT 20`,
        [batches, tid]
      );
      classes = r.rows;
    }
    auditRead(req, g.student.id, 'classes');
    return res.json({ student: { id: g.student.id, name: g.student.name }, classes });
  } catch (err) {
    console.error('❌ [parent] classes failed:', err.message);
    return res.status(500).json({ error: 'Failed to load classes' });
  }
});

router.get('/children/:id/progress', auth, flagCheck, authorize(...PARENT), requireManagerPermission('users', 'read'), async (req, res) => {
  try {
    const g = await guardChild(req, res, req.params.id, 'grades');
    if (!g) return;
    const r = await pool.query(
      `SELECT bs.batch_id, b.name AS batch_name, c.title AS course_title, bs.progress, bs.status
         FROM batch_students bs JOIN batches b ON b.id = bs.batch_id
         LEFT JOIN courses c ON c.id = b.course_id
        WHERE bs.student_id = $1 AND bs.tenant_id = $2 ORDER BY b.name`,
      [g.student.id, tenantIdOf(req.user)]
    );
    const avg = r.rows.length ? Math.round(r.rows.reduce((a, x) => a + (Number(x.progress) || 0), 0) / r.rows.length) : 0;
    auditRead(req, g.student.id, 'progress');
    return res.json({ student: { id: g.student.id, name: g.student.name }, average: avg, batches: r.rows });
  } catch (err) {
    console.error('❌ [parent] progress failed:', err.message);
    return res.status(500).json({ error: 'Failed to load progress' });
  }
});

// ── fee approvals (pay-on-behalf) ────────────────────────────────────────────

router.post('/pay', auth, flagCheck, authorize(...PARENT), requireManagerPermission('payments', 'write'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const studentId = parseId(req.body?.student_id);
    if (!studentId) return res.status(400).json({ error: 'student_id is required' });
    // Link scope: a parent may only pay for a linked child (fees area).
    const g = await guardChild(req, res, studentId, req.user.role === 'parent' ? 'fees' : null);
    if (!g) return;
    let minor = Number.isInteger(req.body?.amount_minor) ? req.body.amount_minor : parseAmountToMinor(req.body?.amount);
    if (!Number.isSafeInteger(minor) || minor <= 0) return res.status(400).json({ error: 'Valid amount (minor units or decimal) is required' });
    const currency = (req.body?.currency || 'INR').toString().trim().toUpperCase();
    if (!isValidCurrency(currency)) return res.status(400).json({ error: 'currency must be a 3-letter ISO code' });
    const parentId = req.user.role === 'parent' ? req.user.id : (parseId(req.body?.parent_id) || req.user.id);
    const r = await pool.query(
      `INSERT INTO fee_approvals (tenant_id, student_id, parent_id, amount_minor, currency, purpose, status)
       VALUES ($1, $2, $3, $4, $5, $6, 'pending') RETURNING *`,
      [tid, studentId, parentId, minor, currency, (req.body?.purpose || '').toString().slice(0, 500) || null]
    );
    logParent({ tenantId: tid, actorId: req.user.id, action: 'parent.fee_approval.create', entity: 'fee_approval', entityId: r.rows[0].id, meta: { student_id: studentId, amount_minor: minor, currency } });
    console.log(`💰 [parent] fee_approval #${r.rows[0].id} pending: ${minor} ${currency} for student ${studentId}`);
    return res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error('❌ [parent] POST /pay failed:', err.message);
    return res.status(500).json({ error: 'Failed to create fee approval' });
  }
});

router.get('/approvals', auth, flagCheck, authorize(...PARENT), requireManagerPermission('payments', 'read'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const params = [tid];
    let where = 'f.tenant_id = $1';
    if (req.user.role === 'parent') {
      params.push(req.user.id);
      where += ` AND f.parent_id = $${params.length}`;
    } else if (req.query.status) {
      params.push(String(req.query.status));
      where += ` AND f.status = $${params.length}`;
    }
    const r = await pool.query(
      `SELECT f.*, s.name AS student_name, p.name AS parent_name
         FROM fee_approvals f LEFT JOIN users s ON s.id = f.student_id
         LEFT JOIN users p ON p.id = f.parent_id
        WHERE ${where} ORDER BY f.id DESC LIMIT 100`,
      params
    );
    return res.json(r.rows);
  } catch (err) {
    console.error('❌ [parent] GET /approvals failed:', err.message);
    return res.status(500).json({ error: 'Failed to load approvals' });
  }
});

// Admin decide endpoint: approve / reject (parent may only cancel own pending).
// requireManagerPermission (not requirePermission): the latter 403s every
// non-manager, which would lock parents out of their own cancel action.
router.patch('/approvals/:approvalId', auth, flagCheck, authorize('admin', 'sub_admin', 'parent'), requireManagerPermission('payments', 'write'), async (req, res) => {
  try {
    if (req.user.role === 'parent' && req.body?.action !== 'cancelled') {
      return res.status(403).json({ error: 'Parents may only cancel their own pending request' });
    }
    const r = await pool.query('SELECT * FROM fee_approvals WHERE id = $1 LIMIT 1', [req.params.approvalId]);
    if (!r.rows.length || !sameTenant(req.user, r.rows[0])) return res.status(404).json({ error: 'Not found' });
    const to = String(req.body?.action || '');
    if (!canDecideFeeApproval(req.user, r.rows[0], to)) {
      return res.status(400).json({ error: `Cannot move approval from ${r.rows[0].status} to ${to || '(none)'}` });
    }
    const u = await pool.query(
      `UPDATE fee_approvals SET status = $1, decided_by = $2, decided_at = NOW() WHERE id = $3 RETURNING *`,
      [to, req.user.id, r.rows[0].id]
    );
    logParent({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: `parent.fee_approval.${to}`, entity: 'fee_approval', entityId: u.rows[0].id, meta: { from: r.rows[0].status } });
    console.log(`✅ [parent] fee_approval #${u.rows[0].id} → ${to} by ${req.user.id}`);
    return res.json(u.rows[0]);
  } catch (err) {
    console.error('❌ [parent] PATCH /approvals failed:', err.message);
    return res.status(500).json({ error: 'Failed to decide approval' });
  }
});

// ── parent ↔ teacher messages (reuses `messages`; chat tables exist) ─────────

async function messageContext(req, res, teacherId) {
  const tid = tenantIdOf(req.user);
  const t = await pool.query(`SELECT id, name, email, role, tenant_id FROM users WHERE id = $1 LIMIT 1`, [teacherId]);
  if (!t.rows.length || !sameTenant(req.user, t.rows[0])) { res.status(404).json({ error: 'Not found' }); return null; }
  if (!['teacher', 'admin', 'sub_admin'].includes(t.rows[0].role)) { res.status(400).json({ error: 'Can only message a teacher' }); return null; }
  // Student context is derived server-side from links, never trusted from client.
  let studentId = parseId(req.query.student_id ?? req.body?.student_id);
  if (req.user.role === 'parent') {
    const links = await pool.query('SELECT student_id FROM parent_student_links WHERE parent_id = $1 AND tenant_id = $2', [req.user.id, tid]);
    const linked = links.rows.map((x) => x.student_id);
    if (!linked.length) { res.status(403).json({ error: 'No linked students' }); return null; }
    if (!studentId || !linked.includes(studentId)) studentId = linked[0];
    const g = await guardChild(req, res, studentId, 'messages');
    if (!g) return null;
    // Teacher must teach a batch the linked child is in.
    const batches = await studentBatchIds(studentId, tid);
    const ok = batches.length ? await pool.query(
      'SELECT 1 AS ok FROM batch_teachers WHERE batch_id = ANY($1) AND teacher_id = $2 AND tenant_id = $3 LIMIT 1',
      [batches, teacherId, tid]
    ) : { rows: [] };
    if (!ok.rows.length && t.rows[0].role === 'teacher') { res.status(403).json({ error: 'Teacher does not teach your child' }); return null; }
    return { teacher: t.rows[0], studentId };
  }
  return { teacher: t.rows[0], studentId };
}

router.get('/messages/:teacherId', auth, flagCheck, authorize(...PARENT), requireManagerPermission('users', 'read'), async (req, res) => {
  try {
    const ctx = await messageContext(req, res, req.params.teacherId);
    if (!ctx) return;
    const tid = tenantIdOf(req.user);
    const r = await pool.query(
      `SELECT id, sender_id, receiver_id, content AS body, is_read, created_at FROM messages
        WHERE tenant_id = $1 AND ((sender_id = $2 AND receiver_id = $3) OR (sender_id = $3 AND receiver_id = $2))
        ORDER BY created_at ASC LIMIT 100`,
      [tid, req.user.id, ctx.teacher.id]
    );
    await pool.query(
      `UPDATE messages SET is_read = true WHERE tenant_id = $1 AND sender_id = $2 AND receiver_id = $3 AND is_read = false`,
      [tid, ctx.teacher.id, req.user.id]
    );
    return res.json({ teacher: { id: ctx.teacher.id, name: ctx.teacher.name }, student_id: ctx.studentId, messages: r.rows });
  } catch (err) {
    console.error('❌ [parent] GET /messages failed:', err.message);
    return res.status(500).json({ error: 'Failed to load messages' });
  }
});

router.post('/messages/:teacherId', auth, flagCheck, authorize(...PARENT), requireManagerPermission('users', 'read'), async (req, res) => {
  try {
    const ctx = await messageContext(req, res, req.params.teacherId);
    if (!ctx) return;
    const clean = sanitizeMessageBody(req.body?.body);
    if (!clean.ok) return res.status(400).json({ error: clean.error });
    const r = await pool.query(
      `INSERT INTO messages (tenant_id, sender_id, receiver_id, content) VALUES ($1, $2, $3, $4)
       RETURNING id, sender_id, receiver_id, content AS body, is_read, created_at`,
      [tenantIdOf(req.user), req.user.id, ctx.teacher.id, clean.body]
    );
    logParent({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'parent.message.send', entity: 'message', entityId: r.rows[0].id, meta: { to: ctx.teacher.id, student_id: ctx.studentId } });
    return res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error('❌ [parent] POST /messages failed:', err.message);
    return res.status(500).json({ error: 'Failed to send message' });
  }
});

// ── highlights: latest class recordings for linked children ──────────────────

router.get('/highlights', auth, flagCheck, authorize(...PARENT), requireManagerPermission('users', 'read'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    let studentIds = [];
    if (req.user.role === 'parent') {
      const links = await pool.query('SELECT student_id, permissions FROM parent_student_links WHERE parent_id = $1 AND tenant_id = $2', [req.user.id, tid]);
      const only = parseId(req.query.student_id);
      for (const l of links.rows) {
        if (only && l.student_id !== only) continue;
        const v = canViewChild(req.user, l.student_id, l, 'classes');
        if (v.ok) studentIds.push(l.student_id);
      }
      if (!studentIds.length) return res.json([]);
    } else {
      const only = parseId(req.query.student_id);
      if (!only) return res.status(400).json({ error: 'student_id is required' });
      const g = await guardChild(req, res, only, null);
      if (!g) return;
      studentIds = [only];
    }
    const r = await pool.query(
      `SELECT cr.id, cr.class_id, cr.file_name, cr.file_path, cr.duration,
              lc.title AS class_title, lc.scheduled_at, bs.student_id
         FROM class_recordings cr
         JOIN live_classes lc ON lc.id = cr.class_id
         JOIN batch_students bs ON bs.batch_id = lc.batch_id
        WHERE bs.student_id = ANY($1) AND cr.tenant_id = $2 AND cr.is_accessible = true
        ORDER BY lc.scheduled_at DESC LIMIT 20`,
      [studentIds, tid]
    );
    studentIds.forEach((sid) => auditRead(req, sid, 'highlights'));
    return res.json(r.rows);
  } catch (err) {
    console.error('❌ [parent] GET /highlights failed:', err.message);
    return res.status(500).json({ error: 'Failed to load highlights' });
  }
});

module.exports = router;
