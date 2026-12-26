/**
 * socketOrigin — the single place where the browser derives the Socket.IO host.
 *
 * The REST client (services/api.js) uses `VITE_API_URL` with a `/api` default;
 * sockets live on the same Node process, but at `/socket.io`, so the `/api`
 * suffix must be dropped. Three call sites used to do that three different
 * ways, and only one of them handled a cross-origin API URL correctly.
 *
 *   - no VITE_API_URL / relative "/api"  → the page's own origin
 *   - "https://api.example.com/api"      → "https://api.example.com"
 *   - "http://localhost:4000/api/"       → "http://localhost:4000"
 *
 * `new URL(value, pageOrigin)` handles all of these, including protocol-relative
 * values, without string surgery that can break a hostname containing "api".
 */
function pageOrigin() {
  return typeof window === 'undefined' ? '' : window.location.origin;
}

export function socketOrigin() {
  const apiUrl = (import.meta.env.VITE_API_URL || '').trim();
  if (!apiUrl) return pageOrigin();
  try {
    return new URL(apiUrl, pageOrigin()).origin;
  } catch {
    // A malformed configured URL must not send sockets to an invented host.
    return pageOrigin();
  }
}

export default socketOrigin;
