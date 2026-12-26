-- ============================================================
-- 010_email_comms.sql — Outbound email: consent + delivery ledger
--
-- Why this exists now: the DPDP Act 2023 consent duties begin 13 Nov 2026 (full
-- duties 13 May 2027). Outbound lifecycle mail is already promised in the sales
-- manual §8.2, so the consent record has to be written before the volume is, and
-- "we never stored whether the student agreed" is not a defensible answer.
--
-- Two tables, deliberately separate:
--   communication_preferences  = what the user said (per user x channel x category)
--   email_outbox              = what we did about it (queue + audit trail)
--
-- A row in email_outbox with status 'suppressed' is the proof that a suppression
-- rule was honoured BEFORE the send, which is the thing an auditor asks for.
-- ============================================================

-- ------------------------------------------------------------
-- 1. CONSENT: one row per user x channel x category.
--    Absence of a row is NOT "off" for transactional mail — see the code
--    defaults in src/email/preferences.js. We do not mass-INSERT a row per
--    existing student: that would be fabricating a consent record for people who
--    never saw a preference screen.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS communication_preferences (
  id              SERIAL PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel         VARCHAR(20) NOT NULL DEFAULT 'email',
  category        VARCHAR(40) NOT NULL,
  enabled         BOOLEAN NOT NULL DEFAULT true,
  -- Where the decision came from. 'system_default' rows are the ones created when
  -- a user first opens the preference screen; they are not evidence of consent.
  consent_source  VARCHAR(40) NOT NULL DEFAULT 'system_default',
  -- When that decision was recorded. Whether it is *real* consent is told by
  -- consent_source, not by this column.
  consented_at    TIMESTAMP DEFAULT NOW(),
  updated_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT uq_comm_pref_user_channel_category UNIQUE (user_id, channel, category),
  CONSTRAINT chk_comm_pref_channel CHECK (channel IN ('email', 'whatsapp', 'push')),
  CONSTRAINT chk_comm_pref_category CHECK (category IN (
    'transactional', 'security', 'fee', 'academic', 'announcement', 'engagement'
  )),
  -- Kept in step with CONSENT_SOURCES in src/email/preferences.js: both the
  -- in-app comms screen and the mail preference page write here.
  CONSTRAINT chk_comm_pref_source CHECK (consent_source IN (
    'signup_form', 'enrollment_form', 'admin_import', 'preference_screen',
    'unsubscribe_link', 'user_ui', 'one_click_unsubscribe', 'system_default'
  )),
  -- Receipts, credentials and security alerts must stay deliverable. A student
  -- who "unsubscribes" still gets the payment confirmation. The CHECK makes that
  -- a database fact, not a code convention that a future endpoint can undo.
  CONSTRAINT chk_comm_pref_transactional_always_on
    CHECK (NOT (category IN ('transactional', 'security') AND enabled = FALSE))
);

CREATE INDEX IF NOT EXISTS idx_comm_pref_user ON communication_preferences(user_id, channel);
CREATE INDEX IF NOT EXISTS idx_comm_pref_category ON communication_preferences(category, enabled);

COMMENT ON TABLE communication_preferences IS
  'DPDP Act 2023 consent record for outbound channels: one row per user x channel x category.';
COMMENT ON CONSTRAINT chk_comm_pref_transactional_always_on ON communication_preferences IS
  'Transactional and security mail cannot be switched off, by any caller or admin UI.';

-- ------------------------------------------------------------
-- 2. OUTBOX: record first, then attempt, then update.
--    Nothing sends without a row here, so a mail is either delivered, failed
--    (and retried) or suppressed — never silently lost.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_outbox (
  id               SERIAL PRIMARY KEY,
  -- Nullable: a demo prospect who has not been provisioned yet has no user row,
  -- and an institute contact address is not a platform user.
  user_id          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  to_address       VARCHAR(255) NOT NULL,
  template         VARCHAR(60) NOT NULL,
  category         VARCHAR(40) NOT NULL DEFAULT 'transactional',
  subject          VARCHAR(255),
  -- { data, attachments, userId, ... } — rendered at SEND time, not queue time,
  -- so a wording fix reaches mail that is still sitting in the queue.
  payload          JSONB NOT NULL DEFAULT '{}'::jsonb,
  status           VARCHAR(20) NOT NULL DEFAULT 'pending',
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT,
  -- Backoff gate for the drain worker; NULL means "due now".
  next_attempt_at  TIMESTAMP,
  created_at       TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sent_at          TIMESTAMP,
  CONSTRAINT chk_email_outbox_status CHECK (status IN ('pending', 'sent', 'failed', 'suppressed')),
  CONSTRAINT chk_email_outbox_attempts CHECK (attempts >= 0),
  CONSTRAINT chk_email_outbox_category CHECK (category IN (
    'transactional', 'security', 'fee', 'academic', 'announcement', 'engagement'
  ))
);

-- The drain worker's claim query: pending rows whose backoff has elapsed.
CREATE INDEX IF NOT EXISTS idx_email_outbox_pending
  ON email_outbox(created_at)
  WHERE status = 'pending';
-- Ops queries ("what happened today") filter on status then read time.
CREATE INDEX IF NOT EXISTS idx_email_outbox_status_created
  ON email_outbox(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_outbox_template_created
  ON email_outbox(template, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_outbox_user
  ON email_outbox(user_id)
  WHERE user_id IS NOT NULL;

COMMENT ON TABLE email_outbox IS
  'Outbound email queue and delivery ledger: one row per recipient message.';
