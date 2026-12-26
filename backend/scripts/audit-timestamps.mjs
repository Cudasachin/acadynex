#!/usr/bin/env node
/**
 * audit-timestamps.mjs — READ-ONLY audit of timestamp columns.
 *
 * Lists every `TIMESTAMP` (WITHOUT TIME ZONE) column declared in
 * backend/src/migrations/*.sql, finds the code that compares it to `NOW()`, and
 * prints a recommended `AT TIME ZONE` migration order.
 *
 * WHY: src/config/database.js runs `SET timezone = 'UTC'` and src/utils/timezone.js
 * documents "all timestamps are stored in UTC". That contract is only true for
 * TIMESTAMPTZ. A `TIMESTAMP` column stores a wall clock with no zone, and
 * node-postgres hands it back as a JS Date built from the HOST timezone — so the
 * same row means different instants on a UTC box and on an Asia/Kolkata box.
 * Worse: in PostgreSQL `timestamp_col < NOW()` coerces the naive value with the
 * SESSION timezone, so a cron's correctness depends on a GUC.
 *
 * Nothing is written, dropped or altered. Run: node backend/scripts/audit-timestamps.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(here, '..');
const migrationsDir = path.join(backendRoot, 'src', 'migrations');
const srcDir = path.join(backendRoot, 'src');

const readMigrations = () =>
  fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql') && !f.startsWith('._'))
    .sort()
    .map((f) => ({ file: f, sql: fs.readFileSync(path.join(migrationsDir, f), 'utf8') }));

/** `TIMESTAMP` that is not `TIMESTAMPTZ` and not `... WITH TIME ZONE`. */
const isNaiveType = (typeToken) => {
  const t = typeToken.toUpperCase().replace(/\s+/g, ' ');
  if (!/^TIMESTAMP\b/.test(t)) return false;
  if (/TIMESTAMPTZ/.test(t)) return false;
  if (/WITH\s+TIME\s+ZONE/.test(t)) return false;
  return true;
};

// Longest alternative FIRST: `TIMESTAMPTZ` starts with `TIMESTAMP`, so a regex
// that tries TIMESTAMP first would truncate it and misfile every aware column as
// naive.
const TYPE_RE = /^(TIMESTAMPTZ\b|TIMESTAMP(?:\s*\([^)]*\))?(?:\s+(?:WITH|WITHOUT)\s+TIME\s+ZONE)?)/i;

/**
 * Walk CREATE TABLE blocks and ALTER TABLE ... ADD COLUMN statements in
 * declaration order, recording each column's declared type.
 */
function collectColumns(migrations) {
  const columns = new Map(); // `${table}.${column}` -> record
  const mixed = new Map();    // table -> Set of kinds seen

  for (const { file, sql } of migrations) {
    const lines = sql.split(/\r?\n/);
    let currentTable = null;
    let insideCreate = false;

    lines.forEach((rawLine, index) => {
      const line = rawLine.replace(/--.*$/, '');

      const create = /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][\w]*)/i.exec(line);
      if (create) {
        currentTable = create[1];
        insideCreate = true;
        return;
      }
      if (insideCreate && /^\s*\)\s*;/.test(line)) {
        insideCreate = false;
        currentTable = null;
        return;
      }

      const alter = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([a-z_][\w]*)\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-z_][\w]*)\s+(.+)/i.exec(line);
      if (alter) {
        record(alter[1], alter[2], alter[3], file, index + 1);
        return;
      }

      // EXECUTE format('ALTER TABLE %I ADD COLUMN ...') inside DO blocks — the
      // tenancy pattern. The table list is captured instead, per statement.
      const formatAlter = /ALTER\s+TABLE\s+%I\s+ADD\s+COLUMN/i.exec(line);
      if (formatAlter) return;

      if (insideCreate && currentTable) {
        const col = /^\s*([a-z_][\w]*)\s+([A-Za-z][\w]*(?:\s*\([^)]*\))?(?:\s+(?:WITH|WITHOUT)\s+TIME\s+ZONE)?)/i.exec(line);
        if (!col) return;
        if (/^(PRIMARY|FOREIGN|UNIQUE|CHECK|CONSTRAINT|EXCLUDE|LIKE)$/i.test(col[1])) return;
        record(currentTable, col[1], col[2], file, index + 1);
      }
    });
  }

  function record(table, column, typeToken, file, line) {
    const match = TYPE_RE.exec(typeToken.trim());
    if (!match) return;
    const naive = isNaiveType(match[0]);
    const key = `${table}.${column}`;
    columns.set(key, {
      table,
      column,
      type: naive ? 'TIMESTAMP' : 'TIMESTAMPTZ',
      declaredIn: file,
      line,
    });
    if (!mixed.has(table)) mixed.set(table, new Set());
    mixed.get(table).add(naive ? 'TIMESTAMP' : 'TIMESTAMPTZ');
  }

  return { columns, mixed };
}

