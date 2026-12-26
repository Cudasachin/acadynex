/**
 * invoice-counter.test.cjs — R-16 / audit F-17: invoice numbers must come from
 * an atomic DB counter, not a last-20 scan + retry loop. Credit notes use the
 * same counter (one series per original invoice), never COUNT(*)+1.
 *
 * Runs against a REAL PostgreSQL engine (PGlite): every migration is applied,
 * then invoiceService is driven through a pg-shaped pool shim. The shim hands
 * each issuance a dedicated client and serialises BEGIN→COMMIT, mirroring
 * `pool.connect()` under concurrent requests.
 *
 * Run: node tests/invoice-counter.test.cjs
 */

'use strict';

const fs = require('fs');
const path = require('path');
const { PGlite } = require('@electric-sql/pglite');
const { fyForDate, parseInvoiceNo } = require('../src/services/features/invoiceRules');

const root = path.resolve(__dirname, '..');
const migDir = path.join(root, 'src', 'migrations');
const migPath = path.join(migDir, '073_invoice_counter_atomic.sql');
const db = new PGlite();
const fy = fyForDate(new Date()).fy;

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed += 1; console.log(`  ✓ ${label}`); }
  else { failed += 1; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

// ── pg-shaped shim, installed BEFORE invoiceService is required ───────────────
let sqlLog = [];
let turn = Promise.resolve();
const shim = {
  query: async (sql, params) => db.query(sql, params || []),
  connect: async () => {
    let releaseTurn;
    const released = new Promise((resolve) => { releaseTurn = resolve; });
    const mine = turn;
    turn = turn.then(() => released);
    await mine;
    return {
      query: async (sql, params) => {
        sqlLog.push(`${String(sql).replace(/\s+/g, ' ').trim()} :: ${JSON.stringify(params || [])}`);
        return db.query(sql, params || []);
      },
      release: () => releaseTurn(),
    };
  },
};
const dbPath = require.resolve('../src/config/database');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: shim };
const auditPath = path.join(root, 'src', 'services', 'auditLog.js');
if (fs.existsSync(auditPath)) {
  require.cache[auditPath] = { id: auditPath, filename: auditPath, loaded: true, exports: { auditLog: async () => {} } };
}
const { issueInvoice, issueCreditNote, getInvoice } = require('../src/services/invoiceService');

let tenant, student, invoiceA;

async function counter(series) {
  try {
    const r = await db.query(
      'SELECT last_seq FROM invoice_counters WHERE tenant_id=$1 AND fy=$2 AND series=$3',
      [tenant, fy, series]
    );
    return r.rows.length ? Number(r.rows[0].last_seq) : null;
  } catch (_) { return null; }
}

