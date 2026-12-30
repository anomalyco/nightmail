// Endpoints: everywhere received mail can be delivered outside an inbox. A webhook, a Slack or Discord channel, or a
// forward to an outside address is one row of one table (`endpoints`, still named mailbox_webhooks, migration 322) with
// its type, target, signing secret and headers (webhooks), policy, pause and reconfirm state, and for a webhook the events
// it subscribes to. Every write goes through this module: /v1/endpoints (named endpoints, any type) and
// /v1/inbound/webhooks (webhooks, named or not) are two views of it with the same checks and caps.
import { createRoute, z } from '@hono/zod-openapi';
import { sql, and, desc, eq, lt } from 'drizzle-orm';
import { ApiError, errors, ModuleLoadError, wrapModuleLoad } from '../core/errors.js';
import { getSes, isSimulatedSes } from '../core/ses.js';
import { chargeBudget, digest, id, IdParams, isoTime, json, nextCursor, page as pageSchema, randomSecret, readCursor, response, security } from '../core/http.js';
import { canViewWebhookUrlPath, lasting, receivingAdmin, WEBHOOK_CHANGE, webhookUrlHint, WebhookUrlHint } from '../core/access.js';
import type { App, Ctx, ClaimedWebhook, DbExecutor, MailboxAccess, Runtime } from '../core/types.js';
import { claimSends, hostTakesAddresses } from '../core/states.js';
import { assertBuiltinRecipients, assertBuiltinStillSends } from '../domains/builtin-domain.js';
import { endpoints, mailAttachments, mailboxDomains, mailboxes, mailboxWebhookDeliveries, mailMessages, retainedMail, type EndpointRecord } from '../db/mailbox.js';
import { holdReceiving, ownReceiving, recordReceivingTie, resumeNeedsUrl } from '../rituals/routes.js';
import { recordAudit } from '../auth/audit.js';
import { mailboxProven } from '../auth/account-policy.js';
import { approvalField, approvalTie, approvalTies, tieAllows, tiedNextStep, type Tie } from '../mcp/approval-ties.js';
import { assertCanRevealWebhookSecret, encrypt, decrypt, encryptWebhookHeaders, postWebhook, recordWebhookSecret, REVEALS_PER_MINUTE, sameNullableStringSet, sameStringSet, webhookHeadersChanged, webhookHeaderViews, WebhookHeaders, WebhookHeaderViews, webhookSecret, webhookUrl } from './crypto.js';
import { inboundEventTypes, recordEvents, webhookSecretBinding } from '../mailbox/events.js';
import { InboundAddressId } from '../mailbox/inbound/threads.js';
import { createMailbox, htmlToPlain, lockMailboxLane, permanentMailbox, sendsForWorkspace, workspaceSender } from '../mailbox/store.js';
import { automatedFromName, mailAttachmentBytes, mailCopyReservation, prescreenDomainSend, prescreenMailboxSend, safeForwardHtml, screensMailboxSend, sendFromDomain, sendFromMailbox } from '../mailbox/send.js';
import type { Prescreen } from '../sending/front-door.js';
import { withMemory } from '../core/isolate-memory.js';
import { AttachmentContentId, AttachmentContentType, blockedExtension, mailAddress } from '../sending/outbound-content.js';
import { SEND_LIMITS } from '../sending/limits.js';
import { plusBase } from '../mailbox/routing-match.js';
import { dmarcForwardable } from '../mailbox/ingest/receipts.js';
import { chargeManualDelivery, JobDeferred, MANUAL_DELIVERY_BUDGET } from '../core/jobs.js';
import { detachDestination, enableRouting, RoutingKey } from '../mailbox/routing.js';
import { beforeSending, endpointPolicy, DEFAULT_POLICY, type EndpointPolicy } from '../rituals/retry.js';
import { endpointCall, endpointPayloads, type EndpointType } from '../ritual-schema.js';
import { legacyWebhookFormat, loopHeader, productName, webhookFormat } from '../brand.js';
import { recipientPage } from '../recipient-page.js';
import { linkOrigin, servesWorkspace } from '../domains/link-domains.js';
import { log } from '../log.js';
import { registerReplyForwarding } from '../mailbox/relay/routes.js';

// ── The model ─────────────────────────────────────────────────────────────────────────────
type HeaderList = z.infer<typeof WebhookHeaders>;
type StoredFormat = EndpointRecord['format'];
/** Caps, per workspace. Paused webhooks don't count; chat and forward endpoints count whatever their state. */
export const ENDPOINT_CAPS = { subscribed: 32, routeOnly: 500, other: 500 } as const;
export const targetBinding = (w: string, endpointId: string) => w + ':endpoint:' + endpointId;
/** Slack, Discord and forward endpoints keep the con_ ID prefix they always had, webhooks mwh_. */
const newEndpointId = (type: EndpointType) => id(type === 'webhook' ? 'mwh' : 'con');

