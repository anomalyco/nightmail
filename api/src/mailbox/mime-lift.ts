import { createHash, type Hash } from 'node:crypto';
import type { Email } from 'postal-mime';
import type { MimePart } from './mime-index.js';
import { MailRangeError, PARSE_LIMIT, RAW_MESSAGE_LIMIT } from './mime.js';

/**
 * Shared MIME attachment-lifting helpers and a bounded-memory streaming scanner for messages past PARSE_LIMIT (6 MiB)
 * up to RAW_MESSAGE_LIMIT (40 MiB).
 *
 * PostalMime holds roughly 4-6x its input in memory, so a 40 MiB message cannot be parsed whole in a 128 MB Worker
 * isolate. Instead, the streaming scanner reads the Bcc-scrubbed wire bytes once in bounded chunks, builds a small
 * skeleton (<= PARSE_LIMIT) with every attachment leaf >= LIFTED bytes replaced by a random-nonce marker, records the
 * exact MimePart byte-offset tree, and (when hashLifted is true) computes each lifted part's exact decoded byte length
 * and SHA-256 on the fly using a fixed 64 KiB scratch buffer. After PostalMime parses the skeleton and every marker is
 * verified to map 1-to-1 to an attachment, each lifted attachment is range-read, decoded and streamed straight to
 * object storage one at a time via decodeLiftedStream, never holding the raw message or decoded attachment in memory.
 */
export const LIFTED = 64 * 1024;
export const MAX_MIME_ATTACHMENTS = 100;
export const LARGE_MIME_BASE_BYTES = 4 * 1024 * 1024;
const SLAB_BYTES = 64 * 1024;
const CHUNK_SLICE = 64 * 1024;
const MAX_BOUNDARY_LEN = 70;
// '--' (2) + 70-char RFC 2046 boundary + '--' (2) + 128 trailing WSP + CRLF (2). Longer lines starting with an active
// boundary fail closed to unparsed so we never miss a delimiter PostalMime accepts with arbitrary trailing WSP.
const MAX_BOUNDARY_LINE = 204;
const MAX_QP_WSP = 64 * 1024;
const DEFAULT_HEADER_BYTES = 64 * 1024;
const DEFAULT_HEADER_LINES = 256;
const DEFAULT_TOTAL_HEADER_BYTES = 256 * 1024;
const DEFAULT_TOTAL_HEADER_LINES = 2048;
const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_RFC822_DEPTH = 4;
const DEFAULT_MAX_NODES = 200;
const DEFAULT_MAX_SCAN_MS = 5_000;
const DEFAULT_MAX_ACTIVE_MS = 5_000;
// Deterministic CPU/work budgets: in Cloudflare Workers, Date.now() does not advance during synchronous JS execution.
// A 40 MiB 76-col base64 message is ~538k lines (64-col ~635k) and only a handful of '--' boundary lines.
const DEFAULT_MAX_LINES = 2_000_000;
const DEFAULT_MAX_BOUNDARY_CANDIDATES = 200_000;
const DEFAULT_MAX_BOUNDARY_STEPS = 8_000_000;
// Printable ASCII (0x20..0x7e), 1..70 chars, no leading or trailing whitespace, no control chars or non-ASCII.
const STRICT_BOUNDARY = /^[\x21-\x7e](?:[\x20-\x7e]{0,68}[\x21-\x7e])?$/;
// RFC 5322 §3.6.8 field name (ftext): printable ASCII excluding ':', with NO whitespace before ':'.
const STRICT_FIELD_NAME = /^[!-9;-~]+$/;
// Strict RFC 2045 token (tchar subset: printable ASCII minus tspecials/braces).
const RFC2045_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const TOKEN_CHAR = new Uint8Array(128);
for (let c = 0x21; c <= 0x7e; c++) if (RFC2045_TOKEN.test(String.fromCharCode(c))) TOKEN_CHAR[c] = 1;
const isTokenChar = (c: number) => c < 128 && TOKEN_CHAR[c] === 1;
const isWspChar = (c: number) => c === 32 || c === 9;

/** Deterministic mismatch between a lifted part's scan-pass metadata and its decoded range stream. */
export class LiftedIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LiftedIntegrityError';
  }
}

/**
 * Produces a placeholder marker whose wire form decodes back to `marker` ONLY under `encoding`:
 * - base64: wire form is base64-encoded (raw/QP leave it encoded).
 * - quoted-printable: wire form encodes 'n' and '-' as =6E / =2D (raw leaves escapes; base64 mangles it).
 * - raw (7bit/8bit/binary): marker contains literal '=2D' (QP collapses it to '-'; base64 mangles it).
 * Any transfer-encoding differential with PostalMime therefore fails matchLiftedAttachments closed.
 */
export function encodeLiftMarker(encoding: LiftEncoding, nonce: string, index: number): { marker: string; wireMarker: string } {
  if (encoding === 'base64') {
    const marker = `nightmail-part-b64-${nonce}-${index}`;
    return { marker, wireMarker: Buffer.from(marker, 'latin1').toString('base64') };
  }
  if (encoding === 'quoted-printable') {
    const marker = `nightmail-part-qp-${nonce}-${index}`;
    return { marker, wireMarker: `=6Eightmail=2Dpart=2Dqp=2D${nonce}=2D${index}` };
  }
  const marker = `nightmail=2Dpart=2Draw-${nonce}-${index}`;
  return { marker, wireMarker: marker };
}

export type LiftEncoding = 'base64' | 'quoted-printable' | 'raw';

export type LiftedPart = {
  marker: string;
  /** Exact byte range [bodyStart, bodyEnd) in the Bcc-scrubbed wire message. */
  bodyStart: number;
  bodyEnd: number;
  encoding: LiftEncoding;
  /** True when a multipart boundary ended this part (rather than EOF or an inline message/rfc822 end). */
  ended: boolean;
  /** Exact decoded byte length (0 when hashLifted was false). */
  decodedSize: number;
  /** Lower-case hex SHA-256 of the decoded bytes ('' when hashLifted was false). */
  sha256: string;
};

export type MimeLiftScan = {
  skeleton: Uint8Array;
  index: MimePart;
  lifted: LiftedPart[];
  nonce: string;
};

export const mimeFieldOf = (header: string, name: string) =>
  new RegExp(`^${name}[ \\t]*:(.*)$`, 'im').exec(header.replace(/\r?\n[ \t]+/g, ' '))?.[1];
export const mimeValueOf = (text: string | undefined) => text?.split(';', 1)[0]!.trim().toLowerCase() || null;
/** The transfer encoding as PostalMime reads it: comments removed, trimmed, lower case. */
export const mimeEncodingOf = (text: string | undefined) => (text ?? '').replace(/\([^)]*\)/g, '').trim().toLowerCase();

export function liftEncodingKind(encoding: string): LiftEncoding | null {
  if (encoding === 'base64') return 'base64';
  if (encoding === 'quoted-printable') return 'quoted-printable';
  if (encoding === '' || encoding === '7bit' || encoding === '8bit' || encoding === 'binary') return 'raw';
  return null;
}

/** Whether a leaf part of this Content-Type and Content-Disposition is filed as an attachment by PostalMime. */
export function isLiftableLeaf(type: string, disposition: string | null): boolean {
  if (type.startsWith('multipart/')) return false;
  if ((type === 'text/plain' || type === 'text/html') && disposition !== 'attachment') return false;
  if (type === 'text/calendar' || type === 'application/ics') return false;
  return true;
}

