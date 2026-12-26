/**
 * usageMeter.js — the published usage meter.
 *
 * THE RULE THIS FILE EXISTS TO ENFORCE
 * "Unlimited" is not a number, and a self-hosted product that says "unlimited"
 * while running on one shared VPS is either lying or about to have a bad night.
 * Every meter here is a HARD NUMBER against a published cap, with the plan name
 * attached: `148.6 GB of 500 GB (institute plan)`, `3 of 3 rooms`, `22 days left
 * of your 30-day replay window`. If a resource has no cap on the price book, the
 * meter prints the deployment's published ceiling for that plan anyway and says
 * where it comes from — it never prints the word "unlimited". `lintPublished()`
 * is a runtime assertion of that rule and the test suite pins it.
 *
 * BUILT ON quotaService, NOT BESIDE IT
 * getLimits() is the plan row, getUsage() is the tenant-day ledger, and
 * storageBytesUsed()/countSeats()/countBranches()/countLiveRooms() are the live
 * gauges. Re-implementing any of them here would create a second definition of
 * "what is a seat", and the meter and the enforcement path would start telling
 * the director different stories. So this file reads and formats; it decides
 * nothing about enforcement. Retention comes from the same tenants column the
 * recording purge uses (014 froze it per recording), and AI ceilings are read
 * from 013's ai_budget — the authority for AI spend — never from tenant_usage's
 * rollup.
 *
 * MONEY AND BYTES: paise and whole bytes, both BIGINT-safe. Postgres returns
 * them as strings; toInt() truncates without a float round, same discipline as
 * utils/money.js and quotaService.
 */

'use strict';

const pool = require('../../config/database');
const quota = require('../quotaService');
const { paiseToFixed } = require('../../utils/money');
const { getTenantSetting } = require('../../middleware/scope');

const GB = 1024 * 1024 * 1024;

const int = (value, fallback = 0) => {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(typeof value === 'bigint' ? value : value);
  if (!Number.isFinite(n)) return fallback;
  return Math.trunc(n);
};

/** Bytes -> GB with one decimal, computed by integer division (no float drift). */
function bytesToGb(bytes) {
  const b = Math.max(0, int(bytes, 0));
  const whole = Math.floor(b / GB);
  const tenth = Math.floor(((b - whole * GB) * 10) / GB);
  return Number(`${whole}.${tenth}`);
}

function percentOf(used, cap) {
  const u = Math.max(0, int(used, 0));
  const c = Math.max(0, int(cap, 0));
  if (!c) return null;
  return Math.round((u * 10000) / c) / 100;
}

const BANNED = ['unlimited', 'unlimited usage', 'no limit', 'uncapped', 'infinite', 'no cap'];

/**
 * The honesty check. Returns the offending strings rather than throwing, so a
 * route can refuse to publish a meter line that broke the rule instead of
 * crashing a director's settings page.
 */
function lintPublished(lines = []) {
  const offences = [];
  for (const line of lines) {
    const haystack = `${line.label || ''} ${line.display || ''} ${line.note || ''}`.toLowerCase();
    for (const word of BANNED) {
      if (haystack.includes(word)) offences.push({ key: line.key, word, display: line.display });
    }
  }
  return offences;
}

/**
 * One meter line. `cap` is always a published number, so `display` can only ever
 * be "used of cap unit (plan)" — the shape the sales page promises.
 */
function meterLine({ key, label, used, cap, unit, plan, note, decimals = 1, higherIsBetter = false }) {
  const u = Math.max(0, Number(used) || 0);
  const c = Math.max(0, Number(cap) || 0);
  const ratio = c > 0 ? (u / c) * 100 : null;
  const fmt = (n) => {
    if (!Number.isFinite(n)) return '0';
    return decimals === 0 ? String(Math.trunc(n)) : String(Math.round(n * 10 ** decimals) / 10 ** decimals);
  };
  const state = ratio === null
    ? 'no_published_cap'
    : u > c ? 'over'
      : ratio >= 90 ? 'near_cap'
        : ratio >= 75 ? 'warning' : 'ok';
  return {
    key,
    label,
    used: u,
    cap: c,
    unit,
    percent_used: ratio === null ? null : Math.round(ratio * 100) / 100,
    remaining: c > 0 ? Math.max(0, Math.round((c - u) * 100) / 100) : null,
    state,
    plan: plan || null,
    note: note || null,
    display: c > 0
      ? `${fmt(u)} of ${fmt(c)} ${unit}${plan ? ` (${plan} plan)` : ''}`
      : `${fmt(u)} ${unit} used · published ceiling not set on the ${plan || 'current'} plan — see the price book`,
    higher_is_better: higherIsBetter,
  };
}

