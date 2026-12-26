'use strict';

/**
 * brandService.js — white-label data access (pg via config/database.js, UTC).
 *
 * Customizations (tokens/logo/css/landing/email theme), logo-upload recording,
 * custom-domain request → TXT-token → DNS verify, and the Host → tenant
 * resolver query (cached by middleware/tenantDomain.js, not here).
 */

const crypto = require('crypto');
const dns = require('dns').promises;
const pool = require('../config/database');
const rules = require('./features/brandRules');

let auditLog = async () => null;
try {
  auditLog = require('./auditLog').auditLog;
} catch (_) { /* best-effort auditing only */ }

const VERIFY_PREFIX = '_acadynex-verify';
// Legacy EduSuite-era verification host. Kept forever: a domain verification
// written before the rebrand must still resolve, while every new request is
// issued under the Acadynex prefix above.
const LEGACY_VERIFY_PREFIX = '_edusuite-verify';
const PLATFORM_BASE = (process.env.PLATFORM_BASE_DOMAIN || 'acadynex.vita-m.com').toLowerCase();

const TLS_RUNBOOK = [
  'TLS for customer domains (documented, not automated):',
  '1) Preferred: Cloudflare for SaaS (SSL for SaaS) — customer CNAMEs to the',
  '   platform endpoint; Cloudflare issues + renews the per-hostname cert.',
  '2) Self-hosted: Caddy with on-demand TLS (ask endpoint must approve only',
  '   verified tenant domains) — Caddy obtains + renews via ACME/HTTP-01.',
  '3) What does NOT work: the platform nginx wildcard (*.acadynex.vita-m.com) CANNOT',
  '   cover customer domains (learn.acme.school is not *.acadynex.vita-m.com). Do not',
  '   point customer CNAMEs at nginx and expect HTTPS — it will 404/cert-fail.',
].join('\n');

function tenantId(v) {
  return Number(v) > 0 ? Math.trunc(Number(v)) : 1;
}

function defaultCustomization(instituteName) {
  return {
    tenant_id: 1,
    institute_name: instituteName || 'Acadynex',
    tokens: { ...rules.DEFAULT_TOKENS },
    logo_url: '/logo.png',
    favicon_url: '/favicon.ico',
    custom_domain: null,
    custom_domain_status: 'none',
    custom_css: '',
    landing: {},
    email_theme: { ...rules.DEFAULT_EMAIL_THEME },
    updated_at: null,
  };
}

/** Full customization row for a tenant, merged over defaults. Never throws. */
async function getCustomization(tid) {
  const id = tenantId(tid);
  try {
    const r = await pool.query(
      `SELECT tc.*, COALESCE(t.institute_name, t.name, 'Acadynex') AS institute_name
         FROM tenants t
         LEFT JOIN tenant_customizations tc ON tc.tenant_id = t.id
        WHERE t.id = $1`,
      [id]
    );
    const row = r.rows[0];
    if (!row) return { ...defaultCustomization('Acadynex'), tenant_id: id };
    const base = defaultCustomization(row.institute_name);
    return {
      tenant_id: id,
      institute_name: row.institute_name || base.institute_name,
      tokens: { ...rules.DEFAULT_TOKENS, ...(row.tokens || {}) },
      logo_url: row.logo_url || base.logo_url,
      favicon_url: row.favicon_url || base.favicon_url,
      custom_domain: row.custom_domain || null,
      custom_domain_status: row.custom_domain_status || 'none',
      custom_css: row.custom_css || '',
      landing: row.landing || {},
      email_theme: { ...rules.DEFAULT_EMAIL_THEME, ...(row.email_theme || {}) },
      updated_at: row.updated_at || null,
    };
  } catch (err) {
    console.error('🎨 getCustomization failed:', err.message);
    return { ...defaultCustomization('Acadynex'), tenant_id: id };
  }
}

/** Public-safe subset for GET /api/branding/public (no secrets, no CSS). */
async function getPublicBrand(tid) {
  const full = await getCustomization(tid);
  return {
    tenant_id: full.tenant_id,
    institute_name: full.institute_name,
    tokens: full.tokens,
    logo_url: full.logo_url,
    favicon_url: full.favicon_url,
    custom_domain: full.custom_domain,
    landing: full.landing,
  };
}

