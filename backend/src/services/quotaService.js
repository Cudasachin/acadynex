/**
 * quotaService.js — plan-limit enforcement and per-tenant metering.
 *
 * WHY THIS FILE EXISTS
 * `tenants` (migration 011) carries the caps the price book actually sells —
 * max_students, max_branches, max_concurrent_rooms, max_students_per_room,
 * storage_gb, replay_retention_days — and until now nothing in the product read
 * them. REVENUE_MODEL_AND_UNIT_ECONOMICS.md §4.1 prices 250/500 GB of recording
 * storage and 14/30/45-day replay retention; the code shipped a global 48-hour
 * purge and no storage accounting at all. A limit nobody measures is not a
 * limit, it is a discount — and on a co-located box an institute that fills the
 * disk damages every tenant next to it, so the storage cap is a *safety*
 * control, not just a billing one.
 *
 * THE FAIL-OPEN / FAIL-CLOSED SPLIT (this is the design, not a detail)
 * When this service cannot reach the database, or the tenant row is missing, a
 * check has to pick a side. The rule used here is one question: *does letting
 * this through damage someone else?*
 *
 *   FAIL CLOSED — disk-consuming actions (storage, bytes_uploads,
 *   bytes_recordings). An extra MP4 on a 90%-full volume can take down the
 *   recorder for every other tenant and costs real money to recover. A false
 *   refusal here is an admin retrying an upload in ten minutes; a false accept
 *   is an outage on shared hardware. Also closed for the *seat* caps
 *   (students, branches) — a wrong accept gives away a paid limit permanently
 *   and silently, and those paths are admin bulk-actions, never a class in
 *   progress.
 *
 *   FAIL OPEN — anything on the path to a live class (concurrent_rooms,
 *   students_per_room, live_minutes, room_hours) and the outbound comms meters
 *   (emails_sent, whatsapp_sent, ai_requests). A metering query that throws at
 *   10:00 must not lock an institute out of teaching its own students at
 *   10:05. Those refusals are loud, visible, and instantly escalated; a
 *   silent lockout of a running class is the worst outcome in this product.
 *   Note that the room caps are ALSO enforced authoritatively by
 *   services/mediaAdmission.js (012) against the media_bookings ledger — this
 *   service's room numbers are the metering/report view, deliberately the
 *   weaker of the two, and it is that redundancy that makes failing open safe.
 *
 * MONEY AND BYTES ARE INTEGERS. Every byte figure is a whole number of bytes
 * carried in a BIGINT, every cap is `storage_gb * 1024^3` computed with integer
 * multiplication, every hour is whole hours with the fraction kept in minutes.
 * Same rule as utils/money.js (integer paise): Postgres returns BIGINT sums as
 * *strings*, so `toBytes()` is the one place that widens them, and it clamps at
 * MAX_SAFE_INTEGER rather than silently rounding through a float.
 *
 * NO CACHE ON PURPOSE. getLimits() is one indexed single-row read on the
 * primary key. utils/cache.js is process-local, so a cached cap means a
 * downgrade takes effect on some workers and not others — for a control that
 * decides whether bytes hit a shared disk, that inconsistency is the exact
 * failure mode to avoid. If this ever needs to be cheaper, the answer is one
 * `SELECT ... FOR SHARE` inside the caller's existing transaction, not a TTL.
 *
 * All public functions are total: they return a structured result instead of
 * throwing, because the callers are HTTP handlers and crons that already have
 * enough to do. Metering write failures are logged and swallowed — losing one
 * day of a usage number is better than failing a payment receipt.
 */

'use strict';

const pool = require('../config/database');
const { tenantIdOf } = require('../middleware/scope');

const GB = 1024 * 1024 * 1024; // integer, exact
const MAX_INT = Number.MAX_SAFE_INTEGER;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * The Institute plan (§4.1 anchor), used when the tenants row is missing.
 * Missing is NOT unlimited: a plan-less tenant still gets a meter, and the
 * anchor plan is the number the price book quotes by default. Retention 30 is
 * the value recordingController falls back to for the same reason.
 */
const DEFAULT_LIMITS = Object.freeze({
  tenantId: 1,
  plan: 'institute',
  status: 'active',
  max_students: 500,
  max_branches: 3,
  max_concurrent_rooms: 3,
  max_students_per_room: 150,
  storage_gb: 500,
  replay_retention_days: 30,
  quota_enforced: true,
  quota_grace_until: null,
  defaultsApplied: true,
});

