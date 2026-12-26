-- ============================================================================
-- 014_metering.sql — plan-limit enforcement: a per-tenant usage ledger,
-- durable per-recording expiry, and an outbox dedup key.
--
-- Why this migration exists: 011_tenancy.sql put the price book's caps on the
-- `tenants` row (max_students / max_branches / max_concurrent_rooms /
-- max_students_per_room / storage_gb / replay_retention_days), and nothing has
-- ever read them. REVENUE_MODEL_AND_UNIT_ECONOMICS.md §4.1 sells 250/500 GB
-- storage and 14/30/45-day replay; the code shipped one global 48-hour policy
-- and no storage accounting at all. A limit nobody measures is not a limit —
-- it is a discount — and on a shared box one oversized institute can fill the
-- disk that every co-located tenant is paying for.
--
-- Three objects, each with a specific job:
--
--   1. tenant_usage — ONE row per tenant per day. Counter columns are daily
--      accruals (bytes, minutes, messages); gauge columns (storage_bytes,
--      students, branches, peak_concurrent_rooms) are snapshots written by the
--      nightly recompute. Accrual vs gauge is the split because a cap on
--      *seats* is a state question ("how many does the tenant have right now")
--      while a cap on *egress* is a flow question ("how much did today use").
--      Collapsing the two into one column type is what makes usage reports lie.
--
--      ALL COUNTERS ARE INTEGER. Bytes are stored as whole bytes in BIGINT,
--      minutes as whole minutes, hours as whole hours — never NUMERIC, never a
--      float. Same rule as utils/money.js (integer paise): GB -> bytes is an
--      exact integer multiply (storage_gb * 1024^3), and a float sum of many
--      GB-sized values drifts in the last bits, which is exactly the drift you
--      do not want when the number is on an invoice.
--
--   2. class_recordings.retention_days / .expires_at — the retention tier
--      frozen onto the row at write time. Nullable on purpose: 014 must not
--      depend on webhookController/recordingSyncService being converted first.
--      The purge therefore always computes from COALESCE(expires_at,
--      created_at + the tenant's current tier), so enforcement is correct for
--      legacy rows the moment this migration runs, and the nightly recompute
--      backfills the columns underneath it.
--
--   3. email_outbox.dedup_key + email_outbox_dedup_key() — the identity of a
--      queued message, derived in SQL so it is deterministic by construction
--      (JSONB normalises key order, so {a,b} and {b,a} hash the same). Without
--      it, a retried controller action queues the same parent two fee reminders
--      and the ledger cannot tell a duplicate from a second installment.
--
-- Enforcement lives in services/quotaService.js and is deliberately asymmetric:
-- disk-consuming actions FAIL CLOSED (an extra MP4 on a full volume damages
-- every other tenant), while anything on the path to a live class FAILS OPEN
-- (a metering outage must never lock an institute out of teaching today).
--
-- Division of labour with the two migrations that landed beside this one, so
-- the same limit is never counted two ways:
--   * 012_media_nodes + services/mediaAdmission.js already ADMIT rooms against
--     max_concurrent_rooms / max_students_per_room from the media_bookings
--     ledger. quotaService never refuses a class: it meters room_minutes and
--     reports peak_concurrent_rooms for the nightly rollup, and its
--     concurrent_rooms check is a read model, not the gate.
--   * 013_ai + ai_budget are the AUTHORITY for AI ceilings (integer paise).
--     tenant_usage.ai_requests is a rollup of ai_usage.requests, nothing more.
--
-- Rollout safety: 014 does NOT retroactively lock anyone out. Tenant 1 — the
-- institute that was already running before caps existed — gets a 30-day grace
-- window, so the first effect of this migration is measurement, not an angry
-- phone call. `quota_enforced` is the per-tenant kill switch for the same
-- reason (a chain customer on a bespoke deal, a tenant being migrated).
--
-- Idempotent: re-applying is a no-op. Applied by src/migrations/runner.js on
-- every boot, and by scripts/validate-migrations.mjs against real Postgres.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. THE DAILY USAGE LEDGER
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenant_usage (
  id                 SERIAL PRIMARY KEY,
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  day                DATE    NOT NULL,

  -- Daily accruals (recordUsage() increments these).
  bytes_recordings   BIGINT  NOT NULL DEFAULT 0,
  bytes_uploads      BIGINT  NOT NULL DEFAULT 0,
  room_hours         INTEGER NOT NULL DEFAULT 0,   -- whole hours only; the fraction lives in room_minutes
  room_minutes       INTEGER NOT NULL DEFAULT 0,   -- sum of room-occupancy minutes for the day
  live_minutes       INTEGER NOT NULL DEFAULT 0,   -- sum of actual_duration_minutes for completed classes
  sessions_started   INTEGER NOT NULL DEFAULT 0,   -- rooms opened, whatever the outcome
  emails_sent        INTEGER NOT NULL DEFAULT 0,
  whatsapp_sent      INTEGER NOT NULL DEFAULT 0,
  -- Rollup of ai_usage.requests (013). aiService/ai_budget is the AUTHORITY for
  -- AI ceilings and spends integer paise; this column exists so the fleet
  -- report has one row per tenant per day without joining the spend ledger.
  ai_requests        INTEGER NOT NULL DEFAULT 0,

  -- Gauges (writeUsageSnapshot()/nightly recompute SET these, they do not add).
  storage_bytes      BIGINT  NOT NULL DEFAULT 0,   -- recordings + study materials, live at snapshot time
  students           INTEGER NOT NULL DEFAULT 0,   -- non-demo, active student seats
  branches           INTEGER NOT NULL DEFAULT 0,
  peak_concurrent_rooms INTEGER NOT NULL DEFAULT 0,
  recordings_new     INTEGER NOT NULL DEFAULT 0,   -- rows created today (upsell signal, not a cap)
  recordings_purged  INTEGER NOT NULL DEFAULT 0,   -- rows the retention sweep deleted today
  bytes_purged       BIGINT  NOT NULL DEFAULT 0,

  -- Quota rejections: the number the price book needs to know who to upsell.
  denials            INTEGER NOT NULL DEFAULT 0,
  last_denial_resource VARCHAR(40),
  last_denial_reason VARCHAR(120),
  last_denied_at     TIMESTAMPTZ,

  -- Set by the nightly recompute; NULL means "this row is live increments only".
  computed_at        TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),

  -- The upsert key quotaService.recordUsage() relies on. This one constraint also
  -- serves tenant+day lookups (btree leading column is tenant_id), so there is
  -- deliberately no second index on those two columns.
  CONSTRAINT uq_tenant_usage_tenant_day UNIQUE (tenant_id, day),
  CONSTRAINT chk_tenant_usage_day CHECK (day <= CURRENT_DATE + 1),
  CONSTRAINT chk_tenant_usage_counters_nonneg CHECK (
          bytes_recordings >= 0 AND bytes_uploads >= 0
      AND room_hours >= 0 AND room_minutes >= 0 AND live_minutes >= 0
      AND sessions_started >= 0 AND emails_sent >= 0 AND whatsapp_sent >= 0
      AND ai_requests >= 0
  ),
  CONSTRAINT chk_tenant_usage_gauges_nonneg CHECK (
          storage_bytes >= 0 AND students >= 0 AND branches >= 0
      AND peak_concurrent_rooms >= 0 AND recordings_new >= 0
      AND recordings_purged >= 0 AND bytes_purged >= 0 AND denials >= 0
  )
);

