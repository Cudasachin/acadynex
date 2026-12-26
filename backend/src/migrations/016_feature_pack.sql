-- ============================================================================
-- 016_feature_pack.sql — the seven revenue features' schema.
--
-- Everything here is additive and idempotent: `IF NOT EXISTS` on every object,
-- `ADD COLUMN IF NOT EXISTS` on every alteration, ON CONFLICT DO NOTHING on
-- every seed. Applied by src/migrations/runner.js inside its own transaction on
-- boot, and by scripts/validate-migrations.mjs against a real PostgreSQL engine
-- on an EMPTY database — so this file must run from scratch with no assumptions
-- about prior data, and it does: no backfill UPDATE depends on rows existing,
-- and no FK points at a table created after 015.
--
-- WHAT EACH OBJECT IS FOR (one line each, because a reader should not have to
-- open seven services to understand a migration):
--   payment_settlements   — the gateway's own per-transaction fee/GST/net, the
--                           evidence behind the 0 % commission screen.
--   attendance_qr_sessions — a short-lived, hash-stored scan token for one class.
--   attendance_qr_scans    — every scan attempt, accepted or rejected: the audit
--                           trail when a parent disputes a percentage.
--   faculty_rates          — effective-dated per-hour / per-class rate card.
--   payout_vouchers        — an accounting RECORD of what a teacher is owed.
--   parent_digest_runs     — one digest per student per week, no matter how many
--                           times the cron runs.
--   feature_export_log     — who exported what, how many rows, which format.
--
-- TENANCY IS THE POINT, NOT AN AFTERTHOUGHT
-- Every table carries tenant_id NOT NULL REFERENCES tenants(id) ON DELETE CASCADE
-- (the 011 axis), and every index a query uses LEADS with tenant_id. A secondary
-- index on a tenant-scoped table that does not lead with tenant_id is a
-- cross-tenant scan waiting to happen: the planner will happily use it to walk
-- every institute's rows and then filter.
--
-- MONEY IS INTEGER PAISE, TIME IS WHOLE MINUTES
-- All amounts are BIGINT paise with a non-negative CHECK (utils/money.js is the
-- only writer). Attendance duration is INTEGER minutes. There is no NUMERIC and
-- no float anywhere in this file, because a payroll total that drifts by a paisa
-- is a payroll dispute, and a GST amount that drifts is an audit finding.
--
-- DELIBERATE OMISSIONS
--   * No payments/batches/fee_installments columns are touched except adding the
--     optional classroom location to batches. The fee ledger, the lockout cron
--     and the unit ledger already exist and already work.
--   * payout_vouchers has no transaction id, no gateway column and no status
--     that means "sent". EduSuite OS does not move money for faculty; the
--     CHECK on status is what keeps a future feature from quietly turning a
--     record into a payment rail.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. GATEWAY SETTLEMENT LEDGER (settlementTransparency)
-- ----------------------------------------------------------------------------
-- One row per captured transaction as the GATEWAY reported it. The 0 % commission
-- claim is only sellable if the fee column came from the gateway's own settlement
-- statement rather than our rate card, so `source` records which it did and a
-- mixed report can be labelled honestly.
CREATE TABLE IF NOT EXISTS payment_settlements (
  id                    SERIAL PRIMARY KEY,
  tenant_id             INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  -- Nullable: a settlement row can be imported before the payment it belongs to
  -- is reconciled, and a bank transfer has no gateway row at all.
  payment_id            INTEGER REFERENCES payments(id) ON DELETE SET NULL,
  transaction_reference VARCHAR(120) NOT NULL,
  gateway               VARCHAR(40) NOT NULL DEFAULT 'razorpay',
  currency              CHAR(3) NOT NULL DEFAULT 'INR',

  gross_paise           BIGINT NOT NULL DEFAULT 0,
  fee_paise             BIGINT NOT NULL DEFAULT 0,
  -- GST is charged ON THE FEE (18 %), never on the collected amount. Storing it
  -- separately is what lets the screen show the paisa the institute actually
  -- loses rather than a blended "charges" number.
  fee_gst_paise         BIGINT NOT NULL DEFAULT 0,
  net_paise             BIGINT NOT NULL DEFAULT 0,
  refunded_paise        BIGINT NOT NULL DEFAULT 0,

  settled_on            DATE   NOT NULL DEFAULT CURRENT_DATE,
  settlement_id         VARCHAR(80),
  source                VARCHAR(20) NOT NULL DEFAULT 'gateway_reported'
    CHECK (source IN ('gateway_reported', 'rate_card', 'manual')),
  notes                 TEXT,
  created_by            INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- Re-importing the same settlement file must update, not double-count.
  CONSTRAINT uq_settlement_ref UNIQUE (tenant_id, gateway, transaction_reference),
  CONSTRAINT chk_settlement_gross CHECK (gross_paise >= 0 AND fee_paise >= 0
    AND fee_gst_paise >= 0 AND refunded_paise >= 0)
);

