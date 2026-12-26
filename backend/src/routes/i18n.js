'use strict';

/**
 * i18n.js — UI strings API (backend only, no frontend).
 *
 * Mount (integration step — server.js is NOT touched by this slice):
 *   app.use('/api/i18n', require('./routes/i18n'));
 *
 *   GET /locales          supported locale list (NO auth)
 *   GET /:locale          namespaces JSON, base + tenant overrides (?ns=nav,auth)
 *   PUT /:locale/:ns      upsert tenant string overrides { strings: { k: v } } (admin)
 *
 * Flag: i18n.ui (kill-switch via try/catch-require).
 *
 * Base strings ship as backend/src/i18n/{en,es,fr,de}.json (nav/auth/errors).
 * Tenant overrides live in system_settings as i18n.<locale>.<ns>.<key> rows so
 * no new table is needed; missing locale falls back to en per key.
 */

const express = require('express');
const router = express.Router();

const { auth, authorize, requirePermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const { resolveTenantByHost } = require('../middleware/tenantDomain');
const pool = require('../config/database');

const BASE = {
  en: require('../i18n/en.json'),
  es: require('../i18n/es.json'),
  fr: require('../i18n/fr.json'),
  de: require('../i18n/de.json'),
};
const LOCALES = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Español' },
  { code: 'fr', name: 'Français' },
  { code: 'de', name: 'Deutsch' },
];
const NAMESPACES = ['nav', 'auth', 'errors', 'common'];
const LOCALE_RE = /^[a-z]{2}$/;
const KEY_RE = /^[A-Za-z0-9_.]{1,80}$/;

// Built in parallel — pass-through + console fallbacks keep this slice loadable.
let i18nFlag = (req, res, next) => next();
try {
  i18nFlag = require('../services/featureFlags').requireFlag('i18n.ui');
} catch (_) { /* pass-through above */ }
let auditLog = async (a) => console.log('🌍 audit (noop):', a && a.action);
try {
  auditLog = require('../services/auditLog').auditLog;
} catch (_) { /* console fallback above */ }

const ADM = ['admin', 'sub_admin'];

function pickNamespaces(qs) {
  if (!qs) return NAMESPACES;
  const wanted = String(qs).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  const valid = wanted.filter((n) => NAMESPACES.includes(n));
  return valid.length ? valid : NAMESPACES;
}

/** Tenant override rows for a locale: { ns: { key: value } }. Never throws. */
async function tenantOverrides(tid, locale) {
  try {
    const r = await pool.query(
      "SELECT key, value FROM system_settings WHERE tenant_id = $1 AND key LIKE $2",
      [tid, `i18n.${locale}.%`]
    );
    const out = {};
    for (const row of r.rows) {
      const rest = String(row.key).slice(`i18n.${locale}.`.length);
      const dot = rest.indexOf('.');
      if (dot <= 0) continue;
      const ns = rest.slice(0, dot);
      const key = rest.slice(dot + 1);
      if (!NAMESPACES.includes(ns) || !KEY_RE.test(key)) continue;
      out[ns] = out[ns] || {};
      out[ns][key] = row.value;
    }
    return out;
  } catch (err) {
    console.error('🌍 i18n overrides read failed:', err.message);
    return {};
  }
}

// ── GET /locales (public) ────────────────────────────────────────────────────
router.get('/locales', i18nFlag, (req, res) => {
  try {
    res.json({ locales: LOCALES, namespaces: NAMESPACES });
  } catch (error) {
    console.error('🌍 GET /i18n/locales error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── GET /:locale (public; tenant from auth or Host) ──────────────────────────
router.get('/:locale', i18nFlag, async (req, res) => {
  try {
    const locale = String(req.params.locale || '').toLowerCase();
    if (!LOCALE_RE.test(locale) || !BASE[locale]) {
      return res.status(404).json({ error: 'Unsupported locale' });
    }
    let tid = 1;
    try {
      tid = req.user ? tenantIdOf(req.user) : await resolveTenantByHost(req.headers && req.headers.host);
    } catch (_) { tid = 1; }
    const namespaces = pickNamespaces(req.query.ns);
    const overrides = await tenantOverrides(tid, locale);
    const strings = {};
    for (const ns of namespaces) {
      strings[ns] = { ...(BASE.en[ns] || {}), ...(BASE[locale][ns] || {}), ...(overrides[ns] || {}) };
    }
    res.json({ locale, tenant_id: tid, namespaces, strings });
  } catch (error) {
    console.error('🌍 GET /i18n/:locale error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── PUT /:locale/:ns (admin upsert of tenant overrides) ──────────────────────
router.put('/:locale/:ns', auth, authorize(...ADM), requirePermission('settings', 'write'), i18nFlag, async (req, res) => {
  try {
    const locale = String(req.params.locale || '').toLowerCase();
    const ns = String(req.params.ns || '').toLowerCase();
    if (!LOCALE_RE.test(locale) || !BASE[locale]) {
      return res.status(404).json({ error: 'Unsupported locale' });
    }
    if (!NAMESPACES.includes(ns)) return res.status(400).json({ error: 'Unknown namespace (nav, auth, errors)' });
    const strings = req.body && req.body.strings;
    if (!strings || typeof strings !== 'object' || Array.isArray(strings)) {
      return res.status(400).json({ error: 'strings must be an object of key → value' });
    }
    const entries = Object.entries(strings);
    if (!entries.length || entries.length > 100) {
      return res.status(400).json({ error: 'send 1–100 strings per request' });
    }
    const tid = tenantIdOf(req.user);
    let saved = 0;
    for (const [key, value] of entries) {
      if (!KEY_RE.test(key) || typeof value !== 'string' || !value || value.length > 500) {
        return res.status(400).json({ error: `invalid string for key: ${key}` });
      }
      await pool.query(
        `INSERT INTO system_settings (key, value, description, tenant_id, updated_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (tenant_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [`i18n.${locale}.${ns}.${key}`, value, `Tenant i18n override: ${locale}.${ns}.${key}`, tid]
      );
      saved++;
    }
    console.log(`🌍 tenant ${tid} i18n upsert ${locale}.${ns}: ${saved} strings`);
    try {
      await auditLog({ tenantId: tid, actorId: req.user.id, action: 'i18n.upsert', entity: 'system_settings', entityId: null, meta: { locale, ns, count: saved } });
    } catch (_) { /* best effort */ }
    res.json({ message: 'Strings saved', locale, ns, saved });
  } catch (error) {
    console.error('🌍 PUT /i18n/:locale/:ns error:', error.message);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
