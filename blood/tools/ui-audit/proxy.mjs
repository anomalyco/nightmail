// Same-origin static + API proxy in front of cls-fixture.mjs's real Nightmail API.
// Serves any built dist/ (Blood-web or React) with identical brotli/gzip compression
// (including application/wasm), optional out-of-order /v1/* latency shaping for CLS,
// and `'wasm-unsafe-eval'` added to CSP on Tier 2 HTML pages containing data-bw-island.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.wasm', '.svg', '.txt', '.xml', '.md']);
const API_RE = /^\/(?:v1|api|health|mcp|\.well-known|unsubscribe|i|docs\/(?:operations|tags))(?:\/|$)/;
const API_EXACT = new Set(['/openapi.json', '/docs.md', '/llms.txt']);

export function startDistProxy({ distDir, apiOrigin, allowWasm = false, delayFn = null }) {
  const root = path.resolve(distDir);
  const up = new URL(apiOrigin);
  const cache = new Map();
  let delayEnabled = false;
  let reqSeq = 0;

  function resolveFile(pathname) {
    const clean = path.posix.normalize(decodeURIComponent(pathname)).replace(/^(\.\.(\/|$))+/, '');
    const rel = clean.replace(/^\/+/, '');
    const candidates = [];
    if (!rel) {
      if (fs.existsSync(path.join(root, 'home.html'))) candidates.push('home.html');
      candidates.push('index.html');
    } else {
      candidates.push(rel);
      const trimmed = rel.replace(/\/+$/, '');
      if (trimmed && !path.extname(trimmed)) {
        candidates.push(`${trimmed}.html`, `${trimmed}/index.html`);
      }
    }
    for (const c of candidates) {
      const full = path.join(root, c);
      if (!full.startsWith(root)) continue;
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {}
    }
    if (/^\/(?:assets|fonts|brand|og)\//.test(pathname)) return null;
    const fb = path.join(root, 'index.html');
    return fs.existsSync(fb) ? fb : null;
  }

  function getEncoded(full, enc) {
    const key = `${enc}:${full}`;
    let hit = cache.get(key);
    if (hit) return hit;
    const raw = fs.readFileSync(full);
    let body = raw;
    let used = null;
    const ext = path.extname(full).toLowerCase();
    if (COMPRESSIBLE.has(ext) && raw.length > 256) {
      if (enc === 'br') {
        body = zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 6 } });
        used = 'br';
      } else if (enc === 'gzip') {
        body = zlib.gzipSync(raw, { level: 9 });
        used = 'gzip';
      }
    }
    hit = { raw, body, used, ext };
    cache.set(key, hit);
    return hit;
  }

  const server = http.createServer(async (req, res) => {
    const rawUrl = req.url || '/';
    const qi = rawUrl.indexOf('?');
    const pathname = qi === -1 ? rawUrl : rawUrl.slice(0, qi);

    if (API_RE.test(pathname) || API_EXACT.has(pathname) || !['GET', 'HEAD'].includes(req.method)) {
      if (delayEnabled && delayFn && pathname.startsWith('/v1/')) {
        const ms = delayFn(rawUrl, ++reqSeq);
        if (ms > 0) await new Promise(r => setTimeout(r, ms));
      }
      const headers = { ...req.headers, host: up.host };
      // Rewrite Origin to match the upstream fixture's expected origin for CSRF checks.
      if (headers.origin) headers.origin = apiOrigin;
      const pReq = http.request({
        hostname: up.hostname,
        port: up.port,
        method: req.method,
        path: rawUrl,
        headers,
      }, pRes => {
        res.writeHead(pRes.statusCode || 502, pRes.headers);
        if (req.method === 'HEAD') { pRes.resume(); res.end(); return; }
        pRes.pipe(res);
      });
      pReq.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      req.pipe(pReq);
      return;
    }

    const full = resolveFile(pathname);
    if (!full) {
      res.writeHead(404, { 'cache-control': 'no-store' });
      res.end();
      return;
    }
    const ae = String(req.headers['accept-encoding'] || '');
    const enc = /\bbr\b/.test(ae) ? 'br' : /\bgzip\b/.test(ae) ? 'gzip' : 'raw';
    const { raw, body, used, ext } = getEncoded(full, enc);
    const isAsset = pathname.startsWith('/assets/');
    const isFont = pathname.startsWith('/fonts/');
    const headers = {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': String(body.length),
      'x-content-type-options': 'nosniff',
      'cache-control': isAsset
        ? 'public, max-age=31536000, immutable'
        : isFont
          ? 'public, max-age=86400'
          : 'no-cache, no-transform',
    };
    if (used) {
      headers['content-encoding'] = used;
      headers['vary'] = 'accept-encoding';
    }
    if (ext === '.html') {
      const hasIsland = allowWasm && raw.includes('data-bw-island');
      const scriptSrc = hasIsland ? "script-src 'self' 'wasm-unsafe-eval'" : "script-src 'self' 'sha256-9cZdimAHTMG7aY9KcJmwtBxRpSDEQCSED7BZgkMad+8='";
      headers['content-security-policy'] = `default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; ${scriptSrc}; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self'; frame-src 'self' blob:; form-action 'self'`;
    }
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        origin: `http://127.0.0.1:${port}`,
        setDelay: (on) => { delayEnabled = on; },
        close: () => new Promise(r => server.close(() => r())),
      });
    });
  });
}