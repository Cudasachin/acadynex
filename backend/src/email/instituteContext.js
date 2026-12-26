/**
 * instituteContext.js — everything a template needs that is not the student's
 * own data: institute identity (system_settings), support address and the portal
 * base URL. No institute name, domain or support address is hard-coded in a
 * template; that is the whole point of this file.
 */

'use strict';

const pool = require('../config/database');
const { unsubscribeToken } = require('./preferences');

const SETTING_KEYS = [
  'institute_name',
  'institute_address',
  'institute_phone',
  'institute_email',
  'institute_gstin',
];

// A drain run renders many messages; one settings read per TTL window instead of
// one per message.
const CACHE_TTL_MS = Number(process.env.MAIL_SETTINGS_TTL_MS || 60000);
// Per-tenant cache, so a drain run mixing tenants cannot render tenant A's
// institute name into tenant B's receipt.
const cache = new Map();

function env(name, fallback = '') {
  const raw = process.env[name];
  return raw === undefined || raw === null || String(raw).trim() === '' ? fallback : String(raw).trim();
}

/**
 * Institute identity lives in system_settings. Under 011_tenancy that table is
 * per-tenant, so a tenant's own row wins and tenant 1 is the shared fallback —
 * the same precedence /api/comms uses. Pre-tenancy installs have no tenant_id
 * column at all, and the second query is what they get.
 */
async function selectSettings(tenantId) {
  if (tenantId) {
    try {
      const scoped = await pool.query(
        `SELECT key, value FROM system_settings
          WHERE key = ANY($1::text[]) AND (tenant_id = $2 OR tenant_id = 1)
          ORDER BY tenant_id DESC, id ASC`,
        [SETTING_KEYS, tenantId]
      );
      if (scoped.rows.length) return scoped.rows;
    } catch (err) {
      if (!/tenant_id/.test(err.message)) throw err;
      // no tenant_id column yet (single-tenant install) -> global read below
    }
  }
  const res = await pool.query(
    `SELECT key, value FROM system_settings WHERE key = ANY($1::text[]) ORDER BY id ASC`,
    [SETTING_KEYS]
  );
  return res.rows;
}

async function loadInstituteSettings({ tenantId = null, fresh = false } = {}) {
  const cacheKey = tenantId ? `t${tenantId}` : 'global';
  const hit = cache.get(cacheKey);
  if (!fresh && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.settings;

  const settings = {};
  for (const key of SETTING_KEYS) settings[key] = '';
  try {
    for (const row of await selectSettings(tenantId)) {
      // First non-empty value wins, so a tenant that has not filled a key yet
      // inherits tenant 1's rather than mixing two institutes' footers.
      if (!settings[row.key]) settings[row.key] = row.value;
    }
  } catch (err) {
    // A missing table or a dead pool must not stop a mail from going out with a
    // generic footer; log once and carry on.
    console.warn('[EMAIL] Could not read institute settings:', err.message);
  }
  cache.set(cacheKey, { at: Date.now(), settings });
  return settings;
}

function clearEmailContextCache() {
  cache.clear();
}

/**
 * Portal base URL. Deliberately has no built-in domain: if FRONTEND_URL is unset
 * links render as paths and the operator sees one warning, rather than mail
 * pointing at someone else's hostname.
 */
let warnedNoBaseUrl = false;
function portalBase() {
  const base = env('FRONTEND_URL') || env('MAIL_PUBLIC_URL');
  if (!base) {
    if (!warnedNoBaseUrl) {
      warnedNoBaseUrl = true;
      console.warn('[EMAIL] FRONTEND_URL is not set — email links will be relative paths. Set FRONTEND_URL in backend/.env.');
    }
    return '';
  }
  return base.replace(/\/+$/, '');
}

function preferenceBase() {
  return (env('MAIL_PREFERENCE_BASE_URL') || env('BACKEND_URL') || portalBase()).replace(/\/+$/, '');
}

/**
 * Build a render context from an already-known institute block — no DB read.
 * Accepts both shapes seen in this codebase: system_settings keys
 * (institute_name, ...) and the bare keys ({ name, address, ... }) that
 * /api/comms hands to the template preview.
 */
function buildContext({ institute = null, userId = null, settings = null } = {}) {
  const src = settings || institute || {};
  const pick = (short) => src[`institute_${short}`] ?? src[short] ?? '';
  const base = portalBase();

  // The token is per-user and stateless, so no DB round trip is needed here.
  const token = unsubscribeToken(userId);
  const unsubscribeUrl = token
    ? `${preferenceBase()}${env('MAIL_PREFERENCES_PATH') || '/api/email/preferences'}/${token}`
    : '';

  const name = pick('name');
  return {
    userId,
    portalName: env('MAIL_PORTAL_NAME') || name || 'the student portal',
    institute: {
      name,
      address: pick('address'),
      phone: pick('phone'),
      email: pick('email'),
      gstin: pick('gstin'),
    },
    // Support address is env-first, then the institute's own billing address;
    // never a hard-coded vendor domain.
    support: {
      email: env('MAIL_SUPPORT_EMAIL') || pick('email') || '',
      phone: env('MAIL_SUPPORT_PHONE') || pick('phone') || '',
    },
    from: env('MAIL_FROM'),
    baseUrl: base,
    url: (path = '/') => (base ? `${base}${String(path).startsWith('/') ? path : `/${path}`}` : String(path)),
    unsubscribeUrl,
    hasUnsubscribe: Boolean(unsubscribeUrl),
  };
}

/** Context for a send, reading the institute block for that tenant from the DB. */
async function createContext({ userId = null, tenantId = null } = {}) {
  const settings = await loadInstituteSettings({ tenantId });
  return buildContext({ settings, userId });
}

module.exports = {
  createContext,
  buildContext,
  loadInstituteSettings,
  clearEmailContextCache,
  portalBase,
  preferenceBase,
  SETTING_KEYS,
};
