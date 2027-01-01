/**
 * OIDC-independent break-glass CLI for runtime overrides and bounded held-mail release.
 * Connects directly to DATABASE_URL and writes matching `hosted_operator_audit` rows with via='script'.
 *
 * Usage:
 *   node --import tsx scripts/override.ts set <key> <value> --minutes <1..1440> --reason "..." [--ticket "..."] [--workspace <id>] [--source <src>] [--actor "..."]
 *   node --import tsx scripts/override.ts list [--all]
 *   node --import tsx scripts/override.ts controls
 *   node --import tsx scripts/override.ts apply <key> <value> [--minutes <n>] [--for 6h|3d] [--reason "..."] [--workspace <id>] [--source <src>] [--partition <p>]
 *   node --import tsx scripts/override.ts clear <key> [--workspace <id>] [--source <src>] [--partition <p>] [--reason "..."]
 *   node --import tsx scripts/override.ts end <id> --reason "..." [--ticket "..."] [--actor "..."]
 *   node --import tsx scripts/override.ts release-held [--limit <1..500>] [--workspace <id>] [--kind transactional|marketing] [--before <ISO>] [--override <ovr_id>] --reason "..." [--ticket "..."] [--actor "..."]
 */
import { parseArgs } from 'node:util';
import { Client } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { postgresConnection } from '../src/adapters/node.js';
import {
  OVERRIDE_KEYS,
  ReleaseHeldInput,
  RuntimeOverrideEndInput,
  RuntimeOverrideInput,
  endRuntimeOverride,
  listRuntimeOverrides,
  releaseHeldMailTx,
  setRuntimeOverride,
  writeScriptOperatorAudit,
} from '../src/operator/overrides.js';
import { CONTROLS, controlOf, defaultMinutesOf, maxMinutesOf } from '../src/operator/controls/index.js';
import { applyControl, controlInput } from '../src/operator/controls-routes.js';
import { dispatchWakeKey } from '../src/sending/dispatcher.js';

const USAGE = [
  'Usage:',
  `  override.ts set <${OVERRIDE_KEYS.join('|')}> <value> --minutes <1..1440> --reason "..." [--ticket "..."] [--workspace <id>] [--source <src>] [--actor "..."]`,
  '  override.ts list [--all]',
  '  override.ts controls',
  '  override.ts apply <key> <value> [--for 30m|6h|3d] [--minutes <n>] [--reason "..."] [--ticket "..."] [--workspace <id>] [--source <src>] [--partition <p>] [--actor "..."]',
  '  override.ts clear <key> [--reason "..."] [--workspace <id>] [--source <src>] [--partition <p>] [--actor "..."]',
  '  override.ts end <id> --reason "..." [--ticket "..."] [--actor "..."]',
  '  override.ts release-held [--limit <1..500>] [--workspace <id>] [--kind transactional|marketing] [--before <ISO>] [--override <ovr_id>] --reason "..." [--ticket "..."] [--actor "..."]',
].join('\n');

const defaultActor = (flag?: string) => (flag?.trim() || process.env.OPERATOR_ACTOR?.trim() || process.env.USER?.trim() || 'script').slice(0, 100);

function parseValue(key: string, raw: string): unknown {
  if (key === 'origin.read_sample_rate') {
    const n = Number(raw);
    if (!raw.trim() || !Number.isFinite(n)) throw new Error(`origin.read_sample_rate requires a number between 0 and 1.\n${USAGE}`);
    return n;
  }
  return raw;
}

function duration(raw: string): number {
  const m = /^(\d+)(m|h|d)$/.exec(raw.trim());
  if (!m) throw new Error(`--for takes a duration like 30m, 6h or 3d.\n${USAGE}`);
  return Number(m[1]) * (m[2] === 'd' ? 1440 : m[2] === 'h' ? 60 : 1);
}

