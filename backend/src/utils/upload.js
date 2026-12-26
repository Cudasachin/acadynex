/**
 * upload.js — file-ownership registry helpers for everything multer stores.
 *
 * THE HOLE THIS CLOSES
 * ---------------------------------------------------------------------------
 * src/middleware/upload.js has always generated unguessable names
 * (`Date.now()-<16 hex><ext>` from crypto.randomBytes(8)) and filtered by
 * extension + plausible MIME + executable magic bytes. That is good hygiene, but
 * it is *security by obscurity of the filename*: nothing anywhere recorded WHO
 * uploaded WHAT, so the read side had no choice but to trust the credential
 * rather than the ownership. `/uploads/:filename` therefore resolved to
 * "any authenticated, active account may read any file in backend/uploads",
 * which across a multi-tenant deployment (011_tenancy.sql) means a second
 * institute's teacher with a borrowed account could read the first institute's
 * fee receipts and answer keys as soon as a filename leaked — through a log, a
 * paste, a screen share or a browser history entry.
 *
 * `file_registry` (migration 017) is the missing join between the two sides:
 * every save records (stored_name -> tenant_id, uploaded_by, kind, bytes), so a
 * read can enforce tenancy on the row instead of guessing from the URL, and an
 * audit can answer "who put this file on this disk".
 *
 * LOOKUP CONTRACT FOR THE READ PATH
 * ---------------------------------------------------------------------------
 *   const row = await lookupFile('1728446592031-a1b2c3d4e5f60718.pdf');
 *   if (!row)               -> legacy file (uploaded before 017): no owner known
 *   if (row.tenant_id !== tenantIdOf(req.user)) -> 404, not 403: another
 *        tenant's file must be indistinguishable from a missing file, which is
 *        the convention middleware/scope.js#assertSameTenant() already uses.
 *
 * The pool is required lazily. Importing this module for the pure, DB-free
 * helpers (name safety, SQL fragments) must never open a connection pool — that
 * is what lets tests/hardening.test.cjs exercise the registry rules without a
 * database.
 */

'use strict';

const path = require('path');

/** Maximum length of the original filename we keep for audit/display. */
const ORIGINAL_NAME_MAX = 255;
/** A stored name is `<ms epoch>-<16 hex><.ext>`; anything longer is not ours. */
const STORED_NAME_RE = /^\d{10,16}-[0-9a-f]{16}(\.[A-Za-z0-9]{1,10})?$/;

/**
 * True only for a name this module could have generated.
 *
 * This is the guard the read path uses before handing anything to
 * `path.join(UPLOADS_DIR, name)`, and it is deliberately stricter than the old
 * /^[\w\-.]+$/ in server.js: `\w` happily matches `..`-free but also matches
 * names containing embedded slashes after normalisation, and it accepts
 * `.env`, `foo/` and a 4 KB name. Because the regex anchors the whole string and
 * requires the random hex segment, traversal, absolute paths, dotfiles and
 * NUL-truncated names all fail here rather than at the filesystem.
 *
 * @param {string} storedName basename as it appears in /uploads/<name>
 */
function isSafeStoredName(storedName) {
  if (typeof storedName !== 'string') return false;
  if (storedName.length === 0 || storedName.length > 80) return false;
  if (storedName !== path.basename(storedName)) return false;   // no '/', no '..'
  if (storedName.startsWith('.')) return false;                 // no '.env', no '..'
  if (/[\u0000-\u001f\u007f]/.test(storedName)) return false;   // no control bytes
  if (storedName.includes('..')) return false;
  if (path.isAbsolute(storedName)) return false;
  return STORED_NAME_RE.test(storedName);
}

/**
 * Refuse anything that is not a plain stored basename and hand back the safe
 * value. Used by routes/files.js and reported for the server.js drop-in block.
 */
function assertSafeStoredName(storedName) {
  if (isSafeStoredName(storedName)) return { ok: true, storedName };
  return { ok: false, code: 'BAD_STORED_NAME', error: 'Filename is not a valid stored upload name' };
}

/**
 * The name generator, extracted from multer's storage engine so the value that
 * goes on disk and the value that goes into file_registry can only ever come
 * from one place. `randomBytes(8)` keeps names unguessable; the timestamp keeps
 * them sortable for the cleanup crons.
 */
function generateStoredName(originalName, now = Date.now()) {
  const crypto = require('crypto');
  const rawExt = path.extname(String(originalName || '')).toLowerCase();
  const ext = rawExt.replace(/[^.a-z0-9]/g, '').slice(0, 10);
  return `${now}-${crypto.randomBytes(8).toString('hex')}${ext}`;
}

/** Sanitise the display name before it is stored (it is echoed back to users). */
function sanitizeOriginalName(originalName) {
  const cleaned = String(originalName || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, ORIGINAL_NAME_MAX);
  return cleaned || 'unnamed';
}

const LOOKUP_SQL = `
  SELECT id, stored_name, original_name, tenant_id, uploaded_by, kind, bytes, created_at
    FROM file_registry
   WHERE stored_name = $1
   LIMIT 1
`;