/**
 * PURE METER BUILDER — no database. Everything the route publishes goes through
 * here, so a test can hand it fixtures and assert every number.
 *
 * `facts`:
 *   limits  — quotaService.getLimits() shape
 *   usage   — quotaService.getUsage() shape (today's ledger row)
 *   gauges  — { storage_bytes, seats, branches, live_rooms, peak_live_room,
 *               largest_roster, retention_oldest_days, expiring_7_days }
 *   ai      — { month_cost_paise, month_requests, monthly_limit_paise,
 *               per_student_daily_requests, per_staff_daily_requests }
 *   caps    — { emails_sent, whatsapp_sent, ai_requests } from system_settings
 */
function buildMeter({ tenantId = 1, limits, usage, gauges = {}, ai = {}, caps = {}, now } = {}) {
  const plan = limits?.plan || quota.DEFAULT_LIMITS.plan;
  const asOf = now ? new Date(now) : new Date();
  const storageCapGb = Math.max(0, int(limits?.storage_gb, 0));
  const storageBytesCap = storageCapGb * GB;
  const storageBytesUsed = Math.max(0, int(gauges.storage_bytes, 0));

  const meters = [
    meterLine({
      key: 'storage',
      label: 'Recording & material storage',
      used: bytesToGb(storageBytesUsed),
      cap: storageCapGb,
      unit: 'GB',
      plan,
      note: `Exact bytes: ${storageBytesUsed.toLocaleString('en-IN')} of ${storageBytesCap.toLocaleString('en-IN')}. Add-on is ₹99 per extra 100 GB.`,
    }),
    meterLine({
      key: 'students',
      label: 'Active student seats',
      used: int(gauges.seats, 0),
      cap: int(limits?.max_students, 0),
      unit: 'seats',
      decimals: 0,
      plan,
      note: 'Demo accounts are not billed and are not counted as seats.',
    }),
    meterLine({
      key: 'branches',
      label: 'Branches',
      used: int(gauges.branches, 0),
      cap: int(limits?.max_branches, 0),
      unit: 'branches',
      decimals: 0,
      plan,
    }),
    meterLine({
      key: 'concurrent_rooms',
      label: 'Concurrent live rooms',
      used: int(gauges.live_rooms, 0),
      cap: int(limits?.max_concurrent_rooms, 0),
      unit: 'rooms at once',
      decimals: 0,
      plan,
      note: int(usage?.peak_concurrent_rooms, 0) > 0
        ? `Highest simultaneous count recorded: ${int(usage.peak_concurrent_rooms)} on ${usage.day}.`
        : null,
    }),
    meterLine({
      key: 'students_per_room',
      label: 'Students in one room',
      used: Math.max(int(gauges.peak_live_room, 0), int(gauges.largest_roster, 0)),
      cap: int(limits?.max_students_per_room, 0),
      unit: 'students per room',
      decimals: 0,
      plan,
      note: `Busiest room right now: ${int(gauges.peak_live_room, 0)} joined; largest active roster: ${int(gauges.largest_roster, 0)} enrolled.`,
    }),
    meterLine({
      key: 'recording_retention',
      label: 'Replay retention window',
      used: Math.max(0, int(gauges.retention_oldest_days, 0)),
      cap: Math.max(1, int(limits?.replay_retention_days, 0)),
      unit: 'days retained',
      decimals: 0,
      plan,
      note: int(gauges.expiring_7_days, 0) > 0
        ? `${int(gauges.expiring_7_days)} recording(s) reach their expiry inside 7 days. Longer retention is a plan change (14/30/45 days).`
        : 'Nothing expires inside 7 days.',
    }),
    meterLine({
      key: 'ai_budget',
      label: 'AI credit spend (calendar month)',
      used: Number(paiseToFixed(Math.max(0, int(ai.month_cost_paise, 0)))),
      cap: Number(paiseToFixed(Math.max(0, int(ai.monthly_limit_paise, 0)))),
      unit: '₹ spend cap',
      decimals: 2,
      plan,
      note: `${int(ai.month_requests, 0)} AI request(s) this month. Ceiling is ai_budget.monthly_limit_paise — the authority for AI spend, not the usage rollup.`,
    }),
    meterLine({
      key: 'ai_requests_today',
      label: 'AI requests today',
      used: int(usage?.ai_requests, 0),
      cap: int(caps.ai_requests, 0),
      unit: 'requests',
      decimals: 0,
      plan,
      note: `Per-student daily cap ${int(ai.per_student_daily_requests, 0)}, per-staff ${int(ai.per_staff_daily_requests, 0)} (ai_budget).`,
    }),
    meterLine({
      key: 'emails_today',
      label: 'Lifecycle emails today',
      used: int(usage?.emails_sent, 0),
      cap: int(caps.emails_sent, 0),
      unit: 'emails',
      decimals: 0,
      plan,
      note: 'Billed as bulk communication credits at cost. Opted-out recipients are never counted as sends.',
    }),
    meterLine({
      key: 'whatsapp_today',
      label: 'WhatsApp messages today',
      used: int(usage?.whatsapp_sent, 0),
      cap: int(caps.whatsapp_sent, 0),
      unit: 'messages',
      decimals: 0,
      plan,
      note: 'Meta conversation charges pass through at provider rate; Acadynex adds 0 % markup.',
    }),
    meterLine({
      key: 'room_minutes_today',
      label: 'Room-minutes used today',
      used: Math.round((int(usage?.room_hours, 0) * 60 + int(usage?.room_minutes, 0)) * 10) / 10,
      // The published ceiling for this line is physical: the plan's room count ×
      // the minutes in a day. It is a real number, not a made-up soft cap, and it
      // is what "unlimited room-hours" actually means on the institute plan.
      cap: int(limits?.max_concurrent_rooms, 0) * 1440,
      unit: 'room-minutes',
      decimals: 1,
      plan,
      note: `Whole hours ${int(usage?.room_hours, 0)} h + ${int(usage?.room_minutes, 0)} min across ${int(limits?.max_concurrent_rooms, 0)} simultaneous room(s) × 1,440 minutes = ${int(limits?.max_concurrent_rooms, 0) * 1440} room-minutes available per day.`,
    }),
  ];

  const platformCommissionLine = {
    key: 'platform_commission',
    label: 'Platform commission on your fees',
    used: 0,
    cap: 0,
    unit: 'percent of course revenue',
    percent_used: 0,
    remaining: 0,
    state: 'ok',
    plan,
    display: `0.00 % of course revenue · flat ${inrPlan(plan)} per month (${plan} plan)`,
    note: 'The gateway’s own MDR is charged by the gateway and is shown in full on the settlement screen.',
  };

  const lines = [...meters, platformCommissionLine];
  const offences = lintPublished(lines);

  return {
    tenant_id: int(tenantId, 1),
    plan,
    plan_label: planLabel(plan),
    status: limits?.status || 'active',
    as_of: asOf.toISOString(),
    quota_enforced: limits?.quota_enforced !== false,
    enforcement_active: !offences.length && enforcementFrom(limits, asOf),
    grace_until: limits?.quota_grace_until || null,
    defaults_applied: Boolean(limits?.defaultsApplied || limits?.readFailed),
    read_degraded: Boolean(limits?.readFailed || usage?.readFailed),
    meters: lines,
    platform_commission: { percent: 0, basis: 'flat monthly subscription', line: platformCommissionLine.display },
    // Every number on one object, for the pricing page and the trial email.
    hard_numbers: Object.fromEntries(lines.map((l) => [l.key, {
      used: l.used, cap: l.cap, unit: l.unit, percent_used: l.percent_used, state: l.state, display: l.display,
    }])),
    lint_offences: offences,
    published: offences.length === 0,
  };
}