(async () => {
  console.log('\n=== invoice counter atomicity (R-16 / F-17) ===\n');

  const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
  for (const f of files) await db.exec(fs.readFileSync(path.join(migDir, f), 'utf8'));
  check(`applied ${files.length} migrations on PGlite`, true);
  check('migration 073_invoice_counter_atomic.sql exists', fs.existsSync(migPath));

  tenant = (await db.query(
    `INSERT INTO tenants (name, slug, plan) VALUES ('Counter Probe','counter-probe','pilot') RETURNING id`
  )).rows[0].id;
  student = (await db.query(
    `INSERT INTO users (email, password, name, role, is_active, tenant_id)
     VALUES ('counter-probe@test.local','x','Counter Student','student',true,$1) RETURNING id`, [tenant]
  )).rows[0].id;
  invoiceA = (await db.query(
    `INSERT INTO invoices (tenant_id, invoice_no, student_id, lines, subtotal_minor, tax_minor,
       total_minor, currency, status, meta)
     VALUES ($1,$2,$3,'[]'::jsonb,10000,1800,11800,'INR','issued','{}'::jsonb) RETURNING *`,
    [tenant, `ACAD/${fy}/000001`, student]
  )).rows[0];
  await db.query(
    `INSERT INTO invoices (tenant_id, invoice_no, student_id, lines, subtotal_minor, tax_minor,
       total_minor, currency, status, meta)
     VALUES ($1,$2,$3,'[]'::jsonb,5000,900,5900,'INR','issued','{}'::jsonb)`,
    [tenant, `ACAD/${fy}/000002`, student]
  );
  await db.query(
    `INSERT INTO invoices (tenant_id, invoice_no, student_id, lines, subtotal_minor, tax_minor,
       total_minor, currency, status, meta)
     VALUES ($1,$2,$3,'[]'::jsonb,2000,0,2000,'INR','credit_note',$4::jsonb)`,
    [tenant, `ACAD/${fy}/000001-CN1`, student, JSON.stringify({ credit_for: String(invoiceA.id) })]
  );

  // ── backfill: lagging counters must be lifted, and re-running is a no-op ───
  try {
    assert(fs.existsSync(migPath), '073 migration file is missing');
    const mig = fs.readFileSync(migPath, 'utf8');
    await db.query(
      `INSERT INTO invoice_counters (tenant_id, fy, series, last_seq) VALUES ($1,$2,'INVOICE',1)
       ON CONFLICT (tenant_id, fy, series) DO UPDATE SET last_seq=1`, [tenant, fy]
    );
    await db.query(`DELETE FROM invoice_counters WHERE tenant_id=$1 AND series <> 'INVOICE'`, [tenant]);
    const read = async () => (await db.query(
      'SELECT series, last_seq FROM invoice_counters WHERE tenant_id=$1 AND fy=$2 ORDER BY series',
      [tenant, fy]
    )).rows;
    await db.exec(mig);
    const first = await read();
    assert((first.find((r) => r.series === 'INVOICE') || {}).last_seq == 2,
      `invoice counter not lifted to 2: ${JSON.stringify(first)}`);
    assert((first.find((r) => r.series === `CN:${invoiceA.id}`) || {}).last_seq == 1,
      `credit-note counter not backfilled: ${JSON.stringify(first)}`);
    await db.exec(mig);
    const second = await read();
    assert(JSON.stringify(first) === JSON.stringify(second), 're-running 073 changed counters');
    check('backfill lifts lagging invoice + credit-note counters and is idempotent', true);
    const emptyTenant = (await db.query(
      `INSERT INTO tenants (name, slug, plan) VALUES ('Empty Counter','empty-counter','pilot') RETURNING id`
    )).rows[0].id;
    await db.exec(mig);
    const invented = (await db.query('SELECT 1 FROM invoice_counters WHERE tenant_id=$1', [emptyTenant])).rows;
    check('backfill does not invent counters for a tenant with no invoices', invented.length === 0);
  } catch (e) {
    check('backfill lifts lagging invoice + credit-note counters and is idempotent', false, e.message);
    check('backfill does not invent counters for a tenant with no invoices', false, e.message);
  }

  // ── two concurrent issuances ───────────────────────────────────────────────
  const invoiceBefore = await counter('INVOICE');
  sqlLog = [];
  let issued = [];
  try {
    issued = await Promise.all([1, 2].map(() => issueInvoice({
      tenantId: tenant, tenantPrefix: 'ACAD', studentId: student,
      lines: [{ qty: 1, rate_minor: 1000 }], gstPercent: 0,
    })));
    check('two concurrent issuances both succeed', issued.every((i) => i && i.invoice_no));
  } catch (e) {
    check('two concurrent issuances both succeed', false, e.message);
  }
  const numbers = issued.filter(Boolean).map((i) => i.invoice_no);
  check('two concurrent issuances get distinct numbers',
    numbers.length === 2 && numbers[0] !== numbers[1], JSON.stringify(numbers));
  const seqs = numbers.map((n) => (parseInvoiceNo(n) || {}).seq).sort((a, b) => a - b);
  check('numbers are consecutive after the backfilled high-water mark',
    invoiceBefore !== null && seqs[0] === invoiceBefore + 1 && seqs[1] === invoiceBefore + 2,
    `before=${invoiceBefore}, seqs=${JSON.stringify(seqs)}`);
  const allocs = sqlLog.filter((s) => s.includes('invoice_counters') && s.includes('ON CONFLICT'));
  check('one atomic INSERT..ON CONFLICT..RETURNING per issuance',
    allocs.length === 2 && allocs.every((s) => s.includes('RETURNING')),
    `found ${allocs.length}`);
  check('counter allocation happens inside BEGIN..COMMIT', (() => {
    const begin = sqlLog.findIndex((s) => s.startsWith('BEGIN '));
    const commit = sqlLog.findIndex((s) => s.startsWith('COMMIT '));
    return begin >= 0 && commit > begin && sqlLog.some((s, i) =>
      i > begin && i < commit && s.includes('invoice_counters'));
  })(), sqlLog.slice(0, 8).join(' | '));
  check('counter high-water mark advanced exactly twice',
    invoiceBefore !== null && (await counter('INVOICE')) === invoiceBefore + 2,
    `before=${invoiceBefore}, after=${await counter('INVOICE')}`);

  // ── concurrent credit notes cannot collide with existing -CN<n> rows ──────
  const cnBefore = await counter(`CN:${invoiceA.id}`);
  sqlLog = [];
  let notes = [];
  try {
    notes = await Promise.all([1, 2].map(() => issueCreditNote({
      tenantId: tenant, invoiceId: invoiceA.id, amountMinor: 3000,
    })));
    check('two concurrent credit notes both succeed', notes.every((n) => n && n.invoice_no));
  } catch (e) {
    check('two concurrent credit notes both succeed', false, e.message);
  }
  const noteNumbers = notes.filter(Boolean).map((n) => n.invoice_no);
  check('credit notes do not collide',
    noteNumbers.length === 2 && noteNumbers[0] !== noteNumbers[1]
      && !noteNumbers.includes(`ACAD/${fy}/000001-CN1`), JSON.stringify(noteNumbers));
  check('credit notes continue the existing -CN<n> sequence',
    cnBefore !== null && noteNumbers.sort().join(',') ===
      [`ACAD/${fy}/000001-CN${cnBefore + 1}`, `ACAD/${fy}/000001-CN${cnBefore + 2}`].sort().join(','),
    `before=${cnBefore}, numbers=${JSON.stringify(noteNumbers)}`);
  check('credit-note numbering uses the same atomic counter', (() => {
    const allocs2 = sqlLog.filter((s) => s.includes('invoice_counters') && s.includes('ON CONFLICT')
      && s.includes(`CN:${invoiceA.id}`));
    return allocs2.length === 2 && allocs2.every((s) => s.includes('RETURNING'));
  })(), `counter SQL observed: ${sqlLog.filter((s) => s.includes('invoice_counters')).length}`);

  // ── format / GST / public API preserved ────────────────────────────────────
  const gstBefore = await counter('INVOICE');
  const gst = await issueInvoice({
    tenantId: tenant, tenantPrefix: 'ACAD', studentId: student,
    lines: [{ qty: 2, rate_minor: 5000 }], gstPercent: 18,
  });
  check('GST totals and meta are unchanged',
    gst.subtotal_minor === 10000 && gst.tax_minor === 1800 && gst.total_minor === 11800
      && gst.currency.replace(/\s/g, '') === 'INR' && (gst.meta || {}).gst_percent === 18,
    JSON.stringify([gst.subtotal_minor, gst.tax_minor, gst.total_minor, gst.meta]));
  const freshNote = await issueCreditNote({ tenantId: tenant, invoiceId: gst.id, amountMinor: 1000 });
  check('first credit note on a fresh invoice is still -CN1',
    freshNote.invoice_no === `${gst.invoice_no}-CN1`, freshNote.invoice_no);

  const manualNo = `MANUAL/${fy}/090000`;
  const manual = await issueInvoice({
    tenantId: tenant, invoiceNo: manualNo, studentId: student,
    lines: [{ qty: 1, rate_minor: 100 }], gstPercent: 0,
  });
  check('explicit invoice_no still honoured without consuming a sequence',
    manual.invoice_no === manualNo && (await counter('INVOICE')) === gstBefore + 1,
    `${manual.invoice_no}, before=${gstBefore}, after=${await counter('INVOICE')}`);
  check('getInvoice still reads by tenant and id', (await getInvoice({ tenantId: tenant, id: gst.id })) !== null);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  await db.close();
  process.exit(failed ? 1 : 0);
})().catch(async (e) => {
  console.error('Test harness crashed:', e);
  await db.close().catch(() => {});
  process.exit(1);
});
