-- 036_batch_chat_key.sql
-- Opaque public identifiers for cohort chat, plus per-user read state.
--
-- Chat used to be addressed by the raw serial `batches.id` in the URL. A serial
-- is guessable, so the URL alone invited id scanning; access control now lives
-- server-side, but the link should not advertise "the next cohort is 43".
-- `chat_key` is a random 32-hex opaque key, unique per batch. It is generated
-- for existing rows and used as the column default for batches created later.
--
-- `batch_chat_reads` stores the last time each user opened a cohort chat. It is
-- what makes the hub's unread badge authoritative across devices instead of a
-- per-browser localStorage artefact. Both statements are additive and
-- idempotent: the boot runner applies each filename once, but a restored dump
-- or a manual re-run must not abort server startup.
--
-- The key is deliberately not encrypted: it is a route capability, not a
-- secret, and the server still checks membership on every request.

BEGIN;

ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS chat_key VARCHAR(32);

UPDATE batches
   SET chat_key = md5(random()::text || clock_timestamp()::text || id::text)
 WHERE chat_key IS NULL;

ALTER TABLE batches
  ALTER COLUMN chat_key SET DEFAULT md5(random()::text || clock_timestamp()::text);

UPDATE batches
   SET chat_key = md5(random()::text || clock_timestamp()::text || id::text)
 WHERE chat_key IS NULL;

ALTER TABLE batches
  ALTER COLUMN chat_key SET NOT NULL;

-- A restored dump could contain duplicate keys from a partial run. Re-key the
-- duplicates before the unique index is created so re-running is always safe.
UPDATE batches AS b
   SET chat_key = md5(random()::text || clock_timestamp()::text || b.id::text)
 WHERE b.id IN (
   SELECT ranked.id
     FROM (
       SELECT id, ROW_NUMBER() OVER (PARTITION BY chat_key ORDER BY id) AS rn
         FROM batches
     ) ranked
    WHERE ranked.rn > 1
 );

CREATE UNIQUE INDEX IF NOT EXISTS idx_batches_chat_key
  ON batches (chat_key);

COMMENT ON COLUMN batches.chat_key IS
  'Opaque 32-hex cohort chat key used in /dashboard/chat/:key. Resolved server-side; never an access grant by itself.';

CREATE TABLE IF NOT EXISTS batch_chat_reads (
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  batch_id     INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  last_read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, batch_id)
);

CREATE INDEX IF NOT EXISTS idx_batch_chat_reads_user
  ON batch_chat_reads (user_id);

COMMENT ON TABLE batch_chat_reads IS
  'Last time a user opened a cohort chat; drives the unread badge on the Cohort Chats hub.';

COMMIT;
