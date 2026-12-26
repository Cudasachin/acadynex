/**
 * importRules.js — MIGRATION-TOOLS pure rules (NO database access).
 *
 * Field mapping, row validation, rollback-plan build. Deterministic and
 * unit-testable without a DB (see backend/tests/migrate.test.cjs).
 * CSV semantics mirror bulkImportParser: single quote is ordinary, double
 * quote quotes, doubled quote = literal, BOM stripped, CRLF/LF ok.
 */

'use strict';

const FLAG = 'tools.importers';
const MAX_ROWS = 5000;
const CANONICAL = ['name', 'email', 'phone', 'batch', 'course'];

const PROFILES = {
  outschool: {
    source: 'outschool',
    columns: ['Student Name', 'Guardian Email', 'Phone', 'Class'],
    map: { 'student name': 'name', 'guardian email': 'email', phone: 'phone', class: 'batch' },
    required: ['name', 'email'],
  },
  skool: {
    source: 'skool',
    columns: ['member', 'email', 'phone', 'group'],
    map: { member: 'name', email: 'email', phone: 'phone', group: 'batch' },
    required: ['name', 'email'],
  },
  teachmint: {
    source: 'teachmint',
    columns: ['name', 'email_id', 'mobile', 'batch_name'],
    map: { name: 'name', email_id: 'email', mobile: 'phone', batch_name: 'batch' },
    required: ['name', 'email'],
  },
};

function listProfiles() {
  return Object.values(PROFILES).map((p) => ({
    source: p.source, columns: p.columns, required: p.required,
  }));
}

function getProfile(source) {
  const s = String(source || '').trim().toLowerCase();
  return PROFILES[s] || null;
}

function normalizeHeader(h) {
  return String(h || '').replace(/^\ufeff/, '').trim().toLowerCase().replace(/[\s_-]+/g, ' ');
}

// Minimal CSV parse (pure over string). Returns matrix of rows.
function parseCsv(text) {
  const src = String(text || '').replace(/^\ufeff/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => { rows.push(row); row = []; };
  while (i < src.length) {
    const c = src[i];
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i += 1; continue;
      }
      field += c; i += 1; continue;
    }
    if (c === '"') { quoted = true; i += 1; continue; }
    if (c === ',') { pushField(); i += 1; continue; }
    if (c === '\r' && src[i + 1] === '\n') { pushField(); pushRow(); i += 2; continue; }
    if (c === '\n' || c === '\r') { pushField(); pushRow(); i += 1; continue; }
    field += c; i += 1;
  }
  if (field !== '' || row.length > 0) { pushField(); pushRow(); }
  return rows.filter((r) => r.some((f) => String(f).trim() !== ''));
}

// Map a raw object row (header->value) to canonical via profile.
function mapRow(obj, profile, customMapping) {
  const mapping = (customMapping && typeof customMapping === 'object') ? customMapping : (profile ? profile.map : {});
  const out = {};
  for (const [k, v] of Object.entries(obj || {})) {
    const canon = mapping[normalizeHeader(k)] || mapping[String(k)] || null;
    if (canon && CANONICAL.includes(canon)) out[canon] = String(v == null ? '' : v).trim();
  }
  return out;
}

function matrixToObjects(matrix) {
  if (!matrix.length) return { headers: [], objects: [] };
  const headers = matrix[0].map((h) => String(h).trim());
  const objects = matrix.slice(1).map((r) => {
    const o = {};
    headers.forEach((h, idx) => { o[h] = (r[idx] == null ? '' : String(r[idx])).trim(); });
    return o;
  });
  return { headers, objects };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function validateRow(row, rowNum) {
  const email = String(row.email || '').trim().toLowerCase();
  const name = String(row.name || '').trim();
  if (!name) return { isValid: false, error: `row ${rowNum}: name is required` };
  if (!EMAIL_RE.test(email)) return { isValid: false, error: `row ${rowNum}: invalid email` };
  const phone = String(row.phone || '').trim();
  if (phone && phone.replace(/\D/g, '').length < 7) return { isValid: false, error: `row ${rowNum}: invalid phone` };
  return { isValid: true, row: { ...row, name, email, phone } };
}

function validateRows(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length > MAX_ROWS) throw new Error(`Too many rows (max ${MAX_ROWS})`);
  const valid = [];
  const errors = [];
  const seen = new Set();
  list.forEach((r, idx) => {
    const rowNum = idx + 2; // header is row 1
    const v = validateRow(r, rowNum);
    if (!v.isValid) { errors.push(v.error); return; }
    if (seen.has(v.row.email)) { errors.push(`row ${rowNum}: duplicate email ${v.row.email}`); return; }
    seen.add(v.row.email);
    valid.push({ ...v.row, rowNum });
  });
  return { valid, errors, total: list.length };
}

function dryRunReport(validation, source) {
  return {
    source,
    total: validation.total,
    valid: validation.valid.length,
    invalid: validation.errors.length,
    errors: validation.errors.slice(0, 20),
    ok: validation.errors.length === 0,
  };
}

// Pure rollback-plan builder from committed ids.
function buildRollbackPlan(table, ids) {
  const list = (Array.isArray(ids) ? ids : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return { table: String(table || 'users'), ids: list, at: new Date().toISOString() };
}

module.exports = {
  FLAG,
  MAX_ROWS,
  CANONICAL,
  PROFILES,
  listProfiles,
  getProfile,
  normalizeHeader,
  parseCsv,
  mapRow,
  matrixToObjects,
  validateRow,
  validateRows,
  dryRunReport,
  buildRollbackPlan,
};
