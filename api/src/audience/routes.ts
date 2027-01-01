import { createRoute, z } from '@hono/zod-openapi';
import { and, eq, isNotNull, isNull, notInArray, sql, gt, asc } from 'drizzle-orm';
import type { Actor, App, DbExecutor, Runtime } from '../core/types.js';
import { actor } from '../core/access.js';
import { errors, ApiError, databaseCodeOf, notFound } from '../core/errors.js';
import { security, readLimitNote, response, page, budgetedRead, readLimit, json, rowId, IdParams, PageQuery, id, isoTime } from '../core/http.js';
import { productName } from '../brand.js';
import { contacts, listMembers, lists, consentAudit, segments } from '../db/audience.js';
import { contactTopicStates, recordTopicChoices } from './topics.js';
import { buildBoundedPageJson } from '../core/read-bounds.js';
import { bouncedElsewhere, classifyAddress, combinedRisk, domainOf, domainRisks, hygieneLists, riskFor, type Risk } from './hygiene/lists.js';
import { AUDIENCE_READ_SECONDS, CONTACT_PROPERTIES_DB_MAX_BYTES, CONTACT_PROPERTIES_MAX_KEYS, ContactBatchInput, ContactBatchResult, ContactQuery, ContactRead, withAudienceReadMemory, findList, CONTACT_LIST_IDS_PAGE_MAX, AUDIENCE_READ_MAX_BYTES, ContactInput, CreateContactInput, Contact, scopeValues, lockLists, isContactSizeCheckViolation, contactBody, ContactDetail, findContact, CONTACT_LIST_IDS_SINGLE_MAX, ContactPatch, scope, Deleted, ConsentInput, Audit, paginate, ListQuery, ListRead, listColumns, ListInput, List, SearchQuery, Segment, SegmentInput, findSegment, Counts } from './schemas.js';
import { boundedContactPage, readContacts, recordConsent, searchText, readLists, lockContacts } from './consent.js';
import { PREVIEW_READ_SECONDS, previewSegmentCounts } from './segments.js';
import { registerAudienceImports } from './imports.js';
import { noteEnqueued } from '../core/jobs.js';
import { eraseContactFlowData } from '../flows/erase.js';
import { readControl } from '../operator/overrides.js';

const defaultConsentSource = (identity: Actor) => identity.credential === 'dashboard' ? 'dashboard' : identity.credential === 'mcp' ? 'mcp' : identity.credential === 'agentToken' ? 'agent-token' : 'api';

type BatchContactRow = {
  id: string; workspace_id: string; email: string; name: string | null;
  properties: Record<string, string | number | boolean | null>;
  marketing_consent: 'unknown' | 'subscribed' | 'unsubscribed';
  suppressed: boolean; suppression_reason: string | null;
  risk: string | null; risk_allowed: boolean;
  last_open_at: string | null; last_click_at: string | null;
  observed_since: string | null; open_observed_since: string | null; click_observed_since: string | null;
  deleted_at: string | null; created_at: string; updated_at: string; inserted: boolean;
};

