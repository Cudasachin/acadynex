/**
 * timezone.js — IST-anchored time handling for a backend that stores UTC.
 *
 * ARCHITECTURE (unchanged, and the reason this file exists)
 * ---------------------------------------------------------------------------
 *   - PostgreSQL stores instants; the pool runs `SET timezone = 'UTC'`
 *     (src/config/database.js), so every TIMESTAMPTZ value comes back as a JS
 *     Date whose EPOCH is the truth.
 *   - India has had no DST since 1962, so IST is a fixed +05:30. That makes the
 *     conversion pure arithmetic — no tz database, no host calendar.
 *   - Conversion to IST happens at the display layer only. Never add 5:30 to a
 *     timestamp that came from the DB.
 *
 * THE P1 DEFECT THIS FILE FIXES
 * ---------------------------------------------------------------------------
 * A naive string — "2026-04-22T18:09", which is exactly what an HTML
 * `datetime-local` input sends, and also how a `TIMESTAMP WITHOUT TIME ZONE`
 * column reads — has no zone, so `new Date(s)` resolves it against THE HOST CLOCK.
 * The old implementation did that in `toISTString`, `formatIST`, `isUpcoming` and
 * `isPast`, which is only ever correct while the server runs with TZ=UTC. Measured
 * on this box (TZ=Pacific/Kiritimati):
 *
 *   new Date('2026-04-22T18:09').toISOString()  ->  2026-04-22T04:09:00.000Z
 *   the same string on a TZ=UTC host            ->  2026-04-22T18:09:00.000Z
 *
 * 14 hours apart. Every class shown as "already started", every auto-expire
 * decision, every IST label in a notification email would silently depend on
 * where the VPS happens to be. Docker/PM2 hosts in Asia/Kolkata are the normal
 * case, not the exception.
 *
 * THE RULE THIS FILE APPLIES (explicit, not guessed)
 * ---------------------------------------------------------------------------
 *   naive + scheduling input      -> IST     (fromISTString / toUTCFromIST)
 *   naive + storage/display value -> UTC     (parseInstant default, matching the
 *                                              `SET timezone='UTC'` contract)
 *   any explicit offset or Z      -> trusted, never re-interpreted
 *
 * Callers pick the naive policy with the function NAME, because a silently
 * guessed policy is the bug being removed. See AUDIT NOTE at the bottom of this
 * file for the mixed TIMESTAMP/TIMESTAMPTZ columns this exposes in the schema —
 * that is reported, not papered over.
 *
 * Nothing here reads `process.env.TZ`, `new Date().getTimezoneOffset()` or any
 * locale-dependent format except `formatIST`, whose Intl call pins
 * `timeZone: 'Asia/Kolkata'` explicitly (verified host-independent: identical
 * output under TZ=America/New_York, Asia/Kolkata and Pacific/Kiritimati).
 */

'use strict';

/** IST is a fixed +05:30 — the only "zone database" entry this file needs. */
const IST_OFFSET_MS = 330 * 60 * 1000;
const IST_OFFSET_LABEL = '+05:30';

/** How a string with no zone information should be read. */
const NAIVE_IST = 'ist';
const NAIVE_UTC = 'utc';

const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
  'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-04-22", "2026-04-22T18:09", "2026-04-22 18:09:30", "2026-04-22T18:09:30.123" */