export function pinnedUrl(type: string, value: string) {
  const pattern =
    type === 'slack'
      ? /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/
      : /^https:\/\/discord\.com\/api\/webhooks\/[0-9]+\/[A-Za-z0-9_-]+$/;
  if (!pattern.test(value) || value.trim() !== value)
    throw new ApiError(422, 'INVALID_CONNECTOR', type === 'slack' ? 'Use the Slack incoming webhook URL: https://hooks.slack.com/services/…' : 'Use the Discord webhook URL: https://discord.com/api/webhooks/…', 'url');
  return value;
}
/** Chat payloads become plain text: no mentions, no markup and no link unfurls. */
export function renderChat(type: string, body: unknown) {
  const k = type === 'slack' ? 'text' : 'content';
  const fail = () => new ApiError(422, 'INVALID_CONNECTOR_MESSAGE', `endpoints.<name>() for ${type} takes { ${k}: "…" }.`);
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1) throw fail();
  const s = (body as Record<string, unknown>)[k];
  if (typeof s !== 'string' || !s.length) throw fail();
  return type === 'slack'
    ? { text: s.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').slice(0, 3000), mrkdwn: false, unfurl_links: false, unfurl_media: false }
    : { content: s.replace(/([\\*_~`|>\[\]()#])/g, '\\$1').replace(/^(\s*)-/gm,'$1\\-').slice(0, 2000), allowed_mentions: { parse: [] }, flags:4 };
}

/** The columns a view needs, as raw SQL returns them (the overview aggregates rows into JSON). */
export type EndpointRow = {
  id: string; key: string | null; type: EndpointType; url: string | null; name: string | null; description: string; event_types: string[]; mailbox_ids: string[] | null;
  verified: boolean; expires_at: string | Date | null; declined_at: string | Date | null; created_at: string | Date; paused: boolean; reconfirm: boolean;
  encrypted_target: string | null; per_minute: number | null; retry_on_timeout: boolean | null; idempotent: boolean | null; request_from: string | null;
  last_error?: string | null;
};
export const endpointColumns = (h = sql`h`) => sql`${h}.id,${h}.key,${h}.type,${h}.url,${h}.name,${h}.description,${h}.event_types,${h}.mailbox_ids,${h}.verified,${h}.expires_at,${h}.declined_at,
  ${h}.created_at,${h}.paused,${h}.reconfirm,${h}.encrypted_target,${h}.per_minute,${h}.retry_on_timeout,${h}.idempotent,${h}.request_from`;
export const endpointRowOf = (r: EndpointRecord): EndpointRow => ({ id: r.id, key: r.key, type: r.type, url: r.url, name: r.name, description: r.description, event_types: r.eventTypes, mailbox_ids: r.mailboxIds,
  verified: r.verified, expires_at: r.expiresAt, declined_at: r.declinedAt, created_at: r.createdAt, paused: r.paused, reconfirm: r.reconfirm, encrypted_target: r.encryptedTarget,
  per_minute: r.perMinute, retry_on_timeout: r.retryOnTimeout, idempotent: r.idempotent, request_from: r.requestFrom, last_error: null });
/** Named endpoints (any type), by name. */
export async function endpointRows(db: DbExecutor, w: string, q: { name?: string; cursor?: string; type?: string; limit?: number } = {}) {
  return (await db.execute<EndpointRow>(sql`SELECT ${endpointColumns()} FROM mailbox_webhooks h WHERE h.workspace_id=${w} AND h.key IS NOT NULL
    AND (${q.name ?? null}::text IS NULL OR h.key=${q.name ?? null}) AND (${q.cursor ?? null}::text IS NULL OR h.key>${q.cursor ?? null}) AND (${q.type ?? null}::text IS NULL OR h.type=${q.type ?? null})
    ORDER BY h.key LIMIT ${(q.limit ?? 500) + 1}`)).rows;
}
/** Held when the approval that created or changed it was removed. Its URL is write-only, so resuming takes the URL again; a forward shows its address. */
const needsUrl = (r: Pick<EndpointRow, 'paused' | 'reconfirm' | 'type'>) => r.paused && r.reconfirm && r.type !== 'forward';
type EndpointStatus = 'ready' | 'pending' | 'expired' | 'declined' | 'paused';
export function endpointStatus(r: Pick<EndpointRow, 'type' | 'paused' | 'verified' | 'declined_at' | 'expires_at'>): EndpointStatus {
  const expired = r.type === 'forward' && !r.verified && !r.declined_at && r.expires_at !== null && new Date(r.expires_at).getTime() <= Date.now();
  return r.paused ? 'paused' : r.declined_at ? 'declined' : r.verified ? 'ready' : expired ? 'expired' : 'pending';
}
/** Where it delivers, for people: a webhook URL shows its masked hint (capability URLs mask the path), a forward its address. */
export async function endpointTarget(runtime: Runtime, w: string, r: Pick<EndpointRow, 'id' | 'type' | 'url' | 'encrypted_target'>, showPath = false) {
  if (r.type === 'webhook') return webhookUrlHint(r.url!, showPath);
  const value = await decrypt(runtime, r.encrypted_target!, targetBinding(w, r.id));
  return r.type === 'forward' ? value : `${r.type === 'slack' ? 'Slack incoming webhook' : 'Discord webhook'} ${webhookUrlHint(value, false)}`;
}

// ── /v1/endpoints: named endpoints of any type ────────────────────────────────────────────
const base = '/v1/endpoints',
  meta = { security, tags: ['Endpoints'] },
  types = ['slack', 'discord', 'webhook', 'forward'] as const,
  Name = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/).describe('Endpoint name, unique in the workspace across every type. Rules call endpoints.<name>(…).'),
  Status = z.enum(['ready', 'pending', 'expired', 'declined', 'paused']).describe('ready: callable. pending: a forward waiting for its recipient to confirm. expired: the confirmation link lapsed. declined: the recipient declined or stopped forwards. paused: deliveries are held.'),
  Policy = z.object({
    perMinute: z.number().int().min(1).max(6000).describe(`Calls per minute; extra calls wait for the next minute. Defaults: ${DEFAULT_POLICY.webhook.perMinute} for webhooks, ${DEFAULT_POLICY.slack.perMinute} for Slack and forwards, ${DEFAULT_POLICY.discord.perMinute} for Discord.`),
    retryOnTimeout: z.boolean().describe('Replay an attempt whose outcome is unknown (timeout, dropped connection). Off by default for chat and webhooks; always on for forwards.'),
    idempotent: z.boolean().describe('The receiver deduplicates by the Idempotency-Key header, so unknown outcomes are replayed. Webhooks only.'),
  }).openapi('EndpointPolicy');
export const Endpoint = z.object({
  id: z.string().describe('Endpoint ID: mwh_… for a webhook, con_… for Slack, Discord or a forward. Routes list webhooks and forwards by ID.'),
  name: Name,
  type: z.enum(types),
  status: Status,
  call: z.string().describe('How a rule calls it.'),
  target: z.string().describe('Where it delivers. Webhook URLs show origin and path with query strings and token-like segments masked; Slack, Discord and other capability URLs mask the path; forwards show the address.'),
  policy: Policy,
  expiresAt: z.string().nullable().describe('When a pending forward confirmation link expires.'),
  requestFrom: z.string().nullable().describe('A forward: the address that emailed its recipient to confirm. null when none was asked (preverified) and for other types.'),
  nextStep: z.string().describe('What to do next, for people and agents.'),
  createdAt: z.string(),
}).openapi('Endpoint');
const Url = z.string().max(2048);
const CreateEndpoint = z.discriminatedUnion('type', [
  z.object({ type: z.literal('slack'), name: Name, url: Url.describe('Slack incoming webhook URL (https://hooks.slack.com/services/…). Stored encrypted and never returned.') }).strict(),
  z.object({ type: z.literal('discord'), name: Name, url: Url.describe('Discord webhook URL (https://discord.com/api/webhooks/…). Stored encrypted and never returned.') }).strict(),
  z.object({
    type: z.literal('webhook'), name: Name, url: Url.describe('Public HTTPS URL that receives signed JSON events.'),
    headers: WebhookHeaders.optional(), timeoutSeconds: z.number().int().min(1).max(30).optional(), retryAttempts: z.number().int().min(0).max(10).optional(),
  }).strict(),
  z.object({
    type: z.literal('forward'), name: Name, address: z.email().max(254).toLowerCase().describe('Recipient. They confirm with an emailed link unless preverify applies.'),
    from: z.string().max(254).optional().describe('Receiving address ID (mbx_…) or address that sends the confirmation request. Mail a route forwards for an address whose domain cannot send falls back to it too; addresses on a verified sending domain forward from the addressed recipient itself. Defaults to the oldest permanent receiving address.'),
    preverify: z.union([z.boolean(), z.literal('auto')]).default('auto').describe('Skip the emailed confirmation. true: only for an address on a domain this workspace has verified, or the calling user’s own recently proven sign-in mailbox (not GitHub-only or declined); refused anywhere else. auto (default): skipped where that applies, and the recipient emailed everywhere else; false: always email a confirmation link. confirmation in the answer says which happened.'),
    createSender: z.boolean().default(false).describe('With no from and no permanent address that can send the confirmation request, create the one FORWARD_SENDER_REQUIRED would suggest (forward@ at a host that receives mail now; never one that turns receiving on) and send it from there, in the same request. createdSender names it. Refused as before when none can be offered.'),
  }).strict(),
]).openapi('CreateEndpoint');
const UpdateEndpoint = Policy.partial().extend({
  name: Name.optional().describe('Rename it. Refused while an attached rule calls it by the current name.'),
  type: z.enum(types).optional().describe('Switch a Slack endpoint to Discord or back, with the new url. Webhook and forward endpoints keep their type.'),
  paused: z.boolean().optional().describe('Hold deliveries. Queued calls resume when unpaused.'),
  url: Url.optional().describe('Replace a Slack, Discord or webhook URL. Write-only: omit it to keep the current URL. Replacing a webhook URL drops its custom headers unless headers are sent with it.'),
  headers: WebhookHeaders.optional().describe('Replace a webhook endpoint’s custom headers. Write-only.'),
  timeoutSeconds: z.number().int().min(1).max(30).optional().describe('Webhook endpoints only.'),
  retryAttempts: z.number().int().min(0).max(10).optional().describe('Webhook endpoints only.'),
}).strict().openapi('UpdateEndpoint');
const NameParam = z.object({ name: Name });

export async function endpointView(runtime: Runtime, w: string, r: EndpointRow, showPath = false): Promise<z.infer<typeof Endpoint>> {
  const name = r.key!, policy = endpointPolicy(r.type, r), call = endpointCall(name), target = await endpointTarget(runtime, w, r, showPath), status = endpointStatus(r);
  const payload = endpointPayloads[r.type].signature(name).replace(/^endpoints\.[^(]+/, call);
  const readyForward = `Call it from a rule: ${payload}. Or forward a route's mail to it: add forward:${name} to the route's to.`;
  const readyStep = r.type !== 'forward' ? `Call it from a rule: ${payload}.`
    : !r.last_error ? readyForward
    : r.last_error === 'FORWARD_SENDER_REQUIRED'
      ? `Last forward failed (FORWARD_SENDER_REQUIRED): no usable sending address was available. Create a permanent address on a verified domain (POST /v1/inbound/addresses), or route mail on a verified domain, then redeliver failed messages with POST /v1/inbound/messages/{id}/redeliver. ${readyForward}`
      : `Last forward failed (${r.last_error}). Fix the cause and redeliver failed messages with POST /v1/inbound/messages/{id}/redeliver. ${readyForward}`;
  const nextStep = {
    ready: readyStep,
    pending: `Waiting for ${target} to open the confirmation link (expires ${isoTime(r.expires_at)}). Only the recipient can confirm. A route or rule may name it meanwhile: mail received from the moment they choose Allow is forwarded, never mail received before. Resend with sendEndpointVerification if it was lost.`,
    expired: `The confirmation link expired. Send a new one with sendEndpointVerification.`,
    declined: `${target} declined or stopped forwards. A new request is possible 30 days after ${isoTime(r.declined_at)}.`,
    paused: needsUrl(r) ? `Deliveries were held when the approval that created or changed this endpoint was removed. Resume by sending its URL again: updateEndpoint { "url": "…", "paused": false }.` : `Deliveries are held. Resume with updateEndpoint { "paused": false }.`,
  }[status];
  return { id: r.id, name, type: r.type, status, call, target, policy, expiresAt: status === 'pending' || status === 'expired' ? isoTime(r.expires_at) : null, requestFrom: r.type === 'forward' ? r.request_from : null, nextStep, createdAt: isoTime(r.created_at)! };
}
const missingEndpoint = (name: string) => new ApiError(404, 'NOT_FOUND', `No endpoint named ${name}. List them with listEndpoints.`);

// ── Checks every write applies ────────────────────────────────────────────────────────────
/**
 * Refuses a change that would leave an attached rule calling endpoints.<name> with nothing behind it, or with the
 * wrong payload: deleting the endpoint, renaming it (or removing a webhook's name) or switching its type. A delete is
 * also refused while a route delivers to it. The caller holds the address lane, which rule and route saves take too.
 */
export async function assertEndpointUnused(tx: DbExecutor, w: string, endpoint: { name: string | null; id: string }, change: 'delete' | 'rename' | 'switch', field = change === 'switch' ? 'type' : 'name') {
  // Attached rules' programs resolved endpoints.<name> and checked its type when they were saved.
  const callers = endpoint.name === null ? [] : (await tx.execute<{ key: string }>(sql`SELECT r.key FROM mail_ritual_configs c, jsonb_each(c.programs->'rituals') r
    WHERE c.workspace_id=${w} AND r.value->'refs' ? ${'endpoint:' + endpoint.name} ORDER BY r.key`)).rows.map(r => r.key);
  if (callers.length) {
    const one = callers.length === 1, them = one ? 'rule' : 'rules';
    throw new ApiError(409, 'ENDPOINT_IN_USE', `Attached ${them} ${callers.join(', ')} ${one ? 'calls' : 'call'} endpoints.${endpoint.name}. ` + (change === 'delete'
      ? `Remove the call or detach the ${them}, then delete.` : `To ${change} it, create a new endpoint, point the ${them} at it, then delete this one.`), change === 'delete' ? undefined : field);
  }
  if (change === 'delete' && (await tx.execute(sql`SELECT FROM mail_routes WHERE workspace_id=${w} AND destinations ? ${endpoint.id} LIMIT 1`)).rowCount)
    throw new ApiError(409, 'ENDPOINT_IN_USE', `A route delivers to ${endpoint.name ?? endpoint.id}. Remove it from routes first with updateRoute (for a webhook, deleteInboundWebhook with detach=true does both).`);
}
/** One name space across every type (the unique index mailbox_webhooks_key backs it). Caller holds the address lane. */
export async function assertEndpointName(tx: DbExecutor, w: string, name: string, exceptId = '', field = 'name') {
  if ((await tx.execute(sql`SELECT FROM mailbox_webhooks WHERE workspace_id=${w} AND key=${name} AND id<>${exceptId} LIMIT 1`)).rowCount)
    throw new ApiError(409, 'ENDPOINT_NAME_TAKEN', `Another endpoint is already named ${name}. Names are shared by Slack, Discord, webhook and forward endpoints.`, field);
}
/** Active webhooks of one kind (subscribed to events, or route-only), or chat and forward endpoints. Caller holds the address lane. */
async function assertCapacity(tx: DbExecutor, w: string, kind: 'subscribed' | 'routeOnly' | 'other', exceptId = '') {
  const cap = ENDPOINT_CAPS[kind];
  const over = kind === 'other'
    ? sql`SELECT FROM mailbox_webhooks WHERE workspace_id=${w} AND type<>'webhook' AND id<>${exceptId} LIMIT 1 OFFSET ${cap - 1}`
    : sql`SELECT FROM mailbox_webhooks WHERE workspace_id=${w} AND type='webhook' AND NOT paused AND id<>${exceptId} AND (event_types='[]')=${kind === 'routeOnly'} LIMIT 1 OFFSET ${cap - 1}`;
  if ((await tx.execute(over)).rowCount)
    throw new ApiError(409, kind === 'other' ? 'ENDPOINT_LIMIT' : 'MAILBOX_HOOK_LIMIT', {
      subscribed: `At most ${cap} webhooks with event subscriptions can be active. Pause or delete one, or use eventTypes [] for a route-only webhook.`,
      routeOnly: `At most ${cap} route-only webhooks can be active. Pause or delete one first.`,
      other: `At most ${cap} Slack, Discord and forward endpoints per workspace. Delete one first.`,
    }[kind]);
}
function checkScope(ids: string[] | null, types: string[], format: StoredFormat) {
  if (ids !== null && types.includes('message.stored')) throw new ApiError(422, 'INVALID_EVENT_SCOPE', 'message.stored requires a workspace webhook without an addressIds filter.', 'addressIds');
  if (format === 'inbound' && types.some(t => t !== 'message.received' && t !== 'message.junk')) throw new ApiError(422, 'INVALID_EVENT_SCOPE', 'The inbound format carries received mail only. Use eventTypes ["message.received"], or [] for a route-only webhook.', 'eventTypes');
}
// A webhook's addressIds name only this workspace's receiving addresses. Another workspace's ID gets the answer of one
// that doesn't exist (the answer an API key's access.addressIds gets), so an ID can't be probed. IDs the webhook already
// names pass unchecked: an address can be deleted after it was chosen, and the webhook must stay editable.
async function ownAddresses(tx: DbExecutor, w: string, ids: string[] | null, stored: string[] | null = null) {
  const added = [...new Set(ids ?? [])].filter(id => !stored?.includes(id));
  if (added.length && (await tx.execute(sql`SELECT id FROM mailboxes WHERE workspace_id=${w} AND id=ANY(${sql.param(added)}::text[]) AND (delete_after IS NULL OR delete_after>now())`)).rows.length !== added.length)
    throw new ApiError(422, 'MAILBOX_NOT_FOUND', 'Every ID must identify an existing receiving address.', 'addressIds');
}
const defaultJunk = (format: StoredFormat) => format === 'inbound' ? 'include' as const : 'skip' as const;
/**
 * Locks an endpoint for a change: the address lane, then this approval's shared lock (and, when `hold` is true, its tie
 * in mail_grant_objects), then the row: the order every endpoint write takes them in, and a revocation takes the
 * approval before the rows it disables. Metadata-only edits and deletes pass `hold = false` so they still serialize
 * against revocation without tying an existing endpoint to the editing approval. `owned` runs approvalChanges, through
 * /v1/endpoints by name and /v1/inbound/webhooks by ID alike.
 */
export async function lockEndpoint(tx: DbExecutor, c: Ctx, w: string, where: { id: string } | { name: string }, hold = true, owned = false) {
  await lockMailboxLane(tx, w, 'address');
  const [found] = await tx.select({ id: endpoints.id, type: endpoints.type, key: endpoints.key }).from(endpoints).where(and(eq(endpoints.workspaceId, w), 'id' in where ? eq(endpoints.id, where.id) : eq(endpoints.key, where.name)));
  if (!found) return null;
  if (owned) await approvalChanges(tx, c, w, found);
  if (hold) await ownReceiving(tx, c, 'endpoint', found.id, false);
  else await holdReceiving(tx, c);
  return lockEndpointRow(tx, w, found.id, found.type);
}
/** Locks one endpoint row FOR UPDATE with a 1s lock_timeout (409 ENDPOINT_BUSY if held), then restores lock_timeout. */
async function lockEndpointRow(tx: DbExecutor, w: string, endpointId: string, type: string) {
  const { rows: [wait] } = await tx.execute<{ before: string }>(sql`SELECT current_setting('lock_timeout') AS before, set_config('lock_timeout','1s',true)`);
  const [row] = await tx.select().from(endpoints).where(and(eq(endpoints.workspaceId, w), eq(endpoints.id, endpointId))).for('update').catch((e: unknown) => {
    if (lockTimedOut(e)) throw new ApiError(409, 'ENDPOINT_BUSY', `${type === 'forward' ? 'This forward' : 'This endpoint'} is busy: a message to it is being sent or it is being changed. Try again in a moment.`, undefined, true);
    throw e;
  });
  await tx.execute(sql`SELECT set_config('lock_timeout',${wait!.before},true)`);
  return row ?? null;
}

/** Like approvalMadeKey (auth/keys.ts), an owner or admin's own MCP sign-in (with manage and receivingConsent) may
 *  change, delete, rotate or test any endpoint in the workspace; changing its destination, headers or format (or
 *  rotating its secret) ties it to that approval so revoking the sign-in holds it, and every change is audited.
 *  An API key created by an MCP approval stays limited to endpoints that approval created that no other owner's
 *  attached rule calls or route delivers to. */
export async function approvalChanges(tx: DbExecutor, c: Ctx, w: string, endpoint: { id: string; key: string | null }) {
  const a = c.get('actor'), grant = a.grantId;
  if (!grant) return;
  if (a.credential === 'mcp' && a.receivingConsent === true && a.permissions.includes('manage') && (a.role === 'owner' || a.role === 'admin')) return;
  const { rows: [use] } = await tx.execute<{ made: boolean; called: boolean; routed: boolean }>(sql`SELECT
    EXISTS (SELECT FROM mail_grant_objects WHERE grant_id = ${grant} AND workspace_id = ${w} AND kind = 'endpoint' AND resource = ${endpoint.id} AND created) AS made,
    EXISTS (SELECT FROM mail_ritual_configs r CROSS JOIN jsonb_array_elements(r.config->'attachments') b WHERE r.workspace_id = ${w} AND ${endpoint.key}::text IS NOT NULL
      AND r.owners->>('attachment:' || (b->>'target') || ':' || (b->>'ritual')) IS DISTINCT FROM ${grant}
      AND r.programs->'rituals'->(b->>'ritual')->'refs' ? ('endpoint:' || ${endpoint.key}::text)) AS called,
    EXISTS (SELECT FROM mail_routes t WHERE t.workspace_id = ${w} AND t.destinations ? ${endpoint.id}
      AND NOT EXISTS (SELECT FROM mail_grant_objects WHERE grant_id = ${grant} AND workspace_id = ${w} AND kind = 'route' AND resource = t.id AND created)) AS routed`);
  if (!use?.made) throw new ApiError(403, 'ENDPOINT_NOT_OWNED', 'A key created by an MCP approval can change, delete or test only endpoints that approval created. Use the dashboard, your own MCP sign-in, or an untied manage key.');
  if (use.called || use.routed) throw new ApiError(403, 'ENDPOINT_NOT_OWNED', `Another owner’s ${use.called ? 'attached rule calls' : 'route delivers to'} this endpoint, so a key created by an MCP approval cannot change, delete or test it. Use the dashboard, your own MCP sign-in, or an untied manage key.`);
}

// ── The writer ────────────────────────────────────────────────────────────────────────────
export type NewEndpoint =
  | { type: 'webhook'; key: string | null; name: string | null; url: string; description: string; eventTypes: string[]; addressIds: string[] | null; paused: boolean;
      format: StoredFormat; junk?: 'skip' | 'include'; include?: ('message' | 'raw')[]; timeoutSeconds?: number; retryAttempts?: number; headers?: HeaderList }
  | { type: 'slack' | 'discord'; key: string; url: string }
  | { type: 'forward'; key: string; address: string; from?: string; preverify: boolean | 'auto'; createSender?: boolean };
/** Creates any endpoint. Returns the row and, for a webhook, its signing secret (shown once). */
/** External checks run outside the write transaction before creating a forward (live self-hosted SES or Hosted NS delegation). */
export type ForwardDomainPrecheck = { selfHosted?: string | null; undelegatedUnder?: string | null };
export async function createEndpointRecord(tx: DbExecutor, c: Ctx, w: string, spec: NewEndpoint, nameField = 'name', precheck?: ForwardDomainPrecheck) {
  await lockMailboxLane(tx, w, 'address');
  if (spec.key) await assertEndpointName(tx, w, spec.key, '', nameField);
  const endpointId = newEndpointId(spec.type);
  let secret: string | undefined, createdSender: { id: string; address: string } | null = null;
  if (spec.type === 'webhook') {
    const junk = spec.junk ?? defaultJunk(spec.format), eventTypes = [...new Set(spec.eventTypes)], binding = webhookSecretBinding(w, endpointId), url = webhookUrl(c.env, spec.url);
    checkScope(spec.addressIds, eventTypes, spec.format);
    await ownAddresses(tx, w, spec.addressIds);
    if (!spec.paused) await assertCapacity(tx, w, eventTypes.length ? 'subscribed' : 'routeOnly');
    // Junk delivery needs the routed store, which emits message.junk.
    if (junk === 'include') await enableRouting(tx, w);
    secret = webhookSecret();
    await tx.insert(endpoints).values({ id: endpointId, workspaceId: w, type: 'webhook', key: spec.key, name: spec.name, url, description: spec.description, eventTypes, mailboxIds: spec.addressIds,
      paused: spec.paused, format: spec.format, junk, include: spec.include, timeoutSeconds: spec.timeoutSeconds, retryAttempts: spec.retryAttempts ?? (spec.format === 'inbound' ? 3 : 9),
      encryptedSecret: await encrypt(c.env, secret, binding), encryptedHeaders: await encryptWebhookHeaders(c.env, spec.headers, binding) });
    await ownReceiving(tx, c, 'endpoint', endpointId, true);
  } else {
    await assertCapacity(tx, w, 'other');
    const forward = spec.type === 'forward', value = forward ? spec.address : pinnedUrl(spec.type, spec.url);
    const forwardHash = forward ? await digest(value.toLowerCase()) : null;
    if (forward) { await checkExternal(tx, w, value); await assertNotDeclined(tx, w, value, forwardHash!); }
    // auto: skipped exactly where preverify true is allowed, emailed everywhere else.
    const own = forward && spec.preverify !== false && (await ownVerifiedDomain(c.env, tx, w, value, precheck) || await ownProvenMailbox(tx, c, w, value));
    if (forward && spec.preverify === true && !own)
      throw new ApiError(422, 'PREVERIFY_NOT_ALLOWED', `preverify works only for addresses on a domain this workspace has verified or your own recently proven sign-in mailbox. Omit it (or send auto) to email ${value} a confirmation link.`, 'preverify');
    const preverified = forward && own;
    await tx.execute(sql`INSERT INTO mailbox_webhooks(id,workspace_id,type,key,encrypted_target,event_types,verified,expires_at,preverified_by)
      VALUES(${endpointId},${w},${spec.type},${spec.key},${await encrypt(c.env, value, targetBinding(w, endpointId))},'[]',${!forward || preverified},${forward && !preverified ? sql`now()+interval '7 days'` : null},${preverified ? c.get('actor').keyId : null})`);
    await ownReceiving(tx, c, 'endpoint', endpointId, true);
    if (forward && !preverified) createdSender = await requestConfirmation(c, tx, w, endpointId, value, spec.from, spec.createSender);
    // Serialize with Stop/Decline last (requestConfirmation already does this after its send locks for !preverified).
    else if (forward) { await lockForwardRecipient(tx, w, forwardHash!); await assertNotDeclined(tx, w, value, forwardHash!); }
  }
  const [row] = await tx.select().from(endpoints).where(and(eq(endpoints.workspaceId, w), eq(endpoints.id, endpointId)));
  return { row: row!, secret, createdSender };
}
export type EndpointChange = {
  key?: string | null; type?: EndpointType; url?: string; headers?: HeaderList; paused?: boolean;
  name?: string | null; description?: string; eventTypes?: string[]; addressIds?: string[] | null; format?: StoredFormat; junk?: 'skip' | 'include'; include?: ('message' | 'raw')[];
  timeoutSeconds?: number; retryAttempts?: number; perMinute?: number; retryOnTimeout?: boolean; idempotent?: boolean;
};
const webhookOnly = ['headers', 'name', 'description', 'eventTypes', 'addressIds', 'format', 'junk', 'include', 'timeoutSeconds', 'retryAttempts'] as const;
const chat = (t: EndpointType) => t === 'slack' || t === 'discord';
/** Changes any endpoint the caller locked with lockEndpoint. Only what the change names is written. */
export async function changeEndpointRecord(tx: DbExecutor, c: Ctx, row: EndpointRecord, q: EndpointChange, nameField = 'name') {
  const w = row.workspaceId, label = row.key ?? row.id;
  if (q.paused === false && q.url === undefined && needsUrl(row)) throw resumeNeedsUrl();
  if (q.idempotent && row.type !== 'webhook') throw new ApiError(422, 'UNSUPPORTED_IDEMPOTENCY', 'Only webhook endpoints can declare that they deduplicate by Idempotency-Key.', 'idempotent');
  const retype = q.type !== undefined && q.type !== row.type ? q.type : undefined, type = retype ?? row.type;
  if (retype && !(chat(row.type) && chat(retype))) throw new ApiError(422, 'ENDPOINT_TYPE_FIXED', `Only Slack and Discord endpoints switch type. Create a new ${retype} endpoint instead.`, 'type');
  if (retype && q.url === undefined) throw new ApiError(422, 'ENDPOINT_URL_REQUIRED', `Switching ${label} to ${retype === 'slack' ? 'Slack' : 'Discord'} needs its ${retype === 'slack' ? 'Slack incoming webhook' : 'Discord webhook'} URL.`, 'url');
  const misplaced = row.type === 'webhook' ? undefined : webhookOnly.find(k => q[k] !== undefined);
  if (misplaced) throw new ApiError(422, 'WEBHOOK_SETTING_ONLY', `${misplaced} applies to webhook endpoints only.`, misplaced);
  if (q.url !== undefined && row.type === 'forward') throw new ApiError(422, 'FORWARD_ADDRESS_FIXED', 'A forward address cannot change. Create a new forward endpoint so its recipient can confirm.', 'url');
  const rekey = q.key !== undefined && q.key !== row.key ? q.key : undefined;
  if (rekey === null && row.type !== 'webhook') throw new ApiError(422, 'ENDPOINT_NAME_REQUIRED', 'Slack, Discord and forward endpoints are called by name.', nameField);
  if (rekey !== undefined || retype) await assertEndpointUnused(tx, w, { name: row.key, id: row.id }, rekey !== undefined ? 'rename' : 'switch', rekey !== undefined ? nameField : 'type');
  if (rekey) await assertEndpointName(tx, w, rekey, row.id, nameField);
  const paused = q.paused ?? row.paused, resumed = row.paused && q.paused === false;
  const set: Partial<typeof endpoints.$inferInsert> = { updatedAt: new Date().toISOString() };
  if (rekey !== undefined) set.key = rekey;
  if (q.paused !== undefined) set.paused = q.paused;
  // A new URL answers a reconfirm mark; a forward has no URL to send again (its address is shown and fixed), so resuming clears it.
  if (q.url !== undefined || (row.type === 'forward' && q.paused !== undefined)) set.reconfirm = false;
  // Shown once in the response: the new secret of a webhook that moved while inbound format, or switched to or from it,
  // and with it the verification token while it is inbound format. The token is only ever derived from a secret made
  // here, never read back from the stored one: switching format away and back would otherwise return the live token
  // without replacing it.
  const disclosed: { secret?: string; verificationToken?: string } = {};
  // Exempt only strictly descriptive fields (display `name` and `description`) and unchanged values from creating a
  // revocation tie. Any actual change to destination, headers, type, key, format, pause state, scope, payload content
  // or delivery policy ties the endpoint with created = false (never promoting an editor to creator).
  let deliveryChanged = retype !== undefined || rekey !== undefined || (q.paused !== undefined && q.paused !== row.paused);
  if (row.type === 'webhook') {
    const eventTypes = q.eventTypes && [...new Set(q.eventTypes)], events = eventTypes ?? row.eventTypes;
    const format = q.format ?? row.format, junk = q.junk ?? (format !== row.format ? defaultJunk(format) : row.junk);
    checkScope(q.addressIds === undefined ? row.mailboxIds : q.addressIds, events, format);
    if (q.addressIds !== undefined) await ownAddresses(tx, w, q.addressIds, row.mailboxIds);
    if (!paused && (row.paused || !row.eventTypes.length !== !events.length)) await assertCapacity(tx, w, events.length ? 'subscribed' : 'routeOnly', row.id);
    if (junk === 'include') await enableRouting(tx, w);
    const url = q.url === undefined ? undefined : webhookUrl(c.env, q.url), moved = url !== undefined && url !== row.url;
    // A new URL drops the custom headers meant for the old one, unless new ones come with it. Moving an inbound-format
    // webhook, or switching a webhook to or from inbound format, also replaces its secret, which its verification token
    // is derived from: a secret never outlives the format or the URL its token was live on, so a webhook that left
    // inbound format and then moved cannot be made to send the old token to its new URL (a test in inbound format).
    const headers = q.headers ?? (moved ? [] : undefined), binding = webhookSecretBinding(w, row.id);
    const rotatedSecret = (moved && (format === 'inbound' || row.format === 'inbound')) || (format === 'inbound') !== (row.format === 'inbound') ? webhookSecret() : undefined;
    if (rotatedSecret) Object.assign(disclosed, { secret: rotatedSecret }, await inboundToken(format, rotatedSecret));
    if (moved || (url !== undefined && row.reconfirm) || rotatedSecret !== undefined
      || (eventTypes !== undefined && !sameStringSet(events, row.eventTypes))
      || (q.addressIds !== undefined && !sameNullableStringSet(q.addressIds, row.mailboxIds))
      || format !== row.format || junk !== row.junk
      || (q.include !== undefined && !sameStringSet(q.include, row.include))
      || (q.timeoutSeconds !== undefined && q.timeoutSeconds !== row.timeoutSeconds)
      || (q.retryAttempts !== undefined && q.retryAttempts !== row.retryAttempts)
      || await webhookHeadersChanged(c.env, row.encryptedHeaders, binding, q.headers)) deliveryChanged = true;
    Object.assign(set, { name: q.name, description: q.description, eventTypes, mailboxIds: q.addressIds, format: q.format && format, junk: q.junk !== undefined || format !== row.format ? junk : undefined,
      include: q.include, timeoutSeconds: q.timeoutSeconds, retryAttempts: q.retryAttempts, url, encryptedHeaders: await encryptWebhookHeaders(c.env, headers, binding),
      encryptedSecret: rotatedSecret ? await encrypt(c.env, rotatedSecret, binding) : undefined });
    // A webhook named after its endpoint name keeps the two together.
    if (rekey && row.name === row.key && q.name === undefined) set.name = rekey;
  } else {
    if (retype) set.type = retype;
    if (q.url !== undefined) {
      const nextUrl = pinnedUrl(type, q.url);
      const sameUrl = !retype && !row.reconfirm && row.encryptedTarget !== null && (await decrypt(c.env, row.encryptedTarget, targetBinding(w, row.id))) === nextUrl;
      if (!sameUrl) deliveryChanged = true;
      set.encryptedTarget = await encrypt(c.env, nextUrl, targetBinding(w, row.id));
    }
  }
  if (q.perMinute !== undefined || q.retryOnTimeout !== undefined || q.idempotent !== undefined) {
    const prior = endpointPolicy(row.type, endpointRowOf(row));
    const next: EndpointPolicy = { ...prior, ...Object.fromEntries(Object.entries({ perMinute: q.perMinute, retryOnTimeout: q.retryOnTimeout, idempotent: q.idempotent }).filter(([, v]) => v !== undefined)) };
    if (next.perMinute !== prior.perMinute || next.retryOnTimeout !== prior.retryOnTimeout || next.idempotent !== prior.idempotent) deliveryChanged = true;
    Object.assign(set, { perMinute: next.perMinute, retryOnTimeout: next.retryOnTimeout, idempotent: next.idempotent });
  }
  // lockEndpoint already holds the approval FOR SHARE (before the row lock), so record the tie before writing the row.
  if (deliveryChanged) await recordReceivingTie(tx, c, 'endpoint', row.id, false);
  const [updated] = await tx.update(endpoints).set(set).where(and(eq(endpoints.workspaceId, w), eq(endpoints.id, row.id))).returning();
  if (resumed) { await tx.execute(sql`INSERT INTO jobs(id,type,workspace_id,payload) VALUES(public.row_id('job'),'mailbox.resumeDeliveries',${w},jsonb_build_object('hook',${row.id}::text))`); c.get('actor').wakeJobs = 1; }
  return { row: updated!, ...disclosed };
}
/** Deletes an endpoint the caller locked. `detach` (the webhooks API) hands route references to detachDestination, which
 *  removes it from every route as one routing version when the request says ?detach=true and refuses (409 REFERENCED)
 *  otherwise; without it, a route reference refuses the delete (409 ENDPOINT_IN_USE). */
async function deleteEndpointRecord(tx: DbExecutor, c: Ctx, row: EndpointRecord, detach: boolean) {
  if (detach) await detachDestination(tx, c, row.workspaceId, row.id);
  await assertEndpointUnused(tx, row.workspaceId, { name: row.key, id: row.id }, 'delete');
  await tx.delete(endpoints).where(and(eq(endpoints.workspaceId, row.workspaceId), eq(endpoints.id, row.id)));
}
const inboundToken = async (format: string, secret: string) => format === 'inbound' ? { verificationToken: await (await import('../mailbox/inbound/webhook.js')).verificationToken(secret) } : {};
// The receiver timed out, refused the connection or failed its TLS handshake: the test's result, not a server failure (a 500).
// Node reports a socket or certificate code; a Worker's fetch reports a TypeError. Anything else is a bug and stays a 500.
function transportError(error: unknown): 'timeout' | 'network' | null {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) return 'timeout';
  const code = (error as { code?: unknown } | null)?.code;
  if (error instanceof TypeError || (typeof code === 'string' && /^(?:E[A-Z]+|ERR_TLS_\w+|CERT_\w+|UNABLE_TO_\w+|DEPTH_ZERO_\w+|SELF_SIGNED_\w+)$/.test(code))) return 'network';
  return null;
}
async function debit(tx: DbExecutor, w: string, key: string, limit: number, window: 'day' | 'hour', code: string, message: string) {
  const charge = await tx.execute(sql`INSERT INTO api_request_budgets AS b(workspace_id,key_id,window_start,used) VALUES(${w},${key},date_trunc(${window},now()),1)
    ON CONFLICT(workspace_id,key_id) DO UPDATE SET used=CASE WHEN b.window_start=excluded.window_start THEN b.used+1 ELSE 1 END,window_start=excluded.window_start
    WHERE b.window_start<>excluded.window_start OR b.used<${limit} RETURNING 1`);
  if (!charge.rowCount) throw new ApiError(429, code, message, undefined, true);
}
async function checkExternal(tx: DbExecutor, w: string, address: string) {
  if ((await tx.execute(sql`SELECT FROM mailbox_domains WHERE workspace_id=${w} AND coalesce(receiving_host,name)=split_part(${address},'@',2) LIMIT 1`)).rowCount)
    throw new ApiError(422, 'FORWARD_LOOP', 'Cannot forward to a receiving host of this workspace; mail would loop.', 'address');
}
/** Serializes forward creation, sendForward's final check, and Stop/Decline per (workspace, recipient). Always taken
 *  after any send locks and before locking mailbox_webhooks rows. */
const lockForwardRecipient = (tx: DbExecutor, w: string, addressHash: string, shared = false) =>
  tx.execute(shared
    ? sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`forward-recipient:${w}:${addressHash}`}, 0))`
    : sql`SELECT pg_advisory_xact_lock(hashtextextended(${`forward-recipient:${w}:${addressHash}`}, 0))`);
const declinedUntil = async (tx: DbExecutor, w: string, addressHash: string) =>
  (await tx.execute<{ until: string }>(sql`SELECT (declined_at+interval '30 days')::text AS until FROM mail_forward_declines WHERE workspace_id=${w} AND address_hash=${addressHash} AND declined_at>now()-interval '30 days'`)).rows[0]?.until ?? null;
async function assertNotDeclined(tx: DbExecutor, w: string, address: string, addressHash?: string) {
  const until = await declinedUntil(tx, w, addressHash ?? await digest(address.toLowerCase()));
  if (until) throw new ApiError(409, 'FORWARD_DECLINED', `${address} declined forwarding from this workspace. You can ask again after ${new Date(until).toISOString()}.`, 'address');
}
/** Self-hosted live SES check for a matching operation_domains row (operation_domains itself is inserted before SES
 *  verifies DNS and stores no status column). Returns the verified domain name, or null when unverified/unreachable. */
async function verifySelfHostedDomain(runtime: Runtime, db: DbExecutor, w: string, address: string): Promise<string | null> {
  const host = address.split('@')[1]!;
  const { rows } = await db.execute<{ name: string; region: string }>(sql`SELECT name, region FROM operation_domains
    WHERE workspace_id=${w} AND (name=${host} OR right(${host},length(name)+1)='.'||name) ORDER BY length(name) DESC LIMIT 5`);
  if (!rows.length) return null;
  const { withRegionSettings } = await wrapModuleLoad(() => import('../ses/region-state.js'));
  const { GetEmailIdentityCommand } = await wrapModuleLoad(() => import('@aws-sdk/client-sesv2'));
  const scoped = await withRegionSettings(runtime, w);
  for (const row of rows) {
    if (!scoped.config.regions.includes(row.region)) continue;
    const identity = await (await getSes(scoped, row.region)).send(new GetEmailIdentityCommand({ EmailIdentity: row.name })).catch((error: unknown) => {
      if (error instanceof ModuleLoadError) throw error;
      return null;
    });
    if (identity?.VerifiedForSendingStatus === true && identity.VerificationStatus === 'SUCCESS') return row.name;
  }
  return null;
}
/** Pre-checks external forward-domain ownership outside the write transaction (no DB lock spans DNS or AWS I/O):
 *  on Hosted, verifies no child/intermediate label under an ancestor sending claim is an NS-delegated zone (failing
 *  closed on delegation, >10 labels, or DNS failure); on live self-hosted SES, checks GetEmailIdentity. */
export async function precheckForwardDomain(runtime: Runtime, w: string, spec: NewEndpoint): Promise<ForwardDomainPrecheck | undefined> {
  if (spec.type !== 'forward' || spec.preverify === false) return undefined;
  if (runtime.config.multiTenant) {
    const host = spec.address.split('@')[1]!.toLowerCase();
    const { rows: [claim] } = await runtime.db.execute<{ name: string }>(sql`SELECT dc.name FROM domain_claims dc
      WHERE dc.workspace_id=${w} AND ${claimSends()} AND (dc.name=${host} OR right(${host},length(dc.name)+1)='.'||dc.name)
      ORDER BY length(dc.name) DESC LIMIT 1`);
    if (!claim) return { undelegatedUnder: null };
    if (claim.name === host) return { undelegatedUnder: claim.name };
    const [{ namesUnder }, { delegatedZone }] = await Promise.all([
      wrapModuleLoad(() => import('../domains/receiving/host.js')),
      wrapModuleLoad(() => import('../mailbox/dns.js')),
    ]);
    const names = namesUnder(host, claim.name);
    if (!names.length || names.length > 10) return { undelegatedUnder: null };
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 5000);
    try {
      const results = await Promise.all(names.map(name => delegatedZone(name, controller.signal)));
      return { undelegatedUnder: results.every(r => r === false) ? claim.name : null };
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }
  if (isSimulatedSes(runtime)) return undefined;
  return { selfHosted: await verifySelfHostedDomain(runtime, runtime.db, w, spec.address) };
}
/** The address is on a domain this workspace has proven it controls (a verified sending domain or an undelegated subdomain of one). */
async function ownVerifiedDomain(runtime: Runtime, tx: DbExecutor, w: string, address: string, precheck?: ForwardDomainPrecheck) {
  const host = address.split('@')[1]!.toLowerCase();
  if (runtime.config.multiTenant) {
    const { rows: [claim] } = await tx.execute<{ name: string }>(sql`SELECT dc.name FROM domain_claims dc
      WHERE dc.workspace_id=${w} AND ${claimSends()} AND (dc.name=${host} OR right(${host},length(dc.name)+1)='.'||dc.name)
      ORDER BY length(dc.name) DESC LIMIT 1 FOR SHARE`);
    if (!claim) return false;
    // A child or intermediate host claimed or routed by another workspace belongs to them, not a parent claim
    // (matching domains/receiving/host.ts hostOwners); likewise an NS delegation or closer non-sending claim blocks inheritance.
    const { hostOwners } = await wrapModuleLoad(() => import('../domains/receiving/host.js'));
    const owners = await hostOwners(tx, [host], w, claim.name), taken = owners.taken.get(host);
    if (owners.claimed.has(host) || (taken && !taken.own)) return false;
    if (claim.name !== host) {
      if (precheck?.undelegatedUnder !== claim.name) return false;
      const closer = await tx.execute(sql`SELECT 1 FROM domain_claims dc
        WHERE dc.workspace_id=${w} AND length(dc.name)>length(${claim.name})
          AND (dc.name=${host} OR right(${host},length(dc.name)+1)='.'||dc.name)
          AND NOT (${claimSends()}) LIMIT 1`);
      if (closer.rowCount) return false;
    }
    return true;
  }
  if (isSimulatedSes(runtime)) {
    // Under simulated SES there is no live GetEmailIdentity call: require a verified entry in ses_region_discovery,
    // never a bare operation_domains row inserted before verification.
    const cached = await tx.execute(sql`SELECT 1 FROM operation_domains o
      JOIN ses_region_discovery s ON s.workspace_id=o.workspace_id AND s.region=o.region
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.report->'domains')='array' THEN s.report->'domains' ELSE '[]'::jsonb END) d
      WHERE o.workspace_id=${w} AND (o.name=${host} OR right(${host},length(o.name)+1)='.'||o.name)
        AND lower(d->>'name')=lower(o.name) AND d->>'verificationStatus'='SUCCESS' AND d->'sendingEnabled'='true'::jsonb
      LIMIT 1`);
    return !!cached.rowCount;
  }
  // Live self-hosted SES must be prechecked outside the transaction (precheckForwardDomain); fail closed otherwise
  // so no transaction holds a connection while withRegionSettings queries runtime.db or an AWS call runs.
  const verifiedSelfHosted = precheck?.selfHosted;
  if (verifiedSelfHosted === null || verifiedSelfHosted === undefined) return false;
  const still = await tx.execute(sql`SELECT 1 FROM operation_domains WHERE workspace_id=${w} AND name=${verifiedSelfHosted} AND (name=${host} OR right(${host},length(name)+1)='.'||name) LIMIT 1`);
  return !!still.rowCount;
}
/** The address is the calling person's own recently proven mailbox (account-policy.ts mailboxProven: emailed link/code or
 *  Google-hosted Gmail/Workspace; never GitHub-only, unverified, another person's, a headless API key or an agent token). */
async function ownProvenMailbox(tx: DbExecutor, c: Ctx, w: string, address: string) {
  const a = c.get('actor');
  const userId = a.credential === 'dashboard' && a.keyId.startsWith('user_') ? a.keyId.slice(5)
    : a.credential === 'mcp' && a.keyId.startsWith('mcp_') ? a.userId
    : undefined;
  if (!userId) return false;
  const found = await tx.execute(sql`SELECT 1 FROM workspace_members wm JOIN nightmail_users u ON u.id=wm.user_id
    WHERE wm.workspace_id=${w} AND u.id=${userId} AND lower(u.email)=${address.toLowerCase()} AND ${mailboxProven(sql`u`, !c.env.config.multiTenant)}
    LIMIT 1`);
  return !!found.rowCount;
}
/**
 * Why the confirmation request from `from` to `to` wouldn't be sent, by the send's own checks of the built-in domain
 * (assertBuiltinStillSends, assertBuiltinRecipients): it stops sending once a domain of the workspace's own is verified,
 * and may send only to members' sign-in addresses. The refusal's code, else null. Reads only.
 */
async function cannotAsk(runtime: Runtime, tx: DbExecutor, w: string, from: string, to: string) {
  try { await assertBuiltinStillSends(runtime, tx, w, [from]); await assertBuiltinRecipients(runtime, tx, w, [{ from, recipients: [to] }]); return null; }
  catch (error) { if (error instanceof ApiError && (error.code === 'OWN_DOMAIN_VERIFIED' || error.code === 'BUILTIN_DOMAIN_RECIPIENT')) return error.code; throw error; }
}
type CannotAsk = NonNullable<Awaited<ReturnType<typeof cannotAsk>>>;
/** Whether `from` can send `to` the confirmation request (the built-in domain's limits); see cannotAsk. */
export const canAsk = async (runtime: Runtime, tx: DbExecutor, w: string, from: string, to: string) => !await cannotAsk(runtime, tx, w, from, to);
/**
 * An address the confirmation request to `to` could come from when no address of the workspace can send it: forward@ (or
 * forward-2@…, the first free) at a host that receives mail now, takes an address as it is, and may send to `to`: one of
 * its own verified domains first, else its built-in domain. Never a host where creating the address would turn
 * receiving on (an MX record to publish, and mail moved from wherever it goes today): that is the owner's choice, made
 * where they see the record. Else null, with why each host that receives can't ask.
 */
async function suggestedSender(runtime: Runtime, tx: DbExecutor, w: string, to: string) {
  const { rows: hosts } = !runtime.config.multiTenant ? await tx.execute<{ host: string }>(sql`SELECT name AS host FROM mailbox_domains WHERE workspace_id=${w} AND parent_id IS NULL AND status='active' ORDER BY created_at LIMIT 1`)
    : await tx.execute<{ host: string }>(sql`SELECT coalesce(md.receiving_host,md.name) AS host FROM mailbox_domains md
      JOIN operation_domains d ON d.id=md.domain_id AND d.workspace_id=md.workspace_id JOIN domain_claims dc ON dc.workspace_id=d.workspace_id AND dc.name=d.name
      WHERE md.workspace_id=${w} AND md.status='active' AND ${claimSends()} AND ${hostTakesAddresses(w)}
      ORDER BY coalesce(dc.identity ? 'builtin',false),d.created_at,md.parent_id NULLS FIRST,md.created_at LIMIT 10`);
  const refused = new Set<CannotAsk>();
  for (const { host } of hosts) {
    const why = await cannotAsk(runtime, tx, w, `forward@${host}`, to);
    if (why) { refused.add(why); continue; }
    const taken = new Set((await tx.execute<{ address: string }>(sql`SELECT address FROM mailbox_addresses WHERE workspace_id=${w} AND address LIKE ${'forward%@' + host}`)).rows.map(r => r.address));
    for (let n = 1; ; n++) { const address = `${n === 1 ? 'forward' : `forward-${n}`}@${host}`; if (!taken.has(address)) return { address, refused }; }
  }
  return { address: null, refused };
}
/** Hosted: the workspace's own verified domain a confirmation request would come from, where nothing receives yet. */
async function ownSendingDomain(tx: DbExecutor, w: string) {
  return (await tx.execute<{ id: string; name: string }>(sql`SELECT d.id,d.name FROM operation_domains d JOIN domain_claims dc ON dc.workspace_id=d.workspace_id AND dc.name=d.name
    WHERE d.workspace_id=${w} AND ${claimSends()} AND NOT coalesce(dc.identity ? 'builtin',false) ORDER BY dc.sending_state<>'verified',d.created_at LIMIT 1`)).rows[0];
}
/**
 * The workspace's permanent addresses, then its persistent inboxes that send (nothing expiring), each oldest first, those
 * at a host that receives mail now before any other. Addresses come first, so a workspace that has one sends from what it
 * sent from before inboxes could; the built-in domain's inbox (often the oldest mailbox) is taken only when nothing else can.
 */
const permanentSenders = (tx: DbExecutor, w: string, limit: number, excludeHost?: string | null) => tx.select().from(mailboxes).where(and(
    eq(mailboxes.workspaceId, w),
    workspaceSender(sql`${mailboxes}`),
    excludeHost ? sql`lower(split_part(${mailboxes.address},'@',2))<>${excludeHost} AND right(lower(split_part(${mailboxes.address},'@',2)),length(${excludeHost})+1)<>'.'||${excludeHost}` : undefined,
  ))
  .orderBy(sql`${mailboxes.kind}='inbox'`, sql`(SELECT md.status='active' FROM mailbox_domains md WHERE md.id=${mailboxes.domainId} AND md.workspace_id=${w}) IS NOT TRUE`, mailboxes.createdAt, mailboxes.id).limit(limit);
/**
 * The permanent address a forward's confirmation request to `to` is sent from: `from`, else the workspace's oldest that
 * can send it (one at a host that receives mail now before any other; the built-in domain stops sending once a domain
 * of the workspace's own is verified, and may send only to members). A persistent inbox created with sending on is one
 * of them. An expiring inbox only replies, an expiring address may be gone and an inbox created with sending off never
 * sends, so none of those sends it; a `from` the built-in domain can't send from is refused by the send, as any email
 * from it is. Refused here (FORWARD_SENDER_REQUIRED), the answer names an address to create and the exact calls
 * (error.details[0].suggestedFrom; the dashboard offers to create it in one click), or, with none that could ask, what
 * to do first (error.details[0].reason: domain_not_receiving with the domain and its ID, builtin_members_only, or
 * no_receiving_domain).
 */
async function senderBox(runtime: Runtime, tx: DbExecutor, w: string, to: string, from?: string, create?: (address: string) => Promise<typeof mailboxes.$inferSelect>) {
  const refused = new Set<CannotAsk>();
  let box: typeof mailboxes.$inferSelect | undefined, none = false;
  if (from) {
    [box] = await tx.select().from(mailboxes).where(and(eq(mailboxes.workspaceId, w), sql`(${mailboxes.id}=${from} OR ${mailboxes.id}=(SELECT mailbox_id FROM mailbox_addresses WHERE workspace_id=${w} AND address=${from.toLowerCase()}))`));
    if (box && sendsForWorkspace(box)) return box;
  } else {
    const boxes = await permanentSenders(tx, w, 20);
    for (const candidate of boxes) { const why = await cannotAsk(runtime, tx, w, candidate.address, to); if (!why) return candidate; refused.add(why); }
    none = !boxes.length;
  }
  const suggested = await suggestedSender(runtime, tx, w, to);
  // createSender: the suggested address, made here, sends it (from is the caller's own choice and is never replaced).
  if (!from && create && suggested.address) return create(suggested.address);
  for (const why of suggested.refused) refused.add(why);
  const own = !suggested.address && runtime.config.multiTenant && !refused.has('BUILTIN_DOMAIN_RECIPIENT') ? await ownSendingDomain(tx, w) : undefined;
  const reason = suggested.address ? null : own ? 'domain_not_receiving' : refused.has('BUILTIN_DOMAIN_RECIPIENT') ? 'builtin_members_only' : 'no_receiving_domain';
  const why = from ? (!box ? `${from} isn’t one of this workspace’s addresses.`
      : !permanentMailbox(box) ? (box.kind === 'inbox' ? `${box.address} is an expiring inbox, which only replies, so it can’t send the confirmation request.` : `${box.address} expires, so it can’t send the confirmation request.`)
      : `${box.address} is an inbox with sending off, so it can’t send the confirmation request. Turn it on with PATCH /v1/inboxes/${box.id} and {"send":{"enabled":true}}.`)
    : none ? 'Forwarding first emails the recipient a confirmation request from one of your permanent addresses, and this workspace has none yet.'
    : `Forwarding first emails the recipient a confirmation request from one of your permanent addresses, and none of them can send it to ${to}.`;
  const fix = suggested.address ? ` Create one with POST /v1/inbound/addresses and {"address":"${suggested.address}"}, then send this again with "from":"${suggested.address}".`
    : reason === 'domain_not_receiving' ? ` It needs an address at ${own!.name}, which doesn’t receive mail yet. Turn receiving on at ${own!.name} or a subdomain of it with POST /v1/inbound/domains/${own!.id}/hosts and publish its MX record, create a permanent address there with POST /v1/inbound/addresses, then send this again with its address as "from".`
    : reason === 'builtin_members_only' ? ` The built-in domain sends only to members of this workspace at their sign-in addresses: forward to one of those, or verify a domain of your own with POST /v1/domains and create an address there that receives mail.`
    : runtime.config.multiTenant ? ' No domain of this workspace receives mail yet. Turn receiving on for one with POST /v1/inbound/domains/{id}/hosts and publish its MX record, create a permanent address there with POST /v1/inbound/addresses, then send this again with its address as "from".'
    : ' No domain receives mail yet. Enable receiving for one with POST /v1/inbound/domains/{id}/enable, create a permanent address on it with POST /v1/inbound/addresses, then send this again with its address as "from".';
  const error = new ApiError(422, 'FORWARD_SENDER_REQUIRED', why + fix, 'from');
  error.details = [suggested.address ? { suggestedFrom: suggested.address } : { reason: reason!, ...(own ? { domain: own.name, domainId: own.id } : {}) }];
  throw error;
}
// Forwarding's links are on the receiving address's link host (src/domains/link-domains.ts), as an unsubscribe link is.
const forwardBase = (origin: string) => origin.replace(/\/$/, '') + '/v1/forwarding';
/**
 * Emails the recipient a single-use, 7-day confirmation link, as text and as HTML in the account emails' layout
 * (auth/customer-notices.ts renderNotice). The message is sealed: the workspace's sent-mail views show it with the link
 * withheld, because the link alone confirms. It is from a name, never a bare address (automatedFromName).
 */
async function requestConfirmation(c: Ctx, tx: DbExecutor, w: string, endpointId: string, address: string, from?: string, createSender = false) {
  let made: { id: string; address: string } | null = null;
  const box = await senderBox(c.env, tx, w, address, from, createSender ? async sender => { const box = await createSenderAddress(c, tx, w, sender); made = { id: box.id, address: box.address }; return box; } : undefined);
  const origin = await linkOrigin(c.env, tx, w, box.address, 'forward');
  const addressHash = await digest(address.toLowerCase());
  await assertNotDeclined(tx, w, address, addressHash);
  await debit(tx, w, 'forward-verification', 20, 'day', 'FORWARD_LIMIT', 'At most 20 forward confirmation requests per workspace per day.');
  await debit(tx, w, 'forward-verification:' + addressHash, 3, 'day', 'FORWARD_LIMIT', 'At most 3 confirmation requests per address per day.');
  // Across every workspace: one address cannot be flooded with requests by many workspaces.
  await debit(tx, 'global', 'forward-verification:' + addressHash, 5, 'day', 'FORWARD_LIMIT', 'This address has received too many confirmation requests today.');
  const token = randomSecret('fwd_');
  const { renderNotice } = await wrapModuleLoad(() => import('../auth/customer-notices.js')), fromName = await automatedFromName(tx, w, box);
  const url = `${forwardBase(origin)}/confirm/${token}`, subject = `Confirm email forwarding from ${box.address}`;
  const asked = `${box.address} would like to forward the email it receives to ${address}.`, held = 'Nothing is forwarded until you allow it. Forwarded emails arrive with their attachments, and each one has a link to stop.';
  const unknown = `If you don’t recognize this request, ignore this email or choose Decline. Declining stops ${box.address} from asking again for 30 days.`;
  // Plain-text part carries the raw confirmation URL; HTML stays focused on the single action button.
  const { html } = renderNotice({ subject, lines: [asked, held], action: { label: 'Review the request', url }, why: `The link works for 7 days. ${unknown}` }, c.env.config.publicUrl);
  // Queue the email FIRST so locks follow the single global order shared with sendForward and Stop/Decline:
  // send locks (mailboxes -> lockSendScope) -> lockForwardRecipient -> mailbox_webhooks FOR UPDATE.
  await sendFromMailbox(c.env, tx, {
    // The workspace's own request, from a sender senderBox chose (store.ts workspaceSender).
    asWorkspace: true,
    actor: c.get('actor'), scope: { workspaceId: w }, mailbox: box, from: box.address, fromName, to: [address], cc: [], bcc: [], replyTo: [],
    subject, html,
    text: `${asked}\n\n${held}\n\nTo allow or decline, open this link within 7 days:\n${url}\n\n${unknown}\n`,
    inReplyTo: null, references: [], headers: [], attachments: [], autoSubmitted: 'auto-generated', sealed: true,
  });
  await lockForwardRecipient(tx, w, addressHash);
  await assertNotDeclined(tx, w, address, addressHash);
  const locked = await lockEndpointRow(tx, w, endpointId, 'forward');
  if (!locked) throw new ApiError(404, 'NOT_FOUND', 'Forward endpoint was not found.');
  if (locked.type !== 'forward') throw new ApiError(422, 'VERIFICATION_NOT_NEEDED', `${locked.type} endpoints need no recipient confirmation.`);
  if (locked.verified) throw new ApiError(409, 'ALREADY_CONFIRMED', `${locked.key} is already confirmed.`);
  // A forward declined over 30 days ago may be asked again; one declined within 30 days is refused even if its decline row was cleared.
  const rowDeclined = (await tx.execute<{ until: string }>(sql`SELECT (declined_at+interval '30 days')::text AS until FROM mailbox_webhooks WHERE workspace_id=${w} AND id=${endpointId} AND declined_at>now()-interval '30 days'`)).rows[0]?.until;
  if (rowDeclined) throw new ApiError(409, 'FORWARD_DECLINED', `${address} declined forwarding from this workspace. You can ask again after ${new Date(rowDeclined).toISOString()}.`, 'address');
  await tx.execute(sql`UPDATE mailbox_webhooks SET proof_hash=${await digest(token)},expires_at=now()+interval '7 days',requested_at=now(),request_from=${box.address},declined_at=NULL WHERE workspace_id=${w} AND id=${endpointId}`);
  return made;
}
/**
 * The address createSender makes to send a confirmation request from, as createInboundAddress makes one at a host that
 * receives mail now (suggestedSender only offers such hosts, so nothing is turned on): in the caller's transaction,
 * which holds the address lane, audited, with its address.created event. It starts empty.
 */
async function createSenderAddress(c: Ctx, tx: DbExecutor, w: string, address: string) {
  const host = address.split('@')[1]!;
  const [domain] = await tx.select({ id: mailboxDomains.id }).from(mailboxDomains).where(and(eq(mailboxDomains.workspaceId, w), sql`coalesce(${mailboxDomains.receivingHost},${mailboxDomains.name})=${host} AND ${mailboxDomains.status}='active'`)).limit(1);
  if (!domain) throw new ApiError(409, 'MAILBOX_DOMAIN_NOT_ENABLED', `${host} doesn’t receive mail, so ${address} can’t be made to send the confirmation request.`, 'createSender');
  const box = await createMailbox(tx, { workspaceId: w }, { domainId: domain.id, domainName: host, address, origin: 'api' });
  await recordAudit(tx, c, { action: 'address.create', workspaceId: w, target: { type: 'address', id: box.id }, after: { address: box.address, key: null, publicAddress: null, aliases: 0, rules: 0, for: 'forward confirmation' } });
  await recordEvents(tx, w, [{ type: 'address.created', mailboxId: box.id, data: { origin: 'api', address: box.address } }]);
  return box;
}

/**
 * Emails a forward's recipient a new confirmation link (sendEndpointVerification), in the caller's transaction, as the
 * request's actor: refused unless the endpoint is a forward not yet confirmed. The support agent's resend runs this too.
 * The new link replaces the earlier one, which stops working. null: no such endpoint in the workspace.
 */
export async function resendForwardConfirmation(c: Ctx, tx: DbExecutor, w: string, where: { id: string } | { name: string }, from?: string) {
  // Peek unlocked under the address lane; requestConfirmation takes send locks -> lockForwardRecipient -> mailbox_webhooks FOR UPDATE.
  await lockMailboxLane(tx, w, 'address');
  const [row] = await tx.select().from(endpoints).where(and(eq(endpoints.workspaceId, w), 'id' in where ? eq(endpoints.id, where.id) : eq(endpoints.key, where.name)));
  if (!row) return null;
  await holdReceiving(tx, c);
  if (row.type !== 'forward') throw new ApiError(422, 'VERIFICATION_NOT_NEEDED', `${row.type} endpoints need no recipient confirmation.`);
  if (row.verified) throw new ApiError(409, 'ALREADY_CONFIRMED', `${row.key} is already confirmed.`);
  await requestConfirmation(c, tx, w, row.id, await decrypt(c.env, row.encryptedTarget!, targetBinding(w, row.id)), from);
  return row;
}

export function registerEndpoints(app: App) {
  const manage = 'create, change, test or delete endpoints';
  registerReplyForwarding(app);
  const findEndpoint = async (db: DbExecutor, w: string, name: string) => { const row = (await endpointRows(db, w, { name, limit: 1 }))[0]; if (!row) throw missingEndpoint(name); return row; };
  app.openapi(createRoute({ ...meta, method: 'get', path: base, operationId: 'listEndpoints', summary: 'List endpoints rules can call', request: { query: z.object({ type: z.enum(types).optional(), cursor: z.string().max(64).optional(), limit: z.coerce.number().int().min(1).max(200).default(100) }) }, responses: { 200: response(z.object({ data: z.array(Endpoint), nextCursor: z.string().nullable() }).openapi('EndpointPage')), ...errors } }), async c => {
    const a = receivingAdmin(c), w = a.workspaceId, showPath = canViewWebhookUrlPath(a), q = c.req.valid('query'), rows = await endpointRows(c.env.db, w, q);
    return c.json({ data: await Promise.all(rows.slice(0, q.limit).map(r => endpointView(c.env, w, r, showPath))), nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.key : null }, 200);
  });
  app.openapi(createRoute({ ...meta, method: 'get', path: `${base}/{name}`, operationId: 'getEndpoint', summary: 'Read an endpoint', description: 'Read one endpoint, its status and the next step.', request: { params: NameParam }, responses: { 200: response(Endpoint), ...errors } }), async c => {
    const w = receivingAdmin(c).workspaceId, row = await findEndpoint(c.env.db, w, c.req.valid('param').name);
    if (row.type === 'forward') {
      // Uses mailbox_webhook_deliveries_created_page(webhook_id, created_at, id) without sorting.
      const last = (await c.env.db.execute<{ status: string; last_error: string | null }>(sql`
        SELECT status, last_error FROM mailbox_webhook_deliveries
        WHERE webhook_id=${row.id} AND workspace_id=${w} AND status IN ('delivered','failed')
        ORDER BY created_at DESC, id DESC LIMIT 1`)).rows[0];
      row.last_error = last?.status === 'failed' ? last.last_error : null;
    }
    return c.json(await endpointView(c.env, w, row, canViewWebhookUrlPath(c.get('actor'))), 200);
  });
  app.openapi(createRoute({
    ...meta, method: 'post', path: base, operationId: 'createEndpoint', summary: 'Create an endpoint',
    description: 'Create a named Slack, Discord, webhook or forward endpoint. Slack and Discord URLs are credentials: stored encrypted, pinned to the provider host and never returned. A webhook endpoint is a route-only inbound webhook; its signing secret is returned once. A forward emails its recipient a single-use confirmation link (7 days); it stays pending until they choose Allow. By default (preverify: auto), an address on a domain this workspace has verified or the calling user’s own recently proven sign-in mailbox is ready at once, and any other address is emailed. A rule calls it as endpoints.<name>() and a route forwards to it as forward:<name>, also while it waits: the recipient gets each message received from the moment they allow it, whole (text, HTML and attachments), and none received before.',
    request: { body: json(CreateEndpoint) }, responses: { 201: response(Endpoint.extend({
      secret: z.string().optional().describe('Webhook signing secret, shown once.'),
      confirmation: z.enum(['emailed', 'skipped']).optional().describe('A forward: emailed, its recipient was asked to confirm (requestFrom names the address that asked); skipped, preverified and ready at once.'),
      createdSender: z.object({ id: z.string(), address: z.string() }).optional().describe('A forward made with createSender: the address created to send the confirmation request.'),
    }).openapi('CreatedEndpoint')), ...errors },
  }), async c => {
    const q = c.req.valid('json'), w = receivingAdmin(c, manage).workspaceId;
    const spec: NewEndpoint = q.type === 'webhook'
      ? { type: 'webhook', key: q.name, name: q.name, url: q.url, description: '', eventTypes: [], addressIds: null, paused: false, format: legacyWebhookFormat, headers: q.headers, timeoutSeconds: q.timeoutSeconds, retryAttempts: q.retryAttempts }
      : q.type === 'forward' ? { type: 'forward', key: q.name, address: q.address, from: q.from, preverify: q.preverify, createSender: q.createSender } : { type: q.type, key: q.name, url: q.url };
    const precheck = await precheckForwardDomain(c.env, w, spec);
    const { row, secret, createdSender } = await c.env.db.transaction(async tx => {
      const created = await createEndpointRecord(tx, c, w, spec, 'name', precheck);
      // Slack and Discord URLs are credentials: only a forward's address is named.
      await recordAudit(tx, c, { action: 'endpoint.create', workspaceId: w, target: { type: 'endpoint', id: created.row.id }, after: { name: q.name, type: q.type,
        ...(q.type === 'webhook' ? { headerNames: q.headers?.map(h => h.name) } : q.type === 'forward' ? { address: q.address, preverified: created.row.verified } : {}) } });
      return created;
    });
    c.header('Cache-Control', 'no-store');
    const created = await endpointView(c.env, w, endpointRowOf(row), canViewWebhookUrlPath(c.get('actor')));
    if (created.status === 'pending' || createdSender) c.get('actor').wakeJobs = 1;
    return c.json({ ...created, ...(secret ? { secret } : {}), ...(q.type === 'forward' ? { confirmation: row.verified ? 'skipped' as const : 'emailed' as const } : {}), ...(createdSender ? { createdSender } : {}) }, 201);
  });
  app.openapi(createRoute({ ...meta, method: 'patch', path: `${base}/{name}`, operationId: 'updateEndpoint', summary: 'Edit an endpoint',
    description: 'Edit an endpoint: its name, type, URL, pause state, rate or retry policy. Send only what changes. URLs and headers are write-only: an omitted url keeps the current one, and none is ever returned. Moving an inbound-format webhook to a new URL rotates its signing secret and returns secret and verificationToken once. A forward’s address is fixed (its recipient confirmed it); create a new forward instead. An owner or admin’s own MCP sign-in may edit any endpoint (any non-descriptive delivery change ties it to that approval); an API key created by an MCP approval edits only endpoints that approval created that no other owner’s rule or route uses (403 ENDPOINT_NOT_OWNED).',
    request: { params: NameParam, body: json(UpdateEndpoint) }, responses: { 200: response(Endpoint.extend({
      secret: z.string().optional().describe('New webhook signing secret, shown once when moving an inbound-format webhook to a new URL.'),
      verificationToken: z.string().optional().describe('New X-Webhook-Verification-Token for an inbound-format webhook, shown once when its URL changes.'),
    }).openapi('UpdatedEndpoint')), ...errors } }), async c => {
    const w = receivingAdmin(c, manage).workspaceId, name = c.req.valid('param').name, { name: rename, ...q } = c.req.valid('json');
    const { row: updated, ...secrets } = await c.env.db.transaction(async tx => {
      // lockEndpoint holds the approval FOR SHARE; changeEndpointRecord records a tie (created = false) iff a delivery field actually changed.
      const row = await lockEndpoint(tx, c, w, { name }, false, true);
      if (!row) throw missingEndpoint(name);
      const changed = await changeEndpointRecord(tx, c, row, { ...q, key: rename });
      const next = changed.row;
      // URLs and header values are credentials: only that they changed is recorded (in fields), never their values.
      await recordAudit(tx, c, { action: 'endpoint.update', workspaceId: w, target: { type: 'endpoint', id: row.id }, details: { fields: Object.keys(c.req.valid('json')) },
        ...(next.key !== row.key || next.type !== row.type ? { before: { name, type: row.type } } : {}),
        after: { name: next.key, type: next.type, paused: q.paused, perMinute: q.perMinute, retryOnTimeout: q.retryOnTimeout, idempotent: q.idempotent, timeoutSeconds: q.timeoutSeconds, retryAttempts: q.retryAttempts, headerNames: q.headers?.map(h => h.name) } });
      return changed;
    });
    if (secrets.secret || secrets.verificationToken) c.header('Cache-Control', 'no-store');
    return c.json({ ...await endpointView(c.env, w, endpointRowOf(updated), canViewWebhookUrlPath(c.get('actor'))), ...secrets }, 200);
  });
  app.openapi(createRoute({ ...meta, method: 'delete', path: `${base}/{name}`, operationId: 'deleteEndpoint', summary: 'Delete an endpoint', description: 'Delete an endpoint no rule or route uses. An API key created by an MCP approval deletes only endpoints that approval created (403 ENDPOINT_NOT_OWNED).', request: { params: NameParam }, responses: { 200: response(z.object({ name: Name, deleted: z.literal(true) }).openapi('DeletedEndpoint')), ...errors } }), async c => {
    const w = receivingAdmin(c, manage).workspaceId, name = c.req.valid('param').name;
    await c.env.db.transaction(async tx => {
      const row = await lockEndpoint(tx, c, w, { name }, false, true);
      if (!row) throw missingEndpoint(name);
      await deleteEndpointRecord(tx, c, row, false);
      await recordAudit(tx, c, { action: 'endpoint.delete', workspaceId: w, target: { type: 'endpoint', id: row.id }, before: { name, type: row.type } });
    });
    return c.json({ name, deleted: true as const }, 200);
  });
  app.openapi(createRoute({ ...meta, method: 'post', path: `${base}/{name}/verification`, operationId: 'sendEndpointVerification', summary: 'Resend a forward confirmation link', description: 'Email a forward recipient a new confirmation link. For a pending, expired or (after 30 days) declined forward. The recipient must open the link and choose Allow; no API call can confirm on their behalf.', request: { params: NameParam, body: json(z.object({ from: z.string().max(254).optional() }).strict()) }, responses: { 202: response(Endpoint), ...errors } }), async c => {
    const w = receivingAdmin(c, manage).workspaceId, name = c.req.valid('param').name, q = c.req.valid('json');
    await c.env.db.transaction(async tx => { if (!await resendForwardConfirmation(c, tx, w, { name }, q.from)) throw missingEndpoint(name); });
    c.get('actor').wakeJobs = 1;
    return c.json(await endpointView(c.env, w, await findEndpoint(c.env.db, w, name), canViewWebhookUrlPath(c.get('actor'))), 202);
  });
  app.openapi(createRoute({ ...meta, method: 'post', path: `${base}/{name}/test`, operationId: 'testEndpoint', summary: 'Test an endpoint', description: 'Post a fixed test message to a Slack, Discord or webhook endpoint now. Bypasses rules and queues: one synchronous post, counted against the endpoint rate. Forwards send real mail, so they are not tested this way; use testRules for a dry run. An API key created by an MCP approval tests only an endpoint that approval created, and never one another owner’s rule or route uses (403 ENDPOINT_NOT_OWNED).', request: { params: NameParam }, responses: { 200: response(z.object({ ok: z.boolean(), status: z.number().int().nullable(), error: z.string().nullable() }).openapi('EndpointTest')), ...errors } }), async c => {
    const w = receivingAdmin(c, manage).workspaceId, name = c.req.valid('param').name;
    const [row] = await c.env.db.select().from(endpoints).where(and(eq(endpoints.workspaceId, w), eq(endpoints.key, name)));
    if (!row) throw missingEndpoint(name);
    await approvalChanges(c.env.db, c, w, row);
    if (row.type === 'forward') throw new ApiError(422, 'FORWARD_TEST_UNAVAILABLE', 'Forwards send real mail. Dry-run the rule with testRules instead.');
    if (needsUrl(row)) throw resumeNeedsUrl(); // Nothing is posted to a held endpoint, a test included.
    await debit(c.env.db, w, 'endpoint-test:' + row.id, 60, 'hour', 'ENDPOINT_TEST_LIMIT', 'At most 60 endpoint tests per hour.');
    const chat = row.type === 'webhook' ? null : {
      url: pinnedUrl(row.type, await decrypt(c.env, row.encryptedTarget!, targetBinding(w, row.id))),
      body: JSON.stringify(renderChat(row.type, { [row.type === 'slack' ? 'text' : 'content']: `Test from ${productName}: ${endpointCall(name)} is connected.` })),
    };
    const sendTestWebhook = row.type === 'webhook' ? (await import('../mailbox/inbound/webhook.js')).sendTestWebhook : null;
    try {
      const result = chat
        ? await postWebhook(c.env, chat.url, {}, chat.body, null, targetBinding(w, row.id))
        : await sendTestWebhook!(c.env, row, {});
      const ok = result.status >= 200 && result.status < 300;
      return c.json({ ok, status: result.status, error: ok ? null : `HTTP ${result.status}` }, 200);
    } catch (e) {
      const error = e instanceof JobDeferred ? 'WEBHOOK_COOLING_DOWN'
        : e instanceof ApiError && e.status < 500 ? e.code
        : !(e instanceof ApiError) && transportError(e) ? 'NETWORK_ERROR'
        : null;
      if (!error) throw e;
      return c.json({ ok: false, status: null, error }, 200);
    }
  });
  registerForwardPages(app);
}

// ── /v1/inbound/webhooks: webhook endpoints, named or not ─────────────────────────────────
// The native format is called nightmail. Requests may still name it bane (brand.ts legacyWebhookFormat), and webhooks store
// it as bane: the database constrains and compares the stored value, so every existing webhook delivers as before.
export const storedFormat = (format: typeof webhookFormat | typeof legacyWebhookFormat | 'inbound'): StoredFormat => format === 'inbound' ? 'inbound' : legacyWebhookFormat;
const shownFormat = (format: StoredFormat): typeof webhookFormat | 'inbound' => format === 'inbound' ? 'inbound' : webhookFormat;
const formatHelp = `${webhookFormat} (default): ${productName}'s thin signed event. inbound: inbound.new's email.received body with its X-Webhook-Verification-Token, X-Endpoint-ID, X-Webhook-Event and X-Webhook-Timestamp headers, plus ${productName}'s signature headers. Any credential that can read the message can follow its attachment downloadUrl, an inbound key for its address included; rawUrl needs an owner or admin session, or an unrestricted manage API key.`;
const FormatInput = z.enum([webhookFormat, 'inbound', legacyWebhookFormat]).describe(`${formatHelp} ${legacyWebhookFormat} is the earlier name of ${webhookFormat}, still accepted.`);
// Delivery settings a route webhook needs. The inbound format replays inbound.new's email.received for receivers moved from it.
const hookOptions={key:RoutingKey.nullable().describe('Its endpoint name: rules call it as endpoints.<key>(…) and routes can name it as webhook:<key>. Shared with Slack, Discord and forward endpoint names.'),name:z.string().max(120).nullable().describe('Display name; sent as endpoint.name in the inbound format.'),
  format:z.enum([webhookFormat,'inbound']).describe(formatHelp),
  junk:z.enum(['skip','include']).describe(`include delivers junk mail (SES spam verdict not PASS) as message.junk, or with spam.isJunk in the inbound format. Defaults to skip for ${webhookFormat} and include for inbound.`),
  include:z.array(z.enum(['message','raw'])).max(2).describe(`${webhookFormat} format: also embed the message (text and HTML up to 256 KiB, attachment metadata) and raw MIME in message events. The signed JSON is capped at 512 KiB; fetch omitted content by URL. Attachment urls open for any credential that can read the message; rawUrl needs an owner or admin session, or an unrestricted manage API key.`),
  timeoutSeconds:z.number().int().min(1).max(30).describe('Seconds to wait for a 2xx response. Default 5.'),
  retryAttempts:z.number().int().min(0).max(10).describe(`Retries after a failed attempt, backing off from 15 seconds to 12 hours. Default 9 for ${webhookFormat}, 3 for inbound.`)};
const InboundWebhookSchema = z.object({ id: z.string(), url: WebhookUrlHint, description: z.string(), eventTypes: z.array(z.enum(inboundEventTypes)), paused: z.boolean(), headers: WebhookHeaderViews, createdAt: z.string(), updatedAt: z.string(), addressIds: z.array(z.string()).nullable(), approval: approvalField }).extend(hookOptions).openapi('InboundWebhook');
const DeliverySchema = z.object({ id: z.string(), webhookId: z.string(), eventId: z.string(), status: z.enum(['pending', 'delivered', 'failed','paused']), attemptCount: z.number().int(), lastStatusCode: z.number().nullable(), lastError: z.string().nullable(), createdAt: z.string(), updatedAt: z.string() }).openapi('InboundWebhookDelivery');
const Limit = z.coerce.number().int().min(1).max(100).default(25);
export const Ok = z.object({ ok: z.literal(true) }).openapi('InboundOk');
type Access = { access: (c: Ctx) => MailboxAccess; admin: (c: Ctx) => MailboxAccess };

const isWebhook = (w: string, webhookId: string) => and(eq(endpoints.workspaceId, w), eq(endpoints.id, webhookId), eq(endpoints.type, 'webhook'));
const notFound = () => new ApiError(404, 'NOT_FOUND', 'Webhook was not found.');
const getWebhook = async (db: DbExecutor, w: string, webhookId: string) => { const [row] = await db.select().from(endpoints).where(isWebhook(w, webhookId)); if (!row) throw notFound(); return row; };
// Charge actual queued copies, not API requests. A rejected charge rolls the requeue and its jobs back.
const requeue=(wid:string,condition:ReturnType<typeof sql>)=>sql`WITH resumed AS (UPDATE mailbox_webhook_deliveries SET last_redelivery_at=now(),status='pending',generation=generation+1,last_error=NULL,updated_at=now() WHERE workspace_id=${wid} AND ${condition} RETURNING *), reset_success AS (DELETE FROM mail_action_attempts a USING resumed r WHERE a.workspace_id=r.workspace_id AND a.delivery_id=r.id AND a.state='delivered') INSERT INTO jobs(id,type,workspace_id,payload) SELECT public.row_id('job'),'mailbox.webhook',workspace_id,jsonb_build_object('deliveryId',id,'generation',generation) FROM resumed`;
// The manual posts a person asks for, shared by their public routes and the support actions they confirm signed in.
type InboundTest = { format?: z.infer<typeof FormatInput>; overrideUrl?: string };
/** Testing an inbound webhook (POST /v1/inbound/webhooks/{id}/test): posts a synthetic message.received and returns the receiver's status. */
export async function testInboundWebhook(runtime: Runtime, w: string, webhookId: string, input: InboundTest = {}) {
  return postInboundTest(runtime, await prepareInboundTest(runtime.db, w, webhookId, input), input);
}
/** A test's checks and its one manual post's charge, in `db` (a support action commits them with its decision). */
export async function prepareInboundTest(db: DbExecutor, w: string, webhookId: string, input: InboundTest = {}) {
  const row = await getWebhook(db, w, webhookId);
  // Nothing is posted to a held webhook's saved URL, a test included; a test to another URL is not affected.
  if (row.paused && row.reconfirm && !input.overrideUrl) throw resumeNeedsUrl();
  await chargeManualDelivery(db, row.workspaceId, 1);
  return row;
}
/** Posts a prepared test and returns the receiver's status. */
export async function postInboundTest(runtime: Runtime, row: EndpointRecord, input: InboundTest = {}) {
  const { sendTestWebhook } = await import('../mailbox/inbound/webhook.js');
  try { return { statusCode: (await sendTestWebhook(runtime, row, { ...input, format: input.format && storedFormat(input.format) })).status }; }
  catch (error) {
    if (error instanceof JobDeferred) throw new ApiError(503, 'WEBHOOK_COOLING_DOWN', `This endpoint timed out three times in a row; ${productName} tries it again after ${error.availableAt}.`, undefined, true);
    if (error instanceof ApiError) throw error;
    const kind = transportError(error);
    if (!kind) throw error;
    throw new ApiError(503, 'WEBHOOK_UNREACHABLE', kind === 'timeout' ? `The endpoint did not answer within ${row.timeoutSeconds} seconds.` : 'The endpoint could not be reached.', undefined, true);
  }
}
/** Redelivering a received message (POST /v1/inbound/messages/{messageId}/redeliver), in the caller's transaction: how many copies it queued and charged. */
export async function redeliverMessage(tx: DbExecutor, w: string, messageId: string, destination?: string) {
  const n = (await tx.execute(requeue(w, sql`routed AND payload->>'messageId'=${messageId} AND status IN ('delivered','failed') AND (status='failed' OR last_redelivery_at IS NULL OR last_redelivery_at<=now()-interval '10 minutes') AND webhook_id IN (SELECT id FROM mailbox_webhooks WHERE workspace_id=${w} AND NOT paused ${destination ? sql`AND id=${destination}` : sql``})`))).rowCount ?? 0;
  await chargeManualDelivery(tx, w, n); return n;
}
/** Retrying a failed inbound-webhook delivery (POST /v1/inbound/webhooks/{id}/deliveries/{deliveryId}/retry), in the caller's transaction. */
export async function retryInboundDelivery(tx: DbExecutor, w: string, webhookId: string, deliveryId: string) {
  const [row] = await tx.select().from(endpoints).where(isWebhook(w, webhookId)).for('update');
  if (!row) throw notFound();
  if (row.paused) throw new ApiError(409, 'ENDPOINT_PAUSED', 'Resume the webhook before retrying.');
  if (!(await tx.execute(requeue(w, sql`webhook_id=${row.id} AND id=${deliveryId} AND status='failed'`))).rowCount) throw new ApiError(409, 'DELIVERY_NOT_FAILED', 'No failed delivery on this endpoint.');
  await chargeManualDelivery(tx, w, 1);
}

export function registerInboundWebhooks(app: App, deps: Access) {
  const path = '/v1/inbound/webhooks', tags = ['Inbound webhooks'];
  const idFilter = z.array(z.string().min(1).max(120)).min(1).max(500).nullable().describe('Only events for these receiving addresses; null for all.');
  const readAccess = (c: Ctx) => c.get('actor')?.credential === 'apiKey' ? deps.access(c) : deps.admin(c);
  // A webhook outlives the credential that sets it up (requireReceivingConsent already refused approvals without consent).
  const manageHook = (c: Ctx) => { const value = deps.admin(c); lasting(c, WEBHOOK_CHANGE); return value; };
  const lockWebhook = async (tx: DbExecutor, c: Ctx, w: string, webhookId: string, hold = true) => { const row = await lockEndpoint(tx, c, w, { id: webhookId }, hold, true); if (!row || row.type !== 'webhook') throw notFound(); return row; };
  const webhookView = async (c: Ctx, row: EndpointRecord, approval?: Tie | null) => { const admin = deps.access(c).admin, showPath = admin && canViewWebhookUrlPath(c.get('actor')); return { key: row.key, name: row.name, format: shownFormat(row.format), junk: row.junk, include: row.include, timeoutSeconds: row.timeoutSeconds, retryAttempts: row.retryAttempts,
    id: row.id, url: webhookUrlHint(row.url!, showPath), description: row.description, eventTypes: row.eventTypes as (typeof inboundEventTypes[number])[], addressIds: row.mailboxIds, paused: row.paused,
    headers: await webhookHeaderViews(c.env, row.encryptedHeaders, webhookSecretBinding(row.workspaceId, row.id), admin), createdAt: isoTime(row.createdAt)!, updatedAt: isoTime(row.updatedAt)!,
    approval: approval === undefined ? await approvalTie(c.env, row.workspaceId, ['endpoint'], row.id) : approval }; };
  const webhookFields = { ...z.object(hookOptions).partial().shape, format: FormatInput.optional(), url: z.string().url().max(2048), description: z.string().max(500), eventTypes: z.array(z.enum(inboundEventTypes)).max(inboundEventTypes.length).describe('Events to subscribe to. [] makes a route-only webhook: it receives only mail a route sends to it.'), paused: z.boolean(), headers: WebhookHeaders.optional() };
  const createFields = { ...webhookFields, description: webhookFields.description.default(''), eventTypes: webhookFields.eventTypes.default(['message.received']), paused: webhookFields.paused.default(false) };
  const create = z.object({ ...createFields, addressIds: idFilter.default(null) }).strict();
  const patch = z.object({ ...webhookFields, addressIds: idFilter }).partial().strict();

  app.openapi(createRoute({ method: 'post', path, operationId: 'createInboundWebhook', security, tags, summary: 'Subscribe to inbound events', description: 'Deliveries are signed with Standard Webhooks headers (Webhook-Id, Webhook-Timestamp, Webhook-Signature) and retried with backoff. The endpoint must be a public HTTPS URL. The signing secret, and for the inbound format its verification token, are returned here and can be read back later with revealInboundWebhookSecret. A webhook with a key is also a named endpoint (listEndpoints). Set up over MCP, or with a key that was, it is tied to that approval until revoked: approval and nextStep in the result describe the tie.', request: { body: json(create.openapi('CreateInboundWebhook')) }, responses: { 201: response(InboundWebhookSchema.extend({ secret: z.string(), verificationToken: z.string().optional().describe('inbound format: the X-Webhook-Verification-Token value.'), nextStep: z.string().optional().describe('Only for a webhook tied to an MCP approval: what it depends on and how to make a lasting one.') }).openapi('InboundWebhookSecret')), ...errors } }), async c => {
    const w = manageHook(c).workspaceId, input = c.req.valid('json'), format = storedFormat(input.format ?? webhookFormat);
    const { row, secret } = await c.env.db.transaction(async tx => {
      const created = await createEndpointRecord(tx, c, w, { type: 'webhook', key: input.key ?? null, name: input.name ?? null, url: input.url, description: input.description, eventTypes: input.eventTypes, addressIds: input.addressIds,
        paused: input.paused, format, junk: input.junk, include: input.include, timeoutSeconds: input.timeoutSeconds, retryAttempts: input.retryAttempts, headers: input.headers }, 'key');
      await recordAudit(tx,c,{action:'inbound_webhook.create',workspaceId:w,target:{type:'inbound_webhook',id:created.row.id},after:{url:webhookUrlHint(created.row.url!,false),key:input.key ?? null,name:input.name ?? null,eventTypes:created.row.eventTypes,addressIds:input.addressIds,format:shownFormat(format),paused:input.paused,headerNames:input.headers?.map(h=>h.name)}});
      return created;
    });
    c.header('Cache-Control', 'no-store');
    const view = await webhookView(c, row);
    return c.json({ ...view, ...view.approval ? { nextStep: tiedNextStep('webhook', view.approval) } : {}, secret: secret!, ...await inboundToken(format, secret!) }, 201);
  });
  app.openapi(createRoute({ method: 'get', path, operationId: 'listInboundWebhooks', security, tags,
    summary: 'List inbound webhooks',
    description: 'List inbound webhooks a page at a time, in a stable ID order. Every webhook endpoint, named or not. Pass nextCursor back as cursor until it is null to read every webhook. addressId and eventType narrow the list to the webhooks that get that address\'s events (subscribed to it or to every address); getInboundOverview links a route\'s full list of subscribers this way.',
    request: { query: z.object({
      cursor: z.string().max(200).optional().describe('nextCursor from the previous page.'),
      limit: z.coerce.number().int().min(1).max(100).default(100),
      addressId: InboundAddressId.optional().describe('Only webhooks that get events for this address: subscribed to it, or to every address.'),
      eventType: z.enum(inboundEventTypes).optional().describe('Only webhooks subscribed to this event type.'),
    }) },
    responses: { 200: response(pageSchema(InboundWebhookSchema).openapi('InboundWebhookList')), ...errors } }), async c => {
    const value = readAccess(c), q = c.req.valid('query');
    const rows = await c.env.db.select().from(endpoints).where(and(eq(endpoints.workspaceId, value.workspaceId), eq(endpoints.type, 'webhook'),
      q.addressId ? sql`(${endpoints.mailboxIds} IS NULL OR ${endpoints.mailboxIds} ? ${q.addressId})` : undefined,
      q.eventType ? sql`${endpoints.eventTypes} ? ${q.eventType}` : undefined,
      q.cursor ? lt(endpoints.id, q.cursor) : undefined)).orderBy(desc(endpoints.id)).limit(q.limit + 1);
    const page = rows.slice(0, q.limit);
    const approvals = await approvalTies(c.env, value.workspaceId, ['endpoint'], page.map(row => row.id));
    return c.json({ data: await Promise.all(page.map(row => webhookView(c, row, approvals.get(row.id) ?? null))), nextCursor: rows.length > q.limit ? page.at(-1)!.id : null }, 200);
  });
  app.openapi(createRoute({ method: 'get', path: `${path}/{id}`, operationId: 'getInboundWebhook', security, tags, request: { params: IdParams }, responses: { 200: response(InboundWebhookSchema), ...errors } }), async c => c.json(await webhookView(c, await getWebhook(c.env.db, readAccess(c).workspaceId, c.req.valid('param').id)), 200));
  app.openapi(createRoute({ method: 'patch', path: `${path}/{id}`, operationId: 'updateInboundWebhook', security, tags, description: 'Only supplied fields change. Changing format resets junk to that format\'s default unless junk is supplied too. Moving an inbound-format webhook to a new URL, or switching a webhook to or from inbound format, rotates its signing secret and returns secret (and verificationToken while inbound) once. An owner or admin’s own MCP sign-in may change any webhook (any change beyond name and description ties it to that approval); an API key created by an MCP approval changes only webhooks that approval created that no other owner’s rule or route uses (403 ENDPOINT_NOT_OWNED).', request: { params: IdParams, body: json(patch.openapi('UpdateInboundWebhook')) }, responses: { 200: response(InboundWebhookSchema.extend({
    secret: z.string().optional().describe('New signing secret, shown once when moving an inbound-format webhook to a new URL or switching to or from inbound format.'),
    verificationToken: z.string().optional().describe('inbound format: the X-Webhook-Verification-Token value, shown once when switching to inbound format or moving its URL.'),
  }).openapi('UpdatedInboundWebhook')), ...errors } }), async c => {
    const input = c.req.valid('json'), webhookId = c.req.valid('param').id;
    const { row: updated, ...secrets } = await c.env.db.transaction(async tx => {
      // One transaction and one row lock: two independently valid changes must not combine into a scoped message.stored subscription.
      const w = manageHook(c).workspaceId, row = await lockWebhook(tx, c, w, webhookId, false);
      const { format, ...rest } = input;
      const changed = await changeEndpointRecord(tx, c, row, { ...rest, ...(format ? { format: storedFormat(format) } : {}) }, 'key');
      const result = changed.row;
      // Changed field names and non-secret values: a URL hint, never header values.
      await recordAudit(tx, c, { action: 'inbound_webhook.update', workspaceId: w, target: { type: 'inbound_webhook', id: row.id }, details: { fields: Object.keys(input) },
        before: { url: input.url ? webhookUrlHint(row.url!, false) : undefined, paused: input.paused !== undefined ? row.paused : undefined, eventTypes: input.eventTypes ? row.eventTypes : undefined },
        after: { url: input.url ? webhookUrlHint(result.url!, false) : undefined, paused: input.paused, eventTypes: input.eventTypes && result.eventTypes, addressIds: input.addressIds, key: input.key, format: format && shownFormat(storedFormat(format)), junk: input.junk, headerNames: input.headers?.map(h => h.name) } });
      return changed;
    });
    if (secrets.secret || secrets.verificationToken) c.header('Cache-Control', 'no-store');
    return c.json({ ...await webhookView(c, updated), ...secrets }, 200);
  });
  const detach = z.object({ detach: z.enum(['true', 'false']).optional().describe('Also remove it from every route that delivers to it, as one routing version. Without it, a referenced webhook is not deleted.') });
  app.openapi(createRoute({ method: 'delete', path: `${path}/{id}`, operationId: 'deleteInboundWebhook', security, tags, description: 'An API key created by an MCP approval deletes a webhook only if that approval created it, and never one another owner’s rule or route uses (403 ENDPOINT_NOT_OWNED).', request: { params: IdParams, query: detach }, responses: { 200: response(Ok), ...errors } }), async c => {
    const w = manageHook(c).workspaceId, webhookId = c.req.valid('param').id;
    await c.env.db.transaction(async tx => {
      const row = await lockWebhook(tx, c, w, webhookId, false);
      await deleteEndpointRecord(tx, c, row, true);
      await recordAudit(tx, c, { action: 'inbound_webhook.delete', workspaceId: w, target: { type: 'inbound_webhook', id: row.id }, before: { url: webhookUrlHint(row.url!, false), key: row.key, name: row.name, eventTypes: row.eventTypes } });
    });
    return c.json({ ok: true as const }, 200);
  });
  app.openapi(createRoute({ method: 'post', path: `${path}/{id}/test`, operationId: 'testInboundWebhook', security, tags, summary: 'Send a test delivery',
    description: 'Posts a synthetic message.received for an example message, in the webhook\'s format or the one given, and returns the response status. overrideUrl sends it elsewhere, signed with a throwaway secret and without the webhook\'s custom headers. An API key created by an MCP approval tests a webhook only if that approval created it, and never one another owner’s rule or route uses (403 ENDPOINT_NOT_OWNED); a temporary agent token cannot test one.',
    request: { params: IdParams, body: json(z.object({ format: FormatInput.optional(), overrideUrl: z.string().max(2048).optional() }).strict().openapi('TestInboundWebhook')) }, responses: { 200: response(z.object({ statusCode: z.number().int() }).openapi('InboundWebhookTestResult')), ...errors } }), async c => {
    const w = manageHook(c).workspaceId, webhookId = c.req.valid('param').id;
    // A test is signed with the webhook's own secret (and token): an approval tests only what it may delete.
    if (c.get('actor').grantId) await approvalChanges(c.env.db, c, w, await getWebhook(c.env.db, w, webhookId));
    return c.json(await testInboundWebhook(c.env, w, webhookId, c.req.valid('json')), 200);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/inbound/messages/{messageId}/redeliver', operationId: 'redeliverInboundMessage', security, tags, summary: 'Redeliver an inbound message',
    description: `Queues this message again for every route webhook that already finished with it (delivered or failed), or only destination. Returns how many deliveries were queued; 0 means none are eligible. Previously redelivered successes have a 10-minute cooldown. The workspace gets ${MANUAL_DELIVERY_BUDGET.toLocaleString('en-US')} manual posts per hour. Receivers deduplicate by Webhook-Id.`,
    request: { params: z.object({ messageId: z.string().max(120) }), body: json(z.object({ destination: z.string().max(128).optional().describe('A webhook ID: redeliver to that webhook only.') }).strict().openapi('RedeliverInboundMessage')) }, responses: { 202: response(z.object({ queued: z.number().int() }).openapi('InboundRedelivery')), ...errors } }), async c => {
    const { workspaceId: w } = deps.admin(c), { messageId } = c.req.valid('param'), { destination } = c.req.valid('json');
    const queued = await c.env.db.transaction(tx => redeliverMessage(tx, w, messageId, destination));
    c.get('actor').wakeJobs = queued;
    return c.json({ queued }, 202);
  });
  // Matches revealWebhookSecret (deliveries.ts): only a person's own credential (dashboard session or an API key not
  // created through an MCP approval) reads a signing secret back, sharing the workspace's per-minute reveal budget, and
  // both webhook_secret_audit and the workspace audit trail commit before the secret is returned.
  app.openapi(createRoute({ method: 'get', path: `${path}/{id}/secret`, operationId: 'revealInboundWebhookSecret', security, tags, summary: 'Reveal inbound webhook signing secret',
    description: `Read the inbound webhook's signing secret back (and verificationToken for inbound format). Only a dashboard session or an API key you created can: MCP approvals, the API keys they create and agent setup keys get 403 CREDENTIAL_DELEGATION_FORBIDDEN (they can rotate it instead); temporary agent tokens get 403 CREDENTIAL_DELEGATION_FORBIDDEN and cannot rotate it either. Shares the workspace limit of ${REVEALS_PER_MINUTE} signing-secret reads a minute (429 REVEAL_RATE_LIMITED); each read is recorded with the credential and time.`,
    request: { params: IdParams }, responses: { 200: response(z.object({ secret: z.string(), verificationToken: z.string().optional().describe('inbound format: the X-Webhook-Verification-Token value.') }).openapi('InboundWebhookRevealedSecret')), ...errors } }), async c => {
    const w = manageHook(c).workspaceId, a = c.get('actor');
    assertCanRevealWebhookSecret(a);
    const row = await getWebhook(c.env.db, w, c.req.valid('param').id);
    if (!row.encryptedSecret) throw notFound();
    c.header('Cache-Control', 'no-store');
    if (!await chargeBudget(c.env, w, 'webhook-secret:reveal', REVEALS_PER_MINUTE)) {
      c.header('Retry-After', '60');
      throw new ApiError(429, 'REVEAL_RATE_LIMITED', `This workspace read signing secrets back ${REVEALS_PER_MINUTE} times in the last minute. Retry after the window resets.`, undefined, true);
    }
    const secret = await decrypt(c.env, row.encryptedSecret, webhookSecretBinding(w, row.id));
    await c.env.db.transaction(async tx => {
      await recordWebhookSecret(tx, a, row.id, 'revealed');
      await recordAudit(tx, c, { action: 'inbound_webhook.secret_reveal', workspaceId: w, target: { type: 'inbound_webhook', id: row.id }, details: { url: webhookUrlHint(row.url!, false) } });
    });
    return c.json({ secret, ...await inboundToken(row.format, secret) }, 200);
  });
  app.openapi(createRoute({ method: 'post', path: `${path}/{id}/rotate-secret`, operationId: 'rotateInboundWebhookSecret', security, tags, description: 'Replaces the signing secret and returns the new one. An owner or admin’s own MCP sign-in may rotate any webhook (tying it to that approval); an API key created by an MCP approval rotates only webhooks that approval created that no other owner’s rule or route uses (403 ENDPOINT_NOT_OWNED).', request: { params: IdParams }, responses: { 200: response(z.object({ secret: z.string(), verificationToken: z.string().optional().describe('inbound format: the new X-Webhook-Verification-Token, which changes with the secret.') }).openapi('InboundWebhookRotatedSecret')), ...errors } }), async c => {
    const w = manageHook(c).workspaceId, secret = webhookSecret();
    const row = await c.env.db.transaction(async tx => {
      const row = await lockWebhook(tx, c, w, c.req.valid('param').id);
      await tx.update(endpoints).set({ encryptedSecret: await encrypt(c.env, secret, webhookSecretBinding(w, row.id)), updatedAt: new Date().toISOString() }).where(and(eq(endpoints.workspaceId, w), eq(endpoints.id, row.id)));
      await recordAudit(tx, c, { action: 'inbound_webhook.secret_rotate', workspaceId: w, target: { type: 'inbound_webhook', id: row.id }, details: { url: webhookUrlHint(row.url!, false) } });
      return row;
    });
    c.header('Cache-Control', 'no-store');
    return c.json({ secret, ...await inboundToken(row.format, secret) }, 200);
  });
  app.openapi(createRoute({ method: 'post', path: `${path}/{id}/deliveries/{deliveryId}/retry`, operationId: 'retryInboundWebhookDelivery', security, tags, description: 'Retry a failed delivery to its original active endpoint. Receivers must deduplicate by Webhook-Id.', request: { params: IdParams.extend({ deliveryId: z.string().max(200) }) }, responses: { 202: response(Ok), ...errors } }), async c => {
    const p = c.req.valid('param'), w = deps.admin(c).workspaceId;
    await c.env.db.transaction(tx => retryInboundDelivery(tx, w, p.id, p.deliveryId));
    c.get('actor').wakeJobs = 1;
    return c.json({ ok: true as const }, 202);
  });
  app.openapi(createRoute({ method: 'get', path: `${path}/{id}/deliveries`, operationId: 'listInboundWebhookDeliveries', security, tags, request: { params: IdParams, query: z.object({ cursor: z.string().max(200).optional(), limit: Limit }) }, responses: { 200: response(pageSchema(DeliverySchema).openapi('InboundWebhookDeliveryPage')), ...errors } }), async c => {
    // Newest first by creation time: delivery IDs are random, so ordering by ID showed an arbitrary sample, not the latest.
    const w = deps.admin(c).workspaceId, row = await getWebhook(c.env.db, w, c.req.valid('param').id), q = c.req.valid('query'), binding = `inbound-webhook-deliveries:${row.id}`, cursor = readCursor(q.cursor, binding);
    const rows = await c.env.db.select().from(mailboxWebhookDeliveries).where(and(eq(mailboxWebhookDeliveries.workspaceId, w), eq(mailboxWebhookDeliveries.webhookId, row.id), cursor ? sql`(${mailboxWebhookDeliveries.createdAt},${mailboxWebhookDeliveries.id})<(${cursor.at}::timestamptz,${cursor.id})` : undefined)).orderBy(desc(mailboxWebhookDeliveries.createdAt), desc(mailboxWebhookDeliveries.id)).limit(q.limit + 1);
    return c.json({ data: rows.slice(0, q.limit).map(item => ({ id: item.id, webhookId: item.webhookId, eventId: String(item.payload.id), status: item.status, attemptCount: item.attemptCount, lastStatusCode: item.lastStatusCode, lastError: item.lastError, createdAt: isoTime(item.createdAt)!, updatedAt: isoTime(item.updatedAt)! })), nextCursor: nextCursor(rows, q.limit, binding) }, 200);
  });
}

// ── Recipient pages ────────────────────────────────────────────────────────────────────────
// Public, no login: the emailed link is the proof. GET only shows the request (mail scanners
// follow links); a same-origin POST from the page records the choice.
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);
// The confirm and stop pages' own parts of the recipient page (recipient-page.ts): the From/To summary and a row of buttons.
// Below 480 px each label sits over its address, so an address keeps the card's width rather than breaking mid-word.
const PAGE_STYLE = `dl{margin:20px 0;border:1px solid #e4e4e2;border-radius:8px}
dl div{display:flex;gap:16px;padding:12px 16px}dl div+div{border-top:1px solid #e4e4e2}
dt{flex:none;width:40px;font-size:14px;color:#5d5d5d}
dd{margin:0;min-width:0;font-weight:600;overflow-wrap:anywhere}
form{display:flex;flex-wrap:wrap;gap:12px;margin:24px 0 0}
@media (max-width:480px){form{flex-direction:column}dl div{flex-direction:column;gap:2px}dt{width:auto}}
@media (prefers-color-scheme:dark){dt{color:#a3a3a3}dd{color:#ededed}dl{border-color:#2e2e2e}dl div+div{border-top-color:#2e2e2e}}`;
/**
 * A recipient page. `same-origin`, not `no-referrer`: WebKit (Safari on iOS and macOS, and the web views of Apple Mail and
 * Gmail on an iPhone) sends `Origin: null` on a page's own form POST under no-referrer, which sameOrigin once refused, so
 * every iPhone choice ended on a 403. The pages link nowhere and load nothing, so no other host ever sees the token's URL.
 */
function page(c: Ctx, title: string, body: string, status: 200 | 403 | 404 | 410 | 503 = 200) {
  c.header('Cache-Control', 'no-store');
  c.header('Referrer-Policy', 'same-origin');
  c.header('X-Robots-Tag', 'noindex');
  c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
  return c.html(recipientPage(title, body, { style: PAGE_STYLE }), status);
}
/** Which address forwards to which, as the request and the stop pages show it. */
const route = (from: string, to: string) => `<dl><div><dt>From</dt><dd>${escapeHtml(from)}</dd></div><div><dt>To</dt><dd>${escapeHtml(to)}</dd></div></dl>`;
/**
 * Whether a POST came from the page itself: the page's own host (the link host the emailed link named, or this
 * installation's own origin for an earlier link), with Fetch Metadata, where the browser sends it, saying same-origin or
 * a direct navigation. `Origin: null` names no site, so it passes only with Sec-Fetch-Site: same-origin, as analytics
 * (analytics/routes.ts) takes it: a page's own form under no-referrer sends exactly that in WebKit and Chromium, while a
 * sandboxed frame, a data: URL or a cross-origin redirect sends null with cross-site or none. The token is the proof
 * either way; this only keeps another site's form from choosing.
 */
const sameOrigin = (c: Ctx) => {
  const origin = c.req.header('origin'), site = c.req.header('sec-fetch-site');
  if (site !== undefined && site !== 'same-origin' && site !== 'none') return false;
  if (origin === 'null') return site === 'same-origin';
  if (origin === undefined) return true;
  try { return new URL(origin).host === new URL(c.req.url).host || origin === new URL(c.env.config.publicUrl).origin; } catch { return false; }
};
async function stopSignature(runtime: Runtime, endpointId: string) {
  const key = await crypto.subtle.importKey('raw', Buffer.from(runtime.config.encryptionKey, 'hex'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode('forward-stop\n' + endpointId))).toString('base64url');
}
/** Stop link included in every forwarded message, on `origin` (the forwarding address's link host). Signed, so nothing is stored per message. */
export async function forwardStopUrl(runtime: Runtime, endpointId: string, origin: string) {
  return `${forwardBase(origin)}/stop/${endpointId}.${await stopSignature(runtime, endpointId)}`;
}
type Pending = { workspace_id: string; id: string; encrypted_target: string; request_from: string | null };
const pendingWhere = async (token: string) => sql`proof_hash=${await digest(token)} AND type='forward' AND NOT verified AND declined_at IS NULL AND expires_at>now()`;
async function decline(tx: DbExecutor, runtime: Runtime, row: Pending) {
  const address = (await decrypt(runtime, row.encrypted_target, targetBinding(row.workspace_id, row.id))).toLowerCase();
  const hash = await digest(address);
  await lockForwardRecipient(tx, row.workspace_id, hash);
  // Stop/Decline applies to the recipient across this workspace: decline sibling forwards to the same address too,
  // locked in ID order so concurrent choices cannot deadlock (bounded by ENDPOINT_CAPS.other).
  const others = (await tx.execute<{ id: string; encrypted_target: string }>(sql`SELECT id,encrypted_target FROM mailbox_webhooks WHERE workspace_id=${row.workspace_id} AND type='forward' AND declined_at IS NULL AND id<>${row.id} AND encrypted_target IS NOT NULL ORDER BY id`)).rows;
  const ids = [row.id];
  for (const other of others) {
    if ((await decrypt(runtime, other.encrypted_target, targetBinding(row.workspace_id, other.id))).toLowerCase() === address) ids.push(other.id);
  }
  ids.sort();
  await tx.execute(sql`SELECT id FROM mailbox_webhooks WHERE workspace_id=${row.workspace_id} AND id=ANY(${sql.param(ids)}::text[]) ORDER BY id FOR UPDATE`);
  await tx.execute(sql`UPDATE mailbox_webhooks SET verified=false,proof_hash=NULL,declined_at=now(),relay_replies_enabled=false,relay_replies_status='off',relay_replies_test_copy=NULL WHERE workspace_id=${row.workspace_id} AND id=ANY(${sql.param(ids)}::text[])`);
  await tx.execute(sql`INSERT INTO mail_forward_declines(workspace_id,address_hash) VALUES(${row.workspace_id},${hash}) ON CONFLICT(workspace_id,address_hash) DO UPDATE SET declined_at=now()`);
}
/**
 * How long a recipient's Stop or Decline waits for the forward's row, twice. A send holds the row only from its last check
 * to its commit, and an edit for one short write, so it is free within milliseconds in every real case: not getting it
 * is a fault. Then nothing is recorded, the page says so and offers the same button again, and FORWARD_CHOICE_BUSY is logged.
 */
const STOP_WAIT = '1s';
const BUSY = Symbol('busy');
const lockTimedOut = (e: unknown) => { for (let x = e as { code?: string; cause?: unknown } | undefined, i = 0; x && i < 5; x = x.cause as typeof x, i++) if (x.code === '55P03') return true; return false; };
/** A recipient's choice on the forward's row: in its own transaction, waiting up to STOP_WAIT for the row, and once more. */
async function onTheRow<T>(runtime: Runtime, work: (tx: DbExecutor) => Promise<T>): Promise<T | typeof BUSY> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await runtime.db.transaction(async tx => { await tx.execute(sql`SELECT set_config('lock_timeout',${STOP_WAIT},true)`); return work(tx); });
    } catch (e) { if (!lockTimedOut(e) || attempt === 2) { if (lockTimedOut(e)) return BUSY; throw e; } }
  }
}
/** Records the recipient's choice. Single use: the token is cleared by whichever choice comes first. A Decline that
 *  couldn't have the row answers FORWARD_BUSY (retryable): nothing changed, and the link still works. */
