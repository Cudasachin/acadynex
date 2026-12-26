-- 032_batch_chat_reference.sql
-- Structured deep-link references for batch chat messages.
--
-- A chat message can point at one batch entity (a doubt, an assignment or a
-- study material). The object is small and its shape may grow (extra label,
-- course id), so it is stored as JSONB rather than a set of nullable columns.
-- The JSON-backed chat store already carries the field through untouched; this
-- column is what the Postgres store (CHAT_STORAGE=postgres) needs, and where a
-- future data repair can read it from.
--
-- Additive and nullable: every existing message keeps working with
-- reference = NULL, and the API only includes the key when it is set.
--
-- Idempotent on purpose: the boot runner applies each filename once, but a
-- restored dump or a manual re-run must not abort server startup.

BEGIN;

ALTER TABLE batch_chat_messages
  ADD COLUMN IF NOT EXISTS reference JSONB;

COMMENT ON COLUMN batch_chat_messages.reference IS
  'Optional deep-link reference: {"type":"doubt|assignment|study_material","id":123,"title":"..."}';

COMMIT;
