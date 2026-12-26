'use strict';

const crypto = require('crypto');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

/** Pure: a short, unambiguous public code. */
function generateCertificateCode(random = crypto.randomBytes) {
  const bytes = random(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    if (i === 3) out += '-';
  }
  return `ACAD-${out}`;
}

function isActive(certificate, now = new Date()) {
  return Boolean(certificate) && !certificate.revoked_at
    && (!certificate.expires_at || new Date(certificate.expires_at) > now);
}

/** Public projection: no email, phone, user id or internal notes. */
function publicCertificateView(row) {
  if (!row) return null;
  const meta = row.metadata || {};
  return {
    code: row.code,
    status: row.revoked_at ? 'revoked' : 'valid',
    title: row.title,
    certificate_type: row.certificate_type,
    recipient_name: row.recipient_name,
    score: row.score === null || row.score === undefined ? null : Number(row.score),
    max_score: row.max_score === null || row.max_score === undefined ? null : Number(row.max_score),
    percentage: row.percentage === null || row.percentage === undefined ? null : Number(row.percentage),
    grade: row.grade || null,
    issued_at: row.issued_at,
    revoked_at: row.revoked_at || null,
    institute_name: meta.institute_name || null,
    batch_name: meta.batch_name || null,
    course_title: meta.course_title || null,
    assessment_title: meta.assessment_title || null,
  };
}

module.exports = { CODE_ALPHABET, generateCertificateCode, isActive, publicCertificateView };
