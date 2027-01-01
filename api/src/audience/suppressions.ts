import { createRoute, z } from '@hono/zod-openapi';
import { sql } from 'drizzle-orm';
import type { Actor, App, Ctx, DbExecutor } from '../core/types.js';
import { actor, lasting } from '../core/access.js';
import { ApiError, denied, errors, notFound, requiredOf } from '../core/errors.js';
import { PageQuery, budgetedRead, isoTime, json, page, readLimit, readLimitNote, response, rowId, security } from '../core/http.js';
import { IdempotencyHeaders, idempotent, idempotentRequest } from '../core/idempotency.js';
import { recordAudit } from '../auth/audit.js';
import { LIFTABLE_SUPPRESSION_REASONS, type LiftableSuppressionReason, MANUAL_SUPPRESSION_REASON } from '../db/audience.js';
import { GOOD_STANDING } from '../standing-model.js';
import { readControl } from '../operator/overrides.js';
import { complainedElsewhere, hygieneLists, sharedBouncedElsewhere, staticRiskSql } from './hygiene/lists.js';
import { AUDIENCE_READ_SECONDS, CONTACT_BATCH_MAX, Email, withAudienceReadMemory } from './schemas.js';

export const SUPPRESSION_BATCH_MAX = CONTACT_BATCH_MAX;
export const SUPPRESSION_LIFTS_PER_DAY = 10;
export const SUPPRESSION_LIFT_COOLDOWN_DAYS = 30;
const LIFTABLE_SET = new Set<string>(LIFTABLE_SUPPRESSION_REASONS);
const BOUNCE_LIFT_SET = new Set<string>(['hard_bounce', 'soft_bounce', 'transient']);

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
  email: Email.describe('Suppressed email address (URL-encode @ as %40 and + as %2B). Case-insensitive.'),
});

const RemovedSuppression = z.object({
  email: z.string().openapi({ format: 'email' }),
  deleted: z.literal(true),
}).openapi('RemovedSuppression');

const LIFT_REASON_CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
export const LiftSuppressionInput = z.object({
  reason: z.string().trim().min(10).max(500)
    .refine(value => [...value].length >= 10, 'Reason must be at least 10 characters.')
    .refine(value => !LIFT_REASON_CONTROL.test(value) && !LONE_SURROGATE.test(value), 'Reason cannot contain control characters or invalid Unicode.')
    .describe('Why this address can receive mail again (10–500 characters), recorded in the workspace audit log.')
    .openapi({ example: 'Recipient fixed their MX record and confirmed the mailbox works.' }),
}).strict().openapi('LiftSuppressionInput');