export async function answerForward(runtime: Runtime, token: string, choice: 'allow' | 'decline') {
  const choose = async (tx: DbExecutor) => {
    const where = await pendingWhere(token);
    // Peek unlocked so lockForwardRecipient is always taken before mailbox_webhooks FOR UPDATE (matching decline/stop).
    const peek = (await tx.execute<Pending>(sql`SELECT workspace_id,id,encrypted_target,request_from FROM mailbox_webhooks WHERE ${where}`)).rows[0];
    if (!peek) throw new ApiError(410, 'CONFIRMATION_UNAVAILABLE', 'This link was already used or has expired.');
    const address = await decrypt(runtime, peek.encrypted_target, targetBinding(peek.workspace_id, peek.id));
    const hash = await digest(address.toLowerCase());
    await lockForwardRecipient(tx, peek.workspace_id, hash);
    const row = (await tx.execute<Pending>(sql`SELECT workspace_id,id,encrypted_target,request_from FROM mailbox_webhooks WHERE ${where} FOR UPDATE`)).rows[0];
    if (!row) throw new ApiError(410, 'CONFIRMATION_UNAVAILABLE', 'This link was already used or has expired.');
    // The moment they chose Allow (the clock, not this transaction's start): mail received from then on is forwarded.
    if (choice === 'allow') {
      if (await declinedUntil(tx, row.workspace_id, hash)) throw new ApiError(410, 'CONFIRMATION_UNAVAILABLE', 'This link was already used or has expired.');
      await tx.execute(sql`UPDATE mailbox_webhooks SET verified=true,proof_hash=NULL,confirmed_at=clock_timestamp() WHERE workspace_id=${row.workspace_id} AND id=${row.id}`);
    } else await decline(tx, runtime, row);
    return { address, from: row.request_from };
  };
  if (choice === 'allow') return runtime.db.transaction(choose);
  const done = await onTheRow(runtime, choose);
  if (done === BUSY) throw new ApiError(503, 'FORWARD_BUSY', 'The choice couldn’t be recorded just now, so nothing changed. Try again.', undefined, true);
  return done;
}
const EXPIRED = '<p>It was already used, or it’s more than 7 days old. Nothing is forwarded unless a new request is allowed.</p><p class="muted">If you were expecting it, ask the sender for a new request.</p>';
function registerForwardPages(app: App) {
  const confirm = '/v1/forwarding/confirm/:token', stop = '/v1/forwarding/stop/:token';
  app.get(confirm, async c => {
    const token = c.req.param('token'), row = /^fwd_[0-9a-f]{64}$/.test(token) ? (await c.env.db.execute<Pending>(sql`SELECT workspace_id,id,encrypted_target,request_from FROM mailbox_webhooks WHERE ${await pendingWhere(token)}`)).rows[0] : undefined;
    if (!row || !await servesWorkspace(c.env, c.req.url, row.workspace_id)) return page(c, 'This link has expired', EXPIRED, 410);
    const address = await decrypt(c.env, row.encrypted_target, targetBinding(row.workspace_id, row.id)), from = row.request_from ?? `A ${productName} workspace`;
    return page(c, 'Confirm email forwarding', `<p>Someone wants to forward email to you. Nothing is forwarded until you allow it.</p>${route(from, address)}<p class="muted">Forwarded emails arrive with their attachments and a link to stop anytime. If you decline, ${row.request_from ? escapeHtml(row.request_from) : 'this sender'} can’t ask again for 30 days.</p><form method="post"><button name="choice" value="allow">Allow forwarding</button><button name="choice" value="decline" class="secondary">Decline</button></form>`);
  });
  app.post(confirm, async c => {
    const token = c.req.param('token');
    if (!sameOrigin(c)) return page(c, 'Open the link from your email', '<p>This choice only counts on the page the link in your email opens. Open that link again, then choose there.</p>', 403);
    const form = await c.req.parseBody().catch(() => ({} as Record<string, unknown>)), choice = form.choice === 'allow' ? 'allow' : form.choice === 'decline' ? 'decline' : null;
    if (!choice || !/^fwd_[0-9a-f]{64}$/.test(token)) return page(c, 'Choose Allow or Decline', '<p>Open the link in your email again and choose one.</p>', 403);
    const pending = (await c.env.db.execute<{ workspace_id: string }>(sql`SELECT workspace_id FROM mailbox_webhooks WHERE ${await pendingWhere(token)}`)).rows[0];
    if (pending && !await servesWorkspace(c.env, c.req.url, pending.workspace_id)) return page(c, 'This link has expired', EXPIRED, 410);
    try {
      const done = await answerForward(c.env, token, choice), from = escapeHtml(done.from ?? 'this sender'), to = escapeHtml(done.address);
      return choice === 'allow'
        ? page(c, 'Forwarding allowed', `<p>Email received at <strong>${from}</strong> will now be forwarded to <strong>${to}</strong>.</p><p class="muted">Every forwarded email has a link to stop forwarding anytime.</p>`)
        : page(c, 'Request declined', `<p>Nothing will be forwarded to <strong>${to}</strong>.</p><p class="muted">${done.from ? `${from} can’t` : 'This sender can’t'} ask again for 30 days.</p>`);
    } catch (e) {
      if (e instanceof ApiError && e.status === 410) return page(c, 'This link has expired', EXPIRED, 410);
      if (e instanceof ApiError && e.code === 'FORWARD_BUSY') {
        log('error', { code: 'FORWARD_CHOICE_BUSY', choice, workspaceId: pending?.workspace_id });
        return page(c, 'Not declined yet', '<p>Your choice couldn’t be recorded just now, so nothing has changed. Press Decline again in a moment.</p><form method="post"><button name="choice" value="decline">Decline</button></form>', 503);
      }
      throw e;
    }
  });
  const stopRow = async (c: Ctx) => {
    const [endpointId, signature] = c.req.param('token')!.split('.');
    if (!endpointId || !signature || !/^con_[A-Za-z0-9_-]+$/.test(endpointId) || signature !== await stopSignature(c.env, endpointId)) return undefined;
    const row = (await c.env.db.execute<Pending & { declined_at: string | null }>(sql`SELECT workspace_id,id,encrypted_target,request_from,declined_at FROM mailbox_webhooks WHERE id=${endpointId} AND type='forward'`)).rows[0];
    return row && await servesWorkspace(c.env, c.req.url, row.workspace_id) ? row : undefined;
  };
  const invalid = (c: Ctx) => page(c, 'This link isn’t valid', '<p>It may be incomplete or out of date. Use the stop link in a more recent forwarded email.</p>', 404);
  app.get(stop, async c => {
    const row = await stopRow(c);
    if (!row) return invalid(c);
    const from = row.request_from ?? 'this sender';
    if (row.declined_at) return page(c, 'Forwarding is already off', `<p>Nothing from <strong>${escapeHtml(from)}</strong> is forwarded to you.</p>`);
    return page(c, 'Stop forwarding?', `<p>Email received at one address is being forwarded to yours.</p>${route(from, await decrypt(c.env, row.encrypted_target, targetBinding(row.workspace_id, row.id)))}<p class="muted">Once you stop, ${escapeHtml(from)} can’t ask to forward to you again for 30 days.</p><form method="post"><button name="choice" value="decline">Stop forwarding</button></form>`);
  });
  app.post(stop, async c => {
    if (!sameOrigin(c)) return page(c, 'Open the link from a forwarded email', '<p>Stopping only counts on the page the stop link opens. Open the link in a forwarded email again, then stop there.</p>', 403);
    const row = await stopRow(c);
    if (!row) return invalid(c);
    if (await onTheRow(c.env, tx => decline(tx, c.env, row)) === BUSY) {
      log('error', { code: 'FORWARD_CHOICE_BUSY', choice: 'stop', workspaceId: row.workspace_id, endpointId: row.id });
      return page(c, 'Not stopped yet', '<p>Forwarding couldn’t be stopped just now, so nothing has changed yet. Press Stop forwarding again in a moment.</p><form method="post"><button name="choice" value="decline">Stop forwarding</button></form>', 503);
    }
    return page(c, 'Forwarding stopped', `<p>No more email from <strong>${escapeHtml(row.request_from ?? 'this sender')}</strong> will be forwarded to you.</p>`);
  });
}

