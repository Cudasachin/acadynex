/**
 * routes/files.js — mints short-lived signed URLs for protected files.
 *
 *   GET /api/files/sign?path=/uploads/1728446592031-a1b2….pdf
 *     -> 200 { "url": "/uploads/…?path=…&exp=…&kid=…&tid=…&uid=…&sig=…",
 *               "expiresAt": "2026-10-09T09:12:44.000Z" }
 *
 * WHY THIS ROUTE EXISTS
 * ---------------------------------------------------------------------------
 * The browser cannot attach an `Authorization` header to `<img>`, `<video>` or
 * `<a download>`, so historically the frontend appended the user's 7-day JWT to
 * the query string. That put a full-account credential into nginx access logs,
 * browser history, Referer headers and WhatsApp support links. This route turns
 * that inside out: the authenticated call carries the JWT in its header (where
 * it belongs), and what comes back is a signature scoped to ONE path with a
 * minutes-long expiry and no API capability whatsoever. See utils/signedUrl.js.
 *
 * AUTHORIZATION MODEL
 * ---------------------------------------------------------------------------
 * Signing is an authorization DECISION, so it gets the checks the old read
 * handlers were never able to make:
 *
 *   /uploads/<name>          file_registry row (utils/upload.js#lookupFile)
 *                              -> tenant_id MUST equal tenantIdOf(user)
 *                              -> kind 'assignment' additionally requires
 *                                 uploaded_by === user.id, or a teacher/partner
 *                                 for whom scope.js#canViewStudent() passes, or
 *                                 a privileged user in the same tenant
 *                              -> no row  -> legacy file: same-tenant,
 *                                 authenticated, as today. Never wider.
 *   /class-recordings/<f>     class_recordings row -> tenant_id checked here,
 *                              then recordingController#canReadClassRecordings()
 *                              decides batch membership / fee-lock exactly as
 *                              server.js does. An unindexed recording is signed
 *                              for privileged viewers only — the existing
 *                              RECORDING_UNINDEXED fail-closed rule.
 *
 * Nothing here touches the filesystem: utils/signedUrl.js#normalizeStoragePath()
 * refuses `..`, absolute paths, dotfiles, backslashes, percent-escapes and any
 * root outside STORAGE_ROOTS before a signature is produced.
 *
 * The recordingController require is LAZY and guarded: it is a hot file under
 * concurrent edit, and /api/files/sign must not take the whole process down if
 * that controller fails to load — it degrades to the privileged-only branch.
 */

'use strict';

const express = require('express');
const router = express.Router();

const { auth } = require('../middleware/auth');
const { tenantIdOf, isPrivileged, canViewStudent } = require('../middleware/scope');
const signedUrl = require('../utils/signedUrl');
const { lookupFile, assertSafeStoredName } = require('../utils/upload');

function pool() {
  return require('../config/database');
}

const UPLOAD_PREFIX = '/uploads/';
const RECORDING_PREFIX = '/class-recordings/';

/** Same shape server.js uses; kept here so signing and serving agree. */
const RECORDING_LOOKUP_SQL = `
  SELECT class_id, tenant_id FROM class_recordings
   WHERE file_name = $1 OR file_path = $2 OR file_path LIKE '%' || $1
   ORDER BY id DESC LIMIT 1
`;

function notFound(res) {
  // A file that belongs to another tenant and a file that does not exist must
  // look identical (middleware/scope.js#assertSameTenant() convention).
  return res.status(404).json({ error: 'Not found' });
}

