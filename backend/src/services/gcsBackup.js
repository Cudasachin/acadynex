/**
 * gcsBackup.js — the LMS half of the offsite recording backup (Phase 8 #4).
 *
 * The recorder's hook (infrastructure/plugNmeet-recorder/hooks/upload-to-gcs.sh)
 * copies every finished recording to
 *
 *     gs://<bucket>/<prefix>/<room_id>/<file_name>
 *
 * and this module derives the SAME key from a class_recordings row — the class
 * id gives the room id (`acadynex-class-{id}`, see plugnmeetAdapter.toRoomId)
 * and `file_name` is what the webhook stored. Both sides therefore agree
 * without any bookkeeping table, which is what lets a purge delete the offsite
 * copy too. Without that, "deleted" recordings would live on in the bucket
 * until the lifecycle rule caught up.
 *
 * Pre-rename recordings were uploaded under `edusuite-class-{id}` keys, so a
 * purge deletes the canonical `acadynex-class-{id}` object and the legacy
 * spelling too (the hook always uploads under the room's own id, which is
 * already the canonical prefix for new classes).
 *
 * Auth is the GCE metadata server's VM service account: no key file to mount,
 * rotate or leak. Off GCE (local dev) `GCS_BACKUP_BUCKET` is empty and every
 * entry point here is a no-op.
 *
 * Everything is best-effort on purpose: a bucket that is unreachable must never
 * block or fail a local delete, or a full/naughty bucket would pin disk space
 * on the host. Failures are logged with a [GCS-BACKUP] prefix so they are
 * greppable in the backend log.
 */

'use strict';

const METADATA_TOKEN_URL =
  'http://169.254.169.254/computeMetadata/v1/instance/service-accounts/default/token';
const TOKEN_TIMEOUT_MS = 5000;

function bucket() {
  return (process.env.GCS_BACKUP_BUCKET || '').trim();
}

function prefix() {
  return (process.env.GCS_BACKUP_PREFIX || 'recordings').trim().replace(/^\/+|\/+$/g, '');
}

function configured() {
  return bucket().length > 0;
}

/**
 * The object key for a class_recordings row, or null when the row cannot name
 * one (no file name / no class) — in that case there is nothing to delete.
 *
 * @param {{class_id?: number|string, file_name?: string}} row
 * @returns {string|null}
 */
function objectNameFor(row) {
  if (!row || !row.file_name || row.class_id === null || row.class_id === undefined) return null;
  // Required lazily: meetingProvider keeps the plugNmeet SDK out of the module
  // load path on purpose, and pulling it in at require() time would undo that.
  const { toRoomId } = require('./plugnmeetAdapter');
  return `${prefix()}/${toRoomId(row.class_id)}/${String(row.file_name)}`;
}

/**
 * Legacy spelling of {@link objectNameFor} for pre-rename uploads
 * (`edusuite-class-{id}`). Delete-only: uploads always use the live room id,
 * which is already the canonical `acadynex-class-{id}`.
 */
function legacyObjectNamesFor(row) {
  if (!row || !row.file_name || row.class_id === null || row.class_id === undefined) return [];
  return [`${prefix()}/edusuite-class-${row.class_id}/${String(row.file_name)}`];
}

/**
 * A short-lived access token for the VM's own service account.
 *
 * @returns {Promise<string>}
 * @throws when there is no metadata server (not on GCE) or no token issued
 */
async function metadataToken() {
  const res = await fetch(METADATA_TOKEN_URL, {
    headers: { 'Metadata-Flavor': 'Google' },
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`metadata token HTTP ${res.status}`);
  const body = await res.json();
  if (!body.access_token) throw new Error('metadata token response had no access_token');
  return body.access_token;
}

/**
 * Delete one object. Resolves true when it is gone (or was never there).
 *
 * @param {string} objectName
 * @returns {Promise<boolean>}
 */
async function deleteObject(objectName) {
  const b = bucket();
  if (!b || !objectName) return false;

  // One retry: the metadata token can be briefly unavailable on VM start.
  let token;
  try {
    token = await metadataToken();
  } catch {
    await new Promise((r) => setTimeout(r, 500));
    token = await metadataToken();
  }

  const url =
    `https://storage.googleapis.com/storage/v1/b/${encodeURIComponent(b)}/o/` +
    `${encodeURIComponent(objectName)}`;
  const res = await fetch(url, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(TOKEN_TIMEOUT_MS),
  });
  if (res.status === 404) return true; // already gone — the goal either way
  if (!res.ok) throw new Error(`delete HTTP ${res.status}`);
  return true;
}

/**
 * Delete the offsite copy of a recording. Never throws, never blocks the caller
 * for longer than the two timeouts above.
 *
 * @param {{class_id?: number|string, file_name?: string}} row
 * @param {string} [context] what triggered the delete, for the log line
 * @returns {Promise<boolean>} true when the copy is gone
 */
async function deleteRecording(row, context = 'delete') {
  if (!configured()) return false;
  const objectName = objectNameFor(row);
  if (!objectName) return false;

  try {
    const ok = await deleteObject(objectName);
    // Pre-rename offsite copies, if any (404-true when absent — same cost as
    // no-ops, and they close the retention hole for renamed rooms).
    let legacyOk = true;
    for (const legacyName of legacyObjectNamesFor(row)) {
      legacyOk = (await deleteObject(legacyName)) && legacyOk;
    }
    const done = ok && legacyOk;
    if (done) console.log(`[GCS-BACKUP] removed gs://${bucket()}/${objectName} (${context})`);
    return done;
  } catch (err) {
    // The local copy is gone and this one is not: say so loudly. The bucket's
    // lifecycle rule is the backstop, but a leak here is a retention bug.
    console.error(
      `[GCS-BACKUP] could not remove gs://${bucket()}/${objectName} (${context}): ${err.message}`
    );
    return false;
  }
}

module.exports = {
  configured,
  objectNameFor,
  deleteRecording,
  // Exported for tests
  __internals: { metadataToken, deleteObject, bucket, prefix },
};