function mimeParam(field: string, key: string): string | undefined {
  for (const match of field.matchAll(/;\s*([\w*-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/g)) {
    if (match[1]!.toLowerCase() === key) return (match[2]?.replace(/\\(.)/g, '$1') ?? match[3])?.slice(0, 255);
  }
  return undefined;
}

const trimWsp = (s: string) => {
  let a = 0, b = s.length;
  while (a < b && (s.charCodeAt(a) === 32 || s.charCodeAt(a) === 9)) a++;
  while (b > a && (s.charCodeAt(b - 1) === 32 || s.charCodeAt(b - 1) === 9)) b--;
  return s.slice(a, b);
};

/**
 * Strictly parses a Content-Type header left to right per RFC 2045:
 *   type "/" subtype *( ";" token "=" ( token / quoted-string ) ) [ ";" ]
 * Quotes are allowed ONLY to begin a parameter value right after '=' (plus optional WSP), closed by an unescaped '"'
 * and followed only by optional WSP and ';' or end-of-header. Rejects quotes in parameter names or unquoted values,
 * comments, control chars, non-ASCII, empty/valueless parameters (except a single trailing ';'), duplicate boundary,
 * and RFC 2231 boundary* so parameter framing can never diverge from PostalMime.
 */
function parseStrictContentType(field: string): { type: string; params: Map<string, string>; boundary: string | undefined } | null {
  const len = field.length;
  let i = 0;
  const skipWsp = () => { while (i < len && isWspChar(field.charCodeAt(i))) i++; };
  const readToken = (): string | null => {
    const start = i;
    while (i < len && isTokenChar(field.charCodeAt(i))) i++;
    return i > start ? field.slice(start, i) : null;
  };
  skipWsp();
  const main = readToken();
  if (!main || i >= len || field.charCodeAt(i) !== 47 /* '/' */) return null;
  i++;
  const sub = readToken();
  if (!sub) return null;
  const type = `${main}/${sub}`.toLowerCase();
  const params = new Map<string, string>();
  let boundary: string | undefined;
  for (;;) {
    skipWsp();
    if (i === len) break;
    if (field.charCodeAt(i) !== 59 /* ';' */) return null;
    i++;
    skipWsp();
    if (i === len) break; // Single optional trailing ';'.
    const rawName = readToken();
    if (!rawName) return null;
    skipWsp();
    if (i >= len || field.charCodeAt(i) !== 61 /* '=' */) return null;
    i++;
    skipWsp();
    if (i >= len) return null;
    let val: string;
    if (field.charCodeAt(i) === 34 /* '"' */) {
      i++;
      val = '';
      let closed = false;
      while (i < len) {
        const ch = field.charCodeAt(i++);
        if (ch === 34) { closed = true; break; }
        if (ch === 92 /* '\\' */) {
          if (i >= len) return null;
          const next = field.charCodeAt(i++);
          if (next !== 9 && (next < 0x20 || next > 0x7e)) return null;
          val += String.fromCharCode(next);
        } else {
          if (ch !== 9 && (ch < 0x20 || ch > 0x7e)) return null;
          val += String.fromCharCode(ch);
        }
      }
      if (!closed) return null;
    } else {
      const tok = readToken();
      if (!tok) return null;
      val = tok;
    }
    const name = rawName.toLowerCase();
    if (name.startsWith('boundary*')) return null;
    if (name === 'boundary') {
      if (boundary !== undefined) return null;
      if (val.length > MAX_BOUNDARY_LEN || !STRICT_BOUNDARY.test(val)) return null;
      boundary = val;
    }
    if (!params.has(name)) params.set(name, val);
  }
  return { type, params, boundary };
}

/** Finds the byte offset immediately after the root header block's blank line, or null if past limit. */
export function findHeaderEnd(bytes: Uint8Array, limit = DEFAULT_HEADER_BYTES): number | null {
  const cap = Math.min(bytes.byteLength, limit);
  if (cap >= 1 && bytes[0] === 10) return 1;
  if (cap >= 2 && bytes[0] === 13 && bytes[1] === 10) return 2;
  for (let i = bytes.indexOf(10); i >= 0 && i < cap; i = bytes.indexOf(10, i + 1)) {
    if (i + 1 < cap && bytes[i + 1] === 10) return i + 2;
    if (i + 2 < cap && bytes[i + 1] === 13 && bytes[i + 2] === 10) return i + 3;
  }
  return null;
}

/**
 * Cheap preflight on an already-fetched prefix of a > PARSE_LIMIT message: returns the root header end offset when the
 * root Content-Type could contain (or be) a liftable attachment, or null so plain-text/HTML/oversized-header messages
 * fall back to unparsed with zero extra storage reads.
 */
export function canLiftLargeMime(prefix: Uint8Array, maxHeaderBytes = DEFAULT_HEADER_BYTES): number | null {
  const end = findHeaderEnd(prefix, maxHeaderBytes);
  if (end === null || end >= maxHeaderBytes) return null;
  const header = Buffer.from(prefix.buffer, prefix.byteOffset, end).toString('latin1');
  const parsed = parsePartHeaders(header, 'text/plain');
  if (!parsed) return null;
  if (parsed.type.startsWith('multipart/')) return parsed.boundary ? end : null;
  if (parsed.type === 'message/rfc822' && parsed.disposition !== 'attachment') {
    return liftEncodingKind(parsed.cleanEncoding) === 'raw' ? end : null;
  }
  return isLiftableLeaf(parsed.type, parsed.disposition) && liftEncodingKind(parsed.cleanEncoding) !== null ? end : null;
}

type ParsedHeaders = {
  type: string;
  rawEncoding: string;
  cleanEncoding: string;
  disposition: string | null;
  charset?: string;
  filename?: string;
  boundary?: string;
};

const UNIQUE_MIME_FIELDS = new Set(['content-type', 'content-transfer-encoding', 'content-disposition']);

function parsePartHeaders(header: string, fallback: string): ParsedHeaders | null {
  // Reject any bare CR or double CR (\r\r\n): PostalMime treats \r\r\n as a blank header terminator and folds bare CRs.
  for (let i = 0; i < header.length; i++) {
    if (header.charCodeAt(i) === 13 && header.charCodeAt(i + 1) !== 10) return null;
  }
  const rawLines = header.split(/\r?\n/);
  // Drop the trailing empty entries produced by the terminating blank line (\r?\n or \r?\n\r?\n).
  while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
  const folded: string[][] = [];
  for (const line of rawLines) {
    if (!line) return null;
    const first = line.charCodeAt(0);
    if (first === 32 || first === 9) {
      if (!folded.length) return null;
      folded[folded.length - 1]!.push(line);
      continue;
    }
    const pos = line.indexOf(':');
    // Reject missing colon, empty field name, mbox "From ", non-ASCII, or whitespace before ':' (RFC 5322 obs-syntax).
    if (pos <= 0 || !STRICT_FIELD_NAME.test(line.slice(0, pos))) return null;
    folded.push([line]);
  }
  const fields = new Map<string, string>();
  for (const parts of folded) {
    // Unfold without collapsing WSP, matching PostalMime's processHeaders (preserves spaces in quoted boundaries).
    const line = parts.join('');
    const pos = line.indexOf(':');
    const key = line.slice(0, pos).toLowerCase();
    const value = trimWsp(line.slice(pos + 1));
    // Refuse conflicting duplicate MIME framing headers to avoid any differential with PostalMime.
    if (UNIQUE_MIME_FIELDS.has(key) && fields.has(key) && fields.get(key) !== value) return null;
    fields.set(key, value);
  }
  const rawCt = fields.get('content-type');
  const parsedCt = rawCt !== undefined ? parseStrictContentType(rawCt) : { type: fallback, params: new Map<string, string>(), boundary: undefined };
  if (!parsedCt) return null;
  const cte = fields.get('content-transfer-encoding');
  if (cte !== undefined && /[^\x09\x20-\x7e]/.test(cte)) return null;
  const cd = fields.get('content-disposition');
  const rawDisp = cd !== undefined ? trimWsp(cd.split(';', 1)[0]!) : '';
  if (cd !== undefined && !RFC2045_TOKEN.test(rawDisp)) return null;
  return {
    type: parsedCt.type,
    rawEncoding: (cte ?? '7bit').toLowerCase(),
    cleanEncoding: mimeEncodingOf(cte),
    disposition: rawDisp ? rawDisp.toLowerCase() : null,
    charset: parsedCt.params.get('charset')?.slice(0, 255),
    filename: mimeParam(cd ?? '', 'filename') ?? parsedCt.params.get('name')?.slice(0, 255),
    boundary: parsedCt.type.startsWith('multipart/') ? parsedCt.boundary : undefined,
  };
}

const BASE64 = new Int8Array(256).fill(-1);
'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.split('').forEach((c, i) => { BASE64[c.charCodeAt(0)] = i; });
const hexDigit = (byte: number) => byte >= 48 && byte <= 57 ? byte - 48 : byte >= 65 && byte <= 70 ? byte - 55 : byte >= 97 && byte <= 102 ? byte - 87 : -1;

/** Base64 as PostalMime decodes it: other bytes are skipped, and each '=' ends a unit, whose trailing single character
 *  carries no byte. */
export function base64Bytes(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.floor(src.length * 3 / 4) + 3);
  let n = 0, k = 0, a = 0, b = 0, c = 0;
  const flush = () => { if (k >= 2) out[n++] = (a << 2) | (b >> 4); if (k === 3) out[n++] = ((b & 15) << 4) | (c >> 2); k = 0; };
  for (let i = 0; i < src.length; i++) {
    const byte = src[i]!, v = BASE64[byte]!;
    if (v < 0) { if (byte === 61) flush(); continue; }
    if (k === 3) { out[n++] = (a << 2) | (b >> 4); out[n++] = ((b & 15) << 4) | (c >> 2); out[n++] = ((c & 3) << 6) | v; k = 0; continue; }
    if (k === 0) a = v; else if (k === 1) b = v; else c = v;
    k++;
  }
  flush();
  return out.subarray(0, n);
}

/** Quoted-printable as PostalMime decodes it: trailing white space is dropped, a final '=' is a soft line break, an
 *  invalid escape stays literal, and every other line keeps the break it came with, except a final one a boundary owns. */
export function qpBytes(src: Uint8Array, ended: boolean): Uint8Array {
  const out = new Uint8Array(src.length + 1);
  let n = 0, start = 0, pending: Uint8Array | null = null;
  while (start < src.length) {
    const lf = src.indexOf(10, start), stop = lf < 0 ? src.length : lf + 1;
    let end = stop;
    while (end > start && (src[end - 1] === 10 || src[end - 1] === 13)) end--;
    if (pending) { out.set(pending, n); n += pending.length; }
    let len = end;
    while (len > start && (src[len - 1] === 32 || src[len - 1] === 9)) len--;
    const soft = len > start && src[len - 1] === 61;
    if (soft) len--;
    for (let i = start; i < len; i++) {
      const high = src[i] === 61 && i + 2 < len ? hexDigit(src[i + 1]!) : -1, low = high < 0 ? -1 : hexDigit(src[i + 2]!);
      if (high >= 0 && low >= 0) { out[n++] = (high << 4) | low; i += 2; } else out[n++] = src[i]!;
    }
    pending = soft ? null : lf < 0 ? Uint8Array.of(10) : src.subarray(end, stop);
    start = stop;
  }
  if (!ended && pending) { out.set(pending, n); n += pending.length; }
  return out.subarray(0, n);
}

export type StreamingDecoder = {
  /** Feeds encoded bytes. Returns false if an internal safety bound (e.g. QP whitespace run) was exceeded. */
  push(chunk: Uint8Array): boolean;
  /** Flushes trailing state at end-of-part. Returns false if a safety bound was exceeded. */
  finish(): boolean;
};

/**
 * Streaming decoder matching base64Bytes / qpBytes / raw semantics. When `reuse` is true, `onBytes` receives a view
 * into a shared scratch buffer (valid only during the callback, ideal for hashing/counting). When false, each `onBytes`
 * call receives its own freshly allocated Uint8Array (safe to enqueue into a ReadableStream).
 */
export function createPartDecoder(encoding: LiftEncoding, ended: boolean, onBytes: (chunk: Uint8Array) => void, reuse: boolean | Uint8Array = false): StreamingDecoder {
  if (encoding === 'base64') {
    const minScratch = Math.floor(CHUNK_SLICE * 3 / 4) + 3;
    const scratch = reuse instanceof Uint8Array && reuse.length >= minScratch ? reuse : reuse ? new Uint8Array(minScratch) : null;
    let k = 0, a = 0, b = 0, c = 0, scratchLen = 0;
    const flushScratch = () => { if (scratch && scratchLen > 0) { onBytes(scratch.subarray(0, scratchLen)); scratchLen = 0; } };
    const decodeSlice = (src: Uint8Array) => {
      const maxOut = Math.floor(src.length * 3 / 4) + 3;
      if (scratch && scratchLen + maxOut > scratch.length) flushScratch();
      const out = scratch ?? new Uint8Array(maxOut);
      let n = scratch ? scratchLen : 0;
      for (let i = 0; i < src.length; i++) {
        const byte = src[i]!, v = BASE64[byte]!;
        if (v < 0) {
          if (byte === 61) {
            if (k >= 2) out[n++] = (a << 2) | (b >> 4);
            if (k === 3) out[n++] = ((b & 15) << 4) | (c >> 2);
            k = 0;
          }
          continue;
        }
        if (k === 3) {
          out[n++] = (a << 2) | (b >> 4);
          out[n++] = ((b & 15) << 4) | (c >> 2);
          out[n++] = ((c & 3) << 6) | v;
          k = 0;
          continue;
        }
        if (k === 0) a = v; else if (k === 1) b = v; else c = v;
        k++;
      }
      if (scratch) scratchLen = n;
      else if (n > 0) onBytes(out.subarray(0, n));
    };
    return {
      push(chunk) {
        for (let i = 0; i < chunk.length; i += CHUNK_SLICE) decodeSlice(chunk.subarray(i, Math.min(chunk.length, i + CHUNK_SLICE)));
        return true;
      },
      finish() {
        if (k >= 2) {
          if (scratch && scratchLen + 2 > scratch.length) flushScratch();
          const out = scratch ?? new Uint8Array(2);
          let n = scratch ? scratchLen : 0;
          out[n++] = (a << 2) | (b >> 4);
          if (k === 3) out[n++] = ((b & 15) << 4) | (c >> 2);
          if (scratch) scratchLen = n;
          else onBytes(out.subarray(0, n));
        }
        flushScratch();
        k = 0;
        return true;
      },
    };
  }
  if (encoding === 'raw') {
    // Coalesce tiny chunks into the shared scratch buffer when hashing so millions of short lines do not call
    // hash.update per line. When reuse is false, copy via new Uint8Array (Buffer.prototype.slice returns a view).
    const scratch = reuse instanceof Uint8Array && reuse.length >= CHUNK_SLICE ? reuse : reuse ? new Uint8Array(CHUNK_SLICE) : null;
    let scratchLen = 0, lastByte = -1;
    const flushScratch = () => { if (scratch && scratchLen > 0) { onBytes(scratch.subarray(0, scratchLen)); scratchLen = 0; } };
    return {
      push(chunk) {
        if (!chunk.length) return true;
        lastByte = chunk[chunk.length - 1]!;
        if (scratch) {
          if (chunk.length >= CHUNK_SLICE) {
            flushScratch();
            for (let i = 0; i < chunk.length; i += CHUNK_SLICE) onBytes(chunk.subarray(i, Math.min(chunk.length, i + CHUNK_SLICE)));
          } else {
            if (scratchLen + chunk.length > scratch.length) flushScratch();
            scratch.set(chunk, scratchLen);
            scratchLen += chunk.length;
          }
          return true;
        }
        for (let i = 0; i < chunk.length; i += CHUNK_SLICE) {
          onBytes(new Uint8Array(chunk.subarray(i, Math.min(chunk.length, i + CHUNK_SLICE))));
        }
        return true;
      },
      finish() {
        // PostalMime strips trailing bare CRs at EOF before appending LF; fail closed rather than diverge.
        if (!ended && lastByte === 13) return false;
        flushScratch();
        // A part ended by EOF (or an inline message/rfc822) keeps its last LF, and gets one if it has none.
        if (!ended && lastByte !== 10) onBytes(Uint8Array.of(10));
        return true;
      },
    };
  }
  // Quoted-printable: exact byte-for-byte streaming equivalent of qpBytes(src, ended), with WSP/CR runs capped at 64 KiB.
  let out = reuse instanceof Uint8Array && reuse.length >= CHUNK_SLICE ? reuse : new Uint8Array(CHUNK_SLICE), outLen = 0;
  const flushOut = () => {
    if (!outLen) return;
    if (reuse) onBytes(out.subarray(0, outLen));
    else onBytes(out.slice(0, outLen));
    outLen = 0;
  };
  const putByte = (byte: number) => {
    out[outLen++] = byte;
    if (outLen === out.length) flushOut();
  };
  // Pending EOL from the previous line: -1 = none (or soft break), otherwise `pendingCr` CRs followed by one LF.
  let pendingCr = -1;
  let inLine = false;
  // Trailing state on the current line:
  // - eqState: 0 = none, 1 = saw '=' (could be =XX or soft break), 2 = saw '=H' (eqHiByte is raw ASCII, eqHi is 0..15).
  // - softEq: saw '=' followed by at least one SP/TAB/CR (cannot be =XX, still a soft break if line ends after WSP/CR).
  // - wsp: SP/TAB bytes after the last non-WSP byte (or after softEq).
  // - crCount: CR bytes after wsp (part of EOL if followed by LF/EOF; literal CRs if followed by anything else).
  let eqState: 0 | 1 | 2 = 0, eqHiByte = 0, eqHi = 0, softEq = false;
  let wsp: Uint8Array | null = null, wspLen = 0, crCount = 0;
  const pushWsp = (byte: number): boolean => {
    if (wspLen >= MAX_QP_WSP) return false;
    if (!wsp) wsp = new Uint8Array(256);
    else if (wspLen === wsp.length) {
      const next = new Uint8Array(Math.min(MAX_QP_WSP, wsp.length * 2));
      next.set(wsp);
      wsp = next;
    }
    wsp[wspLen++] = byte;
    return true;
  };
  const flushPendingEol = () => {
    if (pendingCr < 0) return;
    for (let i = 0; i < pendingCr; i++) putByte(13);
    putByte(10);
    pendingCr = -1;
  };
  const flushTrailingLiteral = () => {
    if (eqState === 1) { putByte(61); eqState = 0; }
    else if (eqState === 2) { putByte(61); putByte(eqHiByte); eqState = 0; }
    if (softEq) { putByte(61); softEq = false; }
    for (let i = 0; i < wspLen; i++) putByte(wsp![i]!);
    wspLen = 0;
    for (let i = 0; i < crCount; i++) putByte(13);
    crCount = 0;
  };
  const endLine = (hadLf: boolean) => {
    // Strip trailing CRs (into EOL) and trailing SP/TAB (dropped), then check for a final '='.
    const eolCr = hadLf ? crCount : 0;
    crCount = 0;
    wspLen = 0;
    let soft = false;
    if (softEq || eqState === 1) {
      soft = true;
      softEq = false;
      eqState = 0;
    } else if (eqState === 2) {
      putByte(61);
      putByte(eqHiByte);
      eqState = 0;
    }
    pendingCr = soft ? -1 : eolCr;
    inLine = false;
  };
  return {
    push(chunk) {
      for (let i = 0; i < chunk.length; i++) {
        const byte = chunk[i]!;
        if (!inLine) {
          flushPendingEol();
          inLine = true;
        }
        if (byte === 10) { endLine(true); continue; }
        if (byte === 13) {
          if (eqState === 1) { softEq = true; eqState = 0; }
          else if (eqState === 2) { putByte(61); putByte(eqHiByte); eqState = 0; }
          if (++crCount > MAX_QP_WSP) return false;
          continue;
        }
        if (byte === 32 || byte === 9) {
          // A bare CR followed by SP/TAB is not part of EOL: flush everything before this SP/TAB as literal.
          if (crCount > 0) flushTrailingLiteral();
          else if (eqState === 1) { softEq = true; eqState = 0; }
          else if (eqState === 2) { putByte(61); putByte(eqHiByte); eqState = 0; }
          if (!pushWsp(byte)) return false;
          continue;
        }
        // Non-WSP, non-CR, non-LF byte.
        if (wspLen > 0 || crCount > 0 || softEq) flushTrailingLiteral();
        if (eqState === 1) {
          const h = hexDigit(byte);
          if (h >= 0) { eqState = 2; eqHiByte = byte; eqHi = h; continue; }
          putByte(61);
          eqState = 0;
          if (byte === 61) { eqState = 1; continue; }
          putByte(byte);
          continue;
        }
        if (eqState === 2) {
          const lo = hexDigit(byte);
          if (lo >= 0) { putByte((eqHi << 4) | lo); eqState = 0; continue; }
          putByte(61);
          putByte(eqHiByte);
          eqState = 0;
          if (byte === 61) { eqState = 1; continue; }
          putByte(byte);
          continue;
        }
        if (byte === 61) { eqState = 1; continue; }
        putByte(byte);
      }
      // When reusing a scratch buffer (scan-pass hashing), coalesce tiny pushes until the 64 KiB buffer fills or finish().
      if (!reuse) flushOut();
      return true;
    },
    finish() {
      if (inLine) endLine(false);
      if (!ended) flushPendingEol();
      flushOut();
      wsp = null;
      out = new Uint8Array(0);
      return true;
    },
  };
}

/**
 * Streams and decodes one lifted attachment from its exact wire-range stream [bodyStart, bodyEnd), enforcing the exact
 * raw byte count, decoded byte count and SHA-256 recorded during the scan pass.
 */
export function decodeLiftedStream(
  source: ReadableStream<Uint8Array>,
  part: LiftedPart,
  hooks?: { onProgress?: () => void; onError?: (error: Error) => void; signal?: AbortSignal },
): ReadableStream<Uint8Array> {
  const expectedRaw = part.bodyEnd - part.bodyStart;
  const hash = createHash('sha256');
  let rawRead = 0, decodedWritten = 0;
  let controller: TransformStreamDefaultController<Uint8Array> | null = null;
  const fail = (error: Error): never => { hooks?.onError?.(error); throw error; };
  const checkProgress = () => {
    if (!hooks?.onProgress) return;
    try { hooks.onProgress(); }
    catch (err) { fail(err instanceof Error ? err : new Error(String(err))); }
  };
  const decoder = createPartDecoder(part.encoding, part.ended, chunk => {
    decodedWritten += chunk.length;
    if (decodedWritten > part.decodedSize) fail(new LiftedIntegrityError('Decoded attachment length exceeded'));
    hash.update(chunk);
    controller!.enqueue(chunk);
  }, false);
  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    start(ctl) { controller = ctl; },
    transform(chunk) {
      checkProgress();
      rawRead += chunk.length;
      if (rawRead > expectedRaw) fail(new LiftedIntegrityError('Mail object range length changed'));
      if (!decoder.push(chunk)) fail(new LiftedIntegrityError('Attachment decoding exceeded safety bound'));
    },
    flush() {
      checkProgress();
      if (rawRead !== expectedRaw) fail(new MailRangeError('Incomplete mail object range'));
      if (!decoder.finish()) fail(new LiftedIntegrityError('Attachment decoding exceeded safety bound'));
      if (decodedWritten !== part.decodedSize || hash.digest('hex') !== part.sha256) {
        fail(new LiftedIntegrityError('Decoded attachment integrity mismatch'));
      }
    },
  }), hooks?.signal ? { signal: hooks.signal } : undefined);
}

