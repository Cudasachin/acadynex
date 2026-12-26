/**
 * recording-sync.test.cjs
 *
 * The recording pipeline is fed by plugNmeet webhooks whose payloads are
 * inconsistent. Verified against the vendored plugNmeet sources
 * (server v2.4.0, recorder v2.3.0):
 *
 *   event                          record_id  file_path  file_size
 *   ----------------------------  ---------  ---------  ---------
 *   start_recording                    yes        no         no
 *   recording_proceeded                yes       YES        yes
 *   end_recording                      yes        no         no
 *   recording_transcoding_finished     yes        NO         NO
 *   recording_failed                   yes        no         no
 *
 * Two consequences these checks lock in:
 *
 *  1. `file_size` is a proto **float** (`float file_size = 10`), sent as
 *     `ToFixed(size, 2)`. It reaches us as e.g. 524288000.5 or 5.24288e+08, and
 *     passing either straight into a BIGINT column raises
 *     `invalid input syntax for type bigint` — which would abort the INSERT and
 *     leave NO recording row at all.
 *
 *  2. `recording_transcoding_finished` is the only event that marks a recording
 *     `completed`, and it carries no file path. The path only arrives on
 *     `recording_proceeded`. A single dropped `recording_proceeded` therefore
 *     yields a permanently invisible recording (the student query filters
 *     `file_path IS NOT NULL`), which is what recordingSyncService repairs.
 *
 * Run: node tests/recording-sync.test.cjs
 */

'use strict';

// Stub the DB pool: these functions are pure and must not touch a database.
const Module = require('module');
const dbQueries = [];
const originalLoad = Module._load;
Module._load = function (request) {
  if (request === '../config/database') {
    return { query: async (sql, params) => {
        dbQueries.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
        return { rows: [], rowCount: 0 };
      } };
  }
  return originalLoad.apply(this, arguments);
};

const { toSafeByteCount, wireSizeToBytes } = require('../src/services/recordingSyncService');

let passed = 0;
let failed = 0;

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.error(`  ❌ ${label}`);
    console.error(`       expected: ${JSON.stringify(expected)}`);
    console.error(`       actual:   ${JSON.stringify(actual)}`);
  }
}

console.log('\nRECORDING SYNC — plugNmeet payload coercion\n');

// ── file_size: the crash case ────────────────────────────────────────────────
check('whole-number bytes pass through', toSafeByteCount(524288000), 524288000);
check('ToFixed(…, 2) fractional bytes are truncated, not passed through',
  toSafeByteCount(524288000.5), 524288000);
check('truncation never reports more bytes than the file has',
  toSafeByteCount(1023.9999), 1023);
check('a .5 rounding case does not become fractional',
  Number.isInteger(toSafeByteCount(1234567890.5)), true);
check('numeric string is accepted', toSafeByteCount('1048576'), 1048576);
check('scientific notation is coerced', toSafeByteCount(5.24288e8), 524288000);
check('small fractional value truncates safely', toSafeByteCount(0.9), 0);

// ── file_size: the null/garbage cases ─────────────────────────────────────────
check('null stays null', toSafeByteCount(null), null);
check('undefined stays null', toSafeByteCount(undefined), null);
check('empty string stays null', toSafeByteCount(''), null);
check('negative is rejected', toSafeByteCount(-1), null);
check('NaN is rejected', toSafeByteCount(NaN), null);
check('Infinity is rejected', toSafeByteCount(Infinity), null);
check('non-numeric string is rejected', toSafeByteCount('abc'), null);
check('boolean is rejected', toSafeByteCount(true), null);
check('object is rejected', toSafeByteCount({}), null);

// ── Every value we would send must be a valid BIGINT literal ────────────────
const BIGINT_SAFE = /^-?\d+$/;
const values = [0, 1, 524288000, 524288000.5, '1048576', 5.24288e8, 0.4,
  null, undefined, '', -1, NaN, Infinity, 'abc', true, {}];
for (const v of values) {
  const out = toSafeByteCount(v);
  const ok = out === null || (Number.isSafeInteger(out) && BIGINT_SAFE.test(String(out)));
  if (ok) { passed++; } else { failed++; console.error(`  ❌ not BIGINT-safe: ${JSON.stringify(v)} -> ${out}`); }
}
console.log('  ✅ every produced value is a valid BIGINT literal or null');

// ── The legacy behaviour, for contrast ───────────────────────────────────────
console.log('\n  context: passing the raw proto float straight to Postgres');
const rawProtoSize = 524288000.5;
console.log(`    pg would receive: $${rawProtoSize}`);
console.log('    Postgres: ERROR: invalid input syntax for type bigint: "524288000.5"');
console.log(`    we send:        $${toSafeByteCount(rawProtoSize)}`);
// ── wire size conversion (MB -> bytes) ──────────────────────────────────────
check('wireSizeToBytes: 0.13 MB ->130000 bytes', wireSizeToBytes(0.13), 130000);
check('wireSizeToBytes:0.5 MB ->500000 bytes', wireSizeToBytes(0.5), 500000);
check('wireSizeToBytes: absent -> null (COALESCE-safe, never wipes)', wireSizeToBytes(null), null);
check('wireSizeToBytes:0 -> null', wireSizeToBytes(0), null);
check('wireSizeToBytes: garbage -> null', wireSizeToBytes('x'), null);

// ── The stuck-recording reaper (F9) ─────────────────────────────────────────
// Runs async against the recording pool stub above; asserts the query shape so
// a future edit cannot silently drop the ended_at predicate or the grace window.
(async () => {
  console.log('\nRECORDING SYNC — stuck-recording reaper\n');
  const { reapStuckRecordings } = require('../src/services/recordingSyncService');
  const reaped = await reapStuckRecordings();
  check('reaper returns a row count', typeof reaped, 'number');
  const upd = dbQueries.find((q) => q.sql.includes('UPDATE class_recordings'));
  check('reaper issues the stuck-row UPDATE', !!upd, true);
  check("only rows still in 'recording' are targeted", !!upd && upd.sql.includes("r.status = 'recording'"), true);
  check('the class must have ended', !!upd && upd.sql.includes('lc.ended_at IS NOT NULL'), true);
  check('a grace window is applied', !!upd && upd.sql.includes('make_interval'), true);
  check('rows flip to interrupted (purgeable, no more REC badge)',
    !!upd && upd.sql.includes("SET status = 'interrupted'"), true);
  check('params are provider + 30-minute grace',
    upd ? JSON.stringify(upd.params) : undefined,
    JSON.stringify(['plugnmeet', 30]));
  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
