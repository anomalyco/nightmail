import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** The ingress lane is authenticated, not a trusted header. The handler independently
 * checks the payload against the signed digest before any operation runs. A streamed body (an IMAP APPEND, or an SMTP
 * submission's raw message) carries its metadata in one header, x-bane-append or x-bane-submit, signed with the body;
 * a submission's signature also names its kind, so one kind's metadata can't be replayed as the other's. */
export function gatewayLane(method: string, path: string, h: Headers, key: unknown, now = Date.now()): string | null {
  if (method !== 'POST' || path !== '/internal/v1/mail') return null;
  const append = h.get('x-bane-append'), submit = h.get('x-bane-submit'), meta = append ?? submit;
  if ((append !== null && submit !== null) || (meta !== null && meta.length > 8192)) return null;
  const scope = signedScope(path, h, key, now,
    meta === null ? '' : (submit !== null ? '\nsubmit' : '') + '\n' + createHash('sha256').update(meta).digest('hex'));
  return scope && `bane:protocol:${scope}`;
}

/** Our own inbound mail server's lane (protocol/mx.ts): its own key, one lane per recipient host. */
export function mxLane(method: string, path: string, h: Headers, key: unknown, now = Date.now()): string | null {
  if (method !== 'POST' || path !== '/internal/v1/mx') return null;
  const scope = signedScope(path, h, key, now);
  return scope && `bane:mx:${scope}`;
}

/** A per-process request counter for each wall-clock minute (src/server.ts on Node/Docker; the Worker limits every key on its
 * own). The first `size` keys of a minute have a counter of their own; every later key shares one of `slots` counters, picked
 * by a keyed hash with a salt drawn when the counter is made, at the process's start, so which keys share one can't be known
 * or chosen from outside. A key is refused once its counter passes `limit` in the minute. */
export function minuteCounter({ size = 1024, slots = 256, limit = 6000, salt = randomBytes(32), now = Date.now }: { size?: number, slots?: number, limit?: number, salt?: Buffer, now?: () => number } = {}) {
  const own = new Map<string, number>(), shared = new Array<number>(slots).fill(0);
  let minute = Math.floor(now() / 60000);
  return (key: string): boolean => {
    const current = Math.floor(now() / 60000);
    if (current !== minute) { own.clear(); shared.fill(0); minute = current; }
    if (own.size < size || own.has(key)) { const count = (own.get(key) ?? 0) + 1; own.set(key, count); return count <= limit; }
    const slot = slots > 1 ? parseInt(createHmac('sha256', salt).update(key).digest('hex').slice(0, 8), 16) % slots : 0;
    return ++shared[slot]! <= limit;
  };
}

/** The signed lanes' admission on Node/Docker: our own MX's lanes (one per recipient host) count in counters of their own,
 * apart from the mail gateway's, so many lanes of one kind leave the other kind's as they were. */
export function laneAdmission(options?: Parameters<typeof minuteCounter>[0]) {
  const mx = minuteCounter(options), gateway = minuteCounter(options);
  return (lane: string) => (lane.startsWith('bane:mx:') ? mx : gateway)(lane);
}

/** The scope a request was signed for, or null. `extra` is what its signature covers after the scope. */
function signedScope(path: string, h: Headers, key: unknown, now: number, extra = ''): string | null {
  if (typeof key !== 'string' || key.length < 32) return null;
  const ts = h.get('x-bane-timestamp') ?? '',
    hash = h.get('x-bane-content') ?? '',
    sig = h.get('x-bane-signature') ?? '',
    scope = h.get('x-bane-scope') ?? '';
  if (
    !/^\d{10}$/.test(ts) ||
    Math.abs(now / 1000 - Number(ts)) > 60 ||
    ![hash, sig, scope].every((x) => /^[a-f0-9]{64}$/.test(x))
  )
    return null;
  const expected = createHmac('sha256', key).update(`POST\n${path}\n${ts}\n${hash}\n${scope}${extra}`).digest();
  return timingSafeEqual(expected, Buffer.from(sig, 'hex')) ? scope : null;
}
