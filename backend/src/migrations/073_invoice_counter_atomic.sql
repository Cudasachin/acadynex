-- ============================================================================
-- 073_invoice_counter_atomic.sql — R-16 / audit F-17: make 048's
-- invoice_counters table the single source of invoice / credit-note numbers.
--
-- The service used to scan the last 20 invoices and retry up to 3 times on a
-- UNIQUE violation; concurrent issuances could still collide, and credit notes
-- used COUNT(*)+1 with no retry at all. Numbers now come from an atomic
-- INSERT..ON CONFLICT DO UPDATE..RETURNING inside the issuance transaction.
--
-- This migration:
--   1. adds a `series` discriminator to invoice_counters so credit notes get
--      their own counter per original invoice (never consuming an invoice seq,
--      which would leave GST gaps in the PREFIX/FY/SEQ series);
--   2. changes the PK to (tenant_id, fy, series);
--   3. backfills high-water marks from existing invoice_no values so a tenant
--      whose counter is behind (or missing) cannot reissue a used number.
--
-- Forward-only, idempotent, non-destructive: the backfill only ever raises a
-- counter (GREATEST), and re-running the file leaves every row unchanged.
-- No FKs reference invoice_counters. Rollback is NOT needed to undo this file:
-- it drops no data and is a no-op on a second run. If a deploy must be backed
-- out, the old app code still works with the extra column/PK (it never reads
-- this table), so reverting the code alone is sufficient.
-- ============================================================================

BEGIN;

-- ── 1. series discriminator ─────────────────────────────────────────────────
-- Existing counters (created by 048) describe the invoice series and keep
-- their meaning via the DEFAULT. Credit notes use 'CN:<original invoice id>'.
ALTER TABLE invoice_counters ADD COLUMN IF NOT EXISTS series TEXT NOT NULL DEFAULT 'INVOICE';

-- ── 2. widen the primary key, guarded (no hard-coded constraint name) ────────
DO $$
DECLARE
  r RECORD;
BEGIN
  FOR r IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'invoice_counters'::regclass AND contype = 'p'
  LOOP
    EXECUTE format('ALTER TABLE invoice_counters DROP CONSTRAINT %I', r.conname);
  END LOOP;
END $$;
ALTER TABLE invoice_counters ADD CONSTRAINT invoice_counters_pkey PRIMARY KEY (tenant_id, fy, series);

-- ── 3a. invoice series: max SEQ from real GST invoice numbers ────────────────
-- Credit-note numbers (…-CN<n>) are deliberately excluded: they must not
-- advance the invoice series. Oddly shaped legacy numbers are ignored.
INSERT INTO invoice_counters (tenant_id, fy, series, last_seq)
SELECT tenant_id, fy, 'INVOICE', MAX(seq)::int
FROM (
  SELECT tenant_id,
         split_part(invoice_no, '/', 2) AS fy,
         split_part(invoice_no, '/', 3)::int AS seq
  FROM invoices
  WHERE invoice_no ~ '^[A-Z0-9-]+/[0-9]{4}-[0-9]{2}/[0-9]+$'
    AND split_part(invoice_no, '/', 2) ~ '^[0-9]{4}-[0-9]{2}$'
    AND split_part(invoice_no, '/', 3) ~ '^[0-9]+$'
) s
GROUP BY tenant_id, fy
ON CONFLICT (tenant_id, fy, series)
DO UPDATE SET last_seq = GREATEST(invoice_counters.last_seq, EXCLUDED.last_seq);

-- ── 3b. credit-note series: max -CN<n> per original invoice ──────────────────
-- The original invoice is normally recorded in meta->>'credit_for'; the
-- fallback matches the base invoice_no for older rows without that metadata.
-- Rows with neither are skipped (guarded), never guessed.
INSERT INTO invoice_counters (tenant_id, fy, series, last_seq)
WITH cn AS (
  SELECT i.tenant_id,
         split_part(i.invoice_no, '/', 2) AS fy,
         'CN:' || COALESCE(
           i.meta->>'credit_for',
           (SELECT o.id::text FROM invoices o
             WHERE o.tenant_id = i.tenant_id
               AND o.invoice_no = regexp_replace(i.invoice_no, '-CN[0-9]+$', '')
             LIMIT 1)
         ) AS series,
         split_part(split_part(i.invoice_no, '/', 3), '-CN', 2)::int AS seq
  FROM invoices i
  WHERE i.invoice_no ~ '^[A-Z0-9-]+/[0-9]{4}-[0-9]{2}/[0-9]+-CN[0-9]+$'
    AND COALESCE(
      i.meta->>'credit_for',
      (SELECT o.id::text FROM invoices o
        WHERE o.tenant_id = i.tenant_id
          AND o.invoice_no = regexp_replace(i.invoice_no, '-CN[0-9]+$', '')
        LIMIT 1)
    ) IS NOT NULL
)
SELECT tenant_id, fy, series, MAX(seq)::int
FROM cn
GROUP BY tenant_id, fy, series
ON CONFLICT (tenant_id, fy, series)
DO UPDATE SET last_seq = GREATEST(invoice_counters.last_seq, EXCLUDED.last_seq);

COMMIT;