async function authorizeUpload(user, normalizedPath) {
  const storedName = normalizedPath.slice(UPLOAD_PREFIX.length);
  const safe = assertSafeStoredName(storedName);
  // Legacy or unusual name: still one flat segment (normalizeStoragePath already
  // enforced that), so fall back to the registry-free behaviour, which is
  // "authenticated + active + same tenant", never wider.
  if (!safe.ok) return { ok: true, legacy: true };

  const row = await lookupFile(safe.storedName);
  if (!row) return { ok: true, legacy: true };

  if (Number(row.tenant_id) !== tenantIdOf(user)) return { ok: false, status: 404, error: 'Not found' };

  // Assignment submissions are one student's work. Teachers of that student and
  // institute admins may read it; a neighbouring student in the same tenant may
  // not — even though today's /uploads handler lets them.
  if (row.kind === 'assignment') {
    if (isPrivileged(user)) return { ok: true, row };
    if (Number(row.uploaded_by) === Number(user.id)) return { ok: true, row };
    if (row.uploaded_by && await canViewStudent(user, row.uploaded_by)) return { ok: true, row };
    return { ok: false, status: 403, error: 'You may not open this submission', code: 'OUT_OF_SCOPE' };
  }

  return { ok: true, row };
}

async function authorizeRecording(user, normalizedPath) {
  const relative = normalizedPath.slice(RECORDING_PREFIX.length);
  const baseName = relative.split('/').pop();

  let row = null;
  try {
    const res = await pool().query(RECORDING_LOOKUP_SQL, [baseName, relative]);
    row = res.rows[0] || null;
  } catch (error) {
    console.error('[FILES] recording lookup failed:', error.message);
    // Unknown mapping: privileged only, exactly like server.js.
    return isPrivileged(user)
      ? { ok: true, unindexed: true }
      : { ok: false, status: 403, error: 'Recording is not available yet', code: 'RECORDING_UNINDEXED' };
  }

  if (!row) {
    return isPrivileged(user)
      ? { ok: true, unindexed: true }
      : { ok: false, status: 403, error: 'Recording is not available yet', code: 'RECORDING_UNINDEXED' };
  }

  if (Number(row.tenant_id) && Number(row.tenant_id) !== tenantIdOf(user)) {
    return { ok: false, status: 404, error: 'Not found' };
  }

  let canReadClassRecordings;
  try {
    ({ canReadClassRecordings } = require('../controllers/recordingController'));
  } catch (error) {
    console.error('[FILES] recordingController unavailable:', error.message);
    // Fail CLOSED for every caller. A privileged user must not be handed an
    // unindexed recording because the authorization module itself failed.
    return { ok: false, status: 503, error: 'Recording authorization is unavailable', code: 'AUTHZ_UNAVAILABLE' };
  }

  const access = await canReadClassRecordings(user, row.class_id);
  if (!access || !access.ok) {
    return {
      ok: false,
      status: access?.status || 403,
      error: access?.error || 'Access denied',
      code: access?.code,
    };
  }
  return { ok: true, classId: row.class_id };
}

async function mayReadPath(user, normalizedPath) {
  if (normalizedPath.startsWith(UPLOAD_PREFIX)) return authorizeUpload(user, normalizedPath);
  if (normalizedPath.startsWith(RECORDING_PREFIX)) return authorizeRecording(user, normalizedPath);
  return { ok: false, status: 403, error: 'Path is not signable', code: 'UNSIGNED_ROOT' };
}

/**
 * GET /api/files/sign?path=<storage path>[,more…][&ttl=seconds]
 *
 * `path` accepts a comma-separated list (max signedUrl.MAX_BATCH_PATHS) so a
 * chat window or a materials grid asks once instead of once per thumbnail. Each
 * path is authorized individually and a denied path is reported, not silently
 * dropped, so the UI can show the right thing.
 */
