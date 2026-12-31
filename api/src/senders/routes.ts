import { createRoute, z } from '@hono/zod-openapi';
import { sql } from 'drizzle-orm';
import { auditContext, auditInsert } from '../auth/audit.js';
import { actor, keyAdminRefusal } from '../core/access.js';
import { ApiError, databaseCodeOf, errors, notFound } from '../core/errors.js';
import { IdParams, isoTime, json, page, PageQuery, response, rowId, security } from '../core/http.js';
import { wakeWebhooks } from '../core/jobs.js';
import { CAMPAIGN_ACTIVE, terminalColumns, terminalEvents } from '../core/states.js';
import type { App, Ctx, DbExecutor } from '../core/types.js';
import { hostedAllowance, type HostedAllowance } from '../sending/hosted-sending.js';
import { lockSendScope } from '../sending/scope.js';

/**
 * A workspace's senders (gate.ts, migration 620): the root, which is the workspace itself, and the children under it, one
 * level for now. A child sends from the domains assigned to it, through the workspace's own sending (its SES tenant, its
 * standing, its bounce and complaint lines), within a per-sender daily ceiling (at most the workspace's own daily limit,
 * not a reservation: children may overcommit), and each child's recipients count against both (send_admission,
 * migration 624). Pausing a child stops its sends alone, the mail it already queued included (gate.ts senderSends). Billing, members and sign-in stay the workspace's.
 */
const DomainName = z.string().trim().toLowerCase().regex(/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/);
const Name = z.string().trim().min(1).max(100);
const ClientReference = z.string().trim().min(1).max(200).describe('Your own ID for it (a customer or account ID in your system), unique in the workspace.');
const DELETE_CANCEL_MAX = 5_000;
const DailyLimit = z.number().int().min(0).max(100_000_000).describe('Per-sender ceiling on recipients in any rolling 24 hours (at most the workspace\u2019s own daily limit when it has one, 409 SENDER_LIMIT_EXCEEDS_WORKSPACE). Not a reservation: children\u2019s limits may sum above the workspace\u2019s daily limit, and the workspace\u2019s own daily, hourly and standing limits always cap total sends across all senders.');
const DeletedSender = z.object({ id: z.string(), deleted: z.literal(true), revokedKeys: z.number().int().describe('Active API keys bound to this sender that were revoked.'), canceledEmails: z.number().int().describe('Queued or scheduled emails canceled when force=true was passed.') }).openapi('DeletedSender');
const Domains = z.array(DomainName).max(50).describe('Domains of this workspace (domain names, as createDomain added them) assigned to it: their mail then goes only through it. Replaces what it had; a domain assigned to another child is refused (409 DOMAIN_ASSIGNED).');
const DomainChange = z.object({ force: z.enum(['true', 'false']).default('false').describe('Changing a domain’s sender while it has queued or scheduled mail or an active campaign returns 409 DOMAIN_HAS_ACTIVE_MAIL. Pass true to proceed: pending mail can be canceled or rejected and campaigns can fail.') });
export const Sender = z.object({
  id: z.string(), parentId: z.string().nullable().describe('Null for the root sender, the workspace itself.'), name: z.string(), clientReference: z.string().nullable(),
  status: z.enum(['active', 'paused']).describe('paused: its sends are refused with 403 SENDER_PAUSED and the mail it already queued waits until it is active again; other senders are unaffected. The root is always active.'),
  dailyLimit: z.number().int().nullable().describe('A child\u2019s daily limit. Null for the root, whose limit is the workspace\u2019s own.'),
  domains: z.array(z.string()).describe('The domains assigned to it. The root\u2019s is empty: it sends from every domain not assigned to a child.'),
  createdAt: z.string(), updatedAt: z.string(),
}).openapi('Sender');
const SenderInput = z.object({
  name: Name, clientReference: ClientReference.optional(), dailyLimit: DailyLimit,
  parentId: z.string().min(1).max(120).optional().describe('The root sender\u2019s ID: a child hangs under the root (one level for now). Omit for the root.'),
  domains: Domains.default([]),
}).strict().openapi('CreateSender');
const SenderPatch = z.object({
  name: Name.optional(), clientReference: ClientReference.nullable().optional().describe('null removes it.'), dailyLimit: DailyLimit.optional(),
  status: z.enum(['active', 'paused']).optional().describe('paused stops a child\u2019s sends at once and holds the mail it already queued; active resumes them and sends what was held.'), domains: Domains.optional(),
}).strict().openapi('UpdateSender');

