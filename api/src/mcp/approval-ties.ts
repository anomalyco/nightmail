import { z } from '@hono/zod-openapi';
import { sql, type SQL } from 'drizzle-orm';
import { isoTime } from '../core/http.js';
import type { Config, Runtime } from '../core/types.js';
import { receivingPolicy } from '../mailbox/ingest/input.js';

// What an MCP approval created, repointed or rotated the secret of is tied to it (mail_grant_objects): a key it created
// works, and a webhook it is tied to delivers, only while every owning approval is active, and revoking the approval
// revokes the key and holds the webhook. Active is nightmail_approval_active (migration 650): not revoked, with its
// person still an owner or admin here and the manage scope (mail_management_grant). Silent expiry of the OAuth sign-in
// (nightmail_approval_ends: 30 days idle, 90 days max) does not stop tied resources.
export type TiedKind = 'api_key' | 'key' | 'webhook' | 'endpoint';

/**
 * The rule a tied object is used by: every approval that owns it is active (mail_key_grant_allows, which checks each
 * owner with mail_management_grant). An object nobody owns passes. A sending webhook's delivery, a send by a tied key
 * and the approval state the API reports all read this, so what is reported is what is enforced.
 */
export const tieAllows = (config: Config, w: SQL | string, resource: SQL | string, kind: SQL | TiedKind) =>
  sql`mail_key_grant_allows(${w}, ${resource}, ${kind}, ${receivingPolicy(config)}::jsonb)`;

const Owner = z.object({
  id: z.string().describe('An agent sign-in (mcp_…) that owns it, as listAgents lists it.'),
  endsAt: z.string().describe('When this MCP sign-in itself expires without reconnecting (30 days after the agent last connected, at most 90 days after approval). Tied resources keep working past this time until the approval is revoked or its person loses owner/admin access.'),
  active: z.boolean().describe('This approval is active for tied resources: not revoked, with the manage scope, and its person an owner or admin here.'),
}).openapi('ApprovalOwner');
export const ApprovalTie = z.object({
  active: z.boolean().describe('Every approval that owns it is active (not revoked, with manage, and its person an owner or admin here), so a key is accepted and a webhook is delivered to. False: a key is refused and a webhook is not delivered to until all of them are active again.'),
  endsAt: z.string().describe('The earliest MCP sign-in expiry among its owners (30 days idle, 90 days max). Tied resources keep working past this time until an owning approval is revoked or loses owner/admin manage access.'),
  owners: z.array(Owner).min(1).describe('Each approval that owns it, by ID. A key has one; a webhook has one for each approval that created it, changed any delivery setting (beyond name/description), or rotated its secret.'),
}).openapi('ApprovalTie');
export const approvalField = ApprovalTie.nullable().describe('Set when this is tied to MCP approvals: created, or for a webhook repointed or re-keyed, over MCP with a person’s sign-in or with a key that is tied. It keeps working past the sign-in’s 30/90-day expiry and stops only when an owning approval is revoked or its person loses owner/admin manage access. Null: not tied to any approval.');
export type Tie = z.infer<typeof ApprovalTie>;

/** The ties of the given objects in one workspace, by object ID. Untied objects are missing. */
export async function approvalTies(runtime: Runtime, w: string, kinds: TiedKind[], ids: string[]): Promise<Map<string, Tie>> {
  if (!ids.length) return new Map();
  const { rows } = await runtime.db.execute<{ resource: string; active: boolean; ends_at: string; owners: { id: string; endsAt: string; active: boolean }[] }>(sql`
    SELECT o.resource, ${tieAllows(runtime.config, sql`o.workspace_id`, sql`o.resource`, sql`o.kind`)} AS active, to_jsonb(min(nightmail_approval_ends(g))) #>> '{}' AS ends_at,
      jsonb_agg(jsonb_build_object('id', g.id, 'endsAt', nightmail_approval_ends(g), 'active', mail_management_grant(o.workspace_id, o.grant_id, ${receivingPolicy(runtime.config)}::jsonb, false)) ORDER BY g.id) AS owners
    FROM mail_grant_objects o JOIN nightmail_resource_grants g ON g.grant_key = o.grant_id
    WHERE o.workspace_id = ${w} AND o.kind = ANY(${sql.param(kinds)}::text[]) AND o.resource = ANY(${sql.param(ids)}::text[])
    GROUP BY o.workspace_id, o.kind, o.resource`);
  return new Map(rows.map(r => [r.resource, { active: r.active, endsAt: isoTime(r.ends_at)!, owners: r.owners.map(o => ({ id: o.id, endsAt: isoTime(o.endsAt)!, active: o.active })) }]));
}
export const approvalTie = async (runtime: Runtime, w: string, kinds: TiedKind[], id: string) => (await approvalTies(runtime, w, kinds, [id])).get(id) ?? null;

/** The create result's nextStep for a tied object: what it depends on and how to make an untied one. */
export const tiedNextStep = (what: 'key' | 'webhook', tie: Tie) =>
  `This ${what} is tied to the MCP approval ${tie.owners.map(o => o.id).join(' and ')}: it keeps ${what === 'key' ? 'working' : 'delivering'} while that approval is not revoked and its person stays an owner or admin with manage (even after the sign-in expires at ${tie.endsAt}). Revoking the approval ${what === 'key' ? 'revokes the key' : 'pauses the webhook until its URL is sent again'}. For an untied ${what}, create it in the dashboard or with a workspace API key with manage that was not created over MCP.`;