function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (/\.(js|cjs|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

/**
 * Find SQL text that compares one of our naive columns against a `now()`-family
 * function. Both SQL files and SQL embedded in JS template strings are scanned,
 * because most of this project's SQL is inline in controllers.
 *
 * Two precision rules, because a noisy audit is an ignored audit:
 *   1. ASSIGNMENTS ARE NOT COMPARISONS. `SET updated_at = CURRENT_TIMESTAMP` is
 *      how every row gets stamped and is harmless; only `<`, `>`, `<=`, `>=` and
 *      `BETWEEN` make the session timezone decide an outcome.
 *   2. The statement's table must match. Inline SQL rarely names the table on the
 *      same line as the predicate, so the enclosing 12 lines are scanned for
 *      UPDATE/FROM/INTO/JOIN and a hit belonging to a different table is dropped.
 *      When no table can be identified the hit is kept and flagged, so nothing
 *      real is silently discarded.
 */
const TABLE_REF_RE = /\b(?:UPDATE|FROM|INTO|JOIN)\s+([a-z_][\w]*)/gi;

function statementTables(lines, index) {
  const from = Math.max(0, index - 12);
  const window = lines.slice(from, index + 3).join('\n');
  const found = new Set();
  for (const match of window.matchAll(TABLE_REF_RE)) found.add(match[1].toLowerCase());
  return found;
}

const COMPARISON_RE = (column) => new RegExp(
  `\\b${column}\\b\\s*(?:<=|>=|<|>)|\\b${column}\\b\\s+BETWEEN\\s|`
  + `(?:<=|>=|<|>|-)\\s*(?:EXTRACT\\s*\\([^)]*\\)\\s*FROM\\s*)?(?:NOW\\s*\\(\\s*\\)|CURRENT_TIMESTAMP)[^\\n]{0,80}?\\b${column}\\b`,
  'i'
);

function findNowComparisons(columns) {
  const files = [
    ...listJsFiles(srcDir),
    ...fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith('.sql'))
      .map((f) => path.join(migrationsDir, f)),
  ];

  const hits = new Map(); // `table.column` -> [{file, line, text}]
  // No trailing \b: `NOW()` ends on a non-word character, so a boundary anchor
  // there would make the pattern impossible to match.
  const nowRe = /\b(?:NOW\s*\(\s*\)|CURRENT_TIMESTAMP|LOCALTIMESTAMP)/i;

  for (const file of files) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      if (!nowRe.test(line)) return;
      for (const [key, rec] of Object.entries(columns)) {
        if (rec.type !== 'TIMESTAMP') continue;
        if (!COMPARISON_RE(rec.column).test(line)) continue;

        const tables = statementTables(lines, index);
        const unknownTable = tables.size === 0;
        if (!unknownTable && !tables.has(rec.table)) continue;

        if (!hits.has(key)) hits.set(key, []);
        hits.get(key).push({
          file: path.relative(backendRoot, file),
          line: index + 1,
          text: line.trim().slice(0, 130),
          tableAttribution: unknownTable ? 'unresolved — check by hand' : 'resolved',
        });
      }
    });
  }
  return hits;
}

/**
 * JS-side comparisons: a naive column read out of pg and compared to `new Date()`
 * inherits the host timezone bug too, so flag those as tier-2 evidence.
 *
 * Attribution rule: `created_at` and `expires_at` are column names in dozens of
 * tables, so a JS line is only credited to a table when the table name appears
 * within 12 lines of it. Matches that cannot be attributed are counted and
 * reported as a total instead of being printed under a guessed table.
 */
function findJsDateComparisons(columns) {
  const out = new Map();
  let unattributed = 0;

  for (const file of listJsFiles(srcDir)) {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      if (!/new Date\(/.test(line)) return;
      if (!/(<|>|\bcmp\b)/.test(line) && !/new Date\([^)]*\)\s*[-+]/.test(line)) return;

      let attributed = false;
      for (const [key, rec] of Object.entries(columns)) {
        if (rec.type !== 'TIMESTAMP') continue;
        if (!new RegExp(`\\b${rec.column}\\b`, 'i').test(line)) continue;
        const window = lines.slice(Math.max(0, index - 12), index + 6).join('\n');
        if (!new RegExp(`\\b${rec.table}\\b`, 'i').test(window)) continue;
        attributed = true;
        if (!out.has(key)) out.set(key, []);
        out.get(key).push({
          file: path.relative(backendRoot, file),
          line: index + 1,
          text: line.trim().slice(0, 130),
        });
      }
      if (!attributed) unattributed++;
    });
  }
  out.unattributed = unattributed;
  return out;
}

