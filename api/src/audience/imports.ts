import { type z, createRoute } from '@hono/zod-openapi';
import { sql, and, gt, asc, eq } from 'drizzle-orm';
import type { Ctx, App } from '../core/types.js';
import { actor } from '../core/access.js';
import { ApiError, errors, notFound } from '../core/errors.js';
import { security, json, response, chargeBudget, id, PageQuery, page, IdParams, statementTimedOut } from '../core/http.js';
import { imports, lists } from '../db/audience.js';
import { rolledBack } from '../core/idempotency.js';
import { noteEnqueued } from '../core/jobs.js';
import { MEMORY_LIMITS, type MemoryLease, reserveMemory, runInMemoryScope } from '../core/isolate-memory.js';
import { streamTextPartsResponse } from '../core/read-bounds.js';
import { SEND_LIMITS } from '../sending/limits.js';
import { type HygieneLists, noRisks, validAddress, classifyAddress, domainOf, hygieneLists, domainRisks, bouncedElsewhere } from './hygiene/lists.js';
import { IMPORT_MAX_BYTES, IMPORT_MAX_ROWS, ImportInput, ContactInput, type ImportMeta, receiptRisk, IMPORT_OPEN_PREVIEW_CAP, IMPORT_PREVIEW_RATE_PER_MINUTE, Import, findList, importPreviewReservationBytes, importPreviewMaxJsonBytes, RESERVED_IMPORT_PROPERTY_KEYS, IMPORT_DNS_MS, scopeValues, importMetaColumns, scope, paginate, importSummary, IMPORT_GET_RESERVATION_BYTES, importNotFound, ImportCommit, CommittedImport, IMPORT_COMMIT_RESERVATION_BYTES, CONTACT_PROPERTIES_MAX_KEYS, CONTACT_PROPERTIES_MAX_BYTES, CONTACT_PROPERTIES_DB_MAX_BYTES, IMPORT_SAMPLE_CONTACT_IDS, isContactSizeCheckViolation } from './schemas.js';
import { riskyFrom } from './counts.js';