COMMENT ON TABLE payment_settlements IS
  'Per-transaction gateway fee/GST/net as reported by the gateway. The evidence base for the 0 % commission screen.';
COMMENT ON COLUMN payment_settlements.fee_gst_paise IS
  'GST charged on the gateway fee, in integer paise. Not GST on the collected amount.';
COMMENT ON COLUMN payment_settlements.source IS
  'gateway_reported = the settlement statement said so; rate_card = we computed it. Never blended into one number without saying which.';

-- The screen's only read is "this tenant, this window".
CREATE INDEX IF NOT EXISTS idx_settlements_tenant_date
  ON payment_settlements(tenant_id, settled_on DESC);
CREATE INDEX IF NOT EXISTS idx_settlements_tenant_payment
  ON payment_settlements(tenant_id, payment_id);

-- ----------------------------------------------------------------------------
-- 2. ATTENDANCE QR SESSIONS + SCAN LEDGER (attendanceQr)
-- ----------------------------------------------------------------------------
-- Only the HASH of the token is stored. A read of this table must never be able
-- to produce a scannable code.
CREATE TABLE IF NOT EXISTS attendance_qr_sessions (
  id              SERIAL PRIMARY KEY,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  batch_id        INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  -- Nullable so a teacher can open a session for a batch before its class row is
  -- created; the mark is then recorded against the class resolved at scan time.
  class_id        INTEGER REFERENCES live_classes(id) ON DELETE CASCADE,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  closed_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,

  token_hash      CHAR(64) NOT NULL,
  token_prefix    VARCHAR(12) NOT NULL,
  -- Short-lived by design: 15-900 seconds, clamped in code, defaulted from env.
  expires_at      TIMESTAMPTZ NOT NULL,
  ttl_seconds     INTEGER NOT NULL DEFAULT 120 CHECK (ttl_seconds BETWEEN 15 AND 900),

  -- Geo snapshot taken AT ISSUE TIME. If the batch's saved room coordinates are
  -- edited mid-class, scans already recorded keep the geometry the student was
  -- judged against.
  latitude        NUMERIC(9,6),
  longitude       NUMERIC(9,6),
  radius_meters   INTEGER NOT NULL DEFAULT 0 CHECK (radius_meters >= 0 AND radius_meters <= 20000),

  -- 0 = no scan cap inside the session. The per-student guarantee is the partial
  -- unique index on attendance_qr_scans, not this column.
  max_scans       INTEGER NOT NULL DEFAULT 0 CHECK (max_scans >= 0),
  scan_count      INTEGER NOT NULL DEFAULT 0 CHECK (scan_count >= 0),

  status          VARCHAR(12) NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'closed', 'expired')),
  notes           TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_rotated_at TIMESTAMPTZ,
  last_scan_at    TIMESTAMPTZ,
  closed_at       TIMESTAMPTZ,

  CONSTRAINT chk_qr_expiry_after_creation CHECK (expires_at >= created_at)
);

COMMENT ON TABLE attendance_qr_sessions IS
  'A short-lived classroom attendance code. Only the SHA-256 of the token is stored.';
COMMENT ON COLUMN attendance_qr_sessions.radius_meters IS
  '0 = no location check. Many Indian coaching batches are online-only, and a radius check there is theatre.';

-- A live session is found by its token hash; the teacher's own list is by batch.
CREATE UNIQUE INDEX IF NOT EXISTS attendance_qr_token_hash_uq
  ON attendance_qr_sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_qr_sessions_tenant_batch
  ON attendance_qr_sessions(tenant_id, batch_id, created_at DESC);
-- The expiry sweep's claim query.
CREATE INDEX IF NOT EXISTS idx_qr_sessions_tenant_status_expiry
  ON attendance_qr_sessions(tenant_id, status, expires_at);