-- Cross-tenant daily report ("what did the fleet use on the 3rd") filters on
-- day alone; every per-tenant read goes through the UNIQUE key above.
CREATE INDEX IF NOT EXISTS idx_tenant_usage_day ON tenant_usage(day);

COMMENT ON TABLE tenant_usage IS
  'Per-tenant per-day metering ledger: daily accruals + nightly gauges. The row a plan-limit check reads.';
COMMENT ON COLUMN tenant_usage.room_hours IS
  'Whole room-hours. Fractional occupancy is carried in room_minutes so no byte/hour figure in this table is ever a float.';
COMMENT ON COLUMN tenant_usage.storage_bytes IS
  'Gauge, written by the nightly recompute: class_recordings + study_materials file sizes. Live checks use quotaService.storageBytesUsed() instead of this column.';
COMMENT ON COLUMN tenant_usage.denials IS
  'How often this tenant hit a paid limit today — the upsell/overage signal, and the evidence when they claim they never did.';

-- ----------------------------------------------------------------------------
-- 2. RETENTION MADE DURABLE ON THE RECORDING ROW
-- ----------------------------------------------------------------------------
ALTER TABLE class_recordings ADD COLUMN IF NOT EXISTS retention_days INTEGER;
ALTER TABLE class_recordings ADD COLUMN IF NOT EXISTS expires_at     TIMESTAMPTZ;