// ── integer helpers ──────────────────────────────────────────────────────────

/** Postgres BIGINT/NUMERIC arrive as strings; widen to an integer, never float-round. */
function toInt(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  if (typeof value === 'bigint') {
    return value > BigInt(MAX_INT) ? MAX_INT : Number(value);
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.trunc(n);
}

const toBytes = (value) => Math.max(0, Math.min(MAX_INT, toInt(value, 0)));
const toCount = (value) => Math.max(0, toInt(value, 0));

/** Byte cap from an integer GB plan column, exact, never a float multiply. */
function storageLimitBytes(limits) {
  const gb = Math.max(0, toInt(limits?.storage_gb, 0));
  if (gb > Math.floor(MAX_INT / GB)) return MAX_INT; // absurd plan value: clamp, don't wrap
  return gb * GB;
}

/** 'YYYY-MM-DD' in the deployment's own calendar (IST for this product). */
function dayString(now = new Date()) {
  const zone = process.env.TZ_NAME || process.env.TZ || 'Asia/Kolkata';
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(now);
  } catch (_) {
    return now.toISOString().slice(0, 10);
  }
}

// ── limits ───────────────────────────────────────────────────────────────────

const LIMIT_SQL = `
  SELECT id, plan, status,
         max_students, max_branches, max_concurrent_rooms, max_students_per_room,
         storage_gb, replay_retention_days,
         quota_enforced, quota_grace_until
    FROM tenants
   WHERE id = $1
`;

/**
 * The same read WITHOUT 014's two columns. On a database where 014 has not been
 * applied yet the full SELECT throws, and throwing on the *plan-limit* read is
 * the worst possible place to discover a missing migration: every storage check
 * would fail closed and recording would stop across the whole fleet. So the
 * narrow query is the fallback, and once it has worked we stop trying the wide
 * one (a per-process flag, not a cache of the limits themselves).
 */
const LIMIT_SQL_MINIMAL = `
  SELECT id, plan, status,
         max_students, max_branches, max_concurrent_rooms, max_students_per_room,
         storage_gb, replay_retention_days
    FROM tenants
   WHERE id = $1
`;

let limitsSqlTier = LIMIT_SQL;

function mapLimitsRow(row, id) {
  return {
    tenantId: id,
    plan: row.plan || DEFAULT_LIMITS.plan,
    status: row.status || DEFAULT_LIMITS.status,
    max_students: toInt(row.max_students, DEFAULT_LIMITS.max_students),
    max_branches: toInt(row.max_branches, DEFAULT_LIMITS.max_branches),
    max_concurrent_rooms: toInt(row.max_concurrent_rooms, DEFAULT_LIMITS.max_concurrent_rooms),
    max_students_per_room: toInt(row.max_students_per_room, DEFAULT_LIMITS.max_students_per_room),
    storage_gb: toInt(row.storage_gb, DEFAULT_LIMITS.storage_gb),
    replay_retention_days: toInt(row.replay_retention_days, DEFAULT_LIMITS.replay_retention_days),
    quota_enforced: row.quota_enforced !== false,
    quota_grace_until: row.quota_grace_until || null,
    defaultsApplied: false,
  };
}

/**
 * The tenant's published plan limits. One indexed single-row read.
 * A missing row or a failed query returns DEFAULT_LIMITS with
 * `defaultsApplied: true`, so callers can log the degradation while still
 * metering the tenant.
 */
async function getLimits(tenantId) {
  const id = toInt(tenantId, 1) || 1;
  try {
    const res = await pool.query(limitsSqlTier, [id]);
    const row = res.rows[0];
    if (!row) {
      console.warn(`[QUOTA] tenants row ${id} is missing — applying Institute-plan defaults`);
      return { ...DEFAULT_LIMITS, tenantId: id };
    }
    return mapLimitsRow(row, id);
  } catch (err) {
    if (limitsSqlTier === LIMIT_SQL) {
      limitsSqlTier = LIMIT_SQL_MINIMAL;
      console.warn(`[QUOTA] plan-limit read failed (${err.message}) — retrying without the 014 columns. If 014_metering.sql has not been applied, quotas will be measured but not grace-controlled.`);
      try {
        const retry = await pool.query(LIMIT_SQL_MINIMAL, [id]);
        if (retry.rows[0]) return mapLimitsRow(retry.rows[0], id);
      } catch (err2) {
        console.error(`[QUOTA] getLimits(${id}) fallback failed: ${err2.message}`);
      }
    } else {
      console.error(`[QUOTA] getLimits(${id}) failed: ${err.message}`);
    }
    return { ...DEFAULT_LIMITS, tenantId: id, readFailed: true };
  }
}

