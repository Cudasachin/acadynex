/**
 * ncrf.js — NCRF + CERT-SEALS routes (flag: certs.ncrf).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/ncrf', require('./routes/ncrf'));
 *
 * Existing ACAD verify (routes/certificates.js) is untouched; this adds
 * credit accumulation/transfer, seal rendering data (tenant_seals), and a
 * verify-logging endpoint the public verify page can call.
 */

'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, canViewStudent } = require('../middleware/scope');
const svc = require('../services/ncrfService');

let flagCheck = (req, res, next) => next();
try { flagCheck = require('../services/featureFlags').requireFlag('certs.ncrf'); } catch (_) { /* fail open */ }

let _audit = null;
try { _audit = require('../services/auditLog').auditLog; } catch (_) { _audit = null; }
function logAudit(f) {
  if (!_audit) return;
  Promise.resolve(_audit(f)).catch((e) => console.warn('⚠️ [ncrf] audit failed:', e.message));
}

const staffWrite = [auth, flagCheck, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('certificates', 'write')];
const adminOnly = [auth, flagCheck, authorize('admin', 'sub_admin'), requireManagerPermission('certificates', 'write')];

router.post('/credits', ...staffWrite, async (req, res) => {
  try {
    const row = await svc.accumulate(tenantIdOf(req.user), req.body || {});
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'certs.ncrf.accumulate', entity: 'ncrf_credit', entityId: row.id, meta: { student_id: row.student_id, credits: row.credits } });
    return res.status(201).json(row);
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error('❌ [ncrf] accumulate:', err.message);
    return res.status(500).json({ error: 'Could not add credits' });
  }
});

router.get('/credits', auth, flagCheck, async (req, res) => {
  try {
    const sid = Number(req.query.student_id) || req.user.id;
    if (String(sid) !== String(req.user.id) && !(await canViewStudent(req.user, sid))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    return res.json(await svc.listForStudent(tenantIdOf(req.user), sid));
  } catch (err) {
    console.error('❌ [ncrf] list:', err.message);
    return res.status(500).json({ error: 'Could not load credits' });
  }
});

router.post('/credits/:id/transfer', ...adminOnly, async (req, res) => {
  try {
    const row = await svc.transfer(tenantIdOf(req.user), req.params.id, req.body?.transferred_to);
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'certs.ncrf.transfer', entity: 'ncrf_credit', entityId: row.id, meta: { to: row.transferred_to } });
    return res.json(row);
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error('❌ [ncrf] transfer:', err.message);
    return res.status(500).json({ error: 'Could not transfer credits' });
  }
});

// Seal rendering data for the certificate template (issuer name + seal art).
router.get('/seal', auth, flagCheck, async (req, res) => {
  try {
    return res.json(await svc.getSeal(tenantIdOf(req.user)));
  } catch (err) {
    console.error('❌ [ncrf] seal:', err.message);
    return res.status(500).json({ error: 'Could not load seal' });
  }
});

router.put('/seal', ...adminOnly, async (req, res) => {
  try {
    const row = await svc.upsertSeal(tenantIdOf(req.user), req.body || {});
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'certs.seal.upsert', entity: 'tenant_seal', entityId: row.tenant_id });
    return res.json(row);
  } catch (err) {
    console.error('❌ [ncrf] seal upsert:', err.message);
    return res.status(500).json({ error: 'Could not update seal' });
  }
});

const verifyLogLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many verification attempts. Please try again later.' },
});

// Called by the public verify page AFTER existing ACAD verify (no fork).
router.post('/verify-log', verifyLogLimiter, flagCheck, async (req, res) => {
  try {
    const code = String(req.body?.code || '').trim().toUpperCase();
    if (!/^ACAD-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
      return res.status(400).json({ error: 'Invalid verification code format' });
    }
    const out = await svc.logVerification(code, req.ip);
    return res.json({ ok: true, logged: out });
  } catch (err) {
    console.error('❌ [ncrf] verify-log:', err.message);
    return res.status(500).json({ error: 'Could not log verification' });
  }
});

module.exports = router;
