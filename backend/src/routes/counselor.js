/**
 * counselor.js — COUNSELOR DASHBOARD routes (flag: visa.tracking).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/counselor', require('./routes/counselor'));
 *
 * GET /dashboard = my visa cases + pending docs + assigned-student progress
 * summary. "Assigned students" = the students on my visa cases; their
 * progress comes from batch_students (one row per enrolment, progress 0-100).
 * SQL is deliberately simple: three small queries, no window functions.
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const pool = require('../config/database');
const { auth, authorize } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');

// Flag: featureFlags contract first, fail-open last (missing row = enabled).
let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('visa.tracking');
} catch (_) { /* fail open */ }

const STAFF = ['admin', 'sub_admin', 'teacher', 'channel_partner'];

router.get(
  '/dashboard',
  auth, flagCheck, authorize(...STAFF),
  async (req, res) => {
    try {
      const tid = tenantIdOf(req.user);
      const adminWide = (req.user.role === 'admin' || req.user.role === 'sub_admin') && req.query.mine !== 'true';
      const who = adminWide ? null : req.user.id;

      // (1) My visa cases (+ per-case milestone counts for a cheap progress %).
      const caseParams = [tid];
      let caseWhere = 'c.tenant_id = $1';
      if (who) { caseParams.push(who); caseWhere += ` AND c.counselor_id = $${caseParams.length}`; }
      const cases = await pool.query(
        `SELECT c.*, s.name AS student_name,
                (SELECT COUNT(*)::int FROM visa_milestones m WHERE m.case_id = c.id) AS milestones_total,
                (SELECT COUNT(*)::int FROM visa_milestones m WHERE m.case_id = c.id AND m.completed_at IS NOT NULL) AS milestones_done
           FROM visa_cases c LEFT JOIN users s ON s.id = c.student_id
          WHERE ${caseWhere} ORDER BY c.id DESC LIMIT 100`,
        caseParams
      );

      // (2) Pending documents on those cases.
      const docParams = [tid];
      let docWhere = "c.tenant_id = $1 AND d.status = 'pending'";
      if (who) { docParams.push(who); docWhere += ` AND c.counselor_id = $${docParams.length}`; }
      const docs = await pool.query(
        `SELECT d.*, s.name AS student_name, c.country, c.visa_type
           FROM visa_documents d
           JOIN visa_cases c ON c.id = d.case_id
           LEFT JOIN users s ON s.id = c.student_id
          WHERE ${docWhere} ORDER BY d.id DESC LIMIT 100`,
        docParams
      );

      // (3) Progress summary for the students on those cases, via batch_students.
      const stuParams = [tid];
      let stuWhere = 'bs.tenant_id = $1';
      if (who) { stuParams.push(who); stuWhere += ` AND bs.student_id IN (SELECT student_id FROM visa_cases WHERE counselor_id = $${stuParams.length} AND tenant_id = $1)`; }
      const students = await pool.query(
        `SELECT bs.student_id, u.name AS student_name,
                COUNT(*)::int AS batches, AVG(bs.progress)::float AS avg_progress
           FROM batch_students bs JOIN users u ON u.id = bs.student_id
          WHERE ${stuWhere} AND bs.status IN ('active','deactivated','completed')
          GROUP BY bs.student_id, u.name ORDER BY u.name LIMIT 100`,
        stuParams
      );

      const openCases = cases.rows.filter((c) => !['approved', 'rejected', 'cancelled'].includes(c.status)).length;
      console.log(`🧭 [counselor] dashboard for ${req.user.id}: ${cases.rows.length} cases, ${docs.rows.length} pending docs, ${students.rows.length} students`);
      return res.json({
        cases: cases.rows,
        pending_docs: docs.rows,
        students: students.rows.map((s) => ({ ...s, avg_progress: s.avg_progress === null ? 0 : Math.round(s.avg_progress) })),
        summary: { cases: cases.rows.length, open_cases: openCases, pending_docs: docs.rows.length, students: students.rows.length },
      });
    } catch (err) {
      console.error('❌ [counselor] GET /dashboard failed:', err.message);
      return res.status(500).json({ error: 'Failed to load counselor dashboard' });
    }
  }
);

module.exports = router;
