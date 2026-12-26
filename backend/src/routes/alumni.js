/**
 * alumni.js — ALUMNI PORTAL routes (flag: portal.alumni).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/alumni', require('./routes/alumni'));
 *
 * Directory + own profile upsert + job board + mentorship requests.
 * Pure rules live in services/features/alumniVisaRules.js (no DB there).
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam, parseId } = require('../utils/params');
router.param('id', numericIdParam('id'));
router.param('jobId', numericIdParam('jobId'));
router.param('reqId', numericIdParam('reqId'));

const pool = require('../config/database');
const { auth, authorize } = require('../middleware/auth');
const { tenantIdOf, sameTenant } = require('../middleware/scope');
const { canTransitionMentorship, canDecideMentorship } = require('../services/features/alumniVisaRules');

// Flag: featureFlags contract first, fail-open last (missing row = enabled).
let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('portal.alumni');
} catch (_) { /* fail open */ }

// Audit: billing-slice auditLog first, silent last. Best-effort, never throws.
let _audit = null;
try {
  _audit = require('../services/auditLog').auditLog;
} catch (_) { _audit = null; }
function logAudit(fields) {
  if (!_audit) return;
  Promise.resolve(_audit(fields)).catch((e) => console.warn('⚠️ [alumni] audit failed:', e.message));
}

function isPrivileged(user) {
  const r = String(user?.role || '').toLowerCase();
  return r === 'admin' || r === 'sub_admin';
}

// ── directory ──────────────────────────────────────────────────────────────

router.get('/directory', auth, flagCheck, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const params = [tid];
    let where = 'a.tenant_id = $1';
    if (String(req.query.mentor_only || '').toLowerCase() === 'true') {
      where += ' AND a.is_mentor = true';
    }
    if (req.query.q) {
      params.push(`%${String(req.query.q).slice(0, 80)}%`);
      where += ` AND (u.name ILIKE $${params.length} OR a.headline ILIKE $${params.length})`;
    }
    const r = await pool.query(
      `SELECT a.id, a.user_id, u.name, a.graduation_year, a.headline, a.is_mentor
         FROM alumni_profiles a JOIN users u ON u.id = a.user_id
        WHERE ${where} ORDER BY a.is_mentor DESC, u.name LIMIT 200`,
      params
    );
    return res.json(r.rows);
  } catch (err) {
    console.error('❌ [alumni] GET /directory failed:', err.message);
    return res.status(500).json({ error: 'Failed to load directory' });
  }
});

// ── own profile ────────────────────────────────────────────────────────────

router.get('/profile/me', auth, flagCheck, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT * FROM alumni_profiles WHERE user_id = $1 AND tenant_id = $2 LIMIT 1',
      [req.user.id, tenantIdOf(req.user)]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'No alumni profile yet' });
    return res.json(r.rows[0]);
  } catch (err) {
    console.error('❌ [alumni] GET /profile/me failed:', err.message);
    return res.status(500).json({ error: 'Failed to load profile' });
  }
});

router.put('/profile', auth, flagCheck, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const year = req.body?.graduation_year === null || req.body?.graduation_year === ''
      ? null
      : Number.parseInt(req.body?.graduation_year, 10);
    if (req.body?.graduation_year !== null && req.body?.graduation_year !== '' && req.body?.graduation_year !== undefined
        && (!Number.isInteger(year) || year < 1950 || year > 2100)) {
      return res.status(400).json({ error: 'graduation_year must be between 1950 and 2100' });
    }
    const headline = (req.body?.headline ?? '').toString().slice(0, 500) || null;
    const isMentor = req.body?.is_mentor === true;
    const r = await pool.query(
      `INSERT INTO alumni_profiles (tenant_id, user_id, graduation_year, headline, is_mentor)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE SET graduation_year = $3, headline = $4, is_mentor = $5
       RETURNING *`,
      [tid, req.user.id, Number.isInteger(year) ? year : null, headline, isMentor]
    );
    logAudit({ tenantId: tid, actorId: req.user.id, action: 'alumni.profile.upsert', entity: 'alumni_profile', entityId: r.rows[0].id, meta: { is_mentor: isMentor } });
    console.log(`🎓 [alumni] profile upsert for user ${req.user.id} (mentor=${isMentor})`);
    return res.json(r.rows[0]);
  } catch (err) {
    console.error('❌ [alumni] PUT /profile failed:', err.message);
    return res.status(500).json({ error: 'Failed to save profile' });
  }
});

// ── job board ──────────────────────────────────────────────────────────────