/**
 * Replay window this tenant paid for, in days. Clamped to >= 1 so a zero or a
 * negative column value can never mean "delete everything the moment it lands".
 */
async function retentionDaysFor(tenantId) {
  const limits = await getLimits(tenantId);
  return Math.max(1, toInt(limits.replay_retention_days, DEFAULT_LIMITS.replay_retention_days));
}

/** True when hard refusals are switched on for this tenant right now. */
async function isEnforced(tenantId) {
  const limits = await getLimits(tenantId);
  return enforcementFor(limits);
}

/** Same decision as isEnforced() without a second query when limits are in hand. */
function enforcementFor(limits) {
  if (!limits || limits.quota_enforced === false) return false;
  const grace = limits.quota_grace_until;
  if (grace && new Date(String(grace)).getTime() > Date.now()) return false;
  return true;
}

// ── usage: ledger read ──────────────────────────────────────────────────────

const USAGE_COLUMNS = [
  'bytes_recordings', 'bytes_uploads', 'room_hours', 'room_minutes', 'live_minutes',
  'sessions_started', 'emails_sent', 'whatsapp_sent', 'ai_requests',
  'storage_bytes', 'students', 'branches', 'peak_concurrent_rooms',
  'recordings_new', 'recordings_purged', 'bytes_purged', 'denials',
];

function emptyUsage(tenantId, day) {
  const row = { tenantId: toInt(tenantId, 1) || 1, day, computedAt: null };
  for (const col of USAGE_COLUMNS) row[col] = 0;
  row.lastDenialResource = null;
  row.lastDenialReason = null;
  return row;
}

/** The ledger row for one tenant-day. Never null: absent means all zeroes. */
async function getUsage(tenantId, day = dayString()) {
  const id = toInt(tenantId, 1) || 1;
  const theDay = String(day || dayString()).slice(0, 10);
  const out = emptyUsage(id, theDay);
  try {
    const res = await pool.query(
      `SELECT ${USAGE_COLUMNS.join(', ')},
              last_denial_resource, last_denial_reason, computed_at
         FROM tenant_usage
        WHERE tenant_id = $1 AND day = $2`,
      [id, theDay]
    );
    const row = res.rows[0];
    if (!row) return out;
    for (const col of USAGE_COLUMNS) {
      out[col] = col.endsWith('bytes') || col === 'storage_bytes'
        ? toBytes(row[col])
        : toCount(row[col]);
    }
    out.lastDenialResource = row.last_denial_resource || null;
    out.lastDenialReason = row.last_denial_reason || null;
    out.computedAt = row.computed_at || null;
    return out;
  } catch (err) {
    // 'relation does not exist' means 014 has not been applied to this database.
    console.error(`[QUOTA] getUsage(${id}, ${theDay}) failed: ${err.message}`);
    return { ...out, readFailed: true };
  }
}

// ── usage: ledger writes ────────────────────────────────────────────────────

/** Only these are addable deltas; anything else in a caller's object is ignored. */
const DELTA_COLUMNS = Object.freeze([
  'bytes_recordings', 'bytes_uploads', 'room_hours', 'room_minutes', 'live_minutes',
  'sessions_started', 'emails_sent', 'whatsapp_sent', 'ai_requests',
  'recordings_new', 'recordings_purged', 'bytes_purged',
]);

function cleanDeltas(input) {
  const deltas = {};
  for (const col of DELTA_COLUMNS) {
    if (input && input[col] !== undefined && input[col] !== null) {
      const v = col.includes('bytes') ? toBytes(input[col]) : toCount(input[col]);
      if (v > 0) deltas[col] = v;
    }
  }
  return deltas;
}

/**
 * Add to the tenant's day ledger. One upsert, integer increments only.
 * The tenant row must exist (tenant_usage.tenant_id is a real FK) — an
 * un-migrated row from before 011 would otherwise throw on every insert, so
 * tenant 1 is used as the ON CONFLICT target's fallback.
 * Best-effort by contract: a metering failure NEVER propagates to the caller.
 */