const MIB = 1024 * 1024;
type TextMeasure = { utf8: number; twoByte: boolean };
function measureText(text: string): TextMeasure {
  let utf8 = text.length, twoByte = false;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) continue;
    if (code > 0xff) twoByte = true;
    if (code < 0x800) utf8 += 1;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      utf8 += 2;
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    } else utf8 += 2;
  }
  return { utf8, twoByte };
}
// V8 flattens any string containing a code unit > 0xff as a two-byte string (2 bytes per UTF-16 code unit).
function stringHeapBytes(text: string): number {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0xff) return text.length * 2;
  return text.length;
}
// Streams one CSV row at a time into a reused buffer using charCodeAt scanning (no RegExp match allocations
// and no 50,000-element string[][] in Worker memory). Rules match app/src/features/audience/csv.ts.
function forEachCsvRow(text: string, csvBytes: number, onRow: (values: string[], rowIndex: number) => void): number {
  if (csvBytes > IMPORT_MAX_BYTES) throw new ApiError(413, 'IMPORT_TOO_LARGE', 'CSV imports are limited to 5 MiB and 50,000 contact rows.');
  const len = text.length, row: string[] = [];
  let i = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0, cell = '', hasCell = false, endedQuote = false, yielded = 0;
  const flushRow = () => {
    row.push(cell); cell = ''; hasCell = false; endedQuote = false;
    let nonBlank = false;
    for (let k = 0; k < row.length; k++) if (row[k]!.trim()) { nonBlank = true; break; }
    if (nonBlank) {
      yielded++;
      if (yielded > IMPORT_MAX_ROWS + 1) throw new ApiError(413, 'IMPORT_TOO_LARGE', 'CSV imports are limited to 50,000 contact rows.');
      onRow(row, yielded);
    }
    row.length = 0;
  };
  while (i < len) {
    const start = i;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c === 44 || c === 34 || c === 10 || c === 13) break;
      i++;
    }
    if (i > start) {
      if (endedQuote) {
        for (let k = start; k < i; k++) { const c = text.charCodeAt(k); if (c !== 32 && c !== 9) throw new ApiError(422, 'INVALID_CSV', 'Unexpected text after a quoted field.'); }
      } else {
        cell = hasCell ? cell + text.slice(start, i) : text.slice(start, i);
        hasCell = true;
      }
    }
    if (i >= len) break;
    const c = text.charCodeAt(i);
    if (c === 34) {
      if (hasCell || endedQuote) throw new ApiError(422, 'INVALID_CSV', 'Unexpected quote: quote the whole field and double embedded quotes.');
      let from = i + 1;
      for (;;) {
        const quote = text.indexOf('"', from);
        if (quote < 0) throw new ApiError(422, 'INVALID_CSV', 'A quoted field has no closing quote.');
        cell = hasCell ? cell + text.slice(from, quote) : text.slice(from, quote);
        hasCell = true;
        if (text.charCodeAt(quote + 1) !== 34) { from = quote + 1; break; }
        cell += '"'; from = quote + 2;
      }
      endedQuote = true; i = from;
    } else if (c === 44) {
      row.push(cell); cell = ''; hasCell = false; endedQuote = false;
      if (row.length > 100) throw new ApiError(422, 'INVALID_CSV', 'At most 100 CSV columns are supported.');
      i++;
    } else {
      i += c === 13 && text.charCodeAt(i + 1) === 10 ? 2 : 1;
      flushRow();
    }
  }
  flushRow();
  if (yielded < 2) throw new ApiError(422, 'INVALID_CSV', 'Include a header and at least one contact row.');
  return yielded;
}
class JsonArrayBuilder {
  private chunks: string[] = ['['];
  private pending: string[] = [];
  count = 0;
  utf8 = 2;
  chars = 2;
  twoByte = false;
  heapBytes() { return this.twoByte ? this.chars * 2 : this.chars; }
  push(itemJson: string, nextUtf8: number, nextChars: number, nextTwoByte: boolean) {
    this.pending.push((this.count++ ? ',' : '') + itemJson);
    this.utf8 = nextUtf8;
    this.chars = nextChars;
    this.twoByte = nextTwoByte;
    if (this.pending.length >= 512) { this.chunks.push(this.pending.join('')); this.pending.length = 0; }
  }
  finish(): string {
    if (this.pending.length) { this.chunks.push(this.pending.join('')); this.pending.length = 0; }
    this.chunks.push(']');
    const out = this.chunks.join('');
    this.chunks.length = 0;
    return out;
  }
}
function previewImport(input: z.infer<typeof ImportInput>, hygiene: HygieneLists, csvMeasure: TextMeasure, ensureLease: (neededBytes: number) => void) {
  const { properties: customProps, ...fixedMapping } = input.mapping;
  const fixedEntries = Object.entries(fixedMapping).filter((entry): entry is [string, string] => entry[1] !== undefined);
  const customEntries = customProps ? Object.entries(customProps) : [];
  for (const [key] of customEntries) {
    if (RESERVED_IMPORT_PROPERTY_KEYS.has(key)) throw new ApiError(422, 'INVALID_IMPORT_MAPPING', 'Property name is reserved.', `mapping.properties.${key}`);
  }
  const csvBytes = csvMeasure.utf8, csvHeap = csvMeasure.twoByte ? input.csv.length * 2 : input.csv.length;
  const maxCombined = importPreviewMaxJsonBytes(csvBytes, customEntries.length > 0);
  let headerLen = 0, emailIdx = -1, nameIdx: number | undefined;
  let propCols: ReadonlyArray<readonly [key: string, encodedKey: string, idx: number]> = [];
  const rows = new JsonArrayBuilder(), failures = new JsonArrayBuilder(), seen = new Set<string>(), risky = { total: 0, byReason: noRisks() };
  // One incremental budget over BOTH rows and errors (UTF-8 wire bytes and V8 flat-string heap bytes), checked
  // and backed by the isolate memory lease BEFORE appending so neither key/column amplification nor error
  // amplification (e.g. 50 mapped keys on one oversized cell) can outrun the 64 MiB isolate budget.
  // Peak bound: csvHeap (<= 10 MiB) + 2 * combinedHeap (chunks + flat string, <= 32 MiB) + combinedUtf8 (pg bind, <= 16 MiB) + 1 MiB <= 59 MiB <= 60 MiB.
  const append = (target: JsonArrayBuilder, other: JsonArrayBuilder, itemJson: string) => {
    const sep = target.count ? 1 : 0, m = measureText(itemJson);
    const nextUtf8 = target.utf8 + sep + m.utf8;
    const nextChars = target.chars + sep + itemJson.length;
    const nextTwoByte = target.twoByte || m.twoByte;
    const nextHeap = nextTwoByte ? nextChars * 2 : nextChars;
    const combinedUtf8 = nextUtf8 + other.utf8;
    const combinedHeap = nextHeap + other.heapBytes();
    if (combinedUtf8 > maxCombined || combinedHeap > maxCombined) {
      throw new ApiError(413, 'IMPORT_TOO_LARGE', 'Expanded import preview exceeds the size limit. Split the CSV into smaller files or map fewer properties.');
    }
    ensureLease(csvHeap + 2 * combinedHeap + combinedUtf8 + MIB);
    target.push(itemJson, nextUtf8, nextChars, nextTwoByte);
  };
  // Rows whose domain the DNS check decides (nothing the address says, or a role name a dead domain outranks), by domain.
  const domains = new Map<string, { plain: number; role: number }>();
  const resolveColumn = (headers: string[], column: string, label: string, field: string) => {
    if (!column.trim()) throw new ApiError(422, 'INVALID_CSV_HEADERS', 'Mapped CSV headers must be nonempty and unique.', field);
    const idx = headers.indexOf(column);
    if (idx < 0) throw new ApiError(422, 'INVALID_IMPORT_MAPPING', `The mapped column for ${label} was not found.`, field);
    if (headers.indexOf(column, idx + 1) >= 0) throw new ApiError(422, 'INVALID_CSV_HEADERS', 'Mapped CSV headers must be nonempty and unique.', field);
    return idx;
  };
  forEachCsvRow(input.csv, csvBytes, (values, rowNum) => {
    if (rowNum === 1) {
      const headers = values.map(h => h.trim());
      const columnIndex = new Map<string, number>();
      for (const [field, column] of fixedEntries) columnIndex.set(field, resolveColumn(headers, column, field, `mapping.${field}`));
      const mappedProps: Array<readonly [string, string, number]> = [];
      for (const key of ['firstName', 'plan', 'country'] as const) {
        const idx = columnIndex.get(key);
        if (idx !== undefined) mappedProps.push([key, JSON.stringify(key), idx]);
      }
      for (const [key, column] of customEntries) {
        mappedProps.push([key, JSON.stringify(key), resolveColumn(headers, column, `properties.${key}`, `mapping.properties.${key}`)]);
      }
      headerLen = headers.length; emailIdx = columnIndex.get('email')!; nameIdx = columnIndex.get('name');
      propCols = mappedProps;
      return;
    }
    if (values.length !== headerLen) { append(failures, rows, JSON.stringify({ row: rowNum, field: 'row', message: 'The row has a different number of columns than the header.' })); return; }
    const rawEmail = values[emailIdx]!.trim();
    const rawName = nameIdx !== undefined ? values[nameIdx]!.trim() || undefined : undefined;
    let fastOk = validAddress(rawEmail) && (rawName === undefined || rawName.length <= 200);
    let propJson = '';
    if (fastOk) {
      for (let j = 0; j < propCols.length; j++) {
        const [, encodedKey, idx] = propCols[j]!;
        const val = values[idx]!.trim();
        if (!val) continue;
        if (val.length > 2000) { fastOk = false; break; }
        propJson += (propJson ? ',' : '') + `${encodedKey}:${JSON.stringify(val)}`;
        if (propJson.length + 2 > CONTACT_PROPERTIES_MAX_BYTES) { fastOk = false; break; }
      }
      if (fastOk && propJson && measureText(propJson).utf8 + 2 > CONTACT_PROPERTIES_MAX_BYTES) fastOk = false;
    }
    let email: string, rowJson: string;
    if (fastOk) {
      email = rawEmail.toLowerCase();
      rowJson = rawName !== undefined
        ? `{"row":${rowNum},"email":${JSON.stringify(email)},"name":${JSON.stringify(rawName)},"properties":{${propJson}}}`
        : `{"row":${rowNum},"email":${JSON.stringify(email)},"properties":{${propJson}}}`;
    } else {
      const properties: Record<string, string> = {};
      for (let j = 0; j < propCols.length; j++) {
        const [key, , idx] = propCols[j]!;
        const val = values[idx]!.trim();
        if (val) Object.defineProperty(properties, key, { value: val, enumerable: true, writable: true, configurable: true });
      }
      const parsed = ContactInput.safeParse({ email: rawEmail, name: rawName, properties });
      if (!parsed.success) {
        for (const issue of parsed.error.issues) append(failures, rows, JSON.stringify({ row: rowNum, field: issue.path.join('.'), message: issue.message }));
        return;
      }
      email = parsed.data.email;
      rowJson = JSON.stringify(parsed.data.name !== undefined ? { row: rowNum, email, name: parsed.data.name, properties: parsed.data.properties } : { row: rowNum, email, properties: parsed.data.properties });
    }
    if (seen.has(email)) { append(failures, rows, JSON.stringify({ row: rowNum, field: 'email', message: 'Duplicate normalized email within this import.' })); return; }
    seen.add(email);
    // The row keeps what its address says (list hygiene): commit stores it on a new contact.
    const risk = classifyAddress(email, hygiene)?.risk;
    if (risk) rowJson = `${rowJson.slice(0, -1)},"risk":"${risk}"}`;
    append(rows, failures, rowJson);
    if (risk) { risky.byReason[risk]++; risky.total++; }
    if (!risk || risk === 'role') { const d = domainOf(email), n = domains.get(d) ?? { plain: 0, role: 0 }; n[risk ? 'role' : 'plain']++; domains.set(d, n); }
  });
  seen.clear();
  const heapBytes = rows.heapBytes() + failures.heapBytes();
  return { rowsJson: rows.finish(), errorsJson: failures.finish(), rowCount: rows.count, heapBytes, risky, domains };
}
export const importStream = { idleMs: MEMORY_LIMITS.streamIdleMs, maxMs: MEMORY_LIMITS.streamMaxMs };
const importStreamBytes = (heapBytes: number) => Math.min(SEND_LIMITS.isolateWorkingBytes, Math.max(256 * 1024, Math.ceil(heapBytes)));

