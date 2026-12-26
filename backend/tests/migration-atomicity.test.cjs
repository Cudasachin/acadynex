/**
 * migration-atomicity.test.cjs — Task 1 regression tests. NO database, NO network.
 *
 * Proves two things the audit flagged:
 *   F-12: a migration file's own top-level BEGIN/COMMIT can no longer end the
 *         runner's transaction before migrations_log is inserted. The DDL and
 *         the log row live (and die) in ONE transaction.
 *   F-13: boot validation covers all four load-bearing schema guarantees and
 *         its remediation hint points at a migration file that really exists.
 *
 * Run: node tests/migration-atomicity.test.cjs   (from backend/)
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const migrationsDir = path.join(backendRoot, 'src', 'migrations');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');

// Stub the pg pool BEFORE loading the runner (same pattern as migrate.test.cjs).
let fakeClient = null;
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => fakeClient,
    release() {}, on() {},
  },
};

const runner = require('../src/migrations/runner.js');

let passed = 0;
let failed = 0;
function t(label, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${label}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ ${label}\n      ${err.message}`);
  }
}
function eq(actual, expected, label) {
  assert.strictEqual(actual, expected, `${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

// ── statement splitter (mirrors how pg executes a multi-statement query) ─────
function splitStatements(sql) {
  const out = [];
  let buf = '';
  let dollar = null;
  let inSingle = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (inLineComment) {
      buf += ch;
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      buf += ch;
      if (ch === '*' && next === '/') { buf += next; i++; inBlockComment = false; }
      continue;
    }
    if (dollar) {
      buf += ch;
      if (sql.startsWith(dollar, i)) { buf += dollar.slice(1); i += dollar.length - 1; dollar = null; }
      continue;
    }
    if (inSingle) {
      buf += ch;
      if (ch === "'" && next === "'") { buf += next; i++; }
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '-' && next === '-') { inLineComment = true; buf += ch + next; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; buf += ch + next; i++; continue; }
    if (ch === "'") { inSingle = true; buf += ch; continue; }
    const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
    if (tag) { dollar = tag[0]; buf += dollar; i += dollar.length - 1; continue; }
    if (ch === ';') { out.push(buf.trim()); buf = ''; continue; }
    buf += ch;
  }
  if (buf.trim()) out.push(buf.trim());
  return out.filter(Boolean);
}

// ── fake pg client with real transaction bookkeeping ─────────────────────────
function makeClient({ failLogInsert = false } = {}) {
  const calls = [];
  const state = {
    open: false,
    nestedBegin: 0,
    committed: 0,
    rolledBack: 0,
    openDdl: [],
    committedDdl: [],
    pendingLog: [],
    committedLog: [],
    logInsertOpenAt: null,
    logInsertDdlInFlight: null,
  };

  function apply(st, params) {
    const up = st.toUpperCase();
    if (up === 'BEGIN') {
      if (state.open) state.nestedBegin++;
      else state.open = true;
      return { rows: [], rowCount: 0 };
    }
    if (up === 'COMMIT') {
      if (state.open) {
        state.committed++;
        state.committedDdl.push(...state.openDdl);
        state.committedLog.push(...state.pendingLog);
      }
      state.openDdl = [];
      state.pendingLog = [];
      state.open = false;
      return { rows: [], rowCount: 0 };
    }
    if (up === 'ROLLBACK') {
      if (state.open) {
        state.rolledBack++;
        state.openDdl = [];
        state.pendingLog = [];
      }
      state.open = false;
      return { rows: [], rowCount: 0 };
    }
    if (up.startsWith('SELECT 1 FROM MIGRATIONS_LOG')) {
      return { rows: [], rowCount: 0 };
    }
    if (up.startsWith('INSERT INTO MIGRATIONS_LOG')) {
      state.pendingLog.push(params[0]);
      state.logInsertOpenAt = state.open;
      state.logInsertDdlInFlight = [...state.openDdl];
      if (failLogInsert) throw new Error('injected log-insert failure');
      return { rows: [], rowCount: 1 };
    }
    if (state.open && /^(CREATE|ALTER|DROP|TRUNCATE)\b/i.test(up)) {
      state.openDdl.push(st);
    }
    // Validation queries need a "constraint present" answer.
    return { rows: [{ cnt: 1 }], rowCount: 1 };
  }

  const client = {
    async query(sql, params) {
      const s = String(sql);
      calls.push({ sql: s, params });
      let result = { rows: [{ cnt: 1 }], rowCount: 1 };
      for (const st of splitStatements(s)) result = apply(st, params);
      return result;
    },
    release() {},
  };
  return { client, calls, state };
}

// Run the real runner against a tiny, controlled migration set.
const realReaddirSync = fs.readdirSync;
const realReadFileSync = fs.readFileSync;
async function withFakeMigrations(files, fn) {
  fs.readdirSync = () => files.map((f) => f.name);
  fs.readFileSync = (p, enc) => {
    const hit = files.find((f) => f.name === path.basename(String(p)));
    return hit ? hit.sql : realReadFileSync(p, enc);
  };
  try {
    return await fn();
  } finally {
    fs.readdirSync = realReaddirSync;
    fs.readFileSync = realReadFileSync;
  }
}

const PROBE = {
  name: '999_atomicity_probe.sql',
  sql: 'BEGIN;\nCREATE TABLE IF NOT EXISTS atomicity_probe (id INT);\nCOMMIT;\n',
};

async function main() {
  // ════════════════════════════════════════════════════════════════════════════
  console.log('\n=== migration atomicity: SQL normalisation ===');

  t('normalizeMigrationSql is exported', () => {
    eq(typeof runner.normalizeMigrationSql, 'function', 'typeof normalizeMigrationSql');
  });

  if (typeof runner.normalizeMigrationSql === 'function') {
    const normalised = runner.normalizeMigrationSql(`
-- a comment that mentions BEGIN; and COMMIT; must survive
BEGIN;
CREATE TABLE IF NOT EXISTS x (id INT);
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'x') THEN
    BEGIN
      ALTER TABLE x ADD COLUMN IF NOT EXISTS y INT;
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
  END IF;
END $$;
COMMIT;
`);
    t('drops only top-level BEGIN/COMMIT statements', () => {
      // A bare DO-block `BEGIN` (no semicolon) at column 0 must survive; only
      // the standalone top-level `BEGIN;` / `COMMIT;` statements are removed.
      const txLines = normalised.split(/\r?\n/).filter((l) => /^(BEGIN|COMMIT)\s*;\s*$/i.test(l));
      eq(txLines.length, 0, 'leftover top-level tx statements');
      assert(/\nBEGIN\n/.test(normalised), 'DO-block bare BEGIN was wrongly removed');
    });
    t('preserves the DDL', () => {
      assert(normalised.includes('CREATE TABLE IF NOT EXISTS x (id INT);'), 'CREATE TABLE vanished');
    });
    t('preserves IF NOT EXISTS guards and nested PL/pgSQL BEGIN/END', () => {
      for (const fragment of [
        'DO $$', 'IF NOT EXISTS', 'EXCEPTION WHEN duplicate_object THEN', 'END $$;',
        'ALTER TABLE x ADD COLUMN IF NOT EXISTS y INT;',
        '-- a comment that mentions BEGIN; and COMMIT; must survive',
      ]) {
        assert(normalised.includes(fragment), `lost fragment: ${fragment}`);
      }
    });
  }

  // ════════════════════════════════════════════════════════════════════════════
  console.log('\n=== migration atomicity: one transaction for DDL + log ===');

  await withFakeMigrations([PROBE], async () => {
    const { client, calls, state } = makeClient();
    fakeClient = client;
    console.log('    (runner with a probe migration containing its own BEGIN/COMMIT)');
    await runner.runMigrations();

    t('one transaction committed, none rolled back', () => {
      eq(state.committed, 1, 'committed');
      eq(state.rolledBack, 0, 'rolledBack');
    });
    t('DDL and migrations_log INSERT share the same transaction', () => {
      eq(state.logInsertOpenAt, true, 'transaction open at log INSERT');
      assert(
        state.logInsertDdlInFlight.some((s) => /atomicity_probe/i.test(s)),
        `DDL was not in-flight at log INSERT: ${JSON.stringify(state.logInsertDdlInFlight)}`
      );
    });
    t('migration SQL executed once with no nested BEGIN/COMMIT', () => {
      const sqls = calls.map((c) => c.sql).filter((s) => /atomicity_probe/i.test(s));
      eq(sqls.length, 1, 'probe DDL execution count');
      eq(state.nestedBegin, 0, 'nested BEGIN statements reaching the client');
    });
    t('the log row was committed', () => {
      eq(state.committedLog.length, 1, 'committed log rows');
      eq(state.committedLog[0], PROBE.name, 'logged filename');
    });
  });

  // Failure injected exactly at the log INSERT: without normalisation the
  // migration file's own COMMIT has already made the DDL durable at this point.
  await withFakeMigrations([PROBE], async () => {
    const { client, state } = makeClient({ failLogInsert: true });
    fakeClient = client;
    let message = '';
    console.log('    (injecting a failure at the migrations_log INSERT)');
    try {
      await runner.runMigrations();
    } catch (err) {
      message = err.message;
    }
    t('failure is rethrown with the migration filename', () => {
      assert(/999_atomicity_probe\.sql failed: injected log-insert failure/.test(message), message || '(no error thrown)');
    });
    t('no DDL was committed when the log INSERT failed', () => {
      eq(state.committedDdl.length, 0, `committed DDL: ${JSON.stringify(state.committedDdl)}`);
    });
    t('the transaction was rolled back', () => {
      eq(state.rolledBack, 1, 'rolledBack');
      eq(state.committed, 0, 'committed');
    });
    t('no migrations_log row survived the rollback', () => {
      eq(state.committedLog.length, 0, 'committed log rows');
    });
  });

  // ════════════════════════════════════════════════════════════════════════════
  console.log('\n=== boot validation: all load-bearing constraints ===');

  t('inspectCriticalConstraints is exported', () => {
    eq(typeof runner.inspectCriticalConstraints, 'function', 'typeof inspectCriticalConstraints');
  });

  if (typeof runner.inspectCriticalConstraints === 'function') {
    const makeDb = (missingPattern) => {
      const seen = [];
      return {
        seen,
        async query(sql) {
          seen.push(String(sql));
          return { rows: [{ cnt: missingPattern && missingPattern.test(String(sql)) ? 0 : 1 }], rowCount: 1 };
        },
      };
    };

    const allPresent = makeDb(null);
    const result = await runner.inspectCriticalConstraints(allPresent);
    t('runs exactly four checks', () => {
      eq(allPresent.seen.length, 4, 'query count');
      eq(result.checked.length, 4, 'checked list length');
      eq(result.missing.length, 0, 'missing list length');
    });
    t('covers class_unit_consumption, QR partial uniqueness, system_settings and the unit CHECK', () => {
      for (const key of [
        'class_unit_consumption_unique',
        'attendance_qr_accept_unique',
        'system_settings_tenant_key_unique',
        'remaining_units_non_negative_check',
      ]) {
        assert(result.checked.includes(key), `missing check key ${key} (got ${JSON.stringify(result.checked)})`);
      }
    });

    for (const [key, pattern] of [
      ['class_unit_consumption_unique', /class_unit_consumption/],
      ['attendance_qr_accept_unique', /attendance_qr_scans/],
      ['system_settings_tenant_key_unique', /system_settings/],
      ['remaining_units_non_negative_check', /chk_remaining_units_non_negative/],
    ]) {
      const db = makeDb(pattern);
      const r = await runner.inspectCriticalConstraints(db);
      t(`detects a missing ${key}`, () => {
        assert(r.missing.includes(key), `expected ${key} in missing, got ${JSON.stringify(r.missing)}`);
      });
    }
  }

  console.log('\n=== boot validation: remediation filename ===');
  const src = fs.readFileSync(path.join(migrationsDir, 'runner.js'), 'utf8');
  t('stale 003_class_unit_consumption.sql reference is gone', () => {
    assert(!src.includes('003_class_unit_consumption.sql'), 'stale filename still present');
  });
  t('remediation names a migration file that exists on disk', () => {
    const refs = [...src.matchAll(/\b\d{3}_[A-Za-z0-9_.-]+\.sql\b/g)].map((m) => m[0]);
    assert(refs.length > 0, 'no .sql filename referenced at all');
    for (const ref of refs) {
      assert(fs.existsSync(path.join(migrationsDir, ref)), `referenced file does not exist: ${ref}`);
    }
  });
}

main().catch((err) => {
  failed++;
  console.log(`  ✗ unexpected test error\n      ${err.stack || err.message}`);
}).finally(() => {
  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exitCode = failed === 0 ? 0 : 1;
});
