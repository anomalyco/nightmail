import type { GetObjectCommandOutput, S3Client } from '@aws-sdk/client-s3';
import type { MailObjects } from './objects.js';
import {mailKindTag} from '../core/resource-tags.js';
import { ApiError, lazyModule } from '../core/errors.js';

const loadS3Commands = lazyModule(() => import('@aws-sdk/client-s3'));

const MiB=1024*1024, PREFIX=2*MiB, FIRST_PART=5.25*MiB;
export const PARSE_LIMIT=6*MiB;
export const RAW_MESSAGE_LIMIT=40*MiB;

// One top-level header field, with its folds: the first 12 characters of its name in lower case, and its text (latin1) on demand.
type HeaderField = { name: string; size: number; firstLine: () => string; text: () => string };
// Drops each top-level header field that `drop` picks, working on byte offsets: never reserializes MIME, DKIM headers,
// attachments or the body. Returns the input itself when nothing is dropped. `inPlace` writes into the input instead of
// a copy: the kept fields move up against the body, and the result is a view of the input's last bytes.
function dropHeaderFields(bytes:Uint8Array,drop:(field:HeaderField)=>boolean,inPlace=false) {
  const raw=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  let pos=0,kept=0;
  let copy:Buffer|undefined,written=0;
  const keptFields:[number,number][]=[];
  while(pos<raw.length) {
    const start=pos;
    let end=raw.indexOf(10,pos); if (end===pos || (end===pos+1 && raw[pos]===13)) break;
    const firstEnd=end<0?raw.length:end;
    pos=end<0?raw.length:end+1;
    while(raw[pos]===32 || raw[pos]===9) { end=raw.indexOf(10,pos); pos=end<0?raw.length:end+1; }
    const fieldEnd=pos;
    const field={ name: raw.toString('latin1',start,Math.min(firstEnd,start+12)).toLowerCase(), size: fieldEnd-start,
      firstLine: () => raw.toString('latin1',start,firstEnd), text: () => raw.toString('latin1',start,fieldEnd) };
    if (drop(field)) { if (inPlace) { keptFields.push([kept,start]); copy=raw; } else { copy??=Buffer.allocUnsafe(raw.length);written+=raw.copy(copy,written,kept,start); } kept=fieldEnd; }
  }
  if (!copy) return bytes;
  if (inPlace) {
    // Last field first: each moves right, past every field before it.
    let to=kept;
    for (const [start,end] of keptFields.reverse()) { to-=end-start; raw.copyWithin(to,start,end); }
    return raw.subarray(to);
  }
  return copy.subarray(0,written+raw.copy(copy,written,kept));
}
const blindField=(f:HeaderField)=>(f.name.startsWith('bcc') || f.name.startsWith('resent-bcc')) && /^(?:bcc|resent-bcc)[ \t]*:/i.test(f.firstLine());
/** Removes top-level Bcc and Resent-Bcc fields, so blind recipients are never stored: received mail (workspaceMime) and an SMTP submission's Sent copy (protocol-content.ts) both strip them here. A submission is stripped in place (its buffer is the submission's own), so a large one isn't held twice. */
export const stripBlindRecipients=(bytes:Uint8Array,inPlace=false)=>dropHeaderFields(bytes,blindField,inPlace);

type ParsedAddress = { address?: string; name?: string };
/**
 * Who an SMTP submission is from and to, for both submissions: an app password's (protocol-content.ts) and a send-only
 * key's (protocol-relay.ts). `senders` is every address the credential must own: the one From, the envelope sender and
 * any Sender; null when the message has no single From or more than one Sender. The envelope decides who gets it, the
 * header how: To, then Cc, and anyone else is Bcc.
 */
export function submissionParties(m: { from?: ParsedAddress; sender?: ParsedAddress; to?: ParsedAddress[]; cc?: ParsedAddress[]; headers: { key: string }[] }, envelope: { from: string; to: string[] }) {
  const from = m.from?.address?.toLowerCase(), count = (key: string) => m.headers.filter(h => h.key === key).length;
  const senders = [from, envelope.from.toLowerCase(), ...count('sender') ? [m.sender?.address?.toLowerCase()] : []];
  const listed = (list?: ParsedAddress[]) => new Set(list?.map(a => a.address?.toLowerCase()));
  const headerTo = listed(m.to), headerCc = listed(m.cc);
  const to = envelope.to.filter(a => headerTo.has(a.toLowerCase())), cc = envelope.to.filter(a => !to.includes(a) && headerCc.has(a.toLowerCase()));
  return { from, senders: from && count('from') === 1 && count('sender') <= 1 && senders.every(a => a?.includes('@')) ? [...new Set(senders as string[])] : null,
    to, cc, bcc: envelope.to.filter(a => !to.includes(a) && !cc.includes(a)) };
}

