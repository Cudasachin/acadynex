/**
 * billing-schema.test.mjs — proves the 048/051 reconciliation (migration 052)
 * against a REAL PostgreSQL engine (PGlite). Applies every migration in order,
 * then runs the exact writes the live billing code makes — the ones that were
 * dead-on-arrival before 052:
 *   - invoice issue / credit note ('credit_note') / PATCH 'partial'
 *   - EMI plan + installment ('due') + pay ('paid')  [routes/emi.js shapes]
 *   - webhook inbox 'pending' -> 'processed:<note>' [subscriptionService]
 *   - subscriptions dunning counters
 *
 * Run: node tests/billing-schema.test.mjs
 */

import { PGlite } from '@electric-sql/pglite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migDir = path.join(root, 'src', 'migrations');
const db = new PGlite();

let passed = 0;
let failed = 0;
const ok = (l) => { passed += 1; console.log(`  ✓ ${l}`); };
const bad = (l, e) => { failed += 1; console.log(`  ✗ ${l} — ${String(e).split('\n')[0]}`); };
async function t(label, fn) { try { await fn(); ok(label); } catch (e) { bad(label, e); } }

console.log('\n=== billing schema reconciliation (real Postgres) ===\n');

// Apply every migration in filename order (048 -> 051 -> 052 included).
const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
for (const f of files) {
  await db.exec(fs.readFileSync(path.join(migDir, f), 'utf8'));
}
ok(`applied ${files.length} migrations incl. 052_billing_reconcile`);

// Minimal FK targets.
const tenant = (await db.query(
  `INSERT INTO tenants (name, slug, plan) VALUES ('Billing Probe','billing-probe','pilot') RETURNING id`
)).rows[0].id;
const student = (await db.query(
  `INSERT INTO users (email, password, name, role, is_active, tenant_id)
   VALUES ('billing-probe@test.local','x','Probe Student','student',true,$1) RETURNING id`, [tenant]
)).rows[0].id;

// ── Invoices: issue, credit note, partial ───────────────────────────────────
await t('invoice issue (status=issued) inserts', async () => {
  await db.query(
    `INSERT INTO invoices (tenant_id, invoice_no, student_id, lines, subtotal_minor, tax_minor, total_minor, currency, status, meta)
     VALUES ($1,'INV/2026-27/000001',$2,'[]'::jsonb,10000,0,10000,'INR','issued','{}'::jsonb)`,
    [tenant, student]
  );
});
await t('credit note (status=credit_note) inserts — was blocked by 048 CHECK', async () => {
  await db.query(
    `INSERT INTO invoices (tenant_id, invoice_no, student_id, lines, subtotal_minor, tax_minor, total_minor, currency, status, meta)
     VALUES ($1,'INV/2026-27/000001-CN1',$2,'[]'::jsonb,5000,0,5000,'INR','credit_note','{}'::jsonb)`,
    [tenant, student]
  );
});
await t("PATCH status='partial' updates — was blocked by 048 CHECK", async () => {
  const r = await db.query(
    `UPDATE invoices SET status='partial', updated_at=NOW() WHERE tenant_id=$1 AND invoice_no='INV/2026-27/000001' RETURNING id`,
    [tenant]
  );
  if (!r.rows.length) throw new Error('no row updated');
});

// ── EMI: the exact routes/emi.js INSERT shapes ──────────────────────────────
let planId;
await t('EMI plan insert (total_minor/num_installments) — was blocked by 048 NOT NULL', async () => {
  const r = await db.query(
    `INSERT INTO emi_plans (tenant_id, student_id, total_minor, currency, num_installments, status, razorpay_subscription_id)
     VALUES ($1,$2,30000,'INR',3,'active',NULL) RETURNING id`,
    [tenant, student]
  );
  planId = r.rows[0].id;
});
await t("EMI installment insert (plan_id/due_at/status='due') — was blocked by 048 NOT NULL + CHECK", async () => {
  await db.query(
    `INSERT INTO emi_installments (plan_id, seq, due_at, amount_minor, status) VALUES ($1,1,NOW(),10000,'due')`,
    [planId]
  );
});
await t("EMI installment pay (status='paid') updates", async () => {
  const r = await db.query(
    `UPDATE emi_installments SET status='paid', paid_at=NOW() WHERE plan_id=$1 AND seq=1 RETURNING id`, [planId]
  );
  if (!r.rows.length) throw new Error('no installment updated');
});
await t("EMI plan completes (status='completed') updates", async () => {
  await db.query(`UPDATE emi_plans SET status='completed', updated_at=NOW() WHERE id=$1`, [planId]);
});

// ── Webhook inbox: pending -> processed:<note> ──────────────────────────────
await t('webhook inbox insert (pending) + mark processed:active — was blocked by 048 CHECK', async () => {
  const ins = await db.query(
    `INSERT INTO webhook_inbox (provider, event_id, event_type, payload, status)
     VALUES ('razorpay','evt_probe_1','subscription.charged','{}'::jsonb,'pending')
     ON CONFLICT (event_id) DO NOTHING RETURNING id`
  );
  const id = ins.rows[0].id;
  const r = await db.query(
    `UPDATE webhook_inbox SET status='processed:active', processed_at=NOW() WHERE id=$1 RETURNING id`, [id]
  );
  if (!r.rows.length) throw new Error('inbox not marked processed');
});

// ── Subscriptions: dunning counters added by 052 ────────────────────────────
await t('subscriptions dunning counters exist and increment', async () => {
  const s = await db.query(
    `INSERT INTO subscriptions (tenant_id, student_id, status) VALUES ($1,$2,'past_due') RETURNING id`,
    [tenant, student]
  );
  const r = await db.query(
    `UPDATE subscriptions SET dunning_attempts = COALESCE(dunning_attempts,0)+1, last_dunning_at=NOW()
     WHERE id=$1 RETURNING dunning_attempts`, [s.rows[0].id]
  );
  if (Number(r.rows[0].dunning_attempts) !== 1) throw new Error('dunning_attempts did not increment');
});

console.log(`\n${passed} passed, ${failed} failed\n`);
await db.close();
process.exit(failed ? 1 : 0);