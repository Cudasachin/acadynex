'use strict';

// Whitelist shared by the API and the tests. Adding a browser signal is a
// deliberate product decision, not an accident of a client string.
const INTEGRITY_EVENT_TYPES = new Set([
  'tab_hidden', 'tab_visible', 'window_blur', 'window_focus',
  'fullscreen_enter', 'fullscreen_exit', 'copy', 'paste', 'offline', 'online',
]);

const MAX_EVENTS_PER_ATTEMPT = 500;
const DEDUPE_WINDOW_SECONDS = 2;

function isValidIntegrityEvent(type) {
  return INTEGRITY_EVENT_TYPES.has(String(type || ''));
}

/** Keep detail small and free of arbitrary nested payloads. */
function sanitizeIntegrityDetail(detail) {
  if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return {};
  const out = {};
  for (const [key, value] of Object.entries(detail).slice(0, 12)) {
    if (!/^[a-z0-9_]{1,40}$/i.test(key)) continue;
    if (value === null || typeof value === 'boolean') out[key] = value;
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'string') out[key] = value.slice(0, 120);
  }
  return out;
}

/**
 * Pure aggregation for the teacher review panel. One row per attempt with
 * counts per signal and the first/last occurrence.
 */
function summarizeIntegrityEvents(events = []) {
  const byAttempt = new Map();
  for (const event of events) {
    const key = event.attempt_id;
    if (!byAttempt.has(key)) {
      byAttempt.set(key, {
        attempt_id: event.attempt_id,
        student_id: event.student_id,
        student_name: event.student_name || null,
        roll_number: event.roll_number || null,
        attempt_number: event.attempt_number || null,
        counts: {},
        total: 0,
        first_at: event.occurred_at || null,
        last_at: event.occurred_at || null,
      });
    }
    const row = byAttempt.get(key);
    row.counts[event.event_type] = (row.counts[event.event_type] || 0) + 1;
    row.total += 1;
    if (event.occurred_at && (!row.first_at || new Date(event.occurred_at) < new Date(row.first_at))) {
      row.first_at = event.occurred_at;
    }
    if (event.occurred_at && (!row.last_at || new Date(event.occurred_at) > new Date(row.last_at))) {
      row.last_at = event.occurred_at;
    }
  }
  return [...byAttempt.values()].sort((a, b) => b.total - a.total);
}

/**
 * Review-priority scoring.
 *
 * This is NOT a cheating verdict and must never be shown to a student as one.
 * A tab switch is not proof of anything; what a teacher needs is a way to rank
 * forty attempts so they review the four that deserve a second look. So the
 * score is a saturating, explainable attention budget:
 *
 *   - each signal type has a weight and a cap, so one repeated signal cannot
 *     swamp the score on its own (twelve tab switches is not twelve times worse
 *     than one, and a copy burst is capped separately from tab switching);
 *   - benign signals (returning to the tab, regaining focus) score zero;
 *   - every point is attributable to a sentence the teacher can read.
 *
 * Weights live here, versioned, so a change is visible in the data rather than
 * quietly re-scoring historical attempts.
 */
const SCORING_VERSION = 1;

const EVENT_WEIGHTS = {
  tab_hidden: { points: 6, cap: 10, label: 'left the exam tab' },
  window_blur: { points: 4, cap: 10, label: 'the exam window lost focus' },
  fullscreen_exit: { points: 5, cap: 6, label: 'left full-screen mode' },
  copy: { points: 6, cap: 8, label: 'copied from the paper' },
  paste: { points: 4, cap: 8, label: 'pasted into an answer' },
  offline: { points: 3, cap: 5, label: 'went offline' },
  tab_visible: { points: 0, cap: 0, label: 'returned to the tab' },
  window_focus: { points: 0, cap: 0, label: 'regained focus' },
  fullscreen_enter: { points: 0, cap: 0, label: 'entered full-screen' },
  online: { points: 0, cap: 0, label: 'came back online' },
};

const BANDS = [
  { key: 'clean', min: 90, label: 'Clean', tone: 'ok' },
  { key: 'watch', min: 70, label: 'Worth a glance', tone: 'info' },
  { key: 'review', min: 40, label: 'Review', tone: 'warn' },
  { key: 'high', min: 0, label: 'Review first', tone: 'bad' },
];

function bandForScore(score) {
  return BANDS.find((band) => score >= band.min) || BANDS[BANDS.length - 1];
}

/**
 * @param {Array<{event_type: string}>} events
 * @returns {{score:number, points:number, band:object, reasons:Array, counts:object, scoring_version:number}}
 */
function computeIntegrityScore(events = []) {
  const counts = {};
  for (const event of events) {
    const type = String(event && event.event_type || '');
    if (!type) continue;
    counts[type] = (counts[type] || 0) + 1;
  }

  let points = 0;
  const reasons = [];
  for (const [type, config] of Object.entries(EVENT_WEIGHTS)) {
    const count = counts[type] || 0;
    if (!count || config.points === 0) continue;
    const counted = Math.min(count, config.cap);
    const earned = counted * config.points;
    points += earned;
    reasons.push({
      event_type: type,
      count,
      counted,
      points: earned,
      capped: count > config.cap,
      text: count + '× ' + config.label + (count > config.cap ? ' (capped)' : ''),
    });
  }

  reasons.sort((a, b) => b.points - a.points);
  const score = Math.max(0, Math.min(100, 100 - points));

  return {
    score,
    points,
    band: bandForScore(score),
    reasons,
    counts,
    scoring_version: SCORING_VERSION,
  };
}

module.exports = {
  INTEGRITY_EVENT_TYPES,
  MAX_EVENTS_PER_ATTEMPT,
  DEDUPE_WINDOW_SECONDS,
  SCORING_VERSION,
  EVENT_WEIGHTS,
  BANDS,
  isValidIntegrityEvent,
  sanitizeIntegrityDetail,
  summarizeIntegrityEvents,
  computeIntegrityScore,
};