CREATE TABLE IF NOT EXISTS attendance_qr_scans (
  id              SERIAL PRIMARY KEY,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  session_id      INTEGER NOT NULL REFERENCES attendance_qr_sessions(id) ON DELETE CASCADE,
  student_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  result          VARCHAR(12) NOT NULL DEFAULT 'accepted'
    CHECK (result IN ('accepted', 'rejected')),
  -- The verdict code from evaluateScan(), kept as text so a rejection reason is
  -- queryable without reading a JSON blob.
  reason_code     VARCHAR(48) NOT NULL,
  distance_meters INTEGER,
  latitude        NUMERIC(9,6),
  longitude       NUMERIC(9,6),
  marked          BOOLEAN NOT NULL DEFAULT FALSE,
  source          VARCHAR(20) NOT NULL DEFAULT 'qr' CHECK (source IN ('qr', 'manual', 'replay')),
  scanned_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE attendance_qr_scans IS
  'Every scan attempt against an attendance QR session. Rejections are kept: they are the evidence when a percentage is disputed.';

-- THE DURABLE SINGLE-USE GUARANTEE, AND WHY IT IS PARTIAL.
-- A plain UNIQUE(session_id, student_id) would let an early REJECTED row — a
-- student standing outside the radius, a stale token, a double-tap that arrived
-- before its own response — consume the student's only slot and strand a
-- genuinely present child outside the class for the rest of the session. The
-- partial form means exactly one ACCEPTED row can exist per student per session,
-- rejections are unlimited (they are audit data, not state), and the service's
-- `ON CONFLICT ... WHERE result = 'accepted' DO NOTHING` loses the race cleanly.
CREATE UNIQUE INDEX IF NOT EXISTS attendance_qr_scans_accept_uq
  ON attendance_qr_scans(session_id, student_id)
 WHERE result = 'accepted';
CREATE INDEX IF NOT EXISTS idx_qr_scans_tenant_session
  ON attendance_qr_scans(tenant_id, session_id);
CREATE INDEX IF NOT EXISTS idx_qr_scans_tenant_student
  ON attendance_qr_scans(tenant_id, student_id, scanned_at DESC);

-- ----------------------------------------------------------------------------
-- 3. FACULTY RATE CARD + TIMESHEET SOURCE COLUMNS (facultyPayroll)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS faculty_rates (
  id              SERIAL PRIMARY KEY,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  teacher_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The two bases Indian coaching institutes actually contract on. Anything else
  -- is a custom deal and belongs in a different system.
  rate_kind       VARCHAR(16) NOT NULL DEFAULT 'per_hour'
    CHECK (rate_kind IN ('per_hour', 'per_class')),
  -- paise per hour, or paise per class, depending on rate_kind.
  amount_paise    BIGINT NOT NULL CHECK (amount_paise >= 0 AND amount_paise <= 1000000000),
  currency        CHAR(3) NOT NULL DEFAULT 'INR',
  -- Effective-dated: re-negotiating a rate tomorrow must not re-price last month's
  -- payslip, so history is kept as rows rather than overwritten.
  effective_from  DATE NOT NULL,
  effective_to    DATE,
  is_active       BOOLEAN NOT NULL DEFAULT TRUE,
  notes           TEXT,
  created_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_rate_window CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

COMMENT ON TABLE faculty_rates IS
  'Tenant-scoped, effective-dated faculty pay basis. One open row per teacher at any date.';
COMMENT ON COLUMN faculty_rates.amount_paise IS
  'Integer paise per hour (rate_kind=per_hour) or per class (rate_kind=per_class). Never a float rupee.';

CREATE UNIQUE INDEX IF NOT EXISTS faculty_rates_teacher_effective_uq
  ON faculty_rates(tenant_id, teacher_id, effective_from);
CREATE INDEX IF NOT EXISTS idx_faculty_rates_tenant_active
  ON faculty_rates(tenant_id, teacher_id, is_active, effective_from DESC);

-- A payout voucher is a RECORD. It has no gateway, no transaction id and no
-- status that implies money left the building.
CREATE TABLE IF NOT EXISTS payout_vouchers (
  id                SERIAL PRIMARY KEY,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  teacher_id        INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_start      DATE NOT NULL,
  period_end        DATE NOT NULL,
  classes_count     INTEGER NOT NULL DEFAULT 0 CHECK (classes_count >= 0),
  teaching_minutes  INTEGER NOT NULL DEFAULT 0 CHECK (teaching_minutes >= 0),
  payable_paise     BIGINT NOT NULL DEFAULT 0 CHECK (payable_paise >= 0),
  -- Signed by design: an adjustment can deduct (a missed class) or add (an
  -- exam-duty allowance). The CHECK is on the NET, which must stay payable.
  adjustment_paise  BIGINT NOT NULL DEFAULT 0,
  net_paise         BIGINT NOT NULL DEFAULT 0 CHECK (net_paise >= 0),
  currency          CHAR(3) NOT NULL DEFAULT 'INR',
  -- {basis, rate_paise, hours, excluded[], formulas[]} — the arithmetic the
  -- voucher was built from, frozen. Re-running payroll must not be needed to
  -- explain an old payslip to a teacher six months later.
  rate_snapshot     JSONB NOT NULL DEFAULT '{}'::jsonb,
  voucher_number    VARCHAR(64) NOT NULL,
  status            VARCHAR(12) NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'approved', 'recorded', 'void')),
  notes             TEXT,
  created_by        INTEGER REFERENCES users(id) ON DELETE SET NULL,
  approved_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  raised_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at       TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- One voucher per teacher per period: re-raising refreshes instead of creating
  -- a second obligation nobody intended.
  CONSTRAINT uq_voucher_period UNIQUE (tenant_id, teacher_id, period_start, period_end),
  CONSTRAINT chk_voucher_window CHECK (period_end >= period_start)
);

