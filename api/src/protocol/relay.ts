import { sql, type SQL } from 'drizzle-orm';
import { ApiError, wrapModuleLoad } from '../core/errors.js';
import { digest } from '../core/http.js';
import { senderDomainAllowed } from '../core/access.js';
import type { Actor, Ctx, Runtime } from '../core/types.js';
import { apiKeys } from '../db/core.js';
import { mailboxKeys } from '../db/mailbox.js';
import { API_KEY, checkBudget, credentialCtes } from '../auth/keys.js';
import { inboxKeyBearer } from '../brand.js';
import { tieAllows } from '../mcp/approval-ties.js';
import { submittedHeaders } from '../sending/custom-headers.js';
import { stripBlindRecipients, submissionParties } from '../mailbox/mime.js';
import { enforceRelayRecipientLimit, envelopeParts } from '../mailbox/send.js';
import { sealedPassthrough, submittedFile, type Submitted } from './submit.js';
import { SEND_LIMITS } from '../sending/limits.js';
import { parseSubmission, sealedMime } from './submission-mime.js';
import { sendThrough } from '../senders/gate.js';
import { assertBuiltinInput, isBuiltinHost } from '../domains/builtin-domain.js';

/**
 * Outbound SMTP relay for apps. An app signs in to the mail gateway's SMTP with the username `apikey` and, as the
 * password, any active API key allowed to send (`send` or `manage`, as in access.ts): a workspace key (including read+send, full-access, and
 * child-sender keys when senders are enabled; never an agent-setup key or agent token), or an address-scoped key with
 * `send` for receiving addresses (never an agent inbox key, which is reply-only). Its messages go through
 * POST /v1/emails/send (sending/front-door.ts admitRelayed): the same admission, limits, screening, billing,
 * suppression, events and dispatch checks as a request with that key, and the key's own minute budget. It never opens
 * a mailbox: IMAP refuses it, it has no folders, and the session is strictly send-only.
 *
 * The gateway keys the session by the key's ID where an app password's uses its inbox (session limits, cached logins,
 * revocation: migration 346 notifies bane_protocol_auth with the key's ID).
 */
const RELAY_USER = 'apikey';
/** Whether a password is an API key rather than an app password (four-character groups of hex). */
export const relayPassword = (password: string) => API_KEY.test(password) || inboxKeyBearer.test(password);
/** The key behind a gateway credential ID, or null for an app password. */
const relayKind = (kid: string) => kid.startsWith('key_') ? 'api_key' as const : kid.startsWith('mbk_') ? 'key' as const : null;
type Kind = NonNullable<ReturnType<typeof relayKind>>;

/** The addresses a key for receiving addresses sends from (its addresses and their aliases; never an agent inbox's,
 *  because inbox keys are reply-only to inbound thread authors), for the key row `k`. */
const sendable = sql`SELECT lower(b.address) FROM mailbox_addresses b JOIN mailboxes m ON m.workspace_id=b.workspace_id AND m.id=b.mailbox_id
  WHERE b.workspace_id=k.workspace_id AND (k.mailbox_ids IS NULL OR k.mailbox_ids ? b.mailbox_id) AND m.kind='address'
    AND (m.expires_at IS NULL OR m.expires_at>now()) AND (m.delete_after IS NULL OR m.delete_after>now())
    AND coalesce((m.send_limits->>'perHour')::numeric,1)>0 AND coalesce((m.send_limits->>'perDay')::numeric,1)>0
    AND coalesce((m.send_limits->>'perRecipientPerHour')::numeric,1)>0 AND coalesce((m.send_limits->>'perThreadPer10Minutes')::numeric,1)>0`;
/** An active key allowed to relay over SMTP, as a row `k` with the columns credentialCtes reads. `match` picks it by
 *  hash or ID. `permissions` is projected as `["send"]` so admission treats the SMTP session as strictly send-only.
 *  A workspace key for every domain (domains []) or a child-sender key leaves domain/sender checks to send_admission. */
