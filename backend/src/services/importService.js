/**
 * importService.js — MIGRATION-TOOLS data layer (Outschool/Skool/Teachmint).
 *
 * parse→validate→dry-run report→commit→rollback. Tenant-scoped; batch
 * inserts into users (role student, ON CONFLICT-safe via pre-check).
 * Routes stay thin; pure rules in services/features/importRules.js.
 */

'use strict';

const pool = require('../config/database');
const rules = require('./features/importRules');

let _audit = null;
try { _audit = require('./auditLog').auditLog; } catch (_) { _audit = null; }
let _enqueue = null;
try { _enqueue = require('./notificationQueue').enqueueNotification; } catch (_) { _enqueue = null; }

function coded(status, message) {
  return Object.assign(new Error(message), { status });
}

function parseUpload({ source, text, rows, mapping }) {
  const profile = rules.getProfile(source);
  if (!profile) throw coded(400, `Unknown source (want ${Object.keys(rules.PROFILES).join('/')})`);
  let objects = [];
  let headers = profile.columns;
  if (Array.isArray(rows)) {
    objects = rows;
    headers = Object.keys(rows[0] || {});
  } else if (typeof text === 'string' && text.trim().startsWith('[')) {
    const arr = JSON.parse(text);
    if (!Array.isArray(arr)) throw coded(400, 'JSON payload must be an array');
    objects = arr;
    headers = Object.keys(arr[0] || {});
  } else {
    const matrix = rules.parseCsv(text || '');
    if (!matrix.length) throw coded(400, 'Empty file');
    const conv = rules.matrixToObjects(matrix);
    headers = conv.headers;
    objects = conv.objects;
  }
  const mapped = objects.map((o) => rules.mapRow(o, profile, mapping));
  const validation = rules.validateRows(mapped);
  return { profile, headers, validation, report: rules.dryRunReport(validation, profile.source) };
}

async function dryRun(tenantId, { source, text, rows, mapping, createdBy }) {
  const parsed = parseUpload({ source, text, rows, mapping });
  const r = await pool.query(
    `INSERT INTO import_runs (tenant_id, source, mapping, stats, status, created_by)
     VALUES ($1,$2,$3::jsonb,$4::jsonb,'dry_run',$5) RETURNING *`,
    [tenantId, parsed.profile.source, JSON.stringify(mapping || parsed.profile.map),
      JSON.stringify({ ...parsed.report, valid_rows: parsed.validation.valid.slice(0, rules.MAX_ROWS) }),
      createdBy || null]
  );
  console.log(`📥 [importers] dry-run ${parsed.profile.source} t=${tenantId} valid=${parsed.report.valid} invalid=${parsed.report.invalid}`);
  return { run: r.rows[0], report: parsed.report };
}

async function getRun(tenantId, id) {
  const r = await pool.query('SELECT * FROM import_runs WHERE id = $1 AND tenant_id = $2', [id, tenantId]);
  return r.rows[0] || null;
}

async function listRuns(tenantId, limit = 50) {
  const r = await pool.query(
    'SELECT id, source, status, stats, created_by, created_at FROM import_runs WHERE tenant_id = $1 ORDER BY id DESC LIMIT $2',
    [tenantId, Math.min(Math.max(Number(limit) || 50, 1), 200)]
  );
  return r.rows;
}

async function commit(tenantId, runId, actorId) {
  const run = await getRun(tenantId, runId);
  if (!run) throw coded(404, 'Import run not found');
  if (run.status === 'committed') throw coded(409, 'Already committed');
  const validRows = (run.stats && run.stats.valid_rows) || [];
  if (!validRows.length) throw coded(409, 'Nothing valid to commit');
  const emails = validRows.map((v) => String(v.email).toLowerCase());
  const existing = await pool.query('SELECT email FROM users WHERE tenant_id = $1 AND email = ANY($2)', [tenantId, emails]);
  const have = new Set(existing.rows.map((x) => String(x.email).toLowerCase()));
  const fresh = validRows.filter((v) => !have.has(String(v.email).toLowerCase()));
  const inserted = [];
  const CHUNK = 200;
  for (let i = 0; i < fresh.length; i += CHUNK) {
    const chunk = fresh.slice(i, i + CHUNK);
    const vals = [];
    const params = [tenantId];
    chunk.forEach((v) => {
      params.push(v.name.slice(0, 120), String(v.email).toLowerCase(), (v.phone || '').slice(0, 30));
      vals.push(`($1,$${params.length - 2},$${params.length - 1},$${params.length},'student',NOW(),NOW())`);
    });
    const ins = await pool.query(
      `INSERT INTO users (tenant_id, name, email, phone, role, created_at, updated_at)
       VALUES ${vals.join(',')} RETURNING id`,
      params
    );
    inserted.push(...ins.rows.map((x) => x.id));
  }
  const rollback = rules.buildRollbackPlan('users', inserted);
  const upd = await pool.query(
    `UPDATE import_runs SET status='committed', rollback=$3::jsonb,
       stats = COALESCE(stats,'{}'::jsonb) || $4::jsonb WHERE id=$1 AND tenant_id=$2 RETURNING *`,
    [runId, tenantId, JSON.stringify(rollback), JSON.stringify({ committed: inserted.length, skipped: validRows.length - fresh.length })]
  );
  console.log(`✅ [importers] committed run=${runId} t=${tenantId} inserted=${inserted.length} skipped=${validRows.length - fresh.length}`);
  if (_audit) Promise.resolve(_audit({ tenantId, actorId, action: 'tools.import.commit', entity: 'import_run', entityId: runId, meta: { inserted: inserted.length } })).catch((e) => console.warn('⚠️ [importers] audit failed:', e.message));
  return { run: upd.rows[0], inserted: inserted.length, skipped: validRows.length - fresh.length };
}

async function rollbackRun(tenantId, runId, actorId) {
  const run = await getRun(tenantId, runId);
  if (!run) throw coded(404, 'Import run not found');
  if (run.status !== 'committed') throw coded(409, 'Only a committed run can be rolled back');
  const ids = ((run.rollback && run.rollback.ids) || []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  let deleted = 0;
  if (ids.length) {
    const del = await pool.query('DELETE FROM users WHERE tenant_id = $1 AND id = ANY($2) AND role = $3', [tenantId, ids, 'student']);
    deleted = del.rowCount;
  }
  const upd = await pool.query(
    `UPDATE import_runs SET status='rolled_back',
       stats = COALESCE(stats,'{}'::jsonb) || $3::jsonb WHERE id=$1 AND tenant_id=$2 RETURNING *`,
    [runId, tenantId, JSON.stringify({ rolled_back: deleted })]
  );
  console.log(`↩️ [importers] rolled back run=${runId} t=${tenantId} deleted=${deleted}`);
  if (_audit) Promise.resolve(_audit({ tenantId, actorId, action: 'tools.import.rollback', entity: 'import_run', entityId: runId, meta: { deleted } })).catch((e) => console.warn('⚠️ [importers] audit failed:', e.message));
  return { run: upd.rows[0], deleted };
}

module.exports = { parseUpload, dryRun, getRun, listRuns, commit, rollbackRun };
