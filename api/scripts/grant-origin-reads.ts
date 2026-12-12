// Only the verified stage migrator owns the tables. Bootstrap the pinned, unprivileged
// login before the separate traffic release; the app and host never see its owner's URL.
import { readFileSync } from 'node:fs';
import { Client } from 'pg';
import { postgresConnection } from '../src/adapters/node.js';

const stage = process.env.STAGE;
if (stage !== 'dev' && stage !== 'production') throw Error('Unknown database stage');
const { bootstrapReaderRoleHash } = JSON.parse(readFileSync(new URL('../../infra/stages.json', import.meta.url), 'utf8'))[stage];
if (bootstrapReaderRoleHash) {
  const db = new Client(postgresConnection(process.env.DATABASE_URL));
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query("SET LOCAL lock_timeout = '2s'; SET LOCAL statement_timeout = '5s'");
    const { rows } = await db.query<{ rolname: string }>(`
      SELECT rolname FROM pg_catalog.pg_roles
      WHERE encode(sha256(convert_to(rolname, 'UTF8')), 'hex') = $1
        AND rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
        AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member = pg_roles.oid)
        AND NOT has_schema_privilege(oid, 'public', 'CREATE')`, [bootstrapReaderRoleHash]);
    const role = rows[0]?.rolname;
    if (rows.length !== 1 || !role || !/^pscale_api_[a-z0-9]+$/.test(role)) throw Error('Expected one restricted reader role');

    // No approval or identity table privileges: keys that need those locks stay with the Worker.
    const grants = [
      'SELECT (id, workspace_id, permissions, domains, agent_setup_id, sender_id, expires_at, revoked_at, hash, last_used_at), UPDATE (last_used_at) ON public.api_keys',
      'SELECT (workspace_id, kind, resource, grant_id) ON public.mail_grant_objects',
      'SELECT (workspace_id, target_type, target_id, action, at, id, via) ON public.audit_events',
      'SELECT (workspace_id, sending_email_id) ON public.mail_messages',
      'SELECT (workspace_id, id, draft) ON public.sending_campaign_reviews',
      'SELECT (workspace_id, id, region, campaign_id, from_address, snapshot, review_id, to_addresses, cc_addresses, bcc_addresses, subject, status, provider_id, simulated, attempt_started_at, error_code, suppression_reason, scheduled_at, created_at, updated_at, sender_id) ON public.sending_emails',
      'SELECT, INSERT, UPDATE (used, window_start) ON public.api_request_budgets',
      'SELECT, INSERT, UPDATE (n, errors, ms, slowest, hist) ON public.health_minutes',
    ];
    for (const grant of grants) await db.query(`GRANT ${grant} TO "${role}"`);
    await db.query('COMMIT');
  } finally {
    await db.end();
  }
}
