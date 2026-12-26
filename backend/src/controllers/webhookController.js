/**
 * webhookController.js — Receives plugNmeet webhook events.
 *
 * plugNmeet v2 (server 2.4.x) signs webhook requests with a LiveKit-style
 * access token (HS256 JWT):
 *
 *   Header:  Authorization: <jwt>   (also duplicated as Hash-Token)
 *   Token:   signed with the plugNmeet `api_secret`
 *            issuer (`iss`) = the plugNmeet `api_key`
 *            custom claim `sha256` = base64(sha256(rawBody))
 *            valid for 5 minutes
 *
 * All events are verified, idempotent, and logged. Recording events from
 * plugNmeet only carry `room_id` (no metadata), so the LMS class is resolved
 * through the deterministic `external_room_id` stored on live_classes.
 */

'use strict';

const pool = require('../config/database');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { processClassCompletion } = require('./classUnitController');
// Shared with the periodic reconciliation job so the webhook path and the
// background job can never disagree about how a plugNmeet value is interpreted.
const { classDurationSeconds, wireSizeToBytes } = require('../services/recordingSyncService');

// plugNmeet's recording sizes arrive in MEGABYTES: the recorder computes
// `stat.Size() / 1e6` (transcoder_service.go:292) and the server forwards it
// via ToFixed(size, 2). Verified live on GCP: a115886-byte file arrived as
// 0.11 and landed in the BIGINT byte column as 0, so every admin size read
// (fmtSize) showed nothing. The column — and the SUM queries over it — are in
// BYTES (comms storage tests), so convert here. toSafeByteCount still runs
// first so a stray decimal can never break the cast.
function recordingInfoBytes(info) {
  const raw = info != null ? (info.file_size != null ? info.file_size : info.fileSize) : null;
  return wireSizeToBytes(raw);
}
// Used when the tenant's retention tier cannot be read at record time.
const FALLBACK_RETENTION_DAYS = 30;

const PLUGNMEET_API_KEY    = process.env.PLUGNMEET_API_KEY    || 'ACADYNEX_PLUGNMEET_KEY';
const PLUGNMEET_API_SECRET = process.env.PLUGNMEET_API_SECRET || 'CHANGE_ME_acadynex_plugnmeet_secret_min_32_chars';

// A webhook is only as trustworthy as the secret that signs it. The committed
// CHANGE_ME placeholder is PUBLIC, so any delivery verified against it can be
// forged by anyone who has read the source. Treat an unset/placeholder secret
// as unconfigured and fail closed until an operator rotates to a private one.
// server.js intentionally boots with the placeholder (to stay in sync with
// config.yaml), so this guard — not the boot check — is what stops forgery.
function isUsableWebhookSecret(secret) {
  return typeof secret === 'string'
    && secret.trim().length > 0
    && !/CHANGE_ME|changeme|secret_here|your_password/i.test(secret);
}
const WEBHOOK_SECRET_USABLE = isUsableWebhookSecret(process.env.PLUGNMEET_API_SECRET);

/**
 * Verify the LiveKit-style JWT from the Authorization header against the raw
 * body. Returns true only if the token is valid, issued by our api_key, and
 * its `sha256` claim matches the request body.
 */
function normalizeToken(token) {
  if (Array.isArray(token)) token = token[0];
  if (typeof token !== 'string') return token;
  const trimmed = token.trim();
  // A proxy or a future plugNmeet may prefix the scheme; verify the JWT itself.
  return /^Bearer\s+/i.test(trimmed) ? trimmed.replace(/^Bearer\s+/i, '') : trimmed;
}

