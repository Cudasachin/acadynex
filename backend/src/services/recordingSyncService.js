/**
 * recordingSyncService.js — makes recording state self-healing.
 *
 * WHY THIS EXISTS
 * ---------------
 * plugNmeet reports recording progress through webhooks, but the events do not
 * carry the same information. Verified against the vendored plugNmeet sources
 * (plugNmeet-server v2.4.0, plugNmeet-recorder v2.3.0):
 *
 *   event                          record_id  file_path  file_size
 *   ----------------------------  ---------  ---------  ---------
 *   start_recording                    yes        no         no
 *   recording_proceeded                yes       YES        yes
 *   end_recording                      yes       no          no
 *   recording_transcoding_finished     yes        NO         NO   <-- marks 'completed'
 *   recording_failed                   yes        no         no
 *
 * The event that actually marks a recording `completed` carries **no file path**.
 * So the row only becomes playable if the earlier `recording_proceeded` webhook
 * also arrived. Webhooks are retried, but they are also dropped when the LMS is
 * restarting, and plugNmeet de-duplicates by event id — a lost
 * `recording_proceeded` leaves a permanently invisible "completed" recording.
 *
 * This service closes that gap by treating plugNmeet's own API as the source of
 * truth and the DB as a cache:
 *
 *   reconcileRecording(row)   repair one row from plugNmeet
 *   reconcileAll()            repair every plugNmeet row in the retention window
 *
 * It is idempotent and safe to run on a schedule. Nothing here ever fabricates
 * data: a row is only marked `failed` once plugNmeet confirms no such recording
 * exists, and `completed` is only set once a real file path is known.
 */

'use strict';

const pool = require('../config/database');
const { getProvider, PROVIDER_NAME } = require('./meetingProvider');

// The codebase logs with console.* throughout; match that rather than
// introducing a logger module.

/**
 * Convert a plugNmeet wire `file_size` into BYTES for the BIGINT column.
 *
 * The recorder computes `stat.Size() / 1e6`
 * (plugNmeet-recorder/pkg/controllers/transcoder_service.go:292) and the
 * server forwards `ToFixed(mb, 2)` — so the wire value is MEGABYTES with two
 * decimals. Verified live on GCP: a133654-byte file arrived as0.13. The
 * historical comment on toSafeByteCount claimed the wire carried BYTES
 * (524288000.5) — that reading was wrong; the column, the SUM queries and
 * fmtSize in the admin UI are all in bytes.
 *
 * Absent/invalid → null (NOT0): call sites store via COALESCE($n, file_size),
 * so a0 would wipe a value an earlier event already set (observed live).
 *
 * @param {*} raw wire value (MB float) or null/undefined
 * @returns {number|null} bytes
 */
function wireSizeToBytes(raw) {
  const mb = Number(raw);
  if (!Number.isFinite(mb) || mb <= 0) return null;
  // Multiply FIRST: toSafeByteCount truncates to integer and would clip0.5 MB
  // to 0 before the conversion.
  return toSafeByteCount(Math.round(mb * 1000000));
}

/**
 * Coerce a plugNmeet `file_size` into a value Postgres will accept in a BIGINT
 * column.
 *
 * `RecordingInfoEvent.file_size` is a proto **float** (the server sends
 * `ToFixed(size, 2)`), so the JSON can legitimately be `524288000.5` — or, for
 * very large values, `5.24288e+08`. Passing either straight to a BIGINT
 * parameter raises `invalid input syntax for type bigint`, which would abort the
 * whole webhook and leave no recording row at all.
 *
 * @param {*} value
 * @returns {number|null}
 */
function toSafeByteCount(value) {
  if (value === null || value === undefined || value === '') return null;
  // Reject non-numeric types BEFORE Number() coercion, because Number(true) === 1
  // and Number([]) === 0 would silently record a 1-byte or 0-byte file.
  if (typeof value === 'boolean' || typeof value === 'object') return null;
  if (typeof value !== 'number' && typeof value !== 'string') return null;

  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n < 0) return null;
  // Bytes are whole numbers. Truncate rather than round: the fractional part is
  // a float32 artefact and rounding could report one byte more than the file
  // actually has. Guarantees a value Postgres will accept in a BIGINT column.
  const whole = Math.floor(n);
  if (!Number.isSafeInteger(whole)) return null;
  return whole;
}

