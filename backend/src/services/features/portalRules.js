/**
 * portalRules.js — PORTALS slice pure rules (NO database access).
 *
 * Everything here is deterministic and unit-testable without a DB connection
 * (see backend/tests/portals.test.cjs). Routes import these; tests require
 * ONLY this file.
 */

'use strict';

const FLAG_KEYS = {
  PARENT: 'portal.parent',
  ALUMNI: 'portal.alumni',
  VISA: 'visa.tracking',
};

const STAFF_ROLES = ['admin', 'sub_admin', 'teacher', 'channel_partner'];

/** system_settings values are TEXT; 'true'/'1'/'yes'/'on' count as enabled. */
function isFlagEnabled(raw, defaultOn = true) {
  if (raw === null || raw === undefined || raw === '') return defaultOn;
  if (typeof raw === 'boolean') return raw;
  return ['true', '1', 'yes', 'on'].includes(String(raw).trim().toLowerCase());
}

function isStaff(user) {
  return Boolean(user && STAFF_ROLES.includes(String(user.role || '').toLowerCase()));
}

function isPrivileged(user) {
  const r = String(user?.role || '').toLowerCase();
  return r === 'admin' || r === 'sub_admin';
}

// ── Parent ↔ child access ──────────────────────────────────────────────────
// link: a parent_student_links row ({ parent_id, permissions }) or null.

const LINK_AREAS = ['attendance', 'grades', 'fees', 'classes', 'messages'];

function hasLinkPermission(link, area) {
  if (!link || !LINK_AREAS.includes(area)) return false;
  const perms = link.permissions;
  if (perms === null || perms === undefined) return true; // legacy row: full access
  if (typeof perms === 'string') {
    try {
      return hasLinkPermission({ ...link, permissions: JSON.parse(perms) }, area);
    } catch (_) {
      return false;
    }
  }
  if (typeof perms !== 'object') return false;
  if (perms.all === true) return true;
  return perms[area] !== false; // missing key = allowed; explicit false = denied
}

/**
 * May `viewer` read `studentId`'s record through area `area`?
 * - admin/sub_admin: yes (tenancy is enforced separately by scope.js).
 * - parent: only with a link row, and only where the link permits.
 * - student: only their own record (used by shared progress endpoints).
 */
function canViewChild(viewer, studentId, link, area) {
  if (!viewer || !studentId) return { ok: false, reason: 'missing viewer or student' };
  if (isPrivileged(viewer)) return { ok: true };
  if (String(viewer.role).toLowerCase() === 'parent') {
    if (!link || String(link.parent_id) !== String(viewer.id)) {
      return { ok: false, reason: 'no link to this student' };
    }
    if (area && !hasLinkPermission(link, area)) {
      return { ok: false, reason: `link does not permit ${area}` };
    }
    return { ok: true };
  }
  if (String(viewer.id) === String(studentId)) return { ok: true };
  return { ok: false, reason: 'not permitted' };
}

// ── Fee approvals ──────────────────────────────────────────────────────────

const FEE_APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired', 'cancelled'];

const FEE_APPROVAL_TRANSITIONS = {
  pending: ['approved', 'rejected', 'expired', 'cancelled'],
  approved: [],
  rejected: [],
  expired: [],
  cancelled: [],
};

function canTransitionFeeApproval(from, to) {
  if (!FEE_APPROVAL_STATUSES.includes(from) || !FEE_APPROVAL_STATUSES.includes(to)) return false;
  return (FEE_APPROVAL_TRANSITIONS[from] || []).includes(to);
}

/** Who may move a fee approval: staff decide pending ones; a parent may cancel their own pending one. */
function canDecideFeeApproval(viewer, approval, to) {
  if (!viewer || !approval || !canTransitionFeeApproval(approval.status, to)) return false;
  if (isPrivileged(viewer)) return true;
  return (
    String(viewer.role).toLowerCase() === 'parent' &&
    String(approval.parent_id) === String(viewer.id) &&
    approval.status === 'pending' &&
    to === 'cancelled'
  );
}