/** Validate + upsert tokens/css/landing/email_theme. Throws 400-style Errors. */
async function publishCustomization(tid, body = {}, actorId) {
  const id = tenantId(tid);
  const patch = {};

  if (body.tokens !== undefined) {
    const { tokens, errors } = rules.validateTokens(body.tokens);
    if (errors.length) {
      const err = new Error(errors[0]);
      err.status = 400;
      throw err;
    }
    const current = await getCustomization(id);
    patch.tokens = JSON.stringify({ ...current.tokens, ...tokens });
  }
  if (body.custom_css !== undefined) {
    if (typeof body.custom_css !== 'string' || body.custom_css.length > 8000) {
      const err = new Error('custom_css must be a string up to 8000 chars');
      err.status = 400;
      throw err;
    }
    const { css, removed } = rules.sanitizeCustomCss(body.custom_css);
    if (removed.length) {
      const err = new Error(`custom_css rejected: ${removed.slice(0, 5).join(', ')}`);
      err.status = 400;
      throw err;
    }
    patch.custom_css = css;
  }
  if (body.landing !== undefined) {
    if (!body.landing || typeof body.landing !== 'object' || Array.isArray(body.landing)) {
      const err = new Error('landing must be an object');
      err.status = 400;
      throw err;
    }
    if (JSON.stringify(body.landing).length > 65536) {
      const err = new Error('landing payload too large (64 KB max)');
      err.status = 400;
      throw err;
    }
    patch.landing = JSON.stringify(body.landing);
  }
  if (body.email_theme !== undefined) {
    if (!body.email_theme || typeof body.email_theme !== 'object' || Array.isArray(body.email_theme)) {
      const err = new Error('email_theme must be an object');
      err.status = 400;
      throw err;
    }
    const theme = {};
    for (const [key, raw] of Object.entries(body.email_theme)) {
      if (!Object.prototype.hasOwnProperty.call(rules.DEFAULT_EMAIL_THEME, key)) {
        const err = new Error(`unknown email_theme key: ${key}`);
        err.status = 400;
        throw err;
      }
      const hex = rules.normalizeHex(raw);
      if (!hex) {
        const err = new Error(`invalid hex for email_theme.${key}`);
        err.status = 400;
        throw err;
      }
      theme[key] = hex;
    }
    const current = await getCustomization(id);
    patch.email_theme = JSON.stringify({ ...current.email_theme, ...theme });
  }

  if (!Object.keys(patch).length) {
    const err = new Error('nothing to update (tokens, custom_css, landing, email_theme)');
    err.status = 400;
    throw err;
  }

  const cols = ['tenant_id', ...Object.keys(patch), 'updated_at'];
  const vals = [id, ...Object.values(patch)];
  const placeholders = vals.map((_, i) => (i === vals.length ? 'NOW()' : `$${i + 1}`));
  const sets = Object.keys(patch).map((c) => `${c} = EXCLUDED.${c}`).join(', ');
  await pool.query(
    `INSERT INTO tenant_customizations (${cols.join(', ')})
     VALUES (${placeholders.join(', ')})
     ON CONFLICT (tenant_id) DO UPDATE SET ${sets}, updated_at = NOW()`,
    vals
  );
  console.log(`🎨 brand published for tenant ${id} by ${actorId || '?'}`);
  try {
    await auditLog({ tenantId: id, actorId, action: 'brand.publish', entity: 'tenant_customizations', entityId: id, meta: { keys: Object.keys(patch) } });
  } catch (_) { /* best effort */ }
  return getCustomization(id);
}

/**
 * Record a logo/favicon upload: registry entry (best effort, try/catch) + URL
 * persisted on tenant_customizations. `kind` is 'logo' or 'favicon'.
 */
