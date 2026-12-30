// A workspace owner's request to have the workspace and its data deleted (Settings → Workspace, the Delete workspace
// card): one open request per workspace, recorded for the operators, who carry out the hard purge by hand after a
// 7-day grace window (within 30 days). While a request is open, sending is paused via send_admission, dispatch claims
// and workspacePaused (without setting provider_connections.paused_at, so sibling workspaces and sender_standing are
// untouched), and the workspace no longer counts toward the owner's active workspace slot cap (subject to the rolling
// 30-day creation cap). Keys and reads keep working so the owner can export data, and cancelling deletes the row and
// resumes sending (refused with 409 WORKSPACE_LIMIT if restoring would exceed any owner's or the sponsor's active
// cap). Every operation is a hosted dashboard session's, and an owner's; a request and a cancellation write their
// audit row in the same transaction, and the operators' card is queued after it commits.
import { createRoute, z } from '@hono/zod-openapi';
import { and, eq, sql } from 'drizzle-orm';
import { recordAudit } from './audit.js';
import { accountSessionPolicy } from './account-login.js';
import { ApiError, denied, errors } from '../core/errors.js';
import { dashboardSession } from '../core/access.js';
import { json, response } from '../core/http.js';
import type { App, DbExecutor } from '../core/types.js';
import { workspaceMembers, workspaces } from '../db/workspaces.js';
import { alertDeletionRequest } from '../operator/alerts.js';

const WorkspaceDeletionRequest = z.object({ requested: z.boolean(), requestedAt: z.string().nullable() }).openapi('WorkspaceDeletionRequest');
const path = '/v1/workspaces/current/deletion-request';
const security: Record<string, string[]>[] = [{ dashboardSession: [] }, { secureDashboardSession: [] }];
const tags = ['Workspaces'];
type RequestRow = { requestedAt: Date };
type RestoreCapCheck = (db: DbExecutor, workspaceId: string, callerId: string, callerIsStaff: boolean) => Promise<void>;

/** The answer all three operations give: whether a request is open, and when it was made. */
const requestView = (requestedAt: Date | null) => ({ requested: requestedAt !== null, requestedAt: requestedAt === null ? null : new Date(requestedAt).toISOString() });
const ownerOnly = () => denied('OWNER_REQUIRED', 'Only an owner can request deletion of a workspace.', { person: 'owner' });

/** administer's locks (the workspace row, then the caller's role as it is now), for operations that are an owner's alone. */
async function lockOwner(db: DbExecutor, { workspaceId, userId }: { workspaceId: string; userId: string }) {
  await db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.id, workspaceId)).for('no key update');
  const [member] = await db.select({ role: workspaceMembers.role }).from(workspaceMembers).where(and(eq(workspaceMembers.workspaceId, workspaceId), eq(workspaceMembers.userId, userId)));
  if (member?.role !== 'owner') throw ownerOnly();
}

/** Acquires the billing account lock and per-workspace meter fence in the same order as billing_post (333) and
 *  billing_free_sync (315) — workspaces -> billing_accounts -> advisory 31402 — then reads billing_position in a
 *  separate statement so READ COMMITTED sees every concurrent debit, dispute or metered usage write. */
async function lockedBillingPosition(db: DbExecutor, workspaceId: string) {
  await db.execute(sql`INSERT INTO billing_accounts(workspace_id) VALUES (${workspaceId}) ON CONFLICT DO NOTHING`);
  await db.execute(sql`SELECT 1 FROM billing_accounts WHERE workspace_id = ${workspaceId} FOR UPDATE`);
  await db.execute(sql`SELECT pg_advisory_xact_lock(31402, hashtext(${workspaceId}))`);
  const { rows: [row] } = await db.execute<{ position: { enforcement: string; mode: string; availableUc: string } | null }>(
    sql`SELECT billing_position(${workspaceId}) AS position`);
  return row?.position ?? null;
}