const inrPlan = (plan) => (plan === 'pilot' ? '₹7,500' : plan === 'chain' ? '₹39,000' : '₹15,000');
function planLabel(plan) {
  if (plan === 'pilot') return 'Pilot';
  if (plan === 'chain') return 'Chain';
  return 'Institute';
}

/** Same grace/kill-switch question quotaService answers, without a second query. */
function enforcementFrom(limits, now = new Date()) {
  if (!limits || limits.quota_enforced === false) return false;
  const grace = limits.quota_grace_until;
  if (grace && new Date(String(grace)).getTime() > now.getTime()) return false;
  return true;
}

// ── the reads ────────────────────────────────────────────────────────────────

async function readCommsCaps(tenantId, db) {
  const keys = {
    emails_sent: 'quota_max_emails_per_day',
    whatsapp_sent: 'quota_max_whatsapp_per_day',
    ai_requests: 'quota_max_ai_requests_per_day',
  };
  const caps = {};
  for (const [field, key] of Object.entries(keys)) {
    let value = null;
    try {
      value = await getTenantSettingVia(db, tenantId, key);
    } catch (err) {
      console.warn(`[USAGE-METER] ${key} unreadable (${err.message}) — reporting without a published cap`);
    }
    caps[field] = value === null || value === undefined || String(value).trim() === '' ? 0 : int(value, 0);
  }
  return caps;
}

