/**
 * preferences.js — consent policy for outbound channels.
 *
 * Two halves:
 *   1. Pure category policy (no DB) — which categories a user may switch off.
 *   2. DB accessors over communication_preferences (migration 010).
 *
 * DPDP Act 2023 duties start 13 Nov 2026, so the default for anything that is
 * not strictly transactional is OFF: no consent row means no marketing-shaped
 * mail. Transactional and security categories can never be switched off — the
 * DB CHECK in 010_email_comms.sql enforces the same rule from the other side.
 */

'use strict';

const crypto = require('crypto');
const pool = require('../config/database');

// CATEGORIES is the ordered list of keys (route/UI iteration order); CATEGORY_MAP
// holds the policy for each. Two shapes on purpose, so a route can loop the list
// and still ask the map for the rule.
const CATEGORY_MAP = {
  transactional: {
    label: 'Account access and money',
    description: 'Trial credentials, enrollment confirmations and GST receipts.',
    blockable: false,
    default: true,
  },
  security: {
    label: 'Security alerts',
    description: 'New-device sign-in attempts and device-lock changes.',
    blockable: false,
    default: true,
  },
  fee: {
    label: 'Fee reminders',
    description: 'Upcoming and overdue installment reminders.',
    blockable: true,
    // Service message about a fee plan the student signed up for: on by default,
    // switchable off. Matches the `map[category] !== false` read in /api/comms,
    // so the screen never shows "on" for mail the queue would suppress.
    default: true,
  },
  academic: {
    label: 'Classes and results',
    description: 'Class scheduled / changed, and published test results.',
    blockable: true,
    default: true,
  },
  announcement: {
    label: 'Announcements',
    description: 'Notices from the institute to your batch.',
    blockable: true,
    default: true,
  },
  engagement: {
    label: 'Trial feedback and follow-up',
    description: 'Feedback requests and enrollment follow-up.',
    blockable: true,
    // The only marketing-shaped mail in the set, so it is the only one that is
    // off until the student actively switches it on.
    default: false,
  },
};

const CATEGORIES = Object.keys(CATEGORY_MAP);

const CHANNELS = ['email', 'whatsapp', 'push'];

// Every value the DB CHECK on consent_source accepts. Written from the mail
// preference page, the in-app comms screen, the one-click unsubscribe, signup and
// admin imports.
const CONSENT_SOURCES = [
  'signup_form',
  'enrollment_form',
  'admin_import',
  'preference_screen',
  'unsubscribe_link',
  'user_ui',
  'one_click_unsubscribe',
  'system_default',
];

function categoryInfo(category) {
  return CATEGORY_MAP[category] || null;
}

function isBlockable(category) {
  const info = CATEGORY_MAP[category];
  // An unknown category fails closed (treated as blockable) rather than
  // defaulting a new template to "always send".
  return info ? info.blockable : true;
}

/** Consent state when the user has no row yet (mirrors the /api/comms read). */
function defaultEnabled(category) {
  const info = CATEGORY_MAP[category];
  return info ? info.default !== false : false;
}

/**
 * The single suppression decision point. `prefMap` is { category: enabled }.
 */
function emailAllowedFor(category, prefMap) {
  if (!isBlockable(category)) return true;
  const value = prefMap && Object.prototype.hasOwnProperty.call(prefMap, category)
    ? prefMap[category]
    : undefined;
  return value === undefined ? defaultEnabled(category) : Boolean(value);
}

function blockableCategories() {
  return CATEGORIES.filter((c) => CATEGORY_MAP[c].blockable);
}

/** Rows -> { category: enabled } map (pure, so the worker can reuse it). */
function preferenceMapFromRows(rows) {
  const map = {};
  for (const r of rows || []) map[r.category] = !!r.enabled;
  return map;
}

