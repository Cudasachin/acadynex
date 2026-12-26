/**
 * Migration Runner
 *
 * Reads all *.sql files from this directory in filename order and executes
 * each one against the database. Uses a migrations_log table to track which
 * migrations have already run — each migration is executed at most once.
 *
 * Safe to call on every startup: already-applied migrations are skipped.
 *
 * After all migrations run, validateCriticalConstraints() is called.
 * Any missing load-bearing constraint stops the server immediately — without
 * them ON CONFLICT DO NOTHING silently stops deduplicating and units get
 * double-deducted, duplicate QR acceptances get recorded, or tenant settings
 * collide.
 */

const fs = require('fs');
const path = require('path');
const pool = require('../config/database');

/**
 * Remove transaction-control statements that migration files own.
 *
 * The runner already wraps every file in its own BEGIN/COMMIT. A file's own
 * top-level `BEGIN;` is harmless, but its `COMMIT;` closes the runner's
 * transaction *before* the migrations_log INSERT — so a failure at that point
 * leaves DDL applied and unlogged. We normalise the SQL in memory only; the
 * file on disk is never modified.
 *
 * Only standalone BEGIN/COMMIT lines at SQL top level are removed. Statements
 * inside dollar-quoted bodies (DO $$ ... $$, $mig$ ... $mig$), single-quoted
 * strings and comments are left untouched, as are every other statement and
 * all IF NOT EXISTS guards.
 */
function normalizeMigrationSql(sql) {
  const text = String(sql);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);

  let dollarTag = null;
  let inSingleQuote = false;
  let inBlockComment = false;
  const kept = [];

  for (const line of lines) {
    // Build a "code-only" view of the line (comments/strings blanked out) while
    // advancing the lexer state for subsequent lines.
    let code = '';
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const next = line[i + 1];

      if (inBlockComment) {
        if (ch === '*' && next === '/') { i++; inBlockComment = false; }
        continue;
      }
      if (dollarTag) {
        if (line.startsWith(dollarTag, i)) {
          i += dollarTag.length - 1;
          dollarTag = null;
        }
        continue;
      }
      if (inSingleQuote) {
        if (ch === "'" && next === "'") { i++; }
        else if (ch === "'") inSingleQuote = false;
        continue;
      }
      if (ch === '-' && next === '-') break; // rest of the line is a comment
      if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
      if (ch === "'") { inSingleQuote = true; continue; }
      const tag = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(line.slice(i));
      if (tag) { dollarTag = tag[0]; i += dollarTag.length - 1; continue; }
      code += ch;
    }

    const standaloneTransactionStatement = /^\s*(BEGIN|COMMIT)\s*;?\s*$/i.test(code);
    if (!standaloneTransactionStatement) kept.push(line);
  }

  return kept.join(eol);
}

/**
 * The constraints the running application depends on. Each check returns a
 * COUNT(*) in `rows[0].cnt`; a zero means the guarantee is absent.
 *
 * `class_unit_consumption_unique` — INSERT ... ON CONFLICT DO NOTHING relies
 *   on it or units are double-deducted (000_complete_schema.sql).
 * `attendance_qr_accept_unique` — the partial UNIQUE index that makes one
 *   accepted QR scan per student/session race-safe (016_feature_pack.sql).
 * `system_settings_tenant_key_unique` — per-tenant settings must not collide
 *   (011_tenancy.sql).
 * `remaining_units_non_negative_check` — the auto-consumption floor assumes
 *   the DB rejects negative balances (000_complete_schema.sql).
 */
const CRITICAL_CHECKS = [
  {
    key: 'class_unit_consumption_unique',
    label: 'class_unit_consumption(batch_student_id, live_class_id) UNIQUE',
    sql: `
      SELECT COUNT(*) AS cnt
      FROM pg_constraint c
      JOIN pg_attribute a1
        ON a1.attrelid = c.conrelid AND a1.attnum = ANY(c.conkey)
      JOIN pg_attribute a2
        ON a2.attrelid = c.conrelid AND a2.attnum = ANY(c.conkey)
      WHERE c.conrelid = 'class_unit_consumption'::regclass
        AND c.contype = 'u'
        AND a1.attname = 'batch_student_id'
        AND a2.attname = 'live_class_id'
    `,
  },
  {
    key: 'attendance_qr_accept_unique',
    label: "attendance_qr_scans partial UNIQUE (session_id, student_id) WHERE result = 'accepted'",
    sql: `
      SELECT COUNT(*) AS cnt
      FROM pg_index i
      JOIN pg_class tbl ON tbl.oid = i.indrelid
      JOIN pg_attribute a1 ON a1.attrelid = tbl.oid AND a1.attnum = i.indkey[0]
      JOIN pg_attribute a2 ON a2.attrelid = tbl.oid AND a2.attnum = i.indkey[1]
      WHERE tbl.relname = 'attendance_qr_scans'
        AND i.indisunique
        AND i.indpred IS NOT NULL
        AND pg_get_indexdef(i.indexrelid) ILIKE '%accepted%'
        AND i.indnkeyatts = 2
        AND a1.attname = 'session_id'
        AND a2.attname = 'student_id'
    `,
  },
  {
    key: 'system_settings_tenant_key_unique',
    label: 'system_settings(tenant_id, key) UNIQUE',
    sql: `
      SELECT COUNT(*) AS cnt
      FROM pg_index i
      JOIN pg_class tbl ON tbl.oid = i.indrelid
      JOIN pg_attribute a1 ON a1.attrelid = tbl.oid AND a1.attnum = i.indkey[0]
      JOIN pg_attribute a2 ON a2.attrelid = tbl.oid AND a2.attnum = i.indkey[1]
      WHERE tbl.relname = 'system_settings'
        AND i.indisunique
        AND i.indnkeyatts = 2
        AND a1.attname = 'tenant_id'
        AND a2.attname = 'key'
    `,
  },
  {
    key: 'remaining_units_non_negative_check',
    label: 'batch_students CHECK remaining_units >= 0 (chk_remaining_units_non_negative)',
    sql: `
      SELECT COUNT(*) AS cnt
      FROM pg_constraint c
      WHERE c.conrelid = 'batch_students'::regclass
        AND c.conname = 'chk_remaining_units_non_negative'
        AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) ILIKE '%remaining_units%'
    `,
  },
];

