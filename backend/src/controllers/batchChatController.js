/**
 * batchChatController.js — per-batch chat rooms.
 *
 * Tenancy: chat history lives on disk under `chat_data/<batchId>` and the
 * messages table carries `tenant_id` (011_tenancy.sql). Batch ids are global
 * serials, so access is never granted from a role alone: the batch is resolved
 * first, then membership is checked against that batch's institute.
 *
 * Access rule (every route):
 *   - admin / sub_admin — the batch belongs to their tenant;
 *   - teacher           — a batch_teachers row for them;
 *   - channel_partner   — a channel_partner_batches row for them (view-only in
 *                         standard chat, enforced by sendMessage/uploadMedia);
 *   - student / demo    — a batch_students row for them.
 * Anything else answers 403 with code OUT_OF_SCOPE.
 *
 * URL identity: the public chat URL uses `batches.chat_key` (random 32-hex,
 * migration 036). Numeric ids stay accepted for existing links and socket
 * rooms, but a key is resolved server-side and is never an access grant on its
 * own.
 */

const pool = require('../config/database');
const chatStorage = require('../utils/chatStorage');
const { checkMessage } = require('../utils/contentFilter');
const { tenantIdOf, isPrivileged } = require('../middleware/scope');

const CHAT_KEY_RE = /^[0-9a-f]{32}$/i;

/** Which institute owns this batch? null when the batch does not exist. */
async function batchTenantId(batchId) {
  const res = await pool.query('SELECT tenant_id FROM batches WHERE id = $1', [batchId]);
  if (res.rows.length === 0) return null;
  return Number(res.rows[0].tenant_id) || 1;
}

/**
 * Resolve a route reference to a batch. `ref` may be the opaque chat_key or,
 * for existing links, the numeric batch id.
 */
async function findBatchByRef(ref) {
  const value = String(ref || '').trim();
  const columns = `id, chat_key, name, course_id, tenant_id, is_active, is_demo_batch, deleted_at`;

  if (/^\d+$/.test(value)) {
    const res = await pool.query(
      `SELECT ${columns} FROM batches WHERE id = $1`,
      [Number(value)]
    );
    return res.rows[0] || null;
  }

  if (!CHAT_KEY_RE.test(value)) return null;

  const res = await pool.query(
    `SELECT ${columns} FROM batches WHERE chat_key = $1`,
    [value.toLowerCase()]
  );
  return res.rows[0] || null;
}

// A chat reference may only point at an entity that belongs to this batch and
// this institute. The title is read back from the row instead of trusting the
// client, so a chip can never label a foreign or invented record.
const REFERENCE_TABLES = {
  doubt: 'batch_doubts',
  assignment: 'assignments',
  study_material: 'study_materials',
};

async function normalizeReference(reference, batchId, user) {
  if (!reference || typeof reference !== 'object') return null;
  const type = String(reference.type || '').toLowerCase();
  const table = REFERENCE_TABLES[type];
  if (!table) return null;

  const id = Number.parseInt(reference.id, 10);
  if (!Number.isInteger(id) || id <= 0) return null;

  const res = await pool.query(
    `SELECT id, batch_id, tenant_id, title FROM ${table} WHERE id = $1`,
    [id]
  );
  if (res.rows.length === 0) return null;

  const row = res.rows[0];
  if (Number(row.batch_id) !== Number(batchId)) return null;
  if (Number(row.tenant_id) !== tenantIdOf(user)) return null;

  return {
    type,
    id: Number(row.id),
    title: row.title || '',
  };
}

