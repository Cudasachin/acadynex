'use strict';

/**
 * schedulingRules — pure smart-scheduling rules. No database, no imports.
 *
 * The route layer (routes/scheduling.js) fetches candidate rows with SQL and
 * applies these functions in memory, so the overlap / fit / eligibility /
 * timezone decisions are unit-testable without a database (see
 * backend/tests/scheduling.test.cjs).
 *
 * Time is always an instant (epoch ms). Storage stays UTC; display conversion
 * uses Intl/Date only — no new dependencies.
 */

const DEFAULT_TIMEZONE = 'Asia/Kolkata';

/**
 * Epoch milliseconds for any accepted input, or null.
 * Accepts Date, finite number, or a parseable date string.
 */
function toEpochMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isNaN(t) ? null : t;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const t = Date.parse(value.trim());
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/**
 * Half-open overlap: [aStart, aEnd) vs [bStart, bEnd).
 * Back-to-back bookings (one ends exactly when the next starts) do NOT clash.
 */
function intervalsOverlap(aStart, aEnd, bStart, bEnd) {
  const s1 = toEpochMs(aStart);
  const e1 = toEpochMs(aEnd);
  const s2 = toEpochMs(bStart);
  const e2 = toEpochMs(bEnd);
  if (s1 === null || e1 === null || s2 === null || e2 === null) return false;
  if (!(e1 > s1) || !(e2 > s2)) return false;
  return s1 < e2 && s2 < e1;
}

/**
 * Filter `rows` to those overlapping `window` ({ starts_at, ends_at }).
 * Rows may carry an explicit end (endKey) or a duration (durationKey, minutes).
 */
function findOverlaps(window, rows, opts = {}) {
  const {
    startKey = 'starts_at',
    endKey = 'ends_at',
    durationKey = 'duration',
    durationUnitMs = 60000,
  } = opts;
  const ws = toEpochMs(window && window.starts_at);
  const we = toEpochMs(window && window.ends_at);
  if (ws === null || we === null || !(we > ws)) return [];
  return (rows || []).filter((row) => {
    if (!row) return false;
    const s = toEpochMs(row[startKey]);
    if (s === null) return false;
    let e = toEpochMs(row[endKey]);
    if (e === null) {
      const d = Number(row[durationKey]);
      if (!Number.isFinite(d) || d <= 0) return false;
      e = s + d * durationUnitMs;
    }
    return ws < e && s < we;
  });
}

/** A room seats `requiredSeats` when active and capacious (NULL capacity = uncounted hall). */
function roomFits(room, requiredSeats) {
  if (!room || room.active === false) return false;
  const need = Number(requiredSeats) || 0;
  if (need <= 0) return true;
  if (room.capacity === null || room.capacity === undefined) return true;
  return Number(room.capacity) >= need;
}

function capacityRank(room) {
  if (room.capacity === null || room.capacity === undefined) return Number.POSITIVE_INFINITY;
  const n = Number(room.capacity);
  return Number.isFinite(n) ? n : Number.POSITIVE_INFINITY;
}

/**
 * Best-fit free room: the smallest room that seats `requiredSeats`,
 * excluding inactive rooms and `bookedRoomIds`. Ties keep input order.
 */
function bestFitRoom(rooms, requiredSeats, bookedRoomIds = []) {
  const booked = new Set((bookedRoomIds || []).map((id) => Number(id)));
  const need = Number(requiredSeats) || 0;
  const candidates = (rooms || []).filter(
    (room) => room && room.active !== false && !booked.has(Number(room.id)) && roomFits(room, need)
  );
  candidates.sort((a, b) => capacityRank(a) - capacityRank(b));
  return candidates[0] || null;
}

/**
 * Substitute eligibility: drop the absent teacher, anyone already teaching in
 * the window, and deactivated accounts. `onlyCourseIds` narrows to the same
 * subject (this schema has no subject column on users, so the route passes the
 * class's course_id as the subject proxy — see routes/scheduling.js).
 */
function eligibleSubstitutes(teachers, opts = {}) {
  const { absentTeacherId = null, conflictingTeacherIds = [], onlyCourseIds = null } = opts;
  const absent = absentTeacherId === null || absentTeacherId === undefined ? null : Number(absentTeacherId);
  const conflicting = new Set((conflictingTeacherIds || []).map((id) => Number(id)));
  const wanted = Array.isArray(onlyCourseIds) && onlyCourseIds.length
    ? onlyCourseIds.map((id) => Number(id))
    : null;
  return (teachers || []).filter((teacher) => {
    if (!teacher) return false;
    const id = Number(teacher.id);
    if (absent !== null && id === absent) return false;
    if (conflicting.has(id)) return false;
    if (teacher.is_active === false) return false;
    if (wanted) {
      const mine = teacher.course_ids || teacher.courseIds || [];
      if (!mine.some((c) => wanted.includes(Number(c)))) return false;
    }
    return true;
  });
}

/** True when `tz` is an IANA zone the host ICU knows (Intl/Date only). */
function isValidTimeZone(tz) {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * UTC instant -> display string in `timeZone` (Intl only, '' when invalid).
 * Mirrors the frontend timezone.js shape (short weekday, day, month, time).
 */
function formatInZone(value, timeZone) {
  if (!isValidTimeZone(timeZone)) return '';
  const ms = toEpochMs(value);
  if (ms === null) return '';
  try {
    return new Intl.DateTimeFormat('en-IN', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
      timeZone,
    }).format(new Date(ms));
  } catch {
    return '';
  }
}

/**
 * Server-side display conversion: { utc, tz, display } or null.
 * Nothing is stored — the UTC instant stays the source of truth.
 */
function convertToZone(value, timeZone) {
  const ms = toEpochMs(value);
  if (ms === null || !isValidTimeZone(timeZone)) return null;
  const display = formatInZone(ms, timeZone);
  if (!display) return null;
  return { utc: new Date(ms).toISOString(), tz: timeZone, display };
}

module.exports = {
  DEFAULT_TIMEZONE,
  toEpochMs,
  intervalsOverlap,
  findOverlaps,
  roomFits,
  bestFitRoom,
  eligibleSubstitutes,
  isValidTimeZone,
  formatInZone,
  convertToZone,
};
