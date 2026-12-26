'use strict';

/**
 * passwordPolicy.js — the single password rule for every interactive set path.
 *
 *   - at least 8 characters (was 6 in some places, 8 in others)
 *   - at most 72 bytes (bcrypt silently truncates past 72, so longer input
 *     would let two different passwords share one hash)
 *   - at least one letter and one digit
 *
 * Generated credentials (demo passwords, payment-flow temp passwords, bulk
 * imports) do not go through here: they are random or temporary by
 * construction, and rejecting them would break provisioning, not harden it.
 */

const MIN_LENGTH = 8;
const MAX_BYTES = 72;

function validatePassword(password) {
  if (typeof password !== 'string' || password.length === 0) {
    return { ok: false, error: 'Password is required' };
  }
  if (password.length < MIN_LENGTH) {
    return { ok: false, error: `Password must be at least ${MIN_LENGTH} characters` };
  }
  if (Buffer.byteLength(password, 'utf8') > MAX_BYTES) {
    return { ok: false, error: 'Password must be at most 72 characters' };
  }
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return { ok: false, error: 'Password must include both letters and numbers' };
  }
  return { ok: true };
}

module.exports = { validatePassword, MIN_LENGTH, MAX_BYTES };