// ============================================
// HELPER: Check if user has access to a batch
// ============================================
async function checkBatchAccess(user, batchId, type) {
  if (!user) return false;

  // The gate that includes tenancy: no role, however senior, reaches a batch
  // outside its own institute. Answers `false`, not a distinguishing error, so
  // a foreign batch is indistinguishable from one that does not exist.
  const owner = await batchTenantId(batchId);
  if (owner === null || owner !== tenantIdOf(user)) return false;

  // If internal chat, block students completely
  if (type === 'internal' && user.role === 'student') return false;

  // Same tenant and privileged — the only branch that skips a membership query.
  if (isPrivileged(user)) return true;

  if (user.role === 'channel_partner') {
    const check = await pool.query(
      'SELECT 1 FROM channel_partner_batches WHERE partner_id = $1 AND batch_id = $2 AND tenant_id = $3',
      [user.id, batchId, owner]
    );
    return check.rows.length > 0;
  }

  if (user.role === 'teacher') {
    const check = await pool.query(
      'SELECT 1 FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2 AND tenant_id = $3',
      [batchId, user.id, owner]
    );
    return check.rows.length > 0;
  }

  if (user.role !== 'student' && !user.is_demo) return false;

  // student or demo — must be active or deactivated AND batch must be active
  const check = await pool.query(
    `SELECT bs.access_status, bs.status, b.is_active, b.is_demo_batch
     FROM batch_students bs
     JOIN batches b ON bs.batch_id = b.id AND b.tenant_id = bs.tenant_id
     WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.tenant_id = $3
       AND bs.status IN ('active', 'deactivated', 'completed')`,
    [batchId, user.id, owner]
  );
  if (check.rows.length === 0) return false;
  const { access_status, status, is_active, is_demo_batch } = check.rows[0];
  // Block if student is deactivated
  if (status === 'deactivated') return { denied: true, reason: 'You are restricted from this batch chat. Please Contact Us for Help.' };
  // Block if batch is deactivated or student's credits are exhausted (on hold)
  if (is_active === false) return { denied: true, reason: 'This batch has been deactivated.' };

  // Skip credit check for demo batches
  if (is_demo_batch) return true;

  if (status !== 'completed' && access_status === 'locked') return { denied: true, reason: 'Chat is unavailable while your batch is on hold. Please make a payment to continue.' };
  return true;
}

function denyChat(res, reason) {
  return res.status(403).json({
    error: reason || 'Access denied to this chat',
    code: 'OUT_OF_SCOPE',
  });
}

/**
 * Route middleware: resolve `:batchKey` (32-hex chat key or legacy numeric id)
 * and prove membership before any chat handler runs. Sets `req.chatBatch` and
 * `req.batchId` so the handlers never trust the raw URL value.
 */
exports.resolveChatBatch = async (req, res, next) => {
  try {
    const batch = await findBatchByRef(req.params.batchKey);
    if (!batch || batch.deleted_at) {
      return res.status(404).json({ error: 'Chat not found' });
    }

    const access = await checkBatchAccess(req.user, batch.id, req.query.type);
    if (!access || access.denied) {
      return denyChat(res, access && access.reason);
    }

    req.chatBatch = batch;
    req.batchId = batch.id;
    return next();
  } catch (error) {
    console.error('Resolve batch chat error:', error);
    return res.status(500).json({ error: 'Authorization check failed' });
  }
};

// ============================================
// COHORT CHAT HUB
// ============================================

const COHORT_COLUMNS = `
  b.id, b.chat_key, b.name, b.course_id, b.is_active, b.is_demo_batch,
  b.start_date, b.end_date,
  c.title AS course_title, c.language, c.level,
  (SELECT COUNT(*)::int FROM batch_students m
    WHERE m.batch_id = b.id
      AND m.status IN ('active', 'deactivated', 'completed')) AS student_count,
  (SELECT COUNT(*)::int FROM batch_teachers t
    WHERE t.batch_id = b.id) AS teacher_count
`;

/** Batches this user is enrolled in, teaches, or administers. */
async function cohortRowsFor(user) {
  const tenant = tenantIdOf(user);

  if (isPrivileged(user)) {
    const res = await pool.query(
      `SELECT ${COHORT_COLUMNS}
         FROM batches b
         JOIN courses c ON c.id = b.course_id
        WHERE b.tenant_id = $1 AND b.deleted_at IS NULL
        ORDER BY b.is_demo_batch ASC, b.start_date DESC, b.id DESC`,
      [tenant]
    );
    return res.rows;
  }

  if (user.role === 'teacher') {
    const res = await pool.query(
      `SELECT ${COHORT_COLUMNS}
         FROM batches b
         JOIN courses c ON c.id = b.course_id
         JOIN batch_teachers bt ON bt.batch_id = b.id AND bt.tenant_id = b.tenant_id
        WHERE bt.teacher_id = $1 AND b.tenant_id = $2 AND b.deleted_at IS NULL
        ORDER BY b.is_demo_batch ASC, b.start_date DESC, b.id DESC`,
      [user.id, tenant]
    );
    return res.rows;
  }

  if (user.role === 'channel_partner') {
    const res = await pool.query(
      `SELECT ${COHORT_COLUMNS}
         FROM batches b
         JOIN courses c ON c.id = b.course_id
         JOIN channel_partner_batches cp ON cp.batch_id = b.id AND cp.tenant_id = b.tenant_id
        WHERE cp.partner_id = $1 AND b.tenant_id = $2 AND b.deleted_at IS NULL
        ORDER BY b.is_demo_batch ASC, b.start_date DESC, b.id DESC`,
      [user.id, tenant]
    );
    return res.rows;
  }

  // student / demo student
  const res = await pool.query(
    `SELECT ${COHORT_COLUMNS},
            bs.status AS my_status,
            bs.access_status AS my_access_status
       FROM batches b
       JOIN courses c ON c.id = b.course_id
       JOIN batch_students bs ON bs.batch_id = b.id AND bs.tenant_id = b.tenant_id
      WHERE bs.student_id = $1 AND bs.tenant_id = $2
        AND bs.status IN ('active', 'deactivated', 'completed')
        AND b.deleted_at IS NULL
      ORDER BY b.is_demo_batch ASC, b.start_date DESC, b.id DESC`,
    [user.id, tenant]
  );
  return res.rows;
}