// ── Sending one delivery ───────────────────────────────────────────────────────────────────
/**
 * Posts one claimed delivery to its endpoint, by the endpoint's type: a webhook gets the signed event, Slack and Discord
 * the rule's message, and a forward sends the message on. Retries, rates and fences are applied around it by
 * deliverEndpoint (endpoint-delivery.ts).
 */
export async function sendToEndpoint(runtime: Runtime, w: string, h: ClaimedWebhook, bypassBreaker = false) {
  if (h.type === undefined || h.type === 'webhook') return (await import('../mailbox/inbound/webhook.js')).deliverInboundWebhook(runtime, w, h, bypassBreaker);
  const event = h.payload as { messageId: string; type: string; ritualBody?: unknown; grants?: string[]; data: { recipients?: string[]; junk?: boolean } },
    endpointId = h.webhook_id;
  // Read the current target together with current endpoint ties in one snapshot (ties checked first, matching revokeApproval's lock order).
  const d = await beforeSending(async () => (await runtime.db.execute<{ type: EndpointType; encrypted_target: string; request_from: string | null; paused: boolean; allowed: boolean }>(sql`WITH ties AS MATERIALIZED (SELECT ${tieAllows(runtime.config, w, endpointId, 'endpoint')} AS allowed)
    SELECT h.type,h.encrypted_target,h.request_from,(h.paused OR h.reconfirm) AS paused,t.allowed FROM ties t, mailbox_webhooks h WHERE h.workspace_id=${w} AND h.id=${endpointId} AND h.type<>'webhook' AND h.verified AND h.declined_at IS NULL`)).rows[0]);
  if (!d || event.type !== 'message.received' || event.data.junk || !event.data.recipients?.length)
    throw new ApiError(422, 'CONNECTOR_UNAVAILABLE', 'Only confirmed endpoints receive routed, non-junk mail.');
  if (d.paused) throw new ApiError(409, 'ENDPOINT_PAUSED', 'Endpoint is paused.', undefined, true);
  if (!d.allowed) throw new ApiError(403, 'GRANT_REVOKED', 'The receiving grant is no longer active.');
  const value = await decrypt(runtime, d.encrypted_target, targetBinding(w, endpointId));
  if (d.type !== 'forward') return postWebhook(runtime, pinnedUrl(d.type, value), {}, JSON.stringify(renderChat(d.type, event.ritualBody)), null, targetBinding(w, endpointId));
  await sendForward(runtime, w, endpointId, value, d.request_from, event.messageId, event.data.recipients[0]!, event.grants ?? []);
  return { status: 202 };
}