router.get('/jobs', auth, flagCheck, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const params = [tid];
    let where = 'j.tenant_id = $1';
    if (req.query.active !== undefined && req.query.active !== '') {
      params.push(String(req.query.active).toLowerCase() === 'true');
      where += ` AND j.active = $${params.length}`;
    }
    const r = await pool.query(
      `SELECT j.*, u.name AS posted_by_name FROM job_posts j
        LEFT JOIN users u ON u.id = j.posted_by
       WHERE ${where} ORDER BY j.id DESC LIMIT 100`,
      params
    );
    return res.json(r.rows);
  } catch (err) {
    console.error('❌ [alumni] GET /jobs failed:', err.message);
    return res.status(500).json({ error: 'Failed to load jobs' });
  }
});

// Posting a job is an alumni action, not user management: any signed-in member
// may post, and ownJobOr404 restricts edits/deletes to the poster or an admin.
// The old requireManagerPermission('users','write') here was the wrong module and
// inconsistently blocked permission-less sub_admins while letting students post.
router.post('/jobs', auth, flagCheck, async (req, res) => {
  try {
    const title = (req.body?.title || '').toString().trim().slice(0, 300);
    if (!title) return res.status(400).json({ error: 'title is required' });
    const closesAt = req.body?.closes_at ? new Date(req.body.closes_at) : null;
    if (req.body?.closes_at && Number.isNaN(closesAt.getTime())) {
      return res.status(400).json({ error: 'closes_at must be a valid datetime' });
    }
    const r = await pool.query(
      `INSERT INTO job_posts (tenant_id, posted_by, title, description, closes_at, active)
       VALUES ($1, $2, $3, $4, $5, true) RETURNING *`,
      [tenantIdOf(req.user), req.user.id, title, (req.body?.description || '').toString().slice(0, 5000) || null, closesAt]
    );
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'alumni.job.create', entity: 'job_post', entityId: r.rows[0].id, meta: { title } });
    console.log(`💼 [alumni] job #${r.rows[0].id} posted by ${req.user.id}`);
    return res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error('❌ [alumni] POST /jobs failed:', err.message);
    return res.status(500).json({ error: 'Failed to post job' });
  }
});

router.get('/jobs/:jobId', auth, flagCheck, async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT j.*, u.name AS posted_by_name FROM job_posts j
        LEFT JOIN users u ON u.id = j.posted_by WHERE j.id = $1 LIMIT 1`,
      [req.params.jobId]
    );
    if (!r.rows.length || !sameTenant(req.user, r.rows[0])) return res.status(404).json({ error: 'Not found' });
    return res.json(r.rows[0]);
  } catch (err) {
    console.error('❌ [alumni] GET /jobs/:jobId failed:', err.message);
    return res.status(500).json({ error: 'Failed to load job' });
  }
});

async function ownJobOr404(req, res) {
  const r = await pool.query('SELECT * FROM job_posts WHERE id = $1 LIMIT 1', [req.params.jobId]);
  if (!r.rows.length || !sameTenant(req.user, r.rows[0])) {
    res.status(404).json({ error: 'Not found' });
    return null;
  }
  if (!isPrivileged(req.user) && String(r.rows[0].posted_by) !== String(req.user.id)) {
    res.status(403).json({ error: 'Only the poster or an admin may change this job' });
    return null;
  }
  return r.rows[0];
}

router.put('/jobs/:jobId', auth, flagCheck, async (req, res) => {
  try {
    const job = await ownJobOr404(req, res);
    if (!job) return;
    const title = req.body?.title !== undefined ? req.body.title.toString().trim().slice(0, 300) : job.title;
    if (!title) return res.status(400).json({ error: 'title is required' });
    const u = await pool.query(
      `UPDATE job_posts SET title = $1, description = $2, closes_at = $3, active = $4 WHERE id = $5 RETURNING *`,
      [
        title,
        req.body?.description !== undefined ? req.body.description.toString().slice(0, 5000) || null : job.description,
        req.body?.closes_at !== undefined ? (req.body.closes_at ? new Date(req.body.closes_at) : null) : job.closes_at,
        req.body?.active !== undefined ? req.body.active === true : job.active,
        job.id,
      ]
    );
    console.log(`✏️ [alumni] job #${job.id} updated by ${req.user.id}`);
    return res.json(u.rows[0]);
  } catch (err) {
    console.error('❌ [alumni] PUT /jobs/:jobId failed:', err.message);
    return res.status(500).json({ error: 'Failed to update job' });
  }
});

router.delete('/jobs/:jobId', auth, flagCheck, async (req, res) => {
  try {
    const job = await ownJobOr404(req, res);
    if (!job) return;
    await pool.query('DELETE FROM job_posts WHERE id = $1', [job.id]);
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'alumni.job.delete', entity: 'job_post', entityId: job.id });
    console.log(`🗑️ [alumni] job #${job.id} deleted by ${req.user.id}`);
    return res.json({ ok: true, id: job.id });
  } catch (err) {
    console.error('❌ [alumni] DELETE /jobs/:jobId failed:', err.message);
    return res.status(500).json({ error: 'Failed to delete job' });
  }
});