/** Does this cohort's current enrolment state allow chat? Mirrors checkBatchAccess. */
function cohortCanChat(row, user) {
  if (isPrivileged(user) || user.role === 'teacher' || user.role === 'channel_partner') {
    return true;
  }
  if (row.my_status === 'deactivated') return false;
  if (row.is_active === false) return false;
  if (row.my_status !== 'completed' && row.my_access_status === 'locked') return false;
  return true;
}

/** Attach last message, unread count and member count to each cohort row. */
async function decorateCohorts(rows, user) {
  if (rows.length === 0) return [];

  const ids = rows.map((row) => Number(row.id));
  const reads = await pool.query(
    `SELECT batch_id, last_read_at
       FROM batch_chat_reads
      WHERE user_id = $1 AND batch_id = ANY($2::int[])`,
    [user.id, ids]
  );
  const readMap = new Map(
    reads.rows.map((row) => [Number(row.batch_id), new Date(row.last_read_at).getTime()])
  );

  const cohorts = rows.map((row) => {
    const messages = chatStorage.getBatchChat(String(row.id), null)
      .filter((message) => !message.is_deleted);
    const last = messages.length > 0 ? messages[messages.length - 1] : null;
    const lastRead = readMap.get(Number(row.id)) || 0;
    const unreadCount = messages.filter((message) => (
      String(message.user_id) !== String(user.id)
      && new Date(message.created_at).getTime() > lastRead
    )).length;

    let snippet = '';
    if (last) {
      if (last.message) snippet = last.message;
      else if (last.media_type === 'image') snippet = 'Photo';
      else if (last.media_type === 'video') snippet = 'Video';
      else if (last.media_name) snippet = last.media_name;
    }

    const studentCount = Number(row.student_count) || 0;
    const teacherCount = Number(row.teacher_count) || 0;

    return {
      id: Number(row.id),
      key: row.chat_key,
      name: row.name,
      course_id: row.course_id,
      course_title: row.course_title || '',
      language: row.language || '',
      level: row.level || '',
      role: isPrivileged(user) ? 'admin' : user.role,
      is_active: row.is_active !== false,
      is_demo_batch: !!row.is_demo_batch,
      my_status: row.my_status || null,
      my_access_status: row.my_access_status || null,
      can_chat: cohortCanChat(row, user),
      member_count: studentCount + teacherCount,
      student_count: studentCount,
      teacher_count: teacherCount,
      unread_count: unreadCount,
      last_message: last
        ? {
          text: snippet,
          user_name: last.user_name || 'Member',
          created_at: last.created_at,
        }
        : null,
      last_message_at: last ? last.created_at : null,
    };
  });

  cohorts.sort((a, b) => {
    const aAt = a.last_message_at ? new Date(a.last_message_at).getTime() : 0;
    const bAt = b.last_message_at ? new Date(b.last_message_at).getTime() : 0;
    if (bAt !== aAt) return bAt - aAt;
    return String(a.name).localeCompare(String(b.name));
  });

  return cohorts;
}

/**
 * GET /api/batch-chat/cohorts
 * One entry per cohort this user may open, with the metadata the hub cards need.
 */