-- The purge selects per tenant, so the scan must be (tenant_id, expires_at).
CREATE INDEX IF NOT EXISTS idx_recordings_tenant_expires
  ON class_recordings(tenant_id, expires_at);

COMMENT ON COLUMN class_recordings.retention_days IS
  'The replay_retention_days tier this recording was created under. NULL = legacy row; the purge falls back to the tenant''s current tier.';
COMMENT ON COLUMN class_recordings.expires_at IS
  'Absolute end of the replay window. Downgrading a tenant must not silently pull a recording out from under a student mid-window, so the value is frozen at write time when known.';

-- Backfill legacy rows against their own tenant's tier. Rows whose tenant_id has
-- no tenants row keep expires_at NULL and are handled by the default tier at
-- purge time (see quotaService.DEFAULT_LIMITS.replay_retention_days).
UPDATE class_recordings cr
   SET retention_days = t.replay_retention_days,
       expires_at = cr.created_at + make_interval(days => t.replay_retention_days)
  FROM tenants t
 WHERE t.id = cr.tenant_id
   AND cr.expires_at IS NULL
   AND cr.created_at IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 3. OUTBOX DEDUP KEY (identity of a queued message)
-- ----------------------------------------------------------------------------
ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS dedup_key VARCHAR(64);

-- IMMUTABLE, so it is usable in a generated column or an index expression later.
-- md5() of a pipe-joined canonical projection of the message identity. JSONB is
-- stored key-normalised, so two callers that built the same payload in a
-- different key order produce the same key — which is the whole point.
--
-- The day is part of the key on purpose: the cap being enforced is "this exact
-- message to this exact recipient once per day", not "once ever". A monthly fee
-- reminder must survive; the retried duplicate from five seconds ago must not.
CREATE OR REPLACE FUNCTION email_outbox_dedup_key(
  p_user_id    INTEGER,
  p_to_address TEXT,
  p_template   TEXT,
  p_category   TEXT,
  p_payload    JSONB,
  p_day        DATE
) RETURNS VARCHAR(64)
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT md5(concat_ws('|',
    COALESCE(p_user_id::text, ''),
    lower(btrim(COALESCE(p_to_address, ''))),
    COALESCE(p_template, ''),
    COALESCE(p_category, ''),
    COALESCE(p_payload::text, '{}'),
    COALESCE(p_day::text, '')
  ))::varchar(64)
$$;

COMMENT ON FUNCTION email_outbox_dedup_key(INTEGER, TEXT, TEXT, TEXT, JSONB, DATE) IS
  'Deterministic identity of one queued message: (user, recipient, template, category, payload, day). Feeds email_outbox.dedup_key so a retried action collapses instead of double-mailing.';

-- Partial unique: NULL keys (every pre-014 row, and any caller that has not
-- been converted yet) are excluded, so this cannot fail on existing data.
-- Queue writers target it with
--   ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING
-- or the untargeted ON CONFLICT DO NOTHING form.
--
-- SUPERSEDED BY 015_email_tenant.sql, which drops this index and re-creates the
-- uniqueness as (tenant_id, dedup_key) — two institutes mailing the same
-- recipient the same template on the same day are two legitimate messages, not
-- a duplicate. The function below is what both indexes are built from, and it
-- takes the day rather than the tenant so the ordering does not matter.
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_outbox_dedup
  ON email_outbox(dedup_key)
 WHERE dedup_key IS NOT NULL;

-- The outbox is tenant data and it was not carrying the axis (010 predates the
-- tenancy list in 011, so it was never converted). Without this column the
-- per-tenant emails_sent meter can only be counted platform-wide, and "Bulk
-- communication pack — credits at cost" is a per-institute number.
-- ADD COLUMN IF NOT EXISTS: harmless if a parallel migration gets here first.
ALTER TABLE email_outbox
  ADD COLUMN IF NOT EXISTS tenant_id INTEGER REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1;

UPDATE email_outbox SET tenant_id = 1 WHERE tenant_id IS NULL;

-- The metering read is "what did this tenant send today".
CREATE INDEX IF NOT EXISTS idx_email_outbox_tenant_created
  ON email_outbox(tenant_id, created_at DESC);