const NAIVE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?)?$/;
/** Trailing Z or a ±HH:mm / ±HHmm offset. */
const EXPLICIT_ZONE_RE = /(?:z|Z|[+-]\d{2}:?\d{2})$/;

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Days since the Unix epoch for a proleptic-Gregorian civil date
 * (Howard Hinnant's `days_from_civil`). Implemented as integer arithmetic so
 * the conversion cannot depend on the host calendar, leap seconds, or ICU data.
 */
function daysFromCivil(year, month, day) {
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  // `yoe` must come from the MARCH-adjusted year `y`, not the calendar `year`:
  // with `year` here, January and February dates land one day per century off.
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function isPlausible(parts) {
  const { month, day, hour, minute, second } = parts;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > 31) return false;
  if (hour > 23 || minute > 59 || second > 60) return false;
  return true;
}

/** True when the string carries its own UTC offset (or a literal Z). */
function hasExplicitZone(value) {
  return EXPLICIT_ZONE_RE.test(String(value).trim());
}

/**
 * Parse any accepted input into { epochMs, naive, hadZone } — or null.
 *
 * @param {Date|string|number|null|undefined} value
 * @param {'ist'|'utc'} [naiveAs] how to read a value with no zone (default UTC:
 *        the `SET timezone='UTC'` contract; scheduling input must pass 'ist')
 */
function readInstant(value, naiveAs = NAIVE_UTC) {
  if (value === null || value === undefined || value === '') return null;

  if (value instanceof Date) {
    // A Date object has already been produced by something else (node-postgres,
    // the caller's own code). Its epoch is what it is; re-anchoring it here would
    // be inventing information. Values this file produces are always epochs.
    const t = value.getTime();
    return Number.isNaN(t) ? null : { epochMs: t, naive: false, hadZone: false };
  }

  if (typeof value === 'number') {
    return Number.isFinite(value) ? { epochMs: value, naive: false, hadZone: false } : null;
  }

  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s) return null;

  if (hasExplicitZone(s)) {
    // Trust the caller's zone. `new Date` is exact for an ISO-8601 string that
    // states its offset, so no host clock is involved.
    const t = Date.parse(s);
    return Number.isNaN(t) ? null : { epochMs: t, naive: false, hadZone: true };
  }

  const m = NAIVE_RE.exec(s);
  if (m) {
    const parts = {
      year: Number(m[1]),
      month: Number(m[2]),
      day: Number(m[3]),
      hour: Number(m[4] || 0),
      minute: Number(m[5] || 0),
      second: Number(m[6] || 0),
      ms: Number((m[7] || '0').padEnd(3, '0')),
    };
    if (!isPlausible(parts)) return null;
    const offset = naiveAs === NAIVE_IST ? IST_OFFSET_MS : 0;
    const epochMs = daysFromCivil(parts.year, parts.month, parts.day) * 86400000
      + parts.hour * 3600000
      + parts.minute * 60000
      + parts.second * 1000
      + parts.ms
      - offset;
    return { epochMs, naive: true, hadZone: false };
  }

  // Anything else ("Wed Apr 22 2026", '18:09', garbage): fall back to the engine,
  // which is at least consistent for the strings that survive it.
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : { epochMs: t, naive: true, hadZone: false };
}

/**
 * Epoch milliseconds for any accepted input, or null.
 * Naive strings read as UTC (the storage contract). Pass 'ist' for scheduling
 * input — or use fromISTString(), which is the same call with the policy in its
 * name.
 */
function parseInstant(value, naiveAs = NAIVE_UTC) {
  const read = readInstant(value, naiveAs);
  return read ? read.epochMs : null;
}

/** IST wall-clock parts for an input, derived by pure integer arithmetic. */
function toISTParts(value, naiveAs = NAIVE_UTC) {
  const epochMs = parseInstant(value, naiveAs);
  if (epochMs === null) return null;
  const shifted = new Date(epochMs + IST_OFFSET_MS);
  return {
    epochMs,
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    hour: shifted.getUTCHours(),
    minute: shifted.getUTCMinutes(),
    second: shifted.getUTCSeconds(),
    ms: shifted.getUTCMilliseconds(),
    weekday: WEEKDAY_SHORT[shifted.getUTCDay()],
    monthShort: MONTH_SHORT[shifted.getUTCMonth()],
  };
}

