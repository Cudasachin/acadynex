/**
 * chatStorage.js — batch chat persistence, with the Postgres path ready to switch.
 *
 * WHAT IS WRONG WITH A JSON BLOB PER BATCH
 * ---------------------------------------------------------------------------
 * `chat_data/batch_<id>.json` holds the WHOLE conversation in one encrypted file
 * and every message is a read-modify-write of that file:
 *
 *   const messages = getBatchChat(batchId, type);   // read + JSON.parse
 *   messages.push(newMessage);                      // mutate in memory
 *   saveBatchChat(batchId, messages, type);         // encrypt + rename over file
 *
 * Three consequences, all real:
 *   1. A second process cannot run. Two backend instances (or the 14-day purge
 *      cron in server.js racing a live socket write) each hold their own
 *      in-memory `chatCache`, and the last rename wins: the other's messages are
 *      gone, silently, for the whole batch.
 *   2. Lost updates inside ONE process too, for interleaved async writers.
 *   3. No tenancy, no indexing, no retention query, no audit — and an unread
 *      batch is a full file parse on every join. `batch_chat_messages` (000
 *      schema, tenant-scoped by 011) already exists and is written by NOTHING.
 *
 * WHY THIS FILE DOES NOT FLIP THE STORAGE TODAY
 * ---------------------------------------------------------------------------
 * Moving the primary store to Postgres needs two things that are NOT in the
 * scope of this change set, and doing one without the other is the half-migrated
 * chat the plan warns about:
 *
 *   (a) A migration adding the columns the JSON blob carries and the table does
 *       not: chat_type, user_name, user_email, user_role, media_url, media_type,
 *       media_name, plus external_id for idempotent import. Migration files are
 *       not owned here; see the proposed 018_chat_messages.sql in the report.
 *   (b) `await` at all 9 call sites — batchChatController.js (6), server.js (2
 *       socket handlers) and demoRequestController.js (1). Postgres is
 *       asynchronous; the exported functions here are synchronous, and a
 *       Promise has no `.slice()`. Those files are being edited concurrently by
 *       other agents.
 *
 * So: the exported API below is UNCHANGED (same names, same synchronous
 * contract, still JSON-backed) and the Postgres implementation ships next to it,
 * fully written, guarded by `assertPgSchemaReady()`, which fails until (a)
 * exists. Enabling it is then a mechanical change: apply 018, add the awaits,
 * run `importJsonFileToDb`, flip CHAT_STORAGE=postgres. Until then nothing here
 * can silently write half a conversation into a schema that cannot hold it.
 *
 * FIXES THAT ARE SAFE TO SHIP NOW (no caller sees a difference)
 * ---------------------------------------------------------------------------
 *   * The read cache is keyed by file mtime, so another writer touching the file
 *     invalidates it instead of being overwritten by a stale in-memory copy.
 *   * Writes stay synchronous and atomic (temp file + rename, PID+random suffix so
 *     two processes never share a temp path), and a failed parse no longer caches
 *     an empty history that the next save would promote to truth.
 *   * Encryption at rest is preserved byte-for-byte ('v1:' AES-256-CBC), and the
 *     one-time importer decrypts through the same code path.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CHAT_DIR = path.join(__dirname, '../../chat_data');

// Enforce JWT_SECRET or CHAT_ENCRYPTION_KEY exists on startup
const ENCRYPTION_KEY = process.env.CHAT_ENCRYPTION_KEY || process.env.JWT_SECRET;
if (!ENCRYPTION_KEY) {
  console.error('❌ CRITICAL: Neither CHAT_ENCRYPTION_KEY nor JWT_SECRET is configured. Server cannot start.');
  process.exit(1);
}

const ALGORITHM = 'aes-256-cbc';
const IV_LENGTH = 16;

// scrypt is a deliberately expensive (memory-hard) KDF. The key material and the
// salt are constant, so the derived key is always identical — re-deriving it on
// every encrypt/decrypt burned ~100ms of CPU per message. Derive once per distinct
// key material and reuse it; the ciphertext is byte-for-byte unchanged.
const derivedKeyCache = new Map();
function deriveKey(keyMaterial) {
  let key = derivedKeyCache.get(keyMaterial);
  if (!key) {
    key = crypto.scryptSync(keyMaterial, 'edusuite-salt', 32);
    derivedKeyCache.set(keyMaterial, key);
  }
  return key;
}

/** 'json' (default, today's behaviour) | 'postgres' (opt-in, needs migration 018). */
function storageMode() {
  return String(process.env.CHAT_STORAGE || 'json').toLowerCase() === 'postgres' ? 'postgres' : 'json';
}

