SET LOCAL lock_timeout='2s';
-- Preserve pre-cutover refusals: approvals already past nightmail_approval_ends(g) were already
-- refused by nightmail_approval_active(g) (migration 341). Revoke them and clear their
-- mail_grant_objects rows (matching revokeApproval) before relaxing nightmail_approval_active, so
-- already-expired grants are never revived and later reconnects that rotate id/grant_key do not hit
-- mail_grant_objects_resource_grant_fkey (ON UPDATE NO ACTION). The existing AFTER DELETE triggers
-- on mail_grant_objects revoke/pause only those already-refused tied objects.
WITH expired AS (
  UPDATE nightmail_resource_grants AS g
  SET revoked = true,
      updated_at = clock_timestamp(),
      revoked_issuer_grants = CASE
        WHEN g.issuer_grant IS NULL OR g.issuer_grant = ANY(g.revoked_issuer_grants)
          THEN g.revoked_issuer_grants
        ELSE g.revoked_issuer_grants || g.issuer_grant
      END
  WHERE NOT g.revoked AND now() >= nightmail_approval_ends(g)
  RETURNING g.id, g.grant_key
), agents AS (
  UPDATE agent_tokens SET revoked_at = now()
  WHERE revoked_at IS NULL AND grant_id IN (SELECT id FROM expired)
)
DELETE FROM mail_grant_objects WHERE grant_id IN (SELECT grant_key FROM expired);

-- Distinguish the MCP approval that created a resource from one that later made a delivery-affecting
-- edit (or rotated its secret). Both remain revocation and delivery-fence ties; only created = true
-- grants creator-scoped ownership to an API key derived from that approval. Default is false
-- (fail-closed): every writer passes created explicitly.
ALTER TABLE mail_grant_objects ADD COLUMN created boolean NOT NULL DEFAULT false;

-- Keys ('api_key', 'key') and app passwords ('protocol') were only ever tied on creation.
UPDATE mail_grant_objects SET created = true WHERE kind IN ('api_key', 'key', 'protocol');

-- Routes, sending webhooks, and (prior to endpoint-ownership enforcement) endpoints could be tied on
-- edit, so mark historical rows created = true only when the audit trail proves this approval
-- (directly, or through an API key it created) created the resource. Separate EXISTS branches keep
-- audit_events_actor and mail_routing_resource_version index-scannable.
UPDATE mail_grant_objects o SET created = true
WHERE o.kind IN ('endpoint', 'webhook', 'route')
  AND (
    EXISTS (
      SELECT FROM audit_events e
      WHERE e.actor_type = 'mcp_grant' AND e.actor_id = 'mcp_' || o.grant_id
        AND e.workspace_id = o.workspace_id AND e.target_id = o.resource
        AND (
          (o.kind = 'endpoint' AND e.action IN ('endpoint.create', 'inbound_webhook.create'))
          OR (o.kind = 'webhook' AND e.action = 'webhook.create')
          OR (o.kind = 'route' AND e.action = 'route.create')
        )
    )
    OR EXISTS (
      SELECT FROM mail_grant_objects k
      JOIN audit_events e ON e.actor_type = 'api_key' AND e.actor_id = k.resource
      WHERE k.grant_id = o.grant_id AND k.workspace_id = o.workspace_id AND k.kind = 'api_key'
        AND e.workspace_id = o.workspace_id AND e.target_id = o.resource
        AND (
          (o.kind = 'endpoint' AND e.action IN ('endpoint.create', 'inbound_webhook.create'))
          OR (o.kind = 'webhook' AND e.action = 'webhook.create')
          OR (o.kind = 'route' AND e.action = 'route.create')
        )
    )
    OR (o.kind = 'route' AND EXISTS (
      SELECT FROM mail_routing_audit ra
      WHERE ra.workspace_id = o.workspace_id AND ra.resource_id = o.resource
        AND ra.before IS NULL AND ra.after IS NOT NULL
        AND (
          (ra.actor_type = 'mcp' AND ra.actor_id = 'mcp_' || o.grant_id)
          OR (ra.actor_type = 'apiKey' AND EXISTS (
            SELECT FROM mail_grant_objects k
            WHERE k.grant_id = o.grant_id AND k.workspace_id = o.workspace_id
              AND k.kind = 'api_key' AND k.resource = ra.actor_id
          ))
        )
    ))
  );

-- Keep resources tied to an MCP approval (keys, webhooks, endpoints, routes, rules and app passwords)
-- working past the OAuth sign-in's 30-day idle and 90-day age window (nightmail_approval_ends).
-- An approval stays active for what it made until it is explicitly revoked; mail_management_grant and
-- externalMcpGrant still require the user to remain an owner or admin with the manage scope, and live
-- MCP and agent-token requests are still checked against their access token's expires_at.
-- nightmail_approval_ends is unchanged so listAgents, bindMcpConnection and agentExpiryRefusal keep
-- reporting and enforcing the OAuth sign-in's own 30/90-day lifetime.
CREATE OR REPLACE FUNCTION nightmail_approval_active(g nightmail_resource_grants) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT NOT g.revoked
$$;