function relayKey(runtime: Runtime, kind: Kind, match: SQL) {
  const cfg = runtime.config, budget = sql`${cfg.apiRateLimitPerMinute}::int AS max_requests`;
  return kind === 'api_key'
    ? sql`SELECT k.id,k.workspace_id,k.id AS key_id,'["send"]'::jsonb AS permissions,k.domains,k.sender_id,k.expires_at,${budget} FROM api_keys k WHERE ${match} AND k.revoked_at IS NULL
        AND (k.expires_at IS NULL OR k.expires_at>now()) AND k.agent_setup_id IS NULL AND (k.permissions ? 'send' OR k.permissions ? 'manage')
        AND ${cfg.senders ? sql`true` : sql`k.sender_id IS NULL`} AND ${tieAllows(cfg, sql`k.workspace_id`, sql`k.id`, 'api_key')}`
    : sql`SELECT k.id,k.workspace_id,k.id AS key_id,'["send"]'::jsonb AS permissions,'[]'::jsonb AS domains,NULL::text AS sender_id,k.mailbox_ids,k.expires_at,${budget} FROM mailbox_keys k WHERE ${match} AND k.revoked_at IS NULL
        AND (k.expires_at IS NULL OR k.expires_at>now()) AND k.inbox_id IS NULL
        AND k.permissions ? 'send' AND EXISTS (${sendable}) AND ${tieAllows(cfg, sql`k.workspace_id`, sql`k.id`, 'key')}`;
}
const owns = (kind: Kind, addresses: string[]) => kind === 'key'
  ? sql`NOT EXISTS (SELECT FROM unnest(${sql.param(addresses)}::text[]) r WHERE r NOT IN (${sendable}))`
  : sql`(k.domains='[]'::jsonb OR NOT EXISTS (SELECT FROM unnest(${sql.param(addresses)}::text[]) r WHERE NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(k.domains) d WHERE lower(split_part(r,'@',2))=lower(d.value)
        OR right(lower(split_part(r,'@',2)),length(d.value)+1)='.'||lower(d.value))))`;

/** The gateway's principal for an SMTP sign-in with a send-only key, or null. Its senders: the key's domains, or its
 *  addresses; for a key for every domain, or past 1,000 addresses, the gateway leaves the check to submission (anySender). expiresInMs: how long the key
 *  has left, if it expires; the gateway reuses the login and keeps the session open no longer than that. */
export async function relayLogin(runtime: Runtime, user: string, password: string, protocol: 'imap' | 'smtp') {
  if (protocol !== 'smtp' || user.toLowerCase() !== RELAY_USER) return null;
  const kind: Kind = inboxKeyBearer.test(password) ? 'key' : 'api_key';
  const addresses = kind === 'key' ? sql`(SELECT DISTINCT a FROM (${sendable} LIMIT 1001) x(a))` : sql`(SELECT NULL::text a WHERE false)`;
  const { rows: [row] } = await runtime.db.execute(sql`WITH k AS MATERIALIZED (${relayKey(runtime, kind, sql`k.hash=${await digest(password)}`)})
    SELECT k.id AS kid,k.id AS inbox,k.workspace_id AS workspace,coalesce('sponsor:'||w.quota_sponsor,'unsponsored') AS account,
      CASE WHEN s.n<=1000 THEN s.list ELSE '[]'::jsonb END AS addresses,k.domains,${kind === 'api_key' ? sql`k.domains='[]'::jsonb` : sql`s.n>1000`} AS "anySender",'[]'::jsonb AS folders,
      floor(extract(epoch FROM k.expires_at-clock_timestamp())*1000)::float8 AS "expiresInMs"
    FROM k LEFT JOIN workspaces w ON w.id=k.workspace_id
    CROSS JOIN LATERAL (SELECT count(*)::int n,coalesce(jsonb_agg(a ORDER BY a),'[]') list FROM ${addresses} s) s`);
  return row ?? null;
}

/**
 * An SMTP submission with a send-only key, sent as POST /v1/emails/send with that key. In order, so nothing is written
 * for a submission that can't go out: the key is read and charged as one request against its minute budget (refused
 * at once when spent or revoked); the senders are checked; the message is built and its sender's admission checked
 * as sendEmail would, without sending; only then are its attachments uploaded, as the key; and the send is admitted
 * in sendEmail's one statement, which reads the key again (revoked or narrowed meanwhile: refused) but charges nothing
 * more. An envelope past 50 recipients is admitted as one batch of emails of up to 50 each, To and Cc first.
 */
