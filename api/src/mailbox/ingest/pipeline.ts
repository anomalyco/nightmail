import { AsyncLocalStorage } from 'node:async_hooks';
import { receivedMailStore, withMailObjects } from '../objects.js';
import {mimeIndex, type MimePart} from '../mime-index.js';
import {wirePreview} from '../../protocol/preview.js';
import { headWorkspaceRaw, MailRangeError, readWorkspaceRawRange, transferWorkspaceRaw, PARSE_LIMIT, RAW_MESSAGE_LIMIT, type RawObjectHead } from '../mime.js';
import { canLiftLargeMime, decodeLiftedStream, LARGE_MIME_BASE_BYTES, LiftedIntegrityError, matchLiftedAttachments, MAX_MIME_ATTACHMENTS, scanLargeMime, type LiftedPart } from '../mime-lift.js';
import { reserveMemory, runInMemoryScope, type MemoryLease } from '../../core/isolate-memory.js';
import { isSpamVerdict, matchRouting, plusBase } from '../routing-match.js';
import { storeNotice, wakeTargets } from '../inboxes/wake.js';
import { storeIncoming, storeIncomingBatch, type Incoming, type IncomingBatchEntry } from './store.js';
import { mailJson } from '../text.js';
import { platformHosts } from '../../domains/claims.js';
import { receivingPolicy,ingestInput,type IngestInput } from './input.js';
import PostalMime, { addressParser, decodeWords, type Address, type Email } from 'postal-mime';
import { and, eq, sql, type SQL } from 'drizzle-orm';
import { ApiError, lazyModule, ModuleLoadError } from '../../core/errors.js';
import { digest } from '../../core/http.js';
import { errorTypeOf, log } from '../../log.js';
import type { JobBatchItem, JobBatchOutcome, JobContext, JobHandler, Runtime } from '../../core/types.js';
import { JobDeferred, MAX_ATTEMPTS, retryDatabaseFailures, wakeWebhooks } from '../../core/jobs.js';
import { mailAttachments, mailReceipts, type MailAddress, type MailHeader, type Verdicts } from '../../db/mailbox.js';
import { mailboxS3, STAGING_PREFIX, refreshMailboxDns } from '../setup.js';
import { ADDRESS, messageIdListCounted, normalizeMessageId, snippetOf } from '../store.js';
import { INBOUND_ADDRESS_ADDR_LIMIT, INBOUND_ADDRESS_NAME_LIMIT, INBOUND_ADDRESS_STORE_LIMIT } from '../inbound/bounds.js';
import { dmarcForwardable, MX_STORE_MS, mxIdPattern, mxIdTime, type ReceivedNotification } from './receipts.js';
import { scheduleMailRecovery, stagingJobs } from './staging.js';
import { billed } from '../../billing/gate.js';
import { loopHeaderNames } from '../../brand.js';
import { sealStopTokens } from '../../core/capabilities.js';
export { acceptInboundNotification } from './receipts.js';

const loadIngestS3 = lazyModule(() => import('@aws-sdk/client-s3'));
const PARSE_LINE_LIMIT = 120_000; // Covers a full 6 MiB PARSE_LIMIT base64 message (64-76 chars/line) plus headers.
const PARSE_ESCAPE_LIMIT = 131_072; // PostalMime escapeHtml expands [<>"'?&] 6x with per-match callbacks.
const DEGRADED_PARSE_LIMIT = 256 * 1024; // Raw byte cap if postal-mime's internal hook is unavailable.
const BODY_LIMIT = 1_000_000;
const MAX_ATTACHMENTS = MAX_MIME_ATTACHMENTS; // More parts would exhaust the Worker subrequest budget; the message is stored without them.
export const HEADER_LIMIT = 64 * 1024;
const INGEST_OUTAGE_MS = 48 * 3600_000; // Below the 3-day staging lifecycle (mail-controls.ts), with a day to spare.

export const flatten = (list: Address[] | Address | undefined): MailAddress[] => (Array.isArray(list) ? list : list ? [list] : []).flatMap(item => item.group ? item.group : [item])
  .filter(item => typeof item.address === 'string' && item.address.includes('@')).map(item => ({ name: item.name?.trim().slice(0, INBOUND_ADDRESS_NAME_LIMIT) || null, address: item.address!.trim().toLowerCase().slice(0, INBOUND_ADDRESS_ADDR_LIMIT) }));
export const capAddresses = (list: MailAddress[]) => ({ items: list.slice(0, INBOUND_ADDRESS_STORE_LIMIT), count: list.length });
const verdict = (value: { status?: string } | undefined) => typeof value?.status === 'string' ? value.status : undefined;
/**
 * Whether a From field is exactly `address` (lowercase): one literal addr-spec, optionally with a display name. The
 * display parser recovers addresses from malformed text (even multiple angle addresses); identity evidence must not.
 * Support registration (src/support/conversations.ts) applies it to the stored headers too.
 */
