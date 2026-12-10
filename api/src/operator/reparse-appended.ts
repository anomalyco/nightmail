import { createRoute, z } from '@hono/zod-openapi';
import { sql } from 'drizzle-orm';
import { ApiError, ModuleLoadError, errors, notFound } from '../core/errors.js';
import { json, response, security } from '../core/http.js';
import { withMemory } from '../core/isolate-memory.js';
import type { App, Runtime } from '../core/types.js';
import { log } from '../log.js';
import { INBOUND_ADDRESS_STORE_LIMIT } from '../mailbox/inbound/bounds.js';
import { extractParsedBody, parseInboundMime, type ParsedMailBody } from '../mailbox/ingest/pipeline.js';
import { PARSE_LIMIT } from '../mailbox/mime.js';
import type { MimePart } from '../mailbox/mime-index.js';
import { boundMailBucket, isS3Bucket, readMailBytes, withMailObjects } from '../mailbox/objects.js';
import { mailJson, mailText } from '../mailbox/text.js';
import { operatorActor, operatorRequestHash, writeOperatorAudit } from './routes.js';

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
const TIME_BUDGET_MS = 15_000;

const WorkspaceParam = z.object({ id: z.string().min(1).max(100) });
const HeadersSchema = z.object({ 'Idempotency-Key': z.string().min(1).max(200).optional() });
const ReparseBody = z
  .object({
    limit: z.number().int().min(1).max(MAX_LIMIT).default(DEFAULT_LIMIT).describe('Maximum messages to process in this call (default 100, max 200).'),
    cursor: z.string().min(1).max(300).optional().describe('Opaque nextCursor returned by the previous call.'),
    reason: z.string().trim().min(10).max(1000).optional().describe('Optional audit reason (at least 10 characters).'),
    ticketRef: z.string().trim().min(1).max(200).optional().describe('Optional support ticket ID or URL.'),
  })
  .strict();

const ReparseResponse = z
  .object({
    processed: z.number().int(),
    parsed: z.number().int(),
    oversized: z.number().int(),
    unreadable: z.array(z.object({ id: z.string(), reason: z.string() })),
    nextCursor: z.string().nullable(),
    remaining: z.number().int(),
  })
  .openapi('OperatorReparseAppendedMailResponse');

type ReparseResult = z.infer<typeof ReparseResponse>;

/** Candidate appended rows for a workspace whose body is still empty and has not been parsed or marked truncated. */
const unparsedAppend = sql`verdicts->>'origin' = 'client-append'
  AND NOT (verdicts ? 'body')
  AND coalesce(text, '') = ''
  AND html IS NULL
  AND NOT body_truncated
  AND raw_bucket IS NOT NULL
  AND raw_key IS NOT NULL`;

const cursorSchema = z.object({ id: z.string().min(1).max(120) }).strict();
const encodeCursor = (id: string) => Buffer.from(JSON.stringify({ id }), 'utf8').toString('base64url');
function decodeCursor(cursor?: string): string | null {
  if (!cursor) return null;
  try {
    return cursorSchema.parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))).id;
  } catch {
    throw new ApiError(422, 'INVALID_CURSOR', 'Use nextCursor from the previous response.', 'cursor');
  }
}

type Candidate = {
  id: string;
  region: string | null;
  raw_bucket: string;
  raw_key: string;
  size_bytes: number | null;
  mime: MimePart | null;
};

function canReadBucket(runtime: Runtime, bucket: string): boolean {
  if (bucket.startsWith('r2:')) return bucket === boundMailBucket(runtime);
  if (bucket === 'local:') return !runtime.config.multiTenant;
  return true;
}

function classifyFailure(error: unknown): string {
  if (error instanceof ModuleLoadError) throw error;
  if (error instanceof ApiError) {
    if (error.status === 404) return 'object_missing';
    if (error.status === 403) return 'access_denied';
    if (error.status === 413) return 'invalid_size';
    if (error.status === 429 || error.code === 'ISOLATE_MEMORY_BUSY' || error.code === 'MEMORY_CONCURRENCY_LIMIT') return 'memory_busy';
    return error.status >= 500 ? 'storage_error' : 'unreadable';
  }
  if (error instanceof Error) {
    if (error.message === 'Mail object length changed' || error.message === 'Incomplete mail object') return 'size_mismatch';
    if (error.name === 'NoSuchKey' || error.name === 'NotFound' || error.name === 'NoSuchBucket') return 'object_missing';
    if (error.name === 'AccessDenied') return 'access_denied';
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return 'timeout';
  }
  return 'storage_error';
}