// ── Forwards ──────────────────────────────────────────────────────────────────────────────
/** One sent message's attachment limits (send-limits.ts, sending/schemas.ts AttachmentIds). */
const FORWARD_FILES = SEND_LIMITS.attachments, FORWARD_BODY = 500_000;
/** Forwards one endpoint may send in an hour (FORWARD_LIMIT): a loop guard, not a volume cap. */
const FORWARDS_PER_HOUR = 1000;
const ReplyAddress = mailAddress();
type Received = typeof mailMessages.$inferSelect;
const forwardBlocked = () => new ApiError(422, 'FORWARD_BLOCKED', 'This message did not pass forwarding checks for junk, viruses, DMARC, parsing, loops, bounces or auto-replies.');
/**
 * The received attachments a forward carries, copied into sending uploads in order, as many as one sent message may
 * (SEND_LIMITS.attachments files, 25 MiB decoded together). The rest (over those limits, a type SES does not deliver, or past the workspace's
 * stored attachment quota) are named in the forward instead. Hosted, forwarded files are someone else's, so each must
 * pass the content screen's attachment check whatever the sender's standing (screenedAttachment, which the dispatcher
 * applies on probation): one that doesn't is named too, rather than holding back the whole forward. Like every send,
 * the copies are made before the send's transaction (resolveAttachments); an upload a failed attempt leaves unused
 * expires with ordinary attachment retention.
 */