const ASCII_VISIBLE = /^[\x21-\x7e]+$/;
/** Matches `protocol/mx.ts`'s `dmarcDomain` and `mailgw`'s `is_domain` (including punycode TLDs and underscores). */
const DMARC_ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@((?:[a-z0-9_-]{1,63}\.)+[a-z0-9_-]{1,63})$/;
export function literalFrom(value: string, address: string) {
  if (!withinFieldLimit(value) || !address || address.includes('=?') || address.includes('?=')) return false;
  const trimmed = value.trim();
  if (trimmed.length === address.length && ASCII_VISIBLE.test(trimmed) && trimmed.toLowerCase() === address) return true;
  const angle = `<${address}>`;
  if (trimmed.length < angle.length) return false;
  const tail = trimmed.slice(-angle.length);
  if (!ASCII_VISIBLE.test(tail) || tail.toLowerCase() !== angle) return false;
  const display = trimmed.slice(0, -angle.length).trim();
  return !/[()<>@,;:\\"\[\]\x00-\x1f\x7f]/.test(display) || /^"(?:[^"\\\x00-\x08\x0a-\x1f\x7f]|\\[^\x00-\x08\x0a-\x1f\x7f])*"$/.test(display);
}
/**
 * Whether an aggregate DKIM PASS can be attributed to `domain`: SES does not say which signature passed, so only a sole
 * DKIM-Signature whose one d= tag is that domain counts. Support registration records it as dkimAligned.
 */
export function soleAlignedSignature(signatures: string[], domain: string) {
  return signatures.length===1 && withinFieldLimit(signatures[0]!) && (()=>{
    const tags=signatures[0]!.split(';').map(t=>t.trim()).filter(t=>/^d\s*=/i.test(t));
    return tags.length===1 && /^d[ \t]*=[ \t]*([^\s]+)$/i.exec(tags[0]!)?.[1]?.toLowerCase()===domain;
  })();
}
/** A header field name as RFC 5322 defines it: printable ASCII but the colon. The parser keeps a name as written, so "From :",
 * "From<TAB>:", a first line that starts with a space or an mbox "From " line would each be a field it doesn't count as a From. */
const FIELD_NAME = /^[\x21-\x39\x3b-\x7e]+$/;
/** One From, and only one: every field name well formed, one From field that is exactly `address`, and SES's own From (when
 * it gave one; the author check requires it) agreeing. */
function singleFrom(email:{headers:{key:string;value:string}[]},address:string,mail:ReceivedNotification['mail'],requireSes=false) {
  if (!email.headers.every(h => FIELD_NAME.test(h.key))) return false;
  const from = email.headers.filter(h => h.key === 'from');
  const sesFrom = mail?.commonHeaders?.from;
  if (requireSes && !sesFrom) return false;
  return from.length===1 && literalFrom(from[0]!.value,address) && (!sesFrom || (sesFrom.length===1 && literalFrom(sesFrom[0]!,address)));
}
// SES authenticates domains, not display names or Reply-To. An aggregate DKIM
// PASS cannot identify which of several differently aligned signatures passed.
function replyAuthorVerified(email:Email|null,address:string,mail:ReceivedNotification['mail'],v:Verdicts){
  if(!email || !ADDRESS.test(address) || !singleFrom(email,address,mail,true))return false;
  if(v.dmarc==='PASS')return true;
  const domain=address.split('@')[1]!,source=mail?.source?.toLowerCase();
  if(v.spf==='PASS' && source && ADDRESS.test(source) && source.split('@')[1]===domain)return true;
  return v.dkim==='PASS' && soleAlignedSignature(email.headers.filter(h=>h.key==='dkim-signature').map(h=>h.value),domain);
}
/**
 * Why the author check refused a message SES's DMARC passed, for the two reasons it is stricter than SES: a header name
 * that isn't well formed, or no From of SES's own (commonHeaders.from). One stable code per reason, logged without
 * addresses or header text, so such refusals can be seen.
 */
export function authorRefusals(email: Email | null, address: string, mail: ReceivedNotification['mail'], v: Verdicts) {
  if (!email || v.dmarc !== 'PASS' || replyAuthorVerified(email, address, mail, v)) return [];
  return [...email.headers.every(h => FIELD_NAME.test(h.key)) ? [] : ['AUTHOR_UNVERIFIED_HEADER_NAME'], ...mail?.commonHeaders?.from ? [] : ['AUTHOR_UNVERIFIED_SES_FROM_MISSING']];
}
function authenticatedFrom(email: Email | null, address: string, mail: ReceivedNotification['mail'], verdicts: Verdicts, ownMx = false) {
  const dmarcPass = verdicts.dmarc === 'PASS', noDmarc = verdicts.dmarc === undefined || verdicts.dmarc === 'GRAY';
  if (!dmarcPass && !(noDmarc && verdicts.dkim === 'PASS')) return false;
  // DKIM signs the bottommost occurrence; the MIME parser reads the first Date. Reject ambiguity.
  if (!email || !ADDRESS.test(address) || email.headers.filter(h => h.key === 'date').length !== 1) return false;
  if(!singleFrom(email,address,mail,ownMx))return false;
  const signatures = email.headers.filter(h => h.key === 'dkim-signature');
  const domain = address.split('@')[1];
  // DMARC through SPF authenticates this delivery. If it could instead be a replay of a
  // passing DKIM signature, do not trust an unsigned Date even when DMARC passed.
  const envelope = mail?.source?.toLowerCase();
  // SES: DMARC passed without a passing DKIM verdict, so through SPF. Our own mail server's DKIM verdict is GRAY for a
  // signature by a subdomain of the From domain, which DMARC still accepts, so for its mail SPF is aligned only by the envelope.
  const failedDkim = !ownMx && (verdicts.dkim === 'FAIL' || verdicts.dkim === 'GRAY');
  const alignedSpf = verdicts.spf === 'PASS' && (failedDkim || (envelope && ADDRESS.test(envelope) && envelope.split('@')[1] === domain));
  // With no signature DMARC passed through SPF; for our own mail server's mail its SPF verdict says so.
  if (dmarcPass && (alignedSpf || (!signatures.length && verdicts.dkim !== 'PASS' && (!ownMx || verdicts.spf === 'PASS')))) return true;
  // SES doesn't identify the passing signature. With DMARC, require every candidate to
  // cover the date. Without DMARC, only a sole, strictly aligned signature is attributable.
  if (!signatures.length || (!dmarcPass && signatures.length !== 1)) return false;
  return signatures.every(({value}) => {
    if (!withinFieldLimit(value)) return false;
    const tags = value.split(';').map(tag => tag.trim());
    const signed = tags.filter(tag => /^h\s*=/i.test(tag));
    const headers = signed.length === 1 && /^h[ \t]*=[ \t]*(.+)$/.exec(signed[0]!)?.[1]?.toLowerCase().split(':').map(name => name.trim());
    if (!headers || !headers.includes('from') || !headers.includes('date')) return false;
    const domains = tags.filter(tag => /^d\s*=/i.test(tag));
    return dmarcPass || (domains.length === 1 && /^d[ \t]*=[ \t]*([^\s]+)$/.exec(domains[0]!)?.[1]?.toLowerCase() === domain);
  });
}
const cap = (value: string | undefined | null) => value && value.length > BODY_LIMIT ? { value: value.slice(0, BODY_LIMIT), truncated: true } : { value: value ?? null, truncated: false };
export type ParsedMailBody = {
  text: string | null;
  html: string | null;
  snippet: string;
  bodyTruncated: boolean;
  mime: ReturnType<typeof mimeIndex>;
  headers: MailHeader[];
  status: 'received' | 'unparsed';
  inReplyTo: string | null;
  references: string[];
  referencesCount: number;
  replyTo: MailAddress[];
  replyToCount: number;
  sentAt: string | null;
};
/** Shared parsed-body projection used by inbound receipt ingest and IMAP APPEND. */
export function extractParsedBody(email: Email | null, raw: Uint8Array | null, skipAttachments = false, index?: MimePart | null): ParsedMailBody {
  const status = email ? 'received' : 'unparsed';
  // Withhold quoted forward stop tokens before capping or building the snippet so readers never see them (or a prefix).
  const text = cap(email?.text ? sealStopTokens(email.text) : email?.text), html = cap(email?.html ? sealStopTokens(email.html) : email?.html);
  const refs = messageIdListCounted(email?.references);
  const replyToList = capAddresses(flatten(email?.replyTo));
  // The store reads years 1 to 9999. A Date header outside them says nothing about when the mail was sent.
  const sentMs = email?.date ? Date.parse(email.date) : NaN;
  const sentAt = sentMs >= -62135596800000 && sentMs <= 253402300799999 ? new Date(sentMs).toISOString() : null;
  return {
    text: text.value,
    html: html.value,
    snippet: snippetOf(text.value, html.value),
    bodyTruncated: text.truncated || html.truncated || status === 'unparsed' || skipAttachments,
    mime: email ? (index !== undefined ? index : raw ? mimeIndex(raw) : null) : null,
    headers: headersOf(email),
    status,
    inReplyTo: normalizeMessageId(email?.inReplyTo),
    references: refs.items,
    referencesCount: refs.count,
    replyTo: replyToList.items,
    replyToCount: replyToList.count,
    sentAt,
  };
}
// Forward only if each Auto-Submitted field has an allowed keyword and well-formed parameters (RFC 3834).
// A quoted or encoded keyword, an unfinished comment or a malformed parameter cannot establish eligibility.
function forwardableAutoSubmitted(raw: string) {
  if (/[\x00-\x08\x0a-\x1f\x7f]/.test(raw)) return false;
  const [keyword = '', ...params] = splitStructuredField(stripHeaderComments(raw, true));
  if (!/^(?:no|auto-generated|auto-notified)$/i.test(trimWsp(keyword))) return false;
  const token = /^[a-z0-9!#$%&'*+.^_`{|}~-]+$/i;
  return params.every(param => {
    const eq = param.indexOf('=');
    if (eq < 1 || !token.test(trimWsp(param.slice(0, eq)))) return false;
    const value = trimWsp(param.slice(eq + 1));
    return token.test(value) || /^"(?:[^"\\]|\\.)*"$/.test(value);
  });
}
const deliveryReport = /^(?:global-)?(?:delivery-status|disposition-notification)$/i;
function forwardLoopOrAutoReply(key: string, value: string) {
  if (loopHeaderNames.includes(key) || key === 'x-autoreply' || key === 'x-autorespond' || key === 'x-failed-recipients') return true;
  if (key === 'return-path') return /^<[ \t]*>$/.test(trimWsp(stripHeaderComments(value)));
  if (key === 'auto-submitted') return !forwardableAutoSubmitted(value);
  if (key === 'precedence') return /^(?:auto[-_]reply|junk)$/.test(parseStructuredField(value).value);
  if (key !== 'content-type') return false;
  const type = parseStructuredField(value);
  if (type.value.startsWith('message/')) return deliveryReport.test(type.value.slice('message/'.length));
  return type.value === 'multipart/report' && type.params.getAll('report-type').some(report => deliveryReport.test(report));
}
/** Ingest records verdicts.forwardEligible from every top-level field (including duplicates), before headers are
 * cropped for storage. A forward reads that decision and rechecks DMARC. */
export function forwardEligibility(message: Pick<Incoming, 'status' | 'spam' | 'verdicts' | 'sesMessageId' | 'fromAddress'>, headers: readonly { key: string; value: string }[]) {
  if (message.status !== 'received' || message.spam || message.verdicts?.virus !== 'PASS' || !dmarcForwardable(message.verdicts.dmarc, message.sesMessageId)
    || /^(?:mailer-daemon|postmaster)(?:@|$)/i.test(message.fromAddress ?? '') || headers.length >= 200) return false;
  let hops = 0;
  for (const h of headers) {
    const key = h.key.toLowerCase();
    if (key === 'received' && ++hops >= 25) return false;
    if (forwardLoopOrAutoReply(key, h.value)) return false;
  }
  return true;
}
export function headersOf(email: Email | null): MailHeader[] {
  const out: MailHeader[] = []; let size = 0;
  for (const header of email?.headers ?? []) { if (header.key==='bcc' || header.key==='resent-bcc') continue; size += header.originalKey.length + header.value.length; if (size > HEADER_LIMIT || out.length >= 200) break; out.push({ name: header.originalKey, value: header.value }); }
  return out;
}
const AUTOMATED_HEADERS = new Set(['auto-submitted', 'precedence', 'x-autoreply', 'x-autorespond', 'content-type', 'from']);
const RAW_HEADER_SCAN_LIMIT = 2 * 1024 * 1024;
const RAW_HEADER_FIELD_LIMIT = 16 * 1024;
const utf8 = new TextEncoder();
// UTF-16 length bounds UTF-8 bytes from below and a third of them from above, so encoding only runs in the narrow middle band.
const withinFieldLimit = (value: string) => value.length * 3 <= RAW_HEADER_FIELD_LIMIT || (value.length <= RAW_HEADER_FIELD_LIMIT && utf8.encode(value).byteLength <= RAW_HEADER_FIELD_LIMIT);
const rawHeaderDecoder = new TextDecoder('utf-8', { ignoreBOM: true });
let incompleteAutomatedHeaderScans = 0;
const trimWsp = (s: string) => {
  let a = 0, b = s.length;
  while (a < b && (s.charCodeAt(a) === 32 || s.charCodeAt(a) === 9)) a++;
  while (b > a && (s.charCodeAt(b - 1) === 32 || s.charCodeAt(b - 1) === 9)) b--;
  return s.slice(a, b);
};
function unfoldHeaderValue(s: string): string {
  const parts: string[] = [];
  let copyFrom = 0, i = 0;
  while (i < s.length) {
    const c = s.charCodeAt(i);
    if (c !== 13 && c !== 10) { i++; continue; }
    if (i > copyFrom) parts.push(s.slice(copyFrom, i));
    while (i < s.length && s.charCodeAt(i) === 13) i++;
    if (i < s.length && s.charCodeAt(i) === 10) i++;
    else if (i < s.length) parts.push(' ');
    copyFrom = i;
  }
  if (copyFrom === 0) return trimWsp(s);
  if (copyFrom < s.length) parts.push(s.slice(copyFrom));
  return trimWsp(parts.join(''));
}
function stripHeaderComments(input: string, strict = false): string {
  let out = '', depth = 0, commentStart = 0, quote = false, esc = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (esc) { if (depth === 0) out += ch; esc = false; continue; }
    if (ch === '\\' && (quote || depth > 0)) { esc = true; if (depth === 0) out += ch; continue; }
    if (depth === 0 && ch === '"') { quote = !quote; out += ch; continue; }
    if (!quote) {
      if (ch === '(') {
        // A comment separates tokens: n(comment)o is not the keyword "no".
        if (depth === 0) { commentStart = i; if (strict) out += ' '; }
        depth++;
        continue;
      }
      if (ch === ')' && depth > 0) { depth--; continue; }
    }
    if (depth === 0) out += ch;
  }
  if (strict && (depth || quote)) return '';
  return depth === 0 || input.indexOf(';', commentStart) < 0 ? out : input;
}
function unquoteMimeToken(s: string): string {
  const t = trimWsp(s);
  return t.length >= 2 && t.startsWith('"') && t.endsWith('"') ? t.slice(1, -1).replace(/\\([\s\S])/g, '$1') : t;
}
function splitStructuredField(cleaned: string) {
  const parts: string[] = [];
  let cur = '', quote = false, esc = false;
  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i]!;
    if (esc) { cur += ch; esc = false; continue; }
    if (quote && ch === '\\') { cur += ch; esc = true; continue; }
    if (ch === '"') { quote = !quote; cur += ch; continue; }
    if (!quote && ch === ';') { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}
function parseStructuredField(raw: string) {
  const parts = splitStructuredField(stripHeaderComments(raw));
  const decodedHead = trimWsp(decodeWords(unquoteMimeToken(parts[0] ?? '')));
  const semi = decodedHead.indexOf(';');
  const value = (semi < 0 ? decodedHead : trimWsp(decodedHead.slice(0, semi))).toLowerCase();
  // get() keeps automated()'s first-value semantics; forwarding checks every report-type with getAll().
  const params = new URLSearchParams();
  for (let i = 1; i < parts.length; i++) {
    const p = parts[i]!, eq = p.indexOf('=');
    if (eq < 0) continue;
    const k = trimWsp(p.slice(0, eq)).toLowerCase();
    if (k) params.append(k, trimWsp(decodeWords(unquoteMimeToken(p.slice(eq + 1)))).toLowerCase());
  }
  return { value, params };
}
function rawAutomatedHeaders(raw: Uint8Array): Map<string, string> | null {
  const out = new Map<string, string>();
  const head = raw.subarray(0, Math.min(raw.byteLength, RAW_HEADER_SCAN_LIMIT));
  let pos = 0, ended = false, capped = false;
  while (pos < head.byteLength) {
    const start = pos;
    let nl = head.indexOf(10, pos);
    const lineEnd = nl < 0 ? head.byteLength : nl;
    let firstEnd = lineEnd;
    while (firstEnd > pos && head[firstEnd - 1] === 13) firstEnd--;
    if (firstEnd === pos) { ended = nl >= 0; break; }
    if (nl < 0 && raw.byteLength > head.byteLength) break;
    pos = nl < 0 ? head.byteLength : nl + 1;
    let foldTruncated = false;
    while (pos < head.byteLength && (head[pos] === 32 || head[pos] === 9)) {
      nl = head.indexOf(10, pos);
      if (nl < 0 && raw.byteLength > head.byteLength) { foldTruncated = true; break; }
      pos = nl < 0 ? head.byteLength : nl + 1;
    }
    if (foldTruncated) break;
    let k = start;
    while (k < firstEnd && (head[k] === 32 || head[k] === 9)) k++;
    let key = '';
    while (k < pos && key.length <= 14) {
      const b = head[k]!;
      if (b === 58 || b === 32 || b === 9 || b === 13 || b === 10) break;
      key += String.fromCharCode(b >= 65 && b <= 90 ? b + 32 : b);
      k++;
    }
    if (!AUTOMATED_HEADERS.has(key) || out.has(key)) continue;
    while (k < pos) {
      if (head[k] === 32 || head[k] === 9 || head[k] === 10) { k++; continue; }
      if (head[k] === 13) {
        let cr = k;
        while (cr < pos && head[cr] === 13) cr++;
        if (cr < pos && head[cr] === 10) { k = cr + 1; continue; }
      }
      break;
    }
    if (k >= pos || head[k] !== 58) continue;
    let v = k + 1;
    while (v < pos && (head[v] === 32 || head[v] === 9 || head[v] === 13 || head[v] === 10)) {
      if (head[v] === 13) {
        let cr = v;
        while (cr < pos && head[cr] === 13) cr++;
        if (cr < pos && head[cr] === 10) { v = cr + 1; continue; }
        v = cr;
        continue;
      }
      v++;
    }
    if (pos - v > RAW_HEADER_FIELD_LIMIT) { capped = true; break; }
    out.set(key, unfoldHeaderValue(rawHeaderDecoder.decode(head.subarray(v, pos))));
  }
  return ended && !capped ? out : null;
}
function automated(email: Email | null, raw: Uint8Array, from: string) {
  let fallback: Map<string, string> | null = null;
  if (!email) {
    fallback = rawAutomatedHeaders(raw);
    if (!fallback) {
      log('warn', { code: 'MAILBOX_AUTOMATED_HEADER_SCAN_INCOMPLETE', count: ++incompleteAutomatedHeaderScans });
      return false;
    }
  }
  let parsedCapped = false;
  const header = (name: string) => {
    if (!email) return fallback!.get(name) ?? '';
    const value = email.headers.find(item => item.key === name)?.value ?? '';
    if (withinFieldLimit(value)) return value;
    parsedCapped = true;
    return '';
  };
  const auto = parseStructuredField(header('auto-submitted')).value;
  const precedence = parseStructuredField(header('precedence')).value;
  const contentType = parseStructuredField(header('content-type'));
  const report = contentType.value === 'multipart/report' && /^(?:(?:global-)?delivery-status|(?:global-)?disposition-notification)$/.test(contentType.params.get('report-type') ?? '');
  const xAutoreply = trimWsp(decodeWords(stripHeaderComments(header('x-autoreply'))));
  const xAutorespond = trimWsp(decodeWords(stripHeaderComments(header('x-autorespond'))));
  const rawFrom = fallback?.get('from') ?? '';
  const rawSenders = rawFrom ? flatten(addressParser(rawFrom)).map(item => item.address) : [];
  const daemonSender = /^(?:mailer-daemon|postmaster)@/.test(from) || rawSenders.some(addr => /^(?:mailer-daemon|postmaster)@/.test(addr));
  if ((auto !== '' && auto !== 'no') || /^(?:bulk|junk|list|auto[-_]reply)$/.test(precedence) || !!xAutoreply || !!xAutorespond || daemonSender || report) return true;
  if (parsedCapped) log('warn', { code: 'MAILBOX_AUTOMATED_HEADER_SCAN_INCOMPLETE', count: ++incompleteAutomatedHeaderScans });
  return false;
}
const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
const HEADER_LINES = 256, TOTAL_HEADER_LINES = 2048, TOTAL_HEADER_LIMIT = 256 * 1024, MIME_DEPTH = 12, MIME_PARSE_MS = 1000;
const RFC822_DEPTH = 4, MIME_PARTS = 200, FORWARDED_ADDRESSES = 256;
// Receipt diagnostics are a closed set. Neither parser errors nor any part of the message belong in the log.
const receiptLimits = {
  size_limit: PARSE_LIMIT, line_limit: PARSE_LINE_LIMIT, header_lines: HEADER_LINES, header_bytes: HEADER_LIMIT,
  total_header_lines: TOTAL_HEADER_LINES, total_header_bytes: TOTAL_HEADER_LIMIT, mime_depth: MIME_DEPTH,
  rfc822_depth: RFC822_DEPTH, part_count: MIME_PARTS, forwarded_addresses: FORWARDED_ADDRESSES,
  escape_limit: PARSE_ESCAPE_LIMIT, degraded_size_limit: DEGRADED_PARSE_LIMIT, parse_timeout: MIME_PARSE_MS,
  parser_error: undefined, memory: undefined, structure: undefined, integrity: undefined,
};
type MimeReason = keyof typeof receiptLimits;
class MimeLimit extends RangeError {
  constructor(readonly reason: MimeReason) { super(reason); }
}
type HeaderCounts = { lines: number; bytes: number };
// Use the same checks for the wire preflight and the parser's decoded parts (including forwarded mail).
function countHeaderLine(part: HeaderCounts, total: HeaderCounts, bytes: number) {
  if (++part.lines > HEADER_LINES) throw new MimeLimit('header_lines');
  if ((part.bytes += bytes) > HEADER_LIMIT) throw new MimeLimit('header_bytes');
  if (++total.lines > TOTAL_HEADER_LINES) throw new MimeLimit('total_header_lines');
  if ((total.bytes += bytes) > TOTAL_HEADER_LIMIT) throw new MimeLimit('total_header_bytes');
}
function checkMimeLimits(raw: Uint8Array, lineLimit: number) {
  let lines = 0, start = 0, headers = true;
  const part = { lines: 0, bytes: 0 }, total = { lines: 0, bytes: 0 };
  const boundaries: string[] = [];
  const declared = new Set<string>();
  while (start < raw.length) {
    const lf = raw.indexOf(10, start), end = lf < 0 ? raw.length : lf;
    if (++lines > lineLimit) throw new MimeLimit('line_limit');
    const length = end-start-(end>start && raw[end-1] === 13 ? 1 : 0);
    // Conservative preflight of possible RFC 2046 delimiters, without decoding
    // headers or bodies. Parser-side limits below remain authoritative for
    // noncanonical syntax, attached messages and transfer encodings.
    let matched = false;
    if (declared.size && raw[start]===45 && raw[start+1]===45 && length>=3 && length<=76) {
      const delimiter=String.fromCharCode(...raw.subarray(start+2,start+length)).trimEnd();
      const closing=delimiter.endsWith('--'), key=closing?delimiter.slice(0,-2):delimiter;
      const index=boundaries.lastIndexOf(key);
      if (declared.has(key)) {
        if (index>=0) boundaries.length=index+(closing?0:1);
        else if (!closing && boundaries.push(key)>MIME_DEPTH) throw new MimeLimit('mime_depth');
        headers=!closing; matched=true;
        if (!closing) { part.lines = 0; part.bytes = 0; }
      }
    }
    if (!matched && headers) {
      headers = length>0;
      if (headers) countHeaderLine(part, total, end - start + 1);
      if (headers && length<=1024 && [32,9,67,99].includes(raw[start]!)) {
        const field=String.fromCharCode(...raw.subarray(start,start+length));
        if (/^(?:content-type:|[ \t])/i.test(field)) {
          const boundary=/(?:;|^[ \t])\s*boundary\s*=\s*(?:"([^"\r\n]{1,70})"|([^;\s]{1,70}))/i.exec(field);
          if (boundary) declared.add((boundary[1]??boundary[2])!);
        }
      }
    }
    start = end + 1;
  }
}
function countEscaped(value: string | undefined, count: number) {
  if (!value) return count;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 63 && (c === 60 || c === 62 || c === 34 || c === 39 || c === 63 || c === 38) && ++count > PARSE_ESCAPE_LIMIT) return count;
  }
  return count;
}
function countAddressesEscaped(list: Address[] | undefined, count: number): number {
  for (const addr of list ?? []) {
    if (addr.group) {
      count = countEscaped(addr.name, count);
      if (count <= PARSE_ESCAPE_LIMIT) count = countAddressesEscaped(addr.group, count);
    } else {
      count = countEscaped(addr.address, count);
      if (count <= PARSE_ESCAPE_LIMIT) count = addr.name ? countEscaped(addr.name, count) : countEscaped(addr.address, count + 2);
    }
    if (count > PARSE_ESCAPE_LIMIT) return count;
  }
  return count;
}
function countHeaderEscaped(msg: Email, count: number) {
  if (msg.from) { count = countAddressesEscaped([msg.from], count); if (count > PARSE_ESCAPE_LIMIT) return count; }
  if (msg.subject) { count = countEscaped(msg.subject, count); if (count > PARSE_ESCAPE_LIMIT) return count; }
  if (msg.date) {
    count = countEscaped(msg.date, count);
    if (count <= PARSE_ESCAPE_LIMIT && Number.isNaN(Date.parse(msg.date))) count = countEscaped(msg.date, count);
    if (count > PARSE_ESCAPE_LIMIT) return count;
  }
  for (const list of [msg.to, msg.cc, msg.bcc]) if (list?.length) { count = countAddressesEscaped(list, count); if (count > PARSE_ESCAPE_LIMIT) return count; }
  return count;
}
type InternalEntry = { type: 'text'; value: string } | { type: 'subMessage'; value: Email };
type InternalParser = { textTypes: Set<string>; textMap: Map<unknown, { plain?: InternalEntry[]; html?: InternalEntry[] }> };
const mimeBudget = (ms=MIME_PARSE_MS) => ({ count: 0, headers: { lines: 0, bytes: 0 }, partHeaders: new WeakMap<object, HeaderCounts>(), lines: 0, deadline: performance.now() + ms });
const escapeBudgetStore = new AsyncLocalStorage<ReturnType<typeof mimeBudget>>();
const postalProto = PostalMime.prototype as unknown as {
  parse?: (this: unknown, buf: unknown) => Promise<Email>;
  processLine?: (this: { currentNode: { state: string } }, line: Uint8Array, br: Uint8Array, final: boolean) => Promise<void>;
  renderTextContent?: (this: InternalParser) => void;
};
const origParse = postalProto.parse;
const origLine = postalProto.processLine;
const origRenderTextContent = postalProto.renderTextContent;
let escapeGuardWarned = false;
function warnMissingEscapeGuard() {
  if (escapeGuardWarned) return;
  escapeGuardWarned = true;
  log('warn', { code: 'MAILBOX_MIME_ESCAPE_GUARD_UNAVAILABLE' });
}
const guardedRenderTextContent = function (this: InternalParser) {
  if (this.textTypes.has('html')) {
    const budget = escapeBudgetStore.getStore() ?? { count: 0 };
    let count = budget.count;
    for (const entry of this.textMap.values()) {
      const own = entry.html;
      for (const item of own || entry.plain || []) {
        count = item.type === 'subMessage' ? countHeaderEscaped(item.value, count) : !own ? countEscaped(item.value, count) : count;
        if (count > PARSE_ESCAPE_LIMIT) { budget.count = count; throw new MimeLimit('escape_limit'); }
      }
    }
    budget.count = count;
  }
  return origRenderTextContent!.call(this);
};
const escapeGuardInstalled = (() => {
  try {
    if (typeof origParse !== 'function' || typeof origLine !== 'function' || typeof origRenderTextContent !== 'function') return false;
    const probe = new PostalMime() as unknown as Partial<InternalParser>;
    if (!(probe.textTypes instanceof Set) || !(probe.textMap instanceof Map)) return false;
    postalProto.parse = function (buf: unknown) {
      return escapeBudgetStore.getStore() ? origParse.call(this, buf) : escapeBudgetStore.run(mimeBudget(), () => origParse.call(this, buf));
    };
    // Use the parser's own boundary recognition, including decoded nested mail.
    // Give workerd a scheduling point; its clock does not advance in pure JS.
    postalProto.processLine = async function (line, br, final) {
      const budget = escapeBudgetStore.getStore();
      if (budget) {
        if (this.currentNode.state === 'header' && line.length) {
          let part = budget.partHeaders.get(this.currentNode);
          if (!part) { part = { lines: 0, bytes: 0 }; budget.partHeaders.set(this.currentNode, part); }
          countHeaderLine(part, budget.headers, line.length + (br?.length ?? 0));
        }
        if (++budget.lines % 2048 === 0) await new Promise(resolve => setTimeout(resolve, 0));
        if (performance.now() >= budget.deadline) throw new MimeLimit('parse_timeout');
      }
      return origLine.call(this, line, br, final);
    };
    postalProto.renderTextContent = guardedRenderTextContent;
    return true;
  } catch {
    return false;
  }
})();
if (!escapeGuardInstalled) warnMissingEscapeGuard();
export const isPostalMimeEscapeGuardInstalled = () => escapeGuardInstalled && postalProto.renderTextContent === guardedRenderTextContent;
/** A mail app's SMTP submission on the wire: 25 MiB of attachments (SEND_LIMITS.attachmentBytes), base64 with line
 * breaks, is about 34.3 MiB, and the rest leaves room for its text and headers. The gateway advertises it as SIZE. */
