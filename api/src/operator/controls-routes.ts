/** The operator controls API: the catalog in src/operator/controls/ with what is in force, and one way to set or clear each. */
import { createRoute, z } from '@hono/zod-openapi';
import { sql } from 'drizzle-orm';
import { ApiError, errors, notFound } from '../core/errors.js';
import { json, response, security } from '../core/http.js';
import type { App, Config, DbExecutor } from '../core/types.js';
import { log } from '../log.js';
import { CONTROLS, CONTROL_GROUPS, MAX_MINUTES, controlOf, defaultMinutesOf, defaultOf, maxMinutesOf, parseControlValue, type Control, type ControlKey, type ControlValue } from './controls/index.js';
import { endRuntimeOverride, listRuntimeOverrides, loadRuntimeOverrides, lockOverrides, overrideSeverity, parseDispatchPartitionKey, setRuntimeOverride, type AnyOverrideScope, type ControlInput, type RuntimeOverride } from './overrides.js';
import { mutate, operatorActor, writeOperatorAudit } from './routes.js';

const Value = z.union([z.string().max(100), z.number(), z.array(z.string().max(200)).max(50)]);
const Scope = {
  workspaceId: z.string().trim().min(1).max(100).optional(),
  source: z.string().trim().min(1).max(64).optional(),
  partition: z.string().min(1).max(128).optional(),
};
const Note = z.string().trim().max(1000).optional();
const SetInput = z.object({ value: Value, ...Scope, minutes: z.number().int().min(1).max(MAX_MINUTES).optional(), reason: Note, ticketRef: z.string().trim().min(1).max(200).optional() }).strict();
const ClearInput = z.object({ ...Scope, reason: Note }).strict();
const KeyParam = z.object({ key: z.string().min(1).max(100) });
const Headers = z.object({ 'Idempotency-Key': z.string().min(1).max(200).optional() });

const Active = z.object({ id: z.string(), value: Value, workspaceId: z.string().nullable(), workspaceName: z.string().nullable(), source: z.string().nullable(), partition: z.string().nullable(),
  reason: z.string(), createdBy: z.string(), createdAt: z.string(), expiresAt: z.string(), severity: z.enum(['warning', 'critical']) });
const ControlView = z.object({
  key: z.string(), group: z.string(), label: z.string(), description: z.string(), kind: z.enum(['choice', 'number', 'list']),
  default: Value, value: Value, scope: z.enum(['workspace', 'global', 'partition']), sources: z.array(z.string()),
  choices: z.array(z.object({ value: z.string(), label: z.string(), effect: z.string(), critical: z.boolean() })),
  min: z.number().nullable(), max: z.number().nullable(), step: z.number().nullable(), unit: z.string().nullable(),
  placeholder: z.string().nullable(), suggestions: z.array(z.string()),
  defaultMinutes: z.number().int(), maxMinutes: z.number().int(),
  diverts: z.string().nullable().describe('What moves from the Rust server to the Worker while this is changed.'),
  unavailable: z.string().nullable(),
  active: z.array(Active),
});
const ControlsView = z.object({ groups: z.array(z.object({ id: z.string(), label: z.string() })), controls: z.array(ControlView),
  activeCount: z.number().int(), heldMail: z.number().int().describe('Mail waiting for the classifier, counted up to 10,000.'), canEdit: z.boolean() });
const Changed = z.object({ control: ControlView, shadowed: z.number().int().describe('Narrower settings of this control that still win in their scope.') });

type ScopeInput = { workspaceId?: string; source?: string; partition?: string };
const invalid = (message: string, field: string) => new ApiError(422, 'VALIDATION_FAILED', message, field);
const scopeFields = (scope: AnyOverrideScope | null) => {
  const s = (scope ?? {}) as ScopeInput;
  return { workspaceId: s.workspaceId ?? null, source: s.source ?? null, partition: s.partition ?? null };
};

function declared(key: string): Control {
  return controlOf(key) ?? notFound('Control');
}

function scopeFor(c: Control, input: ScopeInput): AnyOverrideScope | null {
  if (input.partition) {
    if (c.scope !== 'partition') throw invalid(`${c.label} cannot be set per partition.`, 'partition');
    if (!parseDispatchPartitionKey(input.partition)) throw invalid('Name a partition as <account>:<region>.', 'partition');
    if (input.workspaceId || input.source) throw invalid('A partition cannot be combined with another scope.', 'partition');
    return { partition: input.partition };
  }
  if (input.workspaceId && c.scope !== 'workspace') throw invalid(`${c.label} applies to everyone and cannot be set for one workspace.`, 'workspaceId');
  if (input.source && !c.sources?.includes(input.source)) throw invalid(c.sources?.length ? `${c.label} takes one of these sources: ${c.sources.join(', ')}.` : `${c.label} cannot be set per source.`, 'source');
  return input.workspaceId || input.source ? { ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}), ...(input.source ? { source: input.source } : {}) } : null;
}