const LiftedSuppression = z.object({
  email: z.string().openapi({ format: 'email' }),
  lifted: z.literal(true),
  previousReason: z.enum(LIFTABLE_SUPPRESSION_REASONS).describe('The suppression reason that was cleared.'),
  liftedAt: z.string().describe('When the suppression was lifted (ISO 8601, UTC).'),
}).openapi('LiftedSuppression');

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
      INSERT INTO audience_contacts AS c (id, workspace_id, email, marketing_consent, suppressed, suppression_reason, suppression_source, suppressed_at)
      SELECT r.id, ${identity.workspaceId}, r.email, 'unknown', true, ${MANUAL_SUPPRESSION_REASON}, ${MANUAL_SUPPRESSION_REASON}, now()
      FROM unnest(${sql.param(ids)}::text[], ${sql.param(unique)}::text[]) AS r(id, email)
      ORDER BY r.email
      ON CONFLICT ON CONSTRAINT audience_contacts_email_scope DO UPDATE SET
        suppressed = true,
        suppression_reason = ${MANUAL_SUPPRESSION_REASON},
        suppression_source = ${MANUAL_SUPPRESSION_REASON},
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
    SET suppressed = false, suppression_reason = NULL, suppression_source = NULL, suppressed_at = NULL, risk = coalesce(risk, ${risk}), updated_at = now()
    WHERE workspace_id = ${identity.workspaceId} AND id = ${row.id} AND suppressed AND suppression_reason = ${MANUAL_SUPPRESSION_REASON}`);
  await recordAudit(tx, c, {
    action: 'suppression.remove',
    workspaceId: identity.workspaceId,
    target: { type: 'contact', id: row.id },
    before: { reason: row.suppression_reason },
  });
}

async function checkLocalLiftEligibility(db: DbExecutor, multiTenant: boolean, wid: string, email: string, lock: boolean, mode: 'on' | 'relaxed' = 'on') {
  // When `lock` is true, lock the contact row so concurrent SES feedback or duplicate lift requests serialize cleanly.
  const { rows: [row] } = await db.execute<{ id: string; suppressed: boolean; suppression_reason: string | null }>(sql`
    SELECT id, suppressed, suppression_reason
    FROM audience_contacts
    WHERE workspace_id = ${wid} AND email = ${email}
    ${lock ? sql`FOR UPDATE` : sql``}`);
  if (!row || !row.suppressed) notFound('Suppression');
  if (row.suppression_reason === MANUAL_SUPPRESSION_REASON) {
    throw new ApiError(
      409,
      'SUPPRESSION_NOT_REMOVABLE',
      'Manual suppressions are removed with DELETE /v1/suppressions/{email} (removeSuppression), not lifted here.',
    );
  }
  if (!row.suppression_reason || !LIFTABLE_SET.has(row.suppression_reason)) {
    throw new ApiError(
      409,
      'SUPPRESSION_NOT_REMOVABLE',
      row.suppression_reason === 'complaint'
        ? 'Complaint suppressions cannot be lifted.'
        : `Only bounce and address-validation suppressions (${LIFTABLE_SUPPRESSION_REASONS.join(', ')}) can be lifted${row.suppression_reason ? ` (current reason: ${row.suppression_reason})` : ' (legacy suppression has no recorded reason)'}.`,
    );
  }
  const previousReason = row.suppression_reason as LiftableSuppressionReason;
  const relaxed = mode === 'relaxed' && BOUNCE_LIFT_SET.has(previousReason);

  // Hosted standing guards apply to ALL Hosted workspaces (including BYO / awaiting_role, since suppressions are
  // workspace-wide and an owner can switch connections between BYO and shared). Self-hosted (!multiTenant) skips them.
  if (multiTenant) {
    const { rows: [state] } = await db.execute<{
      conn_blocked: boolean;
      sponsor_hold: string | null;
      phase: string | null;
      step: string | null;
      score: string | null;
      daily_limit: number | null;
      marketing_hold: boolean | null;
      pause_kind: string | null;
    }>(sql`
      SELECT
        EXISTS (SELECT 1 FROM provider_connections pc WHERE pc.workspace_id = ${wid} AND (pc.paused_at IS NOT NULL OR pc.marketing_held_at IS NOT NULL)) AS conn_blocked,
        hosted_sponsor_hold(${wid}) AS sponsor_hold,
        s.phase, s.step, s.score::text AS score, s.daily_limit, s.marketing_hold, s.pause_kind
      FROM (SELECT 1) AS _
      LEFT JOIN sender_standing s ON s.workspace_id = ${wid}`);
    if (state?.conn_blocked || state?.sponsor_hold || state?.marketing_hold
      || (state?.pause_kind !== null && state?.pause_kind !== undefined)
      || (!relaxed && state?.step && state.step !== 'ok' && state.step !== 'notice')) {
      throw new ApiError(
        409,
        'SUPPRESSION_LIFT_BLOCKED',
        'Suppressions cannot be lifted while this workspace has an active sending warning, restriction, hold or pause.',
      );
    }
    if (previousReason === 'hard_bounce' && !relaxed) {
      const score = state?.score === null || state?.score === undefined ? null : Number(state.score);
      if (!state || state.phase !== 'graded' || state.daily_limit !== null || score === null || score < GOOD_STANDING) {
        throw new ApiError(
          409,
          'SUPPRESSION_LIFT_BLOCKED',
          `Hard-bounce suppressions can be lifted self-serve only once the workspace is graded in good standing (score ${GOOD_STANDING}+ with no daily limit). Ask support to review it, or have the recipient send an authenticated reply.`,
        );
      }
    }
  }

  // Per-address history: at most one self-serve hard_bounce lift ever, and at most one lift of any reason per 30 days.
  const { rows: [history] } = await db.execute<{ hard_lifted: boolean; cooldown_until: string | null }>(sql`
    SELECT
      coalesce(bool_or(lifted_reason = 'hard_bounce'), false) AS hard_lifted,
      CASE WHEN max(lifted_at) > now() - make_interval(days => ${SUPPRESSION_LIFT_COOLDOWN_DAYS}::int)
        THEN (max(lifted_at) + make_interval(days => ${SUPPRESSION_LIFT_COOLDOWN_DAYS}::int))::text
      END AS cooldown_until
    FROM audience_suppression_lifts
    WHERE workspace_id = ${wid} AND email = ${email}`);
  if (previousReason === 'hard_bounce' && history?.hard_lifted) {
    throw new ApiError(
      409,
      'SUPPRESSION_LIFT_LOCKED',
      'This address hard-bounced again after an earlier self-serve lift and is locked. Ask support to review it, or have the recipient send an authenticated reply.',
    );
  }
  if (!relaxed && history?.cooldown_until) {
    throw new ApiError(
      409,
      'SUPPRESSION_LIFT_COOLDOWN',
      `This address was already lifted in the last ${SUPPRESSION_LIFT_COOLDOWN_DAYS} days and can be lifted again after ${isoTime(history.cooldown_until)}.`,
    );
  }

  return { row, previousReason };
}

async function performSuppressionLift(c: Ctx, identity: Actor, email: string, note: string) {
  const wid = identity.workspaceId, multiTenant = c.env.config.multiTenant;
  const mode = multiTenant ? await readControl(c.env, 'suppressions.lift', wid) : 'on';
  if (mode === 'off') {
    throw new ApiError(409, 'SUPPRESSION_LIFT_BLOCKED', 'Self-serve suppression lifting is temporarily disabled. Contact support for help.');
  }
  // 1. Check workspace-local eligibility first so 404/409 local refusals do not consume the daily budget.
  const local = await checkLocalLiftEligibility(c.env.db, multiTenant, wid, email, false, mode);

  // 2. Commit the workspace daily cap in its own statement BEFORE opening the cross-workspace lookup + lift
  //    transaction, so no later refusal or database error can roll back the charge and allow free negative probes.
  if (!(mode === 'relaxed' && BOUNCE_LIFT_SET.has(local.previousReason))) {
    const { rows: [charged] } = await c.env.db.execute<{ used: number }>(sql`
      INSERT INTO api_request_budgets AS b(workspace_id, key_id, window_start, used)
      VALUES (${wid}, 'suppression-lift', date_trunc('day', now()), 1)
      ON CONFLICT (workspace_id, key_id) DO UPDATE SET
        used = CASE WHEN b.window_start = excluded.window_start THEN b.used + 1 ELSE 1 END,
        window_start = excluded.window_start
      WHERE b.window_start <> excluded.window_start OR b.used < ${SUPPRESSION_LIFTS_PER_DAY}
      RETURNING used`);
    if (!charged) {
      const now = new Date(), nextUtcDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
      const err = new ApiError(
        429,
        'SUPPRESSION_LIFT_LIMIT',
        `This workspace has reached the limit of ${SUPPRESSION_LIFTS_PER_DAY} self-serve suppression lifts per UTC day. Try again tomorrow or contact support.`,
      );
      err.retryAfterSeconds = Math.max(1, Math.ceil((nextUtcDay - now.getTime()) / 1000));
      throw err;
    }
  }

  // 3. Re-verify under FOR UPDATE, run the cross-workspace shared-pool guard, and apply the lift atomically.
  return c.env.db.transaction(async tx => {
    const { row, previousReason } = await checkLocalLiftEligibility(tx, multiTenant, wid, email, true, mode);
    if (multiTenant) {
      const { rows: [elsewhere] } = await tx.execute<{ blocked: boolean }>(sql`
        SELECT (${sharedBouncedElsewhere(sql`${email}::text`, sql`${wid}::text`)}
          OR ${complainedElsewhere(sql`${email}::text`, sql`${wid}::text`)}) AS blocked`);
      if (elsewhere?.blocked) {
        throw new ApiError(
          409,
          'SUPPRESSION_LIFT_LOCKED',
          'This address cannot be lifted automatically because of prior deliverability history. Ask support to review it, or have the recipient send an authenticated reply.',
        );
      }
    }

    const risk = staticRiskSql(email, wid, await hygieneLists(tx));
    const { rows: [cleared] } = await tx.execute<{ lifted_at: string }>(sql`
      UPDATE audience_contacts
      SET suppressed = false, suppression_reason = NULL, suppression_source = NULL, suppressed_at = NULL, risk = coalesce(risk, ${risk}), updated_at = now()
      WHERE workspace_id = ${wid} AND id = ${row.id} AND suppressed AND suppression_reason = ${previousReason}
      RETURNING updated_at::text AS lifted_at`);
    if (!cleared) notFound('Suppression');

    await tx.execute(sql`
      INSERT INTO audience_suppression_lifts(id, workspace_id, email, lifted_reason, note, lifted_by, lifted_at)
      VALUES (${rowId('slf')}, ${wid}, ${email}, ${previousReason}, ${note}, ${identity.userId ?? identity.keyId}, ${cleared.lifted_at}::timestamptz)`);
    await recordAudit(tx, c, {
      action: 'suppression.lift',
      workspaceId: wid,
      target: { type: 'contact', id: row.id },
      before: { reason: previousReason },
      after: { suppressed: false },
      details: { note },
    });
    return { email, lifted: true as const, previousReason, liftedAt: isoTime(cleared.lifted_at)! };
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
    description: `Suppress up to ${SUPPRESSION_BATCH_MAX.toLocaleString('en-US')} email addresses workspace-wide with reason manual, blocking transactional, marketing, campaign, thread and SMTP sends. Missing addresses create a contact with unknown marketing consent; existing contacts keep their consent, profile, properties and deleted state (soft-deleted contacts are not restored). Already-suppressed addresses keep their existing reason and timestamp (no separate manual hold is stored). Later SES feedback upgrades a manual suppression to the SES reason, after which it follows that SES reason\u2019s rules (not removable with removeSuppression; a bounce or validation suppression can later be cleared with liftSuppression within its guardrails, by an authenticated inbound reply, or by support).`,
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

  app.openapi(createRoute({
    method: 'post',
    path: '/v1/suppressions/{email}/lift',
    operationId: 'liftSuppression',
    tags: ['Audience'],
    security,
    summary: 'Lift a bounce or validation suppression',
    description: `Lift one recoverable suppression (soft_bounce, transient, email_validation or hard_bounce) with a required audit reason (10–500 characters). Requires an unrestricted workspace owner/admin or manage key (not a member or temporary agent token). Never lifts complaint, manual (use removeSuppression), operator or legacy null-reason suppressions (409 SUPPRESSION_NOT_REMOVABLE). Blocked while the workspace is warned, restricted, held or paused; on Hosted (including BYO workspaces), hard_bounce also requires graded good standing (409 SUPPRESSION_LIFT_BLOCKED). Limits: ${SUPPRESSION_LIFTS_PER_DAY} lift attempts reaching the deliverability check per workspace per UTC day (429 SUPPRESSION_LIFT_LIMIT), 1 lift per address per ${SUPPRESSION_LIFT_COOLDOWN_DAYS} days (409 SUPPRESSION_LIFT_COOLDOWN), and at most 1 self-serve hard_bounce lift ever per address (409 SUPPRESSION_LIFT_LOCKED; also returned when prior cross-workspace bounce or complaint history blocks automatic lift). Leaves marketing consent and deleted state untouched. Clears only the workspace suppression record, not Amazon SES's own tenant or account-level suppression list; if SES still lists the address, the next send is suppressed by SES and requires support (Hosted) or your AWS console (BYO/self-hosted).`,
    request: { params: SuppressionEmailParams, body: json(LiftSuppressionInput) },
    responses: { 200: response(LiftedSuppression), ...errors },
  }), async c => {
    const identity = actor(c, 'manage');
    if (identity.role === 'member') throw denied('PERMISSION_DENIED', 'This operation requires a workspace owner or admin.', { ...requiredOf(c, 'manage'), person: 'admin' });
    lasting(c, 'lift a suppression');
    const { email } = c.req.valid('param'), { reason } = c.req.valid('json');
    return c.json(await performSuppressionLift(c, identity, email, reason), 200);
  });
}
