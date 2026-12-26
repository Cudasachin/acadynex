'use strict';

/**
 * branding.js — white-label brand API (backend only, no frontend).
 *
 * Mount (integration step — server.js is NOT touched by this slice):
 *   app.use('/api/branding', require('./routes/branding'));
 *
 *   GET  /public               public brand by Host header (NO auth)
 *   GET  /                     full customization for caller's tenant
 *   PUT  /                     publish tokens/css/landing/email-theme (admin)
 *   POST /logo?kind=logo|favicon  logo upload (admin, multipart "logo")
 *   POST /css-preview-sanitize    sanitize + contrast report, no save
 *   GET  /landing               landing content (auth)
 *   PUT  /landing               replace landing content (admin)
 *   GET  /email-theme           email theme over _layout defaults (auth)
 *   PUT  /email-theme           update email theme hexes (admin)
 *
 * Flag: brand.whitelabel (kill-switch via try/catch-require).
 * Reads fall back to Acadynex defaults; system_settings keys
 * (institute_name/institute_logo_url/brand_accent_color) stay the legacy path
 * in routes/admin.js and are NOT written here.
 */

const express = require('express');
const path = require('path');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requirePermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const { resolveTenantByHost } = require('../middleware/tenantDomain');
const upload = require('../middleware/upload');
const svc = require('../services/brandService');
const rules = require('../services/features/brandRules');

// Built in parallel — pass-through + console fallbacks keep this slice loadable.
let brandFlag = (req, res, next) => next();
try {
  brandFlag = require('../services/featureFlags').requireFlag('brand.whitelabel');
} catch (_) { /* pass-through above */ }
let auditLog = async (a) => console.log('🎨 audit (noop):', a && a.action);
try {
  auditLog = require('../services/auditLog').auditLog;
} catch (_) { /* console fallback above */ }

const ADM = ['admin', 'sub_admin'];

