import { createRoute, z } from '@hono/zod-openapi';
import { sql } from 'drizzle-orm';
import type { Actor, App, Ctx, DbExecutor } from '../core/types.js';
import { actor } from '../core/access.js';
import { ApiError, errors, notFound } from '../core/errors.js';
import { PageQuery, budgetedRead, isoTime, json, page, readLimit, readLimitNote, response, rowId, security } from '../core/http.js';
import { IdempotencyHeaders, idempotent, idempotentRequest } from '../core/idempotency.js';
import { recordAudit } from '../auth/audit.js';
import { MANUAL_SUPPRESSION_REASON } from '../db/audience.js';
import { hygieneLists, staticRiskSql } from './hygiene/lists.js';
import { AUDIENCE_READ_SECONDS, CONTACT_BATCH_MAX, Email, withAudienceReadMemory } from './schemas.js';

export const SUPPRESSION_BATCH_MAX = CONTACT_BATCH_MAX;

const Suppression = z.object({
  email: z.string().openapi({ format: 'email' }),
  reason: z.string().nullable().describe('Why the address is suppressed (manual, hard_bounce, complaint, email_validation, soft_bounce or transient), or null for a legacy suppression with no recorded reason.'),
  suppressedAt: z.string().nullable().describe('When the address was suppressed (ISO 8601, UTC), or null for a suppression from before these dates were kept.'),
  contactId: z.string().describe('The contact record holding this suppression, including soft-deleted retained-suppression records.'),
  deleted: z.boolean().describe('true when the contact profile was deleted and only its retained consent and suppression record remains.'),
  removable: z.boolean().describe('true when this suppression can be removed with removeSuppression (manual suppressions only).'),
}).openapi('Suppression');

const SuppressionQuery = PageQuery.extend({
  email: Email.optional().describe('Exact, case-insensitive email match. Uses the unique email index.'),
  reason: z.string().trim().min(1).max(64).optional().describe('Exact suppression reason, such as manual, hard_bounce, complaint, email_validation, soft_bounce or transient.'),
}).openapi('ListSuppressionsQuery');

const AddSuppressionsInput = z.object({
  emails: z.array(Email).min(1).max(SUPPRESSION_BATCH_MAX).describe(
    `Up to ${SUPPRESSION_BATCH_MAX.toLocaleString('en-US')} email addresses to suppress workspace-wide. Addresses are trimmed, lowercased and deduplicated.`,
  ),
}).strict().openapi('AddSuppressionsInput');

const AddSuppressionsResult = z.object({
  added: z.number().int().describe('Unique addresses newly suppressed by this request.'),
  alreadySuppressed: z.number().int().describe('Unique addresses that were already suppressed; their existing reason and timestamp were kept.'),
  total: z.number().int().describe('Unique addresses in the request after trimming, lowercasing and deduplication (added + alreadySuppressed).'),
}).openapi('AddSuppressionsResult');

const SuppressionEmailParams = z.object({
  email: Email.describe('Email address to remove from suppressions (URL-encode @ as %40 and + as %2B). Case-insensitive.'),
});

const RemovedSuppression = z.object({
  email: z.string().openapi({ format: 'email' }),
  deleted: z.literal(true),
}).openapi('RemovedSuppression');

type SuppressionRow = {
  id: string;
  email: string;
  suppression_reason: string | null;
  suppressed_at: string | null;
  deleted: boolean;
};

const toSuppression = (row: SuppressionRow) => ({
  email: row.email,
  reason: row.suppression_reason,
  suppressedAt: isoTime(row.suppressed_at),
  contactId: row.id,
  deleted: row.deleted,
  removable: row.suppression_reason === MANUAL_SUPPRESSION_REASON,
});