async function recordUsage(tenantId, deltas = {}, opts = {}) {
  const id = toInt(tenantId, 1) || 1;
  const day = String(opts.day || dayString()).slice(0, 10);
  const clean = cleanDeltas(deltas);
  const cols = Object.keys(clean);
  if (!cols.length) return { ok: true, applied: 0, tenantId: id, day };

  const insertCols = ['tenant_id', 'day', ...cols];
  const params = [id, day, ...cols.map((c) => clean[c])];
  const placeholders = insertCols.map((_, i) => `$${i + 1}`);
  // EXCLUDED.<col> is the value that would have been inserted, i.e. the delta.
  const updates = cols.map((c) => `${c} = tenant_usage.${c} + EXCLUDED.${c}`);

  try {
    await pool.query(
      `INSERT INTO tenant_usage (${insertCols.join(', ')})
       VALUES (${placeholders.join(', ')})
       ON CONFLICT (tenant_id, day) DO UPDATE
          SET ${updates.join(', ')}, updated_at = NOW()`,
      params
    );
    return { ok: true, applied: cols.length, tenantId: id, day, deltas: clean };
  } catch (err) {
    console.error(`[QUOTA] recordUsage(${id}, ${day}) failed: ${err.message}`);
    return { ok: false, applied: 0, tenantId: id, day, error: err.message };
  }
}

/**
 * SET the absolute daily counters + gauges for one tenant-day. Written only by
 * the nightly recompute, which derives every number from source rows, so
 * re-running it on the same day is idempotent rather than double-counting.
 * Deltas are intentionally not accepted here: an upsert that both adds and sets
 * is how a ledger loses a day.
 */
async function writeUsageSnapshot(tenantId, day, metrics = {}) {
  const id = toInt(tenantId, 1) || 1;
  const theDay = String(day || dayString()).slice(0, 10);
  const cols = Object.keys(metrics).filter((k) => USAGE_COLUMNS.includes(k));
  if (!cols.length) return { ok: true, written: 0, tenantId: id, day: theDay };

  const values = cols.map((c) => (c.includes('bytes') ? toBytes(metrics[c]) : toCount(metrics[c])));
  const params = [id, theDay, ...values, new Date()];
  const placeholders = params.map((_, i) => `$${i + 1}`);
  const updates = cols.map((c, i) => `${c} = $${i + 3}`);

  try {
    await pool.query(
      `INSERT INTO tenant_usage (tenant_id, day, ${cols.join(', ')}, computed_at)
       VALUES (${placeholders.join(', ')})
       ON CONFLICT (tenant_id, day) DO UPDATE
          SET ${updates.join(', ')}, computed_at = $${params.length}, updated_at = NOW()`,
      params
    );
    return { ok: true, written: cols.length, tenantId: id, day: theDay };
  } catch (err) {
    console.error(`[QUOTA] writeUsageSnapshot(${id}, ${theDay}) failed: ${err.message}`);
    return { ok: false, written: 0, tenantId: id, day: theDay, error: err.message };
  }
}

/**
 * Note that a tenant was refused. Feeds tenant_usage.denials, which is the
 * column that turns "you hit your cap" into an upsell conversation instead of
 * an argument about a log file.
 */