async function recordLogoUpload(req, kind = 'logo') {
  const file = req.file;
  if (!file) {
    const err = new Error('A logo file is required (form field "logo")');
    err.status = 400;
    throw err;
  }
  const id = tenantId(req.user && req.user.tenant_id);
  try {
    const { recordRequestUploads } = require('../utils/upload');
    await recordRequestUploads(req, 'brand_logo');
  } catch (err) {
    console.error('🎨 logo registry record failed (bytes kept):', err.message);
  }
  const url = `/uploads/${file.filename}`;
  const column = kind === 'favicon' ? 'favicon_url' : 'logo_url';
  await pool.query(
    `INSERT INTO tenant_customizations (tenant_id, ${column}, updated_at)
     VALUES ($1, $2, NOW())
     ON CONFLICT (tenant_id) DO UPDATE SET ${column} = EXCLUDED.${column}, updated_at = NOW()`,
    [id, url]
  );
  console.log(`🎨 tenant ${id} ${kind} → ${url}`);
  try {
    await auditLog({ tenantId: id, actorId: req.user && req.user.id, action: 'brand.logo', entity: 'tenant_customizations', entityId: id, meta: { kind, url } });
  } catch (_) { /* best effort */ }
  return { url, kind };
}

// ── Custom domains ────────────────────────────────────────────────────────────

function verifyInstructions(domain, token) {
  return {
    domain,
    txt_host: `${VERIFY_PREFIX}.${domain}`,
    txt_value: `acadynex-verify=${token}`,
    steps: [
      `Add a TXT record at ${VERIFY_PREFIX}.${domain} with value acadynex-verify=${token}`,
      'Wait for DNS propagation (usually minutes, up to 24h)',
      'POST /api/domains/verify { "domain": "' + domain + '" }',
      'After verification, point the domain CNAME at the platform endpoint from your onboarding mail',
    ],
    tls_runbook: TLS_RUNBOOK,
  };
}

/** Request ownership verification for a domain. Returns token + instructions. */
async function requestDomain(tid, rawDomain, actorId) {
  const id = tenantId(tid);
  const { domain, error } = rules.normalizeDomain(rawDomain);
  if (error) {
    const err = new Error(error);
    err.status = 400;
    throw err;
  }
  if (domain === PLATFORM_BASE || domain.endsWith(`.${PLATFORM_BASE}`)) {
    const err = new Error('platform subdomains do not need verification');
    err.status = 400;
    throw err;
  }
  const taken = await pool.query(
    'SELECT tenant_id FROM tenant_customizations WHERE custom_domain = $1 AND tenant_id <> $2',
    [domain, id]
  );
  if (taken.rows.length) {
    const err = new Error('domain is already claimed by another institute');
    err.status = 409;
    throw err;
  }
  const token = `acx_${crypto.randomBytes(16).toString('hex')}`;
  await pool.query(
    `INSERT INTO domain_verifications (tenant_id, domain, token, status)
     VALUES ($1, $2, $3, 'pending')
     ON CONFLICT (tenant_id, domain) DO UPDATE SET token = EXCLUDED.token, status = 'pending', verified_at = NULL`,
    [id, domain, token]
  );
  await pool.query(
    `INSERT INTO tenant_customizations (tenant_id, custom_domain, custom_domain_status, updated_at)
     VALUES ($1, $2, 'pending', NOW())
     ON CONFLICT (tenant_id) DO UPDATE SET custom_domain = EXCLUDED.custom_domain,
       custom_domain_status = 'pending', updated_at = NOW()`,
    [id, domain]
  );
  console.log(`🌐 tenant ${id} requested domain ${domain}`);
  try {
    await auditLog({ tenantId: id, actorId, action: 'domain.request', entity: 'domain_verifications', entityId: null, meta: { domain } });
  } catch (_) { /* best effort */ }
  return { tenant_id: id, domain, status: 'pending', ...verifyInstructions(domain, token) };
}

