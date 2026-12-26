-- ============================================================================
-- 052_billing_reconcile.sql — reconcile the 048 / 051 billing divergence.
--
-- The runner applies migrations in filename order, each once. 048_billing_core
-- creates invoices / emi_plans / emi_installments / webhook_inbox FIRST, so
-- 051_invoices_emi's `CREATE TABLE IF NOT EXISTS` is a no-op and only its
-- `ALTER TABLE ADD COLUMN` lines take effect. The result is 048's constraints
-- with 051's extra columns — a shape the live billing code cannot write:
--
--   * invoices.status CHECK (048) lacks 'credit_note' and 'partial', so credit
--     notes (invoiceService.issueCreditNote) and PATCH /invoices/:id/status
--     -> 'partial' are rejected (23514).
--   * emi_plans (048) requires principal_minor / installment_count / starts_on
--     NOT NULL, but routes/emi.js writes total_minor / num_installments instead
--     -> every EMI plan INSERT fails (23502).
--   * emi_installments (048) requires emi_plan_id / due_date NOT NULL and a
--     status CHECK without 'due', but emi.js writes plan_id / due_at / 'due'
--     -> every instalment INSERT fails (23502 / 23514).
--   * webhook_inbox.status CHECK (048) only allows pending/processed/failed/
--     ignored, but subscriptionService writes 'processed:<note>' / 'failed'
--     -> every subscription webhook fails to mark itself processed (23514).
--
-- 051's intended schema had NO status CHECK on these tables, so this migration
-- converges the live shape to 051: drop the blocking CHECKs, relax the NOT NULL
-- columns the 051-style writers do not populate, and add the dunning counters
-- subscriptionService.runDunning already expects (it currently degrades).
--
-- Forward-only, idempotent, non-destructive (no data is dropped). Safe to re-run.
-- ============================================================================

BEGIN;

-- ── 1. Drop the 048 status CHECKs that 051 never intended. ───────────────────
-- Done by column (not by hard-coded constraint name) so it is robust to how
-- Postgres auto-named the inline CHECK. A CHECK passes for NULL, so dropping
-- NOT NULL below is independent of any remaining value CHECKs.
DO $$
DECLARE
  r   RECORD;
  con RECORD;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('invoices',         'status'),
      ('emi_plans',        'status'),
      ('emi_installments', 'status'),
      ('webhook_inbox',    'status')
    ) AS t(tbl, col)
  LOOP
    FOR con IN
      SELECT DISTINCT c.conname
      FROM pg_constraint c
      JOIN pg_class rel     ON rel.oid = c.conrelid
      JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY(c.conkey)
      WHERE rel.relname = r.tbl
        AND c.contype = 'c'
        AND att.attname = r.col
    LOOP
      EXECUTE format('ALTER TABLE %I DROP CONSTRAINT %I', r.tbl, con.conname);
    END LOOP;
  END LOOP;
END $$;

-- ── 2. Relax the 048 NOT NULL columns the 051-style EMI writers omit. ────────
-- emi.js inserts (total_minor, num_installments, ...) and (plan_id, due_at,
-- ...); the 048-only columns stay as nullable legacy fields. DROP NOT NULL is
-- a no-op if the column is already nullable, so this is safe to re-run.
ALTER TABLE emi_plans        ALTER COLUMN principal_minor   DROP NOT NULL;
ALTER TABLE emi_plans        ALTER COLUMN installment_count DROP NOT NULL;
ALTER TABLE emi_plans        ALTER COLUMN starts_on         DROP NOT NULL;
ALTER TABLE emi_installments ALTER COLUMN emi_plan_id       DROP NOT NULL;
ALTER TABLE emi_installments ALTER COLUMN due_date          DROP NOT NULL;

-- ── 3. Dunning counters subscriptionService.runDunning reads/writes. ─────────
-- Without these the service falls back to updated_at as the retry marker and
-- cannot count attempts; adding them restores full dunning scheduling.
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS dunning_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS last_dunning_at  TIMESTAMPTZ;

COMMIT;