export const SMTP_WIRE_LIMIT=36*1024*1024;
/** What the parser reads of a submission at once: submission-mime.ts lifts attachments out of larger ones. */
export const SUBMISSION_PARSE_LIMIT=8*1024*1024;
export async function parseInboundMime(raw: Uint8Array, mode:'receipt'|'submission'='receipt'): Promise<Email | null> {
  const result = await parseMime(raw, mode);
  return typeof result === 'string' ? null : result;
}
async function parseMime(raw: Uint8Array, mode:'receipt'|'submission'='receipt'): Promise<Email | MimeReason> {
  const submission=mode==='submission',budget=mimeBudget(submission?5000:MIME_PARSE_MS);
  if (raw.byteLength > (submission?SUBMISSION_PARSE_LIMIT:PARSE_LIMIT)) return 'size_limit';
  try {
    checkMimeLimits(raw, submission ? 150_000 : PARSE_LINE_LIMIT);
    if (!isPostalMimeEscapeGuardInstalled()) {
      warnMissingEscapeGuard();
      if (raw.byteLength > DEGRADED_PARSE_LIMIT) return 'degraded_size_limit';
    }
    const mail = await escapeBudgetStore.run(budget, () => PostalMime.parse(raw, {
      attachmentEncoding: 'arraybuffer', maxHeadersSize: TOTAL_HEADER_LIMIT, maxNestingDepth: MIME_DEPTH,
      maxRfc822NestingDepth: RFC822_DEPTH, maxPartCount: MIME_PARTS, maxForwardedAddresses: FORWARDED_ADDRESSES,
    }));
    if (performance.now() >= budget.deadline) throw new MimeLimit('parse_timeout');
    return mail.attachments.some(a=>a.rfc822DepthExceeded) ? 'rfc822_depth' : mail;
  } catch (error) {
    if (submission && performance.now() >= budget.deadline) throw new ApiError(503,'MIME_BUSY','Submission parser timed out.',undefined,true);
    if (error instanceof MimeLimit) return error.reason;
    switch ((error as { code?: unknown } | null)?.code) {
      case 'EMAXNESTINGDEPTH': return 'mime_depth';
      case 'EMAXHEADERSIZE': return 'total_header_bytes';
      case 'EMAXPARTCOUNT': return 'part_count';
      case 'EMAXFORWARDEDADDRESSES': return 'forwarded_addresses';
      default: return 'parser_error';
    }
  }
}