async function recordDenial(tenantId, resource, reason = '') {
  const id = toInt(tenantId, 1) || 1;
  const day = dayString();
  try {
    await pool.query(
      `INSERT INTO tenant_usage (tenant_id, day, denials, last_denial_resource, last_denial_reason, last_denied_at)
       VALUES ($1, $2, 1, $3, $4, NOW())
       ON CONFLICT (tenant_id, day) DO UPDATE
          SET denials = tenant_usage.denials + 1,
              last_denial_resource = EXCLUDED.last_denial_resource,
              last_denial_reason = EXCLUDED.last_denial_reason,
              last_denied_at = NOW(),
              updated_at = NOW()`,
      [id, day, String(resource).slice(0, 40), String(reason).slice(0, 120)]
    );
    return { ok: true };
  } catch (err) {
    console.error(`[QUOTA] recordDenial(${id}, ${resource}) failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

// ── live gauges ──────────────────────────────────────────────────────────────

/**
 * Bytes this tenant's content occupies: recording files + study material files.
 * SUM(COALESCE(file_size,0)) per table then one addition, so a NULL size on a
 * legacy row reads as 0 rather than poisoning the whole total.
 *
 * Returns null when the read FAILED, which is what makes the fail-closed
 * storage check able to tell "0 bytes" apart from "unknown" — a plan-limit
 * refusal must never be based on a number we did not read.
 */
async function storageBytesUsed(tenantId) {
  const id = toInt(tenantId, 1) || 1;
  try {
    const res = await pool.query(
      `SELECT (
         SELECT COALESCE(SUM(COALESCE(file_size, 0)), 0)::BIGINT
           FROM class_recordings WHERE tenant_id = $1
       ) + (
         SELECT COALESCE(SUM(COALESCE(file_size, 0)), 0)::BIGINT
           FROM study_materials WHERE tenant_id = $1
       ) AS bytes`,
      [id]
    );
    return toBytes(res.rows[0]?.bytes);
  } catch (err) {
    console.error(`[QUOTA] storageBytesUsed(${id}) failed: ${err.message}`);
    return null;
  }
}

/** Paid student seats. Demo accounts are not billed, so they are not seats. */
async function countSeats(tenantId) {
  const id = toInt(tenantId, 1) || 1;
  try {
    const res = await pool.query(
      `SELECT COUNT(*)::int AS n
         FROM users
        WHERE tenant_id = $1
          AND role = 'student'
          AND COALESCE(is_active, true) = true
          AND COALESCE(is_demo, false) = false
          AND deleted_at IS NULL`,
      [id]
    );
    return toCount(res.rows[0]?.n);
  } catch (err) {
    console.error(`[QUOTA] countSeats(${id}) failed: ${err.message}`);
    return null;
  }
}

/** Live branches. */
async function countBranches(tenantId) {
  const id = toInt(tenantId, 1) || 1;
  try {
    const res = await pool.query(
      `SELECT COUNT(*)::int AS n FROM branches WHERE tenant_id = $1 AND COALESCE(is_active, true) = true`,
      [id]
    );
    return toCount(res.rows[0]?.n);
  } catch (err) {
    console.error(`[QUOTA] countBranches(${id}) failed: ${err.message}`);
    return null;
  }
}

/**
 * Rooms this tenant is standing right now.
 *
 * Deliberately NOT the authoritative count: mediaAdmission.tenantRoomCensus()
 * counts the media_bookings ledger inside the admission transaction and that is
 * what refuses a class. This reading is the metering/report view (and the one
 * that works on a database where 012 has not been applied), so it is the
 * deliberately weaker of the two and it is fine for it to fail open.
 */
async function countLiveRooms(tenantId) {
  const id = toInt(tenantId, 1) || 1;
  try {
    const res = await pool.query(
      `SELECT COUNT(*)::int AS n
         FROM live_classes
        WHERE tenant_id = $1 AND status = 'live'`,
      [id]
    );
    return toCount(res.rows[0]?.n);
  } catch (err) {
    console.error(`[QUOTA] countLiveRooms(${id}) failed: ${err.message}`);
    return null;
  }
}

/** Tenants the background loops should visit: everything not cancelled. */
async function listActiveTenantIds() {
  try {
    const res = await pool.query(
      `SELECT id FROM tenants
        WHERE status IN ('trial','active','suspended','locked')
        ORDER BY id`
    );
    return res.rows.map((r) => toInt(r.id, 0)).filter(Boolean);
  } catch (err) {
    console.error(`[QUOTA] listActiveTenantIds failed: ${err.message}`);
    return [1];
  }
}

// ── the check ───────────────────────────────────────────────────────────────

/**
 * Resource table. `mode`:
 *   'storage'   -> compare live on-disk bytes + delta against the storage cap,
 *                  and (optionally) add the delta to a daily accrual column
 *   'ledger'    -> compare the tenant-day accumulator + delta against a cap
 *   'gauge'     -> compare a live count + delta
 *   'delta_only'-> the caller's delta IS the usage (room admission size)
 *   'limit_only'-> nothing to compare, just publish the tier value
 * `failOpen` is the degraded-path decision documented at the top of the file.
 * `meter` is the tenant_usage column recordUsage() should add the delta to once
 * the action succeeds, so a caller does the check and the accounting as one
 * pair of calls and never guesses at the column name.
 */
const RESOURCES = Object.freeze({
  storage: {
    mode: 'storage', limit: storageLimitBytes, read: storageBytesUsed,
    failOpen: false, meter: null, unit: 'bytes',
  },
  // Same disk the plain `storage` check measures — these differ only in which
  // daily accrual the successful action is booked to, so the two numbers can be
  // told apart on the invoice later.
  bytes_recordings: {
    mode: 'storage', limit: storageLimitBytes, read: storageBytesUsed,
    failOpen: false, meter: 'bytes_recordings', unit: 'bytes',
  },
  bytes_uploads: {
    mode: 'storage', limit: storageLimitBytes, read: storageBytesUsed,
    failOpen: false, meter: 'bytes_uploads', unit: 'bytes',
  },
  students: {
    mode: 'gauge', column: 'max_students', limit: (l) => toCount(l.max_students),
    read: countSeats, failOpen: false, unit: 'seats',
  },
  branches: {
    mode: 'gauge', column: 'max_branches', limit: (l) => toCount(l.max_branches),
    read: countBranches, failOpen: false, unit: 'branches',
  },
  concurrent_rooms: {
    mode: 'gauge', limit: (l) => toCount(l.max_concurrent_rooms),
    read: countLiveRooms, failOpen: true, unit: 'rooms',
  },
  students_per_room: {
    // No gauge: the caller is admitting N participants and delta IS the usage.
    mode: 'delta_only', limit: (l) => toCount(l.max_students_per_room),
    failOpen: true, unit: 'participants',
  },
  room_hours: {
    mode: 'ledger', column: 'room_hours', limit: null,
    failOpen: true, meter: 'room_hours', unit: 'hours',
  },
  room_minutes: {
    mode: 'ledger', column: 'room_minutes', limit: null,
    failOpen: true, meter: 'room_minutes', unit: 'minutes',
  },
  live_minutes: {
    mode: 'ledger', column: 'live_minutes', limit: null,
    failOpen: true, meter: 'live_minutes', unit: 'minutes',
  },
  emails_sent: {
    mode: 'ledger', column: 'emails_sent', limit: null,
    failOpen: true, meter: 'emails_sent', unit: 'emails',
  },
  whatsapp_sent: {
    mode: 'ledger', column: 'whatsapp_sent', limit: null,
    failOpen: true, meter: 'whatsapp_sent', unit: 'messages',
  },
  ai_requests: {
    mode: 'ledger', column: 'ai_requests', limit: null,
    failOpen: true, meter: 'ai_requests', unit: 'requests',
  },
  replay_retention_days: {
    mode: 'limit_only', limit: (l) => Math.max(1, toCount(l.replay_retention_days)),
    failOpen: true, unit: 'days',
  },
});

/**
 * Per-tenant, per-resource soft caps that are NOT on the tenants row, read from
 * system_settings so an operator can set them without a schema change. 011 made
 * system_settings per-tenant with a tenant-1 global fallback, which is exactly
 * the right place for a number that is ops-tuned rather than price-booked
 * (the price book caps comms with "credits at cost", not with a column).
 *
 * Returns null when no cap is SET and undefined when the read FAILED — the two
 * must not collapse, because "no cap configured" is a pass and "cannot tell"
 * has to follow the resource's fail-open/fail-closed policy like any other
 * measurement.
 */
const COMMS_SETTINGS_KEYS = Object.freeze({
  emails_sent: 'quota_max_emails_per_day',
  whatsapp_sent: 'quota_max_whatsapp_per_day',
  ai_requests: 'quota_max_ai_requests_per_day',
});

async function readCommsCap(tenantId, resource) {
  const key = COMMS_SETTINGS_KEYS[resource];
  if (!key) return null;
  try {
    const res = await pool.query(
      `SELECT value FROM system_settings
        WHERE key = $1 AND tenant_id IN ($2, 1)
        ORDER BY tenant_id DESC LIMIT 1`,
      [key, toInt(tenantId, 1) || 1]
    );
    if (!res.rows.length) return null;
    const n = toInt(res.rows[0].value, -1);
    return n >= 0 ? n : null;
  } catch (err) {
    console.error(`[QUOTA] comms cap '${key}' could not be read: ${err.message}`);
    return undefined;
  }
}

/** { ok:true, ... } — the one shape every accept path returns. */
function accept(extra = {}) {
  return { ok: true, limit: null, used: null, remaining: null, reason: null, ...extra };
}

/**
 * The single enforcement point.
 *
 *   const verdict = await assertWithinQuota(tenantId, 'storage', fileBytes);
 *   if (!verdict.ok) return res.status(402).json({ error: verdict.message, code: verdict.code });
 *
 * Never throws. On a degraded read it returns the resource's documented
 * fail-open/fail-closed decision, flagged `degraded: true` so the caller can
 * tell a real refusal from a plumbing problem.
 */
async function assertWithinQuota(tenantId, resource, delta = 1) {
  const spec = RESOURCES[resource];
  const id = toInt(tenantId, 1) || 1;
  const amount = Math.max(0, toInt(delta, 0));

  if (!spec) {
    // An unknown resource name is a caller bug. It must not silently become a
    // refusal that takes a feature down, and it must not silently pass either —
    // so it passes LOUDLY, and the metering row is skipped.
    console.error(`[QUOTA] assertWithinQuota: unknown resource '${resource}' — allowed, please fix the caller`);
    return accept({ resource, tenantId: id, unknownResource: true });
  }

  const limits = await getLimits(id);
  const limit = spec.limit ? spec.limit(limits) : null;

  if (spec.mode === 'limit_only') {
    return {
      ok: true, resource, tenantId: id, limit, used: null, remaining: null, reason: null,
      failOpen: spec.failOpen, unit: spec.unit,
    };
  }

  // No published cap for this resource (the metered-but-uncapped comms lines)
  // unless an operator has set one in system_settings.
  let effectiveLimit = limit;
  // A 0/negative gauge cap is "not configured", not "nothing allowed": refusing
  // every student because someone left max_students at 0 would be an outage
  // caused by our own column default. Storage is exempt — storage_gb = 0 has to
  // mean 0 bytes, because the disk is genuinely shared.
  if (effectiveLimit !== null && effectiveLimit <= 0 && spec.mode !== 'storage') {
    return accept({ resource, tenantId: id, unit: spec.unit, uncapped: true, reason: 'limit_not_configured' });
  }
  if (effectiveLimit === null) {
    const cap = await readCommsCap(id, resource);
    if (cap === undefined) {
      // The cap itself could not be read: same decision as any other failed
      // measurement rather than a silent pass.
      if (spec.failOpen) {
        console.warn(`[QUOTA] ${resource} cap for tenant ${id} unreadable — ALLOWED (fail-open)`);
        return accept({ resource, tenantId: id, degraded: true, failOpen: true, unit: spec.unit });
      }
      return {
        ok: false, resource, tenantId: id, limit: null, used: null, remaining: null,
        degraded: true, failOpen: false, unit: spec.unit, reason: 'QUOTA_UNAVAILABLE',
        code: 'QUOTA_UNAVAILABLE', message: 'The plan limit could not be verified right now. Please retry in a moment.',
      };
    }
    if (cap === null) {
      return accept({ resource, tenantId: id, unit: spec.unit, uncapped: true });
    }
    // A cap of 0 is honoured literally: 'quota_max_emails_per_day = 0' is the
    // operator's comms kill switch for one tenant, not "unset".
    effectiveLimit = cap;
  }

  if (spec.mode === 'delta_only') {
    const used = amount;
    const over = used > effectiveLimit;
    return {
      ok: !over, resource, tenantId: id, limit: effectiveLimit, used,
      remaining: Math.max(0, effectiveLimit - used),
      unit: spec.unit,
      failOpen: spec.failOpen,
      reason: over ? `OVER_${resource.toUpperCase()}` : null,
      message: over
        ? `This room's plan limit is ${effectiveLimit} ${spec.unit}; ${used} requested.`
        : null,
      code: over ? 'PLAN_LIMIT' : undefined,
    };
  }

  // Read the current usage. A null means the read FAILED — that is the branch
  // that decides fail-open vs fail-closed.
  let used = null;
  let readError = null;
  try {
    if (spec.mode === 'ledger') {
      const usage = await getUsage(id);
      readError = usage.readFailed ? 'ledger_unreadable' : null;
      used = readError ? null : toCount(usage[spec.column]) + amount;
    } else {
      const raw = await spec.read(id);
      readError = raw === null ? 'gauge_unreadable' : null;
      used = readError ? null : toBytes(raw) + amount;
    }
  } catch (err) {
    readError = err.message;
    used = null;
  }

  if (used === null) {
    if (spec.failOpen) {
      console.warn(`[QUOTA] ${resource} for tenant ${id} could not be measured (${readError}) — ALLOWED (fail-open: this path must not block teaching)`);
      return accept({ resource, tenantId: id, limit: effectiveLimit, degraded: true, failOpen: true, unit: spec.unit });
    }
    // Fail closed: we cannot prove there is room, and this action consumes
    // shared disk. Refuse with a retryable, non-committal reason.
    console.error(`[QUOTA] ${resource} for tenant ${id} could not be measured (${readError}) — BLOCKED (fail-closed: disk-consuming action)`);
    return {
      ok: false, resource, tenantId: id, limit: effectiveLimit, used: null, remaining: null,
      degraded: true, failOpen: false, unit: spec.unit,
      reason: 'QUOTA_UNAVAILABLE', code: 'QUOTA_UNAVAILABLE',
      message: 'Storage usage could not be verified right now. Please retry in a moment.',
    };
  }

  // Grace period / kill switch: measure and report, never refuse.
  if (!enforcementFor(limits)) {
    return accept({
      resource, tenantId: id, limit: effectiveLimit, used,
      remaining: Math.max(0, effectiveLimit - used), unit: spec.unit,
      inGrace: true, failOpen: spec.failOpen,
    });
  }

  const over = used > effectiveLimit;
  if (over) {
    const verdict = {
      ok: false, resource, tenantId: id, limit: effectiveLimit, used, remaining: 0,
      unit: spec.unit, failOpen: spec.failOpen,
      reason: `OVER_${spec.column || resource}`.toUpperCase(),
      code: 'PLAN_LIMIT',
      message: buildLimitMessage(resource, spec, limits, effectiveLimit, used),
    };
    await recordDenial(id, resource, verdict.reason);
    return verdict;
  }

  return {
    ok: true, resource, tenantId: id, limit: effectiveLimit, used,
    remaining: Math.max(0, effectiveLimit - used), unit: spec.unit,
    failOpen: spec.failOpen, reason: null,
  };
}

