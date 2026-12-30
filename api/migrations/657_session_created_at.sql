SET LOCAL lock_timeout='2s';
-- Sliding dashboard sessions (src/auth/account-login.ts) cap total lifetime from sign-in (created_at):
-- 30 days sliding / 90 days absolute for regular users, 7 days sliding / 14 days absolute for staff and
-- platform operators. Existing rows were issued with a fixed 7-day TTL, so backfill their start from
-- expires_at - 7 days (clamped to created_at for any row whose expiry is already further out).
ALTER TABLE nightmail_sessions ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
UPDATE nightmail_sessions
  SET created_at = least(created_at, expires_at - interval '7 days')
  WHERE expires_at - interval '7 days' < created_at;

-- Grants, changes or removes ('off') a platform operator role by (issuer, subject) and clamps existing sessions to
-- the 7-day sliding / 14-day absolute window on grant. Serialized with session issuance and refresh via the per-user
-- 'operator-sessions:<user_id>' advisory lock; as a VOLATILE PL/pgSQL function, each statement after the lock gets a
-- fresh READ COMMITTED snapshot and callers can invoke it either autocommit or inside an existing transaction.
CREATE OR REPLACE FUNCTION set_operator_role(
  p_issuer text, p_subject text, p_role text, p_reason text,
  OUT user_id text, OUT previous text
) LANGUAGE plpgsql VOLATILE AS $$
#variable_conflict use_column
DECLARE
  v_uid text;
  v_prev text;
BEGIN
  SELECT i.user_id INTO v_uid FROM nightmail_oidc_identities i WHERE i.issuer = p_issuer AND i.subject = p_subject;
  IF v_uid IS NULL THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('operator-sessions:' || v_uid, 0));
  SELECT p.role INTO v_prev FROM platform_operators p WHERE p.user_id = v_uid;
  IF p_role = 'off' THEN
    DELETE FROM platform_operators p WHERE p.user_id = v_uid;
  ELSE
    INSERT INTO platform_operators(user_id, role, reason)
      VALUES (v_uid, p_role, p_reason)
      ON CONFLICT (user_id) DO UPDATE SET role = excluded.role, reason = excluded.reason, granted_at = now();
    UPDATE nightmail_sessions s
      SET expires_at = least(s.expires_at, pg_catalog.now() + make_interval(secs => 604800::float8), s.created_at + make_interval(secs => 1209600::float8))
      WHERE s.user_id = v_uid
        AND s.expires_at > least(pg_catalog.now() + make_interval(secs => 604800::float8), s.created_at + make_interval(secs => 1209600::float8));
  END IF;
  INSERT INTO hosted_operator_audit(workspace_id, action, details, operator_id, via, reason, before, after)
    VALUES ('platform', 'set-operator', jsonb_build_object('userId', v_uid), v_uid, 'script', p_reason,
      to_jsonb(v_prev), to_jsonb(nullif(p_role, 'off')));
  user_id := v_uid;
  previous := v_prev;
END $$;

-- Extends a live dashboard session at most once per 24 hours up to its absolute cap from created_at, serialized in
-- shared mode with set_operator_role so a concurrent promotion is always seen on a fresh READ COMMITTED snapshot.
-- Returns the new remaining lifetime in seconds (for Max-Age), or NULL when the row was not extended.
CREATE OR REPLACE FUNCTION refresh_nightmail_session(p_hash text, p_user_id text, p_issuer text)
RETURNS int LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  v_priv boolean;
  v_max_age int;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('operator-sessions:' || p_user_id, 0));
  v_priv := EXISTS (SELECT 1 FROM platform_operators p WHERE p.user_id = p_user_id);
  UPDATE nightmail_sessions s
    SET expires_at = least(
      now() + make_interval(secs => (CASE WHEN s.staff OR v_priv THEN 604800 ELSE 2592000 END)::float8),
      s.created_at + make_interval(secs => (CASE WHEN s.staff OR v_priv THEN 1209600 ELSE 7776000 END)::float8)
    )
    WHERE s.token_hash = p_hash
      AND s.user_id = p_user_id
      AND s.issuer = p_issuer
      AND s.expires_at > now()
      AND s.created_at + make_interval(secs => (CASE WHEN s.staff OR v_priv THEN 1209600 ELSE 7776000 END)::float8) > now()
      AND s.expires_at < least(
        now() + make_interval(secs => (CASE WHEN s.staff OR v_priv THEN 604800 - 86400 ELSE 2592000 - 86400 END)::float8),
        s.created_at + make_interval(secs => (CASE WHEN s.staff OR v_priv THEN 1209600 ELSE 7776000 END)::float8)
      )
    RETURNING greatest(1, floor(extract(epoch FROM s.expires_at - now()))::int) INTO v_max_age;
  RETURN v_max_age;
END $$;