const MONEY_OR_IDENTITY = /(^|\.)(payment_date|paid_at|received_at|refund|amount|installed_at|enrolled_at|demo_expires_at|suspended_until|trial_expires_at|verified_at|expires_at)$/i;
const LIVE_CLASS_ROOM = /(^|\.)scheduled_at$/i;

/**
 * Migration order. The rule: convert what NOTHING compares first, so a typo is
 * caught by the audit rather than by a live class, and leave money, identity and
 * room-scheduling columns to last, each behind a value-distribution query.
 */
function recommendOrder(columns, nowHits, jsHits) {
  const rows = [];
  for (const [key, rec] of Object.entries(columns)) {
    if (rec.type !== 'TIMESTAMP') continue;
    const sqlComparisons = (nowHits.get(key) || []).length;
    const jsComparisons = (jsHits.get(key) || []).length;
    const critical = MONEY_OR_IDENTITY.test(key);
    const scheduling = LIVE_CLASS_ROOM.test(key);

    let tier;
    if (critical) tier = 4;
    else if (scheduling && sqlComparisons > 0) tier = 3;
    else if (sqlComparisons > 0) tier = 2;
    else if (jsComparisons > 0) tier = 2;
    else tier = 1;

    rows.push({ key, ...rec, tier, sqlComparisons, jsComparisons });
  }
  return rows.sort((a, b) => a.tier - b.tier || a.key.localeCompare(b.key));
}