export async function runOverrideCli(client: Client, args: string[], write: (line: string) => void = line => console.log(line)) {
  const [command, ...rest] = args;
  const db = drizzle(client);
  if (command === 'list') {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { all: { type: 'boolean', default: false } } });
    if (positionals.length) throw new Error(USAGE);
    const rows = await listRuntimeOverrides(db, !!values.all);
    write(JSON.stringify(rows, null, 2));
    return rows;
  }
  if (command === 'controls') {
    const rows = await listRuntimeOverrides(db);
    for (const c of CONTROLS) {
      const takes = c.kind === 'choice' ? c.choices.map(o => o.value).join('|') : c.kind === 'number' ? `${c.min}..${c.max}` : 'a,b,c';
      const now = rows.filter(r => r.key === c.key).map(r => `  * ${JSON.stringify(r.value)}${r.scope ? ` ${JSON.stringify(r.scope)}` : ''} until ${r.expiresAt}`);
      write([`${c.key}  [${takes}]  default ${JSON.stringify(c.default)}  ${c.scope}  lasts ${defaultMinutesOf(c)}m (max ${maxMinutesOf(c)}m)`, `  ${c.description}`, ...now].join('\n'));
    }
    return rows;
  }
  if (command === 'apply' || command === 'clear') {
    const { positionals, values } = parseArgs({
      args: rest, allowPositionals: true, options: {
        minutes: { type: 'string' }, for: { type: 'string' }, reason: { type: 'string' }, ticket: { type: 'string' },
        workspace: { type: 'string' }, source: { type: 'string' }, partition: { type: 'string' }, actor: { type: 'string' },
      },
    });
    const [key, rawValue] = positionals;
    if (!key || positionals.length !== (command === 'apply' ? 2 : 1)) throw new Error(USAGE);
    const c = controlOf(key);
    if (!c) throw new Error(`Unknown control ${key}. Run "override.ts controls" for the list.`);
    const actor = defaultActor(values.actor);
    const scope = { ...(values.workspace ? { workspaceId: values.workspace } : {}), ...(values.source ? { source: values.source } : {}), ...(values.partition ? { partition: values.partition } : {}) };
    if (command === 'clear') {
      const same = (s: Record<string, string | undefined> | null) => (['workspaceId', 'source', 'partition'] as const).every(f => (s?.[f] ?? undefined) === scope[f]);
      const current = (await listRuntimeOverrides(db)).find(r => r.key === key && same(r.scope as Record<string, string | undefined> | null));
      if (!current) { write(`${key} is not set in that scope.`); return null; }
      const { row, audit } = await endRuntimeOverride(db, current.id, actor, values.reason?.trim() || `${c.label} returned to default`, values.ticket);
      await writeScriptOperatorAudit(db, actor, audit);
      write(JSON.stringify(row, null, 2));
      return row;
    }
    const value = c.kind === 'number' ? Number(rawValue) : c.kind === 'list' ? rawValue!.split(',').map(v => v.trim()).filter(Boolean) : rawValue!;
    const minutes = values.for ? duration(values.for) : values.minutes !== undefined ? Number(values.minutes) : undefined;
    if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1)) throw new Error('--minutes takes a whole number of at least 1.');
    const input = controlInput(key, { value, ...scope, ...(minutes !== undefined ? { minutes } : {}), ...(values.reason ? { reason: values.reason } : {}), ...(values.ticket ? { ticketRef: values.ticket } : {}) });
    const { row, audit } = await applyControl(db, input, actor);
    await writeScriptOperatorAudit(db, actor, audit);
    write(JSON.stringify(row, null, 2));
    return row;
  }
  if (command === 'set') {
    const { positionals, values } = parseArgs({
      args: rest, allowPositionals: true, options: {
        minutes: { type: 'string' }, reason: { type: 'string' }, ticket: { type: 'string' },
        workspace: { type: 'string' }, source: { type: 'string' }, actor: { type: 'string' },
      },
    });
    const [key, rawValue] = positionals;
    if (positionals.length !== 2 || !key || rawValue === undefined) throw new Error(USAGE);
    const minutes = values.minutes !== undefined ? Number(values.minutes) : NaN;
    const scope = values.workspace || values.source ? { ...(values.workspace ? { workspaceId: values.workspace } : {}), ...(values.source ? { source: values.source } : {}) } : undefined;
    const parsed = RuntimeOverrideInput.safeParse({
      key, value: parseValue(key, rawValue), minutes, reason: values.reason,
      ...(values.ticket ? { ticketRef: values.ticket } : {}),
      ...(scope ? { scope } : {}),
    });
    if (!parsed.success) throw new Error(`${parsed.error.issues.map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}\n${USAGE}`);
    const actor = defaultActor(values.actor);
    const { row, audit } = await setRuntimeOverride(db, parsed.data, actor);
    await writeScriptOperatorAudit(db, actor, audit);
    write(JSON.stringify(row, null, 2));
    return row;
  }
  if (command === 'end') {
    const { positionals, values } = parseArgs({
      args: rest, allowPositionals: true, options: {
        reason: { type: 'string' }, ticket: { type: 'string' }, actor: { type: 'string' },
      },
    });
    const [overrideId] = positionals;
    if (positionals.length !== 1 || !overrideId) throw new Error(USAGE);
    const parsed = RuntimeOverrideEndInput.safeParse({ reason: values.reason, ...(values.ticket ? { ticketRef: values.ticket } : {}) });
    if (!parsed.success) throw new Error(`${parsed.error.issues.map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}\n${USAGE}`);
    const actor = defaultActor(values.actor);
    const { row, audit } = await endRuntimeOverride(db, overrideId, actor, parsed.data.reason, parsed.data.ticketRef);
    await writeScriptOperatorAudit(db, actor, audit);
    write(JSON.stringify(row, null, 2));
    return row;
  }
  if (command === 'release-held') {
    const { positionals, values } = parseArgs({
      args: rest, allowPositionals: true, options: {
        limit: { type: 'string' }, workspace: { type: 'string' }, kind: { type: 'string' },
        before: { type: 'string' }, override: { type: 'string' },
        reason: { type: 'string' }, ticket: { type: 'string' }, actor: { type: 'string' },
      },
    });
    if (positionals.length) throw new Error(USAGE);
    const parsed = ReleaseHeldInput.safeParse({
      ...(values.limit !== undefined ? { limit: Number(values.limit) } : {}),
      ...(values.workspace ? { workspaceId: values.workspace } : {}),
      ...(values.kind ? { kind: values.kind } : {}),
      ...(values.before ? { before: values.before } : {}),
      ...(values.override ? { overrideId: values.override } : {}),
      reason: values.reason,
      ...(values.ticket ? { ticketRef: values.ticket } : {}),
    });
    if (!parsed.success) throw new Error(`${parsed.error.issues.map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}\n${USAGE}`);
    const actor = defaultActor(values.actor);
    const { result, partitions, audit } = await releaseHeldMailTx(db, parsed.data);
    await writeScriptOperatorAudit(db, actor, audit);
    const output = { ...result, partitions };
    write(JSON.stringify(output, null, 2));
    return output;
  }
  throw new Error(USAGE);
}

if (import.meta.main) {
  const client = new Client(postgresConnection(process.env.DATABASE_URL));
  await client.connect();
  const cmd = process.argv[2];
  const mutates = cmd === 'set' || cmd === 'end' || cmd === 'release-held' || cmd === 'apply' || cmd === 'clear';
  try {
    if (mutates) await client.query('BEGIN');
    const out = await runOverrideCli(client, process.argv.slice(2));
    if (mutates) await client.query('COMMIT');
    if (cmd === 'release-held' && out && typeof out === 'object' && 'partitions' in out && Array.isArray(out.partitions)) {
      for (const p of out.partitions as { region: string; accountId?: string; priority: boolean }[]) {
        if (p.priority) await client.query('SELECT pg_notify($1, $2)', ['bane_priority', dispatchWakeKey(p.region, p.accountId)]).catch(() => {});
      }
    }
  } catch (error) {
    if (mutates) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}