async function getTenantSettingVia(db, tenantId, key) {
  if (db === pool) return getTenantSetting(tenantId, key, null);
  const res = await db.query(
    `SELECT value FROM system_settings WHERE key = $1 AND (tenant_id = $2 OR tenant_id = 1)
      ORDER BY tenant_id DESC LIMIT 1`,
    [key, int(tenantId, 1) || 1]
  );
  return res.rows.length ? res.rows[0].value : null;
}

/** Live gauges, each independently fault-tolerant: a failed read reports 0. */
async function readGauges(tenantId, db) {
  const id = int(tenantId, 1) || 1;
  const gauges = {
    storage_bytes: 0, seats: 0, branches: 0, live_rooms: 0,
    peak_live_room: 0, largest_roster: 0,
    retention_oldest_days: 0, expiring_7_days: 0,
    read_failures: [],
  };

  const safe = async (label, fn, fallback) => {
    try {
      return await fn();
    } catch (err) {
      gauges.read_failures.push({ gauge: label, error: err.message });
      return fallback;
    }
  };

  gauges.storage_bytes = int(await safe('storage', () => quota.storageBytesUsed(id), 0), 0);
  gauges.seats = int(await safe('seats', () => quota.countSeats(id), 0), 0);
  gauges.branches = int(await safe('branches', () => quota.countBranches(id), 0), 0);
  gauges.live_rooms = int(await safe('live_rooms', () => quota.countLiveRooms(id), 0), 0);

  const roomRes = await safe('peak_live_room', () => db.query(
    `SELECT COALESCE(MAX(c), 0)::int AS peak
       FROM (SELECT COUNT(cp.id)::int AS c
               FROM live_classes lc
               JOIN class_participants cp ON cp.class_id = lc.id
              WHERE lc.tenant_id = $1 AND lc.status = 'live'
              GROUP BY lc.id) q`,
    [id]
  ), null);
  gauges.peak_live_room = int(roomRes?.rows?.[0]?.peak, 0);

  const rosterRes = await safe('largest_roster', () => db.query(
    `SELECT COALESCE(MAX(n), 0)::int AS n
       FROM (SELECT COUNT(*)::int AS n
               FROM batch_students bs
               JOIN batches b ON b.id = bs.batch_id AND b.tenant_id = $1
              WHERE bs.tenant_id = $1 AND bs.status = 'active'
                AND COALESCE(b.is_active, true) = true AND b.deleted_at IS NULL
              GROUP BY bs.batch_id) q`,
    [id]
  ), null);
  gauges.largest_roster = int(rosterRes?.rows?.[0]?.n, 0);

  // Retention: the plan window is the cap; the oldest surviving recording is the
  // number that says whether the tenant is actually getting what they paid for.
  const retentionRes = await safe('retention', () => db.query(
    `SELECT COALESCE(MAX(GREATEST(0, EXTRACT(EPOCH FROM (NOW() - created_at)) / 86400)), 0)::int AS oldest_days,
            COUNT(*) FILTER (WHERE expires_at IS NOT NULL AND expires_at <= NOW() + INTERVAL '7 days')::int AS expiring_7_days,
            COUNT(*)::int AS recordings
       FROM class_recordings
      WHERE tenant_id = $1`,
    [id]
  ), null);
  gauges.retention_oldest_days = int(retentionRes?.rows?.[0]?.oldest_days, 0);
  gauges.expiring_7_days = int(retentionRes?.rows?.[0]?.expiring_7_days, 0);
  gauges.recordings = int(retentionRes?.rows?.[0]?.recordings, 0);

  return gauges;
}