/**
 * Matches PostalMime's parsed attachments back to the lifted parts by their random-nonce marker. Returns null if any
 * marker is missing, duplicated, or leaked into text/html, or if total attachments exceed maxAttachments.
 */
export function matchLiftedAttachments(mail: Email, lifted: readonly LiftedPart[], nonce: string, maxAttachments = MAX_MIME_ATTACHMENTS): (LiftedPart | null)[] | null {
  if (mail.attachments.length > maxAttachments) return null;
  if (!lifted.length) return mail.attachments.map(() => null);
  if (mail.text?.includes(nonce) || mail.html?.includes(nonce)) return null;
  const byMarker = new Map<string, LiftedPart>();
  for (const item of lifted) byMarker.set(item.marker, item);
  const found = new Set<string>();
  const matched: (LiftedPart | null)[] = [];
  for (const a of mail.attachments) {
    const content = a.content instanceof ArrayBuffer ? new Uint8Array(a.content)
      : typeof a.content === 'string' ? Buffer.from(a.content, 'latin1')
      : new Uint8Array(a.content.buffer, a.content.byteOffset, a.content.byteLength);
    let item: LiftedPart | undefined;
    if (content.length < 80) {
      const text = Buffer.from(content.buffer, content.byteOffset, content.byteLength).toString('latin1');
      item = byMarker.get(text);
      // PostalMime appends a trailing LF to a non-base64 part not ended by a boundary (e.g. a root leaf).
      if (!item && text.endsWith('\n')) {
        const candidate = byMarker.get(text.slice(0, -1));
        if (candidate && !candidate.ended && candidate.encoding !== 'base64') item = candidate;
      }
    }
    if (item) {
      if (found.has(item.marker)) return null;
      found.add(item.marker);
      matched.push(item);
    } else {
      matched.push(null);
    }
  }
  return found.size === byMarker.size ? matched : null;
}