export async function forwardAttachments(runtime: Runtime, w: string, m: Received) {
  const rows = m.attachmentCount ? await runtime.db.select().from(mailAttachments).where(and(eq(mailAttachments.workspaceId, w), eq(mailAttachments.messageId, m.id))).orderBy(mailAttachments.id) : [];
  const mime = rows.length ? await wrapModuleLoad(() => import('../sending/mime.js')) : undefined;
  const storeAttachmentBytes = mime?.storeAttachmentBytes;
  let rulesOverride: 'enforce' | 'standard_only' | 'off' | undefined;
  if (rows.length && runtime.config.multiTenant) {
    const ov = await wrapModuleLoad(() => import('../operator/overrides.js'));
    await ov.loadRuntimeOverrides(runtime);
    rulesOverride = ov.screenPolicyOverrides(runtime, w, 'forward').contentRules;
  }
  const htmlChecks = rows.length && mime?.hostedContentRulesActive(runtime.config, { contentRules: rulesOverride }) ? await wrapModuleLoad(() => import('../screening/screened-html.js')) : undefined;
  const screened = htmlChecks ? (rulesOverride === 'standard_only'
    ? (fn: string, ct: string, bytes: Uint8Array, inline: boolean) => { htmlChecks.shownAttachment(fn, ct, bytes, inline); return {}; }
    : htmlChecks.screenedAttachment) : undefined;
  const files: Awaited<ReturnType<NonNullable<typeof storeAttachmentBytes>>>[] = [], left: string[] = [], contentIds = new Set<string>();
  let bytes = 0;
  for (const file of rows) {
    const filename = file.filename.replace(/[\x00-\x1f\x7f/\\]/g, '_').slice(0, 200) || 'attachment';
    if (files.length >= FORWARD_FILES || !file.sizeBytes || bytes + file.sizeBytes > SEND_LIMITS.attachmentBytes || blockedExtension(filename)) { left.push(filename); continue; }
    const contentId = file.contentId && AttachmentContentId.safeParse(file.contentId).success && !contentIds.has(file.contentId) ? file.contentId : undefined;
    const metadata = { filename, contentType: AttachmentContentType.safeParse(file.contentType).success ? file.contentType : 'application/octet-stream',
      disposition: contentId && file.disposition === 'inline' ? 'inline' as const : 'attachment' as const, contentId };
    try {
      // The file and its stored copy count against the isolate's memory budget (isolate-memory.ts).
      files.push(await withMemory(await mailCopyReservation(runtime, w, file), async () => {
        const content = await mailAttachmentBytes(runtime, w, m.region ?? '', file);
        if (screened) Object.assign(metadata, screened(metadata.filename, metadata.contentType, content, metadata.disposition === 'inline'));
        return storeAttachmentBytes!(runtime, { workspaceId: w }, metadata, content);
      }));
    } catch (e) {
      // Refused for what it is (its name, type, content or the stored attachment quota): named instead. Anything else is retried.
      if (!(e instanceof ApiError) || e.retryable || e.status >= 500) throw e;
      left.push(filename); continue;
    }
    bytes += file.sizeBytes;
    if (contentId) contentIds.add(contentId);
  }
  return { files, left };
}
type ForwardDomainState = {
  builtin: string | null;
  builtinStopped: boolean;
  ownDomains: string[];
  isBuiltin: (address: string) => boolean;
  isOwnVerified: (address: string) => boolean;
  canSendMailbox: (address: string) => boolean;
  canSendAddress: (address: string) => boolean;
};