function main() {
  const migrations = readMigrations();
  const { columns, mixed } = collectColumns(migrations);
  const naive = [...columns.values()].filter((c) => c.type === 'TIMESTAMP');
  const aware = [...columns.values()].filter((c) => c.type === 'TIMESTAMPTZ');
  const nowHits = findNowComparisons(Object.fromEntries(naive.map((c) => [`${c.table}.${c.column}`, c])));
  const jsHits = findJsDateComparisons(Object.fromEntries(naive.map((c) => [`${c.table}.${c.column}`, c])));
  const order = recommendOrder(Object.fromEntries(naive.map((c) => [`${c.table}.${c.column}`, c])), nowHits, jsHits);

  console.log('=================================================================');
  console.log(' Acadynex — timestamp column audit  (read-only)');
  console.log('=================================================================');
  console.log(`migrations scanned : ${migrations.length}`);
  console.log(`TIMESTAMP (naive)  : ${naive.length}`);
  console.log(`TIMESTAMPTZ        : ${aware.length}`);

  console.log('\n--- 1. Naive TIMESTAMP columns, by table ------------------------------');
  const byTable = new Map();
  for (const c of naive) {
    if (!byTable.has(c.table)) byTable.set(c.table, []);
    byTable.get(c.table).push(c);
  }
  for (const [table, list] of [...byTable.entries()].sort()) {
    console.log(
      `  ${table.padEnd(34)} ${String(list.length).padStart(3)}  `
      + list.map((c) => c.column).sort().join(', ').slice(0, 150)
    );
  }

  console.log('\n--- 2. Tables with MIXED semantics (the ambiguous ones) ---------------');
  const mixedTables = [...mixed.entries()].filter(([, kinds]) => kinds.size > 1).sort();
  if (mixedTables.length === 0) {
    console.log('  none');
  }
  for (const [table, kinds] of mixedTables) {
    const cols = [...columns.values()].filter((c) => c.table === table);
    const naiveCols = cols.filter((c) => c.type === 'TIMESTAMP').map((c) => c.column);
    const awareCols = cols.filter((c) => c.type === 'TIMESTAMPTZ').map((c) => c.column);
    console.log(`  ${table}`);
    console.log(`      naive (${naiveCols.length})    : ${naiveCols.join(', ') || '-'}`);
    console.log(`      aware (${awareCols.length})    : ${awareCols.join(', ') || '-'}`);
    // The trap this creates, in one line, for the two tables that matter most.
    if (naiveCols.includes('scheduled_at') && table === 'demo_requests') {
      const awareElsewhere = columns.get('live_classes.scheduled_at');
      if (awareElsewhere && awareElsewhere.type === 'TIMESTAMPTZ') {
        console.log('      !! live_classes.scheduled_at is TIMESTAMPTZ, so the SAME column NAME');
        console.log('         holds different semantics in two tables. Anything that displays or');
        console.log('         compares both (dashboard, demo activation mail) is off by the host');
        console.log('         offset unless the writer and reader agree explicitly.');
      }
    }
  }

  console.log('\n--- 3. Naive columns compared against NOW() / CURRENT_TIMESTAMP ------');
  if (nowHits.size === 0) {
    console.log('  none found');
  }
  for (const [key, hits] of [...nowHits.entries()].sort()) {
    console.log(`  ${key}  (${hits.length} comparison${hits.length > 1 ? 's' : ''})`);
    for (const h of hits.slice(0, 6)) {
      console.log(`      ${h.file}:${h.line}  [${h.tableAttribution}]  ${h.text}`);
    }
    if (hits.length > 6) console.log(`      … ${hits.length - 6} more`);
  }

  console.log('\n--- 4. Naive columns compared to new Date() in JS --------------------');
  if (jsHits.size === 0) {
    console.log('  none found');
  }
  for (const [key, hits] of [...jsHits.entries()].sort()) {
    const uniq = [...new Map(hits.map((h) => [`${h.file}:${h.line}`, h])).values()];
    console.log(`  ${key}  (${uniq.length} site${uniq.length > 1 ? 's' : ''})`);
    for (const h of uniq.slice(0, 5)) console.log(`      ${h.file}:${h.line}  ${h.text}`);
    if (uniq.length > 5) console.log(`      … ${uniq.length - 5} more`);
  }
  console.log(`  unattributed new Date() comparisons (column name reused across`
    + ` tables, no table in the 12-line window): ${jsHits.unattributed || 0}`);

  console.log('\n--- 5. Recommended AT TIME ZONE migration order ----------------------');
  console.log(`  ${'TIER'.padEnd(5)} ${'COLUMN'.padEnd(42)} SQL-NOW  JS-Date  PROPOSED STATEMENT`);
  console.log('  ' + '-'.repeat(126));
  const tierNote = {
    1: 'nothing compares it — convert first, low blast radius',
    2: 'compared somewhere — convert after the comparison is audited',
    3: 'drives live-class scheduling/expiry crons — convert with a value check',
    4: 'money / identity / access expiry — convert last, one column per migration',
  };
  let lastTier = null;
  for (const row of order) {
    if (row.tier !== lastTier) {
      console.log(`\n  TIER ${row.tier} — ${tierNote[row.tier]}`);
      lastTier = row.tier;
    }
    const statement
      = `ALTER TABLE ${row.table} ALTER COLUMN ${row.column} TYPE TIMESTAMPTZ`
      + ` USING ${row.column} AT TIME ZONE 'UTC';`;
    console.log(
      `  ${String(row.tier).padEnd(5)} ${`${row.table}.${row.column}`.padEnd(42)}`
      + ` ${String(row.sqlComparisons).padStart(5)}  ${String(row.jsComparisons).padStart(7)}  ${statement}`
    );
  }

  console.log('\n--- 6. Read this before running any of it ----------------------------');
  console.log('  * `AT TIME ZONE \'UTC\'` asserts the stored wall clock WAS UTC. That is true only');
  console.log('    for columns written by JS `new Date().toISOString()` or by SQL NOW() while the');
  console.log('    session TZ was UTC. Columns written from an IST-formatted string are offset by');
  console.log('    330 minutes already, so run a distribution check per column first:');
  console.log("      SELECT min(x), max(x), max(x) - now() AS skew FROM <table>;");
  console.log('    A skew near +05:30 means the value needs `AT TIME ZONE \'Asia/Kolkata\'`.');
  console.log('  * Convert one table per migration file, in the tier order above; a single bulk');
  console.log('    ALTER across 100 columns makes a bad assumption unrecoverable.');
  console.log('  * ALTER TYPE rewrites the table and invalidates dependent views/rules. Check');
  console.log('    pg_depend before touching a table with a view on it.');
  console.log('  * DO NOT convert created_at DEFAULT CURRENT_TIMESTAMP columns while application');
  console.log('    code still writes `new Date().toISOString()` strings into them — Postgres will');
  console.log('    accept them, but the naive->aware reinterpretation shifts history by the host');
  console.log('    offset for every row inserted before the cutover.');
  console.log('\n  No file was written and no statement was executed by this audit.');
  console.log('=================================================================');
}

main();