async function upsertContactsBatch(runtime: Runtime, identity: Actor, items: z.infer<typeof ContactInput>[]) {
  const byEmail = new Map<string, { item: z.infer<typeof ContactInput>; order: number }>();
  items.forEach((item, order) => byEmail.set(item.email, { item, order }));
  const unique = [...byEmail.values()].sort((a, b) => a.item.email < b.item.email ? -1 : a.item.email > b.item.email ? 1 : 0);
  const allListIds = [...new Set(unique.flatMap(u => u.item.listIds ?? []))].sort();
  const hygiene = await hygieneLists(runtime.db);
  const classified = unique.map(u => ({ ...u, own: classifyAddress(u.item.email, hygiene), domain: domainOf(u.item.email) }));
  const dnsDomains = classified.filter(c => !c.own || c.own.risk === 'role').map(c => c.domain);
  const domainMap = dnsDomains.length ? await domainRisks(runtime, hygiene, dnsDomains, 0) : new Map();
  const payload = classified.map(({ item, own, domain }) => ({
    id: rowId('con'),
    email: item.email,
    name: item.name ?? null,
    properties: item.properties,
    risk: combinedRisk(own, own && own.risk !== 'role' ? undefined : domainMap.get(domain)),
  }));
  const now = new Date().toISOString();
  try {
    const upserted = await runtime.db.transaction(async tx => {
      // Strict lock order: lists (FOR SHARE, asc id) -> contacts (asc email) -> listMembers (separate statement so triggers never double-count).
      if (allListIds.length) await lockLists(tx, identity, allListIds);
      const { rows } = await tx.execute<BatchContactRow & { bad: boolean }>(sql`
        WITH incoming AS (
          SELECT r.id, r.email, r.name, r.properties, r.risk
          FROM jsonb_to_recordset(${JSON.stringify(payload)}::jsonb) AS r(id text, email text, name text, properties jsonb, risk text)
          ORDER BY r.email
        ), upserted AS (
          INSERT INTO audience_contacts AS c (id, workspace_id, email, name, properties, risk)
          SELECT i.id, ${identity.workspaceId}, i.email, i.name, i.properties,
            CASE WHEN i.risk IS NOT NULL THEN i.risk WHEN ${bouncedElsewhere(sql`i.email`, sql`${identity.workspaceId}::text`)} THEN 'dead' END
          FROM incoming i
          ON CONFLICT ON CONSTRAINT audience_contacts_email_scope DO UPDATE SET
            name = CASE WHEN c.deleted_at IS NULL THEN coalesce(excluded.name, c.name) ELSE excluded.name END,
            properties = CASE WHEN c.deleted_at IS NULL THEN c.properties || excluded.properties ELSE excluded.properties END,
            deleted_at = NULL,
            updated_at = ${now},
            risk = CASE WHEN c.deleted_at IS NULL THEN c.risk ELSE excluded.risk END,
            risk_allowed = c.risk_allowed AND c.deleted_at IS NULL
          RETURNING c.id, c.workspace_id, c.email, c.name, c.properties, c.marketing_consent, c.suppressed, c.suppression_reason,
            c.risk, c.risk_allowed, c.last_open_at::text AS last_open_at, c.last_click_at::text AS last_click_at,
            c.observed_since::text AS observed_since, c.open_observed_since::text AS open_observed_since, c.click_observed_since::text AS click_observed_since,
            c.deleted_at::text AS deleted_at, c.created_at::text AS created_at, c.updated_at::text AS updated_at, (xmax = 0) AS inserted
        )
        SELECT u.*,
          ((NOT u.inserted AND (SELECT count(*) FROM jsonb_object_keys(u.properties)) > ${CONTACT_PROPERTIES_MAX_KEYS})
            OR octet_length(u.properties::text) > ${CONTACT_PROPERTIES_DB_MAX_BYTES}) AS bad
        FROM upserted u`);
      if (rows.some(r => r.bad)) {
        throw new ApiError(422, 'VALIDATION_FAILED', 'Merged contact properties must have at most 50 keys and total at most 16 KiB of JSON.', 'contacts');
      }
      // Apply optional consent decisions in their own statement before listMembers so migration 405's statement
      // triggers count each contact once in its final state. Prior opt-outs stay unsubscribed unless the entry
      // explicitly sets confirmResubscribe: true, and suppression is never modified.
      const defaultSource = defaultConsentSource(identity);
      const decisions: Array<{ contact_id: string; status: 'subscribed' | 'unsubscribed'; source: string; policy_version: string | null; evidence: string | null; occurred_at: string; confirm_resubscribe: boolean; existing: boolean }> = [];
      for (const row of rows) {
        const consent = byEmail.get(row.email)?.item.consent;
        if (!consent) continue;
        const repeatUnsub = row.marketing_consent === 'unsubscribed' && consent.status === 'unsubscribed';
        if (row.marketing_consent === consent.status && !repeatUnsub) continue;
        if (row.marketing_consent === 'unsubscribed' && consent.status === 'subscribed' && !consent.confirmResubscribe) continue;
        decisions.push({
          contact_id: row.id,
          status: consent.status,
          source: consent.source ?? defaultSource,
          policy_version: consent.policyVersion ?? null,
          evidence: consent.evidence ?? null,
          occurred_at: consent.occurredAt ?? now,
          confirm_resubscribe: consent.confirmResubscribe,
          existing: !row.inserted,
        });
      }
      if (decisions.length) {
        const resubChecks = decisions.filter(d => d.existing && d.status === 'subscribed').map(d => ({ contact_id: d.contact_id, occurred_at: d.occurred_at }));
        if (resubChecks.length) {
          const { rows: stale } = await tx.execute(sql`
            SELECT 1
            FROM jsonb_to_recordset(${JSON.stringify(resubChecks)}::jsonb) AS d(contact_id text, occurred_at text)
            CROSS JOIN LATERAL (
              SELECT a.occurred_at FROM audience_consent_audit a
              WHERE a.workspace_id = ${identity.workspaceId} AND a.contact_id = d.contact_id AND a.topic_id IS NULL
              ORDER BY a.occurred_at DESC LIMIT 1
            ) latest
            WHERE d.occurred_at::timestamptz <= latest.occurred_at
            LIMIT 1`);
          if (stale.length) throw new ApiError(409, 'STALE_CONSENT', 'Renewed consent must be newer than the prior consent decision.');
        }
        const tsHex = Date.now().toString(16).padStart(12, '0');
        const { rows: [applied] } = await tx.execute<{ changed: Array<{ id: string; status: 'subscribed' | 'unsubscribed'; updated_at: string }>; jobs_enqueued: number }>(sql`
          WITH decisions AS (
            SELECT d.contact_id, d.status, d.source, d.policy_version, d.evidence, d.occurred_at::timestamptz AS occurred_at, d.confirm_resubscribe
            FROM jsonb_to_recordset(${JSON.stringify(decisions)}::jsonb)
              AS d(contact_id text, status text, source text, policy_version text, evidence text, occurred_at text, confirm_resubscribe boolean)
            ORDER BY d.contact_id
          ), changed AS (
            UPDATE audience_contacts c SET marketing_consent = d.status, updated_at = ${now}
            FROM decisions d
            WHERE c.workspace_id = ${identity.workspaceId} AND c.id = d.contact_id
              AND c.marketing_consent <> d.status
              AND (c.marketing_consent <> 'unsubscribed' OR d.status <> 'subscribed' OR d.confirm_resubscribe)
            RETURNING c.id, c.email, c.marketing_consent, c.updated_at::text AS updated_at, d.source, d.policy_version, d.evidence, d.occurred_at
          ), repeat_unsub AS (
            -- Repeated opt-outs with a newer occurredAt advance the latest decision timestamp for STALE_CONSENT
            -- without emitting contact.subscription_changed (only actual transitions in changed are published).
            SELECT c.id, c.email, 'unsubscribed'::text AS marketing_consent, d.source, d.policy_version, d.evidence, d.occurred_at
            FROM decisions d
            JOIN audience_contacts c ON c.workspace_id = ${identity.workspaceId} AND c.id = d.contact_id
            WHERE d.status = 'unsubscribed' AND c.marketing_consent = 'unsubscribed'
              AND NOT EXISTS (
                SELECT 1 FROM audience_consent_audit a
                WHERE a.workspace_id = ${identity.workspaceId} AND a.contact_id = c.id AND a.topic_id IS NULL
                  AND a.occurred_at >= d.occurred_at
              )
          ), repeat_audited AS (
            INSERT INTO audience_consent_audit (id, workspace_id, contact_id, email, status, source, policy_version, evidence, actor_key_id, occurred_at)
            SELECT 'cns_' || ${tsHex}::text || '7' || substr(replace(gen_random_uuid()::text, '-', ''), 14),
              ${identity.workspaceId}, id, email, marketing_consent, source, policy_version, evidence, ${identity.keyId}, occurred_at
            FROM repeat_unsub
          ), audited AS (
            INSERT INTO audience_consent_audit (id, workspace_id, contact_id, email, status, source, policy_version, evidence, actor_key_id, occurred_at)
            SELECT 'cns_' || ${tsHex}::text || '7' || substr(replace(gen_random_uuid()::text, '-', ''), 14),
              ${identity.workspaceId}, id, email, marketing_consent, source, policy_version, evidence, ${identity.keyId}, occurred_at
            FROM changed
            RETURNING id, contact_id, status, source
          ), numbered AS (
            SELECT id, contact_id, status, source, ((row_number() OVER () - 1) / 100) AS grp FROM audited
          ), batched AS (
            SELECT grp,
              jsonb_build_object('events', jsonb_agg(jsonb_build_object(
                'id', id, 'type', 'contact.subscription_changed', 'createdAt', ${now}::text, 'workspaceId', ${identity.workspaceId}::text, 'region', NULL,
                'data', jsonb_build_object('contactId', contact_id, 'status', status, 'source', source)
              ))) AS payload
            FROM (SELECT grp, id, contact_id, status, source FROM numbered ORDER BY grp) s GROUP BY grp
          ), enqueued AS (
            INSERT INTO jobs (id, workspace_id, type, payload)
            SELECT 'job_' || ${tsHex}::text || '7' || substr(replace(gen_random_uuid()::text, '-', ''), 14),
              ${identity.workspaceId}, 'operation.publishBatch', payload
            FROM batched
            RETURNING 1
          )
          SELECT (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'status', marketing_consent, 'updated_at', updated_at)), '[]'::jsonb) FROM changed) AS changed,
            (SELECT count(*)::int FROM enqueued) AS jobs_enqueued`);
        noteEnqueued(applied?.jobs_enqueued ?? 0);
        if (applied?.changed?.length) {
          const byId = new Map(applied.changed.map(item => [item.id, item]));
          for (const row of rows) {
            const next = byId.get(row.id);
            if (next) { row.marketing_consent = next.status; row.updated_at = next.updated_at; }
          }
        }
      }
      if (allListIds.length && rows.length) {
        const idByEmail = new Map(rows.map(r => [r.email, r.id]));
        const memberListIds: string[] = [], memberContactIds: string[] = [];
        for (const { item } of unique) {
          const contactId = idByEmail.get(item.email);
          if (!contactId || !item.listIds?.length) continue;
          for (const listId of new Set(item.listIds)) { memberListIds.push(listId); memberContactIds.push(contactId); }
        }
        if (memberListIds.length) {
          await tx.execute(sql`INSERT INTO audience_list_members (workspace_id, list_id, contact_id)
            SELECT ${identity.workspaceId}, m.list_id, m.contact_id
            FROM unnest(${sql.param(memberListIds)}::text[], ${sql.param(memberContactIds)}::text[]) AS m(list_id, contact_id)
            ORDER BY m.list_id, m.contact_id
            ON CONFLICT (workspace_id, list_id, contact_id) DO NOTHING`);
        }
      }
      return rows;
    });
    let created = 0, updated = 0;
    const data = upserted
      .sort((a, b) => byEmail.get(a.email)!.order - byEmail.get(b.email)!.order)
      .map(row => {
        if (row.inserted) created++; else updated++;
        return contactBody({
          id: row.id, workspaceId: row.workspace_id, email: row.email, name: row.name, properties: row.properties,
          marketingConsent: row.marketing_consent, suppressed: row.suppressed, suppressionReason: row.suppression_reason,
          risk: row.risk, riskAllowed: row.risk_allowed,
          lastOpenAt: isoTime(row.last_open_at), lastClickAt: isoTime(row.last_click_at),
          observedSince: isoTime(row.observed_since), openObservedSince: isoTime(row.open_observed_since),
          clickObservedSince: isoTime(row.click_observed_since), deletedAt: isoTime(row.deleted_at),
          createdAt: isoTime(row.created_at)!, updatedAt: isoTime(row.updated_at)!,
        });
      });
    return { data, created, updated, skipped: unique.length - upserted.length };
  } catch (err) {
    if (isContactSizeCheckViolation(err)) throw new ApiError(422, 'VALIDATION_FAILED', 'Contact properties must total at most 16 KiB of JSON.', 'contacts');
    throw err;
  }
}