/** Validates one change against the catalog. Shared with scripts/override.ts. */
export function controlInput(key: string, input: z.infer<typeof SetInput>, config?: Config): ControlInput {
  const c = declared(key);
  const unavailable = config && c.unavailable?.(config);
  if (unavailable) throw new ApiError(409, 'CONTROL_UNAVAILABLE', unavailable);
  const parsed = parseControlValue(c, input.value);
  if (!parsed.ok) throw invalid(parsed.error, 'value');
  const minutes = input.minutes ?? defaultMinutesOf(c);
  if (minutes > maxMinutesOf(c)) throw invalid(`${c.label} can stay changed for at most ${maxMinutesOf(c)} minutes.`, 'minutes');
  return { key: c.key as ControlKey, value: parsed.value, scope: scopeFor(c, input), minutes,
    reason: input.reason || `${c.label} set to ${Array.isArray(parsed.value) ? parsed.value.join(', ') : parsed.value}`.slice(0, 1000),
    ...(input.ticketRef ? { ticketRef: input.ticketRef } : {}) };
}

export async function applyControl(tx: DbExecutor, input: ControlInput, actor: string) {
  const { workspaceId } = scopeFields(input.scope ?? null);
  if (workspaceId && !(await tx.execute(sql`SELECT 1 FROM workspaces WHERE id=${workspaceId}`)).rows.length) throw invalid('No workspace has that ID.', 'workspaceId');
  return setRuntimeOverride(tx, input, actor);
}

function diverts(c: Control): string | null {
  const d = c.divert;
  if (!d) return null;
  const parts = [...new Set([...(d.routes ?? []).map(r => r === 'sends' ? 'sending' : r === '*' ? 'all API traffic' : r.replace(/^[A-Z]+ /, '')), ...(d.dispatch ? ['delivery'] : [])])];
  return parts.length ? parts.join(', ') : null;
}

function view(c: Control, rows: RuntimeOverride[], names: Map<string, string>, config: Config, workspaceId?: string): z.infer<typeof ControlView> {
  const mine = rows.filter(r => r.key === c.key && r.active).map(r => ({ r, s: scopeFields(r.scope) }))
    .filter(({ s }) => !workspaceId || !s.workspaceId || s.workspaceId === workspaceId);
  const fallback = defaultOf(c, config);
  const plain = mine.filter(({ s }) => !s.source && !s.partition);
  const winner = (workspaceId && plain.find(({ s }) => s.workspaceId === workspaceId)) || plain.find(({ s }) => !s.workspaceId);
  return {
    key: c.key, group: c.group, label: c.label, description: c.description, kind: c.kind,
    default: fallback, value: (winner?.r.value as ControlValue | undefined) ?? fallback, scope: c.scope, sources: c.sources ?? [],
    choices: c.kind === 'choice' ? c.choices.map(o => ({ value: o.value, label: o.label, effect: o.effect, critical: !!o.critical })) : [],
    min: c.kind === 'number' ? c.min : null, max: c.kind === 'number' ? c.max : null, step: c.kind === 'number' ? c.step : null, unit: c.kind === 'number' ? c.unit ?? null : null,
    placeholder: c.kind === 'list' ? c.placeholder : null, suggestions: c.kind === 'list' ? c.suggestions ?? [] : [],
    defaultMinutes: defaultMinutesOf(c), maxMinutes: maxMinutesOf(c), diverts: diverts(c), unavailable: c.unavailable?.(config) ?? null,
    active: mine.map(({ r, s }) => ({ id: r.id, value: r.value as ControlValue, ...s, workspaceName: s.workspaceId ? names.get(s.workspaceId) ?? null : null,
      reason: r.reason, createdBy: r.createdBy, createdAt: r.createdAt, expiresAt: r.expiresAt, severity: overrideSeverity(r.key, r.value) })),
  };
}

async function namesOf(db: DbExecutor, rows: RuntimeOverride[]) {
  const ids = [...new Set(rows.map(r => scopeFields(r.scope).workspaceId).filter((v): v is string => !!v))];
  if (!ids.length) return new Map<string, string>();
  const { rows: found } = await db.execute<{ id: string; name: string }>(sql`SELECT id, name FROM workspaces WHERE id = ANY(${sql.param(ids)}::text[])`);
  return new Map(found.map(w => [w.id, w.name]));
}