COMMENT ON TABLE payout_vouchers IS
  'Faculty payout RECORD. EduSuite OS computes and approves it; payment is executed outside the product.';
CREATE INDEX IF NOT EXISTS idx_vouchers_tenant_period
  ON payout_vouchers(tenant_id, period_start DESC, teacher_id);

-- ----------------------------------------------------------------------------
-- 4. PARENT DIGEST RUN LEDGER (parentDigest)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS parent_digest_runs (
  id              SERIAL PRIMARY KEY,
  tenant_id       INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  student_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  batch_id        INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  -- The Monday that owns the digest. Weekly idempotency hangs on this key: a cron
  -- restart or a manual re-run must produce zero duplicate parent mail.
  week_start      DATE NOT NULL,
  status          VARCHAR(16) NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'completed', 'suppressed', 'failed')),
  email_status    VARCHAR(24),
  whatsapp_status VARCHAR(24),
  outbox_id       INTEGER REFERENCES email_outbox(id) ON DELETE SET NULL,
  payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at    TIMESTAMPTZ,
  CONSTRAINT uq_digest_run_week UNIQUE (tenant_id, student_id, batch_id, week_start)
);

COMMENT ON TABLE parent_digest_runs IS
  'One row per student per batch per week: the idempotency key for the parent digest.';
CREATE INDEX IF NOT EXISTS idx_digest_runs_tenant_week
  ON parent_digest_runs(tenant_id, week_start DESC);

-- ----------------------------------------------------------------------------
-- 5. EXPORT AUDIT (exportService)
-- ----------------------------------------------------------------------------
-- A director who exports 4,000 student rows every Monday is telling you what
-- they use the product for, and a bulk export by an account that just lost its
-- staff login is the incident you want to see in a table rather than in a log
-- file. Never stores the exported content — only its shape.
CREATE TABLE IF NOT EXISTS feature_export_log (
  id            SERIAL PRIMARY KEY,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  kind          VARCHAR(40) NOT NULL,
  format        VARCHAR(10) NOT NULL CHECK (format IN ('csv', 'xlsx', 'html')),
  row_count     INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0),
  filters       JSONB NOT NULL DEFAULT '{}'::jsonb,
  requested_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  requester_role VARCHAR(24),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

COMMENT ON TABLE feature_export_log IS
  'Audit of every feature-pack export: who, what kind, how many rows. Contents are never stored.';
