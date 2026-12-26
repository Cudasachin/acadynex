/**
 * ncrfService.js — NCRF credits + cert seals + verify logging.
 *
 * Existing ACAD verify stays in services/features/certificates.js (frozen);
 * this slice only accumulates/transfers NCRF credits, serves seal rendering
 * data (tenant_seals), and logs public verifications. Rules inline.
 */

'use strict';

const pool = require('../config/database');

const FLAG = 'certs.ncrf';
const LEVELS = ['1', '2', '3', '4', '5', '6', '7', '8'];

// ── inline pure rules (exported for tests) ───────────────────────────────────

function normalizeCredits(c) {
  const n = Number(c);
  if (!Number.isFinite(n) || n <= 0 || n > 500) return null;
  return Math.round(n * 100) / 100;
}

function isValidLevel(level) {
  if (level === null || level === undefined || level === '') return true; // optional
  const s = String(level).trim().replace(/^level\s*/i, '');
  return LEVELS.includes(s);
}

function normalizeLevel(level) {
  if (level === null || level === undefined || level === '') return null;
  return String(level).trim().replace(/^level\s*/i, '');
}

function canTransfer(row, to) {
  if (!row || row.transferred_to) return false;
  return String(to || '').trim().length >= 2;
}

function coded(status, message) {
  return Object.assign(new Error(message), { status });
}

// ── data layer ───────────────────────────────────────────────────────────────

async function accumulate(tenantId, { student_id, credits, level, source }) {
  const sid = Number(student_id);
  if (!Number.isInteger(sid) || sid <= 0) throw coded(400, 'student_id must be a valid id');
  const studentCheck = await pool.query('SELECT id FROM users WHERE id = $1 AND tenant_id = $2', [sid, tenantId]);
  if (!studentCheck.rows.length) throw coded(404, 'Student not found in this institute');
  const c = normalizeCredits(credits);
  if (c === null) throw coded(400, 'credits must be 0–500');
  if (!isValidLevel(level)) throw coded(400, 'level must be 1–8');
  const r = await pool.query(
    `INSERT INTO ncrf_credits (tenant_id, student_id, credits, level, source)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [tenantId, sid, c, normalizeLevel(level), String(source || '').slice(0, 120) || null]
  );
  console.log(`🎓 [ncrf] +${c} credits student=${sid} t=${tenantId}`);
  return r.rows[0];
}

async function transfer(tenantId, id, transferredTo) {
  const r = await pool.query('SELECT * FROM ncrf_credits WHERE id = $1 AND tenant_id = $2', [id, tenantId]);
  const row = r.rows[0];
  if (!row) throw coded(404, 'Credit row not found');
  if (!canTransfer(row, transferredTo)) throw coded(409, 'Already transferred or bad destination');
  const upd = await pool.query(
    'UPDATE ncrf_credits SET transferred_to = $3 WHERE id = $1 AND tenant_id = $2 RETURNING *',
    [id, tenantId, String(transferredTo).trim().slice(0, 200)]
  );
  console.log(`🔀 [ncrf] transferred credit=${id} t=${tenantId} → ${transferredTo}`);
  return upd.rows[0];
}

async function listForStudent(tenantId, studentId) {
  const [r, totalRes] = await Promise.all([
    pool.query(
      'SELECT * FROM ncrf_credits WHERE tenant_id = $1 AND student_id = $2 ORDER BY at DESC LIMIT 200',
      [tenantId, studentId]
    ),
    pool.query(
      'SELECT COALESCE(SUM(credits), 0)::numeric AS total FROM ncrf_credits WHERE tenant_id = $1 AND student_id = $2',
      [tenantId, studentId]
    ),
  ]);
  const total = Number(totalRes.rows[0]?.total || 0);
  return { credits: r.rows, total: Math.round(total * 100) / 100 };
}

async function getSeal(tenantId) {
  const r = await pool.query('SELECT * FROM tenant_seals WHERE tenant_id = $1', [tenantId]);
  return r.rows[0] || { tenant_id: tenantId, seal_url: null, issuer_name: 'Acadynex' };
}

async function upsertSeal(tenantId, { seal_url, issuer_name }) {
  const r = await pool.query(
    `INSERT INTO tenant_seals (tenant_id, seal_url, issuer_name, updated_at)
     VALUES ($1,$2,$3,NOW())
     ON CONFLICT (tenant_id) DO UPDATE SET seal_url=$2, issuer_name=$3, updated_at=NOW()
     RETURNING *`,
    [tenantId, String(seal_url || '').slice(0, 500) || null, String(issuer_name || '').slice(0, 200) || 'Acadynex']
  );
  console.log(`🏅 [ncrf] seal updated t=${tenantId}`);
  return r.rows[0];
}

async function logVerification(code, ip) {
  const c = String(code || '').trim().toUpperCase().slice(0, 64);
  if (!c) return null;
  const r = await pool.query(
    'INSERT INTO certificate_verifications (code, verifier_ip) VALUES ($1,$2) RETURNING id, at',
    [c, String(ip || '').slice(0, 64) || null]
  );
  return r.rows[0];
}

module.exports = {
  FLAG, LEVELS,
  normalizeCredits, isValidLevel, normalizeLevel, canTransfer,
  accumulate, transfer, listForStudent, getSeal, upsertSeal, logVerification,
};