// ── GET /public (no auth — resolved by Host) ─────────────────────────────────
router.get('/public', brandFlag, async (req, res) => {
  try {
    const tid = await resolveTenantByHost(req.headers && req.headers.host);
    res.json({ brand: await svc.getPublicBrand(tid) });
  } catch (error) {
    console.error('🎨 GET /branding/public error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── GET / (caller's tenant, full customization) ──────────────────────────────
router.get('/', auth, brandFlag, async (req, res) => {
  try {
    res.json({ brand: await svc.getCustomization(tenantIdOf(req.user)) });
  } catch (error) {
    console.error('🎨 GET /branding error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── PUT / (publish) ──────────────────────────────────────────────────────────
router.put('/', auth, authorize(...ADM), requirePermission('settings', 'write'), brandFlag, async (req, res) => {
  try {
    const brand = await svc.publishCustomization(tenantIdOf(req.user), req.body || {}, req.user.id);
    res.json({ message: 'Branding published', brand });
  } catch (error) {
    console.error('🎨 PUT /branding error:', error.message);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Server error' });
  }
});

// ── POST /logo (avatar/logo upload pattern, cf. routes/auth.js photoUpload) ──
// Same contract: 2 MB cap, image-only, multipart field "logo", ?kind=favicon
// selects the favicon slot. Nothing is unlinked on rejection; replacing a logo
// never deletes the previous file.
const LOGO_MAX_BYTES = 2 * 1024 * 1024;
const LOGO_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'svg', 'ico']);

function logoUpload(req, res, next) {
  const declared = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declared) && declared > LOGO_MAX_BYTES + 1024 * 1024) {
    return res.status(400).json({ error: 'Logo must be 2 MB or smaller' });
  }
  req.uploadKind = 'brand_logo';
  upload.single('logo')(req, res, (err) => {
    if (err) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(400).json({ error: 'Logo must be 2 MB or smaller' });
      }
      return res.status(400).json({ error: err.message || 'Invalid logo upload' });
    }
    if (!req.file) {
      return res.status(400).json({ error: 'A logo file is required (form field "logo")' });
    }
    const ext = path.extname(req.file.filename || req.file.originalname || '').toLowerCase().replace(/^\./, '');
    const mime = String(req.file.mimetype || '').toLowerCase();
    const svgOk = ext === 'svg' && (mime.includes('svg') || mime === 'image/svg+xml' || mime === 'application/octet-stream');
    if ((!mime.startsWith('image/') && !svgOk) || !LOGO_EXTENSIONS.has(ext)) {
      return res.status(400).json({ error: 'Logo must be a JPG, PNG, WebP, GIF, BMP, SVG or ICO image' });
    }
    if (req.file.size > LOGO_MAX_BYTES) {
      return res.status(400).json({ error: 'Logo must be 2 MB or smaller' });
    }
    next();
  });
}

router.post('/logo', auth, authorize(...ADM), requirePermission('settings', 'write'), brandFlag, logoUpload, upload.scan, async (req, res) => {
  try {
    const kind = String(req.query.kind || 'logo').toLowerCase() === 'favicon' ? 'favicon' : 'logo';
    const saved = await svc.recordLogoUpload(req, kind);
    res.status(201).json({ message: `${kind} uploaded`, ...saved });
  } catch (error) {
    console.error('🎨 POST /branding/logo error:', error.message);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Server error' });
  }
});

// ── POST /css-preview-sanitize (no save — preview + contrast report) ─────────
router.post('/css-preview-sanitize', auth, brandFlag, async (req, res) => {
  try {
    const { css = '', tokens = {} } = req.body || {};
    const sanitized = rules.sanitizeCustomCss(css);
    const merged = { ...rules.DEFAULT_TOKENS, ...(await svc.getCustomization(tenantIdOf(req.user))).tokens, ...tokens };
    const contrast = ['text', 'muted'].map((fg) => (['surface', 'background'].map((bg) => ({
      pair: `${fg}-on-${bg}`,
      ratio: rules.contrastRatio(merged[fg], merged[bg]),
      aa: rules.meetsWcagAA(merged[fg], merged[bg]),
    })))).flat();
    res.json({ sanitized, contrast });
  } catch (error) {
    console.error('🎨 css-preview error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── Landing content ──────────────────────────────────────────────────────────
router.get('/landing', auth, brandFlag, async (req, res) => {
  try {
    const full = await svc.getCustomization(tenantIdOf(req.user));
    const locale = String(req.query.locale || 'en').toLowerCase();
    res.json({ tenant_id: full.tenant_id, locale, landing: full.landing });
  } catch (error) {
    console.error('🎨 GET /branding/landing error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/landing', auth, authorize(...ADM), requirePermission('settings', 'write'), brandFlag, async (req, res) => {
  try {
    const brand = await svc.publishCustomization(tenantIdOf(req.user), { landing: req.body && req.body.landing }, req.user.id);
    try {
      await auditLog({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'brand.landing', entity: 'tenant_customizations', entityId: brand.tenant_id, meta: null });
    } catch (_) { /* best effort */ }
    res.json({ message: 'Landing content saved', landing: brand.landing });
  } catch (error) {
    console.error('🎨 PUT /branding/landing error:', error.message);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Server error' });
  }
});

// ── Email theme (overrides email/templates/_layout.js COLOR) ─────────────────
router.get('/email-theme', auth, brandFlag, async (req, res) => {
  try {
    const full = await svc.getCustomization(tenantIdOf(req.user));
    res.json({ tenant_id: full.tenant_id, email_theme: full.email_theme, defaults: { ...rules.DEFAULT_EMAIL_THEME } });
  } catch (error) {
    console.error('🎨 GET /branding/email-theme error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/email-theme', auth, authorize(...ADM), requirePermission('settings', 'write'), brandFlag, async (req, res) => {
  try {
    const brand = await svc.publishCustomization(tenantIdOf(req.user), { email_theme: req.body && req.body.email_theme }, req.user.id);
    res.json({ message: 'Email theme saved', email_theme: brand.email_theme });
  } catch (error) {
    console.error('🎨 PUT /branding/email-theme error:', error.message);
    res.status(error.status || 500).json({ error: error.status ? error.message : 'Server error' });
  }
});

module.exports = router;