export type MimeLiftScannerOptions = {
  skeletonLimit?: number;
  maxAttachments?: number;
  maxDepth?: number;
  maxRfc822Depth?: number;
  maxNodes?: number;
  maxHeaderBytes?: number;
  maxHeaderLines?: number;
  maxTotalHeaderBytes?: number;
  maxTotalHeaderLines?: number;
  liftThreshold?: number;
  /** Compute exact decodedSize and SHA-256 for each lifted part (set false when only body/index are needed, e.g. APPEND). */
  hashLifted?: boolean;
  /** Abort immediately after the root header if the root cannot be lifted (saves scanning > PARSE_LIMIT plain text). */
  requireLiftableRoot?: boolean;
  /** Wall-clock deadline for the whole scan in ms (checked per push / 64 KiB slice; default 5,000 ms). */
  maxScanMs?: number;
  /** Accumulated time spent inside push() in ms (Node backstop; default 5,000 ms). */
  maxActiveMs?: number;
  /** Deterministic cap on total scanned wire bytes (default RAW_MESSAGE_LIMIT = 40 MiB). */
  maxScanBytes?: number;
  /** Deterministic cap on total scanned lines (default 2,000,000; bounds CPU even when Date.now() is frozen). */
  maxLines?: number;
  /** Deterministic cap on lines entering boundary matching ('--' starts; default 200,000). */
  maxBoundaryCandidates?: number;
  /** Deterministic cap on total boundary-matcher steps across open multipart frames (default 8,000,000). */
  maxBoundarySteps?: number;
  /** Called before growing the skeleton; returning false aborts cleanly. */
  onSkeletonGrow?: (bytes: number) => boolean;
};

