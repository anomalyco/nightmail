SET LOCAL lock_timeout='2s';
-- Distinguish the MCP approval that created a resource from one that later made a delivery-affecting
-- edit (or rotated its secret). Both remain revocation and delivery-fence ties; only created = true
-- grants creator-scoped ownership to an API key derived from that approval. Pre-existing rows were
-- recorded before direct MCP sign-ins could edit other owners' endpoints, so they default to true.
ALTER TABLE mail_grant_objects ADD COLUMN created boolean NOT NULL DEFAULT true;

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
