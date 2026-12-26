/**
 * alumniVisaRules.js — ALUMNI + VISA pure rules (NO database access).
 *
 * Deterministic and unit-testable without a DB connection
 * (see backend/tests/alumniVisa.test.cjs). Routes import these; tests
 * require ONLY this file.
 */

'use strict';

const FLAGS = {
  ALUMNI: 'portal.alumni',
  VISA: 'visa.tracking',
};

// ── Mentorship ─────────────────────────────────────────────────────────────

const MENTORSHIP_STATUSES = ['pending', 'accepted', 'declined', 'cancelled'];

const MENTORSHIP_TRANSITIONS = {
  pending: ['accepted', 'declined', 'cancelled'],
  accepted: [],
  declined: [],
  cancelled: [],
};

function canTransitionMentorship(from, to) {
  if (!MENTORSHIP_STATUSES.includes(from) || !MENTORSHIP_STATUSES.includes(to)) return false;
  return (MENTORSHIP_TRANSITIONS[from] || []).includes(to);
}

/**
 * Who may move a mentorship request:
 * - the mentor decides a pending request (accept / decline);
 * - the mentee may cancel their own pending request;
 * - admin/sub_admin may do either (tenancy enforced separately by scope.js).
 */
function canDecideMentorship(viewer, req, to) {
  if (!viewer || !req || !canTransitionMentorship(req.status, to)) return false;
  const role = String(viewer.role || '').toLowerCase();
  if (role === 'admin' || role === 'sub_admin') return true;
  if (String(req.mentor_id) === String(viewer.id) && req.status === 'pending') {
    return to === 'accepted' || to === 'declined';
  }
  if (String(req.mentee_id) === String(viewer.id) && req.status === 'pending') {
    return to === 'cancelled';
  }
  return false;
}

// ── Visa milestones: ordering + progress ───────────────────────────────────

/** Canonical order: sort ASC, NULL sort last, id ASC as tiebreak. */
function sortMilestones(list) {
  const arr = Array.isArray(list) ? [...list] : [];
  arr.sort((a, b) => {
    const sa = a.sort === null || a.sort === undefined ? Number.MAX_SAFE_INTEGER : Number(a.sort);
    const sb = b.sort === null || b.sort === undefined ? Number.MAX_SAFE_INTEGER : Number(b.sort);
    if (sa !== sb) return sa - sb;
    return (Number(a.id) || 0) - (Number(b.id) || 0);
  });
  return arr;
}

/** Progress + the next incomplete milestone (null when all done / empty). */
function milestoneProgress(milestones) {
  const list = Array.isArray(milestones) ? milestones : [];
  const total = list.length;
  const done = list.filter((m) => Boolean(m && m.completed_at)).length;
  const pct = total === 0 ? 0 : Math.round((done / total) * 100);
  const next = sortMilestones(list.filter((m) => m && !m.completed_at))[0] || null;
  return { total, done, pct, next };
}

/**
 * Milestones advance strictly in order: only the next incomplete milestone
 * may be completed, and only the most recently completed one may be reopened.
 * Anything else is a 400, not a silent reorder.
 */
function canAdvanceMilestone(milestones, id, complete) {
  const list = sortMilestones(Array.isArray(milestones) ? milestones : []);
  const target = list.find((m) => String(m.id) === String(id));
  if (!target) return false;
  if (complete) {
    if (target.completed_at) return false; // already done
    const next = list.filter((m) => !m.completed_at)[0];
    return Boolean(next) && String(next.id) === String(id);
  }
  if (!target.completed_at) return false; // already open
  const done = list.filter((m) => m.completed_at);
  return String(done[done.length - 1].id) === String(id);
}

// ── Visa documents: verify transitions ─────────────────────────────────────

const VISA_DOC_STATUSES = ['pending', 'verified', 'rejected'];

const VISA_DOC_TRANSITIONS = {
  pending: ['verified', 'rejected'],
  verified: [],
  rejected: ['pending'],
};

function canTransitionDoc(from, to) {
  if (!VISA_DOC_STATUSES.includes(from) || !VISA_DOC_STATUSES.includes(to)) return false;
  return (VISA_DOC_TRANSITIONS[from] || []).includes(to);
}

/** Only staff may verify/reject; a rejected doc returns to pending on resubmit. */
function canVerifyDoc(viewer, doc, to) {
  if (!viewer || !doc || !canTransitionDoc(doc.status, to)) return false;
  const role = String(viewer.role || '').toLowerCase();
  if (['admin', 'sub_admin', 'teacher', 'channel_partner'].includes(role)) return true;
  // The owning student may resubmit (rejected -> pending); routes check ownership.
  return to === 'pending' && doc.status === 'rejected';
}

module.exports = {
  FLAGS,
  MENTORSHIP_STATUSES,
  MENTORSHIP_TRANSITIONS,
  canTransitionMentorship,
  canDecideMentorship,
  sortMilestones,
  milestoneProgress,
  canAdvanceMilestone,
  VISA_DOC_STATUSES,
  VISA_DOC_TRANSITIONS,
  canTransitionDoc,
  canVerifyDoc,
};