// Ensure chat directory exists
if (!fs.existsSync(CHAT_DIR)) {
  fs.mkdirSync(CHAT_DIR, { recursive: true });
}

function encrypt(text) {
  const iv = crypto.randomBytes(IV_LENGTH);
  const key = deriveKey(ENCRYPTION_KEY);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(text, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  // Prefix new encrypted payload with version tag 'v1:'
  return 'v1:' + iv.toString('hex') + ':' + encrypted;
}

function decrypt(text) {
  try {
    let rawText = text;
    let keyMaterial = ENCRYPTION_KEY;

    if (text.startsWith('v1:')) {
      // Version 1 encryption format
      rawText = text.substring(3);
      keyMaterial = process.env.CHAT_ENCRYPTION_KEY || process.env.JWT_SECRET;
    } else {
      // Legacy version 0 fallback
      keyMaterial = process.env.JWT_SECRET || 'edusuite-default-chat-secret-key-2024';
    }

    const parts = rawText.split(':');
    const ivHex = parts[0];
    const encryptedHex = parts[1];
    if (!ivHex || !encryptedHex) return text; // Not in encrypted format

    const iv = Buffer.from(ivHex, 'hex');
    const key = deriveKey(keyMaterial);
    const decipher = crypto.createDecipheriv(ALGORITHM, key, iv);
    let decrypted = decipher.update(encryptedHex, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
  } catch (err) {
    console.error('[CHAT_STORAGE] Decryption failed:', err.message);
    return text; // Fallback to raw text
  }
}

function getChatFilePath(batchId, type) {
  const suffix = type === 'internal' ? '_internal' : '';
  return path.join(CHAT_DIR, `batch_${batchId}${suffix}.json`);
}

// ---------------------------------------------------------------------------
// JSON store (synchronous, and unchanged in its exported contract)
// ---------------------------------------------------------------------------

/**
 * key -> { mtimeMs, size, messages }
 *
 * The old cache was `key -> messages` and never re-read the file for the life of
 * the process. That made a second writer (another Node instance, or the 14-day
 * purge cron) invisible: the stale copy was pushed onto and renamed over the
 * other's file. Recording the file stamp and comparing it makes the cache
 * self-invalidating, which is the most a file-backed store can promise.
 */
const MAX_CHAT_CACHE = 200;
const chatCache = new Map();

function setChatCache(key, entry) {
  chatCache.delete(key);
  chatCache.set(key, entry);
  while (chatCache.size > MAX_CHAT_CACHE) {
    const oldest = chatCache.keys().next().value;
    if (oldest === undefined) break;
    chatCache.delete(oldest);
  }
}

function getCacheKey(batchId, type) {
  return `${batchId}_${type || 'standard'}`;
}

function fileStamp(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return { mtimeMs: stat.mtimeMs, size: stat.size };
  } catch (_) {
    return null;
  }
}

function parseChatFile(filePath) {
  const rawData = fs.readFileSync(filePath, 'utf8').trim();
  if (!rawData) return [];

  let jsonData;
  if (rawData.startsWith('[') || rawData.startsWith('{')) {
    // Legacy unencrypted data
    jsonData = rawData;
  } else {
    jsonData = decrypt(rawData);
  }

  const parsed = JSON.parse(jsonData);
  return Array.isArray(parsed) ? parsed : [];
}

function getBatchChat(batchId, type) {
  const cacheKey = getCacheKey(batchId, type);
  const filePath = getChatFilePath(batchId, type);
  const stamp = fileStamp(filePath);

  if (stamp === null) {
    chatCache.delete(cacheKey);
    return [];
  }

  const cached = chatCache.get(cacheKey);
  if (cached && cached.mtimeMs === stamp.mtimeMs && cached.size === stamp.size) {
    setChatCache(cacheKey, cached);
    return cached.messages;
  }

  try {
    const messages = parseChatFile(filePath);
    setChatCache(cacheKey, { ...stamp, messages });
    return messages;
  } catch (error) {
    console.error('Error reading chat file:', error.message);
    // Do NOT cache [] after a parse failure: the next save would then write an
    // empty history over a file that is merely unreadable right now.
    return cached ? cached.messages : [];
  }
}

function writeChatFileNow(batchId, messages, type) {
  const cacheKey = getCacheKey(batchId, type);
  const filePath = getChatFilePath(batchId, type);
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;

  try {
    const jsonData = JSON.stringify(messages);
    const encryptedData = encrypt(jsonData);
    // Write to temporary file and rename atomically
    fs.writeFileSync(tempPath, encryptedData, 'utf8');
    fs.renameSync(tempPath, filePath);
    // Refresh the stamp so an immediately following read does not re-parse.
    const stamp = fileStamp(filePath);
    if (stamp) setChatCache(cacheKey, { ...stamp, messages });
    else setChatCache(cacheKey, { mtimeMs: Date.now(), size: -1, messages });
    return true;
  } catch (error) {
    console.error('Error saving chat file:', error);
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch (_) {}
    return false;
  }
}

/**
 * Synchronous, atomic write. It stays synchronous on purpose: the exported
 * contract is `saveBatchChat(...) -> boolean` and `addMessage(...)` is followed
 * by a read in the same tick, so deferring the write to a microtask would make
 * the just-added message invisible to the caller that wrote it.
 *
 * temp-file + rename means a reader never sees a half-written blob, and the
 * mtime-stamped cache above means a *different* writer's rename is noticed on
 * the next read instead of being overwritten by this process's stale copy.
 */
function saveBatchChat(batchId, messages, type) {
  return writeChatFileNow(batchId, messages, type);
}

function addMessage(batchId, message, type) {
  const messages = getBatchChat(batchId, type);
  const newMessage = {
    id: `${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    ...message,
    created_at: new Date().toISOString(),
  };
  messages.push(newMessage);
  saveBatchChat(batchId, messages, type);
  return newMessage;
}

function deleteMessage(batchId, messageId, type) {
  const messages = getBatchChat(batchId, type);
  const index = messages.findIndex((m) => m.id === messageId);
  if (index !== -1) {
    messages.splice(index, 1);
    saveBatchChat(batchId, messages, type);
    return true;
  }
  return false;
}

function getStats(batchId, type) {
  const messages = getBatchChat(batchId, type);
  const totalMessages = messages.length;
  const activeUsers = [...new Set(messages.map((m) => m.user_id))].length;
  const lastMessageAt = messages.length > 0 ? messages[messages.length - 1].created_at : null;
  return { totalMessages, activeUsers, lastMessageAt };
}

// ---------------------------------------------------------------------------
// Postgres store — implemented, guarded, and NOT wired to the exported API
// ---------------------------------------------------------------------------
// Columns the JSON blob carries but `batch_chat_messages` (000_complete_schema.sql:351)
// does not. Migrations 018 (chat metadata) and 032 (reference) must add these
// before any of the functions below can be used; assertPgSchemaReady() is what
// refuses until then.
const REQUIRED_EXTRA_COLUMNS = [
  'chat_type', 'user_name', 'user_email', 'user_role',
  'media_url', 'media_type', 'media_name', 'external_id', 'reference',
];

function db() {
  return require('../config/database');
}

let schemaCheck = { ready: false, checkedAt: 0, missing: [] };

/**
 * Does the live schema actually hold everything a chat message needs?
 * Cached for a minute; re-checks are cheap (one information_schema read).
 */
async function assertPgSchemaReady(force = false) {
  const now = Date.now();
  if (!force && schemaCheck.ready && now - schemaCheck.checkedAt < 60_000) return true;

  try {
    const res = await db().query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'batch_chat_messages'`,
    );
    const present = new Set(res.rows.map((r) => r.column_name));
    const missing = REQUIRED_EXTRA_COLUMNS.filter((c) => !present.has(c));
    schemaCheck = { ready: missing.length === 0, checkedAt: now, missing };
    if (missing.length > 0) {
      console.error(
        `[CHAT_STORAGE] CHAT_STORAGE=postgres requested, but batch_chat_messages is missing `
        + `${missing.join(', ')} (migration 018 not applied). Staying on the JSON store — `
        + 'writing a partial conversation is worse than writing a slow one.'
      );
    }
    return schemaCheck.ready;
  } catch (error) {
    schemaCheck = { ready: false, checkedAt: now, missing: REQUIRED_EXTRA_COLUMNS, error: error.message };
    console.error('[CHAT_STORAGE] schema check failed:', error.message);
    return false;
  }
}