const isMemoryBusy = (error: unknown) => error instanceof ApiError && (error.code === 'ISOLATE_MEMORY_BUSY' || error.code === 'MEMORY_CONCURRENCY_LIMIT');
const shouldFallbackRange = (error: unknown, attempts: number): boolean => {
  if (error instanceof LiftedIntegrityError) return true;
  if (error instanceof MailRangeError && attempts >= 2) return true;
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof LiftedIntegrityError || (cause instanceof MailRangeError && attempts >= 2);
};
const LARGE_MIME_WAIT_MS = 5_000;
const LARGE_MIME_SCAN_MS = 5_000;
const MiB = 1024 * 1024;
export type LargeParsedMime = { mail: Email; index: MimePart; lifted: (LiftedPart | null)[] };
type LargeMimeInput = {
  prefix: Uint8Array;
  sizeBytes: number;
  readRange: (offset: number, length: number) => Promise<ReadableStream<Uint8Array>>;
  workspaceId?: string;
};
/**
 * Parses a > PARSE_LIMIT (up to RAW_MESSAGE_LIMIT = 40 MiB) Bcc-scrubbed inbound message in bounded memory by scanning
 * the wire stream into a <= PARSE_LIMIT skeleton with attachments >= 64 KiB lifted out, then parsing only the skeleton
 * with parseInboundMime. Peak reservation: 4 MiB for typical small-body mail; at most skeleton * 6 + 4 MiB (40 MiB for
 * a 6 MiB skeleton, inside isolateWorkingBytes = 64 MiB and maxWorkspaceBytes = 60 MiB). Returns null (caller stores as
 * unparsed) on un-liftable/malformed structure, > MAX_ATTACHMENTS, or isolate memory pressure; throws only on I/O errors.
 */
export async function parseLargeInboundMime(input: LargeMimeInput): Promise<LargeParsedMime | null> {
  const result = await parseLargeMime(input);
  return typeof result === 'string' ? null : result;
}
async function parseLargeMime(input: LargeMimeInput): Promise<LargeParsedMime | MimeReason> {
  if (input.sizeBytes > RAW_MESSAGE_LIMIT || canLiftLargeMime(input.prefix, HEADER_LIMIT) === null) return 'size_limit';
  let lease: Awaited<ReturnType<typeof reserveMemory>>;
  try {
    lease = await reserveMemory(LARGE_MIME_BASE_BYTES, { route: 'mailbox.ingest.large', workspaceId: input.workspaceId, maxWaitMs: LARGE_MIME_WAIT_MS });
  } catch (error) {
    if (isMemoryBusy(error)) return 'memory';
    throw error;
  }
  let held = LARGE_MIME_BASE_BYTES, memoryDenied = false;
  try {
    const scanInput = {
      prefix: input.prefix,
      sizeBytes: input.sizeBytes,
      readRange: input.readRange,
      onProgress: () => {
        if (lease.released) { memoryDenied = true; return false; }
        lease.touch();
        return true;
      },
      options: {
        skeletonLimit: PARSE_LIMIT,
        maxAttachments: MAX_ATTACHMENTS,
        maxDepth: MIME_DEPTH,
        maxRfc822Depth: RFC822_DEPTH,
        maxNodes: MIME_PARTS,
        maxHeaderBytes: HEADER_LIMIT,
        maxHeaderLines: HEADER_LINES,
        maxTotalHeaderBytes: TOTAL_HEADER_LIMIT,
        maxTotalHeaderLines: TOTAL_HEADER_LINES,
        hashLifted: true,
        requireLiftableRoot: true,
        maxScanMs: LARGE_MIME_SCAN_MS,
        maxActiveMs: LARGE_MIME_SCAN_MS,
        onSkeletonGrow: (bytes: number) => {
          if (lease.released) { memoryDenied = true; return false; }
          // 2x covers the 64 KiB slabs plus the contiguous skeleton buffer during finish(), plus 2 MiB scratch/chunk.
          const need = Math.max(LARGE_MIME_BASE_BYTES, bytes * 2 + 2 * MiB);
          if (need <= held) return true;
          if (!lease.tryResize(need)) { memoryDenied = true; return false; }
          held = need;
          return true;
        },
      },
    };
    input.prefix = new Uint8Array(0);
    const scanned = await scanLargeMime(scanInput);
    if (!scanned) return memoryDenied || lease.released ? 'memory' : 'structure';
    if (lease.released) return 'memory';
    // PostalMime peaks around 5.3x on a 6 MiB HTML skeleton (measured ~31.5 MiB); reserve 6x + 4 MiB (max 40 MiB).
    const parseNeed = Math.max(LARGE_MIME_BASE_BYTES, scanned.skeleton.byteLength * 6 + 4 * MiB);
    if (parseNeed > held) {
      if (!lease.tryResize(parseNeed)) return 'memory';
      held = parseNeed;
    }
    if (lease.released) return 'memory';
    let skeleton: Uint8Array | null = scanned.skeleton;
    scanned.skeleton = new Uint8Array(0);
    const mail = await runInMemoryScope(held, () => parseMime(skeleton!), () => lease.touch());
    skeleton = null;
    if (lease.released) return 'memory';
    if (typeof mail === 'string') return mail;
    const lifted = matchLiftedAttachments(mail, scanned.lifted, scanned.nonce, MAX_ATTACHMENTS);
    if (!lifted) return 'structure';
    return { mail, index: scanned.index, lifted };
  } finally {
    lease.release();
  }
}

// A terminal write settles the receipt only as this attempt claimed it: still pending, with the same
// recipients. A reopen while the job ran holds the receipt until the job ends (155), and a stale or
// lapsed attempt must not retire the newer recipients. A failure also names the claim (settled_by):
// the database fails a pending receipt only for its running job on that lease (164).
const claimedBy=(recipients:string[])=>sql`${mailReceipts.status}='pending' AND ${mailReceipts.recipients}=${JSON.stringify(recipients)}::jsonb`;
const claimToken=(job:JobContext)=>`${job.id}|${job.leaseFence??''}`;
// Billing's receive hold (an enforced prepaid workspace unpaid for 7 days): the raw message is parked under held/ in the
// same pool bucket, with no lifecycle rule, and the receipt waits as held/BILLING_HOLD until a credit releases it
// (billing_release_receive_holds). Decided by the reservation, before anything is copied to the workspace.
const HELD_PREFIX='held/';
/** The latest time our own mail server may have written a staged object (protocol/mx.ts). A later one is not the message
 *  its receipt names: it is read as missing. Undefined for any other object. */
const stagedBy=(sourceKey:string,mid:string)=>{const made=sourceKey.startsWith(STAGING_PREFIX)?mxIdTime(mid):null;return made===null?undefined:new Date(made+MX_STORE_MS);};
const rewritten=(error:unknown,notAfter?:Date)=>notAfter && error instanceof Error && (error.name==='PreconditionFailed' || (error as {$metadata?:{httpStatusCode?:number}}).$metadata?.httpStatusCode===412)
  ? new ApiError(404,'RAW_MESSAGE_MISSING','The staging object is missing.') : error;
/** Parks a receipt for billing: copies the raw message to held/ (unless it is already there), then one statement. */
async function parkHeld(runtime:Runtime,s3:S3,receipt:IngestInput,sourceKey:string,workspaceId:string,sesMessageId:string){
  const notAfter=stagedBy(sourceKey,sesMessageId);
  try {
    if(!sourceKey.startsWith(HELD_PREFIX)){
      const {CopyObjectCommand}=await loadIngestS3();
      await s3.send(new CopyObjectCommand({Bucket:receipt.bucket,Key:HELD_PREFIX+sesMessageId,CopySource:`${receipt.bucket}/${sourceKey}`,CopySourceIfMatch:receipt.notification.stagingEtag as string|undefined,...notAfter && {CopySourceIfUnmodifiedSince:notAfter},TaggingDirective:'REPLACE'}));
    }
  } catch (failure) {
    const error=rewritten(failure,notAfter);
    if (error instanceof ApiError) throw error;
    if (error instanceof ModuleLoadError) throw error;
    if (error instanceof Error && ['NoSuchKey','NotFound'].includes(error.name)) throw new ApiError(404,'RAW_MESSAGE_MISSING','The staging object is missing.');
    throw new ApiError(503,'MAILBOX_HOLD_UNAVAILABLE','The received message could not be parked for the billing hold; retrying.',undefined,true);
  }
  // Nothing is parsed, stored, metered or delivered. The window bytes reserved for it stay reserved for the release.
  await runtime.db.execute(sql`UPDATE mail_receipts SET status='held',error='BILLING_HOLD',object_key=${HELD_PREFIX}||ses_message_id,budget_retry_at=NULL
    WHERE workspace_id=${workspaceId} AND ses_message_id=${sesMessageId} AND ${claimedBy(receipt.recipients)}`);
  log('info',{code:'BILLING_RECEIVE_HELD',workspaceId});
}
/** After a released receipt is stored, its row points back at its usual key and its parked copy goes (best effort). One
 *  message to several workspaces parks one copy for all of them (held/<id> in the pool bucket), so the same statement
 *  decides: while another workspace's receipt for the message is pending or held (for any reason: any of them can still
 *  be parked onto the copy), or an envelope for it still waits for its recipient's domain, the copy stays, and the last
 *  receipt stored removes it. */
async function dropHeld(runtime:Runtime,s3:S3,receipt:IngestInput,workspaceId:string,sesMessageId:string,key:string){
  try {
    const {rows:[mine]}=await runtime.db.execute<{last:boolean}>(sql`WITH mine AS (UPDATE mail_receipts SET object_key='workspaces/'||workspace_id||'/raw/'||ses_message_id||'.eml'
      WHERE workspace_id=${workspaceId} AND ses_message_id=${sesMessageId} AND bucket=${receipt.bucket} AND object_key=${key} AND status='processed' RETURNING 1)
      SELECT EXISTS(SELECT FROM mine) AND NOT EXISTS(SELECT FROM mail_receipts WHERE bucket=${receipt.bucket} AND ses_message_id=${sesMessageId} AND workspace_id<>${workspaceId} AND status IN ('pending','held'))
        AND NOT EXISTS(SELECT FROM mail_receipt_holds WHERE bucket=${receipt.bucket} AND ses_message_id=${sesMessageId} AND status='held') AS last`);
    if(!mine?.last)return;
    const {DeleteObjectCommand}=await loadIngestS3(); await s3.send(new DeleteObjectCommand({Bucket:receipt.bucket,Key:key}));
  } catch (error) { if (error instanceof ModuleLoadError) throw error; log('warn',{code:'BILLING_HELD_OBJECT_LEFT',workspaceId}); }
}
type Claim={recipients?:string[];createdAt?:string};
type S3=Awaited<ReturnType<typeof mailboxS3>>;
/** One S3 client per region, bucket and connection for an ingest, all destroyed when it ends. */
function s3Pool(runtime:Runtime,workspaceId:string){
  const clients=new Map<string,Promise<S3>>();
  return {
    get(r:IngestInput){
      const key=`${r.region}|${r.bucket}|${r.binding?.id??'shared'}`;
      let client=clients.get(key);
      if(!client)clients.set(key,client=mailboxS3(runtime,workspaceId,r.region,r.bucket,runtime.db,r.binding));
      return client;
    },
    async destroy(){for(const client of clients.values())try{(await client).destroy();}catch{/* never created */}},
  };
}
const mapS3ReadError = (error: unknown) => {
  if (error instanceof JobDeferred || error instanceof ModuleLoadError || error instanceof ApiError) return error;
  if (error instanceof Error && ['NoSuchKey', 'NotFound'].includes(error.name)) return new ApiError(404, 'RAW_MESSAGE_MISSING', 'The staging object is missing.');
  if (error instanceof Error && error.name === 'AccessDenied') return new ApiError(403, 'MAILBOX_RAW_ACCESS_DENIED', 'Access to the mailbox object was denied.');
  return new ApiError(503, 'MAILBOX_RAW_UNAVAILABLE', 'The stored message could not be read from S3; retrying.', undefined, true);
};
/** Settles a receipt that stores nothing with its job's own lease-fenced completion (settled), so a claim whose lease
 * was retired writes nothing; called outside the job runner, it settles on its own. The receipt points back at its usual
 * key: a parked copy it named may be removed once another workspace's receipt is stored. */