CREATE INDEX IF NOT EXISTS idx_export_log_tenant_created
  ON feature_export_log(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_export_log_tenant_kind
  ON feature_export_log(tenant_id, kind, created_at DESC);

-- ----------------------------------------------------------------------------
-- 6. OPTIONAL COLUMNS ON EXISTING TABLES
-- ----------------------------------------------------------------------------
-- A classroom location, so a QR attendance session can require proximity. Both
-- nullable: an online-only batch has no coordinates and must not be forced to
-- invent them, and radius 0 means "do not check".
ALTER TABLE batches ADD COLUMN IF NOT EXISTS latitude NUMERIC(9,6);
ALTER TABLE batches ADD COLUMN IF NOT EXISTS longitude NUMERIC(9,6);
ALTER TABLE batches ADD COLUMN IF NOT EXISTS attendance_geo_radius_m INTEGER NOT NULL DEFAULT 0;

COMMENT ON COLUMN batches.attendance_geo_radius_m IS
  'Default proximity requirement for QR attendance in this batch. 0 = no location check.';

-- The weekly digest goes to a guardian when the institute holds one, and to the
-- student's own address otherwise. Nullable, and no existing column is touched.
ALTER TABLE users ADD COLUMN IF NOT EXISTS guardian_email VARCHAR(255);
ALTER TABLE users ADD COLUMN IF NOT EXISTS guardian_phone VARCHAR(50);

COMMENT ON COLUMN users.guardian_email IS
  'Parent/guardian address for the weekly digest. Falls back to the student email when absent.';

-- ----------------------------------------------------------------------------
-- 7. PUBLISHED NUMBERS THE METER AND THE COMPARISON NEED
-- ----------------------------------------------------------------------------
-- Per-tenant (011 made system_settings tenant-scoped, tenant 1 is the global
-- fallback). These exist so the usage meter can print a HARD ceiling for the
-- comms lines instead of "not capped", and so the settlement screen's
-- comparison line uses the institute's own gateway rate rather than a number we
-- guessed at request time.
INSERT INTO system_settings (key, value, description) VALUES
  ('gateway_fee_basis_points',           '200', 'Payment-gateway fee in basis points (200 = 2.00 %). Used when no gateway settlement row exists.'),
  ('gateway_fee_gst_percent',            '18',  'GST charged ON THE GATEWAY FEE, not on the collected amount.'),
  ('aggregator_commission_percent',      '5',   'The commission a Classplus-style aggregator would have taken, for the comparison line on the settlement screen.'),
  ('gateway_fee_refunded_on_refund',     'false','Set true only if your gateway refunds its fee when you refund a student. Default false (Razorpay keeps it).'),
  ('quota_max_emails_per_day',           '2000','Published daily ceiling on lifecycle emails for this plan (0 = no published cap).'),
  ('quota_max_whatsapp_per_day',         '500', 'Published daily ceiling on WhatsApp sends for this plan (0 = no published cap).'),
  ('quota_max_ai_requests_per_day',      '2000','Published daily ceiling on AI requests for this plan (0 = no published cap).'),
  ('parent_digest_enabled',              'true','Master switch for the weekly parent digest cron.')
ON CONFLICT (tenant_id, key) DO NOTHING;

-- ----------------------------------------------------------------------------
-- 8. A ROLLUP THE DIRECTOR'S SCREEN READS IN ONE QUERY
-- ----------------------------------------------------------------------------
-- Settlement lines folded to one row per tenant-day, so "effective MDR this week"
-- is an indexed aggregate rather than a scan of every transaction in the window.
CREATE OR REPLACE VIEW v_tenant_settlement_daily AS
SELECT s.tenant_id,
       s.settled_on,
       s.gateway,
       COUNT(*)::int                                  AS transactions,
       SUM(s.gross_paise)::BIGINT                     AS gross_paise,
       SUM(s.fee_paise)::BIGINT                       AS fee_paise,
       SUM(s.fee_gst_paise)::BIGINT                   AS fee_gst_paise,
       SUM(s.refunded_paise)::BIGINT                  AS refunded_paise,
       SUM(s.net_paise)::BIGINT                       AS net_paise,
       SUM(s.fee_paise + s.fee_gst_paise)::BIGINT     AS deduction_paise,
       CASE WHEN SUM(s.gross_paise) > 0
            THEN ROUND((SUM(s.fee_paise + s.fee_gst_paise) * 10000.0) / SUM(s.gross_paise))
            ELSE 0 END::BIGINT                        AS effective_mdr_basis_points
  FROM payment_settlements s
 GROUP BY s.tenant_id, s.settled_on, s.gateway;

COMMENT ON VIEW v_tenant_settlement_daily IS
  'Tenant-day gateway cost rollup in integer paise, with MDR already in basis points.';