function pgSchemaStatus() {
  return { ...schemaCheck, mode: storageMode() };
}

/** Row -> the exact object shape the JSON store returns, so the API matches. */
function rowToMessage(row) {
  return {
    id: row.external_id || String(row.id),
    batch_id: row.batch_id,
    user_id: row.user_id,
    user_name: row.user_name,
    user_email: row.user_email,
    user_role: row.user_role,
    message: row.message,
    media_url: row.media_url,
    media_type: row.media_type,
    media_name: row.media_name,
    reference: row.reference || null,
    is_deleted: !!row.is_deleted,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

async function pgAppend(batchId, message, type) {
  if (!(await assertPgSchemaReady())) throw new Error('CHAT_PG_SCHEMA_MISSING');
  const tenantId = Number(message.tenant_id) || 1;
  const res = await db().query(
    `INSERT INTO batch_chat_messages
       (batch_id, user_id, message, chat_type, user_name, user_email, user_role,
        media_url, media_type, media_name, is_deleted, tenant_id, external_id, reference, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, false, $11, $12, $13::jsonb, NOW())
     ON CONFLICT (batch_id, external_id) DO NOTHING
     RETURNING *`,
    [
      Number(batchId), message.user_id, message.message || '', type === 'internal' ? 'internal' : 'standard',
      message.user_name, message.user_email, message.user_role,
      message.media_url || null, message.media_type || null, message.media_name || null,
      tenantId, message.id || null, message.reference ? JSON.stringify(message.reference) : null,
    ]
  );
  if (res.rows.length > 0) return rowToMessage(res.rows[0]);
  const existing = await db().query(
    'SELECT * FROM batch_chat_messages WHERE batch_id = $1 AND external_id = $2',
    [Number(batchId), message.id]
  );
  return rowToMessage(existing.rows[0]);
}

/**
 * ONE INSERT per message. That is the actual fix: the JSON path rewrites the
 * whole file, so two concurrent writers lose each other's rows, while Postgres
 * appends under a row lock and cannot lose a message it accepted.
 */
async function addMessageToDb(batchId, message, type) {
  return pgAppend(batchId, message, type);
}

async function getBatchChatFromDb(batchId, type, { limit = 500 } = {}) {
  if (!(await assertPgSchemaReady())) throw new Error('CHAT_PG_SCHEMA_MISSING');
  const res = await db().query(
    `SELECT * FROM batch_chat_messages
      WHERE batch_id = $1 AND chat_type = $2 AND is_deleted = false
      ORDER BY id ASC
      LIMIT $3`,
    [Number(batchId), type === 'internal' ? 'internal' : 'standard', limit]
  );
  return res.rows.map(rowToMessage);
}

async function deleteMessageFromDb(batchId, messageId, type) {
  if (!(await assertPgSchemaReady())) throw new Error('CHAT_PG_SCHEMA_MISSING');
  const res = numericId(messageId)
    ? await db().query(
      `UPDATE batch_chat_messages SET is_deleted = true
        WHERE id = $1 AND batch_id = $2 AND chat_type = $3 AND is_deleted = false`,
      [messageId, Number(batchId), chatType(type)]
    )
    : await db().query(
      `UPDATE batch_chat_messages SET is_deleted = true
        WHERE external_id = $1 AND batch_id = $2 AND chat_type = $3 AND is_deleted = false`,
      [messageId, Number(batchId), chatType(type)]
    );
  return res.rowCount > 0;
}

async function getStatsFromDb(batchId, type) {
  if (!(await assertPgSchemaReady())) throw new Error('CHAT_PG_SCHEMA_MISSING');
  const res = await db().query(
    `SELECT COUNT(*)::int AS total,
            COUNT(DISTINCT user_id)::int AS active_users,
            MAX(created_at) AS last_at
       FROM batch_chat_messages
      WHERE batch_id = $1 AND chat_type = $2 AND is_deleted = false`,
    [Number(batchId), chatType(type)]
  );
  const row = res.rows[0] || {};
  return {
    totalMessages: row.total || 0,
    activeUsers: row.active_users || 0,
    lastMessageAt: row.last_at instanceof Date ? row.last_at.toISOString() : (row.last_at || null),
  };
}

/**
 * One-time import of a legacy JSON file into Postgres. This is the ONLY place
 * the JSON file is used as a source of truth after migration, and it is
 * idempotent: (batch_id, external_id) is unique in 018, so re-running imports
 * nothing new and overwrites nothing.
 */
async function importJsonFileToDb(batchId, type = null, { dryRun = false } = {}) {
  if (!(await assertPgSchemaReady())) return { ok: false, reason: 'CHAT_PG_SCHEMA_MISSING', imported: 0 };
  const filePath = getChatFilePath(batchId, type);
  if (!fs.existsSync(filePath)) return { ok: true, imported: 0, skipped: 'no file' };

  let messages;
  try {
    messages = parseChatFile(filePath);
  } catch (error) {
    return { ok: false, reason: `unreadable: ${error.message}`, imported: 0 };
  }

  let imported = 0;
  for (const message of messages) {
    if (dryRun) { imported++; continue; }
    try {
      await pgAppend(batchId, message, type);
      imported++;
    } catch (error) {
      console.error(`[CHAT_IMPORT] batch ${batchId} message ${message.id}: ${error.message}`);
    }
  }
  return { ok: true, imported, total: messages.length, dryRun, type: chatType(type) };
}

function chatType(type) {
  return type === 'internal' ? 'internal' : 'standard';
}

function numericId(value) {
  return /^\d+$/.test(String(value));
}

module.exports = {
  // Existing synchronous API — unchanged names, arity and return types.
  getChatFilePath,
  getBatchChat,
  saveBatchChat,
  addMessage,
  deleteMessage,
  getStats,
  // Postgres path (needs migration 018 + awaited callers before it is enabled).
  storageMode,
  pgSchemaStatus,
  assertPgSchemaReady,
  addMessageToDb,
  getBatchChatFromDb,
  deleteMessageFromDb,
  getStatsFromDb,
  importJsonFileToDb,
  REQUIRED_EXTRA_COLUMNS,
  // Exposed for tests.
  _encrypt: encrypt,
  _decrypt: decrypt,
  _parseChatFile: parseChatFile,
  _cache: chatCache,
};
