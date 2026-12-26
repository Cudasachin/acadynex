'use strict';

const crypto = require('crypto');

// Public, checked-in values are not credentials. The same pattern is used by
// the plugNmeet webhook guard and by server.js's STRICT_SECRETS check.
const PLACEHOLDER_SECRET_RE = /CHANGE_ME|changeme|secret_here|your_password/i;

function isPlaceholderSecret(secret) {
  return typeof secret !== 'string'
    || secret.trim().length === 0
    || PLACEHOLDER_SECRET_RE.test(secret);
}

/**
 * Fail fast at boot in production when a shared secret is still a placeholder.
 * Only VARIABLE NAMES are reported — never values — so a startup log cannot
 * leak a credential. Local development is intentionally unaffected.
 */
/**
 * Razorpay is an optional integration: a deployment that does not sell online
 * (no key pair) still needs a working classroom. Once either credential is
 * present, though, the webhook secret is mandatory — an empty HMAC key would
 * make every forged callback verifiable.
 */
function razorpayConfigured() {
  return !isPlaceholderSecret(process.env.RAZORPAY_KEY_ID)
    || !isPlaceholderSecret(process.env.RAZORPAY_KEY_SECRET);
}

function assertProductionSecrets() {
  if (String(process.env.NODE_ENV || '').toLowerCase() !== 'production') return;

  const offenders = [];
  if (isPlaceholderSecret(process.env.PLUGNMEET_API_SECRET)) offenders.push('PLUGNMEET_API_SECRET');
  if (razorpayConfigured() && isPlaceholderSecret(process.env.RAZORPAY_WEBHOOK_SECRET)) {
    offenders.push('RAZORPAY_WEBHOOK_SECRET');
  }
  if (offenders.length === 0) {
    if (!razorpayConfigured()) {
      // Fail closed, not open: with no secret every webhook verification
      // returns false. Say so once, by variable name, without printing values.
      console.warn('PRODUCTION STARTUP GUARD: Razorpay is not configured; webhook callbacks will be rejected (fail closed).');
    }
    return;
  }

  const error = new Error(
    `PRODUCTION STARTUP GUARD: placeholder or missing secrets detected: ${offenders.join(', ')}. Rotate them before starting the server.`
  );
  error.code = 'PLACEHOLDER_SECRETS_IN_PRODUCTION';
  throw error;
}

/**
 * Razorpay signs the exact request bytes with HMAC-SHA256. A re-serialised
 * body can never match a real delivery, so callers must pass the raw buffer.
 * A placeholder secret is not a secret at all: a forgery signed with the
 * public value must fail even though the HMAC arithmetic is "correct".
 */
function verifyRazorpaySignature(rawBody, signature, secret) {
  if (!rawBody || !signature || isPlaceholderSecret(secret)) return false;
  const bytes = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody), 'utf8');
  const expected = crypto.createHmac('sha256', secret).update(bytes).digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(String(signature), 'utf8');
  return expectedBuf.length === receivedBuf.length && crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

module.exports = { verifyRazorpaySignature, isPlaceholderSecret, assertProductionSecrets };
