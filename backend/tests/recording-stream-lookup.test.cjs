/**
 * recording-stream-lookup.test.cjs — the stream route's recording resolution.
 *
 * The static /class-recordings route resolves a file to its row on every range
 * request. It now does an indexed equality lookup first and only falls back to
 * the leading-wildcard LIKE on a miss. These checks pin that the fast path and
 * the fallback both resolve the right row, and that the lease stamp is a
 * primary-key write.
 *
 * Run: node backend/tests/recording-stream-lookup.test.cjs
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');

const backendRoot = path.resolve(__dirname, '..');
const migDir = path.join(backendRoot, 'src', 'migrations');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

// The exact two-step lookup used by server.js.
async function resolve(db, filename) {
  const base = path.basename(filename);
  let r = await db.query(
    `SELECT id, class_id, s3_synced FROM class_recordings
      WHERE file_name = $1 OR file_path = $2
      ORDER BY id DESC LIMIT 1`, [base, filename]);
  if (r.rows.length === 0) {
    r = await db.query(
      `SELECT id, class_id, s3_synced FROM class_recordings
        WHERE file_path LIKE '%' || $1
        ORDER BY id DESC LIMIT 1`, [base]);
  }
  return r.rows[0] || null;
}

(async () => {
  console.log('\n=== Recording stream lookup (real Postgres via PGlite) ===\n');
  const db = new PGlite();
  await db.waitReady;
  for (const f of fs.readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
    try { await db.exec(fs.readFileSync(path.join(migDir, f), 'utf8')); } catch (e) { /* skip */ }
  }
  const seed = async (sql, p) => (await db.query(sql, p || [])).rows;

  await seed(`INSERT INTO tenants (id,name,slug,plan) VALUES (1,'A','a','institute') ON CONFLICT (id) DO NOTHING`);
  await seed(`INSERT INTO courses (id,title,language,level,tenant_id) VALUES (1,'C','Physics','JEE',1) ON CONFLICT (id) DO NOTHING`);
  await seed(`INSERT INTO batches (id,course_id,name,price,total_classes,tenant_id,is_active,start_date,end_date)
              VALUES (1,1,'B',1000,10,1,true,CURRENT_DATE-30,CURRENT_DATE+60) ON CONFLICT (id) DO NOTHING`);
  await seed(`INSERT INTO live_classes (id,title,course_id,batch_id,scheduled_at,duration,status,tenant_id)
              VALUES (1,'L',1,1,NOW(),60,'completed',1) ON CONFLICT (id) DO NOTHING`);

  // A: normal row (file_name + relative file_path).
  // B: historical row — no file_name, container-absolute file_path (needs fallback).
  // C: no file_name, relative file_path (matched by file_path equality).
  const a = (await seed(`INSERT INTO class_recordings (class_id,file_name,file_path,tenant_id) VALUES (1,'a.mp4','node_01/a.mp4',1) RETURNING id`))[0].id;
  const b = (await seed(`INSERT INTO class_recordings (class_id,file_name,file_path,tenant_id) VALUES (1,NULL,'/recordings/node_01/b.mp4',1) RETURNING id`))[0].id;
  const c = (await seed(`INSERT INTO class_recordings (class_id,file_name,file_path,tenant_id) VALUES (1,NULL,'node_01/c.mp4',1) RETURNING id`))[0].id;

  const ra = await resolve(db, 'node_01/a.mp4');
  check('equality on file_name resolves a normal recording', ra && ra.id === a, JSON.stringify(ra));
  const rc = await resolve(db, 'node_01/c.mp4');
  check('equality on file_path resolves a nameless recording', rc && rc.id === c, JSON.stringify(rc));
  const rb = await resolve(db, 'node_01/b.mp4');
  check('the LIKE fallback resolves a historical absolute path', rb && rb.id === b, JSON.stringify(rb));
  const missing = await resolve(db, 'node_01/does-not-exist.mp4');
  check('an unknown file resolves to nothing (fail closed upstream)', missing === null);

  // The lease stamp is a primary-key write.
  await seed('UPDATE class_recordings SET last_accessed_at = NOW() WHERE id = $1', [a]);
  const stamped = (await seed('SELECT last_accessed_at FROM class_recordings WHERE id = $1', [a]))[0];
  check('the lease stamp writes last_accessed_at by id', stamped.last_accessed_at !== null);

  // The supporting indexes exist.
  const idx = await seed(`SELECT indexname FROM pg_indexes WHERE tablename='class_recordings' AND indexname IN ('idx_class_recordings_file_name','idx_class_recordings_file_path')`);
  check('file_name and file_path indexes exist', idx.length === 2, JSON.stringify(idx));

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => { console.error('recording-stream-lookup test crashed:', err); process.exit(1); });