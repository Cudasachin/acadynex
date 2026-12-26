-- ============================================================================
-- 040_payment_links.sql
-- Shareable payment links: a tokenised URL an institute can send to whoever
-- actually pays (usually a parent), without giving them an account.
--
-- The link is a CAPABILITY, not a credential: the token is 24 random bytes
-- (48 hex), it is bound to one student, one cohort and one amount, it expires,
-- and it can be cancelled. It grants no access to the product.
--
-- Money is NOT booked here. A link only carries the attribution the existing
-- Razorpay order notes need; the capture is booked by the same
-- bookWebhookCapture path as every other online payment, so there is exactly one
-- ledger writer and one idempotency key.
--
-- Idempotent and additive.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS payment_links (
  id                   SERIAL PRIMARY KEY,
  -- 24 random bytes, hex. Long enough that guessing is not a threat model.
  token                VARCHAR(48) NOT NULL UNIQUE,
  tenant_id            INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id) ON DELETE CASCADE,
  student_id           INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  batch_id             INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  -- The amount being asked for, before the platform charge. The payable total
  -- is computed at order time by paymentChargeService, exactly like every other
  -- checkout, so the fee and GST cannot drift between paths.
  amount               NUMERIC(10,2) NOT NULL CHECK (amount > 0),
  note                 VARCHAR(255),
  status               VARCHAR(16) NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active', 'paid', 'cancelled', 'expired')),
  created_by           INTEGER REFERENCES users(id) ON DELETE SET NULL,
  expires_at           TIMESTAMPTZ NOT NULL,
  paid_at              TIMESTAMPTZ,
  razorpay_order_id    VARCHAR(64),
  razorpay_payment_id  VARCHAR(64),
  payment_id           INTEGER REFERENCES payments(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE payment_links IS
  'Tokenised, expiring, single-student payment links. The link grants no product access; it only carries attribution for a Razorpay order.';

CREATE INDEX IF NOT EXISTS idx_payment_links_tenant_status
  ON payment_links (tenant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_links_student
  ON payment_links (student_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_links_batch
  ON payment_links (batch_id, created_at DESC)
  WHERE batch_id IS NOT NULL;

COMMIT;