/**
 * Duration in seconds for a class, derived from what the LMS already measured.
 * plugNmeet sends no duration, so `class_recordings.duration` would otherwise
 * always be NULL and the UI would show "—".
 */
async function classDurationSeconds(classId) {
  const res = await pool.query(
    `SELECT actual_duration_minutes,
            EXTRACT(EPOCH FROM (COALESCE(ended_at, NOW()) - started_at))::int AS computed
       FROM live_classes
      WHERE id = $1`,
    [classId]
  );
  if (res.rows.length === 0) return null;
  const row = res.rows[0];
  const minutes = row.actual_duration_minutes != null ? Number(row.actual_duration_minutes) : null;
  if (minutes != null && minutes > 0) return Math.round(minutes * 60);
  if (row.computed != null && row.computed > 0) return row.computed;
  return null;
}

/**
 * Find a recording on the plugNmeet side.
 *
 * @param {number} classId
 * @param {string|null} recordId - our `external_recording_id`, when known
 * @returns {Promise<object|null>} a RecordingInfo with a usable file_path
 */
async function findOnMeetingServer(classId, recordId) {
  let list;
  try {
    list = await getProvider().fetchRecordings(classId);
  } catch (err) {
    console.warn(`[REC-SYNC] plugNmeet unreachable for class ${classId}: ${err.message}`);
    return null;
  }
  if (!Array.isArray(list) || list.length === 0) return null;

  if (recordId) {
    // The plugNmeet SDK is protobuf-es, so the fields are camelCase:
    // `recordId`, `filePath`, `creationTime`. The snake_case spellings are
    // accepted too, because the plugNmeet webhook payload uses them.
    const match = list.find((r) => (r.recordId || r.record_id || r.recording_id) === String(recordId));
    if (match) return match;
  }

  // `recording_proceeded` can be dropped, leaving us with no external id. Fall
  // back to the newest recording for this room.
  const withPath = list.filter((r) => r && (r.filePath || r.file_path));
  if (withPath.length === 0) return null;
  // `creation_time` is int64 [jstype = JS_STRING] in the protocol: a Unix
  // timestamp as a NUMERIC STRING, not an ISO date. `Date.parse("1758362400")`
  // is NaN, so the previous comparison produced NaN for every row and the
  // "newest recording" fallback picked an arbitrary one.
  //
  // Both shapes are accepted — a numeric string, a number, a BigInt, or an ISO
  // date — and seconds are promoted to milliseconds so the ordering is
  // consistent whichever unit the server used.
  const timeOf = (r) => {
    const raw = r.creationTime ?? r.creation_time ?? 0;
    if (typeof raw === 'bigint') return Number(raw) > 1e12 ? Number(raw) : Number(raw) * 1000;
    if (typeof raw === 'number') return raw > 1e12 ? raw : raw * 1000;
    const str = String(raw).trim();
    if (/^\d+$/.test(str)) {
      const n = Number(str);
      return n > 1e12 ? n : n * 1000;
    }
    const parsed = Date.parse(str);
    return Number.isFinite(parsed) ? parsed : 0;
  };
  return withPath.sort((a, b) => timeOf(b) - timeOf(a))[0];
}

/**
 * Reconcile one `class_recordings` row against plugNmeet.
 *
 * @param {object} row - a `class_recordings` row (needs id, class_id,
 *                       external_recording_id, file_path, status)
 * @param {{markMissingFailed?: boolean}} [opts]
 * @returns {Promise<{ id:number, changed:boolean, action:string, detail?:string }>}
 */
