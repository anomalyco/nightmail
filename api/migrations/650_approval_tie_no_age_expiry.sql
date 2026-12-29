SET LOCAL lock_timeout='2s';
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
