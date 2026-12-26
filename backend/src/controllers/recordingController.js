/**
 * Recording Controller — VPS local storage only
 * Videos are served directly from the VPS via range-request streaming.
 * Access controlled: students only see recordings when enrolled in the batch.
 *
 * Retention is a PER-TENANT contract, not a global constant: replay_retention_days
 * on the tenants row (14 / 30 / 45 days — REVENUE_MODEL §4.1) decides how long a
 * recording survives, and the purge selects one tenant at a time so a chain
 * customer on 45 days can never have a recording deleted by a pilot tenant's
 * 14-day tier sitting on the same disk. The disk-pressure emergency path
 * (>=90% full -> 24h) still wins over any tenant's tier, because a full volume
 * stops the recorder for every tenant at once. See services/quotaService.js.
 */

const pool = require('../config/database');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const quotaService = require('../services/quotaService');
const gcsBackup = require('../services/gcsBackup');
const { tenantIdOf } = require('../middleware/scope');

const RECORDINGS_DIR = path.join(__dirname, '../../class-recordings');

if (!fs.existsSync(RECORDINGS_DIR)) {
  fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
}

// Disk emergency: at this occupancy every tenant's tier is overridden down to 24h.
const DISK_EMERGENCY_PERCENT = 90;
const EMERGENCY_RETENTION_HOURS = 24;
// Only applied under disk emergency or when the tenant is past its paid storage:
// a per-batch ceiling was the old blunt substitute for a storage cap, and the
// storage cap now exists, so the ceiling must not silently shadow it.
const EMERGENCY_MAX_PER_BATCH = 2;
// Fallback tier when a recording's tenant row cannot be read (deleted tenant,
// pre-011 data). Same number quotaService.DEFAULT_LIMITS uses.
const FALLBACK_RETENTION_DAYS = 30;

/**
 * How long a recording is protected after it was last streamed.
 *
 * The purge deletes rows and unlinks files with no regard for an open player,
 * so a student's video used to die mid-lecture. The streaming route stamps
 * `last_accessed_at`; the purge skips anything served in the last few minutes.
 *
 * Long enough to cover a lecture (a 90-minute class plus a seek), short enough
 * that the file is not held hostage by a stale timestamp.
 */
const STREAM_LEASE_MINUTES = 120;

/**
 * The replay window for one recording row.
 *
 * Priority: the frozen `expires_at` written at record time (a tenant that has
 * since DOWNGRADED must not have recordings pulled out from under students
 * mid-window, and one that UPGRADED gets the longer window on new files only)
 * -> `created_at + the tenant's current tier`. `days_remaining` is whole days,
 * rounded UP, and 0 means the window has closed.
 */
function replayWindow(row, retentionDays) {
  const createdAt = row.created_at ? new Date(row.created_at) : null;
  const frozen = row.expires_at ? new Date(row.expires_at) : null;
  const days = Math.max(1, parseInt(retentionDays, 10) || FALLBACK_RETENTION_DAYS);
  const expiry = frozen || (createdAt ? new Date(createdAt.getTime() + days * 24 * 3600 * 1000) : null);
  if (!expiry || Number.isNaN(expiry.getTime())) {
    return { expires_at: null, days_remaining: null, retention_days: days, expired: false };
  }
  const msLeft = expiry.getTime() - Date.now();
  return {
    expires_at: expiry,
    days_remaining: msLeft > 0 ? Math.ceil(msLeft / (24 * 3600 * 1000)) : 0,
    retention_days: row.retention_days ? parseInt(row.retention_days, 10) : days,
    expired: msLeft <= 0,
  };
}


/**
 * Resolve an on-disk absolute path for a recording row.
 *
 * plugNmeet's recorder writes into the shared bind mount
 * (`backend/class-recordings` -> `/recordings`, see
 * infrastructure/plugnmeet/docker-compose.yml) and the recorder config puts
 * files in a `sub_path` (`node_01`). The webhook already normalises
 * `file_path` to an LMS-relative path, but historical rows and any future
 * container-absolute value must still resolve — so try, in order:
 *   1. the stored path as given
 *   2. the basename under `node_01/`
 *   3. the basename at the recordings root
 *   4. a basename-only search of the recordings tree (bounded, one level deep)
 *
 * @param {string|null} filePath
 * @param {string|null} fileName
 * @returns {string|null} absolute path, or null when nothing matches
 */
function resolveRecordingFile(filePath, fileName) {
  const candidates = [];

  const pushCandidate = (p) => {
    if (!p) return;
    const resolved = path.resolve(p);
    // Never escape the recordings directory.
    if (resolved !== RECORDINGS_DIR && !resolved.startsWith(RECORDINGS_DIR + path.sep)) return;
    if (!candidates.includes(resolved)) candidates.push(resolved);
  };

  if (filePath) {
    if (path.isAbsolute(filePath)) {
      pushCandidate(filePath);
      pushCandidate(path.join(RECORDINGS_DIR, filePath.replace(/^\/+/, '')));
    } else {
      pushCandidate(path.join(RECORDINGS_DIR, filePath));
    }
  }

  const base = (fileName || (filePath ? path.basename(filePath) : null));
  if (base) {
    pushCandidate(path.join(RECORDINGS_DIR, base));
    pushCandidate(path.join(RECORDINGS_DIR, 'node_01', base));
  }

  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
  }

  // Last resort: bounded search of the recordings tree for the basename.
  if (base) {
    try {
      const stack = [RECORDINGS_DIR];
      let scanned = 0;
      while (stack.length && scanned < 5000) {
        const dir = stack.pop();
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) { stack.push(full); continue; }
          scanned++;
          if (entry.name === base) return full;
        }
      }
    } catch { /* ignore */ }
  }

  return null;
}

/**
 * Build a public stream/download URL for a recording.
 *
 * The URL path is always a plain LMS-relative path (`<sub>/<file>.mp4`); the
 * static route in server.js rejects percent-encoded separators, so the old
 * `file_path.split('/').map(encodeURIComponent)` behaviour produced 400s for
 * every plugNmeet recording.
 */
function buildRecordingUrl(backendUrl, relPath) {
  if (!relPath) return null;
  const encoded = relPath
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
  return `${backendUrl}/class-recordings/${encoded}`;
}

function getDiskUsagePercentage(dirPath) {
  try {
    // execFile, not exec: no shell is involved, so a path that ever becomes
    // caller-influenced cannot inject a command through quotes or $().
    const output = execFileSync('df', ['-Pk', path.resolve(dirPath)], { encoding: 'utf8' });
    const lines = output.trim().split('\n');
    if (lines.length < 2) return 0;
    const parts = lines[1].replace(/\s+/g, ' ').split(' ');
    const percentagePart = parts.find(p => p.endsWith('%'));
    if (percentagePart) {
      return parseInt(percentagePart.replace('%', ''), 10) || 0;
    }
    return 0;
  } catch (err) {
    console.error('[DISK-MONITOR] Failed to check disk usage:', err.message);
    return 0;
  }
}

