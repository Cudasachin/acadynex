'use strict';

/**
 * Socket.IO origin policy (SEC-004).
 *
 * Credentials are sent on the socket, so the origin allowlist is a security
 * control, not a convenience. Two origin values need care:
 *
 *  - no Origin header: a native client (the Android socket.io client) is not a
 *    browser and cannot be driven by a hostile page, so it is allowed;
 *  - `Origin: null`: a sandboxed iframe / file:// document DOES run in a
 *    browser. Allowing it unconditionally let any sandboxed page open an
 *    authenticated socket in the victim's context. It is now opt-in for the
 *    Android WebView only via SOCKET_ALLOW_NULL_ORIGIN=true.
 *
 * `SOCKET_CORS_STRICT=false` remains a deliberate, loud incident-triage escape
 * hatch; it is never the default.
 */

const BUILT_IN_ORIGINS = [
  'https://acadynex.vita-m.com',
  'http://localhost:3000',
  'http://localhost:5173',
];

function truthy(value) {
  return String(value == null ? '' : value).toLowerCase() === 'true';
}

function allowedOrigins(env) {
  const extra = String(env.SOCKET_ALLOWED_ORIGINS || '')
    .split(',')
    .map((origin) => origin.trim());
  return [...new Set([env.FRONTEND_URL, ...extra, ...BUILT_IN_ORIGINS]
    .map((origin) => String(origin || '').trim())
    .filter(Boolean))];
}

function isSocketOriginAllowed(origin, env = process.env) {
  const value = origin == null ? '' : String(origin);
  if (!value) return true; // native clients send no Origin header
  if (allowedOrigins(env).includes(value)) return true;
  if (String(env.SOCKET_CORS_STRICT || 'true').toLowerCase() === 'false') return true;
  if (value === 'null') return truthy(env.SOCKET_ALLOW_NULL_ORIGIN);
  return false;
}

module.exports = { isSocketOriginAllowed, allowedOrigins };
