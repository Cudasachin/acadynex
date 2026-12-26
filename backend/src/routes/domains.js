'use strict';

/**
 * domains.js — custom-domain verification API (backend only, no frontend).
 *
 * Mount (integration step — server.js is NOT touched by this slice):
 *   app.use('/api/domains', require('./routes/domains'));
 *
 *   GET  /status        current custom domain + verification rows (auth)
 *   POST /request       { domain } → TXT token + setup instructions (admin)
 *   POST /verify        { domain } → DNS TXT/CNAME check (admin)
 *   GET  /instructions  DNS setup + TLS runbook (auth, ?domain=)
 *
 * Flag: brand.whitelabel (kill-switch via try/catch-require).
 *
 * TLS is DOCUMENTED, not automated: Cloudflare-for-SaaS or Caddy on-demand.
 * The platform nginx wildcard CANNOT cover customer domains — see TLS_RUNBOOK.
 */

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requirePermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const svc = require('../services/brandService');
const rules = require('../services/features/brandRules');

// Built in parallel — pass-through keeps this slice loadable without flags.
let brandFlag = (req, res, next) => next();
try {
  brandFlag = require('../services/featureFlags').requireFlag('brand.whitelabel');
} catch (_) { /* pass-through above */ }

const ADM = ['admin', 'sub_admin'];

// ── GET /status ──────────────────────────────────────────────────────────────
router.get('/status', auth, brandFlag, async (req, res) => {
  try {
    res.json(await svc.getDomainStatus(tenantIdOf(req.user)));
  } catch (error) {
    console.error('🌐 GET /domains/status error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── POST /request ────────────────────────────────────────────────────────────
router.post('/request', auth, authorize(...ADM), requirePermission('settings', 'write'), brandFlag, async (req, res) => {
  try {
    const out = await svc.requestDomain(tenantIdOf(req.user), req.body && req.body.domain, req.user.id);
    res.status(201).json(out);
  } catch (error) {
    console.error('🌐 POST /domains/request error:', error.message);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Server error' });
  }
});

// ── POST /verify ─────────────────────────────────────────────────────────────
router.post('/verify', auth, authorize(...ADM), requirePermission('settings', 'write'), brandFlag, async (req, res) => {
  try {
    res.json(await svc.verifyDomain(tenantIdOf(req.user), req.body && req.body.domain, req.user.id));
  } catch (error) {
    console.error('🌐 POST /domains/verify error:', error.message);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Server error' });
  }
});

// ── GET /instructions ────────────────────────────────────────────────────────
router.get('/instructions', auth, brandFlag, async (req, res) => {
  try {
    const raw = String(req.query.domain || '');
    const { domain, error: domainError } = raw ? rules.normalizeDomain(raw) : { domain: null, error: null };
    if (raw && domainError) return res.status(400).json({ error: domainError });
    const status = await svc.getDomainStatus(tenantIdOf(req.user));
    const target = domain || status.custom_domain;
    res.json({
      domain: target || null,
      txt_host: target ? `${svc.VERIFY_PREFIX}.${target}` : `${svc.VERIFY_PREFIX}.<your-domain>`,
      txt_value: 'acadynex-verify=<token from POST /api/domains/request>',
      status,
      tls_runbook: svc.TLS_RUNBOOK,
    });
  } catch (error) {
    console.error('🌐 GET /domains/instructions error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
