SET LOCAL lock_timeout = '2s';

-- Backfill invitation notice recipient hashes and today's per-address invitation
-- email budgets from workspace_invitations.email to the canonical alias hash
-- (plus-stripped everywhere; dots stripped and googlemail.com mapped to
-- gmail.com), so switching aliases after upgrade cannot reset prior caps.
WITH mapped AS (
  SELECT
    i.id AS invitation_id,
    encode(sha256(convert_to(
      CASE
        WHEN split_part(p.plus, '@', 2) IN ('gmail.com', 'googlemail.com')
          THEN replace(split_part(p.plus, '@', 1), '.', '') || '@gmail.com'
        ELSE p.plus
      END,
      'UTF8'
    )), 'hex') AS canonical_hash
  FROM workspace_invitations i
  CROSS JOIN LATERAL (SELECT regexp_replace(lower(i.email), '\+[^@]*@', '@') AS plus) p
)
UPDATE account_notices n
SET data = jsonb_set(n.data, '{address}', to_jsonb(m.canonical_hash))
FROM mapped m
WHERE n.kind = 'invitation'
  AND n.data->>'invitationId' = m.invitation_id
  AND n.data->>'address' IS DISTINCT FROM m.canonical_hash;

WITH legacy_keys AS (
  SELECT DISTINCT
    'invitation-email:' || h.old_hash AS old_key,
    'invitation-email:' || encode(sha256(convert_to(
      CASE
        WHEN split_part(p.plus, '@', 2) IN ('gmail.com', 'googlemail.com')
          THEN replace(split_part(p.plus, '@', 1), '.', '') || '@gmail.com'
        ELSE p.plus
      END,
      'UTF8'
    )), 'hex') AS new_key
  FROM workspace_invitations i
  CROSS JOIN LATERAL (SELECT regexp_replace(lower(i.email), '\+[^@]*@', '@') AS plus) p
  CROSS JOIN LATERAL (VALUES
    (encode(sha256(convert_to(lower(i.email), 'UTF8')), 'hex')),
    (encode(sha256(convert_to(p.plus, 'UTF8')), 'hex'))
  ) AS h(old_hash)
),
removed AS (
  DELETE FROM api_request_budgets b
  USING legacy_keys k
  WHERE k.old_key <> k.new_key
    AND b.workspace_id = 'global'
    AND b.key_id = k.old_key
    AND b.window_start = date_trunc('day', now())
  RETURNING k.new_key, b.window_start, b.used
),
merged AS (
  SELECT new_key, window_start, sum(used)::int AS used
  FROM removed
  GROUP BY new_key, window_start
)
INSERT INTO api_request_budgets AS b (workspace_id, key_id, window_start, used)
SELECT 'global', new_key, window_start, used FROM merged
ON CONFLICT (workspace_id, key_id) DO UPDATE
  SET used = CASE WHEN b.window_start = excluded.window_start THEN b.used + excluded.used ELSE excluded.used END,
      window_start = excluded.window_start;