export async function relaySubmit(c: Ctx, p: Submitted) {
  const rt = c.env, kind = relayKind(p.kid)!, table = kind === 'api_key' ? apiKeys : mailboxKeys, raw = stripBlindRecipients(p.raw, true);
  const parsed = await parseSubmission(raw);
  if (!parsed) throw new ApiError(422, 'MIME_LIMIT', 'Message could not be safely parsed.');
  const m = parsed.mail;
  // One From, at most one Sender, and both with the envelope sender inside what the key sends from.
  const { from: sender, senders, to, cc, bcc } = submissionParties(m, p), addresses = senders ?? [];
  const { rows: [key] } = await rt.db.execute<{ workspace_id: string; domains: string[]; sender_id: string | null; owned: boolean; used: number; max_requests: number }>(sql`WITH
    ${credentialCtes(table, relayKey(rt, kind, sql`k.id=${p.kid}`))} SELECT k.workspace_id,k.domains,k.sender_id,${owns(kind, addresses)} AS owned,budget.used,k.max_requests FROM credential k,budget`);
  if (!key) throw new ApiError(403, 'CREDENTIAL_REVOKED', 'Protocol access denied.');
  checkBudget(c, key.used, key.max_requests);
  if (!sender || !senders || !key.owned || senders.some(a => !senderDomainAllowed(key.domains, a.split('@')[1]!)))
    throw new ApiError(403, 'SENDER_NOT_OWNED', 'Send from an address this key may use.');
  const sealed = sealedMime(raw), senderId = key.sender_id ?? undefined;
  // Signed or encrypted raw MIME goes out as written and can carry inline, nested or encrypted parts that bypass
  // parsed.files and structured sender-scoped attachment checks, so refuse sealed passthrough for child-sender keys.
  if (senderId && sealed)
    throw new ApiError(403, 'SENDER_KEY_RESTRICTED', `This key belongs to sender ${senderId}: it cannot send signed or encrypted raw MIME messages. Send them with a workspace key (senderId).`, 'attachments');
  // Signed or encrypted mail goes out as written, its Sender included, so for a workspace key that Sender must be on
  // the From's own host: admission checks no other (another domain or subdomain can be unverified or another sender's).
  const rawSender = m.sender?.address?.toLowerCase();
  if (sealed && kind === 'api_key' && rawSender && rawSender.split('@')[1]! !== sender.split('@')[1]!.toLowerCase())
    throw new ApiError(403, 'SENDER_NOT_OWNED', 'Send from an address this key may use.');
  // Built-in domains send only plain transactional mail without custom headers, foreign Reply-To or attachments;
  // raw signed/encrypted MIME goes out as written and would bypass those checks.
  if (sealed && isBuiltinHost(rt.config, sender.split('@')[1]!))
    throw new ApiError(422, 'SEALED_MAIL_UNAVAILABLE', 'Signed and encrypted mail cannot be sent from the built-in domain. Verify a domain of your own.');
  const mime = sealed ? await sealedPassthrough(rt, key.workspace_id, raw, sender, m.sender?.address) : undefined, files = mime ? [] : parsed.files;
  const senderHeader = mime && rawSender && rawSender !== sender.toLowerCase() ? rawSender : undefined;
  if (files.length > SEND_LIMITS.attachments) throw new ApiError(422, 'VALIDATION_FAILED', `At most ${SEND_LIMITS.attachments} attachments.`, 'attachments');
  const messages = (attachments: string[]) => envelopeParts({ to, cc, bcc }).map(part => ({
    from: sender, ...m.from?.name ? { fromName: m.from.name } : {}, ...part, replyTo: (m.replyTo ?? []).flatMap(a => a.address ? [a.address] : []),
    subject: m.subject || '(no subject)', ...m.text?.trim() ? { text: m.text } : m.html ? {} : { text: ' ' }, ...m.html ? { html: m.html } : {},
    attachments, headers: submittedHeaders(m.headers.map(h => ({ name: h.originalKey, value: h.value }))), ...mime ? { mime } : {}, ...senderHeader ? { senderHeader } : {},
  }));
  const { storeAttachmentBytes } = await wrapModuleLoad(() => import('../sending/mime.js')), { admitRelayed, checkRelayed } = await wrapModuleLoad(() => import('../sending/front-door.js'));
  const a: Actor = { keyId: p.kid, workspaceId: key.workspace_id, permissions: ['send'], domains: key.domains, ...(senderId ? { senderId, senderBound: true as const } : {}) };
  await sendThrough(c, a, undefined, { scheduled: false, tracked: false }, parsed.files.length > 0 || files.length > 0);
  const allRecipients = [...to, ...cc, ...bcc];
  if (files.length) {
    const draft = messages([])[0]!;
    assertBuiltinInput(rt.config, [{ ...draft, attachments: files }]);
    await checkRelayed(rt, a, draft);
    if (kind === 'key') await enforceRelayRecipientLimit(rt.db, key.workspace_id, sender, allRecipients, false);
  }
  // One file decoded at a time, each let go once it is stored (scoped to a.senderId when a.senderBound is set).
  const attachments: string[] = [];
  for (const f of files.map(submittedFile)) attachments.push((await storeAttachmentBytes(rt, a, f, f.bytes(), p.kid)).id);
  // The key as the statement reads it now; its budget was charged above, so the statement charges nothing.
  const senderGuard = kind === 'api_key' ? sql` AND k.sender_id IS NOT DISTINCT FROM ${key.sender_id}::text` : sql``;
  const credential = sql`credential AS MATERIALIZED (${relayKey(rt, kind, sql`k.id=${p.kid}`)}${senderGuard} AND ${owns(kind, addresses)}), budget AS (SELECT 0 AS used)`;
  const [first] = await admitRelayed(rt, messages(attachments), credential, k => {
    const actor: Actor = { keyId: k.id, workspaceId: k.workspace_id, permissions: ['send'], domains: k.domains, ...(senderId ? { senderId, senderBound: true as const } : {}) };
    c.set('actor', actor);
    return actor;
  }, senderId, kind === 'key' ? tx => enforceRelayRecipientLimit(tx, key.workspace_id, sender, allRecipients, true) : undefined);
  return first!;
}