// AWS's receiving-email-notifications-examples shows the SES-added first Received field can end
// in "for recipient@example.com;". Remove that field (including folds) when not ours. The S3
// action preserves raw MIME, so also drop top-level Bcc/Resent-Bcc if physically present.
function workspaceMime(bytes:Uint8Array,region:string,recipients:string[]) {
  let seenReceived=false;
  return dropHeaderFields(bytes,f=>{
    if (seenReceived || !f.name.startsWith('received:')) return blindField(f);
    seenReceived=true;
    const field=f.size<=64*1024 ? f.text().replace(/\r?\n[ \t]+/g,' ') : '';
    const match=/\bby\s+inbound-smtp\.([\w-]+)\.amazonaws\.com\b[^;]*?\sfor\s+([^;]+);/i.exec(field);
    return !field || (match?.[1]===region && !recipients.includes(match[2]!.trim().replace(/^<|>$/g,'').toLowerCase()));
  });
}

/** notAfter: the object must not have been written later (our own mail server's, protocol/mx.ts). */
export type RawObjectHead = { size: number; etag: string; notAfter?: Date };

/** Inspect staging object size and ETag before reserving byte budget or reading bytes. */
export async function headWorkspaceRaw(client: S3Client, bucket: string, source: string, etag?: string, notAfter?: Date): Promise<RawObjectHead> {
  const { HeadObjectCommand } = await loadS3Commands();
  const head = await client.send(new HeadObjectCommand({ Bucket: bucket, Key: source }));
  if (head.ContentLength === undefined || !head.ETag) throw new Error('Raw message metadata unavailable');
  if (etag && head.ETag !== etag) throw new ApiError(409, 'MAILBOX_STAGING_CHANGED', 'The recovered message no longer matches the inspected object.');
  if (head.ContentLength > RAW_MESSAGE_LIMIT) throw new ApiError(413, 'RAW_MESSAGE_TOO_LARGE', 'The raw message exceeds 40 MiB.');
  if (notAfter && !(head.LastModified && head.LastModified <= notAfter)) throw new ApiError(404, 'RAW_MESSAGE_MISSING', 'The staging object is missing.');
  return { size: head.ContentLength, etag: head.ETag, ...(notAfter && { notAfter }) };
}

const RANGE_IDLE_MS = 15_000, RANGE_TOTAL_MS = 60_000;

/** Invalid, missing or truncated byte-range response from mail object storage. */
export class MailRangeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MailRangeError';
  }
}

async function cancelS3Body(body: unknown) {
  if (!body || typeof body !== 'object') return;
  const b = body as { cancel?: () => Promise<void>; destroy?: () => void; transformToWebStream?: () => ReadableStream<Uint8Array> };
  try {
    if (typeof b.cancel === 'function') await b.cancel();
    else if (typeof b.destroy === 'function') b.destroy();
    else if (typeof b.transformToWebStream === 'function') await b.transformToWebStream().cancel();
  } catch { /* best-effort release of rejected response body */ }
}

/** Stream a bounded byte range of an already-inspected staging object, pinned to its ETag with identity encoding,
 *  cancelling the body on an invalid Content-Range and enforcing idle/total read timeouts after headers arrive. */
