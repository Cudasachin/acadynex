const jwt = require('jsonwebtoken');
const crypto = require('crypto');

/**
 * Hash a JWT token for storage/lookup (never store raw tokens).
 */
const hashToken = (token) => {
  if (!token) return null;
  return crypto.createHash('sha256').update(token).digest('hex');
};

/**
 * Parse JWT expiration string (e.g. '7d', '24h') into milliseconds.
 */
const parseDuration = (duration) => {
  if (typeof duration !== 'string') return 7 * 24 * 60 * 60 * 1000;
  
  const match = duration.match(/^(\d+)([smhd])$/);
  if (!match) return 7 * 24 * 60 * 60 * 1000; // Default 7 days
  
  const value = parseInt(match[1]);
  const unit = match[2];
  
  switch (unit) {
    case 's': return value * 1000;
    case 'm': return value * 60 * 1000;
    case 'h': return value * 60 * 60 * 1000;
    case 'd': return value * 24 * 60 * 60 * 1000;
    default: return 7 * 24 * 60 * 60 * 1000;
  }
};

/**
 * Generate a JWT token for a user.
 * Uses JWT_SECRET and JWT_EXPIRE from environment.
 */
const generateToken = (userId) => {
  if (!process.env.JWT_SECRET) {
    console.error('❌ CRITICAL: JWT_SECRET is not defined in environment variables');
    return null;
  }

  // Use JWT_EXPIRE or fallback to JWT_EXPIRES_IN or '7d'
  const expiresIn = process.env.JWT_EXPIRE || process.env.JWT_EXPIRES_IN || '7d';

  return jwt.sign(
    { id: userId },
    process.env.JWT_SECRET,
    {
      expiresIn,
      algorithm: 'HS256',
      issuer: process.env.JWT_ISSUER || 'acadynex-api',
      audience: process.env.JWT_AUDIENCE || 'acadynex-app',
    }
  );
};

/**
 * Absolute point in time until which a token with no iss/aud may still be
 * accepted. The shim is CLOSED unless an operator explicitly sets a valid
 * timestamp — inheriting it forever is exactly the defect (F-42/R-15).
 * Accepts an ISO-8601 string or epoch milliseconds; anything else is closed.
 */
function legacyJwtCutoffMs() {
  const raw = process.env.LEGACY_JWT_ACCEPT_UNTIL;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const value = raw.trim();
  const ms = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function legacyJwtWindowOpen(now = Date.now()) {
  const cutoff = legacyJwtCutoffMs();
  return cutoff !== null && now < cutoff;
}

let legacyJwtWarned = false;

/**
 * Verify a JWT token.
 * Throws error if invalid or expired.
 */
const verifyToken = (token) => {
  if (!token) {
    throw new Error('No token provided');
  }
  if (!process.env.JWT_SECRET) {
    throw new Error('JWT_SECRET not configured');
  }

  // Pinned algorithm (no confusion) plus issuer/audience binding, so a token
  // minted for another service that shares nothing but the library cannot be
  // replayed here.
  try {
    return jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: ['HS256'],
      issuer: process.env.JWT_ISSUER || 'acadynex-api',
      audience: process.env.JWT_AUDIENCE || 'acadynex-app',
    });
  } catch (err) {
    const msg = String((err && err.message) || '');
    const legacyClaim = msg.includes('jwt issuer invalid') || msg.includes('jwt audience invalid');
    if (!legacyClaim || !legacyJwtWindowOpen()) throw err;
    // Tokens minted before iss/aud existed: signature and expiry still check
    // out. Only truly claim-less tokens qualify — a token minted for ANOTHER
    // service that happens to share JWT_SECRET must never be "legacy".
    const decoded = jwt.verify(token, process.env.JWT_SECRET, { algorithms: ['HS256'] });
    if (decoded && (decoded.iss !== undefined || decoded.aud !== undefined)) throw err;
    if (!legacyJwtWarned) {
      legacyJwtWarned = true;
      console.warn('[JWT] legacy token without iss/aud accepted inside LEGACY_JWT_ACCEPT_UNTIL; remove the fallback when the window closes');
    }
    return decoded;
  }
};

module.exports = {
  generateToken, verifyToken, hashToken, parseDuration, legacyJwtWindowOpen,
};
