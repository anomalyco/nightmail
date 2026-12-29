SET LOCAL lock_timeout='2s';
-- Sliding dashboard sessions (src/auth/account-login.ts) cap total lifetime from sign-in (created_at):
-- 30 days sliding / 90 days absolute for regular users, 7 days sliding / 14 days absolute for staff and
-- platform operators. Existing rows were issued with a fixed 7-day TTL, so backfill their start from
-- expires_at - 7 days (clamped to created_at for any row whose expiry is already further out).
ALTER TABLE nightmail_sessions ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
UPDATE nightmail_sessions
  SET created_at = least(created_at, expires_at - interval '7 days')
  WHERE expires_at - interval '7 days' < created_at;
