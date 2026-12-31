import {gatewayLane,laneAdmission,minuteCounter,mxRequestLane} from './protocol/admission.js';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { getPath } from 'hono/utils/url';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.js';
import { flushCounters } from './operator/health/counters.js';
import { clientAddress, closeAfterRefusal, nodeLogFacetLane, nodeRuntime, trustedFront } from './adapters/node.js';
import { sql } from 'drizzle-orm';
import { dispatchWakeKey } from './sending/dispatcher.js';
import { clientIpHeader, clientNetworkHeader, legacyClientIpHeaders, publicOrigin } from './brand.js';
import { oldDashboardReference } from './docs/dashboard-reference.js';
import { isMissingComparePage, isMissingDocsPage, isMissingLegalPage, isPublicPage, movedPage, SITE_INDEX, withSiteIndex } from './docs/site-index.js';
import { admissionDenied, admissionPeer, digest, guardPublicRequest, snsIngress } from './core/http.js';
import { SECURITY_HEADERS, withWasmCsp } from './core/security-headers.js';
import { ApiError, logError } from './core/errors.js';
import { log, setLogContext } from './log.js';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { promisify } from 'node:util';

// The dashboard's files on Node/Docker. Cloudflare serves them itself, with app/public/_headers and compression;
// here every response would otherwise be uncompressed and no-store, so each visit re-downloaded the whole app.
// Hashed /assets/* are immutable and compressed once per process; fonts follow _headers; the HTML shell revalidates.
const encoders = { br: (raw: Buffer) => promisify(brotliCompress)(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 9 } }), gzip: (raw: Buffer) => promisify(gzip)(raw, { level: 9 }) };
const encoded = new Map<string, Promise<Buffer>>();
const islandFiles = new Map<string, boolean>();
function fileHasIsland(file: string): boolean {
  let cached = islandFiles.get(file);
  if (cached === undefined) {
    try { cached = readFileSync(file, 'utf8').includes('data-bw-island'); } catch { cached = false; }
    if (islandFiles.size < 1000) islandFiles.set(file, cached);
  }
  return cached;
}
function hasAuthQuery(url: string): boolean {
  const q = new URL(url).searchParams;
  return q.has('auth') || q.has('link') || q.has('invitation');
}
async function dashboardFile(request: Request, path: string, response: Response, file?: string) {
  const status = response.status;
  if (!['GET', 'HEAD'].includes(request.method) || (status !== 200 && status !== 404)) return response;
  // The public docs (the Docs page reads the 1.7 MB OpenAPI document) are the same for every reader: compress them too.
  // Exactly these paths: a longer one that only starts like them is a dashboard route, with its own answer below.
  if (status === 200 && /^\/(?:openapi\.json|llms\.txt|docs\.md|docs\/(?:operations|tags)\/[^/]+)$/.test(path)) return encode(request, path, response, new Headers(response.headers), response.headers.get('content-length') ?? '');
  if (/^\/(?:health|v1|api|mcp|\.well-known|unsubscribe|i|docs\/(?:operations|tags))(?:\/|$)/.test(path)) return response;
  const html = response.headers.get('content-type')?.startsWith('text/html');
  // Only HTML 404s (e.g. the SPA shell fallback when 404.html is absent) continue below, and keep status 404.
  if (status === 404 && !html) return response;
  const md = path.endsWith('.md') && !html;
  const asset = path.startsWith('/assets/'), font = path.startsWith('/fonts/'); // A missing one is a 404 (the fallback below).
  if (!html && !md && !asset && !font) return response;
  const headers = new Headers(response.headers);
  if (md) {
    headers.set('content-type', 'text/markdown; charset=utf-8');
    headers.set('cache-control', 'no-cache');
    // Its page is its canonical address, as app/public/_headers says on Cloudflare.
    headers.set('link', `<${publicOrigin}${path === '/index.md' ? '/' : path.slice(0, -'.md'.length)}>; rel="canonical"`);
    return encode(request, path, response, headers, '');
  }
  // (HTML is never transformed on the way, as on Cloudflare: src/worker.ts, untransformed.)
  headers.set('cache-control', status === 200 && asset ? 'public, max-age=31536000, immutable' : status === 200 && font ? 'public, max-age=86400, stale-while-revalidate=604800' : 'no-cache, no-transform');
  // Fonts load cross-origin too: in webmail, from the account emails (src/auth/customer-notices.ts), as app/public/_headers serves them.
  if (status === 200 && font) headers.set('access-control-allow-origin', '*');
  if (status === 200 && asset && path.endsWith('.wasm')) headers.set('content-type', 'application/wasm');
  if (html) {
    if (file) {
      if (fileHasIsland(file)) headers.set('content-security-policy', withWasmCsp(headers.get('content-security-policy') ?? SECURITY_HEADERS['Content-Security-Policy']!));
      return new Response(response.body, { status, headers });
    }
    if (request.method === 'GET' && response.body && !headers.has('content-encoding')) {
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.includes('data-bw-island')) headers.set('content-security-policy', withWasmCsp(headers.get('content-security-policy') ?? SECURITY_HEADERS['Content-Security-Policy']!));
      return new Response(new Uint8Array(bytes), { status, headers });
    }
    return new Response(response.body, { status, headers });
  }
  if (!asset || !/\.(?:js|css|svg|json|map|wasm)$/.test(path)) return new Response(response.body, { status: 200, headers });
  return encode(request, path, response, headers, '');
}
// Brotli (or gzip) once per file per process; `version` separates bodies that can change under one path.
async function encode(request: Request, path: string, response: Response, headers: Headers, version: string) {
  const accept = request.headers.get('accept-encoding') ?? '';
  const encoding = /\bbr\b/.test(accept) ? 'br' : /\bgzip\b/.test(accept) ? 'gzip' : null;
  if (!encoding || response.headers.has('content-encoding')) return new Response(response.body, { status: response.status, headers });
  headers.append('vary', 'accept-encoding');
  const key = `${encoding} ${path} ${version}`;
  let body = encoded.get(key);
  if (!body) {
    // Only a GET has the file's bytes. A HEAD before the first GET answers without a length rather than
    // compressing its empty body, which would then be remembered as the file for every later GET.
    if (request.method !== 'GET') { headers.delete('content-length'); return new Response(null, { status: 200, headers }); }
    body = response.arrayBuffer().then(raw => encoders[encoding](Buffer.from(raw)));
    body.catch(() => encoded.delete(key));
    if (encoded.size < 1000) encoded.set(key, body);
  } else void response.body?.cancel();
  const bytes = await body;
  headers.set('content-encoding', encoding); headers.set('content-length', String(bytes.length));
  return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes), { status: 200, headers });
}