type Row = { id: string; parent_id: string | null; name: string; client_reference: string | null; status: 'active' | 'paused'; daily_limit: number | null; domains: string[]; created_at: string; updated_at: string };
const columns = sql`s.id, s.parent_id, s.name, s.client_reference, s.status, s.daily_limit, s.created_at::text, s.updated_at::text,
  coalesce((SELECT jsonb_agg(dc.name ORDER BY dc.name) FROM domain_claims dc WHERE dc.workspace_id = s.workspace_id AND dc.sender_id = s.id), '[]'::jsonb) AS domains`;
const view = (r: Row) => Sender.parse({ id: r.id, parentId: r.parent_id, name: r.name, clientReference: r.client_reference, status: r.status, dailyLimit: r.daily_limit, domains: r.domains,
  createdAt: isoTime(r.created_at)!, updatedAt: isoTime(r.updated_at)! });

/** The workspace's root sender: made with the workspace (migration 620), and here for one that has none yet. */
const ensureRoot = (db: DbExecutor, workspaceId: string) => db.execute(sql`INSERT INTO senders(id, workspace_id, name)
  SELECT ${rowId('snd')}, ${workspaceId}, coalesce((SELECT name FROM workspaces WHERE id = ${workspaceId}), 'Workspace') ON CONFLICT DO NOTHING`);
async function read(db: DbExecutor, workspaceId: string, senderId: string) {
  const { rows: [row] } = await db.execute<Row>(sql`SELECT ${columns} FROM senders s WHERE s.workspace_id = ${workspaceId} AND s.id = ${senderId}`);
  return row ?? notFound('Sender');
}
const referenced = <T>(work: Promise<T>) => work.catch(error => {
  throw databaseCodeOf(error) === '23505' ? new ApiError(409, 'SENDER_EXISTS', 'Another sender in this workspace has this clientReference.', 'clientReference') : error;
});
/**
 * Every change takes the root's row first, so changes to one workspace's senders (and domain assignments) take turns.
 * A child's dailyLimit is a per-sender ceiling checked against the workspace's own daily limit (none: no daily limit,
 * nothing to exceed); children's limits may sum above it because send_admission enforces the workspace cap on every send.
 */
async function lockRoot(tx: DbExecutor, workspaceId: string) {
  await ensureRoot(tx, workspaceId);
  const { rows: [root] } = await tx.execute<{ id: string }>(sql`SELECT id FROM senders WHERE workspace_id = ${workspaceId} AND parent_id IS NULL FOR UPDATE`);
  return root!.id;
}
type LockedSender = { parent_id: string | null; name: string; client_reference: string | null; status: 'active' | 'paused'; daily_limit: number | null };
type ActiveMailCounts = { queued: number; scheduled: number; attempting: number; acceptance_unknown: number; campaigns: number };
/** Locks one sender row FOR UPDATE in its own statement so subsequent statements take a fresh READ COMMITTED snapshot
 *  after any concurrent claimCtes, createApiKey, or attachment-upload finalization holding FOR SHARE has finished. */