async function settleUnstored(runtime:Runtime,job:JobContext,sesMessageId:string,recipients:string[],set:SQL){
  const update=sql`unstored AS (UPDATE mail_receipts SET status='processed',processed_at=now(),object_key='workspaces/'||workspace_id||'/raw/'||ses_message_id||'.eml',${set} WHERE workspace_id=${job.workspaceId} AND ses_message_id=${sesMessageId} AND ${claimedBy(recipients)} AND EXISTS(SELECT FROM settled))`;
  if(job.recordWithSettlement)job.recordWithSettlement(update);else await runtime.db.execute(sql`WITH settled AS (SELECT 1),${update} SELECT 1`);
}
const keptRoute=(receipt:IngestInput,plan:RoutingPlan)=>plan ? plan.recipients.some(r=>r.inboxes.some(id=>receipt.routing?.boxes?.[id]?.kept)) : receipt.delivery?.lifecycle==='kept';
type RoutingPlan=ReturnType<typeof matchRouting>|null|undefined;
type Planned=NonNullable<Awaited<ReturnType<typeof planIngest>>>;
/** What the content classifier reads of a received message: its first bytes, parsed. Mail of any size is screened by them. */
const SCREEN_READ_BYTES = 256 * 1024;
/** The longest the classifier may hold an ingest: past it the message is stored as SES judged it. */
const SCREEN_INGEST_MS = 2000;
/**
 * Hosted only, with an explicit inbound override: whether the outbound classifier finds a received message harmful
 * enough to treat as spam, read from its first SCREEN_READ_BYTES. Before the message is copied or anything is written, so it is
 * quarantined or routed to Spam exactly as a spam verdict from SES is. A reply through forwards that would be let past a
 * spam quarantine (relayExempt) is not flagged. Fails open: a read, parse or classifier failure leaves SES's verdict.
 * Its log lines carry IDs, the score and the threshold only, never the message, its subject or addresses.
 */
async function contentScreened(runtime:Runtime,workspaceId:string,receipt:IngestInput,notification:ReceivedNotification,verdicts:Verdicts,sesMessageId:string,sourceKey:string,notAfter:Date|undefined,pool:ReturnType<typeof s3Pool>){
  const settings=runtime.config.screen;
  if(!settings || !runtime.config.hostedScreen || isSpamVerdict(verdicts.spam) || verdicts.virus!=='PASS')return false;
  const { loadRuntimeOverrides, screenPolicyOverrides } = await import('../../operator/overrides.js');
  await loadRuntimeOverrides(runtime);
  const classifierMode = screenPolicyOverrides(runtime, workspaceId, 'inbound').classifierMode ?? 'bypass_all';
  if (classifierMode !== 'flag' && classifierMode !== 'enforce') return false;
  const ownMx=mxIdPattern.test(sesMessageId);
  try {
    const {GetObjectCommand}=await loadIngestS3();
    const object=await (await pool.get(receipt)).send(new GetObjectCommand({Bucket:receipt.bucket,Key:sourceKey,Range:`bytes=0-${SCREEN_READ_BYTES-1}`,IfMatch:receipt.notification.stagingEtag as string|undefined,...notAfter && {IfUnmodifiedSince:notAfter}}));
    const raw=await object.Body!.transformToByteArray(), email=await parseInboundMime(raw);
    if(!email || !(email.text?.trim() || email.html?.trim()))return false;
    const from=flatten(email.from)[0];
    const recipients=flatten(email.to).length+flatten(email.cc).length;
    const {screenInbound}=await import('../../screening/classifier.js');
    const result=await screenInbound(runtime,{from:from?.address??notification.mail?.source?.toLowerCase()??'',fromName:from?.name,subject:email.subject??'',text:email.text,html:email.html,recipients},{workspaceId,kind:'inbound'},Date.now()+SCREEN_INGEST_MS);
    if(!result || result.spam<result.threshold)return false;
    const scored={workspaceId,ownMx,score:result.spam,threshold:result.threshold};
    // Flag mode screens without acting, as it does for sends that don't require it.
    if(settings.mode!=='reject' || classifierMode==='flag'){log('info',{code:'INBOUND_SCREEN_FLAGGED',...scored});return false;}
    if(receipt.relay && await (await import('../relay/replies.js')).relayExempt(runtime,workspaceId,await headerBlock(raw),{envelopeFrom:notification.mail?.source?.toLowerCase()??null,sesFrom:notification.mail?.commonHeaders?.from,verdicts,amazon:!ownMx})){
      log('info',{code:'RELAY_REPLY_SCREEN_LIFTED',...scored});return false;
    }
    log('warn',{code:'INBOUND_SCREEN_SPAM',...scored});
    return true;
  } catch (error) {
    log('warn',{code:'INBOUND_SCREEN_SKIPPED',workspaceId,ownMx,cause:error instanceof ApiError?error.code:errorTypeOf(error)});
    return false;
  }
}
/**
 * Loads a claimed receipt and settles what stores nothing: a retired address, a quarantined message, or every recipient
 * dropped by route. Otherwise it plans where the message is stored.
 */
async function planIngest(runtime:Runtime,job:JobContext,sesMessageId:string,pool:ReturnType<typeof s3Pool>,claim:Claim){
  const workspaceId=job.workspaceId;
  const receipt=job.ingest!==undefined?job.ingest:(await runtime.db.execute<{input:IngestInput|null}>(sql`SELECT ${ingestInput(runtime.config,workspaceId,sesMessageId)} AS input`)).rows[0]?.input;
  if(!receipt)return;
  claim.recipients=receipt.recipients;claim.createdAt=receipt.createdAt;
  // Every recipient is a deleted inbox's reserved address: settle with a count, without reading S3 or storing.
  if(receipt.delivery?.drop){await settleUnstored(runtime,job,sesMessageId,receipt.recipients,sql`error='EPHEMERAL_RETIRED',dropped_recipients=jsonb_array_length(recipients)`);return;}
  const notification = receipt.notification as ReceivedNotification;
  const sourceKey=(receipt.objectKey.startsWith(HELD_PREFIX)?HELD_PREFIX:!runtime.config.multiTenant && (receipt.notification.legacy || receipt.objectKey.startsWith('raw/'))?'raw/':STAGING_PREFIX)+sesMessageId;
  const messageRowId = `msg_${(await digest(`${workspaceId}:${sesMessageId}`)).slice(0, 32)}`, notAfter = stagedBy(sourceKey, sesMessageId);
  const verdicts: Verdicts = { spf: verdict(notification.receipt?.spfVerdict), dkim: verdict(notification.receipt?.dkimVerdict), dmarc: verdict(notification.receipt?.dmarcVerdict), spam: verdict(notification.receipt?.spamVerdict), virus: verdict(notification.receipt?.virusVerdict) };
  const screened=await contentScreened(runtime,workspaceId,receipt,notification,verdicts,sesMessageId,sourceKey,notAfter,pool);
  if(screened)verdicts.spam='FAIL';
  const rawSpam=isSpamVerdict(verdicts.spam);
  let spam=rawSpam;
  if(rawSpam && runtime.config.multiTenant){
    const { loadRuntimeOverrides, controlValue, logControlPass } = await import('../../operator/overrides.js');
    await loadRuntimeOverrides(runtime);
    const mode = controlValue(runtime, 'inbound.spam', workspaceId);
    spam = isSpamVerdict(verdicts.spam, mode);
    if(!spam && mode==='log') logControlPass('inbound.spam', { workspaceId, messageId: messageRowId, reason: verdicts.spam ?? 'missing' });
  }
  let quarantine=verdicts.virus!=='PASS'?'MAILBOX_VIRUS_QUARANTINED':spam && receipt.spamPolicy==='quarantine'?'MAILBOX_SPAM_QUARANTINED':null;
  // Reply through forwards: a reply to one of this workspace's forwarded copies, proven from that copy's recipient, is not
  // quarantined as spam, so it reaches the reply path, which relays it or tells its sender why not. A short reply reads
  // as spam often enough, and a quarantine is silent. Decided from the header block alone; a virus is always quarantined.
  // A message the content classifier flagged was checked against this rule already (contentScreened).
  if(quarantine==='MAILBOX_SPAM_QUARANTINED' && receipt.relay && !screened){
    const {GetObjectCommand}=await loadIngestS3();
    const object=await (await pool.get(receipt)).send(new GetObjectCommand({Bucket:receipt.bucket,Key:sourceKey,Range:`bytes=0-${HEADER_LIMIT-1}`,IfMatch:receipt.notification.stagingEtag as string|undefined,...notAfter && {IfUnmodifiedSince:notAfter}})).catch(error=>{throw mapS3ReadError(rewritten(error,notAfter));});
    const head=await headerBlock(await object.Body!.transformToByteArray());
    if(await (await import('../relay/replies.js')).relayExempt(runtime,workspaceId,head,{envelopeFrom:notification.mail?.source?.toLowerCase()??null,sesFrom:notification.mail?.commonHeaders?.from,verdicts,amazon:!mxIdPattern.test(sesMessageId)})){quarantine=null;log('info',{code:'RELAY_REPLY_QUARANTINE_LIFTED',workspaceId});}
  }
  if(quarantine){
    const {CopyObjectCommand}=await loadIngestS3();
    await (await pool.get(receipt)).send(new CopyObjectCommand({Bucket:receipt.bucket,Key:'quarantine/'+sesMessageId,CopySource:`${receipt.bucket}/${sourceKey}`,CopySourceIfMatch:receipt.notification.stagingEtag as string|undefined,...notAfter && {CopySourceIfUnmodifiedSince:notAfter},TaggingDirective:'REPLACE'})).catch(error=>{throw mapS3ReadError(rewritten(error,notAfter));});
    log('warn',{code:quarantine,workspaceId,virus:verdicts.virus??'missing',spam:verdicts.spam??'missing'});
    await runtime.db.update(mailReceipts).set({status:'failed',error:quarantine,processedAt:new Date().toISOString(),settledBy:claimToken(job)}).where(and(eq(mailReceipts.workspaceId,workspaceId),eq(mailReceipts.sesMessageId,sesMessageId),claimedBy(receipt.recipients)));
    return;
  }
  const sesTimestamp = [notification.receipt?.timestamp, notification.mail?.timestamp].find(value => value && Number.isFinite(Date.parse(value)));
  const receivedAt = sesTimestamp ? new Date(sesTimestamp).toISOString() : receipt.createdAt;
  const plan:RoutingPlan=receipt.routing && matchRouting(receipt.routing,receipt.recipients,spam,verdicts.dmarc??'',receivedAt);
  // Every recipient dropped by route: settle with its trace, without reading S3 or storing anything.
  if(plan?.recipients.length && !plan.grants?.length && plan.recipients.every(r=>r.dropped)){await settleUnstored(runtime,job,sesMessageId,receipt.recipients,sql`routing=mail_routing_trace(${JSON.stringify(plan)}::jsonb)`);return;}
  // An address-owned envelope can nevertheless route to another inbox or just a webhook.
  // Only retain it under e/ if every kept recipient actually delivers to its own inbox alone.
  const owners=receipt.routing?.owners;
  const needsDefault=plan?.recipients.some(r=>{
    const owner=owners?.[r.address]??owners?.[plusBase(r.address)];
    const p=receipt.routing?.programs,possible=p && [...p.attachments.filter(b=>b.target===r.address||b.target===owner?.id||r.inboxes.includes(b.target)).map(b=>p.rituals[b.ritual])].some(ir=>ir.refs.some(ref=>ref.startsWith('inbox:')&&p.refs[ref]!==owner?.id));
    return !r.dropped && (possible || r.limited || r.inboxes.length!==1 || r.inboxes[0]!==owner?.id);
  });
  const keptReceipt={...receipt,delivery:{...receipt.delivery!,lifecycle:'kept'}};
  const possibleKept=!!receipt.routing?.programs&&Object.values(receipt.routing.boxes??{}).some(b=>b.kept);
  // Rules see parsed mail. Until they have run use the expiring class, not forever
  // storage for a speculative destination. Ordinary direct deliveries write raw once.
  const initiallyKept=!receipt.routing?.programs && keptRoute(receipt,plan);
  // A route can point at an existing persistent inbox after a BYO connection is
  // replaced. Don't try an unverified role, mark mail terminal or downgrade retention.
  const unverifiedKept=runtime.config.multiTenant && receipt.binding?.kind==='byo' && !receipt.binding.kept_policy_v1;
  if(initiallyKept&&unverifiedKept)throw new JobDeferred(new Date(Date.now()+60000).toISOString());
  const client=await pool.get(receipt);
  const stores=(input:IngestInput)=>receivedMailStore(runtime,workspaceId,input,client,{messageId:messageRowId,sesMessageId},possibleKept);
  return {workspaceId,receipt,notification,sesMessageId,sourceKey,notAfter,messageRowId,verdicts,spam,rawSpam,sesTimestamp,receivedAt,plan,initiallyKept,unverifiedKept,mightKeep:initiallyKept||possibleKept,s3:client,
    store:stores(initiallyKept?keptReceipt:needsDefault||receipt.delivery?.lifecycle==='kept'?{...receipt,delivery:undefined}:receipt),keptStore:stores(keptReceipt)};
}
/** Whether the top-level header block (up to HEADER_LIMIT) contains a bare CR not followed by LF. */
function hasBareCrInHeader(raw: Uint8Array): boolean {
  const limit = Math.min(raw.length, HEADER_LIMIT);
  for (let i = 0; i < limit; i++) {
    if (raw[i] === 13 && raw[i + 1] !== 10) return true;
    if (raw[i] === 10 && (raw[i + 1] === 10 || (raw[i + 1] === 13 && raw[i + 2] === 10))) break;
  }
  return false;
}
/**
 * Top-level header fields read directly from raw MIME bytes without invoking PostalMime, so an oversized or unparsed
 * message's From header can still be checked for DMARC attribution. Returns null if the header block does not end
 * within HEADER_LIMIT, contains a bare CR, or has a malformed line.
 */
