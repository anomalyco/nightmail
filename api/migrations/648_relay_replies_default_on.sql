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