/**
 * UTC instant -> "YYYY-MM-DDTHH:mm" wall clock in IST.
 * Used to pre-fill a `datetime-local` input: the teacher sees IST, and
 * fromISTString()/toUTCFromIST() put it back on the UTC timeline when saving.
 *
 * Replaces `toLocaleString('sv-SE', …).slice(0,16)`, which produced the same
 * string but only because a Swedish locale happens to format ISO-ish; the
 * digits now come from arithmetic, so no ICU table is in the path.
 *
 * @param {Date|string|number} date
 * @returns {string} '' when the input is not a time
 */
function toISTString(date) {
  const p = toISTParts(date);
  if (!p) return '';
  return `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`;
}

/**
 * Naive IST datetime string -> UTC Date.
 * "2026-04-22T18:09" from a `datetime-local` input is IST by contract, so the
 * offset is applied explicitly. Parsing it as server-local time — what the old
 * callers did — is only correct while the host runs TZ=UTC.
 *
 * @param {string} istString
 * @returns {Date|null}
 */
function fromISTString(istString) {
  if (!istString) return null;
  const epochMs = parseInstant(istString, NAIVE_IST);
  if (epochMs === null) return null;
  return new Date(epochMs);
}

/**
 * The controller-side twin of fromISTString: same IST assumption, ISO string out,
 * because liveClassController/demoRequestController insert ISO strings.
 *
 * Two hand-rolled copies of this rule existed (liveClassController.js:11-24 and
 * demoRequestController.js:7) — which is how the naive-string bug survived: each
 * copy fixed the problem for its own file only. They can now both delete their
 * local helper and call this one; that removal is the controller owner's change,
 * not mine, and this export exists so it is a one-line edit.
 *
 * @param {string} dateStr
 * @returns {string|null} ISO-8601 UTC, or null when unparseable
 */
function toUTCFromIST(dateStr) {
  if (!dateStr) return null;
  const explicit = typeof dateStr === 'string' && hasExplicitZone(dateStr.trim());
  const epochMs = parseInstant(dateStr, explicit ? NAIVE_UTC : NAIVE_IST);
  if (epochMs === null) return null;
  return new Date(epochMs).toISOString();
}

/**
 * UTC timestamp -> human-readable IST, e.g. "Wed, 22 Apr, 2026, 06:09 pm".
 *
 * The format string is deliberately unchanged: it goes into API payloads
 * (`scheduled_at_ist`), notification copy and screen text, and a display format
 * change is not a security fix. Intl is safe HERE because `timeZone` is pinned
 * to Asia/Kolkata rather than inherited from the host.
 *
 * What did change: a naive string input is now read as UTC (storage contract)
 * instead of as the host's local time.
 *
 * @param {Date|string|number} date
 * @returns {string}
 */
function formatIST(date) {
  const epochMs = parseInstant(date);
  if (epochMs === null) return '';
  return new Date(epochMs).toLocaleString('en-IN', {
    weekday: 'short',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZone: 'Asia/Kolkata',
  });
}

/**
 * Same instant, IST 24-hour wall clock, arithmetic only:
 * "Wed, 22 Apr 2026 18:09". Used by logs and by anything that must not depend on
 * locale data (formatIST's 12-hour 'pm' is a locale output).
 */
function formatIST24(date) {
  const p = toISTParts(date);
  if (!p) return '';
  return `${p.weekday}, ${pad2(p.day)} ${p.monthShort} ${p.year} ${pad2(p.hour)}:${pad2(p.minute)}`;
}

/**
 * Is the class still in the future? Both sides are instants — no offset math.
 * @param {Date|string|number} scheduledAt
 */
function isUpcoming(scheduledAt) {
  const epochMs = parseInstant(scheduledAt);
  if (epochMs === null) return false;
  return epochMs > Date.now();
}