function buildLimitMessage(resource, spec, limits, effectiveLimit, used) {
  if (spec.unit === 'bytes') {
    const limitGb = Math.floor(effectiveLimit / GB);
    const usedGb = Math.floor(used / GB);
    return `Recording storage is at ${usedGb} GB of the ${limitGb} GB plan limit (${limits.plan}). Extra recording storage is ₹99 per 100 GB.`;
  }
  if (resource === 'students') {
    return `This plan includes ${effectiveLimit} active student seats (${limits.plan}). Additional seats are a plan change.`;
  }
  if (resource === 'branches') {
    return `This plan includes ${effectiveLimit} branches (${limits.plan}).`;
  }
  return `${resource} is at ${used} of the ${effectiveLimit} ${spec.unit} allowed by the ${limits.plan} plan.`;
}

/**
 * Convenience for HTTP handlers: resolve the caller's tenant and check in one
 * call. Keeps `tenantIdOf(req.user)` out of every controller, which is where a
 * missed tenancy filter would otherwise reappear.
 */
async function assertRequestWithinQuota(req, resource, delta = 1) {
  return assertWithinQuota(tenantIdOf(req.user), resource, delta);
}

module.exports = {
  DEFAULT_LIMITS,
  RESOURCES,
  GB,
  getLimits,
  retentionDaysFor,
  isEnforced,
  getUsage,
  recordUsage,
  writeUsageSnapshot,
  recordDenial,
  assertWithinQuota,
  assertRequestWithinQuota,
  storageBytesUsed,
  countSeats,
  countBranches,
  countLiveRooms,
  listActiveTenantIds,
  dayString,
  // pure helpers, exported so they are testable without a database
  _internals: {
    toInt, toBytes, toCount, storageLimitBytes, cleanDeltas, enforcementFor,
    buildLimitMessage, dayString, readCommsCap, mapLimitsRow,
    /** Reset the fallback-SQL tier flag (test seam: one process, many fixtures). */
    resetLimitsTier: () => { limitsSqlTier = LIMIT_SQL; },
  },
};