// ─────────────────────────────────────────────
// RECORDING STATUS
//
// plugNmeet starts the cloud recorder automatically when the teacher (the
// moderator) joins a room created with enableAutoCloudRecording, and finalises
// it when the room ends. There is therefore no start/stop control to expose —
// the old endpoints returned `{ ok: true }` from a no-op, which made the UI
// believe recording was under manual control.
//
// This endpoint reports the truth instead, so the classroom can show a
// recording indicator that reflects the meeting server.
// ─────────────────────────────────────────────
exports.getClassRecordingStatus = async (req, res) => {
  try {
    const { classId } = req.params;
    const isAdmin = req.user.role === 'admin' || req.user.role === 'sub_admin';

    const classCheck = await pool.query(
      'SELECT id, instructor_id, tenant_id FROM live_classes WHERE id = $1',
      [classId]
    );
    if (classCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Class not found' });
    }
    const cls = classCheck.rows[0];

    // A teacher of ANOTHER institute could read any class's recording status
    // (in-progress flag, file name, started/ended times) by guessing a class id:
    // the query had no tenant predicate and the guard exempted the whole
    // `teacher` role. Now the tenant must match, and a teacher must actually
    // teach the class.
    const { tenantIdOf, sameTenant, canAccessBatch } = require('../middleware/scope');
    if (!sameTenant(req.user, cls)) {
      return res.status(404).json({ error: 'Class not found' });
    }
    if (!isAdmin && String(cls.instructor_id) !== String(req.user.id)) {
      const batchId = await pool.query('SELECT batch_id FROM live_classes WHERE id = $1', [classId]);
      const bid = batchId.rows[0]?.batch_id;
      if (!bid || !(await canAccessBatch(req.user, bid))) {
        return res.status(403).json({ error: 'Not permitted for this class' });
      }
    }

    // Local DB state is authoritative for the UI (populated by webhooks).
    const dbRows = await pool.query(
      `SELECT status, file_name, started_at, ended_at
         FROM class_recordings
        WHERE class_id = $1
        ORDER BY created_at DESC
        LIMIT 1`,
      [classId]
    );
    const row = dbRows.rows[0] || null;
    const state = row ? row.status : 'none';
    const isRecording = ['recording', 'processing', 'queued'].includes(state);

    // The room liveness probe used to call plugNmeet's API on EVERY poll. With
    // 150 participants polling every 20 s that is ~450 HTTP calls/min during a
    // class, and the field it fed (`expected`) was never read by the client.
    // Local DB state is authoritative, so the probe is gone.

    res.json({
      is_recording: isRecording,
      // Auto-recording is on for every room this backend creates, so a live room
      // with no completed file yet is effectively "recording".
      expected: null,
      status: state,
      started_at: row?.started_at || null,
      ended_at: row?.ended_at || null,
      file_name: row?.file_name || null,
      managed_by: 'plugnmeet',
    });
  } catch (error) {
    console.error('Recording status error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ─────────────────────────────────────────────
// UPLOAD RECORDING (client-side)
// ─────────────────────────────────────────────


// ─────────────────────────────────────────────
// GET BATCH RECORDINGS
// Students + admin/sub_admin + assigned teachers only
// ─────────────────────────────────────────────
exports.getBatchRecordings = async (req, res) => {
  try {
    const { batchId } = req.params;

    // The batch must belong to the caller's institute. Every role branch below
    // checks a relationship (assigned / enrolled) but an admin skipped all of
    // them, so any admin could list any other institute's recordings by id.
    const batchTenant = await pool.query(
      'SELECT 1 FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
      [batchId, tenantIdOf(req.user)]
    );
    if (batchTenant.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }

    if (req.user.role === 'channel_partner') {
      return res.status(403).json({ error: 'Access denied. Channel partners do not have access to recordings.' });
    }

    if (req.user.role === 'teacher') {
      // Teachers must be explicitly assigned to the batch to view its recordings
      const teacherCheck = await pool.query(
        'SELECT 1 FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2',
        [batchId, req.user.id]
      );
      if (teacherCheck.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied. You are not assigned to this batch.' });
      }
    }

    if (req.user.role === 'student') {
      // Students must be enrolled and not on hold or restricted (bypass for demo batches)
      const enrollCheck = await pool.query(
        `SELECT bs.access_status, bs.status, b.is_demo_batch 
         FROM batch_students bs
         JOIN batches b ON bs.batch_id = b.id
         WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.status IN ('active', 'deactivated', 'completed')`,
        [batchId, req.user.id]
      );
      if (enrollCheck.rows.length === 0) {
        return res.status(403).json({ error: 'Not enrolled in this batch' });
      }
      
      const { status, access_status, is_demo_batch } = enrollCheck.rows[0];

      if (status === 'deactivated') {
        return res.status(403).json({ error: 'You are restricted from this batch. Please Contact Us for Help.', code: 'ACCESS_RESTRICTED' });
      }
      if (status !== 'completed' && access_status === 'locked' && !is_demo_batch) {
        return res.status(403).json({ error: 'Batch on hold. Please make a payment to access class recordings.', code: 'ACCESS_LOCKED' });
      }
    }

    // Completed classes that have a recording row (up to limit, default 50).
    //
    // NOTE: this deliberately does NOT filter on `cr.file_path IS NOT NULL`.
    // A recording whose plugNmeet `recording_proceeded` webhook was dropped
    // ends up `completed` with no file path, and filtering it out here made it
    // completely invisible to students — indistinguishable from "no recording
    // was ever made", which is the single most confusing possible outcome.
    // Returning the row lets the UI say "not available yet" instead, and
    // recordingSyncService repairs the underlying data.
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);

    const result = await pool.query(
      `SELECT cr.id, cr.class_id, cr.file_name, cr.file_path,
              cr.duration, cr.file_size, cr.created_at, cr.status,
              cr.tenant_id, cr.retention_days, cr.expires_at,
              lc.title as class_title, lc.scheduled_at, lc.batch_id
       FROM class_recordings cr
       JOIN live_classes lc ON cr.class_id = lc.id
       WHERE lc.batch_id = $1
         AND (lc.status = 'completed' OR cr.status = 'completed')
         AND cr.is_accessible = true
         AND cr.status <> 'failed'
       ORDER BY lc.scheduled_at DESC
       LIMIT $2`,
      [batchId, limit]
    );

    const backendUrl = process.env.BACKEND_URL || 'https://acadynex.vita-m.com';

    // The tier each ROW's tenant paid for. A channel-partner or an admin reading
    // another tenant's batch must see that tenant's window, so the retention is
    // resolved per distinct tenant_id present in the result — one query per
    // tenant, which in the normal single-tenant case is one query total.
    const requesterTenant = tenantIdOf(req.user);
    const distinctTenants = [...new Set(result.rows.map((r) => Number(r.tenant_id) || requesterTenant))];
    const retentionByTenant = new Map();
    await Promise.all(distinctTenants.map(async (t) => {
      retentionByTenant.set(t, await quotaService.retentionDaysFor(t));
    }));

    const recordings = result.rows.map(r => {
      // In-flight states never expose a URL: the plugNmeet file does not exist
      // until transcoding finishes. A `completed` row with no file_path means
      // the file-path webhook was lost — expose no URL but keep the row so the
      // UI can explain the situation instead of showing an empty modal.
      // A row with only a file NAME and no file_path is NOT playable: the file
      // lives at node_01/<room_id>/<name>, so the name alone does not resolve —
      // it only worked through the bounded tree search, which 404s on a busy
      // volume. Such a row is reported as "not available yet" instead.
      const relPath = r.file_path || null;
      let playable =
        !!relPath && !['recording', 'processing', 'queued', 'interrupted', 'failed'].includes(r.status);

      const window = replayWindow(r, retentionByTenant.get(Number(r.tenant_id) || requesterTenant));
      // A recording whose replay window has closed is reported as expired, not
      // playable. The row is still listed (class title, date, expiry), because
      // "this lecture existed and its 14-day replay window ended on 3 Oct" is an
      // explainable answer and a missing row is not.
      if (window.expired) playable = false;

      return {
        id: r.id,
        class_id: r.class_id,
        class_title: r.class_title,
        scheduled_at: r.scheduled_at,
        duration: r.duration,
        file_size: r.file_size,
        created_at: r.created_at,
        status: r.status,
        has_recording: playable,
        stream_url: playable
          ? buildRecordingUrl(backendUrl, relPath)
          : null,
        // The SAME file as a storage-root-relative path. The signing endpoint
        // (`GET /api/files/sign`) only accepts relative paths, and the
        // frontend used to work around that by appending the user's 7-day
        // account JWT to the absolute stream_url — which put a full-account
        // credential in nginx access logs, browser history and Referer headers.
        // With this, the client signs the path and gets a short-lived,
        // single-file URL with no API capability.
        stream_path: playable
          ? `/class-recordings/${relPath.split('/').filter(Boolean).join('/')}`
          : null,
        // Retention tier for the UI: "available for N more days".
        replay_retention_days: window.retention_days,
        replay_expires_at: window.expires_at,
        replay_days_remaining: window.days_remaining,
        replay_expired: window.expired,
      };
    });

    res.json({
      recordings,
      // The tier that applies to this batch's tenant, so the list header can
      // say "recordings are kept for 30 days" without reading a row.
      replay_retention_days: retentionByTenant.get(requesterTenant) ?? FALLBACK_RETENTION_DAYS,
    });
  } catch (error) {
    console.error('Get batch recordings error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ── Storage aggregate (F12): walk once, cache, coalesce ─────────────────────
// The admin list reports total_mb, which needs a stat() of every file under
// RECORDINGS_DIR — up to20 000 stats. The walk used to run on EVERY request
// (async since04 F12, but still a request-shaped cost). The number is a
// storage gauge for humans, so it is cached with bounded staleness:
//   - a fresh cache (≤ STORAGE_TTL_MS) is served as-is;
//   - a stale cache answers with the OLD number immediately and refreshes in
//     the background (stale-while-revalidate) — no request waits for a
//     refresh it does not have to;
//   - only the very first caller (no cache at all) awaits the walk, and
//     concurrent callers share that single walk.
// A purge or delete shows up on the next refresh (≤ TTL late) — fine for a
// gauge; the recordings LIST itself still comes fresh from the DB on every
// request. A failed walk keeps the last good number instead of reporting0.
const STORAGE_TTL_MS = 60 * 1000;
const storageStats = { bytes: null, at: 0, walks: 0, refreshing: null };

async function walkRecordingsBytes() {
  storageStats.walks++;
  let totalBytes = 0;
  try {
    const stack = [RECORDINGS_DIR];
    let scanned = 0;
    while (stack.length && scanned < 20000) {
      const dir = stack.pop();
      let entries;
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) { stack.push(full); continue; }
        scanned++;
        try { totalBytes += (await fs.promises.stat(full)).size; } catch { /* skip */ }
      }
    }
  } catch (_) { /* report whatever was counted */ }
  return totalBytes;
}

async function totalRecordingsBytes() {
  const fresh = storageStats.bytes !== null
    && Date.now() - storageStats.at < STORAGE_TTL_MS;
  if (fresh) return storageStats.bytes;

  if (!storageStats.refreshing) {
    storageStats.refreshing = walkRecordingsBytes()
      .then((bytes) => {
        storageStats.bytes = bytes;
        storageStats.at = Date.now();
        return bytes;
      })
      .catch(() => storageStats.bytes) // keep the last good number
      .finally(() => { storageStats.refreshing = null; });
  }
  // Stale beats blocked: once any number exists, answer from it while the
  // refresh runs. Only the first-ever caller awaits the walk itself.
  return storageStats.bytes !== null ? storageStats.bytes : storageStats.refreshing;
}

// ─────────────────────────────────────────────
// GET ALL RECORDINGS (admin/sub_admin/channel_partner only)
// Returns all class recordings across all batches
// ─────────────────────────────────────────────
exports.getAllRecordings = async (req, res) => {
  try {
    if (req.user.role === 'channel_partner') {
      return res.status(403).json({ error: 'Access denied. Channel partners do not have access to recordings.' });
    }

    const { batchId, courseId } = req.query;
    const isPartner = req.user.role === 'channel_partner';

    if (req.user.role !== 'admin' && req.user.role !== 'sub_admin') {
      return res.status(403).json({ error: 'Administrative access required' });
    }

    let query = `
      SELECT
         cr.id, cr.class_id, cr.file_name, cr.file_path,
         cr.duration, cr.file_size, cr.created_at, cr.status,
         cr.tenant_id, cr.retention_days, cr.expires_at,
         lc.title as class_title, lc.scheduled_at, lc.batch_id,
         b.name as batch_name, b.is_demo_batch,
         c.language, c.level,
         COALESCE(t.replay_retention_days, ${FALLBACK_RETENTION_DAYS}) AS replay_retention_days
       FROM class_recordings cr
       JOIN live_classes lc ON cr.class_id = lc.id
       LEFT JOIN batches b ON lc.batch_id = b.id
       LEFT JOIN courses c ON b.course_id = c.id
       LEFT JOIN tenants t ON t.id = cr.tenant_id
       -- Was: cr.created_at >= NOW() - INTERVAL '48 hours'. The admin list must
       -- show each tenant's own window, otherwise a pilot tenant on 14 days and
       -- a chain tenant on 45 days see exactly the same list, and the 45-day
       -- tenant is told they have no recordings. Rows with no tenants row are
       -- held to the fallback tier instead of vanishing.
       WHERE COALESCE(
               cr.expires_at,
               cr.created_at + make_interval(days => COALESCE(t.replay_retention_days, ${FALLBACK_RETENTION_DAYS}))
             ) > NOW()
         AND cr.tenant_id = $1
    `;

    const params = [tenantIdOf(req.user)];

    if (batchId) {
      params.push(parseInt(batchId, 10));
      query += ` AND lc.batch_id = $${params.length}`;
    }

    if (courseId) {
      params.push(parseInt(courseId, 10));
      query += ` AND b.course_id = $${params.length}`;
    }

    if (isPartner) {
      params.push(req.user.id);
      query += ` AND b.id IN (SELECT batch_id FROM channel_partner_batches WHERE partner_id = $${params.length})`;
    }

    query += ` ORDER BY cr.created_at DESC LIMIT 200`;

    const result = await pool.query(query, params);

    const backendUrl = process.env.BACKEND_URL || 'https://acadynex.vita-m.com';

    const recordings = result.rows.map(r => {
      const status = r.status || 'completed';
      const isAvailable = status !== 'recording' && status !== 'processing' && status !== 'queued' && status !== 'failed';
      const relPath = r.file_path || r.file_name;
      const window = replayWindow(r, r.replay_retention_days);
      const streamUrl = isAvailable ? buildRecordingUrl(backendUrl, relPath) : null;
      return {
        id: r.id,
        class_id: r.class_id,
        class_title: r.class_title,
        scheduled_at: r.scheduled_at,
        batch_id: r.batch_id,
        batch_name: r.batch_name,
        is_demo_batch: r.is_demo_batch || false,
        language: r.language,
        level: r.level,
        duration: r.duration,
        file_size: r.file_size,
        created_at: r.created_at,
        file_name: r.file_name,
        status: status,
        // Resolve through the real tree so `node_01/` sub-directories are found.
        file_exists: isAvailable && !!resolveRecordingFile(r.file_path, r.file_name),
        stream_url: streamUrl,
        download_url: streamUrl ? `${streamUrl}?download=1` : null,
        // Relative path, for the signing endpoint (see the note on the other
        // listing): the client signs this instead of appending its account JWT.
        stream_path: streamUrl
          ? `/class-recordings/${String(r.file_path || r.file_name || '')
              .split('/')
              .filter(Boolean)
              .join('/')}`
          : null,
        // Per-tenant retention, so the admin table can show "N days left" beside
        // the tenant whose plan it is instead of one global countdown.
        tenant_id: r.tenant_id,
        replay_retention_days: window.retention_days,
        replay_expires_at: window.expires_at,
        replay_days_remaining: window.days_remaining,
        replay_expired: window.expired,
      };
    });

    // Storage stats: the tree walk lives in totalRecordingsBytes() with a
    // bounded-staleness cache (F12 above) instead of running on every admin
    // list request. The walk itself is async on purpose — the original
    // readdirSync/statSync blocked the single Node event loop for up to20 000
    // stats while live classes were being served (docs/upgrade/04 F12).
    const totalMb = Math.round(await totalRecordingsBytes() / (1024 * 1024));

    res.json({ recordings, total_count: recordings.length, total_mb: totalMb });
  } catch (error) {
    console.error('Get all recordings error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ─────────────────────────────────────────────
// GET CLASS RECORDINGS
// ─────────────────────────────────────────────
/**
 * Can `user` read the recordings attached to a class?
 *
 * Extracted from getBatchRecordings and now also used by the per-class and
 * per-course lookups, which previously only rejected channel partners — meaning
 * ANY authenticated user (including another batch's student) could read another
 * batch's recording metadata by guessing a class id.
 */
async function canReadClassRecordings(user, classId) {
  const tenantId = tenantIdOf(user);
  const classRes = await pool.query(
    'SELECT batch_id, instructor_id FROM live_classes WHERE id = $1 AND tenant_id = $2',
    [classId, tenantId]
  );
  if (classRes.rows.length === 0) return { ok: false, status: 404, error: 'Class not found' };

  const { batch_id: batchId, instructor_id: instructorId } = classRes.rows[0];

  if (user.role === 'admin' || user.role === 'sub_admin') return { ok: true };
  if (String(instructorId) === String(user.id)) return { ok: true };

  if (batchId) {
    const teacher = await pool.query(
      'SELECT 1 FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2 AND tenant_id = $3 LIMIT 1',
      [batchId, user.id, tenantId]
    );
    if (teacher.rows.length > 0) return { ok: true };
  }

  if (user.role === 'student') {
    if (!batchId) return { ok: false, status: 403, error: 'Access denied' };

    const enrolled = await pool.query(
      `SELECT bs.access_status, bs.status, b.is_demo_batch
         FROM batch_students bs
         JOIN batches b ON bs.batch_id = b.id
        WHERE bs.batch_id = $1 AND bs.student_id = $2
          AND bs.tenant_id = $3 AND b.tenant_id = $3
          AND bs.status IN ('active', 'deactivated', 'completed')`,
      [batchId, user.id, tenantId]
    );
    if (enrolled.rows.length === 0) {
      return { ok: false, status: 403, error: 'Not enrolled in this batch' };
    }

    const { status, access_status: accessStatus, is_demo_batch: isDemo } = enrolled.rows[0];
    if (status === 'deactivated') {
      return {
        ok: false,
        status: 403,
        error: 'You are restricted from this batch. Please Contact Us for Help.',
        code: 'ACCESS_RESTRICTED',
      };
    }
    if (status !== 'completed' && accessStatus === 'locked' && !isDemo) {
      return {
        ok: false,
        status: 403,
        error: 'Batch on hold. Please make a payment to access class recordings.',
        code: 'ACCESS_LOCKED',
      };
    }
    return { ok: true };
  }

  return { ok: false, status: 403, error: 'Access denied' };
}

/**
 * Batched form of canReadClassRecordings: the same decision tree, but the
 * relationship lookups run once for a whole SET of classes instead of once
 * per row. The per-course endpoint used to call the single-row helper in a
 * loop — 1–4 queries per recording — which is the N+1 recorded in
 * docs/upgrade/08 (F6-adjacent).
 *
 * `classRows` must carry { class_id, batch_id, instructor_id } (rows already
 * joined against live_classes; every caller below selects exactly those).
 * Returns a Map keyed by String(class_id) → { ok, status?, error?, code? }.
 * Class rows are assumed to exist — callers source them from a JOIN, so the
 * single-row helper's 404 branch does not apply here.
 */
async function canReadClassRecordingsBatch(user, classRows) {
  const tenantId = tenantIdOf(user);
  const verdicts = new Map();
  if (classRows.length === 0) return verdicts;

  // Admins read everything in the set: no per-batch queries at all.
  if (user.role === 'admin' || user.role === 'sub_admin') {
    for (const row of classRows) verdicts.set(String(row.class_id), { ok: true });
    return verdicts;
  }

  // Raw (numeric) batch ids for the ANY($1::int[]) lookups; String() keys the
  // verdict maps, because pg hands int4 back as a JS number while the rows we
  // key by may arrive as either.
  const batchIds = [...new Set(
    classRows
      .map((r) => r.batch_id)
      .filter((b) => b !== null && b !== undefined)
  )];

  // Which of those batches does the caller teach? One query for the set.
  const taught = new Set();
  if (batchIds.length > 0) {
    const teacher = await pool.query(
      'SELECT batch_id FROM batch_teachers WHERE batch_id = ANY($1::int[]) AND teacher_id = $2 AND tenant_id = $3',
      [batchIds, user.id, tenantId]
    );
    for (const r of teacher.rows) taught.add(String(r.batch_id));
  }

  // Students: one enrolment lookup for all batches at once.
  const enrollments = new Map();
  if (user.role === 'student' && batchIds.length > 0) {
    const enrolled = await pool.query(
      `SELECT bs.batch_id, bs.access_status, bs.status, b.is_demo_batch
         FROM batch_students bs
         JOIN batches b ON bs.batch_id = b.id
        WHERE bs.batch_id = ANY($1::int[]) AND bs.student_id = $2
          AND bs.tenant_id = $3 AND b.tenant_id = $3
          AND bs.status IN ('active', 'deactivated', 'completed')`,
      [batchIds, user.id, tenantId]
    );
    for (const r of enrolled.rows) enrollments.set(String(r.batch_id), r);
  }

  for (const row of classRows) {
    const cid = String(row.class_id);
    if (verdicts.has(cid)) continue;
    const batchId = row.batch_id === null || row.batch_id === undefined ? null : String(row.batch_id);

    if (String(row.instructor_id) === String(user.id)) {
      verdicts.set(cid, { ok: true });
      continue;
    }
    if (batchId && taught.has(batchId)) {
      verdicts.set(cid, { ok: true });
      continue;
    }

    if (user.role === 'student') {
      if (!batchId) {
        verdicts.set(cid, { ok: false, status: 403, error: 'Access denied' });
        continue;
      }
      const enrolled = enrollments.get(batchId);
      if (!enrolled) {
        verdicts.set(cid, { ok: false, status: 403, error: 'Not enrolled in this batch' });
        continue;
      }
      const { status, access_status: accessStatus, is_demo_batch: isDemo } = enrolled;
      if (status === 'deactivated') {
        verdicts.set(cid, {
          ok: false,
          status: 403,
          error: 'You are restricted from this batch. Please Contact Us for Help.',
          code: 'ACCESS_RESTRICTED',
        });
        continue;
      }
      if (status !== 'completed' && accessStatus === 'locked' && !isDemo) {
        verdicts.set(cid, {
          ok: false,
          status: 403,
          error: 'Batch on hold. Please make a payment to access class recordings.',
          code: 'ACCESS_LOCKED',
        });
        continue;
      }
      verdicts.set(cid, { ok: true });
      continue;
    }

    verdicts.set(cid, { ok: false, status: 403, error: 'Access denied' });
  }

  return verdicts;
}

exports.getClassRecordings = async (req, res) => {
  try {
    if (req.user.role === 'channel_partner') {
      return res.status(403).json({ error: 'Access denied. Channel partners do not have access to recordings.' });
    }
    const { classId } = req.params;

    const access = await canReadClassRecordings(req.user, classId);
    if (!access.ok) {
      return res.status(access.status).json({ error: access.error, code: access.code });
    }

    const result = await pool.query(
      'SELECT * FROM class_recordings WHERE class_id = $1 AND tenant_id = $2 ORDER BY created_at DESC',
      [classId, tenantIdOf(req.user)]
    );
    res.json({ recordings: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
};

// ─────────────────────────────────────────────
// GET COURSE RECORDINGS
// ─────────────────────────────────────────────
exports.getCourseRecordings = async (req, res) => {
  try {
    if (req.user.role === 'channel_partner') {
      return res.status(403).json({ error: 'Access denied. Channel partners do not have access to recordings.' });
    }
    const { courseId } = req.params;

    // Authorise per class rather than per course: a student may legitimately be
    // enrolled in one batch of a course and not another, and a teacher is only
    // assigned to the batches they teach. Rows for classes the caller cannot
    // read are dropped instead of 403-ing the whole course. The class
    // attributes come along with this join so the batched authorizer below
    // needs no per-row class lookup.
    const result = await pool.query(
      `SELECT cr.id, cr.class_id, lc.batch_id, lc.instructor_id
         FROM class_recordings cr
         JOIN live_classes lc ON cr.class_id = lc.id
        WHERE lc.course_id = $1 AND lc.tenant_id = $2 AND cr.tenant_id = $2
        ORDER BY lc.scheduled_at DESC`,
      [courseId, tenantIdOf(req.user)]
    );

    const verdicts = await canReadClassRecordingsBatch(req.user, result.rows);
    const allowed = [];
    const denied = [];
    for (const row of result.rows) {
      const verdict = verdicts.get(String(row.class_id));
      if (verdict && verdict.ok) allowed.push(row);
      else denied.push(row);
    }

    if (allowed.length === 0) {
      const first = denied[0];
      // Surface the most specific reason we have.
      const probe = first
        ? verdicts.get(String(first.class_id))
        : { status: 404, error: 'No recordings found' };
      return res
        .status(probe.status || 403)
        .json({ error: probe.error || 'Access denied', code: probe.code });
    }

    const full = await pool.query(
      `SELECT cr.*, lc.title as class_title, lc.scheduled_at
         FROM class_recordings cr
         JOIN live_classes lc ON cr.class_id = lc.id
        WHERE cr.id = ANY($1::int[])
          AND cr.tenant_id = $2 AND lc.tenant_id = $2
        ORDER BY lc.scheduled_at DESC`,
      [allowed.map((r) => r.id), tenantIdOf(req.user)]
    );
    res.json({ recordings: full.rows });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
};

// ─────────────────────────────────────────────
// RETRY TRANSCODING (Admin)
// ─────────────────────────────────────────────
exports.processRecording = async (req, res) => {
  try {
    const { recordingId } = req.params;
    if (req.user.role !== 'admin' && req.user.role !== 'sub_admin') {
      return res.status(403).json({ error: 'Administrative access required' });
    }

    // The LMS used to merge local FFmpeg parts here. plugNmeet's recorder does
    // its own transcoding and normally signals completion via the
    // `recording_transcoding_finished` webhook, so this endpoint is only a
    // reconciliation aid: it re-reads the recording list from plugNmeet and
    // repairs any row the webhook missed.
    const provider = require('../services/meetingProvider').getProvider();

    const rec = await pool.query(
      `SELECT cr.class_id, cr.external_recording_id
         FROM class_recordings cr
         JOIN live_classes lc ON cr.class_id = lc.id
        WHERE cr.id = $1 AND cr.tenant_id = $2 AND lc.tenant_id = $2`,
      [recordingId, tenantIdOf(req.user)]
    );
    if (rec.rows.length === 0) {
      return res.status(404).json({ error: 'Recording not found' });
    }

    const { class_id, external_recording_id } = rec.rows[0];
    const list = await provider.fetchRecordings(class_id);
    // Exact id match ONLY. Falling back to `list[0]` when the id was missing
    // stamped ANOTHER recording's file_path onto this row — students then
    // watched the wrong class's replay (docs/upgrade/04 F12). No match is a
    // honest 409 below.
    const match = (list || []).find(
      (r) => (r.recording_id || r.id) === external_recording_id
    );

    if (!match) {
      return res.status(409).json({
        error: 'Recording is not available on the meeting server yet',
        recording_id: external_recording_id,
      });
    }

    const { normalizeRecordingPath } = require('./webhookController');
    const { relPath, basename } = normalizeRecordingPath(
      match.file_path || match.recording_info?.file_path || null
    );

    await pool.query(
      `UPDATE class_recordings
          SET status = 'completed', ended_at = COALESCE(ended_at, NOW()),
              file_name = COALESCE($2, file_name),
              file_path = COALESCE($3, file_path)
        WHERE id = $1 AND tenant_id = $4`,
      [recordingId, basename, relPath, tenantIdOf(req.user)]
    );

    res.json({ message: 'Recording reconciled with the meeting server', recording_id: external_recording_id });
  } catch (error) {
    console.error('Process recording error:', error);
    res.status(500).json({ error: error.message || 'Server error' });
  }
};

// ─────────────────────────────────────────────
// DELETE RECORDING
// ─────────────────────────────────────────────
exports.deleteRecording = async (req, res) => {
  try {
    const { recordingId } = req.params;
    const recording = await pool.query(
      'SELECT * FROM class_recordings WHERE id = $1 AND tenant_id = $2',
      [recordingId, tenantIdOf(req.user)]
    );
    if (recording.rows.length === 0) return res.status(404).json({ error: 'Recording not found' });

    const r = recording.rows[0];
    const accessCheck = await pool.query(
      `SELECT lc.* FROM live_classes lc
        WHERE lc.id = $1 AND lc.tenant_id = $4
          AND (lc.instructor_id = $2 OR ($3 = 'admin' AND lc.tenant_id = $4))`,
      [r.class_id, req.user.id, req.user.role, tenantIdOf(req.user)]
    );
    if (accessCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Only instructor or admin can delete recordings' });
    }

    // Remove the on-disk file. Resolve through the tree so plugNmeet's
    // `node_01/` sub-directory is found (otherwise the MP4 leaks on disk).
    const localPath = resolveRecordingFile(r.file_path, r.file_name);
    if (localPath) {
      try { fs.unlinkSync(localPath); } catch (err) {
        console.error(`[RECORDING] Failed to unlink ${localPath}: ${err.message}`);
      }
    }
    // Same retention rule as the purge: the offsite copy goes with the local
    // one (Phase 8 #4). Awaited so the answer reflects it, but a failure only
    // logs — the local delete already happened.
    await gcsBackup.deleteRecording(r, 'recordings-page delete');
    await pool.query('DELETE FROM class_recordings WHERE id = $1 AND tenant_id = $2', [recordingId, tenantIdOf(req.user)]);
    res.json({ message: 'Recording deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
};

// ─────────────────────────────────────────────
// PURGE EXPIRED RECORDINGS (admin — manual trigger or startup)
// Each tenant's own replay_retention_days decides what goes; the disk-pressure
// emergency (>=90% full) tightens every tenant to 24h on top of that.
// ─────────────────────────────────────────────
exports.purgeExpiredRecordings = async (req, res) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'sub_admin') {
      return res.status(403).json({ error: 'Admin access required' });
    }
    const result = await runRecordingCleanup();
    const tiers = result.tiers
      .map((t) => `tenant ${t.tenant_id}: ${t.retention_days}d`)
      .join(', ');
    res.json({
      message: `Cleanup complete: ${result.deleted} recording(s) past their tenant's replay window deleted (${tiers})`,
      deleted: result.deleted,
      bytes_freed: result.bytesFreed,
      disk_percent: result.diskPercent,
      emergency: result.emergency,
      tiers: result.tiers,
    });
  } catch (error) {
    console.error('Purge recordings error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * Unlink one recording's file, tolerating a file that is already gone.
 * resolveRecordingFile() handles the container-absolute path, the `node_01/`
 * sub-directory and a bounded tree search, so plugNmeet recordings no longer
 * accumulate on disk after their DB row is removed.
 */
function unlinkRecordingFile(row, context) {
  const fp = resolveRecordingFile(row.file_path, row.file_name);
  // Retention has to hold in the bucket too (Phase 8 #4): the recorder's hook
  // put a copy at recordings/<room>/<file_name> when this recording finished,
  // so deleting the local file without deleting that one would leave a
  // "deleted" class recoverable. Fire-and-forget — a dead bucket must not hold
  // up a purge that is freeing a full disk.
  void gcsBackup.deleteRecording(row, context);
  if (!fp) return 0;
  let size = parseInt(row.file_size, 10);
  if (!Number.isFinite(size) || size < 0) size = 0;
  try { size = fs.statSync(fp).size; } catch { /* keep the DB's figure */ }
  try {
    fs.unlinkSync(fp);
    return size;
  } catch (err) {
    console.error(`[RECORDING-CLEANUP] Failed to delete ${fp} (${context}):`, err.message);
    return 0;
  }
}

/**
 * Purge ONE tenant's expired recordings.
 *
 * The tenant filter is the entire point: selecting per tenant means a pilot
 * institute on a 14-day tier can never delete the 45-day recordings of the chain
 * tenant sharing the volume, and the DELETE re-asserts `tenant_id` so a row that
 * changed owner between the SELECT and the DELETE is left alone rather than
 * destroyed on the wrong account.
 *
 * `opts.emergency` (disk >= 90%) overrides the tenant's tier down to 24h — the
 * shared-volume safety rule, which outranks a paid tier because a full disk
 * stops the recorder for everybody at once.
 *
 * Returns { deleted, bytesFreed, retentionDays, retentionHours, prunedPerBatch,
 *           tenantId, overStorageQuota }.
 */
async function purgeTenantRecordings(tenantId, opts = {}) {
  const id = Number(tenantId) || 1;
  const limits = await quotaService.getLimits(id);
  const retentionDays = Math.max(1, parseInt(limits.replay_retention_days, 10) || FALLBACK_RETENTION_DAYS);
  let retentionHours = retentionDays * 24;

  const usedBytes = await quotaService.storageBytesUsed(id);
  // Clamped integer multiply (a bogus storage_gb of 10^9 must not overflow to
  // Infinity and read as "no quota").
  const limitBytes = quotaService._internals.storageLimitBytes(limits);
  const overStorageQuota = usedBytes !== null && limitBytes > 0 && usedBytes > limitBytes;

  // Emergency wins over the tier, but never lengthens it.
  if (opts.emergency) retentionHours = Math.min(EMERGENCY_RETENTION_HOURS, retentionHours);

  const out = {
    tenantId: id,
    retentionDays,
    retentionHours,
    deleted: 0,
    bytesFreed: 0,
    prunedPerBatch: 0,
    overStorageQuota,
    storageBytesUsed: usedBytes,
    storageLimitBytes: limitBytes,
  };

  // 1. Past the tenant's own replay window.
  //
  // The predicate used to compare `created_at` against the tenant's CURRENT
  // tier. The `expires_at` column exists precisely so the window is FROZEN at
  // record time: a tenant on a 45-day tier that is downgraded to 14 days keeps
  // the promise the UI already showed ("available for N more days"), but the
  // purge deleted the row AND the file on day 14 and the student got a 404 with
  // no explanation. Migration 014 says so explicitly — the purge must compute
  // from `COALESCE(expires_at, created_at + tier)`.
  //
  // A disk EMERGENCY is the one exception: the whole point of it is to free
  // space NOW, so it ignores the frozen window and uses the emergency hours.
  //
  // A STREAM LEASE overrides both: a recording that was served in the last few
  // minutes is never deleted, so a student's video cannot die mid-lecture.
  // Without this, the per-batch cap (newest 2 per batch) killed lecture 7 of a
  // 10-class batch the moment the disk crossed 90%.
  const expired = await pool.query(
    opts.emergency
      ? `SELECT id, class_id, file_name, file_path, COALESCE(file_size, 0) AS file_size
           FROM class_recordings
          WHERE tenant_id = $1
            AND COALESCE(status, 'completed') != 'recording'
            AND created_at < NOW() - make_interval(hours => $2::int)
            AND (last_accessed_at IS NULL OR last_accessed_at < NOW() - make_interval(mins => $3::int))`
      : `SELECT id, class_id, file_name, file_path, COALESCE(file_size, 0) AS file_size
           FROM class_recordings
          WHERE tenant_id = $1
            AND COALESCE(status, 'completed') != 'recording'
            AND COALESCE(
                  expires_at,
                  created_at + make_interval(days => $2::int)
                ) < NOW()
            AND (last_accessed_at IS NULL OR last_accessed_at < NOW() - make_interval(mins => $3::int))`,
    opts.emergency
      ? [id, retentionHours, STREAM_LEASE_MINUTES]
      : [id, retentionDays, STREAM_LEASE_MINUTES]
  );

  for (const rec of expired.rows) {
    out.bytesFreed += unlinkRecordingFile(rec, 'expired');
    await pool.query('DELETE FROM class_recordings WHERE id = $1 AND tenant_id = $2', [rec.id, id]);
    out.deleted++;
  }

  // 2. Per-batch ceiling — ONLY under disk emergency or when this tenant has
  //    overrun the storage it pays for. Before 014 this ran unconditionally and
  //    silently capped every tenant at 2 recordings per batch, which contradicted
  //    the retention tier on the invoice; the storage cap is the real control now.
  const capPerBatch = opts.emergency || overStorageQuota;
  if (capPerBatch) {
    const overCap = await pool.query(
      `SELECT cr.id, cr.class_id, cr.file_name, cr.file_path, COALESCE(cr.file_size, 0) AS file_size
         FROM class_recordings cr
         JOIN live_classes lc ON cr.class_id = lc.id
        WHERE cr.tenant_id = $1
          AND lc.batch_id IS NOT NULL
          AND COALESCE(cr.status, 'completed') != 'recording'
          AND cr.id NOT IN (
            SELECT ranked.id FROM (
              SELECT cr2.id,
                     ROW_NUMBER() OVER (PARTITION BY lc2.batch_id ORDER BY cr2.created_at DESC) AS rn
                FROM class_recordings cr2
                JOIN live_classes lc2 ON cr2.class_id = lc2.id
               WHERE cr2.tenant_id = $1
                 AND lc2.batch_id IS NOT NULL
                 AND COALESCE(cr2.status, 'completed') != 'recording'
            ) ranked WHERE ranked.rn <= $2
          )`,
      [id, EMERGENCY_MAX_PER_BATCH]
    );

    for (const rec of overCap.rows) {
      out.bytesFreed += unlinkRecordingFile(rec, 'per-batch cap');
      await pool.query('DELETE FROM class_recordings WHERE id = $1 AND tenant_id = $2', [rec.id, id]);
      out.prunedPerBatch++;
    }
    if (overCap.rows.length) {
      console.log(`🗑️  [CLEANUP] tenant ${id}: ${overCap.rows.length} recording(s) pruned to ${EMERGENCY_MAX_PER_BATCH}/batch (${opts.emergency ? 'disk emergency' : 'storage quota exceeded'})`);
    }
  }

  out.deleted += out.prunedPerBatch;

  // 3. Book the freed bytes. Metering only: a purge never refuses anything.
  if (out.deleted > 0) {
    await quotaService.recordUsage(id, {
      recordings_purged: out.deleted,
      bytes_purged: out.bytesFreed,
    });
    console.log(`🗑️  [CLEANUP] tenant ${id}: ${out.deleted} recording(s) deleted, ${(out.bytesFreed / 1048576).toFixed(1)} MB freed (retention ${retentionDays}d -> ${retentionHours}h)`);
  }
  return out;
}

/**
 * Recordings whose tenant row no longer exist (a cancelled institute, or a row
 * written before 011 backfilled tenancy). They are held to the fallback tier so
 * an orphaned MP4 cannot become permanent. Guarded: on a database that has not
 * applied 011 there is no tenant_id column, and that must not stop the rest of
 * the sweep.
 */
/**
 * Sweep MP4 files on disk that no `class_recordings` row points at.
 *
 * The row purge and the file purge were independent: if a row was deleted but
 * the unlink failed (permissions, EBUSY), the MP4 was orphaned with no row and
 * no sweeper ever removed it — the volume filled up silently. And a file whose
 * webhook was lost entirely (so no row was ever written) was never removed at
 * all.
 *
 * A file is an orphan when it is older than the grace period, is not referenced
 * by any row, and is not being streamed right now.
 */
async function purgeOrphanFiles(retentionHours) {
  const fs = require('fs');
  const path = require('path');
  const RECORDS_DIR = path.join(__dirname, '../../class-recordings');

  let deleted = 0;
  let bytesFreed = 0;

  const walk = (dir, depth = 0) => {
    if (depth > 4) return [];
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    const files = [];
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...walk(full, depth + 1));
      else if (/\.(mp4|webm|mov|avi|mkv)$/i.test(entry.name)) files.push(full);
    }
    return files;
  };

  const files = walk(RECORDS_DIR);
  if (files.length === 0) return { deleted: 0, bytesFreed: 0 };

  const cutoff = Date.now() - retentionHours * 3600 * 1000;

  for (const full of files) {
    const base = path.basename(full);
    let stat;
    try { stat = fs.statSync(full); } catch { continue; }
    if (stat.mtimeMs > cutoff) continue; // too new — the recorder may still be writing

    // Referenced by a row? Then it is not an orphan.
    const ref = await pool.query(
      `SELECT 1 FROM class_recordings
        WHERE file_name = $1
           OR file_path = $2
           OR file_path LIKE '%' || $1
        LIMIT 1`,
      [base, full]
    );
    if (ref.rows.length > 0) continue;

    // Being streamed right now? Then it is not an orphan either.
    const leased = await pool.query(
      `SELECT 1 FROM class_recordings
        WHERE (file_name = $1 OR file_path LIKE '%' || $1)
          AND last_accessed_at IS NOT NULL
          AND last_accessed_at > NOW() - make_interval(mins => 5)
        LIMIT 1`,
      [base]
    );
    if (leased.rows.length > 0) continue;

    try {
      fs.unlinkSync(full);
      deleted++;
      bytesFreed += stat.size;
    } catch (err) {
      // A file we cannot remove is logged once and left; the next sweep retries.
      console.warn(`[CLEANUP] could not remove the orphan file ${base}: ${err.message}`);
    }
  }

  if (deleted > 0) {
    console.log(`🗑️  [CLEANUP] ${deleted} orphan recording file(s) removed (${(bytesFreed / 1048576).toFixed(1)} MB freed)`);
  }
  return { deleted, bytesFreed };
}

async function purgeOrphanRecordings(retentionHours) {
  try {
    const orphans = await pool.query(
      `SELECT id, tenant_id, class_id, file_name, file_path, COALESCE(file_size, 0) AS file_size
         FROM class_recordings
        WHERE (tenant_id IS NULL OR tenant_id NOT IN (SELECT id FROM tenants))
          AND COALESCE(status, 'completed') != 'recording'
          AND created_at < NOW() - make_interval(hours => $1::int)`,
      [retentionHours]
    );
    let deleted = 0;
    let bytesFreed = 0;
    for (const rec of orphans.rows) {
      bytesFreed += unlinkRecordingFile(rec, 'orphaned tenant');
      await pool.query('DELETE FROM class_recordings WHERE id = $1', [rec.id]);
      deleted++;
    }
    if (deleted) console.log(`🗑️  [CLEANUP] ${deleted} recording(s) with no tenants row deleted (${(bytesFreed / 1048576).toFixed(1)} MB freed)`);
    return { deleted, bytesFreed };
  } catch (err) {
    console.warn(`[CLEANUP] orphan pass skipped: ${err.message}`);
    return { deleted: 0, bytesFreed: 0 };
  }
}

/**
 * Shared cleanup logic — called by the recording_cleanup cron, the startup
 * sweep, and the manual admin purge endpoint.
 *
 * One pass per tenant, each at that tenant's own retention tier; the global 24h
 * emergency override still applies on top. Returns
 * { deleted, bytesFreed, diskPercent, emergency, tiers }.
 */
async function runRecordingCleanup() {
  // 0. Emergency check: if the recording partition is >= 90% full, every tenant
  //    drops to 24h for this pass. This outranks a paid tier deliberately — a
  //    full volume degrades the recorder for all tenants at once.
  const diskPct = getDiskUsagePercentage(RECORDINGS_DIR);
  const emergency = diskPct >= DISK_EMERGENCY_PERCENT;
  if (emergency) {
    console.warn(`[DISK-ALERT] Emergency disk usage detected: ${diskPct}%. Recording retention clamped to ${EMERGENCY_RETENTION_HOURS}h for every tenant this pass.`);
  } else {
    console.log(`[DISK-STATUS] Disk usage for recordings directory: ${diskPct}%`);
  }

  const tenantIds = await quotaService.listActiveTenantIds();
  let deleted = 0;
  let bytesFreed = 0;
  const tiers = [];

  for (const tenantId of tenantIds) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const res = await purgeTenantRecordings(tenantId, { emergency });
      deleted += res.deleted;
      bytesFreed += res.bytesFreed;
      tiers.push({
        tenant_id: res.tenantId,
        retention_days: res.retentionDays,
        retention_hours: res.retentionHours,
        deleted: res.deleted,
        bytes_freed: res.bytesFreed,
        over_storage_quota: res.overStorageQuota,
      });
    } catch (err) {
      // One tenant's bad row must not strand every other tenant's disk.
      console.error(`[CLEANUP] tenant ${tenantId} sweep failed: ${err.message}`);
      tiers.push({ tenant_id: tenantId, error: err.message });
    }
  }

  const orphan = await purgeOrphanRecordings(
    emergency ? EMERGENCY_RETENTION_HOURS : FALLBACK_RETENTION_DAYS * 24
  );
  deleted += orphan.deleted;
  bytesFreed += orphan.bytesFreed;

  // MP4s on disk that no row points at. The row purge and the file purge were
  // independent, so a file whose unlink failed (or whose webhook was lost
  // entirely) was orphaned forever and the volume filled up silently.
  const orphanFiles = await purgeOrphanFiles(
    emergency ? EMERGENCY_RETENTION_HOURS : FALLBACK_RETENTION_DAYS * 24
  );
  deleted += orphanFiles.deleted;
  bytesFreed += orphanFiles.bytesFreed;

  return { deleted, bytesFreed, diskPercent: diskPct, emergency, tiers };
}

// ─────────────────────────────────────────────
// SYNC WITH MEETING SERVER (Admin)
// ─────────────────────────────────────────────
/**
 * Repair recording rows against plugNmeet's own API.
 *
 * The webhook is the fast path, but `recording_transcoding_finished` (the event
 * that marks a recording `completed`) carries no file path — that arrives on
 * `recording_proceeded`. A single dropped webhook therefore produces a
 * "completed" recording with no playable file, invisible to students.
 *
 * This endpoint (and the 15-minute cron that mirrors it) re-reads the recording
 * list from plugNmeet and repairs any row that needs it.
 */
exports.syncRecordings = async (req, res) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'sub_admin') {
      return res.status(403).json({ error: 'Administrative access required' });
    }
    const { reconcileAll } = require('../services/recordingSyncService');
    const markMissingFailed = req.body?.mark_missing_failed === true;
    const result = await reconcileAll({
      limit: Math.min(parseInt(req.body?.limit, 10) || 50, 200),
      markMissingFailed,
    });
    res.json({
      message:
        result.scanned === 0
          ? 'Recordings are already in sync with the meeting server.'
          : `Checked ${result.scanned} recording(s); repaired ${result.repaired}${
              result.failed ? `, marked ${result.failed} failed` : ''
            }.`,
      ...result,
    });
  } catch (error) {
    console.error('Recording sync error:', error);
    res.status(500).json({ error: error.message || 'Server error' });
  }
};

exports.runRecordingCleanup = runRecordingCleanup;
// Per-tenant purge, exposed so the nightly cron can sweep one tenant at a time
// against that tenant's own tier (see services/automatedTriggerCron.js).
exports.purgeTenantRecordings = purgeTenantRecordings;
exports.purgeOrphanRecordings = purgeOrphanRecordings;
exports.purgeOrphanFiles = purgeOrphanFiles;
exports.replayWindow = replayWindow;
exports.FALLBACK_RETENTION_DAYS = FALLBACK_RETENTION_DAYS;
exports.EMERGENCY_RETENTION_HOURS = EMERGENCY_RETENTION_HOURS;
exports.DISK_EMERGENCY_PERCENT = DISK_EMERGENCY_PERCENT;
exports.downloadRecording = async (req, res) => {
  try {
    if (req.user.role !== 'admin' && req.user.role !== 'sub_admin' && req.user.role !== 'teacher') {
      return res.status(403).json({ error: 'Access denied' });
    }
    const recording = await pool.query(
      'SELECT * FROM class_recordings WHERE id = $1 AND tenant_id = $2',
      [req.params.recordingId, tenantIdOf(req.user)]
    );
    if (recording.rows.length === 0) return res.status(404).json({ error: 'Recording not found' });

    const r = recording.rows[0];

    // Being a teacher is not enough — the role gate above let any teacher
    // download any batch's recording. Reuse the same scope rule as viewing.
    const scope = await canReadClassRecordings(req.user, r.class_id);
    if (!scope.ok) {
      return res.status(scope.status || 403).json({ error: scope.error || 'Access denied', code: scope.code });
    }

    // plugNmeet's recorder writes the final MP4 into the shared bind mount
    // (backend/class-recordings -> /recordings), so the file is normally on the
    // LMS disk. Serve it from here first — that keeps downloads behind LMS
    // authorization and avoids depending on a meeting-server redirect.
    const filePath = resolveRecordingFile(r.file_path, r.file_name);

    if (!filePath) {
      // Fall back to a short-lived plugNmeet download token. The token is only
      // minted after the authorization checks above, and the URL is built from
      // the PUBLIC plugNmeet base so the user's browser can actually resolve it.
      if (r.recording_provider === 'plugnmeet' && r.external_recording_id) {
        const provider = require('../services/meetingProvider').getProvider();
        const { url } = await provider.getRecordingDownloadToken(r.class_id, r.external_recording_id);
        if (url) return res.redirect(url);
      }
      return res.status(404).json({ error: 'Recording file not found on disk' });
    }

    // Path traversal check (resolveRecordingFile already clamps, but be explicit)
    const resolvedPath = path.resolve(filePath);
    const resolvedRecordingsDir = path.resolve(RECORDINGS_DIR);
    if (!resolvedPath.startsWith(resolvedRecordingsDir + path.sep)) {
      console.warn(`[SECURITY-ALERT] Blocked path traversal attempt: ${filePath}`);
      return res.status(403).json({ error: 'Access denied: invalid file path' });
    }

    const safeDownloadName = String(r.file_name || path.basename(resolvedPath) || 'recording.mp4').replace(/["\\\r\n]/g, '_');
    res.setHeader('Content-Disposition', `attachment; filename="${safeDownloadName}"`);
    res.sendFile(resolvedPath);
  } catch (error) {
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// ENGAGEMENT REPORTS (Phase 8 #3)
// ============================================

/**
 * The class's post-meeting engagement reports (join/leave, talk time, poll
 * results), exported by plugNmeet at room end and stored as artifacts.
 *
 * List, don't download: the report belongs to a class, not to a recording row,
 * and one class has one artifact per session. The caller matches them to the
 * sessions below by date.
 */
exports.getClassArtifacts = async (req, res) => {
  try {
    const classId = Number(req.params.classId);
    const scope = await canReadClassRecordings(req.user, classId);
    if (!scope.ok) {
      return res.status(scope.status || 403).json({ error: scope.error || 'Access denied', code: scope.code });
    }

    const provider = require('../services/meetingProvider').getProvider();
    const artifacts = await provider.fetchArtifacts(classId);
    res.json({ artifacts });
  } catch (error) {
    console.error('Get class artifacts error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * Stream one engagement report back to an authorized user.
 *
 * The artifact id is the ONLY thing the browser sees — the room it belongs to
 * is resolved server-side first, and the same class scope rule that gates the
 * recording itself gates the report. The bytes are pulled from the meeting
 * server here rather than via a 302, so the download stays single-origin and
 * the LMS's authorization remains the only way in.
 */
exports.downloadArtifact = async (req, res) => {
  try {
    const { artifactId } = req.params;
    // plugNmeet mints these with uuid.NewString(); anything else never reaches
    // the meeting server.
    if (!/^[A-Za-z0-9-]{8,64}$/.test(artifactId)) {
      return res.status(404).json({ error: 'Artifact not found' });
    }

    const provider = require('../services/meetingProvider').getProvider();
    const info = await provider.getArtifactInfo(artifactId);
    // No row, or a room this LMS did not create: same 404 either way, so the
    // endpoint cannot be used to probe for foreign rooms.
    if (!info || !info.classId) {
      return res.status(404).json({ error: 'Artifact not found' });
    }

    const scope = await canReadClassRecordings(req.user, info.classId);
    if (!scope.ok) {
      return res.status(scope.status || 403).json({ error: scope.error || 'Access denied', code: scope.code });
    }

    const file = await provider.downloadArtifact(artifactId);
    if (!file) {
      return res.status(502).json({ error: 'Report is not available on the meeting server' });
    }

    // The name comes from the artifact's stored path, not from the caller, and
    // is clamped anyway: a Content-Disposition header is attacker-controlled
    // input as far as the browser is concerned.
    const name = String(info.fileName || `${artifactId}.json`).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.setHeader('Content-Length', file.buffer.length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.end(file.buffer);
  } catch (error) {
    console.error('Download artifact error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// RECORDING BOOKMARKS & NOTES (Polish 4)
// ============================================

/**
 * Get user bookmarks for a recording
 */
exports.getRecordingBookmarks = async (req, res) => {
  try {
    const { recordingId } = req.params;
    const userId = req.user.id;

    const result = await pool.query(
      `SELECT id, recording_id, user_id, timestamp_seconds, title, note, created_at, updated_at
       FROM recording_bookmarks
       WHERE recording_id = $1 AND user_id = $2
       ORDER BY timestamp_seconds ASC`,
      [recordingId, userId]
    );

    res.json({ bookmarks: result.rows });
  } catch (error) {
    console.error('Get recording bookmarks error:', error);
    res.status(500).json({ error: 'Server error fetching bookmarks' });
  }
};

/**
 * Create a new bookmark at current timestamp
 */
exports.createRecordingBookmark = async (req, res) => {
  try {
    const { recordingId } = req.params;
    const { timestamp_seconds, title, note } = req.body;
    const userId = req.user.id;

    if (timestamp_seconds === undefined || !title) {
      return res.status(400).json({ error: 'Timestamp and title are required' });
    }

    // Bookmarks were writable against any recording id, including ones the
    // caller cannot watch.
    const recRes = await pool.query('SELECT class_id FROM class_recordings WHERE id = $1', [recordingId]);
    if (recRes.rows.length === 0) return res.status(404).json({ error: 'Recording not found' });
    const scope = await canReadClassRecordings(req.user, recRes.rows[0].class_id);
    if (!scope.ok) {
      return res.status(scope.status || 403).json({ error: scope.error || 'Access denied', code: scope.code });
    }

    const seconds = parseFloat(timestamp_seconds);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return res.status(400).json({ error: 'Timestamp must be a non-negative number of seconds' });
    }
    if (String(title).trim().length > 200 || String(note || '').length > 2000) {
      return res.status(400).json({ error: 'Bookmark title (200) or note (2000) is too long' });
    }

    const result = await pool.query(
      `INSERT INTO recording_bookmarks (recording_id, user_id, timestamp_seconds, title, note)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, recording_id, user_id, timestamp_seconds, title, note, created_at`,
      [recordingId, userId, parseFloat(timestamp_seconds), title.trim(), (note || '').trim()]
    );

    res.status(201).json({ bookmark: result.rows[0] });
  } catch (error) {
    console.error('Create recording bookmark error:', error);
    res.status(500).json({ error: 'Server error saving bookmark' });
  }
};

/**
 * Update an existing bookmark
 */
exports.updateRecordingBookmark = async (req, res) => {
  try {
    const { bookmarkId } = req.params;
    const { timestamp_seconds, title, note } = req.body;
    const userId = req.user.id;

    const updateRes = await pool.query(
      `UPDATE recording_bookmarks
       SET title = COALESCE($1, title),
           note = COALESCE($2, note),
           timestamp_seconds = COALESCE($3, timestamp_seconds),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $4 AND (user_id = $5 OR $6 IN ('admin', 'sub_admin'))
       RETURNING *`,
      [title ? title.trim() : null, note !== undefined ? note.trim() : null, timestamp_seconds !== undefined ? parseFloat(timestamp_seconds) : null, bookmarkId, userId, req.user.role]
    );

    if (updateRes.rows.length === 0) {
      return res.status(404).json({ error: 'Bookmark not found or unauthorized' });
    }

    res.json({ bookmark: updateRes.rows[0] });
  } catch (error) {
    console.error('Update recording bookmark error:', error);
    res.status(500).json({ error: 'Server error updating bookmark' });
  }
};

/**
 * Delete a bookmark
 */
exports.deleteRecordingBookmark = async (req, res) => {
  try {
    const { bookmarkId } = req.params;
    const userId = req.user.id;

    const delRes = await pool.query(
      `DELETE FROM recording_bookmarks
       WHERE id = $1 AND (user_id = $2 OR $3 IN ('admin', 'sub_admin'))
       RETURNING id`,
      [bookmarkId, userId, req.user.role]
    );

    if (delRes.rows.length === 0) {
      return res.status(404).json({ error: 'Bookmark not found or unauthorized' });
    }

    res.json({ message: 'Bookmark deleted successfully', id: bookmarkId });
  } catch (error) {
    console.error('Delete recording bookmark error:', error);
    res.status(500).json({ error: 'Server error deleting bookmark' });
  }
};

// Export internal resolution and URL building helpers for use by server.js and routes
exports.resolveRecordingFile = resolveRecordingFile;
exports.buildRecordingUrl = buildRecordingUrl;
exports.canReadClassRecordings = canReadClassRecordings;
exports.canReadClassRecordingsBatch = canReadClassRecordingsBatch;
exports.RECORDINGS_DIR = RECORDINGS_DIR;
// Storage-aggregate cache: exposed so tests can assert the walk count and
// reset the cache; production code reads it only through
// totalRecordingsBytes().
exports.totalRecordingsBytes = totalRecordingsBytes;
exports.storageStats = storageStats;
exports.STORAGE_TTL_MS = STORAGE_TTL_MS;
