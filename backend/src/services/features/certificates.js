'use strict';

const pool = require('../../config/database');
const { canAccessBatch, tenantIdOf } = require('../../middleware/scope');
const { generateCertificateCode, isActive, publicCertificateView } = require('./certificateRules');

async function instituteName(tenantId) {
  const id = Number(tenantId) || 1;
  // The tenant row is the source of truth once 036 has backfilled it; an
  // explicitly empty institute_name falls through to the setting and finally
  // to the plain "Acadynex" default.
  try {
    const tenant = await pool.query(
      `SELECT COALESCE(institute_name, name) AS name FROM tenants WHERE id = $1`,
      [id]
    );
    const name = String(tenant.rows[0]?.name || '').trim();
    if (name) return name;
  } catch {
    // Pre-036 schema (no institute_name column): use the settings row below.
  }

  try {
    const r = await pool.query(
      `SELECT value FROM system_settings
        WHERE key = 'institute_name' AND tenant_id IN ($1, 1)
        ORDER BY tenant_id DESC LIMIT 1`,
      [id]
    );
    return String(r.rows[0]?.value || '').trim() || null;
  } catch {
    return null;
  }
}

/**
 * Issue certificates to every PASSING result on a published paper.
 * Idempotent: an active certificate for the same paper is returned, not
 * duplicated. A teacher may issue only for a batch they can access.
 */
async function issueForAssessment({ user, assessmentId }) {
  const tenantId = tenantIdOf(user);
  const a = await pool.query(
    `SELECT a.*, b.name AS batch_name, c.title AS course_title
       FROM assessments a
       LEFT JOIN batches b ON b.id = a.batch_id
       LEFT JOIN courses c ON c.id = a.course_id
      WHERE a.id = $1 AND a.tenant_id = $2`,
    [assessmentId, tenantId]
  );
  if (!a.rows.length) return { status: 404, error: 'Assessment not found' };
  const assessment = a.rows[0];

  if (!(await canAccessBatch(user, assessment.batch_id))) {
    return { status: 403, error: 'Access denied', code: 'OUT_OF_SCOPE' };
  }
  if (!assessment.results_published_at) {
    return { status: 409, error: 'Publish the results before issuing certificates' };
  }

  const results = await pool.query(
    `SELECT r.student_id, r.score, r.max_score, r.percentage, u.name AS student_name
       FROM assessment_results r
       JOIN users u ON u.id = r.student_id AND u.tenant_id = $2
      WHERE r.assessment_id = $1 AND r.tenant_id = $2 AND r.outcome = 'pass'
      ORDER BY r.percentage DESC`,
    [assessment.id, tenantId]
  );
  if (!results.rows.length) {
    return { status: 409, error: 'No student has a passing result on this paper' };
  }

  const institute = await instituteName(tenantId);
  const meta = {
    institute_name: institute || 'Acadynex',
    assessment_title: assessment.title,
    batch_name: assessment.batch_name || null,
    course_title: assessment.course_title || null,
  };

  let issued = 0;
  let existing = 0;
  const certificates = [];

  for (const row of results.rows) {
    const already = await pool.query(
      `SELECT * FROM certificates
        WHERE tenant_id = $1 AND student_id = $2 AND assessment_id = $3
          AND certificate_type = 'assessment_pass' AND revoked_at IS NULL
        LIMIT 1`,
      [tenantId, row.student_id, assessment.id]
    );
    if (already.rows.length) {
      const prev = already.rows[0];
      if (Number(prev.score) !== Number(row.score) || Number(prev.max_score) !== Number(row.max_score) || Number(prev.percentage) !== Number(row.percentage)) {
        const refreshed = await pool.query(
          `UPDATE certificates
              SET score = $1, max_score = $2, percentage = $3, recipient_name = $4
            WHERE id = $5 AND tenant_id = $6
            RETURNING *`,
          [row.score, row.max_score, row.percentage, row.student_name, prev.id, tenantId]
        );
        certificates.push(refreshed.rows[0] || prev);
      } else {
        certificates.push(prev);
      }
      existing += 1;
      continue;
    }

    let inserted = null;
    // A code collision is astronomically unlikely, but retry instead of
    // turning a certificate into a 500.
    for (let attempt = 0; attempt < 5 && !inserted; attempt += 1) {
      try {
        const res = await pool.query(
          `INSERT INTO certificates
             (tenant_id, student_id, batch_id, assessment_id, certificate_type,
              title, recipient_name, score, max_score, percentage, code,
              issued_by, metadata)
           VALUES ($1,$2,$3,$4,'assessment_pass',$5,$6,$7,$8,$9,$10,$11,$12::jsonb)
           RETURNING *`,
          [
            tenantId,
            row.student_id,
            assessment.batch_id || null,
            assessment.id,
            `${assessment.title} — Certificate of Achievement`.slice(0, 200),
            row.student_name,
            row.score,
            row.max_score,
            row.percentage,
            generateCertificateCode(),
            user.id,
            JSON.stringify(meta),
          ]
        );
        inserted = res.rows[0];
        issued += 1;
      } catch (err) {
        if (err.code !== '23505') throw err;
      }
    }
    if (inserted) certificates.push(inserted);
  }

  return { status: 200, issued, existing, certificates };
}