export async function readWorkspaceRawRange(
  client: S3Client, bucket: string, source: string, head: RawObjectHead, start: number, length: number,
  options?: { idleMs?: number; totalMs?: number; signal?: AbortSignal },
): Promise<ReadableStream<Uint8Array>> {
  const end = start + length;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || start < 0 || length <= 0 || end > head.size) {
    throw new MailRangeError('Invalid S3 range');
  }
  const external = options?.signal;
  const abortReason = () => external?.reason ?? new DOMException('Aborted', 'AbortError');
  if (external?.aborted) throw abortReason();
  const { GetObjectCommand } = await loadS3Commands();
  const ac = new AbortController();
  const onSendAbort = () => ac.abort(abortReason());
  external?.addEventListener('abort', onSendAbort, { once: true });
  let object: GetObjectCommandOutput;
  try {
    object = await client.send(new GetObjectCommand({
      Bucket: bucket, Key: source, IfMatch: head.etag,
      ...(head.notAfter && { IfUnmodifiedSince: head.notAfter }),
      ResponseContentEncoding: 'identity',
      Range: `bytes=${start}-${end - 1}`,
    }), { abortSignal: ac.signal });
  } finally {
    external?.removeEventListener('abort', onSendAbort);
  }
  if (external?.aborted) {
    await cancelS3Body(object.Body);
    ac.abort(abortReason());
    throw abortReason();
  }
  if (!object.Body || object.ContentRange !== `bytes ${start}-${end - 1}/${head.size}`) {
    await cancelS3Body(object.Body);
    ac.abort();
    throw new MailRangeError('Expected a bounded S3 range response');
  }
  const reader = (object.Body.transformToWebStream() as ReadableStream<Uint8Array>).getReader();
  const idleMs = options?.idleMs ?? RANGE_IDLE_MS, totalMs = options?.totalMs ?? RANGE_TOTAL_MS;
  const deadline = Date.now() + totalMs;
  let closed = false;
  let totalTimer: ReturnType<typeof setTimeout> | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  const timeoutError = () => Object.assign(new Error('S3 range read timed out'), { name: 'TimeoutError' });
  const onStreamAbort = () => failStream(abortReason());
  const clearLifetime = () => {
    if (totalTimer !== undefined) { clearTimeout(totalTimer); totalTimer = undefined; }
    external?.removeEventListener('abort', onStreamAbort);
  };
  const stop = async (reason?: unknown) => {
    if (closed) return;
    closed = true;
    clearLifetime();
    ac.abort(reason);
    await reader.cancel(reason).catch(() => {});
    try { reader.releaseLock(); } catch { /* already released */ }
  };
  const failStream = (err: unknown) => {
    if (closed) return;
    const c = controller;
    void stop(err);
    if (c) { try { c.error(err); } catch { /* stream already closed or errored */ } }
  };
  return new ReadableStream<Uint8Array>({
    start(ctl) {
      controller = ctl;
      // Persistent total-lifetime timer (never reset/cleared between pulls) so downstream backpressure cannot keep
      // the S3 response body open past totalMs.
      totalTimer = setTimeout(() => failStream(timeoutError()), Math.max(0, totalMs));
      (totalTimer as unknown as { unref?: () => void }).unref?.();
      if (external) {
        if (external.aborted) failStream(abortReason());
        else external.addEventListener('abort', onStreamAbort, { once: true });
      }
    },
    async pull(ctl) {
      if (closed) return;
      const waitMs = Math.min(idleMs, deadline - Date.now());
      if (waitMs <= 0) {
        const err = timeoutError();
        await stop(err);
        try { ctl.error(err); } catch { /* stream already cancelled */ }
        return;
      }
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const readPromise = reader.read();
      // Avoid an unhandled rejection if a timeout/abort wins and reader.cancel() rejects the pending read.
      readPromise.catch(() => {});
      try {
        const result = await Promise.race([
          readPromise,
          new Promise<never>((_, reject) => {
            idleTimer = setTimeout(() => reject(timeoutError()), waitMs);
            (idleTimer as unknown as { unref?: () => void }).unref?.();
          }),
        ]);
        if (closed) return;
        if (result.done) {
          closed = true;
          clearLifetime();
          try { reader.releaseLock(); } catch { /* already released */ }
          ctl.close();
        } else {
          ctl.enqueue(result.value);
        }
      } catch (err) {
        const wasClosed = closed;
        await stop(err);
        if (!wasClosed) { try { ctl.error(err); } catch { /* stream already cancelled */ } }
      } finally {
        if (idleTimer !== undefined) clearTimeout(idleTimer);
      }
    },
    cancel: reason => stop(reason),
  }, { highWaterMark: 1 });
}

