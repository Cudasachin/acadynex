/**
 * signedUrls.js — capability URLs for the H5P player.
 *
 * The player runs in the browser and fetches library files, content media and
 * resume state with plain tags and jQuery.ajax — neither of which can send an
 * Authorization header. So these URLs carry their own authorization instead:
 * short-lived HMACs over exactly what they grant, verified by middleware
 * before the Lumi handlers ever run.
 *
 * Two token kinds, both `dot`-joined so they survive URL paths and queries:
 *   user token   `<userId>.<tenantId>.<role>.<exp>.<sig>` — who may act
 *                (resume state endpoints). The middleware synthesizes req.user
 *                from it, so the permission system below still sees a real
 *                user. Role rides along because batch access branches on it;
 *                staleness is bounded by the 2h expiry, which is strictly
 *                fresher than the product's 7-day JWTs.
 *   file token   `<exp>.<sig>` — grants one content's media for a bounded
 *                window. Bound to the CONTENT, not the file: the player model
 *                hands out a base URL (`/content/<id>/<sig>`) and the client
 *                appends `/<file>` paths the server cannot know ahead of time.
 *                Per-file binding is impossible here by construction; the
 *                model itself (membership-gated) is what keeps the URLs from
 *                leaking, and expiry bounds any leak to the window.
 *
 * Secret: URL_SIGNING_SECRET, the same key the /api/files/sign system uses.
 * When it is missing, signing throws and playback endpoints answer 503 —
 * the identical contract as file signing. Never fall back to unsigned URLs.
 */

'use strict';

const crypto = require('crypto');

const USER_TOKEN_TTL_SECONDS = 2 * 60 * 60;
const FILE_TOKEN_TTL_SECONDS = 2 * 60 * 60;

function secret() {
  const value = process.env.URL_SIGNING_SECRET;
  if (!value) {
    throw Object.assign(new Error('URL_SIGNING_SECRET is not configured'), {
      code: 'URL_SIGNING_SECRET_MISSING',
    });
  }
  return value;
}

function hmac(payload) {
  return crypto.createHmac('sha256', secret()).update(payload, 'utf8').digest('base64url');
}

function timingSafeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

/** Mint a user token for H5P ajax/state URLs. `user` is the LMS session user. */
function signUserToken(user, ttlSeconds = USER_TOKEN_TTL_SECONDS) {
  const userId = String(user.id);
  const tenantId = String(user.tenant_id ?? user.tenantId ?? 1);
  const role = String(user.role || 'student');
  if (!/^\d+$/.test(userId) || !/^\d+$/.test(tenantId) || !/^[a-z_]+$/.test(role)) {
    throw new Error('Cannot sign an H5P token for a user without a numeric id');
  }
  const exp = nowSeconds() + ttlSeconds;
  const sig = hmac(`${userId}.${tenantId}.${role}.${exp}`);
  return `${userId}.${tenantId}.${role}.${exp}.${sig}`;
}

/** Verify a user token. Returns { userId, tenantId, role } or null. */
function verifyUserToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 5) return null;
  const [userId, tenantId, role, expRaw, sig] = parts;
  if (!/^\d+$/.test(userId) || !/^\d+$/.test(tenantId) || !/^[a-z_]+$/.test(role) || !/^\d+$/.test(expRaw)) {
    return null;
  }
  if (Number(expRaw) < nowSeconds()) return null;
  let expected;
  try {
    expected = hmac(`${userId}.${tenantId}.${role}.${expRaw}`);
  } catch {
    return null;
  }
  if (!timingSafeEqual(sig, expected)) return null;
  return { userId, tenantId, role };
}

/** Mint a content-scoped file token. See the header note for why the file
 *  itself is not part of the signature. */
function signFileToken(contentId, ttlSeconds = FILE_TOKEN_TTL_SECONDS) {
  const cleanId = String(contentId);
  if (!cleanId) {
    throw new Error('Cannot sign an H5P file URL without a content id');
  }
  const exp = nowSeconds() + ttlSeconds;
  const sig = hmac(`content:${cleanId}:${exp}`);
  return `${exp}.${sig}`;
}

/** Verify a file token against the content being requested. */
function verifyFileToken(token, contentId) {
  if (!token || typeof token !== 'string') return false;
  // sig itself is base64url (no dots), so the last dot separates exp from sig
  // even though current tokens always have exactly two segments.
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return false;
  const expRaw = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!/^\d+$/.test(expRaw)) return false;
  if (Number(expRaw) < nowSeconds()) return false;
  const cleanId = String(contentId);
  if (!cleanId) return false;
  let expected;
  try {
    expected = hmac(`content:${cleanId}:${expRaw}`);
  } catch {
    return false;
  }
  return timingSafeEqual(sig, expected);
}

module.exports = {
  signUserToken,
  verifyUserToken,
  signFileToken,
  verifyFileToken,
  USER_TOKEN_TTL_SECONDS,
  FILE_TOKEN_TTL_SECONDS,
};