async function reconcileRecording(row, opts = {}) {
  const { markMissingFailed = false } = opts;
  const result = { id: row.id, changed: false, action: 'noop' };

  const match = await findOnMeetingServer(row.class_id, row.external_recording_id);
  const rawPath = match ? (match.file_path || match.filePath) : null;
  const rawSize = match ? (match.file_size != null ? match.file_size : match.fileSize) : null;

  if (!match || !rawPath) {
    // plugNmeet has no usable file for this recording. Only conclude "failed"
    // when plugNmeet answered and simply has nothing — a network failure must
    // not destroy a row that is probably fine.
    const answered = await providerAnswered(row.class_id);
    if (markMissingFailed && answered) {
      await pool.query(
        `UPDATE class_recordings
            SET status = 'failed', updated_at = NOW()
          WHERE id = $1 AND status <> 'completed'`,
        [row.id]
      );
      return { ...result, changed: true, action: 'marked_failed' };
    }
    return { ...result, detail: answered ? 'no_file_on_meeting_server' : 'meeting_server_unreachable' };
  }

  const { normalizeRecordingPath } = require('../controllers/webhookController');
  const { relPath, basename } = normalizeRecordingPath(rawPath);
  const fileName = basename || rawPath.split('/').filter(Boolean).pop();
  const filePathToStore = relPath || rawPath;
  const fileSize = wireSizeToBytes(rawSize);
  const duration = await classDurationSeconds(row.class_id);
  const externalId = match.recordId || match.record_id || match.recording_id || row.external_recording_id;

  const before = {
    file_name: row.file_name,
    file_path: row.file_path,
    file_size: row.file_size,
    status: row.status,
    duration: row.duration,
  };

  await pool.query(
    `UPDATE class_recordings
        SET file_name       = COALESCE($2, file_name),
            file_path       = COALESCE($3, file_path),
            file_size       = COALESCE($4, file_size),
            external_recording_id = COALESCE($5, external_recording_id),
            status          = CASE WHEN COALESCE(status, 'completed') IN ('recording','processing','interrupted','failed')
                                   THEN 'completed' ELSE status END,
            ended_at        = COALESCE(ended_at, NOW()),
            duration        = COALESCE(duration, $6),
            updated_at      = NOW()
      WHERE id = $1`,
    [row.id, fileName, filePathToStore, fileSize, externalId ? String(externalId) : null, duration]
  );

  const changed =
    before.file_path !== rawPath ||
    before.file_name !== fileName ||
    before.file_size !== fileSize ||
    (before.status !== 'completed' && ['recording', 'processing', 'interrupted', 'failed'].includes(before.status)) ||
    (before.duration == null && duration != null);

  return { ...result, changed, action: changed ? 'repaired' : 'noop' };
}

/** Cheap reachability probe so a network blip is never read as "no recording". */
async function providerAnswered() {
  // The old probe called `isRoomActive`, which swallows its own errors and
  // returns false — so this function ALWAYS answered "yes, the server
  // answered", even when plugnmeet was down. `mark_missing_failed` then flipped
  // every healthy recording to 'failed' during an outage, and the purge
  // deleted them. The provider now exposes an explicit reachability probe.
  //
  // The old sticky `_serverReachable` latch is gone: once it went false it
  // never reset, so a single blip disabled the guard for the rest of the
  // process's life.
  const provider = getProvider();
  if (typeof provider.probeReachable === 'function') {
    const probe = await provider.probeReachable();
    return probe.reachable === true;
  }
  // Fallback for a provider without the probe: treat a thrown error as
  // "unreachable" and anything else as "answered".
  try {
    await provider.isRoomActive('__sync_probe__');
    return true;
  } catch {
    return false;
  }
}

/**
 * Repair every plugNmeet recording row in the retention window.
 *
 * Targets only rows that need attention:
 *   - no `file_path` (the `recording_proceeded` webhook was lost), or
 *   - stuck in a non-terminal state (`recording` / `processing` / `interrupted`)
 *     for longer than a few minutes, or
 *   - `completed` but with no duration recorded.
 *
 * @param {{limit?: number, markMissingFailed?: boolean}} [opts]
 */