const hostPart = (address: string) => {
  const at = address.lastIndexOf('@');
  return at < 0 ? '' : address.slice(at + 1).trim().toLowerCase();
};

type ClaimSummary = { name: string; sends: boolean; builtin: boolean };

/**
 * Workspace sending domain facts used to avoid picking a forward sender the send path would refuse up front.
 * On Hosted, matches regional_sender / send_admission's closest-claim rule: a closer pending or failed claim
 * (e.g. sub.example.com under verified example.com) shadows its parent and does not send. On self-hosted, only
 * domains registered in operation_domains (never receiving-only mailbox_domains rows) qualify for mailbox-less sends.
 */
async function workspaceForwardDomains(runtime: Pick<Runtime, 'config'> | null, tx: DbExecutor, w: string): Promise<ForwardDomainState> {
  const multiTenant = runtime?.config.multiTenant === true;
  const { rows: [row] } = await tx.execute<{ builtin: string | null; revoked: boolean | null; claims: ClaimSummary[] | null; own: string[] }>(multiTenant
    ? sql`SELECT
        (SELECT lower(b.name) FROM builtin_domains b WHERE b.workspace_id=${w}) AS builtin,
        (SELECT b.revoked_at IS NOT NULL FROM builtin_domains b WHERE b.workspace_id=${w}) AS revoked,
        (SELECT coalesce(jsonb_agg(jsonb_build_object('name', lower(dc.name), 'sends', ${claimSends()}, 'builtin', coalesce(dc.identity ? 'builtin', false)) ORDER BY length(dc.name) DESC, dc.name), '[]'::jsonb)
          FROM domain_claims dc WHERE dc.workspace_id=${w}) AS claims,
        ARRAY(SELECT lower(dc.name) FROM domain_claims dc WHERE dc.workspace_id=${w} AND ${claimSends()} AND NOT coalesce(dc.identity ? 'builtin', false)
          ORDER BY dc.sending_state<>'verified', dc.name) AS own`
    : sql`SELECT
        (SELECT lower(b.name) FROM builtin_domains b WHERE b.workspace_id=${w}) AS builtin,
        (SELECT b.revoked_at IS NOT NULL FROM builtin_domains b WHERE b.workspace_id=${w}) AS revoked,
        NULL::jsonb AS claims,
        ARRAY(SELECT DISTINCT lower(d.name) FROM operation_domains d WHERE d.workspace_id=${w} ORDER BY lower(d.name)) AS own`);
  const builtin = row?.builtin ?? null;
  const claims = row?.claims ?? [];
  const ownDomains = (row?.own ?? []).filter(d => d !== builtin);
  const builtinStopped = !!builtin && (!!row?.revoked || ownDomains.length > 0 || (multiTenant && !runtime?.config.builtinDomain));
  const matchesDomain = (host: string, domain: string) => host === domain || host.endsWith('.' + domain);
  const isBuiltin = (address: string) => { const h = hostPart(address); return !!builtin && !!h && matchesDomain(h, builtin); };
  const closestClaim = (host: string) => claims.find(c => matchesDomain(host, c.name));
  const isOwnVerified = (address: string) => {
    const h = hostPart(address);
    if (!h || isBuiltin(address)) return false;
    if (multiTenant) {
      const closest = closestClaim(h);
      return !!closest && !closest.builtin && closest.sends;
    }
    return ownDomains.some(d => matchesDomain(h, d));
  };
  const canSendMailbox = (address: string) => {
    const h = hostPart(address);
    if (!h) return false;
    if (isBuiltin(address)) return !builtinStopped && h === builtin;
    return multiTenant ? isOwnVerified(address) : true;
  };
  const canSendAddress = (address: string) => {
    const h = hostPart(address);
    if (!h) return false;
    if (isBuiltin(address)) return !builtinStopped && h === builtin;
    return multiTenant ? isOwnVerified(address) : true;
  };
  return { builtin, builtinStopped, ownDomains, isBuiltin, isOwnVerified, canSendMailbox, canSendAddress };
}

function forwardSenderMissing(state: ForwardDomainState) {
  if (state.builtinStopped && state.ownDomains.length) {
    const own = state.ownDomains[0]!;
    return new ApiError(422, 'FORWARD_SENDER_REQUIRED',
      `No usable sending address for this forward: ${state.builtin} stopped sending once ${own} was verified. Create a permanent address on ${own} (POST /v1/inbound/addresses) or route mail on ${own}.`, 'from');
  }
  if (state.builtinStopped) {
    return new ApiError(422, 'FORWARD_SENDER_REQUIRED',
      `No usable sending address for this forward: ${state.builtin} can no longer send. Verify a domain of your own (POST /v1/domains) and create a permanent address on it.`, 'from');
  }
  return new ApiError(422, 'FORWARD_SENDER_REQUIRED', 'Forwarding sends from one of the workspace’s permanent addresses, and it has none now.', 'from');
}

export type ForwardSenderChoice = {
  /** The From address to send the forward from (never on a retired built-in domain or unverified sending domain). */
  from: string;
  /** The backing permanent sender mailbox when one was selected; null when sending directly from a verified own-domain receiving address. */
  box: typeof mailboxes.$inferSelect | null;
  /** Whether the addressed recipient itself is on a domain this workspace can send from right now. */
  recipientCanSend: boolean;
};

/**
 * Resolves the forward's sender, preferring the addressed recipient itself whenever its domain can send:
 * 1. A usable permanent receiving address matching `recipient` or its plus base (keeping the inbox filter
 *    `b.kind <> 'inbox' OR a.address = requestFrom` so a routed address's persistent inbox never receives forwarded
 *    copies in its Sent folder or `message.queued` events unless it was the address that asked to confirm).
 * 2. Mailbox-less send (`box: null`, via `sendFromDomain`) from the addressed recipient itself when its domain is an
 *    own domain the send path accepts (closest-claim verified on Hosted, registered in `operation_domains` self-hosted),
 *    so bare routes, patterns, catch-alls and persistent inboxes forward from the address that received the mail
 *    instead of an unrelated `request_from` or older workspace mailbox — without creating a mailbox row per alias.
 * 3. `request_from`'s mailbox when usable (for recipients on receiving-only, pending-subdomain or built-in domains,
 *    or when no recipient is supplied).
 * 4. The workspace's oldest usable permanent non-inbox sender.
 * 5. Otherwise 422 FORWARD_SENDER_REQUIRED with an actionable message.
 */
export async function resolveForwardSender(
  runtime: Pick<Runtime, 'config'>,
  tx: DbExecutor,
  w: string,
  recipient: string,
  requestFrom: string | null,
  preloaded?: ForwardDomainState,
): Promise<ForwardSenderChoice> {
  const state = preloaded ?? await workspaceForwardDomains(runtime, tx, w);
  const target = recipient.trim().toLowerCase();
  const base = target ? plusBase(target) : '';
  const asked = requestFrom?.trim().toLowerCase() || null;
  const recipientCanSend = !!target && state.canSendAddress(target);
  const candidates = [...new Set([target, base, asked ?? ''].filter(Boolean))];
  const matched = candidates.length
    ? (await tx.execute<{ id: string; address: string }>(sql`
        SELECT b.id, a.address
        FROM mailbox_addresses a JOIN mailboxes b ON b.id=a.mailbox_id AND b.workspace_id=a.workspace_id
        WHERE a.workspace_id=${w} AND a.address=ANY(${sql.param(candidates)}::text[]) AND ${workspaceSender(sql`b`)}
          -- An inbox only when it is the one that asked the recipient to confirm: preserves built-in limits and
          -- never files forwarded copies into a routed address's inbox Sent folder or scoped-key events.
          AND (b.kind<>'inbox' OR a.address=${asked}::text)
        ORDER BY array_position(${sql.param(candidates)}::text[], a.address)`)).rows
    : [];
  const loadBox = async (id: string) => (await tx.select().from(mailboxes).where(and(eq(mailboxes.workspaceId, w), eq(mailboxes.id, id))))[0];
  const pickUsable = async (rows: { id: string; address: string }[]) => {
    for (const row of rows) {
      if (!state.canSendMailbox(row.address)) continue;
      const box = await loadBox(row.id);
      if (box && state.canSendMailbox(box.address)) return box;
    }
    return undefined;
  };

  // 1. Usable permanent receiving address matching the addressed recipient (or its plus base).
  const isRecipientRow = (address: string) => address === target || (!!base && address === base);
  const recipientBox = await pickUsable(matched.filter(row => isRecipientRow(row.address)));
  if (recipientBox) return { from: recipientBox.address, box: recipientBox, recipientCanSend };

  // 2. Mailbox-less send from the addressed recipient when its domain is an own verified sending domain.
  if (target && ReplyAddress.safeParse(target).success && state.isOwnVerified(target)) {
    return { from: target, box: null, recipientCanSend: true };
  }

  // 3. Fallback to request_from when the recipient's own domain cannot send (or no recipient was given).
  const askedBox = await pickUsable(matched.filter(row => !isRecipientRow(row.address)));
  if (askedBox) return { from: askedBox.address, box: askedBox, recipientCanSend };

  // 4. Fallback to the workspace's oldest usable permanent sender (keeping the inbox filter).
  const senders = await permanentSenders(tx, w, 20, state.builtinStopped ? state.builtin : null);
  const oldestUsable = senders.find(box => (box.kind !== 'inbox' || box.address.toLowerCase() === asked) && state.canSendMailbox(box.address));
  if (oldestUsable) return { from: oldestUsable.address, box: oldestUsable, recipientCanSend };

  // 5. No usable sender exists.
  throw forwardSenderMissing(state);
}