async function getPreferenceMap(userId, channel = 'email') {
  if (!userId) return {};
  try {
    const res = await pool.query(
      `SELECT category, enabled FROM communication_preferences
        WHERE user_id = $1 AND channel = $2`,
      [userId, channel]
    );
    return preferenceMapFromRows(res.rows);
  } catch (err) {
    console.error('[EMAIL-PREF] Preference lookup failed, falling back to category defaults:', err.message);
    return {};
  }
}

/**
 * UPSERT one preference. Disabling a non-blockable category is refused here and
 * by the CHECK constraint, so neither an admin UI bug nor a crafted unsubscribe
 * request can silence receipts or security alerts.
 *
 * Accepts either an options object or positional
 * (userId, channel, category, enabled, consentSource) — the in-app comms routes
 * call it positionally, the mail layer calls it with an object.
 */
async function setPreference(a, channel = 'email', category, enabled, consentSource = 'preference_screen') {
  const args = (a && typeof a === 'object')
    ? { userId: a.userId, channel: a.channel || 'email', category: a.category, enabled: a.enabled, consentSource: a.consentSource || 'preference_screen' }
    : { userId: a, channel, category, enabled, consentSource };
  const { userId, category: cat, consentSource: source } = args;
  const want = !!args.enabled;

  if (!userId) return { ok: false, error: 'user_id required' };
  if (!CATEGORY_MAP[cat]) return { ok: false, error: `Unknown category: ${cat}` };
  if (!CHANNELS.includes(args.channel)) return { ok: false, error: `Unknown channel: ${args.channel}` };
  if (!CONSENT_SOURCES.includes(source)) return { ok: false, error: `Unknown consent_source: ${source}` };

  if (!want && !isBlockable(cat)) {
    return { ok: false, error: `Category '${cat}' cannot be disabled`, code: 'NOT_BLOCKABLE' };
  }

  try {
    const res = await pool.query(
      `INSERT INTO communication_preferences
         (user_id, channel, category, enabled, consent_source, consented_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
       ON CONFLICT (user_id, channel, category) DO UPDATE
          SET enabled = EXCLUDED.enabled,
              consent_source = EXCLUDED.consent_source,
              consented_at = NOW(),
              updated_at = NOW()
       RETURNING *`,
      [userId, args.channel, cat, want, source]
    );
    return { ok: true, preference: res.rows[0] };
  } catch (err) {
    console.error('[EMAIL-PREF] Preference write failed:', err.message);
    return { ok: false, error: err.message };
  }
}

/**
 * Stateless unsubscribe token: `<userId>.<hmac(userId)>` under JWT_SECRET. Not a
 * stored secret on purpose — a mail that sits in an inbox for months must still
 * work — and the payload is only the user id, which is not sensitive on its own.
 * The HMAC is what stops anyone from walking the id space.
 */
const TOKEN_VERSION = 'v1';

function signUserId(userId, secret) {
  return crypto
    .createHmac('sha256', secret)
    .update(`${TOKEN_VERSION}:${userId}`)
    .digest('base64url')
    .slice(0, 32);
}

function unsubscribeToken(userId) {
  const secret = (process.env.JWT_SECRET || '').trim();
  const id = Number(userId);
  if (!secret || !Number.isInteger(id) || id <= 0) return null;
  return `${TOKEN_VERSION}.${id}.${signUserId(id, secret)}`;
}

function verifyUnsubscribeToken(token) {
  const secret = (process.env.JWT_SECRET || '').trim();
  if (!secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== TOKEN_VERSION) return null;
  const id = Number(parts[1]);
  if (!Number.isInteger(id) || id <= 0) return null;
  const expected = signUserId(id, secret);
  const given = parts[2];
  if (given.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given))) return null;
  return id;
}

module.exports = {
  CATEGORIES,
  CATEGORY_MAP,
  CONSENT_SOURCES,
  CHANNELS,
  categoryInfo,
  isBlockable,
  defaultEnabled,
  emailAllowedFor,
  blockableCategories,
  getPreferenceMap,
  setPreference,
  unsubscribeToken,
  verifyUnsubscribeToken,
};