// Stream large import JSON responses one 64 KiB chunk at a time on pull(), holding a shrunk self-reclaiming memory lease.
function streamImportResponse(c: Ctx, meta: ImportMeta, rowsJson: string, errorsJson: string, status: 200 | 201, subscribed: number | undefined, lease: MemoryLease, heapBytes?: number): Response {
  lease.shrink(importStreamBytes(heapBytes ?? (stringHeapBytes(rowsJson) + stringHeapBytes(errorsJson))));
  const parts = [
    `{"id":${JSON.stringify(meta.id)},"workspaceId":${JSON.stringify(meta.workspaceId)},"listId":${JSON.stringify(meta.listId)},"status":${JSON.stringify(meta.status)},"rows":`,
    rowsJson,
    `,"errors":`,
    errorsJson,
    `,"imported":${meta.imported},"rowsRetained":${meta.rowsScrubbedAt === null},"errorsRetained":${meta.errorsScrubbedAt === null},"risky":${JSON.stringify(receiptRisk(meta.riskSummary))},"createdAt":${JSON.stringify(meta.createdAt)},"updatedAt":${JSON.stringify(meta.updatedAt)}${subscribed !== undefined ? `,"subscribed":${subscribed}` : ''}}`,
  ];
  return streamTextPartsResponse(c, lease, parts, status, { idleMs: importStream.idleMs, maxMs: importStream.maxMs });
}

