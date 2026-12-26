/**
 * scheduling.test.cjs — pure smart-scheduling rules. NO database.
 * Covers overlap detection, room fit, substitute eligibility, tz conversion.
 */

'use strict';

const {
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
} = require('../src/services/features/schedulingRules');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== scheduling: overlap detection ===\n');
check('partial overlap clashes',
  intervalsOverlap('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z', '2026-11-10T10:30:00Z', '2026-11-10T11:30:00Z'));
check('contained window clashes',
  intervalsOverlap('2026-11-10T10:00:00Z', '2026-11-10T12:00:00Z', '2026-11-10T10:30:00Z', '2026-11-10T11:00:00Z'));
check('back-to-back does NOT clash (half-open)',
  intervalsOverlap('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z', '2026-11-10T11:00:00Z', '2026-11-10T12:00:00Z') === false);
check('disjoint windows do not clash',
  intervalsOverlap('2026-11-10T10:00:00Z', '2026-11-10T11:00:00Z', '2026-11-10T12:00:00Z', '2026-11-10T13:00:00Z') === false);
check('garbage input never clashes',
  intervalsOverlap('not-a-date', '2026-11-10T11:00:00Z', '2026-11-10T10:00:00Z', '2026-11-10T12:00:00Z') === false);
check('zero-length window never clashes',
  intervalsOverlap('2026-11-10T10:00:00Z', '2026-11-10T10:00:00Z', '2026-11-10T09:00:00Z', '2026-11-10T12:00:00Z') === false);

const win = { starts_at: '2026-11-10T10:00:00Z', ends_at: '2026-11-10T11:00:00Z' };
const rows = [
  { id: 1, starts_at: '2026-11-10T10:30:00Z', ends_at: '2026-11-10T11:30:00Z' },
  { id: 2, starts_at: '2026-11-10T11:00:00Z', ends_at: '2026-11-10T12:00:00Z' },
  { id: 3, starts_at: '2026-11-10T09:00:00Z', duration: 30 },
  { id: 4, starts_at: '2026-11-10T09:30:00Z', duration: 60 },
];
const hits = findOverlaps(win, rows).map((r) => r.id);
check('findOverlaps picks explicit-end clashes', hits.includes(1) && !hits.includes(2), JSON.stringify(hits));
check('findOverlaps derives ends from duration minutes', hits.includes(4) && !hits.includes(3), JSON.stringify(hits));
check('findOverlaps rejects a bad window', findOverlaps({ starts_at: 'x' }, rows).length === 0);

console.log('\n=== scheduling: room fit ===\n');
check('exact capacity fits', roomFits({ capacity: 30, active: true }, 30));
check('smaller room does not fit', roomFits({ capacity: 10, active: true }, 30) === false);
check('inactive room never fits', roomFits({ capacity: 100, active: false }, 5) === false);
check('uncounted hall (null capacity) fits', roomFits({ capacity: null, active: true }, 500));
check('zero seats fits any active room', roomFits({ capacity: 1, active: true }, 0));

const rooms = [
  { id: 1, name: 'Big Hall', capacity: 100, active: true },
  { id: 2, name: 'Small Room', capacity: 20, active: true },
  { id: 3, name: 'Mid Room', capacity: 40, active: true },
  { id: 4, name: 'Closed Room', capacity: 50, active: false },
];
check('best-fit picks the smallest sufficient room', (bestFitRoom(rooms, 25) || {}).id === 3);
check('best-fit skips booked rooms', (bestFitRoom(rooms, 10, [2, 3]) || {}).id === 1);
check('best-fit returns null when nothing fits', bestFitRoom(rooms, 500) === null);
check('best-fit returns null when all are booked', bestFitRoom(rooms, 5, [1, 2, 3]) === null);

console.log('\n=== scheduling: substitute eligibility ===\n');
const teachers = [
  { id: 11, name: 'Asha', is_active: true, course_ids: [7] },
  { id: 12, name: 'Ravi (absent)', is_active: true, course_ids: [7] },
  { id: 13, name: 'Meena (busy)', is_active: true, course_ids: [7] },
  { id: 14, name: 'Kabir (other subject)', is_active: true, course_ids: [9] },
  { id: 15, name: 'Ina (deactivated)', is_active: false, course_ids: [7] },
];
const eligible = eligibleSubstitutes(teachers, {
  absentTeacherId: 12,
  conflictingTeacherIds: [13],
  onlyCourseIds: [7],
}).map((t) => t.id);
check('eligible keeps the free same-subject teacher', eligible.includes(11), JSON.stringify(eligible));
check('eligible drops the absent teacher', !eligible.includes(12));
check('eligible drops conflicting teachers', !eligible.includes(13));
check('eligible drops other-subject teachers', !eligible.includes(14));
check('eligible drops deactivated accounts', !eligible.includes(15));
check('eligible without subject filter keeps cross-subject cover',
  eligibleSubstitutes(teachers, { absentTeacherId: 12, conflictingTeacherIds: [13] }).some((t) => t.id === 14));

console.log('\n=== scheduling: timezone conversion (Intl/Date only) ===\n');
check('default zone is Asia/Kolkata', DEFAULT_TIMEZONE === 'Asia/Kolkata');
check('valid IANA zone passes', isValidTimeZone('Asia/Kolkata') && isValidTimeZone('America/New_York'));
check('bogus zone fails', isValidTimeZone('Mars/Olympus') === false);
check('empty zone fails', isValidTimeZone('') === false && isValidTimeZone(null) === false);
const noon = '2026-11-10T12:00:00Z';
const ist = formatInZone(noon, 'Asia/Kolkata');
const nyc = formatInZone(noon, 'America/New_York');
check('IST label is non-empty', typeof ist === 'string' && ist.length > 0, ist);
check('same instant renders differently per zone', ist !== nyc, `${ist} vs ${nyc}`);
check('invalid instant renders empty', formatInZone('garbage', 'Asia/Kolkata') === '');
check('invalid zone renders empty', formatInZone(noon, 'Mars/Olympus') === '');
const conv = convertToZone(noon, 'UTC');
check('convertToZone keeps the UTC instant canonical',
  conv && conv.utc === '2026-11-10T12:00:00.000Z' && conv.tz === 'UTC' && conv.display.length > 0,
  JSON.stringify(conv));
check('convertToZone rejects bad input', convertToZone('garbage', 'UTC') === null);
check('toEpochMs accepts Date/number/string', toEpochMs(new Date(noon)) === Date.parse(noon)
  && toEpochMs(Date.parse(noon)) === Date.parse(noon) && toEpochMs(noon) === Date.parse(noon));
check('toEpochMs rejects garbage', toEpochMs('garbage') === null && toEpochMs(null) === null);

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