/** Read, scrub blind headers, and store an already-inspected and byte-reserved staging object. */
export async function transferWorkspaceRaw(client: S3Client, region: string, bucket: string, source: string, key: string, recipients: string[], kind: 'raw' | 'legacy-raw' | 'kept', head: RawObjectHead, objects?: MailObjects) {
  const { GetObjectCommand, PutObjectCommand, CopyObjectCommand, CreateMultipartUploadCommand, UploadPartCommand, UploadPartCopyCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand } = await loadS3Commands();
  const location = { Bucket: bucket, Key: source };
  const size = head.size;
  const pinnedEtag = head.etag, since = head.notAfter && { IfUnmodifiedSince: head.notAfter }, sourceSince = head.notAfter && { CopySourceIfUnmodifiedSince: head.notAfter };
  // Pin the checked object and do not let fetch transparently expand BYO Content-Encoding metadata.
  const get=async(start:number,end:number,range:boolean)=>{
    const object=await client.send(new GetObjectCommand({...location,IfMatch:pinnedEtag,...since,ResponseContentEncoding:'identity',Range:range?`bytes=${start}-${end-1}`:undefined}));
    if(range && object.ContentRange!==`bytes ${start}-${end-1}/${size}`) throw new Error('Expected a bounded S3 range response');
    const bytes=await object.Body!.transformToByteArray();if(bytes.length!==end-start)throw new Error('Incomplete S3 response');return bytes;
  };
  const large=size>PARSE_LIMIT;
  let original=await get(0,large?PREFIX:size,large);
  const hasEnd=(p:Uint8Array)=>{const b=Buffer.from(p.buffer,p.byteOffset,p.length);return b[0]===10 || b[0]===13 && b[1]===10 || b.includes('\n\n') || b.includes('\n\r\n');};
  const headerLimit=()=>new ApiError(422,'MAILBOX_RAW_HEADERS_TOO_LARGE','The raw headers exceed the bounded workspace scrub budget.');
  if(large && !hasEnd(original)){original=await get(0,FIRST_PART,true);if(!hasEnd(original))throw headerLimit();}
  const bytes=workspaceMime(original,region,recipients),removed=original.length-bytes.length;
  if(objects){
    if(!large) await objects.put(key,bytes,'message/rfc822');
    else {
      const start=original.length;
      const rest=await client.send(new GetObjectCommand({...location,IfMatch:pinnedEtag,...since,Range:`bytes=${start}-${size-1}`,ResponseContentEncoding:'identity'}));
      if(!rest.Body || rest.ContentRange!==`bytes ${start}-${size-1}/${size}`)throw new Error('Incomplete S3 range');
      const reader=rest.Body.transformToWebStream().getReader();
      const stream=new ReadableStream<Uint8Array>({start:c=>c.enqueue(bytes),async pull(c){const part=await reader.read();if(part.done)c.close();else c.enqueue(part.value);},cancel:r=>reader.cancel(r)});
      await objects.put(key,{stream,length:size-removed},'message/rfc822');
    }
    return {bytes,sizeBytes:size-removed,large};
  }
  const destination={Bucket:bucket,Key:key,Tagging:`${mailKindTag(bucket)}=${kind}`};
  const copy={CopySource:`${bucket}/${source}`,CopySourceIfMatch:pinnedEtag,...sourceSince};
  if(!removed) await client.send(new CopyObjectCommand({...destination,...copy,TaggingDirective:'REPLACE'}));
  else if(!large) await client.send(new PutObjectCommand({...destination,Body:bytes,ContentType:'message/rfc822'}));
  else {
    const end=Math.max(FIRST_PART,5*MiB+removed);if(end>=size)throw headerLimit();
    const first=end===original.length?bytes:Buffer.concat([bytes,await get(original.length,end,true)]);
    const {UploadId}=await client.send(new CreateMultipartUploadCommand({...destination,ContentType:'message/rfc822'}));
    if(!UploadId) throw new Error('Missing S3 multipart upload id');
    const upload={Bucket:bucket,Key:key,UploadId};
    try {
      const a=await client.send(new UploadPartCommand({...upload,PartNumber:1,Body:first}));
      const b=await client.send(new UploadPartCopyCommand({...upload,...copy,PartNumber:2,CopySourceRange:`bytes=${end}-${size-1}`}));
      if(!a.ETag || !b.CopyPartResult?.ETag)throw new Error('Incomplete S3 multipart upload');
      await client.send(new CompleteMultipartUploadCommand({...upload,MultipartUpload:{Parts:[{PartNumber:1,ETag:a.ETag},{PartNumber:2,ETag:b.CopyPartResult.ETag}]}}));
    } catch(error){try{await client.send(new AbortMultipartUploadCommand(upload));}catch{/* bucket lifecycle also aborts abandoned uploads */}throw error;}
  }
  return {bytes,sizeBytes:size-removed,large};
}

/** Inspect the exact bytes being copied. CopySourceIfMatch prevents substituting another object after inspection. */
export async function copyWorkspaceRaw(client:S3Client,region:string,bucket:string,source:string,key:string,recipients:string[],kind:'raw'|'legacy-raw'|'kept',etag?:string,objects?:MailObjects) {
  const head = await headWorkspaceRaw(client, bucket, source, etag);
  return transferWorkspaceRaw(client, region, bucket, source, key, recipients, kind, head, objects);
}