/**
 * Legacy mailbox-returning wrapper for callers that only have a DbExecutor (no runtime).
 * Preserves the exact inbox filter (`b.kind <> 'inbox' OR a.address = requestFrom`) everywhere.
 */
export async function forwardSender(tx: DbExecutor, w: string, recipient: string, requestFrom: string | null) {
  const state = await workspaceForwardDomains(null, tx, w);
  const target = recipient.trim().toLowerCase(), asked = requestFrom?.trim().toLowerCase() || null;
  const candidates = [...new Set([target, target ? plusBase(target) : '', asked ?? ''].filter(Boolean))];
  const matched = candidates.length
    ? (await tx.execute<{ id: string; address: string }>(sql`
        SELECT b.id, a.address
        FROM mailbox_addresses a JOIN mailboxes b ON b.id=a.mailbox_id AND b.workspace_id=a.workspace_id
        WHERE a.workspace_id=${w} AND a.address=ANY(${sql.param(candidates)}::text[]) AND ${workspaceSender(sql`b`)}
          AND (b.kind<>'inbox' OR a.address=${asked}::text)
        ORDER BY array_position(${sql.param(candidates)}::text[], a.address)`)).rows
    : [];
  const loadBox = async (id: string) => (await tx.select().from(mailboxes).where(and(eq(mailboxes.workspaceId, w), eq(mailboxes.id, id))))[0];
  const firstMatch = matched[0] ? await loadBox(matched[0].id) : undefined;
  const devBox = firstMatch ?? (await permanentSenders(tx, w, 1))[0];
  if (devBox && state.canSendMailbox(devBox.address)) return devBox;
  for (const row of matched) {
    if (!state.canSendMailbox(row.address)) continue;
    const box = await loadBox(row.id);
    if (box && state.canSendMailbox(box.address)) return box;
  }
  const senders = await permanentSenders(tx, w, 20, state.builtinStopped ? state.builtin : null);
  const oldestUsable = senders.find(box => (box.kind !== 'inbox' || box.address.toLowerCase() === asked) && state.canSendMailbox(box.address));
  if (oldestUsable) return oldestUsable;
  throw forwardSenderMissing(state);
}

/**
 * Checks every forward destination in a routing dry run (POST /v1/routing/test, POST /v1/rules/test) and appends a
 * warning when the forward's sender would be refused at delivery time. Reads only; no extra queries when no destination
 * is a forward.
 */
export async function warnForwardSenders(runtime: Runtime, db: DbExecutor, w: string, recipients: { address: string; webhooks: string[]; warnings: string[] }[]) {
  const ids = [...new Set(recipients.flatMap(r => r.webhooks))];
  if (!ids.length) return;
  const forwards = (await db.execute<{ id: string; key: string | null; request_from: string | null; encrypted_target: string | null; declined_at: string | null }>(sql`
    SELECT id, key, request_from, encrypted_target, declined_at FROM mailbox_webhooks
    WHERE workspace_id=${w} AND type='forward' AND id=ANY(${sql.param(ids)}::text[])`)).rows;
  if (!forwards.length) return;
  const byId = new Map(forwards.map(f => [f.id, f]));
  const state = await workspaceForwardDomains(runtime, db, w);
  for (const r of recipients) {
    for (const id of r.webhooks) {
      const fwd = byId.get(id);
      if (!fwd || fwd.declined_at) continue;
      const label = fwd.key ? `forward:${fwd.key}` : fwd.id;
      try {
        const chosen = await resolveForwardSender(runtime, db, w, r.address, fwd.request_from, state);
        if (state.isBuiltin(chosen.from) && fwd.encrypted_target) {
          const to = await decrypt(runtime, fwd.encrypted_target, targetBinding(w, fwd.id));
          const why = await cannotAsk(runtime, db, w, chosen.from, to);
          if (why) r.warnings.push(`${label} cannot deliver (${why}): ${chosen.from} cannot send to this forward's recipient under the built-in domain's limits.`);
        }
      } catch (error) {
        if (error instanceof ApiError) r.warnings.push(`${label} cannot deliver (${error.code}): ${error.message}`);
        else throw error;
      }
    }
  }
}
/**
 * Forwards a received message whole to a confirmed recipient: its text, its HTML through the same allow-list as every
 * other received HTML Nightmail passes on (safeForwardHtml), and its attachments (forwardAttachments).
 *
 * Headers keep the forward deliverable under the original sender's DMARC policy: From is the workspace's own receiving
 * address (SES signs it with that domain's DKIM, so SPF and DKIM align with From), with the original sender in the
 * display name, and Reply-To is the original Reply-To or From, so a reply reaches the sender. Resent-* fields would
 * leave the original From in place, which fails DMARC (and a p=reject domain is refused) once SES signs for another
 * domain. Auto-Submitted: auto-generated discourages replies but is eligible for forwarding. The loop header stops
 * returning copies under any of our header names, including tokens from other installations. If another forwarder
 * strips it, FORWARDS_PER_HOUR bounds each endpoint and forwardEligibility requires fewer than 25 Received fields
 * when the intervening servers preserve the trace.
 *
 * Reply through forwards (src/mailbox/relay/, only for a workspace an operator turned it on for and a forward whose
 * own switch is on): the copy is From the exact address the mail was sent to, also for a pattern or catch-all, with the
 * same display name rule, the original subject and no Reply-To, so Reply and Reply all both come back to that address.
 * The mailbox whose sending limits it uses is still forwardSender's. Its References start with an ID made for this
 * copy, followed by the original's chain and the IDs this recipient's inbox holds for the conversation's earlier
 * messages, and each copy is recorded in mail_forward_copies for the reply to be matched against. It names who a reply
 * reaches. The recipient's own mail, and a reply the reply path took, is never forwarded back to them.
 */
async function sendForward(runtime: Runtime, w: string, endpointId: string, address: string, requestFrom: string | null, messageId: string, recipient: string, grants: string[]) {
  // Ingest stores eligibility from the full message. Check the retained original and apply today's DMARC rule before
  // creating a new outbound email. A message stored without eligibility (sandbox mail, an IMAP append), or received
  // before its recipient allowed forwarding, is never forwarded.
  const received = async (db: DbExecutor, alreadyQueued = false) => {
    const [m] = await db.select().from(mailMessages).where(and(eq(mailMessages.workspaceId, w), eq(mailMessages.id, messageId), eq(mailMessages.direction, 'inbound'), retainedMail()));
    if (!m || m.verdicts.forwardEligible !== true || (!alreadyQueued && !dmarcForwardable(m.verdicts.dmarc, m.sesMessageId))) throw forwardBlocked();
    // From the moment they allowed it (made preverified: from its creation), read with the endpoint, so a later Allow counts.
    // Received is when SES took it (received_at), so mail taken before the Allow and stored after it is never forwarded either.
    const early = (await db.execute<{ early: boolean }>(sql`SELECT m.received_at < coalesce(h.confirmed_at,h.created_at) AS early FROM mail_messages m JOIN mailbox_webhooks h ON h.workspace_id=m.workspace_id AND h.id=${endpointId} WHERE m.workspace_id=${w} AND m.id=${messageId}`)).rows[0]?.early;
    if (early !== false) throw new ApiError(422, 'FORWARD_BEFORE_ALLOW', 'Received before its recipient allowed forwarding: only mail received from then on is forwarded.');
    return m;
  };
  // Redelivering this handoff never creates another outbound email. The dispatcher checks the original receipt before
  // submitting the queued one; a completed or uncertain provider attempt keeps its own outcome.
  const alreadyQueued = !!(await runtime.db.execute(sql`SELECT FROM mail_forward_once WHERE workspace_id=${w} AND message_id=${messageId} AND endpoint=${endpointId}`)).rowCount;
  const first = await received(runtime.db, alreadyQueued);
  if (alreadyQueued) return;
  const addressHash = await digest(address.toLowerCase());
  if (await declinedUntil(runtime.db, w, addressHash))
    throw new ApiError(422, 'CONNECTOR_UNAVAILABLE', 'Only confirmed endpoints receive routed, non-junk mail.');
  const { files, left } = await forwardAttachments(runtime, w, first);
  // Any incoming loop token blocks a forward (forwardEligibility), including tokens from other installations.
  const loop = await crypto.subtle.importKey('raw', Buffer.from(runtime.config.encryptionKey, 'hex'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const token = Buffer.from(await crypto.subtle.sign('HMAC', loop, new TextEncoder().encode(w + ':' + first.id))).toString('base64url');
  const buildForwardDraft = async (db: DbExecutor, m: typeof mailMessages.$inferSelect) => {
    const chosen = await resolveForwardSender(runtime, db, w, recipient, requestFrom), { box, from: senderAddress } = chosen;
    const relay = (await db.execute<{ on: boolean; own: boolean; taken: boolean }>(sql`SELECT ws.relay_replies_enabled AND h.relay_replies_enabled AND h.relay_replies_status='on' AS on,
        ws.relay_replies_enabled AND EXISTS(SELECT FROM mail_relay_replies r WHERE r.workspace_id=h.workspace_id AND r.message_id=${m.id} AND r.recipient=${address}) AS taken,
        EXISTS(SELECT FROM mailbox_domains d WHERE d.workspace_id=h.workspace_id AND d.status='active' AND lower(coalesce(d.receiving_host,d.name))=split_part(${recipient},'@',2)) AS own
      FROM mailbox_webhooks h JOIN workspaces ws ON ws.id=h.workspace_id WHERE h.workspace_id=${w} AND h.id=${endpointId}`)).rows[0];
    const relayModule = relay?.on ? await import('../mailbox/relay/replies.js') : null;
    const replies = relayModule && !await relayModule.relayYields(db, w, endpointId, plusBase(recipient.toLowerCase())) ? relayModule : null;
    // What the reply path took from this recipient (a reply, also the one to a setup test), and with replies on any mail of their own, is never forwarded back to them.
    if (relay?.taken || (replies && (m.fromAddress ?? '').toLowerCase() === address)) return null;
    // The address the mail was sent to, when it is one of this workspace's and can still send: a pattern's or a catch-all's has no mailbox of its own.
    const business = replies && relay!.own && chosen.recipientCanSend && ReplyAddress.safeParse(recipient).success ? recipient.toLowerCase() : senderAddress;
    const stopUrl = await forwardStopUrl(runtime, endpointId, await linkOrigin(runtime, db, w, replies ? business : senderAddress, 'forward'));
    const sender = (((m.verdicts as { ritualVerified?: boolean }).ritualVerified && m.fromName) || m.fromAddress || 'Sender').replaceAll('@', ' at ').replace(/[\x00-\x1f<>\x7f]/g, ' ').slice(0, 100);
    const replyTo = [...new Set((m.replyTo.length ? m.replyTo.map(a => a.address) : [m.fromAddress ?? '']).map(a => a.toLowerCase()))]
      .filter(a => a !== address && a !== senderAddress && ReplyAddress.safeParse(a).success).slice(0, 10);
    const notes = [
      ...(m.bodyTruncated ? ['Parts of the original were too large to forward.'] : []),
      ...(left.length ? [`Not attached: ${left.slice(0, 10).join(', ')}${left.length > 10 ? ` and ${left.length - 10} more` : ''} (over the ${FORWARD_FILES}-file, 25 MiB limit, or a type that can't be sent).`] : []),
    ].join(' ');
    const text = (m.text || (m.html ? htmlToPlain(m.html) : '')).slice(0, FORWARD_BODY);
    const rich = m.html ? safeForwardHtml(m.html) : null;
    const footer = `<div style="margin-top:24px;padding-top:8px;border-top:1px solid #ddd;color:#666;font-size:12px">Forwarded by ${escapeHtml(senderAddress)}.${notes ? ' ' + escapeHtml(notes) : ''} <a href="${escapeHtml(stopUrl)}">Stop these forwards</a></div>`;
    if (replies) {
      const list = (values: { address: string }[]) => values.map(v => v.address.toLowerCase()), to = list(m.to), cc = list(m.cc), wire = (v: string | null) => !!v && /^[\x21-\x3b\x3d\x3f-\x7e]{1,900}$/.test(v);
      const snapshot = { from: (m.fromAddress ?? '').toLowerCase(), replyTo: list(m.replyTo), to, cc, bccOnly: ![...to, ...cc].some(a => a === business || a === plusBase(business)), messageId: wire(m.messageId) ? m.messageId : null, references: m.references.filter(wire), subject: m.subject };
      const hosts = new Set((await db.execute<{ host: string }>(sql`SELECT lower(coalesce(receiving_host,name)) AS host FROM mailbox_domains WHERE workspace_id=${w} AND status='active'`)).rows.map(r => r.host));
      const others = [...new Set([...snapshot.replyTo.length ? snapshot.replyTo : [snapshot.from], ...snapshot.bccOnly ? [] : [...to, ...cc]])].filter(a => a !== address && a !== business && ReplyAddress.safeParse(a).success && !hosts.has(a.split('@')[1]!));
      const lines = replies.copyLines(others, notes, stopUrl, business), copyId = replies.newCopyId(business);
      const ancestors = await replies.inboxAncestors(db, w, address, [...snapshot.references, ...wire(m.inReplyTo) ? [m.inReplyTo!] : []]);
      const quiet = 'color:#666;font-size:12px';
      return {
        box,
        copy: { copyId, business, snapshot },
        msg: {
          asWorkspace: true,
          actor: { workspaceId: w, keyId: 'forward:' + endpointId, permissions: ['send' as const], domains: [] },
          scope: { workspaceId: w }, from: business,
          fromName: sender,
          to: [address], cc: [], bcc: [], replyTo: [],
          subject: m.subject.slice(0, 998) || '(no subject)',
          text: `${text || '(No plain text)'}\n\n--\n${lines.footer}\n${lines.stop}`,
          ...(rich && rich.length <= FORWARD_BODY ? { html: `${rich}<div style="margin-top:24px;padding-top:8px;border-top:1px solid #ddd;${quiet}">${escapeHtml(lines.footer)} <a href="${escapeHtml(stopUrl)}">Stop these forwards</a></div>` } : {}),
          screen: true, inReplyTo: ancestors.at(-1) ?? (wire(m.inReplyTo) ? m.inReplyTo : null), references: [copyId, ...snapshot.references, ...ancestors], autoSubmitted: 'auto-generated' as const,
          headers: [{ name: loopHeader, value: 'v1.1.' + token }, { name: 'X-Auto-Response-Suppress', value: 'All' }],
          attachments: files,
          sealed: true as const,
          forwardedCopy: true as const,
        },
      };
    }
    return {
      box,
      copy: null,
      msg: {
        asWorkspace: true,
        actor: { workspaceId: w, keyId: 'forward:' + endpointId, permissions: ['send' as const], domains: [] },
        scope: { workspaceId: w }, from: senderAddress,
        fromName: sender,
        to: [address], cc: [], bcc: [], replyTo,
        subject: m.subject.slice(0, 998) || '(no subject)',
        text: `${text || '(No plain text)'}\n\n--\nForwarded by ${senderAddress}.${notes ? ' ' + notes : ''} Stop these forwards: ${stopUrl}`,
        ...(rich && rich.length <= FORWARD_BODY ? { html: rich + footer } : {}),
        screen: true, inReplyTo: null, references: [], autoSubmitted: 'auto-generated' as const,
        headers: [{ name: loopHeader, value: 'v1.1.' + token }],
        attachments: files,
        sealed: true as const,
        forwardedCopy: true as const,
      },
    };
  };
  let prescreen: Prescreen | undefined;
  if (await screensMailboxSend(runtime, true)) {
    try {
      const preview = await buildForwardDraft(runtime.db, first);
      if (preview) {
        prescreen = preview.box
          ? await prescreenMailboxSend(runtime, { ...preview.msg, mailbox: preview.box })
          : await prescreenDomainSend(runtime, preview.msg);
      }
    } catch { /* refused inside the transaction, or held unscreened */ }
  }
  await runtime.db.transaction(async tx => {
    await checkExternal(tx, w, address);
    const m = await received(tx), draft = await buildForwardDraft(tx, m);
    if (!draft) return;
    // One forward per message and endpoint, decided in the same transaction as the send.
    if (!(await tx.execute(sql`INSERT INTO mail_forward_once(workspace_id,message_id,endpoint,grants) VALUES(${w},${m.id},${endpointId},${JSON.stringify(grants)}::jsonb) ON CONFLICT DO NOTHING RETURNING 1`)).rowCount) return;
    // Bound a loop even if a forwarder strips both the token and the Received trace. Workspace limits also apply.
    await debit(tx, w, 'forward-hourly:' + endpointId, FORWARDS_PER_HOUR, 'hour', 'FORWARD_LIMIT', `At most ${FORWARDS_PER_HOUR.toLocaleString('en-US')} forwards per endpoint per hour.`);
    const sent = await (draft.box
      ? sendFromMailbox(runtime, tx, { ...draft.msg, mailbox: draft.box, prescreen })
      : sendFromDomain(runtime, tx, { ...draft.msg, prescreen }));
    await tx.execute(sql`UPDATE mail_forward_once SET email_id=${sent.message.sendingEmailId} WHERE workspace_id=${w} AND message_id=${m.id} AND endpoint=${endpointId}`);
    // Last, once the email is queued: still allowed, under a lock a Stop or Decline (decline) waits for. One that came at
    // any moment before (the attachments, the screening, the queueing) refuses this message, and the queued email goes
    // with this transaction; one that comes now waits only for the commit. The lock is held for that long only. The lock
    // first, then the check in a statement of its own: a locking statement that waited keeps the snapshot it started with.
    if (!(await tx.execute<{ allowed: boolean }>(sql`SELECT ${tieAllows(runtime.config, w, endpointId, 'endpoint')} AS allowed`)).rows[0]?.allowed)
      throw new ApiError(403, 'GRANT_REVOKED', 'The receiving grant is no longer active.');
    if (draft.copy) {
      // Retain the forward's and endpoint's current receiving-grant provenance on the copy so a later reply cannot
      // outlive a revoked approval even after mail_grant_objects is cleared or the forward is recreated.
      const tied = await tx.execute<{ grant_id: string }>(sql`SELECT grant_id FROM mail_grant_objects WHERE workspace_id=${w} AND kind='endpoint' AND resource=${endpointId}`);
      const copyGrants = [...new Set([...grants, ...tied.rows.map(r => r.grant_id)])];
      const snapshot = { ...draft.copy.snapshot, grants: copyGrants };
      await tx.execute(sql`INSERT INTO mail_forward_copies(copy_id,workspace_id,endpoint_id,email_id,recipient,business_address,snapshot,thread_id) VALUES(${draft.copy.copyId},${w},${endpointId},${sent.message.sendingEmailId},${address},${draft.copy.business},${JSON.stringify(snapshot)}::jsonb,${m.threadId})`);
    }
    await lockForwardRecipient(tx, w, addressHash, true);
    await tx.execute(sql`SELECT FROM mailbox_webhooks WHERE workspace_id=${w} AND id=${endpointId} FOR SHARE`);
    if (!(await tx.execute(sql`SELECT FROM mailbox_webhooks WHERE workspace_id=${w} AND id=${endpointId} AND verified AND declined_at IS NULL AND NOT paused AND NOT reconfirm
      AND NOT EXISTS (SELECT FROM mail_forward_declines d WHERE d.workspace_id=${w} AND d.address_hash=${addressHash} AND d.declined_at>now()-interval '30 days')`)).rowCount)
      throw new ApiError(422, 'CONNECTOR_UNAVAILABLE', 'Only confirmed endpoints receive routed, non-junk mail.');
  });
}
