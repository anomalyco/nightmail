import { createHash, type Hash } from 'node:crypto';
import type { Email } from 'postal-mime';
import type { MimePart } from './mime-index.js';
import { PARSE_LIMIT } from './mime.js';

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
const MAX_BOUNDARY_LINE = 1024;
const MAX_QP_WSP = 64 * 1024;
const DEFAULT_HEADER_BYTES = 64 * 1024;
const DEFAULT_HEADER_LINES = 256;
const DEFAULT_TOTAL_HEADER_BYTES = 256 * 1024;
const DEFAULT_TOTAL_HEADER_LINES = 2048;
const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_RFC822_DEPTH = 4;
const DEFAULT_MAX_NODES = 200;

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

/** Extracts a single unambiguous RFC 2046 boundary parameter (1..70 chars); returns null if ambiguous or RFC 2231. */
function strictBoundary(field: string): { boundary: string | undefined; ambiguous: boolean } {
  let found: string | undefined;
  for (const match of field.matchAll(/;\s*([\w*-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/g)) {
    const name = match[1]!.toLowerCase();
    if (name.startsWith('boundary*')) return { boundary: undefined, ambiguous: true };
    if (name !== 'boundary') continue;
    if (found !== undefined) return { boundary: undefined, ambiguous: true };
    found = match[2]?.replace(/\\(.)/g, '$1') ?? match[3] ?? '';
    if (!found || found.length > MAX_BOUNDARY_LEN || /[\r\n]/.test(found)) return { boundary: undefined, ambiguous: true };
  }
  return { boundary: found, ambiguous: false };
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
  const fields = new Map<string, string>();
  for (const line of header.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    if (!line) continue;
    const pos = line.indexOf(':');
    if (pos <= 0) continue;
    const key = line.slice(0, pos).trim().toLowerCase();
    const value = line.slice(pos + 1).trim();
    // Refuse conflicting duplicate MIME framing headers to avoid any differential with PostalMime.
    if (UNIQUE_MIME_FIELDS.has(key) && fields.has(key) && fields.get(key) !== value) return null;
    fields.set(key, value);
  }
  const ct = fields.get('content-type') ?? fallback;
  const type = ct.split(';', 1)[0]!.trim().toLowerCase() || fallback;
  const cte = fields.get('content-transfer-encoding');
  const cd = fields.get('content-disposition');
  const b = type.startsWith('multipart/') ? strictBoundary(ct) : { boundary: undefined, ambiguous: false };
  if (b.ambiguous) return null;
  return {
    type,
    rawEncoding: (cte ?? '7bit').toLowerCase(),
    cleanEncoding: mimeEncodingOf(cte),
    disposition: mimeValueOf(cd),
    charset: mimeParam(ct, 'charset'),
    filename: mimeParam(cd ?? '', 'filename') ?? mimeParam(ct, 'name'),
    boundary: b.boundary,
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
    let k = 0, a = 0, b = 0, c = 0;
    const decodeSlice = (src: Uint8Array) => {
      const out = scratch ?? new Uint8Array(Math.floor(src.length * 3 / 4) + 3);
      let n = 0;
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
      if (n > 0) onBytes(out.subarray(0, n));
    };
    return {
      push(chunk) {
        for (let i = 0; i < chunk.length; i += CHUNK_SLICE) decodeSlice(chunk.subarray(i, Math.min(chunk.length, i + CHUNK_SLICE)));
        return true;
      },
      finish() {
        if (k >= 2) {
          const out = scratch ?? new Uint8Array(2);
          let n = 0;
          out[n++] = (a << 2) | (b >> 4);
          if (k === 3) out[n++] = ((b & 15) << 4) | (c >> 2);
          onBytes(out.subarray(0, n));
        }
        k = 0;
        return true;
      },
    };
  }
  if (encoding === 'raw') {
    let lastByte = -1;
    return {
      push(chunk) {
        if (!chunk.length) return true;
        lastByte = chunk[chunk.length - 1]!;
        for (let i = 0; i < chunk.length; i += CHUNK_SLICE) {
          const slice = chunk.subarray(i, Math.min(chunk.length, i + CHUNK_SLICE));
          onBytes(reuse ? slice : slice.slice());
        }
        return true;
      },
      finish() {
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
      flushOut();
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
export function decodeLiftedStream(source: ReadableStream<Uint8Array>, part: LiftedPart): ReadableStream<Uint8Array> {
  const expectedRaw = part.bodyEnd - part.bodyStart;
  const hash = createHash('sha256');
  let rawRead = 0, decodedWritten = 0;
  let controller: TransformStreamDefaultController<Uint8Array> | null = null;
  const decoder = createPartDecoder(part.encoding, part.ended, chunk => {
    decodedWritten += chunk.length;
    if (decodedWritten > part.decodedSize) throw new Error('Decoded attachment length exceeded');
    hash.update(chunk);
    controller!.enqueue(chunk);
  }, false);
  return source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    start(ctl) { controller = ctl; },
    transform(chunk) {
      rawRead += chunk.length;
      if (rawRead > expectedRaw) throw new Error('Mail object range length changed');
      if (!decoder.push(chunk)) throw new Error('Attachment decoding exceeded safety bound');
    },
    flush() {
      if (rawRead !== expectedRaw) throw new Error('Incomplete mail object range');
      if (!decoder.finish()) throw new Error('Attachment decoding exceeded safety bound');
      if (decodedWritten !== part.decodedSize || hash.digest('hex') !== part.sha256) {
        throw new Error('Decoded attachment integrity mismatch');
      }
    },
  }));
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
  /** Called before growing the skeleton past its previous high-water mark; returning false aborts cleanly. */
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
  | { kind: 'leaf'; node: MimePart; depth: number; rfc822Depth: number; endedByBoundary: boolean; liftCandidate: boolean; encodingKind: LiftEncoding; bodyStart: number; pending: Uint8Array | null; pendingLen: number; lifted: ActiveLifted | null };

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
  const onSkeletonGrow = options.onSkeletonGrow;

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
  const lifted: LiftedPart[] = [];
  let headerBuf: Uint8Array | null = new Uint8Array(Math.min(4096, maxHeaderBytes));
  let headerState: HeaderState | null = { start: 0, depth: 0, rfc822Depth: 0, fallback: 'text/plain', endedByBoundary: false, len: 0, lines: 0, lineStart: 0 };

  // Line-framing state: strictly O(1) memory even for a 40 MiB line without '\n'.
  let lineMode: 'start' | 'maybeBoundary' | 'content' = 'start';
  let lineStartOffset = 0;
  let pendingEolLen: 0 | 1 | 2 = 0; // 1 = LF, 2 = CRLF
  let trailingCr = false;
  const boundaryBuf = new Uint8Array(MAX_BOUNDARY_LINE);
  let boundaryLen = 0;
  // At most one leaf is open at a time, so all candidate/lifted leaves share one pending buffer and one decode scratch.
  let sharedPending: Uint8Array | null = null;
  let sharedScratch: Uint8Array | null = null;

  const abort = () => {
    if (aborted) return;
    aborted = true;
    slabs.length = 0;
    skeletonBytes = 0;
    stack.length = 0;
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

  const hasOpenBoundary = () => {
    for (let i = stack.length - 1; i >= 0; i--) {
      const f = stack[i]!;
      if (f.kind === 'multipart' && f.phase !== 'epilogue') return true;
    }
    return false;
  };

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
        if (f.kind === 'multipart' && f.phase !== 'epilogue' && f.boundary === parsed.boundary) { abort(); return; }
      }
      node.parts = [];
      stack.push({
        kind: 'multipart',
        node,
        depth: hs.depth,
        rfc822Depth: hs.rfc822Depth,
        boundary: parsed.boundary,
        delimiter: Buffer.from('--' + parsed.boundary, 'latin1'),
        phase: 'preamble',
        childFallback: parsed.type === 'multipart/digest' ? 'message/rfc822' : 'text/plain',
      });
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
    const marker = `nightmail-part-${nonce}-${lifted.length}`;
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
    const wireMarker = leaf.encodingKind === 'base64' ? Buffer.from(marker).toString('base64') : marker;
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
    deliverBody(eol);
  };

  const closeFramesAbove = (keepIndex: number, endOffset: number) => {
    while (stack.length - 1 > keepIndex) {
      const f = stack.pop()!;
      f.node.length = endOffset - f.node.offset;
      if (f.kind === 'leaf') {
        if (f.lifted) {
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

  /** Checks whether boundaryBuf[0..len] (without trailing LF) could still be a prefix of an active boundary line. */
  const couldMatchBoundary = (len: number): boolean => {
    for (let i = stack.length - 1; i >= 0; i--) {
      const f = stack[i]!;
      if (f.kind !== 'multipart' || f.phase === 'epilogue') continue;
      const d = f.delimiter;
      const cmp = Math.min(len, d.length);
      let ok = true;
      for (let j = 0; j < cmp; j++) if (boundaryBuf[j] !== d[j]) { ok = false; break; }
      if (!ok) continue;
      if (len <= d.length) return true;
      let j = d.length;
      if (boundaryBuf[j] === 45) {
        if (j + 1 === len) return true;
        if (boundaryBuf[j + 1] !== 45) continue;
        j += 2;
      }
      while (j < len && (boundaryBuf[j] === 32 || boundaryBuf[j] === 9)) j++;
      if (j === len || (j + 1 === len && boundaryBuf[j] === 13)) return true;
    }
    return false;
  };

  /** Matches a complete line boundaryBuf[0..len] (without trailing LF) against open multipart frames, outermost first. */
  const matchBoundary = (len: number, hadLf: boolean): { index: number; closing: boolean } | null => {
    const end = hadLf && len > 0 && boundaryBuf[len - 1] === 13 ? len - 1 : len;
    for (let i = 0; i < stack.length; i++) {
      const f = stack[i]!;
      if (f.kind !== 'multipart' || f.phase === 'epilogue') continue;
      const d = f.delimiter;
      if (end < d.length) continue;
      let ok = true;
      for (let j = 0; j < d.length; j++) if (boundaryBuf[j] !== d[j]) { ok = false; break; }
      if (!ok) continue;
      let j = d.length, closing = false;
      if (j + 1 < end && boundaryBuf[j] === 45 && boundaryBuf[j + 1] === 45) { closing = true; j += 2; }
      while (j < end && (boundaryBuf[j] === 32 || boundaryBuf[j] === 9)) j++;
      if (j === end) return { index: i, closing };
    }
    return null;
  };

  const resolveBoundaryLine = (hadLf: boolean, lineEndOffset: number) => {
    const hit = matchBoundary(boundaryLen, hadLf);
    if (hit) {
      // An outer boundary closing over an unclosed inner multipart, or inside a part's header block, is malformed.
      for (let i = hit.index + 1; i < stack.length; i++) {
        const f = stack[i]!;
        if (f.kind === 'multipart' && f.phase !== 'epilogue') { abort(); return; }
      }
      if (headerState !== null) { abort(); return; }
      const frame = stack[hit.index] as Extract<Frame, { kind: 'multipart' }>;
      if (frame.phase === 'child') {
        closeFramesAbove(hit.index, lineStartOffset - pendingEolLen);
        if (aborted) return;
      }
      if (pendingEolLen > 0) {
        emitSkeleton(pendingEolLen === 2 ? CRLF : LF);
        pendingEolLen = 0;
      }
      emitSkeleton(boundaryBuf.subarray(0, boundaryLen));
      if (hadLf) emitSkeleton(LF);
      boundaryLen = 0;
      lineMode = 'start';
      if (aborted) return;
      if (hit.closing) {
        frame.phase = 'epilogue';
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
        deliverBody(boundaryBuf.subarray(0, hasCr ? boundaryLen - 1 : boundaryLen));
        pendingEolLen = hasCr ? 2 : 1;
      } else {
        deliverBody(boundaryBuf.subarray(0, boundaryLen));
      }
    }
    boundaryLen = 0;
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
      } else {
        deliverBody(boundaryBuf.subarray(0, boundaryLen));
      }
    }
    boundaryLen = 0;
    lineMode = 'content';
  };

  const pushSlice = (chunk: Uint8Array) => {
    let pos = 0;
    const len = chunk.length;
    while (pos < len && !aborted) {
      if (lineMode === 'start') {
        lineStartOffset = offset + pos;
        if (chunk[pos] === 45 && hasOpenBoundary()) {
          lineMode = 'maybeBoundary';
          boundaryLen = 0;
          continue;
        }
        if (headerState === null) flushPendingEolToBody();
        lineMode = 'content';
        continue;
      }
      if (lineMode === 'maybeBoundary') {
        const byte = chunk[pos++]!;
        if (byte === 10) {
          resolveBoundaryLine(true, offset + pos);
          continue;
        }
        if (boundaryLen === MAX_BOUNDARY_LINE) {
          // A line matching --boundary followed by > 900 bytes of trailing WSP is ambiguous; fall back to unparsed.
          abort();
          return;
        }
        boundaryBuf[boundaryLen++] = byte;
        if (!couldMatchBoundary(boundaryLen)) spillBoundaryPrefix(offset + pos);
        continue;
      }
      // lineMode === 'content'
      if (headerState !== null) {
        const nl = chunk.indexOf(10, pos);
        if (nl < 0) {
          deliverHeader(chunk.subarray(pos, len), false, offset + len);
          pos = len;
        } else {
          deliverHeader(chunk.subarray(pos, nl + 1), true, offset + nl + 1);
          pos = nl + 1;
          lineMode = 'start';
        }
        continue;
      }
      // Body content: coalesce consecutive lines whose next line does not start with '-' into one deliverBody call.
      const checkDash = hasOpenBoundary();
      let cur = pos;
      let nl = chunk.indexOf(10, cur);
      while (nl >= 0 && nl + 1 < len && (!checkDash || chunk[nl + 1] !== 45)) {
        cur = nl + 1;
        nl = chunk.indexOf(10, cur);
      }
      if (nl < 0) {
        if (trailingCr) { trailingCr = false; deliverBody(CR); }
        if (chunk[len - 1] === 13) {
          deliverBody(chunk.subarray(pos, len - 1));
          trailingCr = true;
        } else {
          deliverBody(chunk.subarray(pos, len));
        }
        pos = len;
      } else {
        if (nl === pos && trailingCr) {
          trailingCr = false;
          pendingEolLen = 2;
        } else {
          if (trailingCr) { trailingCr = false; deliverBody(CR); }
          if (nl > pos && chunk[nl - 1] === 13) {
            deliverBody(chunk.subarray(pos, nl - 1));
            pendingEolLen = 2;
          } else {
            deliverBody(chunk.subarray(pos, nl));
            pendingEolLen = 1;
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
    get skeletonBytes() { return skeletonBytes; },
    abort,
    push(chunk: Uint8Array): boolean {
      if (aborted) return false;
      for (let i = 0; i < chunk.length && !aborted; i += CHUNK_SLICE) {
        pushSlice(chunk.subarray(i, Math.min(chunk.length, i + CHUNK_SLICE)));
      }
      return !aborted;
    },
    finish(): MimeLiftScan | null {
      if (aborted) return null;
      if (lineMode === 'maybeBoundary') resolveBoundaryLine(false, offset);
      if (aborted || headerState !== null || !rootNode) { abort(); return null; }
      if (trailingCr) { trailingCr = false; deliverBody(CR); }
      flushPendingEolToBody();
      if (aborted) return null;
      for (const f of stack) {
        if (f.kind === 'multipart' && f.phase !== 'epilogue') { abort(); return null; }
      }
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
 * [prefix.length, sizeBytes) from `readRange`. Cancels the stream immediately if the scanner aborts (returns null).
 * Throws only on storage/range I/O errors (including short or overlong responses from an untrusted BYO bucket).
 */
export async function scanLargeMime(input: {
  prefix: Uint8Array;
  sizeBytes: number;
  readRange: (offset: number, length: number) => Promise<ReadableStream<Uint8Array>>;
  options?: MimeLiftScannerOptions;
  onProgress?: () => void;
}): Promise<MimeLiftScan | null> {
  const scanner = createMimeLiftScanner(input.options);
  const prefixLen = input.prefix.byteLength;
  if (!scanner.push(input.prefix)) return null;
  // Drop the caller's prefix reference on our input object so its backing buffer can be collected during the stream.
  input.prefix = new Uint8Array(0);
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
        if (seen > remaining) throw new Error('Mail object range length changed');
        input.onProgress?.();
        if (!scanner.push(value)) {
          await reader.cancel().catch(() => {});
          return null;
        }
      }
      if (seen !== remaining) throw new Error('Incomplete mail object range');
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
