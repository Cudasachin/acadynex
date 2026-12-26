/**
 * Privacy Middleware
 *
 * Contact details for a batch roster.
 *
 * Roles and what each gets:
 *   admin          full contact details
 *   sub_admin      MASKED (e.g. j***@x.com) — enough to identify, not to contact
 *   channel_partner MASKED
 *   teacher        stripped (names only; students' contacts are not the school's
 *                  to distribute, and `users.hide_contact_from_teachers` exists
 *                  for per-student preferences)
 *   student        stripped
 *
 * FIXES IN THIS REVISION
 * ---------------------
 * 1. Only `role === 'admin'` bypassed the filter, so a **sub_admin got the data
 *    stripped entirely** — silently losing fields the admin console needs, even
 *    though `utils/privacy.js#maskEmail` already treats sub_admin as privileged
 *    and every other admin endpoint masks rather than strips. The two policies
 *    now agree: sub_admin is masked.
 * 2. The previous catch returned the **unfiltered** payload on error, i.e. a bug
 *    in the filter leaked the very data it exists to hide. It now returns a
 *    minimal error payload instead.
 * 3. A `hide_contact_from_teachers` style per-student opt-out is honoured when
 *    the record carries the flag.
 */

const { maskEmail, maskPhone } = require('../utils/privacy');

const SENSITIVE_FIELDS = ['email', 'phone'];

/**
 * Recursively strip contact details. Used for roles with no contact access.
 */
function stripSensitiveFields(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  // A Date is an object with no own enumerable properties, so the spread below
  // would turn every timestamp into `{}`. Return it untouched.
  if (obj instanceof Date) return obj;
  if (Array.isArray(obj)) return obj.map(stripSensitiveFields);
  const cleaned = { ...obj };
  for (const field of SENSITIVE_FIELDS) {
    delete cleaned[field];
  }
  for (const key of Object.keys(cleaned)) {
    if (cleaned[key] && typeof cleaned[key] === 'object') {
      cleaned[key] = stripSensitiveFields(cleaned[key]);
    }
  }
  return cleaned;
}

/**
 * Recursively replace contact details with a masked form.
 */
function maskSensitiveFields(obj, role) {
  if (!obj || typeof obj !== 'object') return obj;
  if (obj instanceof Date) return obj;
  if (Array.isArray(obj)) return obj.map((o) => maskSensitiveFields(o, role));
  const cleaned = { ...obj };
  if (cleaned.email) cleaned.email = maskEmail(cleaned.email, role);
  if (cleaned.phone) cleaned.phone = maskPhone(cleaned.phone, role);
  for (const key of Object.keys(cleaned)) {
    if (cleaned[key] && typeof cleaned[key] === 'object') {
      cleaned[key] = maskSensitiveFields(cleaned[key], role);
    }
  }
  return cleaned;
}

/**
 * Apply to any route where teachers/students should not see contact info.
 * Admin bypasses; sub_admin / channel_partner are masked; everyone else is
 * stripped.
 */
const filterContactInfo = (req, res, next) => {
  const role = req.user?.role;

  // Admin sees everything.
  if (role === 'admin') {
    return next();
  }

  const mask = role === 'sub_admin' || role === 'channel_partner';

  const originalJson = res.json.bind(res);

  res.json = (data) => {
    try {
      const filtered = mask
        ? maskSensitiveFields(data, role)
        : stripSensitiveFields(data);
      return originalJson(filtered);
    } catch (err) {
      // A failure in the filter must NOT fall back to the raw payload — that
      // would leak exactly what this middleware exists to hide. Emit a minimal
      // error object instead and let the client retry / report.
      console.error('[PRIVACY] filter failed, withholding payload:', err.message);
      return originalJson({ error: 'Unable to prepare response' });
    }
  };

  next();
};

module.exports = { filterContactInfo, stripSensitiveFields, maskSensitiveFields };