// ── mentorship ─────────────────────────────────────────────────────────────

router.post('/mentorship', auth, flagCheck, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const mentorId = parseId(req.body?.mentor_id);
    if (!mentorId) return res.status(400).json({ error: 'mentor_id is required' });
    if (String(mentorId) === String(req.user.id)) {
      return res.status(400).json({ error: 'You cannot mentor yourself' });
    }
    const m = await pool.query(
      'SELECT user_id FROM alumni_profiles WHERE user_id = $1 AND tenant_id = $2 AND is_mentor = true LIMIT 1',
      [mentorId, tid]
    );
    if (!m.rows.length) return res.status(400).json({ error: 'That user is not an available mentor' });
    const dup = await pool.query(
      `SELECT id FROM mentorship_requests WHERE mentee_id = $1 AND mentor_id = $2 AND tenant_id = $3 AND status = 'pending' LIMIT 1`,
      [req.user.id, mentorId, tid]
    );
    if (dup.rows.length) return res.status(400).json({ error: 'A pending request to this mentor already exists' });
    const r = await pool.query(
      `INSERT INTO mentorship_requests (tenant_id, mentee_id, mentor_id, status)
       VALUES ($1, $2, $3, 'pending') RETURNING *`,
      [tid, req.user.id, mentorId]
    );
    logAudit({ tenantId: tid, actorId: req.user.id, action: 'alumni.mentorship.request', entity: 'mentorship_request', entityId: r.rows[0].id, meta: { mentor_id: mentorId } });
    console.log(`🤝 [alumni] mentorship #${r.rows[0].id}: mentee ${req.user.id} → mentor ${mentorId}`);
    return res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error('❌ [alumni] POST /mentorship failed:', err.message);
    return res.status(500).json({ error: 'Failed to request mentorship' });
  }
});

router.get('/mentorship', auth, flagCheck, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const role = String(req.query.role || 'all').toLowerCase();
    const params = [tid, req.user.id];
    let where = 'm.tenant_id = $1 AND (m.mentee_id = $2 OR m.mentor_id = $2)';
    if (role === 'mentee') where = 'm.tenant_id = $1 AND m.mentee_id = $2';
    if (role === 'mentor') where = 'm.tenant_id = $1 AND m.mentor_id = $2';
    if (isPrivileged(req.user) && role === 'all' && req.query.mine !== 'true') {
      where = 'm.tenant_id = $1';
    }
    if (req.query.status) {
      params.push(String(req.query.status));
      where += ` AND m.status = $${params.length}`;
    }
    const r = await pool.query(
      `SELECT m.*, e.name AS mentee_name, o.name AS mentor_name
         FROM mentorship_requests m
         LEFT JOIN users e ON e.id = m.mentee_id
         LEFT JOIN users o ON o.id = m.mentor_id
        WHERE ${where} ORDER BY m.id DESC LIMIT 100`,
      params
    );
    return res.json(r.rows);
  } catch (err) {
    console.error('❌ [alumni] GET /mentorship failed:', err.message);
    return res.status(500).json({ error: 'Failed to load mentorship requests' });
  }
});

router.patch(
  '/mentorship/:reqId',
  auth, flagCheck,
  authorize('student', 'teacher', 'admin', 'sub_admin', 'channel_partner', 'parent'),
  async (req, res) => {
    try {
      const r = await pool.query('SELECT * FROM mentorship_requests WHERE id = $1 LIMIT 1', [req.params.reqId]);
      if (!r.rows.length || !sameTenant(req.user, r.rows[0])) return res.status(404).json({ error: 'Not found' });
      const to = String(req.body?.action || '');
      if (!canTransitionMentorship(r.rows[0].status, to)) {
        return res.status(400).json({ error: `Cannot move request from ${r.rows[0].status} to ${to || '(none)'}` });
      }
      if (!canDecideMentorship(req.user, r.rows[0], to)) {
        return res.status(403).json({ error: 'Only the mentor may accept/decline; the mentee may cancel' });
      }
      const u = await pool.query('UPDATE mentorship_requests SET status = $1 WHERE id = $2 RETURNING *', [to, r.rows[0].id]);
      logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: `alumni.mentorship.${to}`, entity: 'mentorship_request', entityId: u.rows[0].id, meta: { from: r.rows[0].status } });
      console.log(`✅ [alumni] mentorship #${u.rows[0].id} → ${to} by ${req.user.id}`);
      return res.json(u.rows[0]);
    } catch (err) {
      console.error('❌ [alumni] PATCH /mentorship/:reqId failed:', err.message);
      return res.status(500).json({ error: 'Failed to decide mentorship request' });
    }
  }
);

module.exports = router;