/**
 * Flip recordings still stuck in `recording` after their class ended to
 * `interrupted` (docs/upgrade/04 F9).
 *
 * A `start_recording` webhook followed by a recorder/LMS crash left the row in
 * `recording` forever until the next LMS restart: the UI showed REC, the purge
 * skipped it (`status != 'recording'`), and the orphan-file sweep skipped the
 * MP4 because the row still referenced it — a permanent disk leak. The class
 * ending is the authority: once `live_classes.ended_at` is older than the
 * grace window, no legitimate recording can still be running, and a late
 * `recording_proceeded`/`end_recording` webhook will still overwrite this
 * state if the file does show up.
 *
 * @param {number} graceMinutes - how long after class end to allow finalising
 * @returns {Promise<number>} rows reaped
 */
async function reapStuckRecordings(graceMinutes = 30) {
  const res = await pool.query(
    `UPDATE class_recordings r
        SET status = 'interrupted',
            updated_at = NOW()
       FROM live_classes lc
      WHERE r.class_id = lc.id
        AND r.recording_provider = $1
        AND r.status = 'recording'
        AND lc.ended_at IS NOT NULL
        AND lc.ended_at < NOW() - make_interval(mins => $2::int)`,
    [PROVIDER_NAME, Number(graceMinutes)]
  );
  const reaped = res.rowCount || 0;
  if (reaped > 0) {
    console.warn(
      `[REC-SYNC] reaped ${reaped} recording(s) stuck in 'recording' after class end -> interrupted`
    );
  }
  return reaped;
}

async function reconcileAll(opts = {}) {
  const { limit = 50, markMissingFailed = false, ids = null } = opts;

  // Clear stuck rows first so they stop being scanned and re-reported.
  await reapStuckRecordings();

  const params = [PROVIDER_NAME];
  let idFilter = '';
  if (Array.isArray(ids) && ids.length > 0) {
    // Repair ONLY these rows. The webhook's inline backfill used to call
    // `reconcileAll({ limit: 1 })`, which scans every tenant's rows ordered by
    // created_at DESC — so it almost always repaired a DIFFERENT recording and
    // left the one that had just lost its path unrepaired.
    params.push(ids);
    idFilter = ` AND r.id = ANY($${params.length}::int[])`;
  }
  params.push(limit);

  const candidates = await pool.query(
    `SELECT r.id, r.class_id, r.external_recording_id, r.file_path, r.file_name,
            r.file_size, r.status, r.duration, r.created_at, r.updated_at
       FROM class_recordings r
       JOIN tenants t ON t.id = r.tenant_id
      WHERE r.recording_provider = $1${idFilter}
        -- Repair every recording the tenant can still watch. The old 48-hour
        -- window silently stopped repairing a lost path on day three, even
        -- though the replay was promised for 14/30/45 days.
        AND COALESCE(
              r.expires_at,
              r.created_at + make_interval(days => COALESCE(t.replay_retention_days, 30))
            ) > NOW()
        AND (
              r.file_path IS NULL
           OR r.status IN ('recording', 'processing', 'interrupted')
           OR (r.duration IS NULL AND r.file_path IS NOT NULL)
           OR (r.status = 'failed' AND r.file_path IS NULL)
        )
      ORDER BY r.created_at DESC
      LIMIT $${params.length}`,
    params
  );

  if (candidates.rows.length === 0) {
    return { scanned: 0, repaired: 0, failed: 0, detail: 'nothing_to_do' };
  }

  let repaired = 0;
  let failed = 0;
  for (const row of candidates.rows) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await reconcileRecording(row, { markMissingFailed });
      if (r.action === 'repaired') repaired++;
      if (r.action === 'marked_failed') failed++;
    } catch (err) {
      console.error(`[REC-SYNC] row ${row.id} (class ${row.class_id}) failed: ${err.message}`);
    }
  }

  console.info(
    `[REC-SYNC] scanned ${candidates.rows.length}, repaired ${repaired}, marked failed ${failed}`
  );
  return { scanned: candidates.rows.length, repaired, failed };
}

module.exports = {
  wireSizeToBytes,
  reapStuckRecordings,
  reconcileRecording,
  // Exported for tests: the reconciler's server lookup is the piece that was
  // silently broken by the SDK field-name mismatch.
  findOnMeetingServer,
  reconcileAll,
  toSafeByteCount,
  classDurationSeconds,
};
