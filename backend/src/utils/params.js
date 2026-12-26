/**
 * params.js — route-parameter validation.
 *
 * Every primary key in this schema is an integer (verified: no `uuid` id
 * columns exist), so a path parameter like `/api/courses/abc` is not a
 * resource id at all — it is a malformed request.
 *
 * Before this existed, such a request reached Postgres and failed the integer
 * cast: `invalid input syntax for type integer: "abc"` (SQLSTATE 22P02). The
 * route answered 500 "Server error" for what is really a client mistake, and
 * every one of those wrote a Postgres ERROR to the log. Eleven endpoints
 * behaved that way.
 *
 * `numericIdParam` is an Express `router.param` handler, so it runs before
 * the route handler and answers 404 — the resource does not exist — without
 * spending a database round trip.
 */

'use strict';

const NUMERIC_RE = /^\d+$/;

/**
 * A positive, safe integer, or null.
 * Leading zeros are accepted ("007" -> 7) because the value is only ever
 * compared, never echoed back.
 *
 * @param {unknown} raw
 * @returns {number|null}
 */
function parseId(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!NUMERIC_RE.test(s)) return null;
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1) return null;
  return n;
}

/**
 * Express `router.param(name, handler)` middleware that rejects a
 * non-integer parameter with a 404.
 *
 * @param {string} [name] the route parameter to guard
 * @returns {(req: import('express').Request, res: import('express').Response, next: import('express').NextFunction, value: string) => void}
 */
function numericIdParam(name = 'id') {
  return (req, res, next, value) => {
    if (parseId(value) === null) {
      return res.status(404).json({ error: 'Not found' });
    }
    next();
  };
}

module.exports = { parseId, numericIdParam };