async function lockSender(tx: DbExecutor, workspaceId: string, senderId: string): Promise<LockedSender> {
  const { rows: [row] } = await tx.execute<LockedSender>(
    sql`SELECT parent_id, name, client_reference, status, daily_limit FROM senders WHERE workspace_id = ${workspaceId} AND id = ${senderId} FOR UPDATE`);
  return row ?? notFound('Sender');
}
function activeMailError(counts: ActiveMailCounts, force: boolean, busy = false) {
  const { queued, scheduled, attempting, acceptance_unknown: acceptanceUnknown, campaigns } = counts, pending = queued + scheduled;
  const why = campaigns > 0 ? 'Cancel or wait for its active or resumable campaigns first.'
    : attempting > 0 ? 'Wait for emails currently being sent to finish, then retry.'
    : acceptanceUnknown > 0 ? 'Wait for emails with unknown provider acceptance to resolve, then retry.'
    : busy ? 'Some queued or scheduled emails are currently being updated. Retry in a moment.'
    : pending > DELETE_CANCEL_MAX ? `It has ${pending.toLocaleString('en-US')} queued or scheduled emails, above the ${DELETE_CANCEL_MAX.toLocaleString('en-US')} force=true cancels at once.`
    : 'Wait for them to finish, cancel them, or pass force=true to cancel queued and scheduled emails.';
  const retryable = campaigns === 0 && acceptanceUnknown === 0 && (attempting > 0 || (busy && force));
  const error = new ApiError(409, 'SENDER_HAS_ACTIVE_MAIL', `This sender still has active mail and cannot be deleted. ${why}`, undefined, retryable);
  error.details = [{ queued, scheduled, attempting, acceptanceUnknown, campaigns }];
  return error;
}
function senderBusy() {
  const error = new ApiError(503, 'DATABASE_CONFLICT', 'This sender is being updated. Retry the deletion.', undefined, true);
  error.retryAfterSeconds = 1;
  return error;
}
async function fitsWorkspace(c: Ctx, tx: DbExecutor, workspaceId: string, limit: number) {
  const { rows: [row] } = await tx.execute<{ allowance: HostedAllowance | null }>(sql`SELECT ${hostedAllowance(c.env.config, workspaceId, 0, 0, true)} AS allowance`);
  const cap = row?.allowance?.cap ?? null;
  if (cap !== null && limit > cap) {
    const error = new ApiError(409, 'SENDER_LIMIT_EXCEEDS_WORKSPACE', `The workspace sends at most ${cap.toLocaleString('en-US')} recipients a day; a child sender’s dailyLimit cannot exceed that ceiling.`, 'dailyLimit');
    error.details = [{ workspaceDailyLimit: cap, requested: limit }];
    throw error;
  }
}
/** Assigns exactly `names` of the workspace's domains to the sender, and frees the others it had. */
async function assignDomains(tx: DbExecutor, workspaceId: string, senderId: string, names: string[], force: boolean) {
  const wanted = [...new Set(names)];
  const { rows } = await tx.execute<{ name: string; sender_id: string | null }>(sql`SELECT name, sender_id FROM domain_claims
    WHERE workspace_id = ${workspaceId} AND (name = ANY(${sql.param(wanted)}::text[]) OR sender_id = ${senderId}) ORDER BY name FOR UPDATE`);
  const missing = wanted.find(name => !rows.some(r => r.name === name));
  if (missing) throw new ApiError(422, 'DOMAIN_NOT_FOUND', `This workspace has no domain ${missing}: add it first (createDomain).`, 'domains');
  const taken = rows.find(r => wanted.includes(r.name) && r.sender_id !== null && r.sender_id !== senderId);
  if (taken) throw new ApiError(409, 'DOMAIN_ASSIGNED', `${taken.name} is assigned to sender ${taken.sender_id}. Remove it there first.`, 'domains');
  const changed = rows.filter(r => r.sender_id !== (wanted.includes(r.name) ? senderId : null)).map(r => r.name);
  if (!changed.length) return;
  if (!force) {
    // Admission is locked before the senders. Resolve each pending From host once, including campaigns that
    // haven't released a row yet. A more specific claim shields its mail from a change to an ancestor.
    const { rows: [busy] } = await tx.execute<{ name: string }>(sql`
      SELECT owner.name FROM (
        SELECT lower(split_part(from_address,'@',2)) AS host, sender_id FROM sending_emails
          WHERE workspace_id=${workspaceId} AND (status='queued' OR status='scheduled')
        UNION
        SELECT lower(split_part(draft->>'from','@',2)), sender_id FROM sending_campaigns
          WHERE workspace_id=${workspaceId} AND state=ANY(${sql.param([...CAMPAIGN_ACTIVE])}::text[])
      ) pending CROSS JOIN LATERAL (
        SELECT name, sender_id FROM domain_claims WHERE workspace_id=${workspaceId}
          AND (name=pending.host OR right(pending.host,length(name)+1)='.'||name) ORDER BY length(name) DESC LIMIT 1
      ) owner
      WHERE owner.name=ANY(${sql.param(changed)}::text[]) AND owner.sender_id IS NOT DISTINCT FROM pending.sender_id LIMIT 1`);
    if (busy) throw new ApiError(409, 'DOMAIN_HAS_ACTIVE_MAIL', `${busy.name} has queued or scheduled mail or an active campaign. Wait for it to finish or cancel it first. Passing force=true can cancel or reject pending mail and fail campaigns.`, 'domains');
  }
  await tx.execute(sql`UPDATE domain_claims SET sender_id = CASE WHEN name = ANY(${sql.param(wanted)}::text[]) THEN ${senderId} END
    WHERE workspace_id = ${workspaceId} AND name = ANY(${sql.param(changed)}::text[])`);
}

