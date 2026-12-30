import type { Attachment, Email } from 'postal-mime';
import { mimeIndex, type MimePart } from '../mailbox/mime-index.js';
import { base64Bytes, isLiftableLeaf, LIFTED, mimeEncodingOf, mimeFieldOf, mimeValueOf, qpBytes } from '../mailbox/mime-lift.js';
import { parseInboundMime, SUBMISSION_PARSE_LIMIT } from '../mailbox/ingest/pipeline.js';

/**
 * A mail app's SMTP submission, parsed without holding its attachments more than once. The MIME parser holds about six
 * times a message's attachments, so a submission with 25 MiB of files can't be parsed whole in a Worker isolate. Each
 * leaf the parser files as an attachment and that is past LIFTED bytes is lifted out: the parser reads a skeleton, the
 * same bytes with that part's body replaced by a marker, and the part is decoded from the raw message only when it is
 * stored (file.bytes()), one at a time. The decoders follow the parser's, so a lifted file has the bytes the parser
 * would have given it.
 */
export type SubmittedFile = {
  filename: string | null; mimeType: string; disposition: string | null; contentId?: string;
  /** The decoded size, or a bound on it for a lifted part. */
  size: number;
  bytes(): Uint8Array;
};
export type Submission = { mail: Email; files: SubmittedFile[] };
type Lifted = { part: MimePart; ended: boolean };

const field = (raw: Uint8Array, part: MimePart, name: string) => mimeFieldOf(Buffer.from(raw.buffer, raw.byteOffset + part.offset, part.headerLength).toString('latin1'), name);
const encodingOf = (raw: Uint8Array, part: MimePart) => mimeEncodingOf(field(raw, part, 'content-transfer-encoding'));

/** Leaves the parser files as attachments, past LIFTED bytes. An attached message/rfc822, which it files whole, is
 *  lifted whole, never its insides. `ended`: a boundary ends the part (a multipart's child), not the end of its
 *  message (the root, or the root of a message/rfc822 the parser reads inline). */
function liftable(raw: Uint8Array, part: MimePart, ended: boolean, out: Lifted[]) {
  const disposition = mimeValueOf(field(raw, part, 'content-disposition'));
  if (part.parts && !(part.type === 'message/rfc822' && disposition === 'attachment')) {
    for (const child of part.parts) liftable(raw, child, part.type.startsWith('multipart/'), out);
    return;
  }
  if (part.length - part.headerLength < LIFTED || !isLiftableLeaf(part.type, disposition)) return;
  out.push({ part, ended });
}

function decoded(raw: Uint8Array, { part, ended }: Lifted) {
  const body = raw.subarray(part.offset + part.headerLength, part.offset + part.length), encoding = encodingOf(raw, part);
  if (encoding === 'base64') return base64Bytes(body);
  if (encoding === 'quoted-printable') return qpBytes(body, ended);
  // A part its message's end ends keeps its last line break, and gets one if it has none.
  return ended || body.at(-1) === 10 ? body : Buffer.concat([body, Buffer.of(10)]);
}

const parsed = (a: Attachment): SubmittedFile => {
  const bytes = new Uint8Array(a.content as ArrayBuffer);
  return { filename: a.filename, mimeType: a.mimeType, disposition: a.disposition, contentId: a.contentId, size: bytes.length, bytes: () => bytes };
};

/** The parsed submission, or null when it can't be parsed within the parser's limits. */
export async function parseSubmission(raw: Uint8Array): Promise<Submission | null> {
  const index = mimeIndex(raw), lifted: Lifted[] = [];
  if (index) liftable(raw, index, false, lifted);
  const whole = async () => {
    if (raw.length > SUBMISSION_PARSE_LIMIT) return null;
    const mail = await parseInboundMime(raw, 'submission');
    return mail && { mail, files: mail.attachments.map(parsed) };
  };
  if (!lifted.length) return whole();
  const nonce = crypto.randomUUID().replace(/-/g, ''), markers = new Map<string, Lifted>(), pieces: Uint8Array[] = [];
  let at = 0;
  lifted.sort((x, y) => x.part.offset - y.part.offset).forEach((item, i) => {
    const marker = `nightmail-part-${nonce}-${i}`, { part } = item;
    markers.set(marker, item);
    pieces.push(raw.subarray(at, part.offset + part.headerLength), Buffer.from(encodingOf(raw, part) === 'base64' ? Buffer.from(marker).toString('base64') : marker, 'latin1'));
    at = part.offset + part.length;
  });
  pieces.push(raw.subarray(at));
  const mail = await parseInboundMime(Buffer.concat(pieces), 'submission');
  if (!mail) return null;
  const found = new Set<string>(), files = mail.attachments.map(a => {
    const content = new Uint8Array(a.content as ArrayBuffer), marker = content.length < 80 ? Buffer.from(content).toString('latin1') : '';
    const item = markers.get(marker);
    if (!item) return parsed(a);
    found.add(marker);
    const body = item.part.length - item.part.headerLength;
    return { filename: a.filename, mimeType: a.mimeType, disposition: a.disposition, contentId: a.contentId,
      size: encodingOf(raw, item.part) === 'base64' ? Math.ceil(body * 3 / 4) : body + 1, bytes: () => decoded(raw, item) };
  });
  // Each lifted part comes back as one attachment and its marker nowhere else; otherwise the message is parsed whole.
  if (found.size !== markers.size || [mail.text, mail.html].some(v => v?.includes(nonce))) return whole();
  return { mail, files };
}

/** Signed or encrypted as a whole (RFC 1847 multipart/signed or multipart/encrypted, S/MIME, PGP): only the top-level
 *  Content-Type counts, so a signed message forwarded as an attachment is an ordinary attachment. */
export function sealedMime(raw: Uint8Array) {
  const head = Buffer.from(raw.buffer, raw.byteOffset, Math.min(raw.length, 65536)).toString('latin1'), end = head.search(/\r?\n\r?\n/);
  return /^(?:multipart\/(?:signed|encrypted)|application\/(?:x-)?(?:pkcs7|pgp))/.test(mimeValueOf(mimeFieldOf(end < 0 ? head : head.slice(0, end), 'content-type')) ?? '');
}
