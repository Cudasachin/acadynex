-- ============================================================================
-- 019_password_resets.sql
-- Single-use, hashed, short-lived password reset tokens.
--
-- Why a table and not a column on `users`: a reset must be revocable per
-- request (the user may click "forgot" three times, or leak the mail to a
-- colleague), and the previous link must die when a new one is minted. A single
-- `reset_token` column cannot express "these two are spent, this one is live".
--
-- Why the token is stored as a hash: the mail body carries the only plaintext
-- copy. A database dump must not be a bag of live login links — which is the
-- same reason the file-download routes stopped putting the JWT in the query
-- string (see signedUrl.js).
-- ============================================================================

CREATE TABLE IF NOT EXISTS password_resets (
  id           SERIAL PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id    INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id) ON DELETE CASCADE,
  token_hash   CHAR(64) NOT NULL UNIQUE,          -- sha256 hex of the emailed token
  expires_at   TIMESTAMPTZ NOT NULL,
  used_at      TIMESTAMPTZ,
  request_ip   VARCHAR(45),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The lookup on redeem is by hash; the expiry sweep and the "one live token per
-- user" rule both walk this index.
CREATE INDEX IF NOT EXISTS idx_password_resets_user_live
    ON password_resets(user_id, expires_at)
 WHERE used_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_password_resets_expiry
    ON password_resets(expires_at);