async function verifyCode(code) {
  const r = await pool.query(
    `SELECT code, title, certificate_type, recipient_name, score, max_score,
            percentage, grade, issued_at, revoked_at, metadata
       FROM certificates WHERE code = $1`,
    [String(code || '').trim().toUpperCase()]
  );
  return r.rows[0] ? publicCertificateView(r.rows[0]) : null;
}

async function listForStudent(user, limit = 100) {
  const r = await pool.query(
    `SELECT title, certificate_type, recipient_name, score, max_score,
            percentage, grade, code, issued_at, revoked_at, metadata
       FROM certificates
      WHERE tenant_id = $1 AND student_id = $2
      ORDER BY issued_at DESC
      LIMIT $3`,
    [tenantIdOf(user), user.id, Math.min(Math.max(Number(limit) || 100, 1), 200)]
  );
  return r.rows.map(publicCertificateView);
}

async function revoke({ user, id, reason }) {
  const tenantId = tenantIdOf(user);
  const r = await pool.query(
    `UPDATE certificates
        SET revoked_at = NOW(), revoked_by = $3, revocation_reason = $4
      WHERE id = $1 AND tenant_id = $2 AND revoked_at IS NULL
      RETURNING *`,
    [id, tenantId, user.id, String(reason || '').slice(0, 500) || null]
  );
  return r.rows[0] || null;
}

async function issueManual({ user, studentId, batchId = null, title, courseTitle, batchName, grade, percentage }) {
  const tenantId = tenantIdOf(user);
  const sid = Number(studentId);
  if (!Number.isInteger(sid) || sid <= 0) return { status: 400, error: 'Valid student_id is required' };
  const s = await pool.query(
    'SELECT id, name FROM users WHERE id = $1 AND tenant_id = $2',
    [sid, tenantId]
  );
  if (!s.rows.length) return { status: 404, error: 'Student not found in this institute' };
  if (batchId && !(await canAccessBatch(user, batchId))) {
    return { status: 403, error: 'Access denied', code: 'OUT_OF_SCOPE' };
  }
  const institute = await instituteName(tenantId);
  const cleanTitle = String(title || courseTitle || batchName || 'Course Completion Certificate').trim().slice(0, 200);
  const pct = percentage !== '' && percentage !== undefined && percentage !== null && Number.isFinite(Number(percentage))
    ? Number(percentage)
    : null;
  const meta = {
    institute_name: institute || 'Acadynex',
    batch_name: batchName || null,
    course_title: courseTitle || cleanTitle,
  };
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const res = await pool.query(
        `INSERT INTO certificates
           (tenant_id, student_id, batch_id, assessment_id, certificate_type,
            title, recipient_name, score, max_score, percentage, grade, code,
            issued_by, metadata)
         VALUES ($1,$2,$3,NULL,'batch_completion',$4,$5,NULL,NULL,$6,$7,$8,$9,$10::jsonb)
         RETURNING *`,
        [
          tenantId,
          sid,
          batchId ? Number(batchId) : null,
          cleanTitle,
          s.rows[0].name,
          pct,
          grade ? String(grade).slice(0, 40) : null,
          generateCertificateCode(),
          user.id,
          JSON.stringify(meta),
        ]
      );
      return { status: 201, certificate: res.rows[0] };
    } catch (err) {
      if (err.code !== '23505') throw err;
    }
  }
  return { status: 500, error: 'Could not allocate verification code' };
}

module.exports = {
  generateCertificateCode,
  publicCertificateView,
  isActive,
  issueForAssessment,
  issueManual,
  verifyCode,
  listForStudent,
  revoke,
};