export function registerOperatorReparseAppended(app: App) {
  app.openapi(
    createRoute({
      hide: true,
      tags: ['Operator'],
      security,
      method: 'post',
      path: '/v1/operator/workspaces/{id}/reparse-appended-mail',
      operationId: 'operatorReparseAppendedMail',
      description: 'Re-parse IMAP APPENDed messages whose body is still empty for one workspace, synchronously in cursor-paged batches.',
      request: { params: WorkspaceParam, headers: HeadersSchema, body: json(ReparseBody) },
      responses: { 200: response(ReparseResponse), ...errors },
    }),
    async (c) => {
      const operator = await operatorActor(c, 'operator');
      const wid = c.req.valid('param').id;
      const body = c.req.valid('json');
      const after = decodeCursor(body.cursor);
      const rt = c.env;

      const { rows: [ws] } = await rt.db.execute<{ id: string }>(sql`SELECT id FROM workspaces WHERE id = ${wid}`);
      if (!ws) notFound('Workspace');

      const idemKey = c.req.header('Idempotency-Key');
      const requestHash = idemKey ? operatorRequestHash(c, body) : null;
      if (idemKey) {
        const { rows: [prior] } = await rt.db.execute<{ request_hash: string; response: ReparseResult }>(sql`
          SELECT request_hash, response FROM operator_idempotency
          WHERE operator_id = ${operator.userId} AND key = ${idemKey}`);
        if (prior) {
          if (prior.request_hash !== requestHash) {
            throw new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'This Idempotency-Key was used for a different request.');
          }
          return c.json(prior.response, 200);
        }
      }

      const { rows } = await rt.db.execute<Candidate>(sql`
        SELECT id, region, raw_bucket, raw_key, size_bytes, mime
        FROM mail_messages
        WHERE workspace_id = ${wid} AND ${unparsedAppend}
          ${after ? sql`AND id > ${after}` : sql``}
        ORDER BY id
        LIMIT ${body.limit + 1}`);

      const hasMoreFetched = rows.length > body.limit;
      const batch = rows.slice(0, body.limit);
      const deadline = Date.now() + TIME_BUDGET_MS;

      let processed = 0;
      let parsed = 0;
      let oversized = 0;
      const unreadable: { id: string; reason: string }[] = [];
      let lastId: string | null = null;
      let stoppedEarly = false;

      type RowOutcome =
        | { kind: 'parsed'; body: ParsedMailBody }
        | { kind: 'oversized' }
        | { kind: 'unreadable'; reason: string };

      for (let i = 0; i < batch.length; i++) {
        if (i > 0 && Date.now() >= deadline) {
          stoppedEarly = true;
          break;
        }
        const row = batch[i]!;
        let outcome: RowOutcome;

        if (!canReadBucket(rt, row.raw_bucket)) {
          outcome = { kind: 'unreadable', reason: 'storage_unavailable' };
        } else if (row.size_bytes !== null && (!Number.isSafeInteger(row.size_bytes) || row.size_bytes < 0)) {
          outcome = { kind: 'unreadable', reason: 'invalid_size' };
        } else if (row.size_bytes !== null && row.size_bytes > PARSE_LIMIT) {
          outcome = { kind: 'oversized' };
        } else if (isS3Bucket(row.raw_bucket) && !row.region) {
          outcome = { kind: 'unreadable', reason: 'missing_region' };
        } else {
          try {
            outcome = await withMailObjects(rt, wid, row.region ?? '', row.raw_bucket, async (o) => {
              const size = row.size_bytes ?? await o.head(row.raw_key);
              if (size === null) return { kind: 'unreadable' as const, reason: 'object_missing' };
              if (!Number.isSafeInteger(size) || size < 0) return { kind: 'unreadable' as const, reason: 'invalid_size' };
              if (size > PARSE_LIMIT) return { kind: 'oversized' as const };
              return withMemory(
                size * 3 + 1024 * 1024,
                async () => {
                  const stream = await o.get(row.raw_key);
                  if (!stream) return { kind: 'unreadable' as const, reason: 'object_missing' };
                  const raw = await readMailBytes(stream, size, PARSE_LIMIT);
                  const email = await parseInboundMime(raw);
                  if (!email) return { kind: 'unreadable' as const, reason: 'parse_failed' };
                  return { kind: 'parsed' as const, body: extractParsedBody(email, raw) };
                },
                { route: 'operator.reparseAppendedMail', workspaceId: wid, signal: c.req.raw.signal },
              );
            });
          } catch (error) {
            outcome = { kind: 'unreadable', reason: classifyFailure(error) };
          }
        }

        if (outcome.kind === 'unreadable') {
          unreadable.push({ id: row.id, reason: outcome.reason });
        } else if (outcome.kind === 'oversized') {
          const res = await rt.db.execute(sql`
            UPDATE mail_messages SET
              text = NULL, html = NULL, snippet = '', body_truncated = true, status = 'unparsed',
              verdicts = verdicts || '{"body":{"parsed":false}}'::jsonb, updated_at = now()
            WHERE workspace_id = ${wid} AND id = ${row.id} AND ${unparsedAppend}`);
          if ((res.rowCount ?? 0) > 0) oversized++;
        } else {
          const parsedBody = outcome.body;
          const nextMime = parsedBody.mime ?? row.mime;
          const verdictPatch = {
            body: { parsed: true },
            ...(parsedBody.replyToCount > INBOUND_ADDRESS_STORE_LIMIT ? { replyToCount: parsedBody.replyToCount } : {}),
            ...(parsedBody.referencesCount > INBOUND_ADDRESS_STORE_LIMIT ? { referencesCount: parsedBody.referencesCount } : {}),
          };
          const res = await rt.db.execute(sql`
            UPDATE mail_messages SET
              text = ${parsedBody.text === null ? null : mailText(parsedBody.text)},
              html = ${parsedBody.html === null ? null : mailText(parsedBody.html)},
              snippet = ${mailText(parsedBody.snippet)},
              body_truncated = ${parsedBody.bodyTruncated},
              mime = ${nextMime ? mailJson(nextMime) : null}::jsonb,
              headers = CASE WHEN headers = '[]'::jsonb THEN ${mailJson(parsedBody.headers)}::jsonb ELSE headers END,
              in_reply_to = coalesce(in_reply_to, ${parsedBody.inReplyTo ? mailText(parsedBody.inReplyTo) : null}),
              "references" = CASE WHEN "references" = '[]'::jsonb THEN ${mailJson(parsedBody.references)}::jsonb ELSE "references" END,
              reply_to = CASE WHEN reply_to = '[]'::jsonb THEN ${mailJson(parsedBody.replyTo)}::jsonb ELSE reply_to END,
              sent_at = coalesce(sent_at, ${parsedBody.sentAt}::timestamptz),
              status = ${parsedBody.status},
              verdicts = verdicts || ${mailJson(verdictPatch)}::jsonb,
              updated_at = now()
            WHERE workspace_id = ${wid} AND id = ${row.id} AND ${unparsedAppend}`);
          if ((res.rowCount ?? 0) > 0) parsed++;
        }

        processed++;
        lastId = row.id;
      }

      const nextCursor = (hasMoreFetched || stoppedEarly) && lastId !== null ? encodeCursor(lastId) : null;
      const { rows: [rem] } = await rt.db.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM mail_messages
        WHERE workspace_id = ${wid} AND ${unparsedAppend}`);
      const remaining = rem?.n ?? 0;

      const result: ReparseResult = { processed, parsed, oversized, unreadable, nextCursor, remaining };

      await rt.db.transaction(async (tx) => {
        await writeOperatorAudit(tx, c, operator, wid, {
          action: 'operator-reparse-appended-mail',
          after: { processed, parsed, oversized, unreadableCount: unreadable.length, remaining },
          reason: body.reason,
          ticketRef: body.ticketRef,
        });
        if (idemKey && requestHash) {
          await tx.execute(sql`
            INSERT INTO operator_idempotency(operator_id, key, request_hash, response)
            VALUES(${operator.userId}, ${idemKey}, ${requestHash}, ${JSON.stringify(result)}::jsonb)
            ON CONFLICT(operator_id, key) DO NOTHING`);
        }
      });

      log('info', {
        code: 'OPERATOR_REPARSE_APPENDED_MAIL',
        workspaceId: wid,
        processed,
        parsed,
        oversized,
        unreadableCount: unreadable.length,
        remaining,
      });

      return c.json(result, 200);
    },
  );
}