COMMENT ON COLUMN email_outbox.tenant_id IS
  'Row-level tenancy axis for the outbound ledger: the meter emails_sent counts against.';

-- ----------------------------------------------------------------------------
-- 4. TWO COLUMNS THE ENFORCEMENT POINTS NEED ON THE PLAN ROW
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_name = 'tenants' AND column_name = 'quota_enforced') THEN
    ALTER TABLE tenants ADD COLUMN quota_enforced BOOLEAN NOT NULL DEFAULT true;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_name = 'tenants' AND column_name = 'quota_grace_until') THEN
    ALTER TABLE tenants ADD COLUMN quota_grace_until TIMESTAMPTZ;
  END IF;
END $$;

COMMENT ON COLUMN tenants.quota_enforced IS
  'Per-tenant kill switch (false = measure but never reject). For a bespoke deal or a tenant mid-migration.';
COMMENT ON COLUMN tenants.quota_grace_until IS
  'Hard caps are advisory until this instant. Lets an institute that is already over a cap keep operating while it buys the add-on instead of being cut off by an upgrade.';

-- The pre-existing single-tenant install is, by definition, already past limits
-- it never agreed to. 30 days of grace, measured not blocked.
UPDATE tenants
   SET quota_grace_until = NOW() + INTERVAL '30 days'
 WHERE id = 1
   AND quota_grace_until IS NULL;

-- ----------------------------------------------------------------------------
-- 5. THE FLEET-LEVEL REPORT (who to upsell, and whether we can bill them)
-- ----------------------------------------------------------------------------
-- One row per tenant: the cap, the live gauge, and the ratio. This is the query
-- behind "Extra recording storage ₹99/100 GB" and "Extended retention": without
-- it those add-ons are sold on a hunch.
-- Cap vs live gauge, newest ledger row attached. Every gauge predicate here is
-- the SAME predicate quotaService uses, so the report and the enforcement path
-- can never disagree about what a "seat" or "branch" is.
CREATE OR REPLACE VIEW v_tenant_quota_status AS
SELECT
  t.id                                              AS tenant_id,
  t.name,
  t.plan,
  t.status,
  t.storage_gb,
  t.storage_gb::BIGINT * 1024 * 1024 * 1024         AS storage_limit_bytes,
  COALESCE(rec.bytes, 0) + COALESCE(mat.bytes, 0)   AS storage_bytes_used,
  t.max_students,
  COALESCE(stu.n, 0)                                AS students_used,
  t.max_branches,
  COALESCE(br.n, 0)                                 AS branches_used,
  t.max_concurrent_rooms,
  COALESCE(u.peak_concurrent_rooms, 0)              AS rooms_peak_used,
  t.replay_retention_days,
  COALESCE(u.denials, 0)                            AS denials_today,
  u.day                                             AS usage_day,
  u.computed_at                                     AS usage_computed_at
FROM tenants t
LEFT JOIN (
  SELECT tenant_id, SUM(COALESCE(file_size, 0))::BIGINT AS bytes
    FROM class_recordings GROUP BY tenant_id
) rec ON rec.tenant_id = t.id
LEFT JOIN (
  SELECT tenant_id, SUM(COALESCE(file_size, 0))::BIGINT AS bytes
    FROM study_materials GROUP BY tenant_id
) mat ON mat.tenant_id = t.id
LEFT JOIN (
  SELECT tenant_id, COUNT(*)::INT AS n
    FROM users
   WHERE role = 'student' AND is_active = true AND COALESCE(is_demo, false) = false
   GROUP BY tenant_id
) stu ON stu.tenant_id = t.id
LEFT JOIN (
  SELECT tenant_id, COUNT(*)::INT AS n FROM branches WHERE is_active = true GROUP BY tenant_id
) br ON br.tenant_id = t.id
LEFT JOIN LATERAL (
  SELECT day, denials, peak_concurrent_rooms, computed_at
    FROM tenant_usage x
   WHERE x.tenant_id = t.id
   ORDER BY x.day DESC
   LIMIT 1
) u ON TRUE;

COMMENT ON VIEW v_tenant_quota_status IS
  'Cap vs live usage per tenant, newest ledger row attached. The storage/seat/retention add-on pipeline reads this.';

COMMIT;