setLogContext({ service: 'api', deploy: process.env.DEPLOY_SHA });
try {
  const front = trustedFront(process.env);
  const { runtime, close: closeApi } = nodeRuntime(process.env);
  const facets=nodeLogFacetLane(runtime,process.env.DATABASE_URL);
  runtime.startLogFacetFold=facets.nudge;
  runtime.startLogFacetAggregate=facets.aggregate;
  const close=async()=>{await facets.close();await closeApi();};
  runtime.dispatch = async (region, account, _count, _kind, priority) => {
    if (priority) await runtime.db.execute(sql`SELECT pg_notify('bane_priority', ${dispatchWakeKey(region, account)})`);
  };
  // The request counters (src/operator/health/counters.ts), written every 20 seconds for the runner's health tick.
  setInterval(() => void flushCounters(runtime.db), 20_000).unref();
  const publicRoot = fileURLToPath(new URL('../public/', import.meta.url));
  // Record the exact file serveStatic picked so GET and HEAD (including / vs /?auth= and 404 fallbacks) share one CSP decision.
  const servedFile = new WeakMap<Request, string>();
  const onFound = (file: string, c: { req: { raw: Request } }) => { servedFile.set(c.req.raw, file); };
  const assets = serveStatic({ root: publicRoot, onFound });
  const dashboard = serveStatic({ path: `${publicRoot}index.html`, onFound });
  // A page the build wrote as its own file (pricing.html for /pricing: app/price-pages.ts), as Workers Assets answers it.
  const pages = serveStatic({ root: publicRoot, rewriteRequestPath: path => `${path.replace(/\/+$/, '')}.html`, onFound });
  // "/" on a multi-tenant installation is the homepage: home.html, as the Worker answers it (src/worker.ts).
  const homepage = runtime.config.multiTenant && existsSync(`${publicRoot}home.html`) ? serveStatic({ path: `${publicRoot}home.html`, onFound }) : null;
  const notFoundPage = existsSync(`${publicRoot}404.html`) ? serveStatic({ path: `${publicRoot}404.html`, onFound }) : null;
  // The website's own pages for /llms.txt, as the Worker adds them (src/docs/site-index.ts).
  const siteIndex = existsSync(`${publicRoot}${SITE_INDEX.slice(1)}`) ? readFileSync(`${publicRoot}${SITE_INDEX.slice(1)}`, 'utf8') : '';
  const app = createApp({ fallback: async (c, next) => {
    // API failures must remain JSON, never an apparently successful SPA response.
    if (!['GET', 'HEAD'].includes(c.req.method) || /^\/(?:health|v1|api|mcp|\.well-known|unsubscribe|i|docs\/(?:operations|tags))(?:\/|$)/.test(c.req.path) || ['/openapi.json', '/docs.md', '/llms.txt'].includes(c.req.path)) return next();
    const old = oldDashboardReference(c.req.path, c.req.method);
    if (old) return old;
    if (homepage && c.req.path === '/' && !hasAuthQuery(c.req.url)) { const response = await homepage(c, next); if (response) return response; }
    return assets(c, async () => {
      // A build file, link-preview card or font that isn't there is not found, never the shell (as on the Worker, src/worker.ts).
      if (/^\/(?:assets|og|fonts)\//.test(c.req.path)) { c.res = new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } }); return; }
      const response = await pages(c, async () => {
        const shell = await dashboard(c, next);
        // An operation's reference page under its old name moves to the new one (site-index.ts, RENAMED_OPERATIONS), and
        // /alternatives to /compare (movedPage).
        const renamed = movedPage(c.req.path);
        if (shell && renamed) { c.res = new Response(null, { status: 301, headers: { location: renamed + new URL(c.req.url).search, 'cache-control': 'public, max-age=3600' } }); return; }
        // A comparison, an operation or a legal document with no page of its own is not found, and a signed-in screen stays
        // out of search, as on the Worker (src/worker.ts, site-index.ts).
        if (shell && (isMissingComparePage(c.req.path) || isMissingDocsPage(c.req.path) || isMissingLegalPage(c.req.path))) {
          const missing = notFoundPage ? await notFoundPage(c, next) : null;
          if (missing) void shell.body?.cancel();
          const page = missing ?? shell;
          c.res = new Response(page.body, { status: 404, headers: page.headers });
        } else if (shell) {
          c.res = shell;
        }
        if (shell && !isPublicPage(c.req.path)) c.res.headers.set('x-robots-tag', 'noindex');
      });
      if (response) {
        c.res = response;
        if (!isPublicPage(c.req.path)) c.res.headers.set('x-robots-tag', 'noindex');
      }
    });
  } });
  // Coarse per-process admission guard; trusted proxy/WAF controls remain necessary for distributed abuse.
  // Callers by address: past the first 1024 of a minute they share one counter. Signed lanes: protocol/admission.ts.
  const peers = minuteCounter({ slots: 1 }), lanes = laneAdmission();
  const server = serve({ fetch: async (request, connection) => {
    const client = clientAddress(front, connection.incoming.socket.remoteAddress, request.headers.get(clientIpHeader));
    const address = admissionPeer(client ?? 'unknown');
    const lane = gatewayLane(request.method,getPath(request),request.headers,runtime.config.mailGatewayToken)
      ?? await mxRequestLane(request,runtime.config.mxInbound);
    if (!(snsIngress(getPath(request)) && request.method==='POST')) {
      const refused = lane ? lanes(lane) : peers(address);
      if (refused) return typeof refused === 'string' ? admissionDenied({ map: 'peer', limiter: refused }) : admissionDenied({ map: refused.map, limiter: refused.limiter }, refused.logged);
    }
    const headers = new Headers(request.headers);
    for (const name of legacyClientIpHeaders) headers.delete(name);
    headers.set(clientIpHeader, address);
    headers.delete(clientNetworkHeader);
    const path = getPath(request);
    const inner = new Request(request, { headers });
    let answer = await guardPublicRequest(path, headers, await digest(address), async () => app.fetch(inner, path === '/internal/v1/analytics' ? { ...runtime, analyticsPeer: { ip: client ?? '' } } : runtime));
    if (path === '/llms.txt' && request.method === 'GET' && answer.ok && siteIndex) { const head = new Headers(answer.headers); head.delete('content-length'); answer = new Response(withSiteIndex(await answer.text(), siteIndex), { status: answer.status, headers: head }); }
    const response = await dashboardFile(request, path, answer, servedFile.get(inner));
    // A size rejection can leave upload bytes unread. Do not offer that HTTP/1 socket for reuse, and close it in stages.
    if (response.status === 413 && !connection.incoming.readableEnded && 'shouldKeepAlive' in connection.outgoing) {
      connection.outgoing.shouldKeepAlive = false;
      closeAfterRefusal(connection.incoming.socket);
    }
    return response;
  }, port: Number(process.env.PORT ?? 8787), hostname: process.env.HOST ?? '0.0.0.0' }, info => {
    log('info', { code: 'API_READY', port: info.port, liveSesEnabled: runtime.config.liveEnabled });
    // The own MX's commits need PostgreSQL 17 or later: said at start, not at the first message.
    if (runtime.config.multiTenant && runtime.config.mxInbound) void import('./protocol/mx.js').then(mx => mx.checkMxDatabase(runtime.db)).catch(() => {});
  });
  server.on('error', error => {
    logError(error, { code: 'LISTEN_FAILED' }); // Unable to bind the API port: check PORT and HOST.
    void close().then(() => { process.exitCode = 1; });
  });
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => {
    if (stopping) return; stopping = true;
    server.close(() => { void close().then(() => process.exit(0)); });
  });
} catch (error) {
  logError(error, { code: error instanceof ApiError ? error.code : 'STARTUP_FAILED' }); // Check the deployment configuration.
  process.exitCode = 1;
}