async function listWorkspaceSuppressions(tx: DbExecutor, workspaceId: string, query: z.infer<typeof SuppressionQuery>) {
  const conditions = [
    sql`workspace_id = ${workspaceId}`,
    sql`suppressed`,
    ...(query.email ? [sql`email = ${query.email}`] : []),
    ...(query.reason ? [sql`suppression_reason = ${query.reason}`] : []),
    ...(query.cursor ? [sql`id > ${query.cursor}`] : []),
  ];
  const { rows } = await tx.execute<SuppressionRow>(sql`
    SELECT id, email, suppression_reason, suppressed_at::text AS suppressed_at, (deleted_at IS NOT NULL) AS deleted
    FROM audience_contacts
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY id ASC
    LIMIT ${query.limit + 1}`);
  const pageRows = rows.slice(0, query.limit);
  return {
    data: pageRows.map(toSuppression),
    nextCursor: rows.length > query.limit ? pageRows.at(-1)!.id : null,
  };
}

async function addManualSuppressions(tx: DbExecutor, c: Ctx, identity: Actor, unique: string[]) {
  const ids = unique.map(() => rowId('con'));
  // Lock/upsert in the database's email sort order, matching SES feedback, imports and lockContacts, to avoid deadlocks.
  // Existing suppressed rows (any reason, including NULL) are skipped by WHERE NOT c.suppressed so SES feedback is never
  // overwritten or downgraded, and existing consent, profile fields and deleted_at are left untouched.
  const { rows } = await tx.execute<{ added: number }>(sql`
    WITH changed AS (
      INSERT INTO audience_contacts AS c (id, workspace_id, email, marketing_consent, suppressed, suppression_reason, suppressed_at)
      SELECT r.id, ${identity.workspaceId}, r.email, 'unknown', true, ${MANUAL_SUPPRESSION_REASON}, now()
      FROM unnest(${sql.param(ids)}::text[], ${sql.param(unique)}::text[]) AS r(id, email)
      ORDER BY r.email
      ON CONFLICT ON CONSTRAINT audience_contacts_email_scope DO UPDATE SET
        suppressed = true,
        suppression_reason = ${MANUAL_SUPPRESSION_REASON},
        suppressed_at = now(),
        updated_at = now()
      WHERE NOT c.suppressed
      RETURNING 1
    )
    SELECT count(*)::int AS added FROM changed`);
  const added = rows[0]?.added ?? 0;
  const total = unique.length;
  const alreadySuppressed = total - added;
  if (added > 0) {
    await recordAudit(tx, c, {
      action: 'suppression.add',
      workspaceId: identity.workspaceId,
      after: { added, alreadySuppressed, total, reason: MANUAL_SUPPRESSION_REASON },
    });
  }
  return { added, alreadySuppressed, total };
}

async function removeManualSuppression(tx: DbExecutor, c: Ctx, identity: Actor, email: string) {
  // Lock the row so a concurrent SES bounce, complaint or validation drop cannot be wiped out by this removal.
  const { rows: [row] } = await tx.execute<{ id: string; suppressed: boolean; suppression_reason: string | null }>(sql`
    SELECT id, suppressed, suppression_reason
    FROM audience_contacts
    WHERE workspace_id = ${identity.workspaceId} AND email = ${email}
    FOR UPDATE`);
  if (!row || !row.suppressed) notFound('Suppression');
  if (row.suppression_reason !== MANUAL_SUPPRESSION_REASON) {
    throw new ApiError(
      409,
      'SUPPRESSION_NOT_REMOVABLE',
      `Only manual suppressions can be removed through the API${row.suppression_reason ? ` (current reason: ${row.suppression_reason})` : ''}.`,
    );
  }
  // Classify static address risk (role, disposable, typo, bounced elsewhere) when releasing a contact that was
  // created via addSuppressions with risk = NULL, so it cannot bypass initial hygiene checks before the next pass.
  const risk = staticRiskSql(email, identity.workspaceId, await hygieneLists(tx));
  await tx.execute(sql`
    UPDATE audience_contacts
    SET suppressed = false, suppression_reason = NULL, suppressed_at = NULL, risk = coalesce(risk, ${risk}), updated_at = now()
    WHERE workspace_id = ${identity.workspaceId} AND id = ${row.id} AND suppressed AND suppression_reason = ${MANUAL_SUPPRESSION_REASON}`);
  await recordAudit(tx, c, {
    action: 'suppression.remove',
    workspaceId: identity.workspaceId,
    target: { type: 'contact', id: row.id },
    before: { reason: row.suppression_reason },
  });
}