async function changed(db: DbExecutor, config: Config, c: Control, scope: AnyOverrideScope | null, set: boolean) {
  const rows = (await listRuntimeOverrides(db)).filter(r => r.key === c.key);
  const s = scopeFields(scope);
  const breadth = (x: ReturnType<typeof scopeFields>) => (x.workspaceId ? 2 : 0) + (x.source ? 1 : 0) + (x.partition ? 1 : 0);
  const shadowed = set && c.key !== 'jobs.hold' ? rows.filter(r => {
    const o = scopeFields(r.scope);
    return breadth(o) > breadth(s) && (!s.workspaceId || o.workspaceId === s.workspaceId) && (!s.source || o.source === s.source);
  }).length : 0;
  return { control: view(c, rows, await namesOf(db, rows), config, s.workspaceId ?? undefined), shadowed };
}

async function heldMail(db: DbExecutor, workspaceId?: string) {
  const { rows: [row] } = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM (SELECT 1 FROM sending_emails
    WHERE NOT screened AND status IN ('queued','scheduled') ${workspaceId ? sql`AND workspace_id=${workspaceId}` : sql``} LIMIT 10000) held`);
  return row?.n ?? 0;
}

export function registerControls(app: App) {
  const meta = { hide: true, tags: ['Operator'], security };
  app.openapi(createRoute({ ...meta, method: 'get', path: '/v1/operator/controls', operationId: 'operatorListControls',
    description: 'Every runtime control with its default, the value in force and the changes behind it. With workspaceId, only controls that can apply to that workspace.',
    request: { query: z.object({ workspaceId: Scope.workspaceId }) }, responses: { 200: response(ControlsView), ...errors } }), async c => {
    const operator = await operatorActor(c, 'operator:read'), { workspaceId } = c.req.valid('query');
    const rows = await listRuntimeOverrides(c.env.db), names = await namesOf(c.env.db, rows);
    const controls = CONTROLS.filter(k => !workspaceId || k.scope === 'workspace').map(k => view(k, rows, names, c.env.config, workspaceId));
    return c.json({ groups: CONTROL_GROUPS.filter(g => controls.some(k => k.group === g.id)), controls,
      activeCount: controls.reduce((n, k) => n + k.active.length, 0), heldMail: await heldMail(c.env.db, workspaceId), canEdit: operator.role === 'operator' }, 200);
  });
  app.openapi(createRoute({ ...meta, method: 'put', path: '/v1/operator/controls/{key}', operationId: 'operatorSetControl',
    description: 'Changes one runtime control for everyone or one workspace until it expires or is cleared.',
    request: { params: KeyParam, headers: Headers, body: json(SetInput) }, responses: { 200: response(Changed), ...errors } }), async c => {
    const operator = await operatorActor(c, 'operator'), body = c.req.valid('json'), key = c.req.valid('param').key;
    const input = controlInput(key, body, c.env.config);
    const row = await mutate(c, operator, 'platform', body, async tx => {
      const { row, audit } = await applyControl(tx, input, operator.userId);
      return { result: row, audit };
    });
    await loadRuntimeOverrides(c.env, { force: true });
    log('info', { code: 'RUNTIME_OVERRIDE', action: 'set', id: row.id, key: row.key, version: row.version, expiresAt: row.expiresAt });
    return c.json(await changed(c.env.db, c.env.config, declared(key), input.scope ?? null, true), 200);
  });
  app.openapi(createRoute({ ...meta, method: 'post', path: '/v1/operator/controls/{key}/clear', operationId: 'operatorClearControl',
    description: 'Returns one runtime control, in one scope, to its default. Clearing what is not set changes nothing.',
    request: { params: KeyParam, headers: Headers, body: json(ClearInput) }, responses: { 200: response(Changed), ...errors } }), async c => {
    const operator = await operatorActor(c, 'operator'), body = c.req.valid('json'), k = declared(c.req.valid('param').key);
    const scope = scopeFor(k, body), want = JSON.stringify(scopeFields(scope));
    const ended = await mutate<RuntimeOverride | null>(c, operator, 'platform', body, async tx => {
      await lockOverrides(tx);
      const current = (await listRuntimeOverrides(tx)).find(r => r.active && r.key === k.key && JSON.stringify(scopeFields(r.scope)) === want);
      if (!current) return { result: null, audit: { action: '' } };
      const { row, audit } = await endRuntimeOverride(tx, current.id, operator.userId, body.reason || `${k.label} returned to default`);
      return { result: row, audit };
    }, (tx, audit) => audit.action ? writeOperatorAudit(tx, c, operator, 'platform', audit) : Promise.resolve());
    if (ended) log('info', { code: 'RUNTIME_OVERRIDE', action: 'end', id: ended.id, key: k.key });
    await loadRuntimeOverrides(c.env, { force: true });
    return c.json(await changed(c.env.db, c.env.config, k, scope, false), 200);
  });
}