/**
 * Run every critical check without exiting. Returns the keys that were
 * executed and the ones that are missing, so startup guards and tests can
 * both inspect the result.
 */
async function inspectCriticalConstraints(db = pool) {
  const checked = [];
  const missing = [];
  for (const check of CRITICAL_CHECKS) {
    const result = await db.query(check.sql);
    checked.push(check.key);
    const count = Number(result.rows[0].cnt);
    if (!count) missing.push(check.key);
  }
  return { checked, missing };
}

/**
 * Validate that all constraints required for correct runtime behaviour exist.
 * Throws (and exits the process) if any are missing.
 */
async function validateCriticalConstraints(db = pool) {
  const { missing } = await inspectCriticalConstraints(db);
  if (missing.length > 0) {
    const absent = CRITICAL_CHECKS.filter((c) => missing.includes(c.key));
    console.error('');
    console.error('╔══════════════════════════════════════════════════════════════╗');
    console.error('║  🚨 CRITICAL: load-bearing DB constraint(s) missing        ║');
    console.error('║  Server cannot start safely.                               ║');
    console.error('╚══════════════════════════════════════════════════════════════╝');
    for (const check of absent) {
      console.error(`  • ${check.label}`);
    }
    console.error('');
    console.error('  Fix: re-apply the migrations that create these guarantees:');
    console.error('   000_complete_schema.sql  — class_unit_consumption UNIQUE,');
    console.error('                              chk_remaining_units_non_negative');
    console.error('   011_tenancy.sql          — system_settings(tenant_id, key) UNIQUE');
    console.error('   016_feature_pack.sql     — attendance_qr_scans partial UNIQUE');
    console.error('');
    process.exit(1);
  }

  console.log(`✅ Constraint check passed: all ${CRITICAL_CHECKS.length} critical constraints exist`);
}

async function runMigrations() {
  const client = await pool.connect();
  try {
    // Only one process may migrate. PM2 restart, a manual deploy and a cron
    // boot used to be able to run the same DDL concurrently. `lock_timeout`
    // bounds the wait so a stuck holder fails the boot instead of hanging it.
    await client.query("SET lock_timeout = '60s'");
    await client.query("SET statement_timeout = '900s'");
    await client.query('SELECT pg_advisory_lock(20261020, 1)');

    // Ensure the migrations log table exists
    await client.query(`
      CREATE TABLE IF NOT EXISTS migrations_log (
        id SERIAL PRIMARY KEY,
        filename VARCHAR(255) NOT NULL UNIQUE,
        applied_at TIMESTAMP DEFAULT NOW()
      )
    `);

    // Read all .sql files in this directory, sorted by filename
    const migrationsDir = __dirname;
    const files = fs.readdirSync(migrationsDir)
      .filter(f => f.endsWith('.sql') && !f.startsWith('._'))
      .sort();

    for (const file of files) {
      // Check if already applied
      const already = await client.query(
        'SELECT 1 FROM migrations_log WHERE filename = $1',
        [file]
      );
      if (already.rows.length > 0) {
        console.log(`  ⏭  Migration already applied: ${file}`);
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      // Strip the files' own transaction controls so they cannot close the
      // runner's transaction before the migrations_log INSERT (F-12).
      const normalised = normalizeMigrationSql(sql);

      console.log(`  ▶  Applying migration: ${file}`);
      await client.query('BEGIN');
      try {
        await client.query(normalised);
        await client.query(
          'INSERT INTO migrations_log (filename) VALUES ($1)',
          [file]
        );
        await client.query('COMMIT');
        console.log(`  ✅ Migration applied: ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        // Re-throw so the caller knows startup failed
        throw new Error(`Migration ${file} failed: ${err.message}`);
      }
    }

    console.log('✅ All migrations complete');

    // Validate before releasing the lock: a second instance must not start
    // serving until the schema this process just migrated has been proven.
    await validateCriticalConstraints(client);
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock(20261020, 1)');
      await client.query('RESET statement_timeout');
      await client.query('RESET lock_timeout');
    } catch (releaseErr) {
      console.warn('Migration lock cleanup warning:', releaseErr.message);
    }
    client.release();
  }
}

module.exports = {
  runMigrations,
  normalizeMigrationSql,
  inspectCriticalConstraints,
  validateCriticalConstraints,
  CRITICAL_CHECKS,
};
