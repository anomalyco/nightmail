import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Ctx, DbExecutor } from '../core/types.js';
import { actor, lasting } from '../core/access.js';
import { ApiError, notFound } from '../core/errors.js';
import { isoTime } from '../core/http.js';
import { flowReviews, flows, flowVersions } from '../db/flows.js';

/** What the flows routes share: finding a flow in its workspace, who may save or activate one, and how a flow reads. */
export type FlowRow = typeof flows.$inferSelect;
export const scoped = (workspaceId: string, flowId: string) => and(eq(flows.workspaceId, workspaceId), eq(flows.id, flowId));
export async function findFlow(db: DbExecutor, workspaceId: string, flowId: string, lock = false): Promise<FlowRow> {
  const query = db.select().from(flows).where(scoped(workspaceId, flowId));
  const [row] = await (lock ? query.for('update') : query);
  return row ?? notFound('Flow');
}
// Saving a flow or asking for its activation outlives a temporary agent token (lastingRoute lists these routes for the MCP listing).
export const manage = (c: Ctx, what = 'create or change flows') => { const a = actor(c, 'manage'); lasting(c, what); return a; };
export const versionConflict = (revision: number, sent: string) => new ApiError(409, 'VERSION_CONFLICT', `The draft is at revision ${revision}, not ${sent}. Read the flow again with getFlow, reapply your change and send its revision.`);
/** Where a person reviews an activation: a dashboard page that asks them to sign in. The link alone confers nothing. */
export const reviewUrl = (publicUrl: string, flowId: string, reviewId: string) => new URL(`/flows/${encodeURIComponent(flowId)}/review/${encodeURIComponent(reviewId)}`, publicUrl).href;

/** Flows as the API shows them: each one's live version, and the review waiting for a person (open and unexpired). */
export async function flowViews(db: DbExecutor, publicUrl: string, workspaceId: string, rows: FlowRow[]) {
  const ids = rows.map(row => row.id), live = rows.filter(row => row.liveVersion !== null);
  const [versions, reviews] = ids.length ? await Promise.all([
    live.length ? db.select({ flowId: flowVersions.flowId, version: flowVersions.version, digest: flowVersions.digest, publishedAt: flowVersions.publishedAt }).from(flowVersions)
      .where(and(eq(flowVersions.workspaceId, workspaceId), or(...live.map(row => and(eq(flowVersions.flowId, row.id), eq(flowVersions.version, row.liveVersion!)))))) : [],
    db.select({ id: flowReviews.id, flowId: flowReviews.flowId, kind: flowReviews.kind, revision: flowReviews.revision, version: flowReviews.version, expiresAt: flowReviews.expiresAt }).from(flowReviews)
      .where(and(eq(flowReviews.workspaceId, workspaceId), inArray(flowReviews.flowId, ids), isNull(flowReviews.consumedAt), gt(flowReviews.expiresAt, sql`now()`))),
  ]) : [[], []];
  const versionOf = new Map(versions.map(v => [v.flowId, v])), reviewOf = new Map(reviews.map(r => [r.flowId, r]));
  return rows.map(row => {
    // Pending only while it can still be confirmed: an activation of this draft revision, a resume of the version the flow
    // is paused on. A template or postal address changed since is found when the review is opened (it is then stale).
    const version = versionOf.get(row.id), found = reviewOf.get(row.id);
    const review = found && (found.kind === 'activate' ? found.revision === row.revision : row.state === 'paused' && row.liveVersion === found.version) ? found : undefined;
    return { id: row.id, workspaceId: row.workspaceId, name: row.name, state: row.state, revision: row.revision,
      live: version ? { version: version.version, digest: version.digest, publishedAt: isoTime(version.publishedAt)! } : null,
      pendingReview: review ? { id: review.id, kind: review.kind, expiresAt: isoTime(review.expiresAt)!, reviewUrl: reviewUrl(publicUrl, row.id, review.id) } : null,
      createdAt: isoTime(row.createdAt)!, updatedAt: isoTime(row.updatedAt)! };
  });
}