/** Check DNS (TXT, then CNAME fallback) for the verification token. */
async function verifyDomain(tid, rawDomain, actorId) {
  const id = tenantId(tid);
  const { domain, error } = rules.normalizeDomain(rawDomain);
  if (error) {
    const err = new Error(error);
    err.status = 400;
    throw err;
  }
  const row = await pool.query(
    'SELECT * FROM domain_verifications WHERE tenant_id = $1 AND domain = $2',
    [id, domain]
  );
  if (!row.rows.length) {
    const err = new Error('no verification request for this domain — POST /api/domains/request first');
    err.status = 404;
    throw err;
  }
  // Accept both the current and the legacy EduSuite TXT values so a domain
  // verified before the rebrand keeps resolving without a new DNS record.
  const expected = [`acadynex-verify=${row.rows[0].token}`, `edusuite-verify=${row.rows[0].token}`];
  const hosts = [`${VERIFY_PREFIX}.${domain}`, `${LEGACY_VERIFY_PREFIX}.${domain}`];
  let matched = false;
  let detail = '';
  for (const host of hosts) {
    try {
      const txts = await dns.resolveTxt(host);
      matched = txts.flat().some((t) => expected.includes(String(t).trim()));
      detail = matched ? 'txt-match' : 'txt-mismatch';
      if (matched) break;
    } catch (err) {
      detail = `${detail ? `${detail};` : ''}txt-error:${err.code || 'dns'}`;
    }
  }
  if (!matched) {
    try {
      const cnames = await dns.resolveCname(hosts[0]);
      matched = cnames.some((c) => String(c).toLowerCase().includes('acadynex')
        || String(c).toLowerCase().includes('edusuite')
        || String(c).toLowerCase().includes(PLATFORM_BASE));
      if (matched) detail = 'cname-match';
    } catch (err) {
      detail = `${detail};cname-error:${err.code || 'dns'}`;
    }
  }
  const status = matched ? 'verified' : 'failed';
  await pool.query(
    `UPDATE domain_verifications SET status = $1, verified_at = CASE WHEN $1 = 'verified' THEN NOW() ELSE verified_at END
      WHERE tenant_id = $2 AND domain = $3`,
    [status, id, domain]
  );
  await pool.query(
    'UPDATE tenant_customizations SET custom_domain_status = $1, updated_at = NOW() WHERE tenant_id = $2 AND custom_domain = $3',
    [status, id, domain]
  );
  console.log(`🌐 tenant ${id} domain ${domain} verify → ${status} (${detail})`);
  try {
    await auditLog({ tenantId: id, actorId, action: 'domain.verify', entity: 'domain_verifications', entityId: row.rows[0].id, meta: { domain, status } });
  } catch (_) { /* best effort */ }
  return { tenant_id: id, domain, status, verified: matched, detail };
}

async function getDomainStatus(tid) {
  const id = tenantId(tid);
  const custom = await pool.query(
    'SELECT custom_domain, custom_domain_status FROM tenant_customizations WHERE tenant_id = $1',
    [id]
  );
  const verifs = await pool.query(
    'SELECT id, domain, status, verified_at FROM domain_verifications WHERE tenant_id = $1 ORDER BY id DESC',
    [id]
  );
  return {
    tenant_id: id,
    custom_domain: (custom.rows[0] && custom.rows[0].custom_domain) || null,
    custom_domain_status: (custom.rows[0] && custom.rows[0].custom_domain_status) || 'none',
    verifications: verifs.rows,
  };
}

/**
 * Host → tenant resolver QUERY (no cache here; middleware caches 60s).
 * 1) exact custom_domain match (verified or pending — the Host proves routing,
 *    the status only gates whether we SERVE the brand as canonical);
 * 2) <slug>.platform-base subdomain → tenants.slug;
 * 3) default 1.
 */
async function resolveTenantByHostQuery(host) {
  const h = String(host || '').split(',')[0].trim().toLowerCase().split(':')[0].replace(/\.$/, '');
  if (!h) return 1;
  try {
    const custom = await pool.query(
      `SELECT tc.tenant_id FROM tenant_customizations tc
        JOIN tenants t ON t.id = tc.tenant_id
        WHERE LOWER(tc.custom_domain) = $1 LIMIT 1`,
      [h]
    );
    if (custom.rows.length) return Number(custom.rows[0].tenant_id) || 1;
    const suffix = `.${PLATFORM_BASE}`;
    if (h.endsWith(suffix)) {
      const slug = h.slice(0, -suffix.length);
      if (slug && !slug.includes('.')) {
        const t = await pool.query('SELECT id FROM tenants WHERE LOWER(slug) = $1 LIMIT 1', [slug]);
        if (t.rows.length) return Number(t.rows[0].id) || 1;
      }
    }
  } catch (err) {
    console.error('🌐 Host→tenant lookup failed, defaulting to 1:', err.message);
  }
  return 1;
}

module.exports = {
  TLS_RUNBOOK,
  VERIFY_PREFIX,
  getCustomization,
  getPublicBrand,
  publishCustomization,
  recordLogoUpload,
  requestDomain,
  verifyDomain,
  getDomainStatus,
  verifyInstructions,
  resolveTenantByHostQuery,
};