exports.getCohorts = async (req, res) => {
  try {
    const rows = await cohortRowsFor(req.user);
    const cohorts = await decorateCohorts(rows, req.user);
    res.json({ cohorts });
  } catch (error) {
    console.error('Get cohort chats error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * GET /api/batch-chat/unread-counts?batchIds=1,2,3
 * Single-request batch unread counter summary (replaces N per-batch stats calls).
 */
exports.getUnreadCounts = async (req, res) => {
  try {
    const requestedIds = req.query.batchIds
      ? String(req.query.batchIds)
          .split(',')
          .map((x) => Number.parseInt(x.trim(), 10))
          .filter((n) => Number.isInteger(n) && n > 0)
      : null;

    let rows = await cohortRowsFor(req.user);
    if (requestedIds && requestedIds.length > 0) {
      const wanted = new Set(requestedIds);
      rows = rows.filter((r) => wanted.has(Number(r.id)));
    }
    if (rows.length === 0) {
      return res.json({ unread_counts: {}, total_unread: 0 });
    }

    const ids = rows.map((r) => Number(r.id));
    const reads = await pool.query(
      `SELECT batch_id, last_read_at
         FROM batch_chat_reads
        WHERE user_id = $1 AND batch_id = ANY($2::int[])`,
      [req.user.id, ids]
    );
    const readMap = new Map(
      reads.rows.map((r) => [Number(r.batch_id), new Date(r.last_read_at).getTime()])
    );

    const unread_counts = {};
    let total_unread = 0;
    for (const row of rows) {
      const bid = Number(row.id);
      const lastRead = readMap.get(bid) || 0;
      const messages = chatStorage.getBatchChat(String(bid), null)
        .filter((m) => !m.is_deleted && String(m.user_id) !== String(req.user.id));
      const count = messages.filter((m) => new Date(m.created_at).getTime() > lastRead).length;
      unread_counts[bid] = count;
      total_unread += count;
    }

    res.json({ unread_counts, total_unread });
  } catch (error) {
    console.error('Get batch unread counts error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

/**
 * GET /api/batch-chat/resolve/:batchId
 * Legacy numeric link -> opaque key. The old `/dashboard/batches/:id/chat`
 * links keep working without ever exposing a second access rule.
 */
exports.resolveBatchKey = async (req, res) => {
  try {
    const { batchId } = req.params;
    if (!/^\d+$/.test(String(batchId))) {
      return res.status(404).json({ error: 'Chat not found' });
    }

    const batch = await findBatchByRef(batchId);
    if (!batch || batch.deleted_at) {
      return res.status(404).json({ error: 'Chat not found' });
    }

    const access = await checkBatchAccess(req.user, batch.id, req.query.type);
    if (!access || access.denied) {
      return denyChat(res, access && access.reason);
    }

    return res.json({ key: batch.chat_key, batch_id: batch.id });
  } catch (error) {
    console.error('Resolve batch chat key error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
};

/**
 * POST /api/batch-chat/:batchKey/read
 * Marks the standard chat as read for this user so the hub badge is truthful.
 */
exports.markRead = async (req, res) => {
  try {
    if (req.query.type === 'internal') {
      return res.json({ ok: true, skipped: true });
    }

    await pool.query(
      `INSERT INTO batch_chat_reads (user_id, batch_id, last_read_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (user_id, batch_id)
       DO UPDATE SET last_read_at = EXCLUDED.last_read_at`,
      [req.user.id, req.chatBatch.id]
    );

    return res.json({ ok: true, batch_id: req.chatBatch.id });
  } catch (error) {
    console.error('Mark chat read error:', error);
    return res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// GET BATCH CHAT MESSAGES (JSON Storage)
// ============================================
exports.getBatchMessages = async (req, res) => {
  try {
    const batchId = req.chatBatch.id;
    const { limit = 100, offset = 0, type } = req.query;

    // Membership was proven by resolveChatBatch before this handler ran. Reading
    // is allowed when the batch is inactive so the transcript is preserved for
    // its members, but never for a non-member.
    const allMessages = chatStorage.getBatchChat(batchId, type);
    const total = allMessages.length;

    // Apply pagination (return messages in chronological order - oldest first)
    const messages = allMessages
      .slice(parseInt(offset), parseInt(offset) + parseInt(limit));

    res.json({
      messages,
      total,
      limit: parseInt(limit),
      offset: parseInt(offset)
    });
  } catch (error) {
    console.error('Get batch messages error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// SEND BATCH CHAT MESSAGE (JSON Storage)
// ============================================
exports.sendMessage = async (req, res) => {
  try {
    const batchId = req.chatBatch.id;
    const { message, reference: rawReference } = req.body;
    const { type } = req.query;

    // Channel partners are view-only in standard batch chat
    if (req.user.role === 'channel_partner' && type !== 'internal') {
      return res.status(403).json({ error: 'Channel partners are view-only in standard batch chat' });
    }

    if (!message || message.trim().length === 0) {
      return res.status(400).json({ error: 'Message cannot be empty' });
    }

    if (message.length > 2000) {
      return res.status(400).json({ error: 'Message too long (max 2000 characters)' });
    }

    // Block emails and phone numbers
    const contentCheck = checkMessage(message);
    if (contentCheck.blocked) {
      return res.status(400).json({ error: contentCheck.reason, blocked: true });
    }

    // Resolve the reference server-side. A supplied-but-invalid reference is a
    // client bug, and silently dropping it would publish a message whose chip
    // the author thinks exists — refuse it instead.
    let reference = null;
    if (rawReference !== undefined && rawReference !== null) {
      reference = await normalizeReference(rawReference, batchId, req.user);
      if (!reference) {
        return res.status(400).json({ error: 'Invalid message reference' });
      }
    }

    // Save to JSON storage (the field is carried through unchanged)
    const messageData = chatStorage.addMessage(batchId, {
      batch_id: batchId,
      user_id: req.user.id,
      user_name: req.user.name,
      user_email: req.user.email,
      user_role: req.user.role,
      tenant_id: tenantIdOf(req.user),
      message: message.trim(),
      reference,
      is_deleted: false
    }, type);

    res.status(201).json({ message: messageData });
  } catch (error) {
    console.error('Send message error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// UPLOAD MEDIA
// ============================================
exports.uploadMedia = async (req, res) => {
  try {
    const batchId = req.chatBatch.id;
    const { type } = req.query;
    const file = req.file;

    // Channel partners are view-only in standard batch chat
    if (req.user.role === 'channel_partner' && type !== 'internal') {
      return res.status(403).json({ error: 'Channel partners are view-only in standard batch chat' });
    }

    if (!file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    // Determine file type
    const isImage = file.mimetype.startsWith('image/');
    const isVideo = file.mimetype.startsWith('video/');
    const fileType = isImage ? 'image' : (isVideo ? 'video' : 'file');

    // Save to JSON storage
    const messageData = chatStorage.addMessage(batchId, {
      batch_id: batchId,
      user_id: req.user.id,
      user_name: req.user.name,
      user_email: req.user.email,
      user_role: req.user.role,
      tenant_id: tenantIdOf(req.user),
      message: '', // empty text for media-only messages
      media_url: `/uploads/${file.filename}`,
      media_type: fileType,
      media_name: file.originalname,
      is_deleted: false
    }, type);

    res.status(201).json({ message: messageData });
  } catch (error) {
    console.error('Upload media error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// DELETE BATCH CHAT MESSAGE (JSON Storage)
// ============================================
exports.deleteMessage = async (req, res) => {
  try {
    const batchId = req.chatBatch.id;
    const { messageId } = req.params;
    const { type } = req.query;

    // Membership (including the batch's tenant) was settled by resolveChatBatch.
    const messages = chatStorage.getBatchChat(batchId, type);
    const message = messages.find((m) => String(m.id) === String(messageId));

    if (!message) {
      return res.status(404).json({ error: 'Message not found' });
    }

    const isOwner = String(message.user_id) === String(req.user.id);
    const isAdmin = isPrivileged(req.user);

    if (!isOwner && !isAdmin) {
      return res.status(403).json({ error: 'You can only delete your own messages' });
    }

    chatStorage.deleteMessage(batchId, messageId, type);

    res.json({ message: 'Message deleted successfully' });
  } catch (error) {
    console.error('Delete message error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// GET BATCH CHAT STATS (JSON Storage)
// ============================================
exports.getBatchChatStats = async (req, res) => {
  try {
    const batchId = req.chatBatch.id;
    const { type } = req.query;

    const stats = chatStorage.getStats(batchId, type);
    res.json({ stats });
  } catch (error) {
    console.error('Get chat stats error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ============================================
// CLEAR BATCH CHAT (ADMIN ONLY) - JSON Storage
// ============================================
exports.clearBatchChat = async (req, res) => {
  try {
    const batchId = req.chatBatch.id;
    const { type } = req.query;

    if (req.user.role !== 'admin') {
      return res.status(403).json({ error: 'Only admins can clear batch chat' });
    }

    chatStorage.saveBatchChat(batchId, [], type);

    res.json({ message: 'Batch chat cleared successfully' });
  } catch (error) {
    console.error('Clear chat error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};