/** AI spend for the calendar month straight from 013's ledger + budget row. */
async function readAi(tenantId, db) {
  const id = int(tenantId, 1) || 1;
  const out = {
    month_cost_paise: 0, month_requests: 0, monthly_limit_paise: 0,
    per_student_daily_requests: 0, per_staff_daily_requests: 0, budget_row_present: false,
  };
  try {
    const spend = await db.query(
      `SELECT COALESCE(SUM(cost_paise), 0)::BIGINT AS cost_paise,
              COALESCE(SUM(requests), 0)::int      AS requests
         FROM ai_usage
        WHERE tenant_id = $1
          AND usage_date >= date_trunc('month', CURRENT_DATE)::date`,
      [id]
    );
    out.month_cost_paise = int(spend.rows[0]?.cost_paise, 0);
    out.month_requests = int(spend.rows[0]?.requests, 0);
  } catch (err) {
    console.warn(`[USAGE-METER] ai_usage unreadable (${err.message}) — reporting zero spend`);
  }
  try {
    const budget = await db.query(
      `SELECT monthly_limit_paise, per_student_daily_requests, per_staff_daily_requests
         FROM ai_budget WHERE tenant_id = $1`,
      [id]
    );
    const row = budget.rows[0];
    if (row) {
      out.budget_row_present = true;
      out.monthly_limit_paise = int(row.monthly_limit_paise, 0);
      out.per_student_daily_requests = int(row.per_student_daily_requests, 0);
      out.per_staff_daily_requests = int(row.per_staff_daily_requests, 0);
    } else {
      // No budget row is not "no budget": aiService creates one on first spend,
      // and the shipped default is ₹5,000/month (013). Publish that number.
      out.monthly_limit_paise = 500000;
      out.per_student_daily_requests = 20;
      out.per_staff_daily_requests = 200;
    }
  } catch (err) {
    console.warn(`[USAGE-METER] ai_budget unreadable (${err.message}) — publishing the shipped default ceiling`);
    out.monthly_limit_paise = 500000;
  }
  return out;
}

/**
 * The meter for one tenant. `client` honoured for tests and for callers already
 * inside a transaction.
 */
async function getUsageMeter({ tenantId, client, day } = {}) {
  const db = client || pool;
  const id = int(tenantId, 1) || 1;
  const [limits, usage, gauges, ai, caps] = await Promise.all([
    quota.getLimits(id),
    quota.getUsage(id, day || quota.dayString()),
    readGauges(id, db),
    readAi(id, db),
    readCommsCaps(id, db),
  ]);
  const meter = buildMeter({ tenantId: id, limits, usage, gauges, ai, caps });
  meter.usage_day = usage.day;
  meter.gauge_read_failures = gauges.read_failures;
  if (gauges.read_failures.length) {
    meter.read_degraded = true;
    meter.warnings = gauges.read_failures.map((f) => `${f.gauge} could not be measured (${f.error}); it is published as 0 and must not be quoted to the tenant as a limit breach.`);
  }
  return meter;
}

module.exports = {
  GB,
  bytesToGb,
  percentOf,
  meterLine,
  buildMeter,
  lintPublished,
  planLabel,
  enforcementFrom,
  getUsageMeter,
  readGauges,
  readAi,
  readCommsCaps,
};