export function registerAudienceImports(app: App) {
  app.openapi(createRoute({ method: 'post', path: '/v1/contact-imports', operationId: 'previewContactImport', tags: ['Audience'], security, description: `Persist a preview before commit. Feature limit: 5 MiB UTF-8 CSV, 50,000 rows, 100 columns per import; preview and commit a larger file in parts of that size (the dashboard does this for files up to 1,000,000 rows and 100 MiB). Map headers explicitly. Valid rows can commit alongside a retained row-error report. Imports never lift suppression; consent changes only when the commit attests it. Each workspace keeps at most ${IMPORT_OPEN_PREVIEW_CAP} uncommitted previews (oldest evicted) and allows ${IMPORT_PREVIEW_RATE_PER_MINUTE} previews per minute.`, request: { body: json(ImportInput) }, responses: { 201: response(Import), ...errors } }), async c => {
    const input = c.req.valid('json'), identity = actor(c, input.listId ? 'manage' : 'editContent');
    // Drop Hono's cached request body so neither raw text nor the unvalidated wrapper stays live during preview build.
    delete c.req.bodyCache.text;
    delete c.req.bodyCache.json;
    if (input.listId) await findList(c.env.db, identity, input.listId);
    if (!await chargeBudget(c.env, identity.workspaceId, 'imports:preview', IMPORT_PREVIEW_RATE_PER_MINUTE)) {
      c.header('Retry-After', '60');
      throw new ApiError(429, 'IMPORT_PREVIEW_RATE_LIMITED', `This workspace allows ${IMPORT_PREVIEW_RATE_PER_MINUTE} contact import previews per minute. Retry after the window resets.`, undefined, true);
    }
    // Reuse the outer self-reclaiming pre-parse lease from app.ts (or acquire one if invoked directly) and shrink it
    // when handing off to streamImportResponse.
    const csvMeasure = measureText(input.csv);
    if (csvMeasure.utf8 > IMPORT_MAX_BYTES) throw new ApiError(413, 'IMPORT_TOO_LARGE', 'CSV imports are limited to 5 MiB and 50,000 contact rows.');
    const reserveBytes = importPreviewReservationBytes(csvMeasure.utf8);
    const outerLease = c.get('importLease');
    let ownLease: MemoryLease | undefined;
    if (!outerLease) {
      try {
        ownLease = await reserveMemory(reserveBytes, { route: 'import.preview', workspaceId: identity.workspaceId, signal: c.req.raw.signal, idleMs: 15_000, maxMs: 45_000, wsBusyCode: 'IMPORT_CONCURRENCY_LIMIT', busyCode: 'IMPORT_CONCURRENCY_LIMIT' });
      } catch (error) {
        // Only the rate-limit counter ran; no preview was written, so release any Idempotency-Key claim.
        rolledBack(c);
        if (error instanceof DOMException && error.name === 'AbortError') return new Response(null, { status: 499 }) as never;
        if (error instanceof ApiError && (error.status === 429 || error.status === 503)) c.header('Retry-After', '1');
        throw error;
      }
    }
    const lease = outerLease ?? ownLease!;
    let heldBytes = outerLease ? (c.get('importLeaseBytes') ?? reserveBytes) : reserveBytes;
    const ensureLease = (needed: number) => {
      if (needed <= heldBytes) return;
      const target = Math.ceil(needed / MIB) * MIB;
      if (!lease.tryResize(target)) {
        // Runs strictly before the audience_imports transaction; release any Idempotency-Key claim for retry.
        rolledBack(c);
        const busy = new ApiError(503, 'IMPORT_CONCURRENCY_LIMIT', 'The server is busy; retry in a moment.', undefined, true);
        busy.retryAfterSeconds = 1;
        throw busy;
      }
      heldBytes = target;
    };
    let transferred = false;
    try {
      const built = await runInMemoryScope(heldBytes, async () => {
        if (c.req.raw.signal?.aborted) return null;
        const hygiene = await hygieneLists(c.env.db), { rowsJson, errorsJson, heapBytes, risky, domains } = previewImport(input, hygiene, csvMeasure, ensureLease);
        // The domains' DNS verdicts (cached, else looked up for a few seconds; the rest are queued and the resolver flags
        // their contacts once imported). The summary counts them; the commit stores what is known by then.
        for (const [domain, risk] of await domainRisks(c.env, hygiene, domains.keys(), Date.now() + IMPORT_DNS_MS)) {
          const n = domains.get(domain)!;
          risky.byReason[risk] += n.plain + n.role; risky.byReason.role -= n.role; risky.total += n.plain;
        }
        const newId = id('imp');
        const meta = await c.env.db.transaction(async tx => {
          // Transaction-scoped advisory lock (supported by Hyperdrive and PgBouncer transaction pooling) keeps the
          // newest IMPORT_OPEN_PREVIEW_CAP uncommitted previews per workspace even under concurrent previews.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(275818, hashtext(${identity.workspaceId}))`);
          const [row] = await tx.insert(imports).values({ id: newId, ...scopeValues(identity), listId: input.listId, riskSummary: risky, rows: sql`${rowsJson}::jsonb` as unknown as never, errors: sql`${errorsJson}::jsonb` as unknown as never, createdAt: sql`clock_timestamp()` as unknown as string, updatedAt: sql`clock_timestamp()` as unknown as string }).returning(importMetaColumns);
          await tx.execute(sql`DELETE FROM audience_imports WHERE workspace_id = ${identity.workspaceId} AND status = 'preview' AND id <> ${newId}
            AND id IN (SELECT id FROM audience_imports WHERE workspace_id = ${identity.workspaceId} AND status = 'preview' AND id <> ${newId} ORDER BY created_at DESC, id DESC OFFSET ${IMPORT_OPEN_PREVIEW_CAP - 1})`);
          return row!;
        });
        return { meta, rowsJson, errorsJson, heapBytes };
      }, () => lease.touch());
      if (!built) return new Response(null, { status: 499 }) as never;
      transferred = true;
      if (outerLease) c.set('importLeaseTransferred', true);
      return streamImportResponse(c, built.meta, built.rowsJson, built.errorsJson, 201, undefined, lease, built.heapBytes) as never;
    } finally {
      if (!transferred && ownLease) ownLease.release();
    }
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/contact-imports', operationId: 'listContactImports', tags: ['Audience'], security, request: { query: PageQuery }, responses: { 200: response(page(Import.omit({ rows: true, errors: true }))), ...errors } }), async c => {
    const identity = actor(c), query = c.req.valid('query'); const rows = await c.env.db.select(importMetaColumns).from(imports).where(and(scope(imports, identity), query.cursor ? gt(imports.id, query.cursor) : undefined)).orderBy(asc(imports.id)).limit(query.limit + 1); const result = paginate(rows, query.limit); return c.json({ ...result, data: result.data.map(importSummary) }, 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/contact-imports/{id}', operationId: 'getContactImport', tags: ['Audience'], security, description: 'Read one import preview or committed import report. Committed row payloads are retained briefly after commit (rowsRetained is false and rows is [] once scrubbed; imported keeps the count); per-row errors are retained longer (errorsRetained is false once scrubbed).', request: { params: IdParams }, responses: { 200: response(Import), ...errors } }), async c => {
    const identity = actor(c);
    const reserveBytes = IMPORT_GET_RESERVATION_BYTES;
    let lease: MemoryLease;
    try {
      lease = await reserveMemory(reserveBytes, { route: 'import.read', workspaceId: identity.workspaceId, signal: c.req.raw.signal, maxWorkspaceBytes: 32 * 1024 * 1024, wsBusyCode: 'IMPORT_CONCURRENCY_LIMIT', busyCode: 'IMPORT_CONCURRENCY_LIMIT' });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return new Response(null, { status: 499 }) as never;
      if (error instanceof ApiError && (error.status === 429 || error.status === 503)) c.header('Retry-After', '1');
      throw error;
    }
    let transferred = false;
    try {
      const [row] = await runInMemoryScope(reserveBytes, () => c.env.db.select({ ...importMetaColumns, rowsText: sql<string>`${imports.rows}::text`, errorsText: sql<string>`${imports.errors}::text` }).from(imports).where(and(scope(imports, identity), eq(imports.id, c.req.valid('param').id))).limit(1), () => lease.touch());
      if (!row) importNotFound();
      transferred = true;
      return streamImportResponse(c, row, row.rowsText, row.errorsText, 200, undefined, lease) as never;
    } finally {
      if (!transferred) lease.release();
    }
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/contact-imports/{id}/commit', operationId: 'commitContactImport', tags: ['Audience'], security, description: 'Imports every valid row of a previewed import. Without consent, imported contacts keep their consent decision (new contacts have none, so campaigns skip them). With consent, everyone imported who had no decision is marked subscribed with your evidence. A repeated commit changes nothing. One import commits at a time per workspace (503 IMPORT_COMMIT_BUSY if another is running; retryable).', request: { params: IdParams, body: { ...json(ImportCommit), required: false } }, responses: { 200: response(CommittedImport), ...errors } }), async c => {
    const identity = actor(c, 'editContent'), importId = c.req.valid('param').id, consent = c.req.valid('json').consent;
    const reserveBytes = IMPORT_COMMIT_RESERVATION_BYTES;
    let lease: MemoryLease;
    try {
      lease = await reserveMemory(reserveBytes, { route: 'import.commit', workspaceId: identity.workspaceId, signal: c.req.raw.signal });
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return new Response(null, { status: 499 }) as never;
      if (error instanceof ApiError && (error.status === 429 || error.status === 503)) c.header('Retry-After', '1');
      throw error;
    }
    let transferred = false;
    try {
      const result = await runInMemoryScope(reserveBytes, async () => {
        if (c.req.raw.signal?.aborted) return null;
        return c.env.db.transaction(async tx => {
          // One commit at a time per workspace (transaction-scoped try-lock: supported by Hyperdrive and PgBouncer
          // transaction mode, released automatically at COMMIT/ROLLBACK), matching AUDIENCE_CAPTURE_BUSY.
          if (!(await tx.execute(sql`SELECT 1 WHERE pg_try_advisory_xact_lock(275817, hashtext(${identity.workspaceId}))`)).rowCount)
            throw new ApiError(503, 'IMPORT_COMMIT_BUSY', 'Another contact import is committing in this workspace; retry when it finishes.', undefined, true);
          const [job] = await tx.select({ ...importMetaColumns, rowCount: sql<number>`jsonb_array_length(${imports.rows})::int` }).from(imports).where(and(scope(imports, identity), eq(imports.id, importId))).limit(1).for('update');
          if (!job) importNotFound();
          if (job.listId) actor(c, 'manage');
          if (job.status === 'committed') {
            const [full] = await tx.select({ rowsText: sql<string>`${imports.rows}::text`, errorsText: sql<string>`${imports.errors}::text` }).from(imports).where(and(scope(imports, identity), eq(imports.id, importId))).limit(1);
            return { meta: job, rowsText: full!.rowsText, errorsText: full!.errorsText, subscribed: 0 };
          }
          // A share lock keeps the list from being changed or deleted mid-commit.
          if (job.listId) { const [list] = await tx.select({ id: lists.id }).from(lists).where(and(scope(lists, identity), eq(lists.id, job.listId))).limit(1).for('share'); if (!list) notFound('List'); }
          // Domain verdicts count only while the checks are on (NIGHTMAIL_HYGIENE_DNS), as everywhere else.
          const now = new Date().toISOString(), dnsOn = !!c.env.config.hygieneDnsUrl;
          let subscribed = 0;
          let sampleContactIds: string[] = [];
          let riskSummary = riskyFrom(null);
          if (job.rowCount > 0) {
            // Statement 1: upsert contacts with time-ordered UUIDv7 IDs (row_id('con') format), check merged property
            // limits (<= 50) in SQL, and — when consent is attested — insert brand-new contacts directly as 'subscribed'
            // (xmax = 0) with their consent audit and folded operation.publishBatch jobs. Kept separate from
            // audience_list_members inserts (Statement 3) so statement triggers on audience_contacts (e.g. restoring a
            // deleted contact) and audience_list_members never fire in the same statement and double-count.
            const initialConsent = consent ? 'subscribed' : 'unknown';
            const tsHex = Date.now().toString(16).padStart(12, '0');
            const { rows: [step1] } = await tx.execute<{ bad_row: number | null; inserted_subscribed: number; jobs_enqueued: number; existing_unknown_ids: string[] | null; contact_ids: string[] | null; sample_ids: string[] | null; risky: Record<string, number> | null }>(sql`
              WITH incoming AS (
                SELECT (r->>'row')::int AS row_num, r->>'email' AS email, nullif(r->>'name', '') AS name, coalesce(r->'properties', '{}'::jsonb) AS properties, r->>'risk' AS risk,
                  m.verdict AS domain_verdict
                FROM audience_imports i CROSS JOIN LATERAL jsonb_array_elements(i.rows) r
                  LEFT JOIN hygiene_mail_domains m ON m.domain = split_part(r->>'email', '@', 2)
                WHERE i.workspace_id = ${identity.workspaceId} AND i.id = ${importId}
              ), upserted AS (
                -- A new contact gets the risk its preview found, its domain's verdict as checked by now (a domain that can't
                -- receive mail outranks a role name), else dead when the address bounced elsewhere; an existing contact keeps
                -- its own (and its owner's allowance), unless it was deleted and comes back new.
                INSERT INTO audience_contacts AS c (id, workspace_id, email, name, properties, marketing_consent, risk)
                SELECT 'con_' || ${tsHex}::text || '7' || substr(replace(gen_random_uuid()::text, '-', ''), 14), ${identity.workspaceId}, email, name, properties, ${initialConsent},
                  CASE WHEN risk IS NOT NULL AND risk <> 'role' THEN risk WHEN ${dnsOn} AND domain_verdict = 'no_mail' THEN 'no_mail_domain'
                    WHEN risk = 'role' THEN risk
                    WHEN ${bouncedElsewhere(sql`incoming.email`, sql`${identity.workspaceId}::text`)} THEN 'dead' END
                FROM incoming ORDER BY email
                ON CONFLICT ON CONSTRAINT audience_contacts_email_scope DO UPDATE SET name = coalesce(excluded.name, c.name), properties = c.properties || excluded.properties, deleted_at = NULL, updated_at = ${now},
                  risk = CASE WHEN c.deleted_at IS NULL THEN c.risk ELSE excluded.risk END, risk_allowed = c.risk_allowed AND c.deleted_at IS NULL
                RETURNING c.id, c.email, c.properties, (xmax = 0) AS inserted, c.marketing_consent, c.risk, c.risk_allowed
              ), bad AS (
                SELECT inc.row_num FROM upserted u JOIN incoming inc ON inc.email = u.email
                WHERE (NOT u.inserted AND (SELECT count(*) FROM jsonb_object_keys(u.properties)) > ${CONTACT_PROPERTIES_MAX_KEYS})
                  OR octet_length(u.properties::text) > ${CONTACT_PROPERTIES_DB_MAX_BYTES}
                ORDER BY inc.row_num LIMIT 1
              )${consent ? sql`, audited AS (
                INSERT INTO audience_consent_audit (id, workspace_id, contact_id, email, status, source, policy_version, evidence, actor_key_id, import_id, occurred_at)
                SELECT 'cns_' || ${tsHex}::text || '7' || substr(replace(gen_random_uuid()::text, '-', ''), 14), ${identity.workspaceId}, id, email, 'subscribed', 'import', ${consent.policyVersion ?? null}, ${consent.evidence}, ${identity.keyId}, ${job.id}, ${now}
                FROM upserted WHERE inserted
                RETURNING id, contact_id
              ), numbered AS (
                SELECT id, contact_id, ((row_number() OVER () - 1) / 100) AS grp FROM audited
              ), batched AS (
                SELECT grp,
                  jsonb_build_object('events', jsonb_agg(jsonb_build_object(
                    'id', id, 'type', 'contact.subscription_changed', 'createdAt', ${now}::text, 'workspaceId', ${identity.workspaceId}::text, 'region', NULL,
                    'data', jsonb_build_object('contactId', contact_id, 'status', 'subscribed', 'source', 'import')
                  ))) AS payload
                FROM (SELECT grp, id, contact_id FROM numbered ORDER BY grp) s GROUP BY grp
              ), enqueued AS (
                INSERT INTO jobs (id, workspace_id, type, payload)
                SELECT 'job_' || ${tsHex}::text || '7' || substr(replace(gen_random_uuid()::text, '-', ''), 14), ${identity.workspaceId}, 'operation.publishBatch', payload FROM batched
                RETURNING 1
              )` : sql``}
              SELECT (SELECT row_num FROM bad) AS bad_row,
                ${consent ? sql`(SELECT count(*)::int FROM audited)` : sql`0`} AS inserted_subscribed,
                ${consent ? sql`(SELECT count(*)::int FROM enqueued)` : sql`0`} AS jobs_enqueued,
                ${consent ? sql`ARRAY(SELECT id FROM upserted WHERE NOT inserted AND marketing_consent = 'unknown' ORDER BY id)` : sql`NULL::text[]`} AS existing_unknown_ids,
                ${job.listId ? sql`ARRAY(SELECT id FROM upserted)` : sql`NULL::text[]`} AS contact_ids,
                ARRAY(SELECT id FROM upserted ORDER BY hashtextextended(id, 0) LIMIT ${IMPORT_SAMPLE_CONTACT_IDS}) AS sample_ids,
                (SELECT jsonb_object_agg(risk, n) FROM (SELECT risk, count(*)::int AS n FROM upserted WHERE risk IS NOT NULL AND NOT risk_allowed GROUP BY risk) r) AS risky`);
            if (step1?.bad_row != null) throw new ApiError(422, 'IMPORT_PROPERTIES_INVALID', `Row ${step1.bad_row}: merged contact properties exceed the supported limits. No rows were imported.`, `rows.${step1.bad_row}.properties`);
            sampleContactIds = step1?.sample_ids ?? [];
            riskSummary = riskyFrom(step1?.risky ?? null);
            subscribed += step1?.inserted_subscribed ?? 0;
            noteEnqueued(step1?.jobs_enqueued ?? 0);
            // Statement 2 (only when re-imported existing contacts had marketing_consent = 'unknown'): upgrade them
            // by primary key, write consent audit, and fold publishBatch jobs into one insert.
            if (consent && step1?.existing_unknown_ids?.length) {
              const { rows: [step2] } = await tx.execute<{ subscribed: number; jobs_enqueued: number }>(sql`
                WITH changed AS (
                  UPDATE audience_contacts c SET marketing_consent = 'subscribed', updated_at = ${now}
                  WHERE c.workspace_id = ${identity.workspaceId} AND c.id = ANY(${sql.param(step1.existing_unknown_ids)}::text[]) AND c.marketing_consent = 'unknown'
                  RETURNING c.id, c.email
                ), audited AS (
                  INSERT INTO audience_consent_audit (id, workspace_id, contact_id, email, status, source, policy_version, evidence, actor_key_id, import_id, occurred_at)
                  SELECT 'cns_' || ${tsHex}::text || '7' || substr(replace(gen_random_uuid()::text, '-', ''), 14), ${identity.workspaceId}, id, email, 'subscribed', 'import', ${consent.policyVersion ?? null}, ${consent.evidence}, ${identity.keyId}, ${job.id}, ${now} FROM changed
                  RETURNING id, contact_id
                ), numbered AS (
                  SELECT id, contact_id, ((row_number() OVER () - 1) / 100) AS grp FROM audited
                ), batched AS (
                  SELECT grp,
                    jsonb_build_object('events', jsonb_agg(jsonb_build_object(
                      'id', id, 'type', 'contact.subscription_changed', 'createdAt', ${now}::text, 'workspaceId', ${identity.workspaceId}::text, 'region', NULL,
                      'data', jsonb_build_object('contactId', contact_id, 'status', 'subscribed', 'source', 'import')
                    ))) AS payload
                  FROM (SELECT grp, id, contact_id FROM numbered ORDER BY grp) s GROUP BY grp
                ), enqueued AS (
                  INSERT INTO jobs (id, workspace_id, type, payload)
                  SELECT 'job_' || ${tsHex}::text || '7' || substr(replace(gen_random_uuid()::text, '-', ''), 14), ${identity.workspaceId}, 'operation.publishBatch', payload FROM batched
                  RETURNING 1
                )
                SELECT (SELECT count(*)::int FROM audited) AS subscribed, (SELECT count(*)::int FROM enqueued) AS jobs_enqueued`);
              subscribed += step2?.subscribed ?? 0;
              noteEnqueued(step2?.jobs_enqueued ?? 0);
            }
            // Statement 3: add list memberships from Statement 1's sorted contact IDs once every contact is in its
            // final state (avoids re-scanning audience_contacts and keeps audience_members_added in its own statement
            // so statement triggers on audience_contacts and audience_list_members compose without double-counting).
            if (job.listId && step1?.contact_ids?.length) {
              await tx.execute(sql`
                INSERT INTO audience_list_members (workspace_id, list_id, contact_id)
                SELECT ${identity.workspaceId}, ${job.listId}::text, cid
                FROM unnest(${sql.param(step1.contact_ids)}::text[]) AS cid
                ON CONFLICT DO NOTHING`);
            }
          }
          const [updated] = await tx.update(imports).set({ status: 'committed', imported: job.rowCount, sampleContactIds, riskSummary, consentLinkedAt: now, updatedAt: now }).where(and(scope(imports, identity), eq(imports.id, job.id))).returning({ ...importMetaColumns, rowsText: sql<string>`${imports.rows}::text`, errorsText: sql<string>`${imports.errors}::text` });
          return { meta: updated!, rowsText: updated!.rowsText, errorsText: updated!.errorsText, subscribed };
        });
      });
      if (!result) return new Response(null, { status: 499 }) as never;
      transferred = true;
      return streamImportResponse(c, result.meta, result.rowsText, result.errorsText, 200, result.subscribed, lease) as never;
    } catch (error) {
      if (isContactSizeCheckViolation(error)) throw new ApiError(422, 'IMPORT_PROPERTIES_INVALID', 'Merged contact properties exceed the 50-property or 16 KiB JSON limit. No rows were imported.', 'rows');
      if (statementTimedOut(error)) throw new ApiError(503, 'IMPORT_COMMIT_TIMEOUT', 'The contact import commit ran out of time and nothing was imported. Retry the commit.', undefined, true);
      throw error;
    } finally {
      if (!transferred) lease.release();
    }
  });
}