export function registerSenders(app: App) {
  const tags = ['Senders'];
  app.openapi(createRoute({ method: 'get', path: '/v1/senders', operationId: 'listSenders', summary: 'List senders', tags, security,
    description: 'The workspace\u2019s senders, oldest first: the root (the workspace itself) and the children under it.', request: { query: PageQuery }, responses: { 200: response(page(Sender)), ...errors } }), async c => {
    const a = actor(c), q = c.req.valid('query');
    await ensureRoot(c.env.db, a.workspaceId);
    const { rows } = await c.env.db.execute<Row>(sql`SELECT ${columns} FROM senders s WHERE s.workspace_id = ${a.workspaceId} ${q.cursor ? sql`AND s.id > ${q.cursor}` : sql``} ORDER BY s.id LIMIT ${q.limit + 1}`);
    return c.json({ data: rows.slice(0, q.limit).map(view), nextCursor: rows.length > q.limit ? rows[q.limit - 1]!.id : null }, 200);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/senders', operationId: 'createSender', summary: 'Create a sender', tags, security,
    description: 'A child sender under the root, sending from its own domains within a per-sender daily ceiling (children may overcommit; the workspace\u2019s own limits still cap total sends). Assign domains here or with updateSender, then send with senderId on sendEmail/sendEmailBatch or a key made for it (createApiKey senderId).',
    request: { query: DomainChange, body: json(SenderInput) }, responses: { 201: response(Sender), ...errors } }), async c => {
    const a = actor(c, 'manage'), input = c.req.valid('json'), id = rowId('snd');
    await c.env.db.transaction(async tx => {
      if (input.domains.length) await lockSendScope(tx, a.workspaceId);
      const root = await lockRoot(tx, a.workspaceId);
      if (input.parentId !== undefined && input.parentId !== root) {
        const { rows: [parent] } = await tx.execute(sql`SELECT FROM senders WHERE workspace_id = ${a.workspaceId} AND id = ${input.parentId}`);
        if (!parent) throw new ApiError(404, 'NOT_FOUND', 'Parent sender was not found.', 'parentId');
        throw new ApiError(422, 'SENDER_DEPTH_LIMIT', 'A child sender hangs under the root sender: a child can\u2019t have children yet.', 'parentId');
      }
      await fitsWorkspace(c, tx, a.workspaceId, input.dailyLimit);
      await referenced(tx.execute(sql`INSERT INTO senders(id, workspace_id, parent_id, name, client_reference, daily_limit) VALUES (${id}, ${a.workspaceId}, ${root}, ${input.name}, ${input.clientReference ?? null}, ${input.dailyLimit})`));
      if (input.domains.length) await assignDomains(tx, a.workspaceId, id, input.domains, c.req.valid('query').force === 'true');
    });
    return c.json(view(await read(c.env.db, a.workspaceId, id)), 201);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/senders/{id}', operationId: 'getSender', summary: 'Get a sender', tags, security, request: { params: IdParams }, responses: { 200: response(Sender), ...errors } }), async c => {
    const a = actor(c);
    await ensureRoot(c.env.db, a.workspaceId);
    return c.json(view(await read(c.env.db, a.workspaceId, c.req.valid('param').id)), 200);
  });
  app.openapi(createRoute({ method: 'patch', path: '/v1/senders/{id}', operationId: 'updateSender', summary: 'Update a sender', tags, security,
    description: 'Rename a sender or change its clientReference; for a child also its daily limit (a higher one must still fit under the workspace\u2019s), its domains, or pause it (status paused: its sends are refused at once, and mail it already queued is held until it is resumed) and resume it. The root\u2019s limit and status are the workspace\u2019s own.',
    request: { params: IdParams, query: DomainChange, body: json(SenderPatch) }, responses: { 200: response(Sender), ...errors } }), async c => {
    const a = actor(c, 'manage'), input = c.req.valid('json'), id = c.req.valid('param').id;
    await c.env.db.transaction(async tx => {
      if (input.domains) await lockSendScope(tx, a.workspaceId);
      await lockRoot(tx, a.workspaceId);
      const { rows: [row] } = await tx.execute<{ parent_id: string | null; daily_limit: number | null }>(sql`SELECT parent_id, daily_limit FROM senders WHERE workspace_id = ${a.workspaceId} AND id = ${id} FOR UPDATE`);
      if (!row) notFound('Sender');
      if (row.parent_id === null && (input.dailyLimit !== undefined || input.status !== undefined || input.domains !== undefined))
        throw new ApiError(422, 'SENDER_ROOT_FIXED', 'The root sender is the workspace itself: its limit and status are the workspace\u2019s, and it sends from every domain not assigned to a child. Rename it, or change a child.', input.dailyLimit !== undefined ? 'dailyLimit' : input.status !== undefined ? 'status' : 'domains');
      if (input.dailyLimit !== undefined && input.dailyLimit > row.daily_limit!) await fitsWorkspace(c, tx, a.workspaceId, input.dailyLimit);
      await referenced(tx.execute(sql`UPDATE senders SET name = coalesce(${input.name ?? null}, name),
        client_reference = CASE WHEN ${input.clientReference !== undefined} THEN ${input.clientReference ?? null} ELSE client_reference END,
        daily_limit = coalesce(${input.dailyLimit ?? null}::int, daily_limit), status = coalesce(${input.status ?? null}, status), updated_at = now()
        WHERE workspace_id = ${a.workspaceId} AND id = ${id}`));
      if (input.domains) await assignDomains(tx, a.workspaceId, id, input.domains, c.req.valid('query').force === 'true');
    });
    return c.json(view(await read(c.env.db, a.workspaceId, id)), 200);
  });
  app.openapi(createRoute({ method: 'delete', path: '/v1/senders/{id}', operationId: 'deleteSender', summary: 'Delete a sender', tags, security,
    description: 'Delete a child sender, unassign its domains, revoke its API keys, and release its clientReference. Historical emails keep their senderId. Refuses the root sender (422 SENDER_ROOT_FIXED) and any sender with active or resumable campaigns or in-flight mail (409 SENDER_HAS_ACTIVE_MAIL). Pass force=true to cancel up to 5,000 queued or scheduled emails before deleting.',
    request: { params: IdParams, query: z.object({ force: z.enum(['true', 'false']).default('false').describe('true cancels up to 5,000 queued or scheduled emails for this sender before deleting it. Active or resumable campaigns and attempting or acceptance_unknown emails are still refused.') }) },
    responses: { 200: response(DeletedSender), ...errors } }), async c => {
    const a = actor(c, 'manage'), id = c.req.valid('param').id, force = c.req.valid('query').force === 'true', audit = auditContext(c);
    const keyRefusal = keyAdminRefusal(a), canRevokeKeys = keyRefusal === null;
    const outcome = await c.env.db.transaction(async tx => {
      // Blocking lock order: job_schedule(wid) -> senders(root) -> senders(child).
      // job_schedule serializes against send_admission, campaign launch/release, and mailbox sends (none of which lock
      // senders; sending_campaigns is never locked here, so launch/run cannot deadlock). senders(child) FOR UPDATE
      // serializes against createApiKey, attachment upload finalization, and dispatcher claimCtes (which uses FOR SHARE
      // SKIP LOCKED on senders). api_keys, domain_claims, and sending_emails below all use FOR UPDATE SKIP LOCKED and
      // fail closed (rollback) if any row is skipped, avoiding inversions with releaseScheduled (sending_emails ->
      // job_schedule) and unordered multi-row locks in claimCtes (api_keys / pinned_routes domain_claims).
      await lockSendScope(tx, a.workspaceId);
      await lockRoot(tx, a.workspaceId);
      const row = await lockSender(tx, a.workspaceId, id);
      if (row.parent_id === null) throw new ApiError(422, 'SENDER_ROOT_FIXED', 'The root sender is the workspace itself and cannot be deleted.');
      // Separate statement after all blocking locks are held: fresh READ COMMITTED snapshot sees every send, campaign
      // launch, claim-to-attempting, and createApiKey that committed while we waited.
      const { rows: [counts] } = await tx.execute<ActiveMailCounts & { active_keys: number; locked_keys: number }>(sql`
        WITH locked_keys AS MATERIALIZED (
          SELECT id FROM api_keys
          WHERE workspace_id = ${a.workspaceId} AND sender_id = ${id} AND revoked_at IS NULL
          ORDER BY id FOR UPDATE SKIP LOCKED
        ), mail AS (
          -- acceptance_unknown is included: a late provider refusal can requeue it (and reopen a done campaign).
          SELECT count(*) FILTER (WHERE status = 'queued')::int AS queued,
            count(*) FILTER (WHERE status = 'scheduled')::int AS scheduled,
            count(*) FILTER (WHERE status = 'attempting')::int AS attempting,
            count(*) FILTER (WHERE status = 'acceptance_unknown')::int AS acceptance_unknown
          FROM sending_emails
          WHERE sender_id = ${id} AND workspace_id = ${a.workspaceId} AND status IN ('queued', 'scheduled', 'attempting', 'acceptance_unknown')
        )
        SELECT (SELECT count(*)::int FROM api_keys WHERE workspace_id = ${a.workspaceId} AND sender_id = ${id} AND revoked_at IS NULL) AS active_keys,
          (SELECT count(*)::int FROM locked_keys) AS locked_keys,
          (SELECT count(*)::int FROM sending_campaigns
            WHERE workspace_id = ${a.workspaceId} AND sender_id = ${id}
              AND (state = ANY(${sql.param([...CAMPAIGN_ACTIVE])}::text[]) OR (state = 'failed' AND expanded > 0))) AS campaigns,
          m.queued, m.scheduled, m.attempting, m.acceptance_unknown
        FROM mail m`);
      // Deleting a sender revokes its active API keys (keeping sender_id set so none can ever become a workspace key).
      if (counts!.active_keys > 0 && keyRefusal) throw keyRefusal;
      if (counts!.locked_keys < counts!.active_keys) throw senderBusy();
      const pending = counts!.queued + counts!.scheduled;
      if (counts!.campaigns > 0 || counts!.attempting > 0 || counts!.acceptance_unknown > 0 || (!force && pending > 0) || (force && pending > DELETE_CANCEL_MAX)) {
        throw activeMailError(counts!, force);
      }
      let canceledEmails = 0, webhooks = 0;
      if (force && pending > 0) {
        // SKIP LOCKED prevents deadlocking with releaseScheduled (sending_emails -> job_schedule); any skipped row is
        // caught by the fresh-snapshot `remaining` check in the final statement below and rolls back the transaction.
        // Also pre-lock tracked mail_outbound_sync (FOR UPDATE SKIP LOCKED) and mail_messages (FOR KEY SHARE SKIP LOCKED)
        // before UPDATE fires changed_outbound_sync (migration 093), breaking the 3-way cycle with syncOutboundMessages
        // (mail_outbound_sync -> mailbox_write_lanes 'events') and forward creation (events -> job_schedule). No
        // uncommitted INSERT into mail_outbound_sync can exist for to_cancel: new_outbound_sync runs under job_schedule
        // when creating the email, changed_outbound_sync holds sending_emails (locked above; scheduled->queued needs
        // job_schedule and queued->attempting skips a locked sender), and syncOutboundMessages only deletes.
        // Kept before DELETE FROM senders so operation_events_sender still tags the email.rejected webhook events.
        const { rows: [canceled] } = await tx.execute<{ locked: number; sync_busy: boolean; canceled: number; webhooks: number }>(sql`WITH to_cancel AS MATERIALIZED (
            SELECT id FROM sending_emails
            WHERE sender_id = ${id} AND workspace_id = ${a.workspaceId} AND status IN ('queued', 'scheduled')
            ORDER BY id LIMIT ${DELETE_CANCEL_MAX + 1} FOR UPDATE SKIP LOCKED
          ), sync_msgs AS MATERIALIZED (
            SELECT m.id FROM mail_messages m
            WHERE m.workspace_id = ${a.workspaceId} AND m.direction = 'outbound'
              AND m.sending_email_id IN (SELECT tc.id FROM to_cancel tc)
            ORDER BY m.id
          ), locked_sync AS MATERIALIZED (
            SELECT s.id FROM mail_outbound_sync s
            WHERE s.id IN (SELECT sm.id FROM sync_msgs sm)
            ORDER BY s.id FOR UPDATE SKIP LOCKED
          ), locked_msgs AS MATERIALIZED (
            SELECT m.id FROM mail_messages m
            WHERE m.id IN (SELECT sm.id FROM sync_msgs sm)
            ORDER BY m.id FOR KEY SHARE SKIP LOCKED
          ), sync_state AS MATERIALIZED (
            SELECT (SELECT count(*)::int FROM locked_sync) < (SELECT count(*)::int FROM mail_outbound_sync s WHERE s.id IN (SELECT sm.id FROM sync_msgs sm))
              OR (SELECT count(*)::int FROM locked_msgs) < (SELECT count(*)::int FROM sync_msgs) AS busy
          ), canceled AS (
            UPDATE sending_emails SET status = 'canceled', error_code = 'SENDER_DELETED', lease_until = NULL, updated_at = clock_timestamp()
            WHERE workspace_id = ${a.workspaceId} AND id IN (SELECT tc.id FROM to_cancel tc) AND status IN ('queued', 'scheduled')
              AND (SELECT count(*) FROM to_cancel) <= ${DELETE_CANCEL_MAX}
              AND NOT (SELECT busy FROM sync_state)
            RETURNING ${terminalColumns}
          ), ${terminalEvents(sql`SELECT * FROM canceled`, sql`'{"providerCalled":false}'::jsonb`)},
          retired AS (
            UPDATE jobs SET status = 'completed', lease_until = NULL, last_error = 'SENDER_DELETED'
            WHERE id IN (SELECT 'release:' || c.id FROM canceled c) AND status = 'pending'
            RETURNING 1
          )
          SELECT (SELECT count(*)::int FROM to_cancel) AS locked, (SELECT busy FROM sync_state) AS sync_busy, (SELECT count(*)::int FROM canceled) AS canceled, (SELECT count(*)::int FROM webhook_jobs) AS webhooks`);
        if ((canceled?.locked ?? 0) > DELETE_CANCEL_MAX) throw activeMailError({ ...counts!, queued: Math.max(counts!.queued, canceled!.locked) }, force);
        if (canceled?.sync_busy) throw senderBusy();
        canceledEmails = canceled?.canceled ?? 0;
        webhooks = canceled?.webhooks ?? 0;
      }
      // Fresh-snapshot re-check alongside unassign/revoke/delete/audit: never delete if any mail/campaign remains,
      // any domain row was busy, or a caller without key-admin rights would leave/revoke an active key.
      const { rows: [done] } = await tx.execute<ActiveMailCounts & { revoked: number; deleted: boolean; locked_domains: number; total_domains: number }>(sql`
        WITH remaining AS MATERIALIZED (
          SELECT count(*) FILTER (WHERE status = 'queued')::int AS queued,
            count(*) FILTER (WHERE status = 'scheduled')::int AS scheduled,
            count(*) FILTER (WHERE status = 'attempting')::int AS attempting,
            count(*) FILTER (WHERE status = 'acceptance_unknown')::int AS acceptance_unknown,
            (SELECT count(*)::int FROM sending_campaigns
              WHERE workspace_id = ${a.workspaceId} AND sender_id = ${id}
                AND (state = ANY(${sql.param([...CAMPAIGN_ACTIVE])}::text[]) OR (state = 'failed' AND expanded > 0))) AS campaigns
          FROM sending_emails
          WHERE sender_id = ${id} AND workspace_id = ${a.workspaceId} AND status IN ('queued', 'scheduled', 'attempting', 'acceptance_unknown')
        ), locked_domains AS MATERIALIZED (
          SELECT name FROM domain_claims WHERE workspace_id = ${a.workspaceId} AND sender_id = ${id} ORDER BY name FOR UPDATE SKIP LOCKED
        ), domain_counts AS MATERIALIZED (
          SELECT (SELECT count(*)::int FROM locked_domains) AS locked,
            (SELECT count(*)::int FROM domain_claims WHERE workspace_id = ${a.workspaceId} AND sender_id = ${id}) AS total
        ), freed AS (
          UPDATE domain_claims dc SET sender_id = NULL
          FROM locked_domains ld
          WHERE dc.workspace_id = ${a.workspaceId} AND dc.name = ld.name AND dc.sender_id = ${id}
          RETURNING dc.name
        ), k AS (
          UPDATE api_keys SET revoked_at = now()
          WHERE ${canRevokeKeys} AND workspace_id = ${a.workspaceId} AND sender_id = ${id} AND revoked_at IS NULL
          RETURNING id, name, left(prefix, 9) AS prefix
        ), key_audit AS (${auditInsert(audit, { action: 'api_key.revoke', workspaceId: a.workspaceId, target: { type: 'api_key', id: sql`k.id` },
          before: sql`jsonb_build_object('name', k.name, 'prefix', k.prefix, 'senderId', ${id}::text)` }, { from: sql`k` })}),
        removed AS (
          DELETE FROM senders
          WHERE workspace_id = ${a.workspaceId} AND id = ${id}
            AND (${canRevokeKeys} OR NOT EXISTS (SELECT 1 FROM api_keys WHERE workspace_id = ${a.workspaceId} AND sender_id = ${id} AND revoked_at IS NULL))
            AND (SELECT queued + scheduled + attempting + acceptance_unknown + campaigns FROM remaining) = 0
            AND (SELECT locked = total FROM domain_counts)
          RETURNING id
        ), summary AS (
          SELECT coalesce((SELECT jsonb_agg(name ORDER BY name) FROM freed), '[]'::jsonb) AS domains,
            (SELECT count(*)::int FROM k) AS revoked,
            EXISTS (SELECT 1 FROM removed) AS deleted,
            (SELECT locked FROM domain_counts) AS locked_domains,
            (SELECT total FROM domain_counts) AS total_domains,
            r.queued, r.scheduled, r.attempting, r.acceptance_unknown, r.campaigns
          FROM remaining r
        ), sender_audit AS (${auditInsert(audit, { action: 'sender.delete', workspaceId: a.workspaceId, target: { type: 'sender', id },
          before: sql`jsonb_strip_nulls(jsonb_build_object('name', ${row.name}::text, 'clientReference', ${row.client_reference}::text, 'status', ${row.status}::text, 'dailyLimit', ${row.daily_limit}::int, 'domains', summary.domains))`,
          after: sql`jsonb_build_object('revokedKeys', summary.revoked, 'canceledEmails', ${canceledEmails}::int)` }, { from: sql`removed CROSS JOIN summary` })})
        SELECT revoked, deleted, locked_domains, total_domains, queued, scheduled, attempting, acceptance_unknown, campaigns FROM summary`);
      if (!done?.deleted) {
        if (done && done.locked_domains < done.total_domains) throw senderBusy();
        if (done && done.queued + done.scheduled + done.attempting + done.acceptance_unknown + done.campaigns > 0) throw activeMailError(done, force, true);
        if (keyRefusal) throw keyRefusal;
        notFound('Sender');
      }
      return { revokedKeys: done.revoked, canceledEmails, webhooks };
    });
    if (outcome.webhooks) await wakeWebhooks(c.env, outcome.webhooks);
    return c.json({ id, deleted: true as const, revokedKeys: outcome.revokedKeys, canceledEmails: outcome.canceledEmails }, 200);
  });
}