export function registerWorkspaceDeletion(app: App, assertCanRestore: RestoreCapCheck) {
  app.openapi(createRoute({ method: 'get', path, operationId: 'getWorkspaceDeletionRequest', tags, security,
    summary: 'Get the workspace deletion request',
    responses: { 200: response(WorkspaceDeletionRequest), ...errors } }), async c => {
    const a = dashboardSession(c);
    const requestedAt = await c.env.db.transaction(async db => {
      await lockOwner(db, a);
      const { rows: [row] } = await db.execute<RequestRow>(sql`SELECT requested_at AS "requestedAt" FROM workspace_deletion_requests WHERE workspace_id = ${a.workspaceId}`);
      return row?.requestedAt ?? null;
    });
    return c.json(requestView(requestedAt), 200);
  });

  app.openapi(createRoute({ method: 'post', path, operationId: 'requestWorkspaceDeletion', tags, security,
    summary: 'Request deletion of the workspace',
    description: 'Owner only. Pauses sending for this workspace (without affecting sibling workspaces) and frees its active workspace slot, while keeping reads and keys working for export until an operator completes deletion after a 7-day grace window (within 30 days). Refused with 409 BALANCE_UNSETTLED when billing is enforced and a prepaid workspace has a negative available balance. Cancel with cancelWorkspaceDeletionRequest to resume sending.',
    request: { body: json(z.object({ confirm: z.string().trim().min(1).max(120) }).strict()) },
    responses: { 200: response(WorkspaceDeletionRequest), ...errors } }), async c => {
    const a = dashboardSession(c), { confirm } = c.req.valid('json');
    // One open request per workspace: asking again answers with the request already open, without a second audit row
    // or card, and never moves its time.
    const { requestedAt, changed } = await c.env.db.transaction(async db => {
      await lockOwner(db, a);
      const { rows: [state] } = await db.execute<{ name: string; requestedAt: Date | null }>(sql`
        SELECT w.name, dr.requested_at AS "requestedAt"
        FROM workspaces w
        LEFT JOIN workspace_deletion_requests dr ON dr.workspace_id = w.id
        WHERE w.id = ${a.workspaceId}`);
      if (confirm !== state!.name.trim()) throw new ApiError(422, 'CONFIRMATION_MISMATCH', "Type the workspace's name exactly to confirm.", 'confirm');
      // The installation's own workspace (the one that may own PUBLIC_URL's domain) is never deleted.
      if (a.workspaceId === c.env.config.platformDomainWorkspace) throw new ApiError(409, 'WORKSPACE_PROTECTED', 'This workspace cannot be deleted.');
      if (state!.requestedAt) return { requestedAt: state!.requestedAt, changed: false };
      const pos = await lockedBillingPosition(db, a.workspaceId);
      if (pos && pos.enforcement === 'enforce' && pos.mode === 'prepaid' && BigInt(pos.availableUc) < 0n)
        throw new ApiError(409, 'BALANCE_UNSETTLED', 'This workspace has an unpaid balance. Settle it in Settings → Billing, or contact support, before requesting deletion.');
      const { rows: [created] } = await db.execute<RequestRow & { inserted: boolean }>(sql`WITH ins AS (
          INSERT INTO workspace_deletion_requests(workspace_id, requested_by, requested_email)
          VALUES (${a.workspaceId}, ${a.userId}, ${a.email}) ON CONFLICT (workspace_id) DO NOTHING RETURNING requested_at
        )
        SELECT requested_at AS "requestedAt", true AS inserted FROM ins
        UNION ALL
        SELECT requested_at AS "requestedAt", false AS inserted FROM workspace_deletion_requests
          WHERE workspace_id = ${a.workspaceId} AND NOT EXISTS (SELECT 1 FROM ins)
        LIMIT 1`);
      if (!created?.inserted) return { requestedAt: created?.requestedAt ?? null, changed: false };
      await recordAudit(db, c, { action: 'workspace.deletion_request', workspaceId: a.workspaceId, target: { type: 'workspace', id: a.workspaceId }, after: { requested: true } });
      return { requestedAt: created.requestedAt, changed: true };
    });
    // After the commit: the alert never throws, and a card that can't be queued changes neither the request nor this answer.
    if (changed) await alertDeletionRequest(c.env, c.env.db, a.workspaceId, 'deletion_requested');
    return c.json(requestView(requestedAt), 200);
  });

  app.openapi(createRoute({ method: 'delete', path, operationId: 'cancelWorkspaceDeletionRequest', tags, security,
    summary: 'Cancel the workspace deletion request',
    description: 'Owner only. Cancels an open deletion request and resumes sending (any separate abuse or operator pause stays in place). Refused with 409 WORKSPACE_LIMIT if restoring the workspace would exceed any owner’s or the sponsor’s active workspace cap.',
    responses: { 200: response(WorkspaceDeletionRequest), ...errors } }), async c => {
    const a = dashboardSession(c), policy = await accountSessionPolicy(c.env, c.req.raw.headers);
    const changed = await c.env.db.transaction(async db => {
      // Lock the workspace first (FOR NO KEY UPDATE), then per-account workspace-cap advisory locks inside
      // assertCanRestore (never locking nightmail_users, avoiding deadlocks with invitation FK checks).
      await lockOwner(db, a);
      const deleted = await db.execute(sql`DELETE FROM workspace_deletion_requests WHERE workspace_id = ${a.workspaceId} RETURNING requested_at`);
      if (!deleted.rowCount) return false;
      // Checked with the request removed in this transaction; throwing 409 rolls back the DELETE.
      await assertCanRestore(db, a.workspaceId, a.userId, policy?.staff === true);
      await recordAudit(db, c, { action: 'workspace.deletion_cancel', workspaceId: a.workspaceId, target: { type: 'workspace', id: a.workspaceId }, before: { requested: true }, after: { requested: false } });
      return true;
    });
    if (changed) await alertDeletionRequest(c.env, c.env.db, a.workspaceId, 'deletion_cancelled');
    return c.json(requestView(null), 200);
  });
}