function rawHeaderFields(raw: Uint8Array): { headers: { key: string; value: string }[] } | null {
  const limit = Math.min(raw.length, HEADER_LIMIT);
  let end = -1;
  if (limit >= 1 && raw[0] === 10) end = 0;
  else if (limit >= 2 && raw[0] === 13 && raw[1] === 10) end = 0;
  else {
    for (let i = 0; i < limit; i++) {
      if (raw[i] === 10 && ((i + 1 < limit && raw[i + 1] === 10) || (i + 2 < limit && raw[i + 1] === 13 && raw[i + 2] === 10))) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return null;
  for (let i = 0; i < end; i++) if (raw[i] === 13 && raw[i + 1] !== 10) return null;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(raw.subarray(0, end));
  const headers: { key: string; value: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    if (line[0] === ' ' || line[0] === '\t') {
      const prev = headers.at(-1);
      if (!prev) return null;
      prev.value += ' ' + line.slice(1);
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) return null;
    const key = line.slice(0, colon);
    if (!FIELD_NAME.test(key)) return null;
    headers.push({ key: key.toLowerCase(), value: line.slice(colon + 1) });
  }
  return { headers };
}
/** A message's header fields alone, parsed: what is read of one before deciding whether to read the rest, or when the whole could not be parsed. */
async function headerBlock(raw:Uint8Array){
  let end=-1;
  for(let i=0;i<Math.min(raw.length,HEADER_LIMIT);i++)if(raw[i]===10&&(raw[i+1]===10||(raw[i+1]===13&&raw[i+2]===10))){end=i+1;break;}
  return end<0?null:parseInboundMime(raw.subarray(0,end));
}
type Prepared=Awaited<ReturnType<typeof prepareMessage>>;
/**
 * Copies a planned receipt's raw message (Bcc scrubbed) to its store and prepares the message to store: MIME parsed,
 * attachments uploaded, author checked, rules run and, when they keep it, the raw moved to kept storage.
 */
async function prepareMessage(runtime:Runtime,p:Planned,head:RawObjectHead,attempts=1){
  const {workspaceId,receipt,notification,store,keptStore,verdicts,messageRowId,sesMessageId,sourceKey,s3}=p;
  const copyRaw=(key:string,kind:'raw'|'kept',to:typeof store)=>transferWorkspaceRaw(s3,receipt.region,receipt.bucket,sourceKey,key,receipt.recipients,kind,head,to.r2?to.objects:undefined);
  const started=performance.now();
  const copied=await copyRaw(store.rawKey,p.initiallyKept?'kept':'raw',store).catch(error=>{throw mapS3ReadError(rewritten(error,p.notAfter));});
  const rawMs=performance.now()-started,{sizeBytes,large:isLarge}=copied;
  let raw:Uint8Array=copied.bytes;
  const removed=head.size-sizeBytes;
  const readRange=async(offset:number,length:number,signal?:AbortSignal):Promise<ReadableStream<Uint8Array>>=>{
    if(signal?.aborted)throw signal.reason??new DOMException('Aborted','AbortError');
    if(store.r2){
      const stream=await store.objects.get(store.rawKey,{offset,length});
      if(!stream)throw new Error('Missing mail object range');
      if(signal?.aborted){const err=signal.reason??new DOMException('Aborted','AbortError');await stream.cancel(err).catch(()=>{});throw err;}
      return stream;
    }
    return readWorkspaceRawRange(s3,receipt.bucket,sourceKey,head,offset+removed,length,signal?{signal}:undefined);
  };
  let largeParsed:LargeParsedMime|null=null;
  let email:Email|null;
  let reason: MimeReason | undefined;
  if(isLarge){
    const liftHeaderEnd=canLiftLargeMime(raw,HEADER_LIMIT);
    if(liftHeaderEnd!==null){
      const scanInput={prefix:raw,sizeBytes,readRange,workspaceId};
      // Copy (not .slice(): Node's Buffer.prototype.slice returns a view) only the root header block (<= 64 KiB) and
      // 16 KiB wirePreview prefix so the 2 MiB scrub buffer can be GC'd.
      raw=new Uint8Array(raw.subarray(0,Math.min(raw.byteLength,Math.max(liftHeaderEnd,16384))));
      copied.bytes=raw;
      const result=await parseLargeMime(scanInput).catch(error=>{
        if(shouldFallbackRange(error,attempts)) return 'integrity' as const;
        throw mapS3ReadError(rewritten(error,p.notAfter));
      });
      if (typeof result === 'string') reason = result;
      else largeParsed = result;
    } else reason = 'size_limit';
    email=largeParsed?.mail??null;
  } else {
    const result = await parseMime(raw);
    if (typeof result === 'string') { reason = result; email = null; }
    else email = result;
  }

  // Attachments are uploaded before the database commit with deterministic keys, so retries overwrite rather than duplicate.
  const attachments: (typeof mailAttachments.$inferInsert)[] = [];
  let skipAttachments = (email?.attachments.length ?? 0) > MAX_ATTACHMENTS;
  if (skipAttachments) log('warn', { code: 'MAILBOX_ATTACHMENTS_SKIPPED', count: email!.attachments.length, limit: MAX_ATTACHMENTS });
  // Project (and seal/cap) the body before streaming large attachments so uncapped PostalMime strings can be freed.
  let body = extractParsedBody(email, isLarge ? null : raw, skipAttachments, largeParsed?.index);
  if (largeParsed && email) { email.text = undefined; email.html = undefined; }
  const parts = skipAttachments ? [] : email?.attachments ?? [];
  const leaseReclaimed = () => new ApiError(503, 'ISOLATE_MEMORY_BUSY', 'Upload memory lease was reclaimed.', undefined, true);
  const uploadParts = async (uploadLease?: MemoryLease) => {
    const uploadAbort = new AbortController();
    let activeStream: ReadableStream<Uint8Array> | null = null;
    uploadLease?.onReclaim(() => {
      const err = leaseReclaimed();
      uploadAbort.abort(err);
      if (activeStream && !activeStream.locked) void activeStream.cancel(err).catch(() => {});
    });
    // Stable on retry. Reopening a processed receipt strictly grows its envelope, so a
    // cleanup already tagging the old batch can never touch the newly published keys.
    const batch=parts.length ? await digest(JSON.stringify([messageRowId,receipt.createdAt,receipt.recipients,...(store.r2?[store.bucket]:[])])) : null;
    const ids=await Promise.all(parts.map(async(_,i)=>`matt_${(await digest(`${messageRowId}:${i}`)).slice(0,32)}`));
    const keys=ids.map(id=>store.fileKey(batch!,id));
    if(keys.length)await runtime.db.execute(sql`INSERT INTO mail_candidate_uploads(batch,workspace_id,ses_message_id,bucket,region,message_id,keys) VALUES(${batch},${workspaceId},${sesMessageId},${store.bucket},${receipt.region},${messageRowId},ARRAY(SELECT jsonb_array_elements_text(${JSON.stringify(keys)}::jsonb))) ON CONFLICT(batch) DO UPDATE SET check_at=now()+interval '1 hour'`);
    for (const [index, part] of parts.entries()) {
      if (uploadLease?.released) throw leaseReclaimed();
      uploadLease?.touch();
      const key = keys[index]!;
      const contentType = /^[\w.+-]+\/[\w.+-]+$/.test(part.mimeType) ? part.mimeType : 'application/octet-stream';
      const lifted = largeParsed?.lifted[index] ?? null;
      let attSize: number, sha256: string, payload: Parameters<typeof store.objects.put>[1], decodeError: Error | null = null;
      if (lifted) {
        if (lifted.decodedSize === 0) {
          payload = new Uint8Array(0);
        } else {
          const source = await readRange(lifted.bodyStart, lifted.bodyEnd - lifted.bodyStart, uploadLease ? uploadAbort.signal : undefined);
          if (uploadLease?.released) {
            const err = leaseReclaimed();
            await source.cancel(err).catch(() => {});
            throw err;
          }
          const stream = decodeLiftedStream(source, lifted, {
            signal: uploadLease ? uploadAbort.signal : undefined,
            onProgress: () => { if (uploadLease?.released) throw leaseReclaimed(); uploadLease?.touch(); },
            onError: err => { decodeError ??= err; },
          });
          activeStream = stream;
          payload = { stream, length: lifted.decodedSize, sha256: lifted.sha256 };
        }
        attSize = lifted.decodedSize;
        sha256 = lifted.sha256;
      } else {
        const bytes = part.content instanceof ArrayBuffer ? part.content : typeof part.content === 'string' ? new TextEncoder().encode(part.content).buffer as ArrayBuffer : (part.content.buffer as ArrayBuffer).slice(part.content.byteOffset, part.content.byteOffset + part.content.byteLength);
        payload = new Uint8Array(bytes);
        attSize = bytes.byteLength;
        sha256 = hex(await crypto.subtle.digest('SHA-256', bytes));
        if (largeParsed) part.content = new ArrayBuffer(0);
      }
      try {
        await store.objects.put(key, payload, contentType);
      } catch (putError) {
        if (!(payload instanceof Uint8Array) && !payload.stream.locked) await payload.stream.cancel(putError).catch(() => {});
        if (uploadLease?.released) throw leaseReclaimed();
        throw decodeError ?? putError;
      } finally {
        activeStream = null;
      }
      // Never accept a parsed message whose upload lease was reclaimed while put() was in flight.
      if (uploadLease?.released) throw leaseReclaimed();
      attachments.push({ id: ids[index]!, workspaceId, messageId: messageRowId, filename: (part.filename ?? `attachment-${index + 1}`).slice(0, 255), contentType, sizeBytes: attSize, contentId: normalizeMessageId(part.contentId), disposition: part.disposition === 'inline' || part.related ? 'inline' as const : 'attachment' as const, sha256, bucket: store.bucket, storageKey: key });
    }
  };
  try {
    if (largeParsed && parts.length) {
      const inlineBytes = parts.reduce((sum, part, i) => sum + (largeParsed!.lifted[i] ? 0 : typeof part.content === 'string' ? part.content.length * 2 : part.content.byteLength), 0);
      const need = ((body.text?.length ?? 0) + (body.html?.length ?? 0)) * 2 + inlineBytes + LARGE_MIME_BASE_BYTES;
      const uploadLease = await reserveMemory(need, { route: 'mailbox.ingest.large', workspaceId, maxWaitMs: LARGE_MIME_WAIT_MS });
      try {
        await runInMemoryScope(need, () => uploadParts(uploadLease), () => uploadLease.touch());
      } finally {
        uploadLease.release();
      }
    } else {
      await uploadParts();
    }
  } catch (error) {
    const rangeFallback = !!largeParsed && shouldFallbackRange(error, attempts);
    if (largeParsed && (isMemoryBusy(error) || rangeFallback)) {
      reason = rangeFallback ? 'integrity' : 'memory';
      // Keys are deterministic across retries, so never delete eagerly here (a stale attempt could delete a newer
      // retry's published objects); mail_candidate_uploads (staging.ts cleanCandidates) reclaims unreferenced R2/S3 keys.
      attachments.length = 0; email = null; largeParsed = null; skipAttachments = false; body = extractParsedBody(null, null);
    } else {
      const mapped = rewritten(error, p.notAfter);
      if (mapped instanceof ModuleLoadError || (mapped instanceof ApiError && mapped.code === 'RAW_MESSAGE_MISSING')) throw mapped;
      if (mapped instanceof Error && mapped.name==='AccessDenied') throw new ApiError(403,'MAILBOX_ATTACHMENT_ACCESS_DENIED','Access to mailbox attachment storage was denied.');
      throw new ApiError(503, 'MAILBOX_ATTACHMENT_UPLOAD_FAILED', 'An attachment could not be stored in S3; retrying.', undefined, true);
    }
  }

  const common = notification.mail?.commonHeaders ?? {};
  const commonFrom = common.from?.[0] && withinFieldLimit(common.from[0]) ? flatten(addressParser(common.from[0]))[0] : undefined;
  const from = flatten(email?.from)[0] ?? { name: null, address: (commonFrom?.address ?? notification.mail?.source ?? '').trim().toLowerCase() };
  const ownMx = mxIdPattern.test(sesMessageId);
  const checkedDomain = typeof notification.receipt?.dmarcDomain === 'string' ? notification.receipt.dmarcDomain.toLowerCase() : undefined;
  const matchedDomain = DMARC_ADDRESS.exec(from.address)?.[1] ?? null;
  const fromDomain = matchedDomain && matchedDomain.length <= 253 ? matchedDomain : null;
  const dmarcDomainMatches = !checkedDomain || checkedDomain === fromDomain;
  const authVerdicts = dmarcDomainMatches || verdicts.dmarc !== 'PASS' ? verdicts : { ...verdicts, dmarc: 'FAIL' };
  const verifiedFrom = !!p.sesTimestamp && authenticatedFrom(email, from.address, notification.mail, authVerdicts, ownMx);
  const status = body.status;
  const toList = capAddresses(flatten(email?.to)), ccList = capAddresses(flatten(email?.cc));
  if (toList.count > INBOUND_ADDRESS_STORE_LIMIT) verdicts.toCount = toList.count;
  if (ccList.count > INBOUND_ADDRESS_STORE_LIMIT) verdicts.ccCount = ccList.count;
  if (body.replyToCount > INBOUND_ADDRESS_STORE_LIMIT) verdicts.replyToCount = body.replyToCount;
  if (body.referencesCount > INBOUND_ADDRESS_STORE_LIMIT) verdicts.referencesCount = body.referencesCount;
  const message:Incoming={
        id: messageRowId, workspaceId, direction: 'inbound', region: receipt.region, sesMessageId, messageId: normalizeMessageId(email?.messageId ?? common.messageId), inReplyTo: body.inReplyTo, references: body.references, subject: sealStopTokens(email?.subject ?? common.subject ?? '').slice(0, 998),
         fromAddress: from.address, fromName: from.name, to: toList.items, cc: ccList.items, bcc: [], replyTo: body.replyTo,
        envelopeFrom: notification.mail?.source?.toLowerCase() ?? null, envelopeTo: receipt.recipients, sentAt: body.sentAt, receivedAt: p.receivedAt,
        text: body.text, html: body.html, bodyTruncated: body.bodyTruncated, snippet: body.snippet,
        mime: body.mime, headers: body.headers, attachmentCount: attachments.length, sizeBytes, rawBucket: store.bucket, rawKey: store.rawKey, lifecycle: store.lifecycle,
        verdicts, spam: p.spam, automated: automated(email, raw, from.address), status,
      };
  const verifiedAuthor=replyAuthorVerified(email,from.address,notification.mail,authVerdicts);
  for (const code of authorRefusals(email,from.address,notification.mail,verdicts)) log('warn', { code, workspaceId });
  // A DMARC PASS only holds when the message has one unambiguous literal From matching the stored address (and, when
  // our own MX reported the domain it evaluated, that exact domain). Otherwise downgrade to FAIL so no event, read,
  // requireDmarc check or forward treats a parser-split From header as authenticated.
  let dmarcDomain: string | null = null, dmarcDowngraded = false;
  if (verdicts.dmarc === 'PASS') {
    const fromHeaders = email ?? rawHeaderFields(raw);
    if (fromHeaders && fromDomain && dmarcDomainMatches && !hasBareCrInHeader(raw) && singleFrom(fromHeaders, from.address, notification.mail, ownMx)) {
      if (singleFrom(fromHeaders, from.address, notification.mail, true)) dmarcDomain = checkedDomain ?? fromDomain;
    } else {
      verdicts.dmarc = 'FAIL';
      dmarcDowngraded = true;
      log('warn', { code: 'DMARC_FROM_AMBIGUOUS', workspaceId });
    }
  }
  // A forward can be queued later than this first store (a reopened receipt, another receipt of the same email,
  // rules saved meanwhile) and reads these verdicts from the stored message. Forward eligibility is recorded for
  // every message; the author check by any workspace that routes, not only one whose rules already run.
  verdicts.forwardEligible = !p.rawSpam && forwardEligibility(message, email?.headers ?? []);
  // Reply through forwards: decided here, before the store, from the complete header fields (a message too large to parse
  // is read by its header block, and is then answered with a notice instead of relayed). The job it queues acts once the message is stored.
  if(receipt.relay){
    const fields=email??await headerBlock(raw);
    if(fields)await (await import('../relay/replies.js')).relayIntake(runtime,{workspaceId,messageRowId,sesMessageId,email:fields,from:flatten(fields.from)[0]?.address??from.address,envelopeFrom:notification.mail?.source?.toLowerCase()??null,sesFrom:common.from,verdicts,automated:!!message.automated,amazon:!mxIdPattern.test(sesMessageId)});
  }
  let plan=dmarcDowngraded && receipt.routing ? matchRouting(receipt.routing,receipt.recipients,p.spam,verdicts.dmarc??'',p.receivedAt) : p.plan;
  if(receipt.routing)Object.assign(verdicts,{ritualVerified:verifiedAuthor});
  if(receipt.routing?.programs){const [{ritualPipeline,projectEmail},stripHidden]=await Promise.all([import('../../rituals/pipeline.js'),runtime.config.multiTenant?import('../../operator/overrides.js').then(ov=>ov.readControl(runtime,'inbox.hidden_content',workspaceId).then(v=>v!=='off')):Promise.resolve(true)]);const evaluated=await ritualPipeline(runtime,workspaceId,receipt.routing,projectEmail(message,attachments,verifiedAuthor,stripHidden),undefined,false,receipt.createdAt);plan=evaluated.plan;Object.assign(verdicts,{ritualScores:evaluated.answers},evaluated.omenCalls?{omenCalls:evaluated.omenCalls}:{},evaluated.acted.length?{ritualsActed:evaluated.acted}:{});}
  if(!p.initiallyKept&&keptRoute(receipt,plan)){
    if(p.unverifiedKept)throw new JobDeferred(new Date(Date.now()+60000).toISOString());
    // A denied or missing object fails now instead of retrying as an outage for two days.
    await (copied.large?copyRaw(keptStore.rawKey,'kept',keptStore):keptStore.objects.put(keptStore.rawKey,raw,'message/rfc822')).catch(error=>{throw mapS3ReadError(rewritten(error,p.notAfter));});
    Object.assign(message,{rawKey:keptStore.rawKey,rawBucket:keptStore.bucket,lifecycle:'kept'});
  }
  const preview=message.lifecycle==='kept'?wirePreview(raw,sizeBytes):undefined;
  const entry:IncomingBatchEntry={m:message,files:attachments,verifiedFrom,allowCreate:!receipt.notification.stagingEtag,replyAuthorVerified:verifiedAuthor,dmarcDomain,plan,platformHosts:runtime.config.multiTenant?platformHosts(runtime.config):null,preview};
  return {entry,status,sizeBytes,rawMs,reason,ownMx};
}
function logIngested(p:Planned,prepared:Prepared,rawMs:number,row:{wait_ms:number;hold_ms:number}|undefined,batch?:number) {
  const { reason, ownMx, sizeBytes: bytes } = prepared;
  if (reason) log('warn', { code: 'MAILBOX_MIME_UNPARSED', workspaceId: p.workspaceId, ownMx, reason, bytes, limit: receiptLimits[reason] });
  log('info',{code:'MAILBOX_MESSAGE_INGESTED',workspaceId:p.workspaceId,status:prepared.status,spam:p.spam,rawMs,waitMs:row?.wait_ms??0,holdMs:row?.hold_ms??0,lagMs:Date.now()-Date.parse(p.receipt.createdAt),bytes,attachments:prepared.entry.files.length,...batch?{batch}:{}});
}
// Keep the aggregate parser input at the old single-message ceiling; larger streaming
// copies need the whole budget for the multipart Bcc scrub. Never wait on another request.
let mimeBytes=0;
const inProgress=new Set<string>();
function reserveMime(size:number){
  const bytes=Math.min(PARSE_LIMIT,Math.max(128*1024,size));
  if(mimeBytes+bytes>PARSE_LIMIT)throw new JobDeferred(new Date(Date.now()+2000).toISOString());
  mimeBytes+=bytes;
  return bytes;
}
/** Re-queues receipts whose ingest job was lost (for example after a failed attempt ceiling). Hourly. */
const recoveryPage='mailbox.recoverReceipts';
export async function recoverMailReceipts(runtime: Runtime,continuation=false) {
  const jobFor=sql`j.workspace_id=r.workspace_id AND j.type='mailbox.ingest' AND j.payload->>'sesMessageId'=r.ses_message_id`;
  // The durable reconcile: every pending receipt without a live job is queued again, at most every 30 minutes (this runs
  // hourly), until it is two days old (below SES's 3-day staging lifecycle); then it fails. The budget comes from the
  // receipt's timestamps, never from a counter a worker changes: first seen (created_at) and the sweep's own last re-queue
  // (last_recovered_at). A receipt first seen over an hour ago (past the normal retry sequence) gets one final attempt per
  // queue; mail_ingest_admit (205) applies the same rule to the jobs the backlog drain and hold release queue for it.
  // A pending receipt is one whose message is not stored for its recipients: ingest stores and settles in one statement.
  // recovery_attempts still counts every sweep, because migration 164's fence lets the sweep fail a receipt only with it.
  const result=await runtime.db.execute<{n:number}>(sql`WITH due AS (SELECT r.workspace_id,r.ses_message_id,EXISTS(SELECT FROM jobs j WHERE ${jobFor} AND j.attempts>=${MAX_ATTEMPTS} AND (j.status='failed' OR (j.status='running' AND j.lease_until<now()))) AS exhausted,
      r.created_at>now()-${INGEST_OUTAGE_MS/1000}*interval '1 second' AS young,r.created_at<now()-interval '1 hour' AS seasoned
    FROM mail_receipts r WHERE r.status='pending' AND coalesce(r.last_recovered_at,r.created_at)<now()-interval '30 minutes'
    AND NOT EXISTS (SELECT 1 FROM jobs j WHERE ${jobFor} AND (j.status='pending' OR (j.status='running' AND (j.lease_until>=now() OR j.attempts<${MAX_ATTEMPTS}))))
    ORDER BY coalesce(r.last_recovered_at,r.created_at),r.workspace_id,r.ses_message_id LIMIT 100 FOR UPDATE OF r SKIP LOCKED), recovered AS (
    UPDATE mail_receipts r SET recovery_attempts=r.recovery_attempts+1,last_recovered_at=now(),status=CASE WHEN d.young THEN 'pending' ELSE 'failed' END,
      error=CASE WHEN d.young THEN NULL WHEN d.exhausted THEN 'MAILBOX_INGEST_EXHAUSTED' ELSE 'MAILBOX_RECOVERY_EXHAUSTED' END,processed_at=CASE WHEN d.young THEN NULL ELSE now() END
    FROM due d WHERE r.workspace_id=d.workspace_id AND r.ses_message_id=d.ses_message_id RETURNING r.workspace_id,r.ses_message_id,r.status,d.seasoned),
    queued AS (INSERT INTO jobs(id,type,workspace_id,payload,attempts) SELECT public.row_id('job'),'mailbox.ingest',workspace_id,jsonb_build_object('sesMessageId',ses_message_id),
      CASE WHEN seasoned THEN ${MAX_ATTEMPTS-1}::int ELSE 0 END FROM recovered WHERE status='pending' ORDER BY workspace_id,ses_message_id)
    SELECT count(*)::int AS n FROM recovered`);
  if(result.rows[0]!.n===100){
    if(continuation) throw new JobDeferred(new Date().toISOString());
    await runtime.db.execute(sql`INSERT INTO jobs(id,type,workspace_id,payload) VALUES(${recoveryPage},${recoveryPage},${runtime.config.workspaceId},'{}') ON CONFLICT(id) DO UPDATE SET status='pending',attempts=0,lease_until=NULL,last_error=NULL,available_at=now(),created_at=now() WHERE jobs.status NOT IN ('running','pending')`);
  }
}

/** Hourly mailbox upkeep: MX status and lost-receipt recovery. Each step is best-effort. Event retention is cleanup()'s. */
export async function mailboxHourly(runtime: Runtime) {
  for (const [code, work] of [['MAILBOX_DNS_REFRESH_FAILED', refreshMailboxDns], ['MAILBOX_RECEIPT_RECOVERY_FAILED', recoverMailReceipts], ['MAILBOX_STAGING_SWEEP_FAILED', scheduleMailRecovery]] as const) {
    try { await work(runtime); } catch (error) { log('warn', { code: error instanceof ApiError ? error.code : code }); }
  }
}

/** Queued by `mail_gc_batch` after the rows commit, so a retry never resurrects a row. Missing keys are fine. */
const deleteMailObjects:JobHandler=async(runtime,payload,job)=>{
  const keys=payload.keys;
  if(!Array.isArray(keys)||keys.length>1000||!keys.every(k=>typeof k==='string'))throw new ApiError(422,'JOB_PAYLOAD_INVALID','Invalid mail object list.');
  try{await withMailObjects(runtime,job.workspaceId,String(payload.region),String(payload.bucket),objects=>objects.delete(keys),{binding:job.deleteBinding});}
  catch(e){
    if(e instanceof ApiError || e instanceof ModuleLoadError)throw e;
    // The SES pool and BYO roles cannot delete; the job stays failed with its keys for the operator.
    if(e instanceof Error && e.name==='AccessDenied')throw new ApiError(403,'MAIL_DELETE_DENIED','This storage role cannot delete mail objects.');
    throw new ApiError(503,'MAIL_DELETE_UNAVAILABLE','Object deletion will retry.',undefined,true);
  }
};
async function finalizeIngestError(runtime: Runtime, payload: Record<string, unknown>, job: JobContext, claim: { recipients?: string[]; createdAt?: string }, error: unknown): Promise<unknown> {
  if (error instanceof JobDeferred || error instanceof ModuleLoadError) return error;
  if (job.attempts < MAX_ATTEMPTS) {
    // A transport disconnect need not have a SQLSTATE or SDK error code. Only explicit permanent errors settle early.
    if (!(error instanceof ApiError)) return new ApiError(503, 'MAILBOX_INGEST_UNAVAILABLE', 'Mailbox ingestion temporarily unavailable.', undefined, true);
    if (error.retryable) return error;
    if (error.status >= 500 || error.status === 429) return new ApiError(503, error.code, 'Mailbox ingestion temporarily unavailable.', undefined, true);
  }
  // Out of attempts (about 81 minutes) on a transient failure (a storage, role or database outage) while SES's staged copy
  // lives: write nothing to the receipt. This job fails through its own lease-fenced settlement and the receipt stays
  // pending, so the hourly reconcile (recoverMailReceipts) queues it again until it is two days old. Workers never write
  // outage state, so a worker whose lease was retired has nothing to restore.
  else if ((!(error instanceof ApiError) || error.retryable || error.status >= 500 || error.status === 429) && claim.createdAt && Date.now() - Date.parse(claim.createdAt) < INGEST_OUTAGE_MS) {
    log('warn', { code: 'MAILBOX_INGEST_OUTAGE', cause: error instanceof ApiError ? error.code : 'MAILBOX_INGEST_FAILED', workspaceId: job.workspaceId, jobId: job.id });
    return new ApiError(503, error instanceof ApiError ? error.code : 'MAILBOX_INGEST_UNAVAILABLE', 'Mailbox ingestion temporarily unavailable; the hourly reconcile retries it.', undefined, true);
  }
  const code = error instanceof ApiError ? (error.code === 'MAILBOX_ATTACHMENT_UPLOAD_FAILED' ? 'ATTACHMENT_UPLOAD_FAILED' : error.code) : 'MAILBOX_INGEST_FAILED';
  await runtime.db.update(mailReceipts).set({ status: 'failed', error: code, processedAt: new Date().toISOString(), settledBy: claimToken(job) }).where(and(eq(mailReceipts.workspaceId, job.workspaceId), eq(mailReceipts.sesMessageId, String(payload.sesMessageId)), claim.recipients ? claimedBy(claim.recipients) : eq(mailReceipts.status, 'pending')));
  log('error', { code, workspaceId: job.workspaceId, jobId: job.id });
  return undefined;
}

/**
 * Inbound ingest for one job or several in the same workspace claimed together: the same steps per receipt, with
 * S3 HeadObject overlapped, one byte-window and billing check for the batch, the copy, parse, attachments and rules
 * overlapped, and two or more ready messages committed under one ingest lane lock via mail_store_incoming_batch.
 */
async function ingestBatch(runtime: Runtime, items: JobBatchItem[]): Promise<JobBatchOutcome[]> {
  if (!items.length) return [];
  const workspaceId = items[0]!.job.workspaceId, pool = s3Pool(runtime, workspaceId);
  const outcomes = new Map<string, JobBatchOutcome>();
  type State = { item: JobBatchItem; key: string; reserved: number; claim: Claim; p?: Planned; head?: RawObjectHead; headMs?: number; prepared?: Prepared };
  const settle = (st: State, error?: unknown) => outcomes.set(st.item.job.id, error === undefined ? { id: st.item.job.id } : { id: st.item.job.id, error });
  const fail = async (st: State, error: unknown) => settle(st, await finalizeIngestError(runtime, st.item.payload, st.item.job, st.claim, error));
  const active: State[] = [];
  for (const item of items) {
    const key = JSON.stringify([workspaceId, String(item.payload.sesMessageId ?? '')]);
    if (inProgress.has(key)) { outcomes.set(item.job.id, { id: item.job.id, error: new JobDeferred(new Date(Date.now() + 2000).toISOString()) }); continue; }
    inProgress.add(key);
    active.push({ item, key, reserved: 0, claim: { recipients: item.job.ingest?.recipients, createdAt: item.job.ingest?.createdAt } });
  }
  try {
    // 1. Load and plan each receipt, settling those that store nothing.
    const planned: State[] = [];
    for (const st of active) {
      try {
        st.p = await planIngest(runtime, st.item.job, String(st.item.payload.sesMessageId ?? ''), pool, st.claim);
        if (st.p) planned.push(st); else settle(st);
      } catch (error) { await fail(st, error); }
    }

    // 2. Parallel S3 HeadObject + isolate MIME byte-budget guard.
    const headed: State[] = [];
    await Promise.all(planned.map(async st => {
      const started = performance.now(), { s3, receipt, sourceKey } = st.p!;
      try {
        st.head = await headWorkspaceRaw(s3, receipt.bucket, sourceKey, receipt.notification.stagingEtag as string | undefined, st.p!.notAfter);
        st.reserved = reserveMime(st.head.size);
        st.headMs = performance.now() - started;
        headed.push(st);
      } catch (error) { await fail(st, mapS3ReadError(error)); }
    }));

    // 3. Single batched byte-window reservation + single billing_position check for the workspace.
    const toTransfer: State[] = [];
    if (headed.length) {
      const reservePayload = headed.map(({ p, head }) => ({
        ses_message_id: p!.sesMessageId,
        size: head!.size,
        ...(p!.mightKeep ? { candidate_batch: `raw:${p!.messageRowId}`, candidate_bucket: p!.keptStore.bucket, candidate_region: p!.receipt.region, candidate_message_id: p!.messageRowId, candidate_key: p!.keptStore.rawKey } : {}),
      }));
      let resRows: { ses_message_id: string; pending: boolean; ok: boolean; fits: boolean; due: string | null; receive_held: boolean }[] | null = null;
      try {
        resRows = (await runtime.db.execute<NonNullable<typeof resRows>[number]>(
          sql`SELECT * FROM mail_reserve_ingest_batch(${workspaceId}, ${mailJson(reservePayload)}::jsonb, ${billed(runtime.config, workspaceId)})`,
        )).rows;
      } catch (error) {
        for (const st of headed) await fail(st, error);
      }
      const byMid = new Map((resRows ?? []).map(r => [r.ses_message_id, r]));
      for (const st of resRows ? headed : []) {
        const p = st.p!, r = byMid.get(p.sesMessageId);
        // Another consumer already settled this receipt; complete cleanly without logging a budget error.
        if (!r || !r.pending) settle(st);
        else if (!r.ok) {
          if (r.fits) settle(st, new JobDeferred(new Date((Math.floor(Date.now() / 3600000) + 1) * 3600000).toISOString()));
          else await fail(st, new ApiError(422, 'MAILBOX_BYTE_BUDGET', 'Receipt exceeds the workspace byte budget.'));
        } else if (r.due) settle(st, new JobDeferred(r.due));
        else if (r.receive_held && p.receipt.binding?.kind !== 'byo') {
          try { await parkHeld(runtime, p.s3, p.receipt, p.sourceKey, workspaceId, p.sesMessageId); settle(st); }
          catch (error) { await fail(st, error); }
        } else toTransfer.push(st);
      }
    }

    // 4. Parallel copy, parse, attachment upload and rule evaluation.
    const ready: State[] = [];
    await Promise.all(toTransfer.map(async st => {
      try { st.prepared = await prepareMessage(runtime, st.p!, st.head!, st.item.job.attempts); ready.push(st); }
      catch (error) { await fail(st, error); }
    }));

    // 5. Commit all ready messages in arrival order under one ingest lane lock and one transaction.
    if (ready.length) {
      ready.sort((a, b) => a.p!.receivedAt.localeCompare(b.p!.receivedAt) || a.p!.sesMessageId.localeCompare(b.p!.sesMessageId));
      const policy = receivingPolicy(runtime.config), notice = (states: State[]) => storeNotice(runtime.inboxWake, workspaceId, wakeTargets(states.map(st => st.prepared!.entry.plan)));
      const stored: State[] = [];
      let runnable = 0;
      const committed = async (st: State, row: { queued_count: number; wait_ms: number; hold_ms: number } | undefined, batch?: number) => {
        runnable += row?.queued_count ?? 0;
        logIngested(st.p!, st.prepared!, st.headMs! + st.prepared!.rawMs, row, batch);
        settle(st);
        stored.push(st);
        if (st.p!.sourceKey.startsWith(HELD_PREFIX)) await dropHeld(runtime, st.p!.s3, st.p!.receipt, workspaceId, st.p!.sesMessageId, st.p!.sourceKey);
      };
      let rows: { queued_count: number; wait_ms: number; hold_ms: number }[] | undefined;
      if (ready.length > 1) try {
        rows = await storeIncomingBatch(runtime.db, workspaceId, ready.map(st => st.prepared!.entry), { policy, notice: notice(ready) });
      } catch { /* Stored one at a time below. */ }
      if (rows) for (const [i, st] of ready.entries()) await committed(st, rows[i], ready.length);
      // Isolate a single conflicting/invalid item (e.g. 40001 ownership/retention race) without failing siblings.
      else for (const st of ready) {
        try { await committed(st, await storeIncoming(runtime.db, st.prepared!.entry, { policy, notice: notice([st]) })); }
        catch (error) { await fail(st, error); }
      }
      // Committed: polls waiting on their inboxes read now (inbox-wake.ts).
      if (stored.length) await runtime.inboxWake?.notify(workspaceId, wakeTargets(stored.map(st => st.prepared!.entry.plan)));
      await wakeWebhooks(runtime, runnable);
    }
  } finally {
    await pool.destroy();
    for (const st of active) { mimeBytes -= st.reserved; inProgress.delete(st.key); }
  }
  return items.map(i => outcomes.get(i.job.id) ?? { id: i.job.id });
}

/** A single claimed job is a batch of one. */
const mailboxIngestHandler: JobHandler = Object.assign(
  async (runtime: Runtime, payload: Record<string, unknown>, job: JobContext) => {
    const [outcome] = await ingestBatch(runtime, [{ payload, job }]);
    if (outcome?.error !== undefined) throw outcome.error;
  },
  { batch: ingestBatch },
);

const claimUnroutedJob: JobHandler = retryDatabaseFailures(async (runtime, payload, job) => {
  const mailboxId = String(payload.mailboxId ?? '');
  if (!mailboxId) return;
  const { drainClaimUnrouted, parseClaimUnroutedMatch } = await import('../store.js');
  const match = parseClaimUnroutedMatch(payload);
  if (!match) {
    // Legacy unscoped jobs predate claimUnrouted: false and must not backfill all live assignments.
    log('warn', { code: 'CLAIM_UNROUTED_UNSCOPED_SKIPPED', workspaceId: job.workspaceId, mailboxId, jobId: job.id });
    return;
  }
  const res = await drainClaimUnrouted(runtime, job.workspaceId, mailboxId, { match, jobId: job.id });
  if (!res.done) throw new JobDeferred(new Date(Date.now() + 250).toISOString());
  // If an alias or rule was added while this job was running, queueClaimUnrouted marked rescan:true.
  const { rows: [again] } = await runtime.db.execute<{ rescan: boolean }>(sql`UPDATE jobs SET payload=payload-'rescan' WHERE id=${job.id} AND payload->>'rescan'='true' RETURNING true AS rescan`);
  if (again?.rescan) throw new JobDeferred(new Date(Date.now() + 100).toISOString());
});

export const mailboxIngestJobs: Record<string, JobHandler> = { ...stagingJobs, 'mail.archiveSent': retryDatabaseFailures(async (r, p, j) => (await import('../send.js')).archiveSentMessage(r, j.workspaceId, String(p.messageId))), 'mail.deleteObjects': deleteMailObjects, [recoveryPage]: retryDatabaseFailures(async runtime => recoverMailReceipts(runtime, true)), 'mailbox.claimUnrouted': claimUnroutedJob, 'mailbox.ingest': mailboxIngestHandler,
  'mailbox.relayReply': retryDatabaseFailures(async (r, p, j) => (await import('../relay/replies.js')).relayReplyJob(r, p, j)) };