type ActiveLifted = {
  part: LiftedPart;
  decoder: StreamingDecoder | null;
  hash: Hash | null;
};

type Frame =
  | { kind: 'multipart'; node: MimePart; depth: number; rfc822Depth: number; boundary: string; delimiter: Uint8Array; phase: 'preamble' | 'child' | 'epilogue'; childFallback: 'message/rfc822' | 'text/plain' }
  | { kind: 'rfc822'; node: MimePart; depth: number; rfc822Depth: number }
  | { kind: 'leaf'; node: MimePart; depth: number; rfc822Depth: number; endedByBoundary: boolean; liftCandidate: boolean; encodingKind: LiftEncoding; bodyStart: number; lastByte: number; pending: Uint8Array | null; pendingLen: number; lifted: ActiveLifted | null };

type HeaderState = {
  start: number;
  depth: number;
  rfc822Depth: number;
  fallback: string;
  endedByBoundary: boolean;
  len: number;
  lines: number;
  lineStart: number;
};

const LF = Uint8Array.of(10);
const CR = Uint8Array.of(13);
const CRLF = Uint8Array.of(13, 10);

export function createMimeLiftScanner(options: MimeLiftScannerOptions = {}) {
  const skeletonLimit = options.skeletonLimit ?? PARSE_LIMIT;
  const maxAttachments = options.maxAttachments ?? MAX_MIME_ATTACHMENTS;
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxRfc822Depth = options.maxRfc822Depth ?? DEFAULT_MAX_RFC822_DEPTH;
  const maxNodes = options.maxNodes ?? DEFAULT_MAX_NODES;
  const maxHeaderBytes = options.maxHeaderBytes ?? DEFAULT_HEADER_BYTES;
  const maxHeaderLines = options.maxHeaderLines ?? DEFAULT_HEADER_LINES;
  const maxTotalHeaderBytes = options.maxTotalHeaderBytes ?? DEFAULT_TOTAL_HEADER_BYTES;
  const maxTotalHeaderLines = options.maxTotalHeaderLines ?? DEFAULT_TOTAL_HEADER_LINES;
  const liftThreshold = options.liftThreshold ?? LIFTED;
  const hashLifted = options.hashLifted ?? true;
  const requireLiftableRoot = options.requireLiftableRoot ?? false;
  const maxScanMs = options.maxScanMs ?? DEFAULT_MAX_SCAN_MS;
  const maxActiveMs = options.maxActiveMs ?? DEFAULT_MAX_ACTIVE_MS;
  const maxScanBytes = options.maxScanBytes ?? RAW_MESSAGE_LIMIT;
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxBoundaryCandidates = options.maxBoundaryCandidates ?? DEFAULT_MAX_BOUNDARY_CANDIDATES;
  const maxBoundarySteps = options.maxBoundarySteps ?? DEFAULT_MAX_BOUNDARY_STEPS;
  const onSkeletonGrow = options.onSkeletonGrow;
  const deadline = Date.now() + maxScanMs;
  let activeMs = 0;
  let timedOut = false;
  let totalLines = 0;
  let boundaryCandidates = 0;
  let boundarySteps = 0;

  const nonce = crypto.randomUUID().replace(/-/g, '');
  const slabs: (Uint8Array | null)[] = [];
  let slabPos = SLAB_BYTES;
  let skeletonBytes = 0;
  let aborted = false;
  let offset = 0;
  let nodes = 0;
  let totalHeaderBytes = 0;
  let totalHeaderLines = 0;
  let rootNode: MimePart | null = null;
  const stack: Frame[] = [];
  // Open (non-epilogue) multipart frames in outermost-to-innermost order, at most maxDepth + 1 entries.
  const openBounds: { stackIndex: number; delimiter: Uint8Array }[] = [];
  const lifted: LiftedPart[] = [];
  let headerBuf: Uint8Array | null = new Uint8Array(Math.min(4096, maxHeaderBytes));
  let headerState: HeaderState | null = { start: 0, depth: 0, rfc822Depth: 0, fallback: 'text/plain', endedByBoundary: false, len: 0, lines: 0, lineStart: 0 };

  // Line-framing state: strictly O(1) memory and O(1) per byte even for a 40 MiB line without '\n'.
  let lineMode: 'start' | 'maybeBoundary' | 'content' = 'start';
  let lineStartOffset = 0;
  let pendingEolLen: 0 | 1 | 2 = 0; // 1 = LF, 2 = CRLF
  let pendingEolExtraCr = false; // True when the held-back CRLF was immediately preceded by another CR (\r\r\n).
  let trailingCr = false;
  let prevBeforeTrailingCr = false;
  const boundaryBuf = new Uint8Array(MAX_BOUNDARY_LINE);
  let boundaryLen = 0;
  // Incremental per-open-boundary matcher state for the current maybeBoundary line (no prefix rescanning).
  const B_DEAD = 0, B_PREFIX = 1, B_EXACT = 2, B_DASH1 = 3, B_WSP_OPEN = 4, B_WSP_CLOSE = 5, B_CR_OPEN = 6, B_CR_CLOSE = 7;
  const bState = new Uint8Array(maxDepth + 2);
  let bWspOnly = false;
  // At most one leaf is open at a time, so all candidate/lifted leaves share one pending buffer and one decode scratch.
  let sharedPending: Uint8Array | null = null;
  let sharedScratch: Uint8Array | null = null;

  const abort = () => {
    if (aborted) return;
    aborted = true;
    slabs.length = 0;
    skeletonBytes = 0;
    stack.length = 0;
    openBounds.length = 0;
    lifted.length = 0;
    headerBuf = null;
    headerState = null;
    sharedPending = null;
    sharedScratch = null;
    rootNode = null;
  };

  const emitSkeleton = (data: Uint8Array) => {
    if (aborted || !data.length) return;
    const next = skeletonBytes + data.length;
    if (next > skeletonLimit || (onSkeletonGrow && !onSkeletonGrow(next))) { abort(); return; }
    let pos = 0;
    while (pos < data.length) {
      if (slabPos === SLAB_BYTES) {
        slabs.push(new Uint8Array(SLAB_BYTES));
        slabPos = 0;
      }
      const slab = slabs[slabs.length - 1]!;
      const take = Math.min(SLAB_BYTES - slabPos, data.length - pos);
      slab.set(data.subarray(pos, pos + take), slabPos);
      slabPos += take;
      pos += take;
    }
    skeletonBytes = next;
  };

  const hasOpenBoundary = () => openBounds.length > 0;

  const ensureHeaderCap = (need: number): boolean => {
    if (need >= maxHeaderBytes) return false;
    if (!headerBuf) return false;
    if (need <= headerBuf.length) return true;
    let cap = headerBuf.length;
    while (cap < need) cap = Math.min(maxHeaderBytes, cap * 2);
    const next = new Uint8Array(cap);
    next.set(headerBuf.subarray(0, headerState!.len));
    headerBuf = next;
    return true;
  };

  const finishHeader = (bodyStart: number) => {
    const hs = headerState!;
    const rawHeader = headerBuf!.subarray(0, hs.len);
    emitSkeleton(rawHeader);
    if (aborted) return;
    if (++nodes > maxNodes || hs.depth > maxDepth) { abort(); return; }
    const text = Buffer.from(rawHeader.buffer, rawHeader.byteOffset, rawHeader.byteLength).toString('latin1');
    const parsed = parsePartHeaders(text, hs.fallback);
    if (!parsed) { abort(); return; }
    const node: MimePart = {
      offset: hs.start,
      length: 0,
      headerLength: bodyStart - hs.start,
      type: parsed.type,
      encoding: parsed.rawEncoding,
      charset: parsed.charset,
      filename: parsed.filename,
    };
    const parent = stack[stack.length - 1];
    if (parent) {
      parent.node.parts ??= [];
      parent.node.parts.push(node);
    } else {
      rootNode = node;
    }
    headerState = null;

    if (parsed.type.startsWith('multipart/') && parsed.boundary) {
      for (const f of stack) {
        if (f.kind === 'multipart' && f.phase !== 'epilogue' &&
          (f.boundary === parsed.boundary || f.boundary + '--' === parsed.boundary || parsed.boundary + '--' === f.boundary)) {
          abort();
          return;
        }
      }
      const delimiter = Buffer.from('--' + parsed.boundary, 'latin1');
      node.parts = [];
      stack.push({
        kind: 'multipart',
        node,
        depth: hs.depth,
        rfc822Depth: hs.rfc822Depth,
        boundary: parsed.boundary,
        delimiter,
        phase: 'preamble',
        childFallback: parsed.type === 'multipart/digest' ? 'message/rfc822' : 'text/plain',
      });
      openBounds.push({ stackIndex: stack.length - 1, delimiter });
      return;
    }
    const encKind = liftEncodingKind(parsed.cleanEncoding);
    if (parsed.type === 'message/rfc822' && parsed.disposition !== 'attachment' && encKind === 'raw') {
      if (hs.rfc822Depth + 1 > maxRfc822Depth || hs.depth + 1 > maxDepth) { abort(); return; }
      node.parts = [];
      stack.push({ kind: 'rfc822', node, depth: hs.depth, rfc822Depth: hs.rfc822Depth });
      headerState = { start: bodyStart, depth: hs.depth + 1, rfc822Depth: hs.rfc822Depth + 1, fallback: 'text/plain', endedByBoundary: false, len: 0, lines: 0, lineStart: 0 };
      return;
    }
    const liftCandidate = isLiftableLeaf(parsed.type, parsed.disposition) && encKind !== null;
    if (!parent && requireLiftableRoot && !liftCandidate) { abort(); return; }
    stack.push({
      kind: 'leaf',
      node,
      depth: hs.depth,
      rfc822Depth: hs.rfc822Depth,
      endedByBoundary: hs.endedByBoundary,
      liftCandidate,
      encodingKind: encKind ?? 'raw',
      bodyStart,
      lastByte: -1,
      pending: null,
      pendingLen: 0,
      lifted: null,
    });
  };

  /** Delivers bytes belonging to the current header block (no '\n' except possibly the final byte when `endedLine`). */
  const deliverHeader = (data: Uint8Array, endedLine: boolean, endOffset: number) => {
    const hs = headerState!;
    if (!ensureHeaderCap(hs.len + data.length)) { abort(); return; }
    headerBuf!.set(data, hs.len);
    hs.len += data.length;
    if (!endedLine) return;
    const lineLen = hs.len - hs.lineStart;
    // The only legal CR in a header line is immediately before the terminating LF (reject bare CR and \r\r\n).
    const crStop = hs.len - 2;
    for (let i = hs.lineStart; i < crStop; i++) {
      if (headerBuf![i] === 13) { abort(); return; }
    }
    const blank = lineLen === 1 || (lineLen === 2 && headerBuf![hs.lineStart] === 13);
    if (blank) {
      finishHeader(endOffset);
      return;
    }
    if (++hs.lines > maxHeaderLines || ++totalHeaderLines > maxTotalHeaderLines || (totalHeaderBytes += lineLen) > maxTotalHeaderBytes) {
      abort();
      return;
    }
    hs.lineStart = hs.len;
  };

  const promoteLeaf = (leaf: Extract<Frame, { kind: 'leaf' }>) => {
    if (lifted.length >= maxAttachments) { abort(); return; }
    const { marker, wireMarker } = encodeLiftMarker(leaf.encodingKind, nonce, lifted.length);
    const part: LiftedPart = {
      marker,
      bodyStart: leaf.bodyStart,
      bodyEnd: leaf.bodyStart,
      encoding: leaf.encodingKind,
      ended: leaf.endedByBoundary,
      decodedSize: 0,
      sha256: '',
    };
    const hash = hashLifted ? createHash('sha256') : null;
    if (hashLifted && !sharedScratch) sharedScratch = new Uint8Array(CHUNK_SLICE);
    const decoder = hashLifted ? createPartDecoder(leaf.encodingKind, leaf.endedByBoundary, chunk => {
      part.decodedSize += chunk.length;
      hash!.update(chunk);
    }, sharedScratch!) : null;
    const active: ActiveLifted = { part, decoder, hash };
    leaf.lifted = active;
    lifted.push(part);
    emitSkeleton(Buffer.from(wireMarker, 'latin1'));
    if (aborted) return;
    if (leaf.pending && leaf.pendingLen > 0 && decoder && !decoder.push(leaf.pending.subarray(0, leaf.pendingLen))) {
      abort();
      return;
    }
    leaf.pending = null;
    leaf.pendingLen = 0;
  };

  const deliverBody = (data: Uint8Array) => {
    if (aborted || !data.length) return;
    const top = stack[stack.length - 1];
    if (!top || top.kind !== 'leaf' || !top.liftCandidate) {
      emitSkeleton(data);
      return;
    }
    top.lastByte = data[data.length - 1]!;
    if (top.lifted) {
      if (top.lifted.decoder && !top.lifted.decoder.push(data)) abort();
      return;
    }
    if (top.pendingLen + data.length >= liftThreshold) {
      promoteLeaf(top);
      if (aborted) return;
      if (top.lifted!.decoder && !top.lifted!.decoder.push(data)) abort();
      return;
    }
    if (!top.pending) top.pending = (sharedPending ??= new Uint8Array(liftThreshold));
    top.pending.set(data, top.pendingLen);
    top.pendingLen += data.length;
  };

  const flushPendingEolToBody = () => {
    if (pendingEolLen === 0) return;
    const eol = pendingEolLen === 2 ? CRLF : LF;
    pendingEolLen = 0;
    pendingEolExtraCr = false;
    deliverBody(eol);
  };

  const closeFramesAbove = (keepIndex: number, endOffset: number) => {
    while (openBounds.length && openBounds[openBounds.length - 1]!.stackIndex > keepIndex) openBounds.pop();
    while (stack.length - 1 > keepIndex) {
      const f = stack.pop()!;
      f.node.length = endOffset - f.node.offset;
      if (f.kind === 'leaf') {
        if (f.lifted) {
          // PostalMime strips trailing bare CRs at EOF (or inline message/rfc822 end) before appending LF;
          // enforce in scanner framing so it also fails closed when hashLifted is false (e.g. IMAP APPEND).
          if (!f.endedByBoundary && f.encodingKind === 'raw' && f.lastByte === 13) { abort(); return; }
          f.lifted.part.bodyEnd = endOffset;
          if (f.lifted.decoder) {
            if (!f.lifted.decoder.finish()) { abort(); return; }
            f.lifted.part.sha256 = f.lifted.hash!.digest('hex');
            f.lifted.decoder = null;
            f.lifted.hash = null;
          }
        } else if (f.pending && f.pendingLen > 0) {
          emitSkeleton(f.pending.subarray(0, f.pendingLen));
          f.pending = null;
          f.pendingLen = 0;
          if (aborted) return;
        }
      }
    }
  };

  /**
   * Advances the incremental boundary matcher by one non-LF byte at line index `idx` (O(1) per byte; no rescanning).
   * Returns true if at least one open boundary can still match, false to spill as ordinary content, and calls abort()
   * if a candidate `--<boundary>[--][ \t]*\r` is followed by anything other than LF (e.g. `--B\r\r\n` or `--B\rx`),
   * since PostalMime strips runs of trailing CRs before matching boundaries.
   */
  const stepBoundaryByte = (idx: number, byte: number): boolean => {
    let alive = 0, allWsp = true;
    const count = openBounds.length;
    boundarySteps += count;
    if (boundarySteps > maxBoundarySteps) { abort(); return false; }
    for (let k = 0; k < count; k++) {
      let st = bState[k]!;
      if (st === B_DEAD) continue;
      if (st === B_CR_OPEN || st === B_CR_CLOSE) { abort(); return false; }
      if (st === B_PREFIX) {
        const d = openBounds[k]!.delimiter;
        st = byte === d[idx] ? (idx + 1 === d.length ? B_EXACT : B_PREFIX) : B_DEAD;
      } else if (st === B_EXACT) {
        st = byte === 45 ? B_DASH1 : (byte === 32 || byte === 9) ? B_WSP_OPEN : byte === 13 ? B_CR_OPEN : B_DEAD;
      } else if (st === B_DASH1) {
        st = byte === 45 ? B_WSP_CLOSE : B_DEAD;
      } else if (st === B_WSP_OPEN) {
        st = (byte === 32 || byte === 9) ? B_WSP_OPEN : byte === 13 ? B_CR_OPEN : B_DEAD;
      } else {
        st = (byte === 32 || byte === 9) ? B_WSP_CLOSE : byte === 13 ? B_CR_CLOSE : B_DEAD;
      }
      bState[k] = st;
      if (st !== B_DEAD) {
        alive++;
        if (st !== B_WSP_OPEN && st !== B_WSP_CLOSE) allWsp = false;
      }
    }
    bWspOnly = alive > 0 && allWsp;
    return alive > 0;
  };

  const resolveBoundaryLine = (hadLf: boolean, lineEndOffset: number) => {
    let hitOpen = -1, closing = false;
    for (let k = 0; k < openBounds.length; k++) {
      const st = bState[k]!;
      // A bare CR at EOF right after `--<boundary>[--][ \t]*` is stripped by PostalMime; fail closed.
      if (!hadLf && (st === B_CR_OPEN || st === B_CR_CLOSE)) { abort(); return; }
      if (hitOpen < 0 && (st === B_EXACT || st === B_WSP_OPEN || st === B_WSP_CLOSE || st === B_CR_OPEN || st === B_CR_CLOSE)) {
        hitOpen = k;
        closing = st === B_WSP_CLOSE || st === B_CR_CLOSE;
      }
    }
    if (hitOpen >= 0) {
      // Fail closed on an outer boundary closing over an unclosed inner multipart, a boundary inside a header block,
      // or a preceding line ending in \r\r\n (PostalMime consumes all trailing CRs as the boundary's line break).
      if (hitOpen !== openBounds.length - 1 || headerState !== null || pendingEolExtraCr) { abort(); return; }
      const stackIndex = openBounds[hitOpen]!.stackIndex;
      const frame = stack[stackIndex] as Extract<Frame, { kind: 'multipart' }>;
      if (frame.phase === 'child') {
        closeFramesAbove(stackIndex, lineStartOffset - pendingEolLen);
        if (aborted) return;
      }
      if (pendingEolLen > 0) {
        emitSkeleton(pendingEolLen === 2 ? CRLF : LF);
        pendingEolLen = 0;
        pendingEolExtraCr = false;
      }
      emitSkeleton(boundaryBuf.subarray(0, boundaryLen));
      if (hadLf) emitSkeleton(LF);
      boundaryLen = 0;
      bWspOnly = false;
      lineMode = 'start';
      if (aborted) return;
      if (closing) {
        frame.phase = 'epilogue';
        openBounds.pop();
      } else {
        if (!hadLf) { abort(); return; }
        frame.phase = 'child';
        headerState = {
          start: lineEndOffset,
          depth: frame.depth + 1,
          rfc822Depth: frame.rfc822Depth,
          fallback: frame.childFallback,
          endedByBoundary: true,
          len: 0,
          lines: 0,
          lineStart: 0,
        };
      }
      return;
    }
    // Not a boundary: deliver as ordinary header or body line.
    if (headerState !== null) {
      deliverHeader(boundaryBuf.subarray(0, boundaryLen), false, lineEndOffset);
      if (!aborted && hadLf) deliverHeader(LF, true, lineEndOffset);
    } else {
      flushPendingEolToBody();
      if (hadLf) {
        const hasCr = boundaryLen > 0 && boundaryBuf[boundaryLen - 1] === 13;
        const extraCr = hasCr && boundaryLen >= 2 && boundaryBuf[boundaryLen - 2] === 13;
        deliverBody(boundaryBuf.subarray(0, hasCr ? boundaryLen - 1 : boundaryLen));
        pendingEolLen = hasCr ? 2 : 1;
        pendingEolExtraCr = extraCr;
      } else {
        deliverBody(boundaryBuf.subarray(0, boundaryLen));
      }
    }
    boundaryLen = 0;
    bWspOnly = false;
    lineMode = 'start';
  };

  const spillBoundaryPrefix = (currentOffset: number) => {
    if (headerState !== null) {
      deliverHeader(boundaryBuf.subarray(0, boundaryLen), false, currentOffset);
    } else {
      flushPendingEolToBody();
      if (boundaryLen > 0 && boundaryBuf[boundaryLen - 1] === 13) {
        deliverBody(boundaryBuf.subarray(0, boundaryLen - 1));
        trailingCr = true;
        prevBeforeTrailingCr = boundaryLen >= 2 && boundaryBuf[boundaryLen - 2] === 13;
      } else {
        deliverBody(boundaryBuf.subarray(0, boundaryLen));
      }
    }
    boundaryLen = 0;
    bWspOnly = false;
    lineMode = 'content';
  };

  const pushSlice = (chunk: Uint8Array) => {
    let pos = 0;
    const len = chunk.length;
    while (pos < len && !aborted) {
      if (lineMode === 'start') {
        lineStartOffset = offset + pos;
        // Every MIME boundary begins with '--'; skip maybeBoundary when the second byte is already known not to be '-'.
        if (chunk[pos] === 45 && hasOpenBoundary() && (pos + 1 >= len || chunk[pos + 1] === 45)) {
          if (++boundaryCandidates > maxBoundaryCandidates || (boundarySteps += openBounds.length) > maxBoundarySteps) { abort(); return; }
          lineMode = 'maybeBoundary';
          boundaryLen = 0;
          bWspOnly = false;
          for (let k = 0; k < openBounds.length; k++) bState[k] = B_PREFIX;
          continue;
        }
        if (headerState === null) flushPendingEolToBody();
        lineMode = 'content';
        continue;
      }
      if (lineMode === 'maybeBoundary') {
        const byte = chunk[pos++]!;
        if (byte === 10) {
          if (++totalLines > maxLines) { abort(); return; }
          resolveBoundaryLine(true, offset + pos);
          continue;
        }
        if (boundaryLen === MAX_BOUNDARY_LINE) {
          // Still matching --<boundary>[--] followed by > 128 bytes of trailing WSP; fail closed to unparsed.
          abort();
          return;
        }
        if (bWspOnly && (byte === 32 || byte === 9)) {
          if (++boundarySteps > maxBoundarySteps) { abort(); return; }
          boundaryBuf[boundaryLen++] = byte;
          continue;
        }
        const idx = boundaryLen;
        boundaryBuf[boundaryLen++] = byte;
        if (!stepBoundaryByte(idx, byte) && !aborted) spillBoundaryPrefix(offset + pos);
        continue;
      }
      // lineMode === 'content'
      if (headerState !== null) {
        const nl = chunk.indexOf(10, pos);
        if (nl < 0) {
          deliverHeader(chunk.subarray(pos, len), false, offset + len);
          pos = len;
        } else {
          if (++totalLines > maxLines) { abort(); return; }
          deliverHeader(chunk.subarray(pos, nl + 1), true, offset + nl + 1);
          pos = nl + 1;
          lineMode = 'start';
        }
        continue;
      }
      // Body content: coalesce consecutive lines whose next line cannot start with '--' into one deliverBody call.
      const checkDash = hasOpenBoundary();
      let cur = pos;
      let nl = chunk.indexOf(10, cur);
      while (nl >= 0 && nl + 1 < len && (!checkDash || chunk[nl + 1] !== 45 || (nl + 2 < len && chunk[nl + 2] !== 45))) {
        if (++totalLines > maxLines) { abort(); return; }
        cur = nl + 1;
        nl = chunk.indexOf(10, cur);
      }
      if (nl >= 0 && ++totalLines > maxLines) { abort(); return; }
      if (nl < 0) {
        const hadTrailingCr = trailingCr;
        if (hadTrailingCr) { trailingCr = false; prevBeforeTrailingCr = false; deliverBody(CR); }
        if (chunk[len - 1] === 13) {
          deliverBody(chunk.subarray(pos, len - 1));
          trailingCr = true;
          prevBeforeTrailingCr = len - 1 > pos ? chunk[len - 2] === 13 : hadTrailingCr;
        } else {
          deliverBody(chunk.subarray(pos, len));
        }
        pos = len;
      } else {
        if (nl === pos && trailingCr) {
          pendingEolLen = 2;
          pendingEolExtraCr = prevBeforeTrailingCr;
          trailingCr = false;
          prevBeforeTrailingCr = false;
        } else {
          const hadTrailingCr = trailingCr;
          if (hadTrailingCr) { trailingCr = false; prevBeforeTrailingCr = false; deliverBody(CR); }
          if (nl > pos && chunk[nl - 1] === 13) {
            const extraCr = nl - 1 > pos ? chunk[nl - 2] === 13 : hadTrailingCr;
            deliverBody(chunk.subarray(pos, nl - 1));
            pendingEolLen = 2;
            pendingEolExtraCr = extraCr;
          } else {
            deliverBody(chunk.subarray(pos, nl));
            pendingEolLen = 1;
            pendingEolExtraCr = false;
          }
        }
        pos = nl + 1;
        lineMode = 'start';
      }
    }
    offset += len;
  };

  return {
    get aborted() { return aborted; },
    get timedOut() { return timedOut; },
    get skeletonBytes() { return skeletonBytes; },
    abort,
    push(chunk: Uint8Array): boolean {
      if (aborted) return false;
      if (offset + chunk.length > maxScanBytes) { abort(); return false; }
      for (let i = 0; i < chunk.length && !aborted; i += CHUNK_SLICE) {
        const started = Date.now();
        if (started >= deadline || activeMs >= maxActiveMs) { timedOut = true; abort(); return false; }
        pushSlice(chunk.subarray(i, Math.min(chunk.length, i + CHUNK_SLICE)));
        const ended = Date.now();
        activeMs += Math.max(0, ended - started);
        if (!aborted && (ended >= deadline || activeMs >= maxActiveMs)) { timedOut = true; abort(); return false; }
      }
      return !aborted;
    },
    finish(): MimeLiftScan | null {
      if (aborted) return null;
      if (Date.now() >= deadline || activeMs >= maxActiveMs) { timedOut = true; abort(); return null; }
      if (lineMode === 'maybeBoundary') resolveBoundaryLine(false, offset);
      if (aborted || headerState !== null || !rootNode) { abort(); return null; }
      if (trailingCr) { trailingCr = false; prevBeforeTrailingCr = false; deliverBody(CR); }
      flushPendingEolToBody();
      if (aborted || openBounds.length > 0) { abort(); return null; }
      closeFramesAbove(-1, offset);
      if (aborted) return null;
      let skeleton: Uint8Array;
      if (slabs.length === 0) {
        skeleton = new Uint8Array(0);
      } else if (slabs.length === 1) {
        skeleton = slabs[0]!.subarray(0, skeletonBytes);
        slabs.length = 0;
      } else {
        skeleton = new Uint8Array(skeletonBytes);
        let at = 0;
        for (let i = 0; i < slabs.length; i++) {
          const slab = slabs[i]!;
          const take = Math.min(slab.length, skeletonBytes - at);
          skeleton.set(slab.subarray(0, take), at);
          slabs[i] = null;
          at += take;
        }
        slabs.length = 0;
      }
      headerBuf = null;
      sharedPending = null;
      sharedScratch = null;
      return { skeleton, index: rootNode, lifted: lifted.slice(), nonce };
    },
  };
}