const INSERT_SQL = `
  INSERT INTO file_registry
    (stored_name, original_name, tenant_id, uploaded_by, kind, bytes)
  VALUES ($1, $2, $3, $4, $5, $6)
  ON CONFLICT (stored_name) DO UPDATE
    SET original_name = EXCLUDED.original_name,
        tenant_id     = EXCLUDED.tenant_id,
        uploaded_by   = EXCLUDED.uploaded_by,
        kind          = EXCLUDED.kind,
        bytes         = EXCLUDED.bytes
`;

function db() {
  // Lazy on purpose — see the module header.
  return require('../config/database');
}

/** Normalise multer's three shapes (req.file, req.files array, req.files object). */
function collectMulterFiles(req) {
  const files = [];
  if (req.file) files.push(req.file);
  if (Array.isArray(req.files)) files.push(...req.files);
  else if (req.files && typeof req.files === 'object') {
    for (const value of Object.values(req.files)) {
      if (Array.isArray(value)) files.push(...value);
      else if (value) files.push(value);
    }
  }
  return files.filter(Boolean);
}

/**
 * Who owns this stored file? Returns the row, or null when the row does not
 * exist (a file uploaded before migration 017, or a file that never existed).
 *
 * Never throws: a registry outage must not turn into a 500 on every image in a
 * chat window. Callers that enforce tenancy MUST treat `null` as "unknown
 * owner", not as "public".
 */
async function lookupFile(storedName) {
  const safe = assertSafeStoredName(storedName);
  if (!safe.ok) return null;
  try {
    const res = await db().query(LOOKUP_SQL, [safe.storedName]);
    return res.rows[0] || null;
  } catch (error) {
    console.error('[FILE_REGISTRY] lookup failed:', error.message);
    return null;
  }
}

/**
 * Record one saved file. Called from the multer completion hook in
 * src/middleware/upload.js for every instance (standard / assignment / chat).
 *
 * Deliberate behaviour on failure: log loudly, return false, and let the upload
 * succeed. Refusing the request would lose the user's 50 MB submission after it
 * has already been written to disk, and the read path already has to cope with
 * a missing row (every pre-017 file is missing one).
 */
async function recordUpload(entry = {}) {
  const safe = assertSafeStoredName(entry.storedName);
  if (!safe.ok) {
    console.warn(`[FILE_REGISTRY] refused to register '${entry.storedName}': ${safe.error}`);
    return false;
  }
  const tenantId = /^\d{1,20}$/.test(String(entry.tenantId ?? '')) ? Number(entry.tenantId) : 1;
  const uploadedBy = /^\d{1,20}$/.test(String(entry.uploadedBy ?? '')) ? Number(entry.uploadedBy) : null;
  const kind = String(entry.kind || 'other').slice(0, 40);
  const bytes = Number.isFinite(Number(entry.bytes)) && Number(entry.bytes) >= 0 ? Number(entry.bytes) : null;

  try {
    await db().query(INSERT_SQL, [
      safe.storedName,
      sanitizeOriginalName(entry.originalName),
      tenantId,
      uploadedBy,
      kind,
      bytes,
    ]);
    return true;
  } catch (error) {
    console.error('[FILE_REGISTRY] insert failed for', safe.storedName, ':', error.message);
    return false;
  }
}

/**
 * Register everything multer just wrote for this request.
 * `kind` comes from the multer instance (standard|assignment|chat); a route can
 * refine it with `req.uploadKind` (e.g. 'study_material', 'h5p') so the registry
 * is useful for policy, not just for counting bytes.
 *
 * @param {object} req                 Express request carrying req.user
 * @param {string} kindFallback        label for the multer instance used
 * @param {Array}  [explicitFiles]     multer file objects, when the caller has
 *                                     already filtered them (middleware/upload.js
 *                                     drops the ones the magic-byte scan will
 *                                     unlink). Omit to read req.file/req.files.
 */
async function recordRequestUploads(req, kindFallback = 'standard', explicitFiles) {
  const files = Array.isArray(explicitFiles) ? explicitFiles : collectMulterFiles(req);
  if (files.length === 0) return 0;

  const tenantId = Number(req.user?.tenant_id) || 1;
  const uploadedBy = req.user?.id ?? null;
  const kind = String(req.uploadKind || kindFallback || 'standard').slice(0, 40);

  let recorded = 0;
  for (const file of files) {
    const storedName = path.basename(String(file.filename || ''));
    const ok = await recordUpload({
      storedName,
      originalName: file.originalname,
      tenantId,
      uploadedBy,
      kind,
      bytes: file.size,
    });
    if (ok) recorded++;
  }
  return recorded;
}

module.exports = {
  STORED_NAME_RE,
  isSafeStoredName,
  assertSafeStoredName,
  generateStoredName,
  sanitizeOriginalName,
  collectMulterFiles,
  lookupFile,
  recordUpload,
  recordRequestUploads,
  LOOKUP_SQL,
  INSERT_SQL,
};