function verifySignature(rawBody, token) {
  if (!WEBHOOK_SECRET_USABLE) {
    console.warn('[WEBHOOK] PLUGNMEET_API_SECRET is unset or still the public placeholder — rejecting delivery. Rotate to a private secret (PLUGNMEET_INTEGRATION.md §4).');
    return false;
  }
  token = normalizeToken(token);
  if (!token || !rawBody) return false;

  try {
    // `issuer` matches jwt.Expected{Issuer: apiKey} in plugNmeet's VerifyRequest.
    // clockTolerance: the LMS and plugNmeet hosts are separate machines — more
    // than 5 minutes of drift used to reject EVERY webhook with 401 until the
    // 15-minute reconciler partially rescued the rows (docs/upgrade/04 F7).
    const decoded = jwt.verify(token, PLUGNMEET_API_SECRET, {
      algorithms: ['HS256'],
      issuer: PLUGNMEET_API_KEY,
      clockTolerance: 300,
    });

    if (!decoded || typeof decoded.sha256 !== 'string') return false;

    const sha = crypto.createHash('sha256').update(rawBody).digest('base64');
    // Constant-time compare
    const a = Buffer.from(String(decoded.sha256));
    const b = Buffer.from(sha);
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch (err) {
    console.warn('[WEBHOOK] Signature verification failed:', err.message);
    return false;
  }
}

/**
 * Resolve the LMS class id from a plugNmeet room id / metadata.
 * Order:
 *   1. room.metadata.extraData.acadynex_class_id  (room/participant events)
 *   1b. legacy extraData spelling edusuite_class_id (both shapes)
 *   2. deterministic room id  "acadynex-class-{id}" (legacy "edusuite-class-{id}")
 *   3. live_classes.external_room_id  (recording events have no metadata)
 */
async function resolveClassId(roomId, metadata) {
  if (metadata) {
    try {
      const parsed = typeof metadata === 'string' ? JSON.parse(metadata) : metadata;
      if (parsed && parsed.extraData && (parsed.extraData.acadynex_class_id || parsed.extraData.edusuite_class_id)) {
        return parsed.extraData.acadynex_class_id || parsed.extraData.edusuite_class_id;
      }
      // Older metadata shape (pre-v2 webhooks) — tolerate it
      if (parsed && (parsed.acadynex_class_id || parsed.edusuite_class_id)) {
        return parsed.acadynex_class_id || parsed.edusuite_class_id;
      }
    } catch (e) {
      // fall through
    }
  }

  if (roomId) {
    // Lazy require: the adapter is the single owner of the prefix list.
    const { parseRoomId } = require('../services/plugnmeetAdapter');
    const parsed = parseRoomId(roomId);
    if (parsed !== null) return parsed;
  }

  if (roomId) {
    const res = await pool.query(
      'SELECT id FROM live_classes WHERE external_room_id = $1 LIMIT 1',
      [roomId]
    );
    if (res.rows.length > 0) return res.rows[0].id;
  }

  return null;
}

/**
 * Normalize a plugNmeet `recording_info.file_path` into a path relative to the
 * LMS recordings directory.
 *
 * plugNmeet's recorder reports paths **relative to `recording_files_path`**
 * (`/recordings`), built as `<sub_path>/<room_id>/<file>` — for this deployment
 * `node_01/acadynex-class-123/rec-abc.mp4` (pre-rename rows carry
 * `node_01/edusuite-class-123/…` and resolve
 * identically; see
 * `BuildFinalPath()` in plugNmeet-recorder/pkg/utils/utils.go and
 * `RECORDING_PROCEEDED` in pkg/controllers/transcoder_service.go).
 *
 * Older/other builds have been seen sending the container-absolute form
 * (`/recordings/node_01/…`). Storing that verbatim breaks three things:
 *   1. `stream_url` resolves to `class-recordings/recordings/node_01/…`, a path
 *      that does not exist → **every recording 404s**;
 *   2. disk cleanup can never unlink the file, so MP4s leak forever;
 *   3. downloads fail the same way.
 *
 * So we strip a leading `recordings/` segment when present and otherwise keep the
 * path as-is, storing something relative to `class-recordings` that the static
 * route in server.js can resolve directly.
 */
function normalizeRecordingPath(filePath) {
  if (!filePath || typeof filePath !== 'string') return { relPath: null, basename: null };

  // Normalise separators, collapse duplicate slashes, drop "./" and any
  // leading slash. Result is a bare relative path such as
  // "recordings/node_01/a.mp4" or "node_01/a.mp4".
  let cleaned = filePath
    .replace(/\\/g, '/')
    .replace(/\/{2,}/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');

  // Strip the container mount point if present, as a whole path SEGMENT so that
  // "recordings/…" matches but "myrecordings/…" does not.
  if (cleaned === 'recordings' || cleaned === './recordings') return { relPath: null, basename: null };
  if (cleaned.startsWith('recordings/')) cleaned = cleaned.slice('recordings/'.length);

  // Guard against traversal in a value we later join onto a real path.
  const segments = cleaned.split('/').filter((s) => s && s !== '.' && s !== '..');
  if (segments.length === 0) return { relPath: null, basename: null };

  const basename = segments[segments.length - 1];
  return {
    relPath: segments.length > 1 ? segments.slice(0, -1).join('/') + '/' + basename : basename,
    basename,
  };
}

/**
 * The class a webhook event refers to, with the institute that owns it.
 *
 * A webhook has no `req.user`, so tenancy cannot come from the caller — it has
 * to come from the row the event is about. Every write below is stamped with
 * this tenant and every `WHERE` is pinned to it, because `class_recordings`,
 * `class_participants` and `live_classes` all carry `tenant_id` (011_tenancy.sql)
 * and their column DEFAULT is 1: an un-stamped insert would file the second
 * institute's recordings, attendance and replay-retention under the first one.
 *
 * Returns null when the class resolves to a row whose own tenant disagrees with
 * its batch's tenant — corrupt data, and writing against it could mix two
 * institutes' recording ledgers.
 *
 * Returns `{resolvable:false}` (still an object, not null) when no class row
 * exists yet — plugNmeet can deliver `room_created` before our own row lands,
 * and a retried event can outlive a purged class. The caller acknowledges such
 * events with 200 and writes nothing: stamping them with the fallback tenant 1
 * used to push attendance/recording INSERTs into FK failures, which made
 * plugNmeet retry in a storm (docs/upgrade/04 F6). A class whose batch_id is
 * NULL still resolves — batches are LEFT JOINed so the class's own tenant is
 * used instead of silently dropping the event.
 */
async function loadClassContext(classId) {
  if (!classId) return null;
  const res = await pool.query(
    `SELECT lc.id, lc.tenant_id, lc.batch_id, lc.status, b.tenant_id AS batch_tenant_id
       FROM live_classes lc
       LEFT JOIN batches b ON b.id = lc.batch_id
      WHERE lc.id = $1`,
    [classId]
  );
  if (res.rows.length === 0) {
    return { id: classId, tenantId: 1, batchId: null, status: null, resolvable: false };
  }
  const row = res.rows[0];
  const tenant = Number(row.tenant_id) || 1;
  if (row.batch_tenant_id !== null && (Number(row.batch_tenant_id) || 1) !== tenant) {
    console.warn(`[WEBHOOK] class ${classId} tenant=${tenant} but batch tenant=${row.batch_tenant_id} — refusing`);
    return null;
  }
  return {
    id: row.id,
    tenantId: tenant,
    batchId: row.batch_id,
    status: row.status,
    resolvable: true,
  };
}

/**
 * Idempotently upsert a plugNmeet recording row by external_recording_id.
 */
async function upsertRecording(classCtx, recordingInfo) {
  const recordId = recordingInfo.record_id || recordingInfo.recordId;
  if (!recordId) return;

  const rawPath = recordingInfo.file_path || recordingInfo.filePath || null;
  const { relPath, basename } = normalizeRecordingPath(rawPath);
  // The wire value is MB (see recordingInfoBytes); conversion + BIGINT
  // guarding happen there so no call site can forget either.
  const fileSize = recordingInfoBytes(recordingInfo);

  // Scoped to THIS class, not just to the record id: an id that happened to
  // collide with another institute's row must update nothing.
  const existing = await pool.query(
    'SELECT id, status, file_path FROM class_recordings WHERE external_recording_id = $1 AND class_id = $2 AND tenant_id = $3',
    [recordId, classCtx.id, classCtx.tenantId]
  );

  if (existing.rows.length === 0) {
    // Freeze the replay window at record time.
    //
    // `expires_at` is the promise the student sees ("available for N more
    // days"). It was never written, so the purge fell back to the tenant's
    // CURRENT tier: a tenant whose plan was downgraded lost recordings that
    // the UI still promised. `retention_days` is stored alongside it so the
    // tier in force at record time is visible.
    let retentionDays = FALLBACK_RETENTION_DAYS;
    try {
      const quotaService = require('../services/quotaService');
      const limits = await quotaService.getLimits(classCtx.tenantId);
      retentionDays = Math.max(1, parseInt(limits.replay_retention_days, 10) || FALLBACK_RETENTION_DAYS);
    } catch (err) {
      console.warn('[WEBHOOK] could not read the retention tier, using the default:', err.message);
    }

    await pool.query(
      `INSERT INTO class_recordings
         (class_id, external_recording_id, status, recording_provider, file_name, file_path, file_size,
          duration, started_at, tenant_id, retention_days, expires_at)
       VALUES ($1, $2, 'recording', 'plugnmeet', $3, $4, $5, $6, NOW(), $7, $8,
               NOW() + make_interval(days => $8::int))`,
      [classCtx.id, recordId, basename, relPath, fileSize, await classDurationSeconds(classCtx.id), classCtx.tenantId, retentionDays]
    );
    return { inserted: true, recordId };
  }

  // Update fields that are now available; never regress 'completed' → 'recording'
  const current = existing.rows[0];
  const nextStatus = current.status === 'completed' ? 'completed' : undefined;
  await pool.query(
    `UPDATE class_recordings
        SET file_name = COALESCE($2, file_name),
            file_path = COALESCE($3, file_path),
            file_size = COALESCE($4, file_size),
            duration  = COALESCE(duration, $5),
            status    = COALESCE($6, status)
      WHERE id = $1 AND tenant_id = $7`,
    [current.id, basename, relPath, fileSize, await classDurationSeconds(classCtx.id), nextStatus, classCtx.tenantId]
  );
  return { inserted: false, recordId, hasPath: !!current.file_path || !!relPath };
}

exports.handlePlugNmeetWebhook = async (req, res) => {
  try {
    const rawBody = req.rawBody;
    // plugNmeet sends the token in BOTH Authorization and Hash-Token headers
    const token = req.headers['authorization'] || req.headers['hash-token'];

    if (!rawBody || !verifySignature(rawBody, token)) {
      console.error('[WEBHOOK] Invalid signature from plugNmeet');
      return res.status(401).json({ error: 'Invalid signature' });
    }

    const payload = JSON.parse(rawBody);
    const event = (payload.event || '').toLowerCase();

    const roomId = payload.room?.room_id || null;
    const metadata = payload.room?.metadata || null;
    const classId = await resolveClassId(roomId, metadata);

    console.log(`[WEBHOOK] Received ${event} room=${roomId} classId=${classId}`);

    if (!classId) {
      return res.status(200).json({ ok: true, msg: 'Ignored: No classId found' });
    }

    // Resolve the owning institute before any write. An event for a class we
    // cannot attribute is acknowledged (plugNmeet must not retry forever) but
    // never applied to rows.
    const classCtx = await loadClassContext(classId);
    if (!classCtx || !classCtx.resolvable) {
      console.warn(`[WEBHOOK] ${event} for class ${classId} — class not resolvable or tenant-inconsistent, ignored`);
      return res.status(200).json({ ok: true, msg: 'Ignored: class not attributable to a tenant' });
    }
    const tenantId = classCtx.tenantId;

    switch (event) {
      case 'room_created':
        // plugNmeet's own event fired when the room is created. The LMS already
        // created the room (teacher clicked Start Class), so there is nothing to
        // persist here — acknowledge it. (Verified against v2.4.0 source:
        // RoomModel.sendRoomCreatedWebhook.)
        console.log(`[WEBHOOK] room_created for class ${classId} — room ready, awaiting teacher join`);
        break;

      case 'room_started':
        // LMS remains authoritative: only allow scheduled → live. Never flip
        // a completed/cancelled class back to live.
        await pool.query(
          `UPDATE live_classes
              SET status = 'live',
                  started_at = COALESCE(started_at, NOW())
            WHERE id = $1 AND tenant_id = $2 AND status IN ('scheduled', 'live')`,
          [classId, tenantId]
        );
        break;

      case 'session_ended':
      case 'room_finished':
        // Teacher ended the room (or it expired) — run LMS completion logic.
        // processClassCompletion is idempotent (safe on repeated webhooks).
        // `session_ended` is plugNmeet's own teardown event (fires just before
        // the LiveKit `room_finished`), so handling both keeps the LMS in sync
        // even if the LiveKit webhook is delayed. (Verified against v2.4.0
        // source: RoomModel.sendSessionEndedWebhook / WebhookModel.roomFinished.)
        try {
          const cls = await pool.query(
            'SELECT status FROM live_classes WHERE id = $1 AND tenant_id = $2',
            [classId, tenantId]
          );
          if (cls.rows.length > 0 && ['live', 'scheduled'].includes(cls.rows[0].status)) {
            const result = await processClassCompletion(classId, false);
            // The webhook itself proves the room tore down, so the recorder
            // slot can return to the pool immediately. Without this, a teacher
            // who ends class from inside the room (the footer's red button)
            // would hold the slot until the expires_at cron reclaims it, and
            // the next class could be admitted onto a box still recording.
            // Idempotent, and skipped when the room did not confirm closure —
            // same rule endClass applies (the recorder may still be writing).
            if (result?.roomEnded !== false) {
              try {
                const media = require('../services/mediaAdmission');
                await media.release(classId, { reason: 'room_ended_webhook' });
              } catch (releaseErr) {
                console.error(`[WEBHOOK] media.release(${classId}) failed (TTL will reclaim):`, releaseErr.message);
              }
            }
          } else {
            console.log(`[WEBHOOK] ${event} for class ${classId} (status=${cls.rows[0]?.status}) — skipped completion`);
          }
        } catch (e) {
          console.error(`[WEBHOOK] Error processing class completion for ${classId}:`, e.message);
        }
        break;

      case 'participant_joined': {
        const pUserId = payload.participant?.user_id || payload.participant?.userId;
        const isAdmin = !!(payload.participant?.is_admin || payload.participant?.isAdmin);
        let userId = null;
        {
          const { parseUserId } = require('../services/plugnmeetAdapter');
          userId = parseUserId(pUserId);
        }

        if (userId) {
          // The room id is attacker-influenced once you have the api_secret, so
          // presence is recorded only for a user who is actually in this
          // institute. The guard is inside the statement (INSERT … SELECT from
          // users filtered on tenant) rather than a separate probe, so there is
          // no window where the check and the write disagree: a foreign user id
          // simply selects zero rows and no attendance entry is created.
          await pool.query(
            `INSERT INTO class_participants (class_id, user_id, joined_at, tenant_id)
             SELECT $1, $2, CURRENT_TIMESTAMP, $3
               FROM users u
              WHERE u.id = $2 AND u.tenant_id = $3
             ON CONFLICT (class_id, user_id) DO UPDATE SET joined_at = CURRENT_TIMESTAMP, left_at = NULL
             RETURNING id`,
            [classId, userId, tenantId]
          );

          // Teacher presence heartbeat
          if (isAdmin) {
            await pool.query(
              `UPDATE live_classes
                  SET teacher_last_seen_at = CURRENT_TIMESTAMP,
                      teacher_left_at = NULL,
                      teacher_joined_at = COALESCE(teacher_joined_at, CURRENT_TIMESTAMP)
                WHERE id = $1 AND tenant_id = $2`,
              [classId, tenantId]
            );
          }
        }
        break;
      }

      case 'participant_left': {
        const pUserId = payload.participant?.user_id || payload.participant?.userId;
        // LiveKit stamps every webhook with created_at (unix seconds). A RETRIED
        // left event keeps its original timestamp, so a participant — or the
        // teacher — who rejoined AFTER that timestamp is not marked gone again
        // by a late delivery (docs/upgrade/04 F11). Missing stamp => legacy
        // behaviour (apply unconditionally).
        const eventAt = Number(payload.created_at || payload.createdAt);
        const eventAtOrNull = Number.isFinite(eventAt) && eventAt > 0 ? eventAt : null;
        let userId = null;
        {
          const { parseUserId } = require('../services/plugnmeetAdapter');
          userId = parseUserId(pUserId);
        }
        if (userId) {
          await pool.query(
            `UPDATE class_participants
                SET left_at = CURRENT_TIMESTAMP
              WHERE class_id = $1 AND user_id = $2 AND tenant_id = $3
                AND ($4::bigint IS NULL
                     OR joined_at IS NULL
                     OR joined_at <= to_timestamp($4))`,
            [classId, userId, tenantId, eventAtOrNull]
          );

          // If the person who left is the class's INSTRUCTOR, the class is no
          // longer being taught.
          //
          // The liveness signal used to be the client's page heartbeat, which
          // runs for as long as the TAB is open — even after the teacher closed
          // plugNmeet's own toolbar and left the room. So
          // `teacher_last_seen_at` never went stale, the 15-minute absence
          // rule could never fire, and a class whose teacher had walked away
          // stayed "live" with the recording still running and students in a
          // room with nobody in it.
          //
          // plugNmeet tells us exactly when the moderator leaves, so that is
          // what the absence rule is based on. A stale left event (retry after
          // the teacher rejoined, whose join refreshed teacher_last_seen_at)
          // must NOT null the signal — that froze presence and pushed the class
          // down the premature orphan/expire path (docs/upgrade/04 F11).
          await pool.query(
            `UPDATE live_classes
                SET teacher_last_seen_at = NULL,
                    teacher_left_at = CURRENT_TIMESTAMP
              WHERE id = $1
                AND instructor_id = $2
                AND status = 'live'
                AND ($3::bigint IS NULL
                     OR teacher_last_seen_at IS NULL
                     OR teacher_last_seen_at <= to_timestamp($3))`,
            [classId, userId, eventAtOrNull]
          );
        }
        break;
      }

      // ── Recording events (plugNmeet lowercase protobuf enum names) ────────
      case 'start_recording':
        // Recorder joined and started capturing
        if (payload.recording_info) {
          await upsertRecording(classCtx, payload.recording_info);
        }
        break;

      case 'recording_proceeded':
        // Recorder produced the raw file (may still be transcoding)
        if (payload.recording_info) {
          await upsertRecording(classCtx, payload.recording_info);
        }
        break;

      case 'recording_transcoding_finished': {
        // The final MP4 is ready. IMPORTANT: verified against the vendored
        // plugNmeet sources — this event is constructed in
        // plugNmeet-recorder/pkg/controllers/transcoder_service.go WITHOUT
        // FilePath/FileSize, so `recording_info` here usually contains only
        // record_id + recorder_msg. The file path arrives on the earlier
        // `recording_proceeded` event.
        //
        // So: apply whatever this event does carry, then if we still have no
        // file path, ask plugNmeet directly. Without that, a dropped
        // `recording_proceeded` leaves a permanently invisible "completed"
        // recording that the student query (`file_path IS NOT NULL`) filters out.
        const info = payload.recording_info || {};
        const recordId = info.record_id || info.recordId;
        if (!recordId) break;

        const rawPath = info.file_path || info.filePath;
        const { relPath, basename } = normalizeRecordingPath(rawPath);
        const fileSize = recordingInfoBytes(info);
        const duration = await classDurationSeconds(classId);

        const existing = await pool.query(
          'SELECT id, file_path FROM class_recordings WHERE external_recording_id = $1 AND class_id = $2 AND tenant_id = $3',
          [recordId, classId, tenantId]
        );

        let insertedId = null;
        if (existing.rows.length > 0) {
          await pool.query(
            `UPDATE class_recordings
                SET status = 'completed', ended_at = COALESCE(ended_at, NOW()),
                    file_name = COALESCE($2, file_name),
                    file_path = COALESCE($3, file_path),
                    file_size = COALESCE($4, file_size),
                    duration  = COALESCE(duration, $5)
              WHERE id = $1 AND tenant_id = $6`,
            [existing.rows[0].id, basename, relPath, fileSize, duration, tenantId]
          );
        } else {
          const ins = await pool.query(
            `INSERT INTO class_recordings
               (class_id, external_recording_id, status, recording_provider, file_name, file_path, file_size, duration, started_at, ended_at, tenant_id)
             VALUES ($1, $2, 'completed', 'plugnmeet', $3, $4, $5, $6, NOW(), NOW(), $7)
             RETURNING id`,
            [classId, recordId, basename, relPath, fileSize, duration, tenantId]
          );
          insertedId = ins.rows[0]?.id || null;
        }

        // Backfill the file path if this event did not carry one and we don't
        // have it yet. Best-effort: a failure here is repaired by the periodic
        // recordingSyncService reconciliation, so never fail the webhook over it.
        const known = (existing.rows[0] && existing.rows[0].file_path) || relPath;
        const targetRecId = (existing.rows[0] && existing.rows[0].id) || insertedId;
        if (!known && targetRecId) {
          try {
            // Repair THIS row. `reconcileAll({ limit: 1 })` scanned every
            // tenant's rows ordered by created_at DESC, so it usually repaired
            // a different recording and left this one unrepaired.
            const { reconcileAll } = require('../services/recordingSyncService');
            await reconcileAll({ limit: 1, ids: [existing.rows[0].id] });
          } catch (syncErr) {
            console.warn(
              `[WEBHOOK] recording path backfill deferred for ${recordId}: ${syncErr.message}`
            );
          }
        }

        // Direct S3/Cloudflare R2 background sync (Zero Server Egress)
        try {
          const s3StorageService = require('../services/s3StorageService');
          if (s3StorageService.isConfigured()) {
            const path = require('path');
            const fs = require('fs');
            const recId = existing.rows[0]?.id;
            const targetFile = basename || (relPath ? path.basename(relPath) : null);
            if (recId && targetFile) {
              // The recorder writes `/recordings/node_01/<room_id>/<file>.mp4`,
              // so on the host the file is at
              // `class-recordings/node_01/<room_id>/<file>`. The old candidate
              // list stopped at `node_01/` and never included the room-id
              // level, so `validPath` was always undefined and nothing was ever
              // uploaded to S3/R2 — silently, with no log line.
              const { resolveRecordingFile } = require('./recordingController');
              const validPath = resolveRecordingFile(relPath || existing.rows[0]?.file_path, targetFile);
              if (validPath) {
                s3StorageService.syncRecordingToS3(recId, validPath).catch(s3Err => {
                  console.warn(`[WEBHOOK] S3 background sync failed for ${recordId}:`, s3Err.message);
                });
              }
            }
          }
        } catch (_) {}
        break;
      }

      case 'end_recording':
        // Capture finished; the raw file may still be transcoding. This event
        // also carries no file path (see the transcoding_finished note above),
        // so it only stamps ended_at and backfills duration.
        if (payload.recording_info) {
          const info = payload.recording_info;
          const recordId = info.record_id || info.recordId;
          if (recordId) {
            const rawPath = info.file_path || info.filePath;
            const { relPath, basename } = normalizeRecordingPath(rawPath);
            const fileSize = recordingInfoBytes(info);
            // This used to be UPDATE-only. When `start_recording` was lost the
            // row did not exist, the UPDATE matched nothing, and the recording
            // was invisible to the admin — no row at all and no failure either.
            // `upsertRecording` creates the row when it is missing, so the
            // event is no longer silently dropped.
            await upsertRecording(classCtx, payload.recording_info);
            await pool.query(
              `UPDATE class_recordings
                  SET ended_at = NOW(),
                      file_name = COALESCE($2, file_name),
                      file_path = COALESCE($3, file_path),
                      file_size = COALESCE($4, file_size),
                      duration  = COALESCE(duration, $5)
                WHERE class_id = $1 AND external_recording_id = $6 AND tenant_id = $7`,
              [classId, basename, relPath, fileSize, await classDurationSeconds(classId), recordId, tenantId]
            );
          }
        }
        break;

      // plugNmeet uses lowercase enum names; also tolerate the historical
      // camel/snake variants some setups may have documented.
      case 'recording_started':
        if (payload.recording_info) await upsertRecording(classCtx, payload.recording_info);
        break;
      case 'recording_failed':
        if (payload.recording_info) {
          const recordId = payload.recording_info.record_id || payload.recording_info.recordId;
          // Same reason as `end_recording`: a lost `start_recording` meant the
          // row did not exist, the UPDATE matched nothing, and the failure was
          // never visible to anyone. Create the row first, then mark it failed.
          if (recordId) {
            await upsertRecording(classCtx, payload.recording_info);
            // Never downgrade a finished recording: a duplicate or late
            // recording_failed used to hide an already-completed replay from
            // students (the list view filters status <> 'failed')
            // (docs/upgrade/04 F11).
            await pool.query(
              `UPDATE class_recordings
                  SET status = 'failed', ended_at = NOW()
                WHERE class_id = $1 AND external_recording_id = $2 AND tenant_id = $3
                  AND status <> 'completed'`,
              [classId, recordId, tenantId]
            );
          }
        }
        break;

      default:
        console.log(`[WEBHOOK] Unhandled event type: ${event}`);
    }

    res.status(200).json({ ok: true });
  } catch (err) {
    console.error('[WEBHOOK] Error processing webhook:', err);
    res.status(500).json({ error: 'Server error processing webhook' });
  }
};

// Exported for tests: the container-path → LMS-relative-path normalisation that
// keeps recording streaming and disk cleanup working (see PLUGNMEET_INTEGRATION.md §10).
exports.normalizeRecordingPath = normalizeRecordingPath;