/**
 * Has the class finished (scheduled start + duration in the past)?
 * `duration` is accepted as number or numeric string: a DECIMAL/NUMERIC column
 * comes back from node-postgres as a STRING, and the old
 * `scheduled.getTime() + duration * 60 * 1000` only survived that because
 * live_classes.duration happens to be INTEGER. Anything non-finite falls back to
 * the 60-minute default instead of poisoning the comparison with NaN.
 *
 * @param {Date|string|number} scheduledAt
 * @param {number|string} [duration] minutes
 */
function isPast(scheduledAt, duration = 60) {
  const epochMs = parseInstant(scheduledAt);
  if (epochMs === null) return false;
  const minutes = Number(duration);
  const safeMinutes = Number.isFinite(minutes) && minutes >= 0 ? minutes : 60;
  return epochMs + safeMinutes * 60 * 1000 < Date.now();
}

/** Minutes between two instants (negative when `a` is later than `b`). */
function minutesBetween(a, b) {
  const ea = parseInstant(a);
  const eb = parseInstant(b);
  if (ea === null || eb === null) return null;
  return (eb - ea) / 60000;
}

/** "YYYY-MM-DD" in IST for `date` (the pure-arithmetic twin of toISTString). */
function toISTDateString(date) {
  const p = toISTParts(date);
  if (!p) return '';
  return `${String(p.year).padStart(4, '0')}-${pad2(p.month)}-${pad2(p.day)}`;
}

/** IST offset label. A constant, never a computed host offset. */
function getISTOffset() {
  return IST_OFFSET_LABEL;
}

/**
 * "Now", as every JS Date is: an instant. Naming kept for the callers that use
 * it; the IST-ness of the result is entirely a formatting concern (toISTString).
 */
function getCurrentIST() {
  return new Date();
}

/* ---------------------------------------------------------------------------
 * AUDIT NOTE — mixed TIMESTAMP / TIMESTAMPTZ in this schema (reported, NOT
 * silently converted; scripts/audit-timestamps.mjs enumerates all of it).
 *
 * The two types differ in a way that matters exactly to this file:
 *   TIMESTAMPTZ  node-postgres gives a Date whose EPOCH is correct; safe.
 *   TIMESTAMP    node-postgres parses the naive value with the HOST clock, so
 *                the Date it hands back is already wrong on a TZ!=UTC host
 *                before this file ever sees it. `value instanceof Date` above
 *                cannot undo that; only the column type can.
 *
 * Highest-impact instances (full list in the audit script's output):
 *   live_classes.scheduled_at  TIMESTAMPTZ   but live_classes.started_at,
 *     ended_at, created_at     TIMESTAMP     -> one table, two semantics; the
 *     auto-expire cron compares `scheduled_at + duration < NOW()` (correct)
 *     while `started_at` is written from JS `new Date().toISOString()`.
 *   demo_requests.scheduled_at TIMESTAMP     while the controller writes it with
 *     its own toUTCFromIST() -> the column holds a UTC wall clock that pg then
 *     re-reads as host-local. Same column NAME as live_classes.scheduled_at,
 *     different meaning: a query that joins or displays both cannot know that.
 *   payments.payment_date, assignments.due_date, batch_students.*, notifications
 *     .read_at, ... (see script) — `= NOW()` comparisons against these are
 *     timezone-dependent expressions in PostgreSQL and silently coerce.
 *
 * Recommended remediation order is produced by audit-timestamps.mjs; converting
 * a column is `AT TIME ZONE 'UTC'`, which reinterprets existing rows, so it must
 * be one migration per table with a value check first, not a bulk ALTER.
 * ------------------------------------------------------------------------- */

module.exports = {
  IST_OFFSET_MS,
  NAIVE_IST,
  NAIVE_UTC,
  hasExplicitZone,
  daysFromCivil,
  parseInstant,
  toISTParts,
  toISTString,
  toISTDateString,
  fromISTString,
  toUTCFromIST,
  formatIST,
  formatIST24,
  isUpcoming,
  isPast,
  minutesBetween,
  getISTOffset,
  getCurrentIST,
};
