SET LOCAL lock_timeout='2s';

-- Enable reply forwarding by default for new and existing workspaces, keeping
-- workspaces.relay_replies_enabled (PUT /v1/operator/workspaces/{id}/relay-replies) as an operator kill switch.
-- Workspaces an operator explicitly turned off stay off. Each forward still opts in individually through its
-- DKIM-verified test-reply handshake (mailbox_webhooks.relay_replies_enabled stays false by default).
ALTER TABLE workspaces ALTER COLUMN relay_replies_enabled SET DEFAULT true;

UPDATE workspaces w
SET relay_replies_enabled = true
WHERE NOT w.relay_replies_enabled
  AND NOT EXISTS (
    SELECT 1 FROM hosted_operator_audit a
    WHERE a.workspace_id = w.id
      AND a.action = 'operator-set-relay-replies'
      AND a.after->>'enabled' = 'false'
  );

-- Backfill receiving-grant provenance on existing forwarded copies from mail_forward_once (plus any current
-- endpoint ties in mail_grant_objects). Copies whose mail_forward_once row was already pruned keep no grants
-- key and fail closed on reply, since their originating grants can no longer be verified.
UPDATE mail_forward_copies c
SET snapshot = jsonb_set(
  c.snapshot,
  '{grants}',
  coalesce((
    SELECT jsonb_agg(DISTINCT gid)
    FROM (
      SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(f.grants) = 'array' THEN f.grants ELSE '[]'::jsonb END) AS gid
      UNION
      SELECT o.grant_id AS gid
      FROM mail_grant_objects o
      WHERE o.workspace_id = c.workspace_id AND o.kind = 'endpoint' AND o.resource = c.endpoint_id
    ) g
  ), '[]'::jsonb)
)
FROM mail_forward_once f
WHERE f.workspace_id = c.workspace_id
  AND f.email_id = c.email_id
  AND NOT c.is_setup_test
  AND jsonb_typeof(c.snapshot->'grants') IS DISTINCT FROM 'array';

-- Setup-test copies have no mail_forward_once row: record their endpoint's current approval ties (or []).
UPDATE mail_forward_copies c
SET snapshot = jsonb_set(
  c.snapshot,
  '{grants}',
  coalesce((
    SELECT jsonb_agg(DISTINCT o.grant_id)
    FROM mail_grant_objects o
    WHERE o.workspace_id = c.workspace_id AND o.kind = 'endpoint' AND o.resource = c.endpoint_id
  ), '[]'::jsonb)
)
WHERE c.is_setup_test
  AND jsonb_typeof(c.snapshot->'grants') IS DISTINCT FROM 'array';