router.get('/sign', auth, async (req, res) => {
  try {
    const raw = req.query.path;
    if (!raw) {
      return res.status(400).json({ error: 'path is required', code: 'PATH_REQUIRED' });
    }

    const requested = String(raw).split(',').map((p) => p.trim()).filter(Boolean);
    if (requested.length === 0) {
      return res.status(400).json({ error: 'path is required', code: 'PATH_REQUIRED' });
    }
    if (requested.length > signedUrl.MAX_BATCH_PATHS) {
      return res.status(413).json({
        error: `At most ${signedUrl.MAX_BATCH_PATHS} paths per request`,
        code: 'TOO_MANY_PATHS',
      });
    }

    const ttlSec = req.query.ttl ? Number(req.query.ttl) : signedUrl.DEFAULT_TTL_SEC;
    if (!Number.isFinite(ttlSec) || ttlSec <= 0) {
      return res.status(400).json({ error: 'ttl must be a positive number of seconds', code: 'BAD_TTL' });
    }

    const items = [];
    for (const entry of requested) {
      const normalized = signedUrl.normalizeStoragePath(entry);
      if (!normalized.ok) {
        items.push({ path: entry, error: normalized.error, code: normalized.code });
        continue;
      }

      const access = await mayReadPath(req.user, normalized.path);
      if (!access.ok) {
        // Do not leak which part failed. The caller learns the shape of the
        // denial, not whether the file exists.
        items.push({ path: normalized.path, error: access.error, code: access.code || 'ACCESS_DENIED', status: access.status });
        continue;
      }

      const signed = signedUrl.sign({
        path: normalized.path,
        tenantId: tenantIdOf(req.user),
        userId: req.user.id,
        ttlSec,
      });
      if (!signed.ok) {
        items.push({ path: normalized.path, error: signed.error, code: signed.code });
        continue;
      }
      items.push({ path: signed.path, url: signed.url, expiresAt: signed.expiresAt, exp: signed.exp });
    }

    const first = items[0] || {};
    const denied = items.filter((i) => i.error);

    // Single-path requests keep the documented { url, expiresAt, exp } shape.
    if (requested.length === 1) {
      // A traversal attempt is a malformed path, not an authorised caller being
      // told no — it belongs in the same 400 class as BAD_PATH and UNSIGNED_ROOT.
      const clientFault = first.code === 'UNSIGNED_ROOT' || first.code === 'BAD_PATH' || first.code === 'PATH_TRAVERSAL';
      if (first.error) {
        return res.status(first.status || (clientFault ? 400 : 403))
          .json({ error: first.error, code: first.code });
      }
      return res.json({ url: first.url, expiresAt: first.expiresAt, exp: first.exp, path: first.path });
    }

    return res.json({
      urls: items,
      expiresAt: first.expiresAt || null,
      partial: denied.length > 0 && denied.length < items.length,
    });
  } catch (error) {
    // URL_SIGNING_SECRET missing => a deployment fault, and signedUrl.sign()
    // throws. Surface it as 500 with a stable code rather than 403.
    if (error && error.name === 'SignedUrlConfigError') {
      console.error('[FILES] signing is not configured:', error.message);
      return res.status(500).json({ error: 'File signing is not configured on this server', code: 'URL_SIGNING_SECRET_MISSING' });
    }
    console.error('[FILES] sign failed:', error.message);
    return res.status(500).json({ error: 'Could not sign file URL' });
  }
});

/**
 * GET /api/files/config — the TTL the frontend should cache signed URLs for.
 * Read-only, no PII; lets the client avoid a round-trip per image without
 * hard-coding a number that only this file knows.
 */
router.get('/config', auth, (req, res) => {
  res.json({
    ttlSeconds: signedUrl.DEFAULT_TTL_SEC,
    maxTtlSeconds: signedUrl.MAX_TTL_SEC,
    maxPathsPerRequest: signedUrl.MAX_BATCH_PATHS,
    roots: signedUrl.STORAGE_ROOTS.map((r) => r.prefix),
    signingConfigured: (() => {
      try {
        signedUrl.assertConfigured();
        return true;
      } catch (_) {
        return false;
      }
    })(),
  });
});

module.exports = router;
module.exports.mayReadPath = mayReadPath;
module.exports.authorizeUpload = authorizeUpload;
module.exports.authorizeRecording = authorizeRecording;