export function registerAudience(app: App) {
  app.openapi(createRoute({ method: 'get', path: '/v1/contacts', operationId: 'listContacts', tags: ['Audience'], security, description: `Active contacts with current list IDs. A search that is one complete email address returns that contact (exact, any case). Any other search is a case-insensitive literal substring of the email or name. Consent and suppression filters are independent. Pages are also bounded by response size and may return fewer than limit contacts; follow nextCursor while non-null. ${readLimitNote(AUDIENCE_READ_SECONDS)}`, request: { query: ContactQuery }, responses: { 200: response(page(ContactRead)), ...errors } }), async c => {
    const identity = actor(c), query = c.req.valid('query');
    return await withAudienceReadMemory(c, async () => {
      const { items, hasMore } = await budgetedRead(c.env.db, async tx => {
        if (query.listId) await findList(tx, identity, query.listId);
        const { rows, hasMore: more } = await boundedContactPage(tx, identity, query);
        return { items: await readContacts(tx, identity, rows, CONTACT_LIST_IDS_PAGE_MAX), hasMore: more };
      }, readLimit(AUDIENCE_READ_SECONDS));
      const { json: body } = buildBoundedPageJson(items, hasMore, AUDIENCE_READ_MAX_BYTES);
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json; charset=UTF-8' } });
    }) as never;
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/contacts', operationId: 'createContact', tags: ['Audience'], security, description: 'Create a contact, or restore a soft-deleted contact with the same email while preserving its existing marketing consent, suppression, and consent/topic history. Pass restoreDeleted: false to leave a soft-deleted contact untouched and return 409 CONTACT_DELETED instead. Active duplicates return 409 CONTACT_EXISTS. Optional consent records an initial decision (evidence required when subscribed; never overrides a prior unsubscribe without confirmResubscribe: true, and never lifts suppression).', request: { body: json(CreateContactInput) }, responses: { 201: response(Contact), ...errors } }), async c => {
    const identity = actor(c, 'editContent'), { listIds, consent, restoreDeleted, ...input } = c.req.valid('json');
    const desiredLists = listIds ? [...new Set(listIds)].sort() : [];
    if (desiredLists.length) actor(c, 'manage');
    const risk = await riskFor(c.env, input.email, identity.workspaceId) as unknown as Risk;
    const now = new Date().toISOString();
    let contact: typeof contacts.$inferSelect | undefined;
    try {
      // Single round trip: restore a soft-deleted row (when restoreDeleted is true) with the new profile while
      // leaving marketing_consent, suppressed, suppression_reason, suppressed_at, and consent/topic history untouched.
      // When nothing is written, read the conflicting row's deleted_at to distinguish CONTACT_DELETED from CONTACT_EXISTS.
      const createRow = async (db: DbExecutor): Promise<typeof contacts.$inferSelect> => {
        const { rows: [row] } = await db.execute<typeof contacts.$inferSelect & { _created: boolean }>(sql`
          WITH ins AS (
            INSERT INTO audience_contacts (id, workspace_id, email, name, properties, risk)
            VALUES (${rowId('con')}, ${identity.workspaceId}, ${input.email}, ${input.name ?? null}, ${JSON.stringify(input.properties)}::jsonb, ${risk ?? null})
            ON CONFLICT (workspace_id, email) DO UPDATE
              SET name = excluded.name, properties = excluded.properties, deleted_at = NULL, updated_at = ${now}::timestamptz, risk = excluded.risk, risk_allowed = false
              WHERE ${restoreDeleted}::boolean AND audience_contacts.deleted_at IS NOT NULL
            RETURNING *
          )
          SELECT true AS _created, id, workspace_id AS "workspaceId", email, name, properties,
            marketing_consent AS "marketingConsent", suppressed, suppression_reason AS "suppressionReason",
            last_open_at::text AS "lastOpenAt", last_click_at::text AS "lastClickAt",
            observed_since::text AS "observedSince", open_observed_since::text AS "openObservedSince",
            click_observed_since::text AS "clickObservedSince", deleted_at::text AS "deletedAt",
            created_at::text AS "createdAt", updated_at::text AS "updatedAt", risk, risk_allowed AS "riskAllowed"
          FROM ins
          UNION ALL
          SELECT false AS _created, id, workspace_id AS "workspaceId", email, name, properties,
            marketing_consent AS "marketingConsent", suppressed, suppression_reason AS "suppressionReason",
            last_open_at::text AS "lastOpenAt", last_click_at::text AS "lastClickAt",
            observed_since::text AS "observedSince", open_observed_since::text AS "openObservedSince",
            click_observed_since::text AS "clickObservedSince", deleted_at::text AS "deletedAt",
            created_at::text AS "createdAt", updated_at::text AS "updatedAt", risk, risk_allowed AS "riskAllowed"
          FROM audience_contacts
          WHERE NOT EXISTS (SELECT 1 FROM ins) AND workspace_id = ${identity.workspaceId} AND email = ${input.email}
          LIMIT 1`);
        if (row?._created) { const { _created: _, ...created } = row; return created; }
        if (!restoreDeleted && row?.deletedAt) throw new ApiError(409, 'CONTACT_DELETED', 'This address belongs to a deleted contact. Omit restoreDeleted or set it to true to restore it.', 'email');
        throw new ApiError(409, 'CONTACT_EXISTS', 'This address already has a contact in this workspace.');
      };
      contact = desiredLists.length || consent
        ? await c.env.db.transaction(async tx => {
            if (desiredLists.length) await lockLists(tx, identity, desiredLists);
            let created = await createRow(tx);
            if (consent) {
              const occurredAt = consent.occurredAt ?? now;
              const source = consent.source ?? defaultConsentSource(identity);
              if (created.marketingConsent === 'unsubscribed' && consent.status === 'subscribed' && !consent.confirmResubscribe) {
                throw new ApiError(409, 'RESUBSCRIBE_CONFIRMATION_REQUIRED', 'Explicitly confirm renewed verifiable consent to replace a prior opt-out.', 'consent.confirmResubscribe');
              }
              // Record a repeated opt-out when its occurredAt is newer than the latest decision so an older
              // confirmResubscribe opt-in cannot slip past STALE_CONSENT (recordConsent emits no event on same status).
              const repeatUnsub = created.marketingConsent === 'unsubscribed' && consent.status === 'unsubscribed';
              if (created.marketingConsent !== consent.status || repeatUnsub) {
                const [latest] = consent.status === 'subscribed' || repeatUnsub
                  ? await tx.select({ newer: sql<boolean>`${occurredAt}::timestamptz > ${consentAudit.occurredAt}` }).from(consentAudit).where(and(scope(consentAudit, identity), eq(consentAudit.contactId, created.id), isNull(consentAudit.topicId))).orderBy(sql`${consentAudit.occurredAt} DESC`).limit(1)
                  : [];
                const isNewer = !latest || latest.newer;
                if (consent.status === 'subscribed' && !isNewer) throw new ApiError(409, 'STALE_CONSENT', 'Renewed consent must be newer than the prior consent decision.');
                if (!repeatUnsub || isNewer) {
                  created = await recordConsent(tx, identity, created, { status: consent.status, source, policyVersion: consent.policyVersion, evidence: consent.evidence, occurredAt, actorKeyId: identity.keyId }, now);
                }
              }
            }
            if (desiredLists.length) await tx.insert(listMembers).values(desiredLists.map(listId => ({ ...scopeValues(identity), listId, contactId: created.id }))).onConflictDoNothing();
            return created;
          })
        : await createRow(c.env.db);
    } catch (err) {
      if (isContactSizeCheckViolation(err)) throw new ApiError(422, 'VALIDATION_FAILED', 'Contact properties must total at most 16 KiB of JSON.', 'properties');
      throw err;
    }
    return c.json(contactBody(contact), 201);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/contacts/batch', operationId: 'upsertContacts', tags: ['Audience'], security, summary: 'Upsert contacts in a batch', description: 'Create, update, or restore up to 1,000 contacts by email in one request. Active contacts merge properties (at most 50 keys and 16 KiB total) and keep risk; soft-deleted contacts are restored with the new profile while preserving consent, suppression, and topic opt-outs. Optional per-contact consent records decisions (evidence required to subscribe; prior opt-outs stay unsubscribed without confirmResubscribe: true; suppression is never lifted). listIds require manage permission.', request: { body: json(ContactBatchInput) }, responses: { 200: response(ContactBatchResult), ...errors } }), async c => {
    const identity = actor(c, 'editContent'), { contacts: items } = c.req.valid('json');
    if (items.some(item => item.listIds?.length)) actor(c, 'manage');
    return c.json(await upsertContactsBatch(c.env, identity, items), 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/contacts/{id}', operationId: 'getContact', tags: ['Audience'], security, request: { params: IdParams }, responses: { 200: response(ContactDetail), ...errors } }), async c => {
    const identity = actor(c), row = await findContact(c.env.db, identity, c.req.valid('param').id);
    const [[contact], states] = await Promise.all([readContacts(c.env.db, identity, [row], CONTACT_LIST_IDS_SINGLE_MAX), contactTopicStates(c.env.db, identity.workspaceId, row.id)]);
    return c.json({ ...contact!, topics: states.map(({ description: _, ...topic }) => topic) }, 200);
  });
  app.openapi(createRoute({ method: 'patch', path: '/v1/contacts/{id}', operationId: 'updateContact', tags: ['Audience'], security, request: { params: IdParams, body: json(ContactPatch) }, responses: { 200: response(Contact), ...errors } }), async c => {
    const identity = actor(c, 'editContent'), contactId = c.req.valid('param').id, { listIds, ...input } = c.req.valid('json'), found = await findContact(c.env.db, identity, contactId);
    // Sending to a risky address anyway is an owner's or admin's call (manage), not every member's who edits contacts.
    if (input.riskAllowed !== undefined) actor(c, 'manage');
    if (input.riskAllowed !== undefined && !found.risk) throw new ApiError(409, 'CONTACT_NOT_RISKY', 'This contact is not flagged as risky, so there is nothing to allow.', 'riskAllowed');
    let contact: typeof contacts.$inferSelect | undefined;
    try {
      const updateRow = async (db: DbExecutor) => {
        // The allowance is for the risk the caller saw: one the hourly pass changed meanwhile stays skipped.
        const [updated] = await db.update(contacts).set({ ...input, updatedAt: new Date().toISOString() }).where(and(scope(contacts, identity), eq(contacts.id, contactId), isNull(contacts.deletedAt), input.riskAllowed !== undefined ? eq(contacts.risk, found.risk!) : undefined)).returning();
        return updated ?? notFound('Contact');
      };
      if (listIds !== undefined) {
        const desiredLists = [...new Set(listIds)].sort();
        const canManage = identity.permissions.includes('manage');
        contact = await c.env.db.transaction(async tx => {
          // Strict lock order everywhere: lists (FOR SHARE, asc id) -> contacts (UPDATE) -> listMembers.
          // Callers with manage lock desiredLists before contacts; callers without manage never lock lists
          // and roll back with 403 after reading memberships under the contact row lock if they differ.
          if (canManage) await lockLists(tx, identity, desiredLists);
          const updated = await updateRow(tx);
          const current = await tx.select({ listId: listMembers.listId }).from(listMembers).innerJoin(lists, and(eq(lists.workspaceId, listMembers.workspaceId), eq(lists.id, listMembers.listId))).where(and(scope(listMembers, identity), eq(listMembers.contactId, contactId)));
          const currentSet = new Set(current.map(row => row.listId));
          const changed = desiredLists.length !== currentSet.size || desiredLists.some(listId => !currentSet.has(listId));
          if (changed) {
            if (!canManage) actor(c, 'manage');
            // A read returns at most CONTACT_LIST_IDS_SINGLE_MAX of a contact's lists and listIds names no more, so nobody
            // can have seen, or can keep, every membership of a contact on more lists than that: a replacement would
            // silently remove the ones past it.
            if (currentSet.size > CONTACT_LIST_IDS_SINGLE_MAX) throw new ApiError(409, 'CONTACT_LISTS_TOO_MANY', `This contact is on more than ${CONTACT_LIST_IDS_SINGLE_MAX} lists, more than listIds can name. Change its lists one at a time with addListMembers and removeListMember.`, 'listIds');
            await tx.delete(listMembers).where(and(scope(listMembers, identity), eq(listMembers.contactId, contactId), desiredLists.length ? notInArray(listMembers.listId, desiredLists) : undefined));
            if (desiredLists.length) await tx.insert(listMembers).values(desiredLists.map(listId => ({ ...scopeValues(identity), listId, contactId }))).onConflictDoNothing();
          }
          return updated;
        });
      } else {
        contact = await updateRow(c.env.db);
      }
    } catch (err) {
      if (isContactSizeCheckViolation(err)) throw new ApiError(422, 'VALIDATION_FAILED', 'Contact properties must total at most 16 KiB of JSON.', 'properties');
      throw err;
    }
    return c.json(contactBody(contact), 200);
  });
  app.openapi(createRoute({ method: 'delete', path: '/v1/contacts/{id}', operationId: 'deleteContact', tags: ['Audience'], security, description: 'Remove contact profile and memberships, retaining minimal consent/suppression to prevent accidental re-enrollment.', request: { params: IdParams }, responses: { 200: response(Deleted), ...errors } }), async c => {
    const identity = actor(c, 'editContent'), contactId = c.req.valid('param').id;
    await c.env.db.transaction(async tx => {
      await findContact(tx, identity, contactId);
      await tx.update(contacts).set({ deletedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), name: null, properties: {} }).where(and(scope(contacts, identity), eq(contacts.id, contactId)));
      await tx.delete(listMembers).where(and(scope(listMembers, identity), eq(listMembers.contactId, contactId)));
      await eraseContactFlowData(tx, identity.workspaceId, contactId);
    }).catch(error => {
      // A row another request holds (flows/erase.ts): nothing was deleted, and the same deletion succeeds once it lets go.
      if (databaseCodeOf(error) !== '55P03') throw error;
      const busy = new ApiError(503, 'DATABASE_CONFLICT', 'This contact is being updated. Retry the deletion.', undefined, true);
      busy.retryAfterSeconds = 1;
      throw busy;
    });
    return c.json({ id: contactId, deleted: true as const }, 200);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/contacts/{id}/consent', operationId: 'updateContactConsent', tags: ['Consent'], security, description: `Set marketing subscription status, or with topicId the contact's choice about one topic (its sends reach a contact only while marketing consent is subscribed too; each topic change is a contact.subscription_changed event with topicId). Look up a contact’s ID by email first with listContacts (GET /v1/contacts?email=<address>). Source, policy version, evidence and occurrence time are optional audit context; ${productName} records the actor and current time when omitted. Does not lift delivery suppression. Profile edits cannot establish consent; an import can only when its commit attests consent.`, request: { params: IdParams, body: json(ConsentInput) }, responses: { 200: response(Contact), ...errors } }), async c => {
    const identity = actor(c, 'editContent'), contactId = c.req.valid('param').id, input = c.req.valid('json');
    const occurredAt = input.occurredAt ?? new Date().toISOString();
    const source = input.source ?? defaultConsentSource(identity);
    const contact = await c.env.db.transaction(async tx => {
      const [existing] = await tx.select().from(contacts).where(and(scope(contacts, identity), eq(contacts.id, contactId), isNull(contacts.deletedAt))).limit(1).for('update');
      if (!existing) return notFound('Contact');
      if (input.topicId) {
        await recordTopicChoices(tx, identity.workspaceId, existing, [{ topicId: input.topicId, subscribed: input.status === 'subscribed' }], { source, policyVersion: input.policyVersion, evidence: input.evidence, occurredAt, actorKeyId: identity.keyId }, input.confirmResubscribe);
        return existing;
      }
      if (existing.marketingConsent === 'unsubscribed' && input.status === 'subscribed' && !input.confirmResubscribe) throw new ApiError(409, 'RESUBSCRIBE_CONFIRMATION_REQUIRED', 'Explicitly confirm renewed verifiable consent to replace a prior opt-out.', 'confirmResubscribe');
      if (input.status === 'subscribed') {
        const [latest] = await tx.select().from(consentAudit).where(and(scope(consentAudit, identity), eq(consentAudit.contactId, contactId), isNull(consentAudit.topicId))).orderBy(sql`${consentAudit.occurredAt} DESC`).limit(1);
        if (latest && Date.parse(occurredAt) <= Date.parse(latest.occurredAt)) throw new ApiError(409, 'STALE_CONSENT', 'Renewed consent must be newer than the prior consent decision.');
      }
      return recordConsent(tx, identity, existing, { status: input.status, source, policyVersion: input.policyVersion, evidence: input.evidence, occurredAt, actorKeyId: identity.keyId });
    }); return c.json(contactBody(contact), 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/contacts/{id}/consent', operationId: 'listContactConsentEvents', tags: ['Consent'], security, request: { params: IdParams, query: PageQuery }, responses: { 200: response(page(Audit)), ...errors } }), async c => {
    const identity = actor(c), contactId = c.req.valid('param').id, query = c.req.valid('query'); await findContact(c.env.db, identity, contactId);
    const rows = await c.env.db.select().from(consentAudit).where(and(scope(consentAudit, identity), eq(consentAudit.contactId, contactId), query.cursor ? gt(consentAudit.id, query.cursor) : undefined)).orderBy(asc(consentAudit.id)).limit(query.limit + 1);
    return c.json(paginate(rows, query.limit), 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/lists', operationId: 'listContactLists', tags: ['Audience'], security, request: { query: ListQuery }, responses: { 200: response(page(ListRead)), ...errors } }), async c => {
    const identity = actor(c), query = c.req.valid('query'); const rows = await c.env.db.select(listColumns).from(lists).where(and(scope(lists, identity), query.search ? searchText(lists.name, query.search) : undefined, query.cursor ? gt(lists.id, query.cursor) : undefined)).orderBy(asc(lists.id)).limit(query.limit + 1);
    const result = paginate(rows, query.limit); return c.json({ ...result, data: query.counts === 'false' ? result.data.map(row => ({ ...row, counts: null })) : await readLists(c.env.db, identity, result.data) }, 200);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/lists', operationId: 'createContactList', tags: ['Audience'], security, request: { body: json(ListInput) }, responses: { 201: response(List), ...errors } }), async c => {
    const identity = actor(c, 'manage'); const [row] = await c.env.db.insert(lists).values({ id: id('lst'), ...scopeValues(identity), ...c.req.valid('json') }).returning(listColumns); return c.json(row!, 201);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/lists/{id}', operationId: 'getContactList', tags: ['Audience'], security, request: { params: IdParams }, responses: { 200: response(ListRead), ...errors } }), async c => {
    const identity = actor(c), row = await findList(c.env.db, identity, c.req.valid('param').id);
    return c.json((await readLists(c.env.db, identity, [row]))[0]!, 200);
  });
  app.openapi(createRoute({ method: 'patch', path: '/v1/lists/{id}', operationId: 'updateContactList', tags: ['Audience'], security, request: { params: IdParams, body: json(ListInput.partial()) }, responses: { 200: response(List), ...errors } }), async c => {
    const identity = actor(c, 'manage'); const [row] = await c.env.db.update(lists).set({ ...c.req.valid('json'), updatedAt: new Date().toISOString() }).where(and(scope(lists, identity), eq(lists.id, c.req.valid('param').id))).returning(listColumns); return c.json(row ?? notFound('List'), 200);
  });
  app.openapi(createRoute({ method: 'delete', path: '/v1/lists/{id}', operationId: 'deleteContactList', tags: ['Audience'], security, request: { params: IdParams }, responses: { 200: response(Deleted), ...errors } }), async c => {
    const identity = actor(c, 'manage'), listId = c.req.valid('param').id;
    await c.env.db.transaction(async tx => { const [row] = await tx.delete(lists).where(and(scope(lists, identity), eq(lists.id, listId))).returning(); if (!row) notFound('List'); await tx.delete(listMembers).where(and(scope(listMembers, identity), eq(listMembers.listId, listId))); }); return c.json({ id: listId, deleted: true as const }, 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/lists/{id}/members', operationId: 'listListMembers', tags: ['Audience'], security, description: `Active list members with current list IDs. Pages are also bounded by response size and may return fewer than limit contacts; follow nextCursor while non-null. ${readLimitNote(AUDIENCE_READ_SECONDS)}`, request: { params: IdParams, query: ContactQuery.omit({ listId: true }) }, responses: { 200: response(page(ContactRead)), ...errors } }), async c => {
    const identity = actor(c), listId = c.req.valid('param').id, query = c.req.valid('query');
    return await withAudienceReadMemory(c, async () => {
      const { items, hasMore } = await budgetedRead(c.env.db, async tx => {
        await findList(tx, identity, listId);
        const { rows, hasMore: more } = await boundedContactPage(tx, identity, { ...query, listId });
        return { items: await readContacts(tx, identity, rows, CONTACT_LIST_IDS_PAGE_MAX), hasMore: more };
      }, readLimit(AUDIENCE_READ_SECONDS));
      const { json: body } = buildBoundedPageJson(items, hasMore, AUDIENCE_READ_MAX_BYTES);
      return new Response(body, { status: 200, headers: { 'content-type': 'application/json; charset=UTF-8' } });
    }) as never;
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/lists/{id}/members', operationId: 'addListMembers', tags: ['Audience'], security, request: { params: IdParams, body: json(z.object({ contactIds: z.array(z.string().min(1).max(120)).min(1).max(100) }).strict()) }, responses: { 200: response(z.object({ added: z.number().int() })), ...errors } }), async c => {
    const identity = actor(c, 'manage'), listId = c.req.valid('param').id, contactIds = [...new Set(c.req.valid('json').contactIds)];
    const added = await c.env.db.transaction(async tx => { const [list] = await tx.select().from(lists).where(and(scope(lists, identity), eq(lists.id, listId))).limit(1).for('update'); if (!list) notFound('List'); if ((await lockContacts(tx, identity, contactIds)).length !== contactIds.length) notFound('Contact'); const result = await tx.insert(listMembers).values(contactIds.map(contactId => ({ ...scopeValues(identity), listId, contactId }))).onConflictDoNothing().returning(); return result.length; }); return c.json({ added }, 200);
  });
  app.openapi(createRoute({ method: 'delete', path: '/v1/lists/{id}/members/{contactId}', operationId: 'removeListMember', tags: ['Audience'], security, request: { params: IdParams.extend({ contactId: z.string().min(1).max(120) }) }, responses: { 200: response(Deleted), ...errors } }), async c => {
    const identity = actor(c, 'manage'), params = c.req.valid('param'); await findList(c.env.db, identity, params.id);
    await c.env.db.transaction(async tx => { await lockContacts(tx, identity, [params.contactId]); await tx.delete(listMembers).where(and(scope(listMembers, identity), eq(listMembers.listId, params.id), eq(listMembers.contactId, params.contactId))); }); return c.json({ id: params.contactId, deleted: true as const }, 200);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/segments', operationId: 'listSegments', tags: ['Audience'], security, request: { query: SearchQuery }, responses: { 200: response(page(Segment)), ...errors } }), async c => {
    const identity = actor(c), query = c.req.valid('query'); const rows = await c.env.db.select().from(segments).where(and(scope(segments, identity), query.search ? searchText(segments.name, query.search) : undefined, query.cursor ? gt(segments.id, query.cursor) : undefined)).orderBy(asc(segments.id)).limit(query.limit + 1); return c.json(paginate(rows, query.limit), 200);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/segments', operationId: 'createSegment', tags: ['Audience'], security, request: { body: json(SegmentInput) }, responses: { 201: response(Segment), ...errors } }), async c => {
    const identity = actor(c, 'manage'); const [row] = await c.env.db.insert(segments).values({ id: id('seg'), ...scopeValues(identity), ...c.req.valid('json') }).returning(); return c.json(row!, 201);
  });
  app.openapi(createRoute({ method: 'get', path: '/v1/segments/{id}', operationId: 'getSegment', tags: ['Audience'], security, request: { params: IdParams }, responses: { 200: response(Segment), ...errors } }), async c => c.json(await findSegment(c.env.db, actor(c), c.req.valid('param').id), 200));
  app.openapi(createRoute({ method: 'patch', path: '/v1/segments/{id}', operationId: 'updateSegment', tags: ['Audience'], security, request: { params: IdParams, body: json(SegmentInput.partial()) }, responses: { 200: response(Segment), ...errors } }), async c => {
    const identity = actor(c, 'manage'); const [row] = await c.env.db.update(segments).set({ ...c.req.valid('json'), updatedAt: new Date().toISOString() }).where(and(scope(segments, identity), eq(segments.id, c.req.valid('param').id))).returning(); return c.json(row ?? notFound('Segment'), 200);
  });
  app.openapi(createRoute({ method: 'delete', path: '/v1/segments/{id}', operationId: 'deleteSegment', tags: ['Audience'], security, request: { params: IdParams }, responses: { 200: response(Deleted), ...errors } }), async c => {
    const identity = actor(c, 'manage'), segmentId = c.req.valid('param').id; const [row] = await c.env.db.delete(segments).where(and(scope(segments, identity), eq(segments.id, segmentId))).returning(); if (!row) notFound('Segment'); return c.json({ id: segmentId, deleted: true as const }, 200);
  });
  app.openapi(createRoute({ method: 'post', path: '/v1/segments/{id}/preview', operationId: 'previewSegment', tags: ['Audience'], security, description: `Count active contacts matching a segment (optionally within one list). Unknown observation history is never classified as inactive. Counts separate suppressed and other non-consenting contacts. ${readLimitNote(PREVIEW_READ_SECONDS)}`, request: { params: IdParams, body: json(z.object({ listId: z.string().min(1).max(120).optional() }).strict()) }, responses: { 200: response(Counts), ...errors } }), async c => {
    const identity = actor(c), segmentId = c.req.valid('param').id, listId = c.req.valid('json').listId;
    const skipRisk = !c.env.config.multiTenant || (await readControl(c.env, 'hygiene.mode', identity.workspaceId)) !== 'off';
    return await withAudienceReadMemory(c, async () => {
      const result = await budgetedRead(c.env.db, async tx => {
        const segment = await findSegment(tx, identity, segmentId);
        if (listId) await findList(tx, identity, listId);
        return previewSegmentCounts(tx, identity, segment.rule, listId, skipRisk);
      }, readLimit(PREVIEW_READ_SECONDS));
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json; charset=UTF-8' } });
    }) as never;
  });
  registerAudienceImports(app);
}