/** Decimal-safe parse of a major-unit amount string into integer minor units. */
function parseAmountToMinor(value) {
  if (value === null || value === undefined || value === '') return null;
  const s = String(value).trim().replace(/,/g, '');
  const m = s.match(/^(-?\d+)(?:\.(\d{0,3}))?$/);
  if (!m) return null;
  const sign = m[1].startsWith('-') ? -1 : 1;
  const intPart = Math.abs(parseInt(m[1], 10));
  const dec = ((m[2] || '') + '000').slice(0, 3);
  let minor = intPart * 100 + (dec.charCodeAt(0) - 48) * 10 + (dec.charCodeAt(1) - 48);
  if (dec.charCodeAt(2) - 48 >= 5) minor += 1;
  const out = sign * minor;
  return Number.isSafeInteger(out) && out > 0 ? out : null;
}

function isValidCurrency(code) {
  return typeof code === 'string' && /^[A-Z]{3}$/.test(code.trim().toUpperCase());
}

// ── Mentorship ─────────────────────────────────────────────────────────────

const MENTORSHIP_TRANSITIONS = {
  pending: ['accepted', 'declined', 'cancelled'],
  accepted: [],
  declined: [],
  cancelled: [],
};

function canTransitionMentorship(from, to) {
  return Boolean((MENTORSHIP_TRANSITIONS[from] || []).includes(to));
}

// ── Visa ───────────────────────────────────────────────────────────────────

const VISA_STATUSES = ['open', 'in_progress', 'submitted', 'approved', 'rejected', 'cancelled'];
const VISA_TRANSITIONS = {
  open: ['in_progress', 'cancelled'],
  in_progress: ['submitted', 'cancelled', 'open'],
  submitted: ['approved', 'rejected', 'in_progress'],
  approved: [],
  rejected: ['in_progress'],
  cancelled: [],
};

function canTransitionVisa(from, to) {
  if (!VISA_STATUSES.includes(from) || !VISA_STATUSES.includes(to)) return false;
  return (VISA_TRANSITIONS[from] || []).includes(to);
}

const VISA_DOC_TRANSITIONS = {
  pending: ['verified', 'rejected'],
  verified: [],
  rejected: ['pending'],
};

function canTransitionVisaDoc(from, to) {
  return Boolean((VISA_DOC_TRANSITIONS[from] || []).includes(to));
}

/** Milestone progress + the next incomplete milestone (by sort, then id). */
function visaProgress(milestones = []) {
  const list = Array.isArray(milestones) ? milestones : [];
  const done = list.filter((m) => Boolean(m.completed_at)).length;
  const total = list.length;
  const pct = total === 0 ? 0 : Math.round((done / total) * 100);
  const next =
    list
      .filter((m) => !m.completed_at)
      .sort((a, b) => (Number(a.sort) || 0) - (Number(b.sort) || 0) || (Number(a.id) || 0) - (Number(b.id) || 0))[0] ||
    null;
  return { total, done, pct, next };
}

// ── Messaging ──────────────────────────────────────────────────────────────

function sanitizeMessageBody(body, max = 2000) {
  if (typeof body !== 'string') return { ok: false, error: 'Message body is required' };
  const trimmed = body.trim().replace(/\s+/g, ' ');
  if (!trimmed) return { ok: false, error: 'Message body is required' };
  if (trimmed.length > max) return { ok: false, error: `Message is too long (max ${max} characters)` };
  return { ok: true, body: trimmed };
}

// ── Progress maths (shared by parent + counselor views) ────────────────────

function attendancePct(present, total) {
  const p = Number(present) || 0;
  const t = Number(total) || 0;
  if (t <= 0 || p < 0) return 0;
  return Math.min(100, Math.round((Math.min(p, t) / t) * 100));
}

function gradeBand(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return 'N/A';
  if (n >= 90) return 'A+';
  if (n >= 75) return 'A';
  if (n >= 60) return 'B';
  if (n >= 40) return 'C';
  return 'D';
}

module.exports = {
  FLAG_KEYS,
  STAFF_ROLES,
  LINK_AREAS,
  isFlagEnabled,
  isStaff,
  isPrivileged,
  hasLinkPermission,
  canViewChild,
  FEE_APPROVAL_STATUSES,
  FEE_APPROVAL_TRANSITIONS,
  canTransitionFeeApproval,
  canDecideFeeApproval,
  parseAmountToMinor,
  isValidCurrency,
  MENTORSHIP_TRANSITIONS,
  canTransitionMentorship,
  VISA_STATUSES,
  VISA_TRANSITIONS,
  canTransitionVisa,
  VISA_DOC_TRANSITIONS,
  canTransitionVisaDoc,
  visaProgress,
  sanitizeMessageBody,
  attendancePct,
  gradeBand,
};
