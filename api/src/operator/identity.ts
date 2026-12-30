import { sql, type SQL } from 'drizzle-orm';
import type { DbExecutor } from '../core/types.js';

// The one link between a Nightmail platform operator role and a user identity. The role is a row in platform_operators,
// keyed by platform_operators.user_id, which references nightmail_users(id) (migration 278; it referenced auth_user before
// #89). Every lookup and grant goes through this file: the operator API (operatorActor), GET /v1/me
// (sessionMembershipsQuery) and scripts/set-operator.ts. A grant names the person by issuer subject, never by address.

export type OperatorRole = 'operator' | 'operator:read';

/** The user's platform role as a scalar subquery, for a caller that reads it inside a larger statement. */
export const operatorRoleOf = (userId: string | SQL) => sql`(SELECT role FROM platform_operators WHERE user_id=${userId})`;

/**
 * Whether this user may use staff UI notes (src/operator/ui-notes.ts): the operator role and an identity whose issuer subject
 * is in UI_NOTES_SUBJECTS. False, without a query, when the list is empty (the feature is off).
 */
export function uiNotesAllowedQuery(subjects: { issuer: string; subject: string }[], userId: string) {
  const pairs = sql.join(subjects.map(s => sql`(${s.issuer}, ${s.subject})`), sql`, `);
  return sql`EXISTS (SELECT FROM nightmail_oidc_identities i JOIN platform_operators p ON p.user_id = i.user_id AND p.role = 'operator'
    WHERE i.user_id = ${userId} AND (i.issuer, i.subject) IN (${pairs}))`;
}
export async function uiNotesAllowed(db: DbExecutor, subjects: { issuer: string; subject: string }[] | undefined, userId: string) {
  return !!subjects?.length && (await db.execute<{ ok: boolean }>(sql`SELECT ${uiNotesAllowedQuery(subjects,userId)} AS ok`)).rows[0]?.ok === true;
}

/** The user's platform role, or null. One indexed read. */
export async function operatorRole(db: DbExecutor, userId: string) {
  return (await db.execute<{ role: OperatorRole | null }>(sql`SELECT ${operatorRoleOf(userId)} AS role`)).rows[0]?.role ?? null;
}

/**
 * Grants, changes or removes (role 'off') the role of the user bound to this issuer subject, with its audit row, in
 * one statement (migration 657 set_operator_role). On grant, serializes with session issuance/refresh and clamps
 * existing sessions to the 7-day sliding / 14-day absolute window. Returns the user and the previous role; null
 * user_id when that subject has never signed in.
 */
export const setOperatorRole = (issuer: string, subject: string, role: OperatorRole | 'off', reason: string) =>
  sql`SELECT user_id, previous FROM set_operator_role(${issuer}, ${subject}, ${role}, ${reason})`;