/**
 * Scans a large Bcc-scrubbed message starting from its already-fetched `prefix`, then streaming the remaining bytes
 * [prefix.length, sizeBytes) from `readRange`. Cancels the stream immediately if the scanner aborts or `onProgress`
 * returns false (returns null). Throws only on storage/range I/O errors (including short or overlong responses from an
 * untrusted BYO bucket).
 */
export async function scanLargeMime(input: {
  prefix: Uint8Array;
  sizeBytes: number;
  readRange: (offset: number, length: number) => Promise<ReadableStream<Uint8Array>>;
  options?: MimeLiftScannerOptions;
  /** Called before opening the range and on each streamed chunk; returning false aborts and cancels the stream. */
  onProgress?: () => boolean | void;
}): Promise<MimeLiftScan | null> {
  const scanner = createMimeLiftScanner(input.options);
  const prefixLen = input.prefix.byteLength;
  if (!scanner.push(input.prefix)) return null;
  // Drop the caller's prefix reference on our input object so its backing buffer can be collected during the stream.
  input.prefix = new Uint8Array(0);
  if (input.onProgress?.() === false) { scanner.abort(); return null; }
  const remaining = input.sizeBytes - prefixLen;
  if (remaining > 0) {
    const stream = await input.readRange(prefixLen, remaining);
    const reader = stream.getReader();
    let seen = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        seen += value.byteLength;
        if (seen > remaining) throw new LiftedIntegrityError('Mail object range length changed');
        if (input.onProgress?.() === false || !scanner.push(value)) {
          scanner.abort();
          await reader.cancel().catch(() => {});
          return null;
        }
      }
      if (seen !== remaining) throw new MailRangeError('Incomplete mail object range');
    } catch (error) {
      scanner.abort();
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  }
  return scanner.finish();
}