export function registerSuppressions(app: App) {
  app.openapi(createRoute({
    method: 'get',
    path: '/v1/suppressions',
    operationId: 'listSuppressions',
    tags: ['Audience'],
    security,
    summary: 'List suppressions',
    description: `List every suppressed address in the workspace, including soft-deleted contacts whose suppression is retained (unlike listContacts with suppressed=true, which returns active contacts only). Ordered by contact ID; follow nextCursor while non-null. ${readLimitNote(AUDIENCE_READ_SECONDS)}`,
    request: { query: SuppressionQuery },
    responses: { 200: response(page(Suppression)), ...errors },
  }), async c => {
    const identity = actor(c), query = c.req.valid('query');
    return await withAudienceReadMemory(c, async () => {
      const result = await budgetedRead(c.env.db, tx => listWorkspaceSuppressions(tx, identity.workspaceId, query), readLimit(AUDIENCE_READ_SECONDS));
      return c.json(result, 200);
    }) as never;
  });

  app.openapi(createRoute({
    method: 'post',
    path: '/v1/suppressions',
    operationId: 'addSuppressions',
    tags: ['Audience'],
    security,
    summary: 'Add suppressions',
    description: `Suppress up to ${SUPPRESSION_BATCH_MAX.toLocaleString('en-US')} email addresses workspace-wide with reason manual, blocking transactional, marketing, campaign, thread and SMTP sends. Missing addresses create a contact with unknown marketing consent; existing contacts keep their consent, profile, properties and deleted state (soft-deleted contacts are not restored). Already-suppressed addresses keep their existing reason and timestamp (no separate manual hold is stored). Later SES feedback upgrades a manual suppression to the SES reason, after which it follows that SES reason\u2019s rules (not removable through this API; a bounce or validation suppression can later be cleared by an authenticated inbound reply or by support).`,
    request: { headers: IdempotencyHeaders, body: json(AddSuppressionsInput) },
    responses: { 200: response(AddSuppressionsResult), ...errors },
  }), async c => {
    const identity = actor(c, 'manage'), input = c.req.valid('json');
    const unique = [...new Set(input.emails)];
    let replayed = false;
    const result = await idempotent(
      c.env.db,
      { ...idempotentRequest(c), workspaceId: identity.workspaceId, actorKeyId: identity.tokenId ?? identity.keyId },
      input,
      tx => addManualSuppressions(tx, c, identity, unique),
      { replayed: async () => { replayed = true; } },
    );
    if (replayed) c.header('Idempotent-Replayed', 'true');
    return c.json(result, 200);
  });

  app.openapi(createRoute({
    method: 'delete',
    path: '/v1/suppressions/{email}',
    operationId: 'removeSuppression',
    tags: ['Audience'],
    security,
    summary: 'Remove a suppression',
    description: 'Remove a manual suppression for one email address in the workspace. Returns 404 when the address is not suppressed, and 409 SUPPRESSION_NOT_REMOVABLE for SES bounce, complaint, address-validation or other non-manual suppressions (including legacy suppressions with no recorded reason). Leaves marketing consent and deleted state untouched.',
    request: { params: SuppressionEmailParams },
    responses: { 200: response(RemovedSuppression), ...errors },
  }), async c => {
    const identity = actor(c, 'manage'), { email } = c.req.valid('param');
    await c.env.db.transaction(tx => removeManualSuppression(tx, c, identity, email));
    return c.json({ email, deleted: true as const }, 200);
  });
}
