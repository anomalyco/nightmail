#!/usr/bin/env node
// Nightmail UI Audit & Inspection Harness (Blood-web vs React app/, or build A vs build B).
// Measures:
//   1. Layout changes & pixel diff (DOM landmark bboxes + 3-up side-by-side PNG)
//   2. Layout shifts (CLS via PerformanceObserver, cold + throttled out-of-order + in-app nav, gate <= 0.001)
//   3. Text density (words, chars, lines, union coverage %, peak 80x80 cell, headings + overlay PNG)
//   4. Button & interaction heatmaps (static affordance/hit-area <44px + live Gaussian KDE heatmap PNG)
//   5. Performance & bundle-size scoreboard (raw/gz-9/br-11 JS+WASM+CSS, TTFB/FCP/LCP/DCL/hydration, route-switch ms, heap MB)
//   6. Real-API interactive E2E checks (hydration mismatch count, console/page errors, CRUD, privacy masking, ⌘K, theme, Tier 0/1)

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { startDistProxy } from './proxy.mjs';
import {
  collectDomAudit,
  diffLandmarks,
  renderTextDensityOverlay,
  renderButtonHeatmap,
  renderLiveHeatmap,
  renderCompareDiff,
} from './overlays.mjs';

function parseArgs(argv) {
  const out = {
    repo: process.cwd(),
    bloodDist: '',
    reactDist: '',
    labelA: 'React app/',
    labelB: 'Blood-web',
    outDir: '',
    report: '',
    only: '',
    events: '',
    mode: 'all', // all | blood | heatmap
    clsGate: 0.001,
    direct: false,
    strict: false,
    chrome: '',
    playwright: '',
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    if (k === '--repo') { out.repo = v; i++; }
    else if (k === '--blood-dist') { out.bloodDist = v; i++; }
    else if (k === '--react-dist' || k === '--baseline-dist') { out.reactDist = v; i++; }
    else if (k === '--label-a') { out.labelA = v; i++; }
    else if (k === '--label-b') { out.labelB = v; i++; }
    else if (k === '--out') { out.outDir = v; i++; }
    else if (k === '--report') { out.report = v; i++; }
    else if (k === '--only') { out.only = v; i++; }
    else if (k === '--events') { out.events = v; i++; }
    else if (k === '--mode') { out.mode = v; i++; }
    else if (k === '--cls-gate') { out.clsGate = Number(v); i++; }
    else if (k === '--direct') { out.direct = true; }
    else if (k === '--strict') { out.strict = true; }
    else if (k === '--chrome') { out.chrome = v; i++; }
    else if (k === '--playwright') { out.playwright = v; i++; }
  }
  out.repo = path.resolve(out.repo);
  if (!out.bloodDist) out.bloodDist = path.join(out.repo, 'blood/apps/web/dist');
  if (!out.reactDist) out.reactDist = path.join(out.repo, 'app/dist');
  if (!out.outDir) out.outDir = path.join(path.dirname(new URL(import.meta.url).pathname), 'out');
  if (!out.report) out.report = path.join(path.dirname(new URL(import.meta.url).pathname), 'REPORT.md');
  return out;
}

function findChrome(explicit, chromium) {
  if (explicit && fs.existsSync(explicit)) return explicit;
  if (process.env.CLS_CHROME && fs.existsSync(process.env.CLS_CHROME)) return process.env.CLS_CHROME;
  const pwExec = chromium?.executablePath?.();
  if (pwExec && fs.existsSync(pwExec)) return pwExec;
  const home = process.env.HOME || '';
  const candidates = [
    `${home}/Library/Caches/ms-playwright/chromium-1254/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`,
    `${home}/Library/Caches/ms-playwright/chromium_headless_shell-1254/chrome-headless-shell-mac-arm64/chrome-headless-shell`,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  return candidates.find(p => fs.existsSync(p));
}

const sizeCache = new Map();
function measureFile(distDir, urlPath) {
  const clean = urlPath.split('?')[0].replace(/^\/+/, '');
  const full = path.join(distDir, clean);
  if (sizeCache.has(full)) return sizeCache.get(full);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return null;
  const buf = fs.readFileSync(full);
  const res = {
    raw: buf.length,
    gz: zlib.gzipSync(buf, { level: 9 }).length,
    br: zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length,
  };
  sizeCache.set(full, res);
  return res;
}

const fmtKb = (b) => b === 0 ? '0 B' : b < 1024 ? `${b} B` : `${(b / 1024).toFixed(1)} KB`;
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

const INIT_OBSERVERS = () => {
  window.__audit = { cls: 0, shifts: [], lcp: 0, fcp: 0, hydratedAt: null, events: [] };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        if (!e.hadRecentInput) {
          window.__audit.cls += e.value;
          window.__audit.shifts.push({
            value: +e.value.toFixed(5),
            t: Math.round(e.startTime),
            sources: (e.sources || []).slice(0, 3).map(s => ({
              node: s.node?.tagName ? `${s.node.tagName.toLowerCase()}.${String(s.node.className || '').split(' ')[0]}` : '?',
              prev: s.previousRect ? [Math.round(s.previousRect.x), Math.round(s.previousRect.y), Math.round(s.previousRect.width), Math.round(s.previousRect.height)] : null,
              cur: s.currentRect ? [Math.round(s.currentRect.x), Math.round(s.currentRect.y), Math.round(s.currentRect.width), Math.round(s.currentRect.height)] : null,
            })),
          });
        }
      }
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__audit.lcp = e.startTime;
    }).observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.name === 'first-contentful-paint') window.__audit.fcp = e.startTime;
    }).observe({ type: 'paint', buffered: true });
  } catch {}
  // Track blood-web hydration timestamp
  const mo = new MutationObserver(() => {
    if (window.__audit.hydratedAt === null && document.querySelector('[data-bw-hydrated="1"]')) {
      window.__audit.hydratedAt = performance.now();
      mo.disconnect();
    }
  });
  mo.observe(document, { subtree: true, attributes: true, attributeFilter: ['data-bw-hydrated'] });
};

async function measureRoute({ browser, origin, distDir, cookie, route, viewport, colorScheme, isMobile = false, isBlood = false, capture = true, delayFn = null }) {
  const ctx = await browser.newContext({
    viewport,
    colorScheme,
    isMobile,
    hasTouch: isMobile,
    deviceScaleFactor: 1,
    timezoneId: 'UTC',
  });
  if (cookie) {
    await ctx.addCookies([{ name: 'nightmail.session_token', value: encodeURIComponent(cookie), url: origin }]);
  }
  await ctx.addInitScript(INIT_OBSERVERS);
  if (delayFn) {
    await ctx.route('**/v1/**', async rt => {
      const ms = delayFn(rt.request().url());
      if (ms > 0) await new Promise(r => setTimeout(r, ms));
      await rt.continue();
    });
  }
  const page = await ctx.newPage();
  const cdp = await ctx.newCDPSession(page);
  await cdp.send('Performance.enable');

  const errors = [];
  const mismatches = [];
  const seenUrls = new Set();
  page.on('pageerror', e => errors.push(`pageerror: ${e.message}`));
  page.on('console', m => {
    const t = m.text();
    if (m.type() === 'error' && !t.includes('status of 401') && !t.includes('status of 403') && !t.includes("Blocked script execution in 'about:srcdoc'")) errors.push(`console.error: ${t}`);
    if (t.includes('SSR mismatch')) mismatches.push(t);
  });
  page.on('response', r => {
    try {
      const u = new URL(r.url());
      if (u.origin === origin && r.status() === 200) seenUrls.add(u.pathname);
    } catch {}
  });

  const t0 = performance.now();
  await page.goto(origin + route.path, { waitUntil: 'networkidle', timeout: 30000 });
  if (isBlood && !route.staticTier) {
    await page.waitForSelector('[data-bw-hydrated="1"]', { timeout: 10000 }).catch(() => {});
  }
  await page.evaluate(() => document.fonts?.ready);
  await page.waitForTimeout(250);
  const wallMs = Math.round(performance.now() - t0);

  const perf = await page.evaluate(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    return {
      ttfb: nav ? +(nav.responseStart - nav.requestStart).toFixed(1) : 0,
      dcl: nav ? +(nav.domContentLoadedEventEnd - nav.startTime).toFixed(1) : 0,
      load: nav ? +(nav.loadEventEnd - nav.startTime).toFixed(1) : 0,
      fcp: +(window.__audit.fcp || 0).toFixed(1),
      lcp: +(window.__audit.lcp || 0).toFixed(1),
      hydrated: window.__audit.hydratedAt !== null ? +window.__audit.hydratedAt.toFixed(1) : null,
      cls: +window.__audit.cls.toFixed(5),
      shifts: window.__audit.shifts,
      title: document.title,
      h1: (document.querySelector('h1')?.textContent || '').trim(),
      hasHydrated: !!document.querySelector('[data-bw-hydrated="1"]'),
      scriptCount: document.querySelectorAll('script:not([type="application/ld+json"])').length,
    };
  });

  const cdpMetrics = await cdp.send('Performance.getMetrics');
  const mMap = Object.fromEntries(cdpMetrics.metrics.map(m => [m.name, m.value]));
  const jsHeapMb = +((mMap.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2);
  const domNodes = Math.round(mMap.Nodes || 0);

  // Sum shipped JS / WASM / CSS bytes (raw, gz-9, br-11)
  const bytes = { js: { raw: 0, gz: 0, br: 0 }, wasm: { raw: 0, gz: 0, br: 0 }, css: { raw: 0, gz: 0, br: 0 } };
  for (const p of seenUrls) {
    const kind = p.endsWith('.js') || p.endsWith('.mjs') ? 'js' : p.endsWith('.wasm') ? 'wasm' : p.endsWith('.css') ? 'css' : null;
    if (!kind) continue;
    const sz = measureFile(distDir, p);
    if (!sz) continue;
    bytes[kind].raw += sz.raw; bytes[kind].gz += sz.gz; bytes[kind].br += sz.br;
  }
  bytes.total = {
    raw: bytes.js.raw + bytes.wasm.raw + bytes.css.raw,
    gz: bytes.js.gz + bytes.wasm.gz + bytes.css.gz,
    br: bytes.js.br + bytes.wasm.br + bytes.css.br,
  };

  const dom = capture ? await collectDomAudit(page) : null;
  const shot = capture ? await page.screenshot({ fullPage: false }) : null;
  await ctx.close();
  return { perf, wallMs, jsHeapMb, domNodes, bytes, errors, mismatches, dom, shot };
}

async function measureNavLatency({ browser, origin, cookie, sequence }) {
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', timezoneId: 'UTC' });
  await ctx.addCookies([{ name: 'nightmail.session_token', value: encodeURIComponent(cookie), url: origin }]);
  await ctx.addInitScript(INIT_OBSERVERS);
  const page = await ctx.newPage();
  await page.goto(origin + '/overview', { waitUntil: 'networkidle' });
  await page.waitForTimeout(250);
  const results = [];
  for (const [label, href, expectH1] of sequence) {
    await page.evaluate(() => { window.__audit.cls = 0; window.__audit.shifts = []; });
    const paintMs = await page.evaluate(({ href, want }) => new Promise((resolve, reject) => {
      const a = document.querySelector(`aside a[href="${href}"], nav a[href="${href}"]`);
      if (!a) return reject(new Error('missing link ' + href));
      const t0 = performance.now();
      a.click();
      const check = () => {
        const h = document.querySelector('main h1');
        if (h && h.textContent.trim().toLowerCase().includes(want.toLowerCase())) {
          return resolve(+(performance.now() - t0).toFixed(1));
        }
        if (performance.now() - t0 > 10000) return reject(new Error('timeout ' + href));
        requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    }), { href, want: expectH1 });
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(150);
    const cls = await page.evaluate(() => +window.__audit.cls.toFixed(5));
    results.push({ label, href, paintMs, cls });
  }
  await ctx.close();
  return results;
}

async function runInteractiveE2EAndLiveHeatmap({ browser, origin, danaCookie, onaCookie, ids, helperPage, outDir, externalEventsPath }) {
  const checks = [];
  const ok = (name, pass, detail = '') => checks.push({ name, pass: !!pass, detail });

  // 1. Dana interactive session + live pointer/click/focus recorder on /overview
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light', timezoneId: 'UTC' });
  await ctx.addCookies([{ name: 'nightmail.session_token', value: encodeURIComponent(danaCookie), url: origin }]);
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push(e.message));
  await page.goto(origin + '/overview', { waitUntil: 'networkidle' });
  await page.waitForSelector('[data-bw-hydrated="1"]');
  await page.waitForTimeout(200);
  const baseShot = await page.screenshot();

  // Attach live recorder
  await page.evaluate(() => {
    window.__live = [];
    let last = 0;
    document.addEventListener('pointermove', e => {
      const now = performance.now();
      if (now - last > 30) { last = now; window.__live.push({ type: 'move', x: Math.round(e.clientX), y: Math.round(e.clientY) }); }
    }, { passive: true });
    document.addEventListener('click', e => window.__live.push({ type: 'click', x: Math.round(e.clientX), y: Math.round(e.clientY) }), true);
    document.addEventListener('focusin', e => {
      const r = e.target?.getBoundingClientRect?.();
      if (r && r.width > 0) window.__live.push({ type: 'focus', x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) });
    }, true);
  });

  const smoothClick = async (locator) => {
    const box = await locator.boundingBox();
    if (!box) return false;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 10 });
    await page.waitForTimeout(80);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    return true;
  };
  const smoothHover = async (locator) => {
    const box = await locator.boundingBox();
    if (!box) return;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 8 });
    await page.waitForTimeout(60);
  };

  // Hover KPI cards, switch 7d -> 30d -> 24h, open Score modal, close, open ⌘K, close
  await smoothHover(page.locator('.ov-kpi').nth(0));
  await smoothHover(page.locator('.ov-kpi').nth(1));
  await smoothHover(page.locator('.ov-kpi').nth(2));
  await smoothClick(page.getByRole('tab', { name: '7d' }));
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(150);
  const kpi7d = await page.locator('.ov-kpi__val').first().textContent();
  await smoothClick(page.getByRole('tab', { name: '30d' }));
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(150);
  const kpi30d = await page.locator('.ov-kpi__val').first().textContent();
  ok('Overview range switch (7d / 30d)', kpi7d && kpi30d, `7d=${kpi7d}, 30d=${kpi30d}`);

  // Verify real SVGSVGElement rendered for activity chart
  const svgOk = await page.evaluate(() => {
    const s = document.querySelector('.ov-chart-box svg');
    return s instanceof SVGSVGElement && s.querySelectorAll('path').length > 0;
  });
  ok('Overview activity chart is real SVGSVGElement', svgOk);

  // Score modal
  await smoothClick(page.locator('.score-pill'));
  await page.waitForTimeout(100);
  const scoreOpen = await page.getByRole('dialog', { name: 'Sender score' }).isVisible();
  ok('Sender score breakdown modal', scoreOpen);
  if (scoreOpen) await page.screenshot({ path: path.join(outDir, 'blood-score-modal.png') });
  await page.keyboard.press('Escape');

  // ⌘K Command menu
  await smoothClick(page.locator('.search-trigger'));
  await page.waitForTimeout(100);
  const cmdOpen = await page.getByRole('dialog', { name: 'Command menu' }).isVisible();
  ok('Command menu (⌘K) opens', cmdOpen);
  if (cmdOpen) await page.screenshot({ path: path.join(outDir, 'blood-command-menu.png') });
  await page.keyboard.press('Escape');

  // Privacy mode (Shift+P): masked email remainder must NOT exist in DOM text
  const beforePriv = await page.locator('main').innerText();
  await page.keyboard.press('Shift+P');
  await page.waitForTimeout(100);
  const afterPriv = await page.locator('main').innerText();
  ok('PrivateAddress masking (Shift+P) removes address from DOM', beforePriv.includes('@example.net') && !afterPriv.includes('@example.net'));
  await page.keyboard.press('Shift+P');

  // Theme toggle via More menu
  await smoothClick(page.locator('.panel-topbar button[aria-label="More"]'));
  await page.waitForTimeout(80);
  await smoothClick(page.locator('.ui-menu button.only-light'));
  await page.waitForTimeout(80);
  const themeAttr = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
  ok('Theme toggle sets data-theme="dark" via Tap.DocAttr', themeAttr === 'dark', `data-theme=${themeAttr}`);

  // Save live interaction heatmap (or ingest external events if supplied)
  let liveEvents = await page.evaluate(() => window.__live || []);
  if (externalEventsPath && fs.existsSync(externalEventsPath)) {
    const ext = JSON.parse(fs.readFileSync(externalEventsPath, 'utf8'));
    if (Array.isArray(ext)) liveEvents = liveEvents.concat(ext);
  }
  const livePng = await renderLiveHeatmap(helperPage, baseShot, liveEvents, 'Blood-web /overview (scripted session)');
  fs.writeFileSync(path.join(outDir, 'heatmap-live-overview.png'), livePng);

  // 2. Email detail sandboxed iframe & tabs
  await page.goto(`${origin}/logs/${ids.email}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('.email-frame', { timeout: 8000 }).catch(() => {});
  const iframeSandbox = await page.evaluate(() => {
    const f = document.querySelector('iframe.email-frame');
    return f ? f.getAttribute('sandbox') : null;
  });
  ok('Email detail renders sandboxed iframe (sandbox="")', iframeSandbox === '');
  await page.getByRole('tab', { name: 'Text' }).click();
  await page.waitForTimeout(60);
  const hasText = (await page.locator('main pre').textContent().catch(() => '')).includes('Order 4821');
  ok('Email detail Text tab shows real body', hasText);

  // 3. API keys CRUD: create -> copy-once secret -> verify in table -> revoke
  await page.goto(`${origin}/api-keys`, { waitUntil: 'networkidle' });
  await page.getByRole('button', { name: 'Create key' }).click();
  await page.locator('input[aria-label="Name"]').fill('Blood audit key');
  await page.locator('.ui-dialog__foot button.ui-btn--primary').click();
  await page.waitForSelector('.ui-dialog .ui-code code', { timeout: 8000 }).catch(() => {});
  const secret = (await page.locator('.ui-dialog .ui-code code').first().textContent().catch(() => '')).trim();
  ok('API key create returns copy-once secret', secret.startsWith('nm_'), secret ? `${secret.slice(0, 8)}…` : 'missing');
  await page.getByRole('button', { name: 'Done' }).click().catch(() => {});
  await page.waitForTimeout(200);
  const rowVisible = await page.locator('tr', { hasText: 'Blood audit key' }).isVisible().catch(() => false);
  ok('Created API key appears in table', rowVisible);
  if (rowVisible) {
    await page.locator('tr', { hasText: 'Blood audit key' }).locator('button[aria-label="Key actions"]').click();
    await page.getByRole('menuitem', { name: 'Revoke key' }).click();
    await page.locator('.ui-dialog__foot button.ui-btn--danger').click();
    await page.waitForTimeout(300);
    const gone = !(await page.locator('tr', { hasText: 'Blood audit key' }).isVisible().catch(() => false));
    ok('Revoked API key disappears from active table', gone);
  }

  // 4. Tier 1 Pricing & Docs tabs (0 WASM)
  await page.goto(`${origin}/pricing`, { waitUntil: 'networkidle' });
  await page.getByRole('tab', { name: '1,000,000' }).click();
  const p199 = await page.locator('[data-bw-panel-id="1m"]').isVisible();
  ok('Tier 1 /pricing tab switches to $199 (0 WASM)', p199);

  await page.goto(`${origin}/docs`, { waitUntil: 'networkidle' });
  await page.getByRole('tab', { name: 'TypeScript' }).click();
  const tsVis = await page.locator('[data-bw-panel-id="ts"]').isVisible();
  ok('Tier 1 /docs tab switches to TypeScript (0 WASM)', tsVis);

  // 5. Connect device-code flow
  await page.goto(`${origin}/connect?code=${ids.deviceCode}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(200);
  const connText = await page.locator('main').innerText();
  ok('Connect /connect loads device code', connText.includes(ids.deviceCode) || connText.includes('Connect an agent'));

  // 5b. Wave 3 E2E checks
  await page.goto(`${origin}/flows/${ids.flow}`, { waitUntil: 'networkidle' });
  await page.waitForSelector('svg[aria-label="Flow graph"]', { timeout: 8000 }).catch(() => {});
  const flowSvg = await page.evaluate(() => {
    const el = document.querySelector('svg[aria-label="Flow graph"]');
    return el instanceof SVGSVGElement && el.querySelectorAll('rect').length >= 2;
  });
  ok('Flow detail renders SVG FlowGraph DAG', flowSvg);
  await page.getByRole('button', { name: 'Validate' }).click();
  await page.waitForTimeout(250);
  const valShown = await page.locator('main .ui-alert').first().isVisible().catch(() => false);
  ok('Flow Validate calls POST /v1/flows/validate', valShown);

  await page.goto(`${origin}/support/${ids.supportConversation}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(200);
  const supMsgs = await page.locator('main .detail-grid .ui-card').count();
  await page.getByRole('tab', { name: 'Internal note' }).click();
  const noteBtn = await page.getByRole('button', { name: 'Add note' }).isVisible();
  ok('Support detail loads timeline & note composer', supMsgs >= 2 && noteBtn, `cards=${supMsgs}`);

  await page.goto(`${origin}/operator/workspaces/${ids.restricted}`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(200);
  await page.locator('input[aria-label="Audit reason (required, 10+ chars)"]').fill('Wave 3 audit check for topic limit');
  await page.locator('input[aria-label="Topic limit"]').fill('150');
  await page.locator('input[aria-label="Topic limit"] + button').click();
  await page.waitForTimeout(350);
  const opTxt = await page.locator('main').innerText();
  ok('Operator workspace updates topicLimit (150)', opTxt.includes('/ 150'));

  await page.goto(`${origin}/settings/billing`, { waitUntil: 'networkidle' });
  await page.getByRole('tab', { name: 'Ledger' }).click();
  await page.waitForTimeout(200);
  const ledOk = (await page.locator('main').innerText()).includes('Balance') || (await page.locator('main').innerText()).includes('No ledger');
  ok('Billing Ledger tab renders', ledOk);

  await page.goto(`${origin}/campaigns/${ids.campaign}/edit`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(200);
  await page.getByRole('button', { name: '+ Heading' }).click();
  const htmlVal = await page.locator('textarea[aria-label="HTML body"]').inputValue();
  ok('Campaign block toolbar inserts <h2>', htmlVal.includes('<h2>Section heading</h2>'));

  await page.goto(`${origin}/receiving/rules/triage`, { waitUntil: 'networkidle' });
  await page.waitForTimeout(200);
  await page.getByRole('button', { name: 'Check' }).click();
  await page.waitForTimeout(250);
  const chkOk = await page.locator('main .ui-alert').first().isVisible().catch(() => false);
  ok('Rule editor Check calls POST /v1/rules/check', chkOk);

  await page.goto(`${origin}/docs/api/sendEmail`, { waitUntil: 'networkidle' });
  const seTxt = await page.locator('main').innerText();
  ok('Docs /docs/api/sendEmail resolves $ref body fields (0 WASM)', seTxt.includes('Request body') && seTxt.includes('from') && seTxt.includes('subject'));

  await page.goto(`${origin}/compare/resend`, { waitUntil: 'networkidle' });
  const crInfo = await page.evaluate(() => ({ scripts: document.querySelectorAll('script:not([type="application/ld+json"])').length, txt: document.body.innerText }));
  ok('Compare /compare/resend is Tier 0 (0 scripts) with sourced prices', crInfo.scripts === 0 && crInfo.txt.includes('$9') && crInfo.txt.includes('$20'));

  await page.goto(`${origin}/`, { waitUntil: 'networkidle' });
  const homeInfo = await page.evaluate(() => ({ islands: document.querySelectorAll('[data-bw-island]').length, scripts: document.querySelectorAll('script:not([type="application/ld+json"])').length }));
  ok('Home / is Tier 1 (0 WASM islands)', homeInfo.islands === 0 && homeInfo.scripts === 1, `scripts=${homeInfo.scripts}`);

  ok('Zero uncaught pageerrors during E2E', errs.length === 0, errs.join('; '));
  await ctx.close();

  // 6. Onboarding as `ona` (fresh workspace, no connection yet)
  if (onaCookie) {
    const octx = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'light' });
    await octx.addCookies([{ name: 'nightmail.session_token', value: encodeURIComponent(onaCookie), url: origin }]);
    const op = await octx.newPage();
    await op.goto(`${origin}/onboarding`, { waitUntil: 'networkidle' });
    await op.waitForTimeout(500);
    const hasSkip = await op.getByRole('button', { name: 'Skip' }).isVisible();
    const h1 = (await op.locator('h1').textContent().catch(() => '')).trim();
    await op.screenshot({ path: path.join(outDir, 'blood-onboarding-step1-light.png') });
    ok('Onboarding step 1 renders cardless with Skip', hasSkip && h1 === 'Send your first email', `h1="${h1}"`);
    await op.getByRole('button', { name: 'Continue without sending' }).click();
    await op.waitForTimeout(100);
    const h2 = (await op.locator('h1').textContent().catch(() => '')).trim();
    await op.screenshot({ path: path.join(outDir, 'blood-onboarding-step2-light.png') });
    ok('Onboarding step 2 (Connect your agent)', h2 === 'Connect your agent', `h1="${h2}"`);
    await octx.close();
  }

  return { checks, liveEventCount: liveEvents.length };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  fs.mkdirSync(opts.outDir, { recursive: true });

  const pwPkg = opts.playwright || path.join(opts.repo, 'app/package.json');
  const req = createRequire(pwPkg.endsWith('package.json') ? pwPkg : path.join(pwPkg, 'package.json'));
  const { chromium } = req('playwright-core');
  const chromePath = findChrome(opts.chrome, chromium);
  if (!chromePath) throw new Error('No Chromium/Chrome executable found. Pass --chrome <path>.');

  const fixtureMod = await import(pathToFileURL(path.join(opts.repo, 'app/scripts/cls-fixture.mjs')).href);
  const hasReact = opts.mode === 'all' && fs.existsSync(path.join(opts.reactDist, 'index.html'));

  console.log(`[audit] starting real Nightmail API fixture (repo=${opts.repo})...`);
  const fx = await fixtureMod.start(opts.repo, {
    dist: path.relative(opts.repo, hasReact ? opts.reactDist : opts.bloodDist),
    log: m => console.log(`[fx] ${m}`),
  });

  // Deterministic out-of-order delay for throttled CLS pass
  const oooDelay = (url) => {
    if (url.includes('/v1/me')) return 140;
    if (url.includes('/v1/sender-score')) return 320;
    if (url.includes('/v1/metrics')) return 260;
    if (url.includes('/v1/overview/setup')) return 90;
    if (url.includes('/v1/logs/facets')) return 350;
    if (url.includes('/v1/logs')) return 180;
    if (url.includes('/v1/campaigns')) return 290;
    if (url.includes('/v1/inbound/domains')) return 240;
    if (url.includes('/v1/agent-tokens')) return 310;
    if (url.includes('/v1/connection')) return 340;
    return 120;
  };

  const useDirect = opts.direct && !hasReact;
  const bloodProxy = useDirect ? null : await startDistProxy({ distDir: opts.bloodDist, apiOrigin: fx.origin, allowWasm: true, delayFn: oooDelay });
  const bloodOrigin = useDirect ? fx.origin : bloodProxy.origin;
  const reactProxy = hasReact ? await startDistProxy({ distDir: opts.reactDist, apiOrigin: fx.origin, allowWasm: false, delayFn: oooDelay }) : null;
  const browser = await chromium.launch({ executablePath: chromePath });
  const helperCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const helperPage = await helperCtx.newPage();

  try {
    const ids = await fixtureMod.seed(fx);
    const dana = fx.sessions.dana.cookie;
    const ona = fx.sessions.ona?.cookie;
    const pia = fx.sessions.pia?.cookie;
    // Her onboarding was skipped: an empty focus is how that is remembered.
    await fx.db.query("UPDATE workspaces SET focus='{}' WHERE id='ws_skipped'");

    let routes = [
      { name: 'Overview', path: '/overview', compare: true, overlays: true, phone: true, dark: true },
      { name: 'Overview first-run', path: '/overview', user: 'pia', compare: false, overlays: false, phone: false, dark: false },
      { name: 'Logs', path: '/logs', compare: true, overlays: true, phone: true, dark: true },
      { name: 'Email detail', path: `/logs/${ids.email}`, compare: true, overlays: false, phone: true, dark: false },
      { name: 'Domains', path: '/domains', compare: true, overlays: true, phone: true, dark: true },
      { name: 'Domain detail', path: `/domains/${ids.domain}`, compare: true, overlays: false, phone: false, dark: false },
      { name: 'API keys', path: '/api-keys', compare: true, overlays: true, phone: true, dark: true },
      { name: 'SMTP & IMAP', path: '/smtp-imap', compare: true, overlays: false, phone: true, dark: false },
      { name: 'Mail routing', path: '/receiving', compare: true, overlays: false, phone: false, dark: false },
      { name: 'Senders', path: '/senders', compare: true, overlays: false, phone: false, dark: false },
      { name: 'Audience', path: '/audience', compare: true, overlays: false, phone: false, dark: false },
      { name: 'Campaigns', path: '/campaigns', compare: true, overlays: false, phone: false, dark: false },
      { name: 'Settings', path: '/settings', compare: true, overlays: false, phone: false, dark: false },
      { name: 'Billing', path: '/settings/billing', compare: false, overlays: false, phone: false, dark: false },
      { name: 'Flows', path: '/flows', compare: false, overlays: false, phone: false, dark: false },
      { name: 'Operator', path: '/operator', compare: false, overlays: false, phone: false, dark: false },
      { name: 'Glass', path: '/glass', compare: false, overlays: false, phone: false, dark: false },
      { name: 'Pricing (T1)', path: '/pricing', compare: false, overlays: false, phone: false, dark: false, staticTier: 1 },
      { name: 'Docs (T1)', path: '/docs', compare: true, overlays: false, phone: false, dark: false, staticTier: 1 },
      { name: 'Privacy (T0)', path: '/legal/privacy', compare: false, overlays: false, phone: false, dark: false, staticTier: 0 },
      { name: 'Home (T1)', path: '/', compare: false, overlays: false, phone: false, dark: false, staticTier: 1 },
      { name: 'Compare (T0)', path: '/compare', compare: false, overlays: false, phone: false, dark: false, staticTier: 0 },
      { name: 'Compare Resend (T0)', path: '/compare/resend', compare: false, overlays: false, phone: false, dark: false, staticTier: 0 },
      { name: 'Docs MCP (T0)', path: '/docs/mcp', compare: false, overlays: false, phone: false, dark: false, staticTier: 0 },
      { name: 'Docs sendEmail (T1)', path: '/docs/api/sendEmail', compare: false, overlays: false, phone: false, dark: false, staticTier: 1 },
      { name: 'Flow detail', path: `/flows/${ids.flow}`, compare: false, overlays: false, phone: false, dark: false },
      { name: 'Flow review', path: `/flows/${ids.flow}/review/${ids.flowReview}`, compare: false, overlays: false, phone: false, dark: false },
      { name: 'Support inbox', path: '/support', compare: false, overlays: false, phone: false, dark: false },
      { name: 'Support detail', path: `/support/${ids.supportConversation}`, compare: false, overlays: false, phone: false, dark: false },
      { name: 'Op workspace', path: `/operator/workspaces/${ids.restricted}`, compare: false, overlays: false, phone: false, dark: false },
      { name: 'Op feedback', path: '/operator/feedback', compare: false, overlays: false, phone: false, dark: false },
      { name: 'Inbound thread', path: `/receiving/threads/${ids.supportThread}`, compare: false, overlays: false, phone: false, dark: false },
      { name: 'Rule editor', path: '/receiving/rules/triage', compare: false, overlays: false, phone: false, dark: false },
      { name: 'New rule', path: '/receiving/rules/new', compare: false, overlays: false, phone: false, dark: false },
      { name: 'Campaign edit', path: `/campaigns/${ids.campaign}/edit`, compare: false, overlays: false, phone: false, dark: false },
      { name: 'Campaign review', path: `/campaigns/${ids.readyCampaign}/review`, compare: false, overlays: false, phone: false, dark: false },
      { name: 'Template edit', path: `/campaigns/templates/${ids.template}`, compare: false, overlays: false, phone: false, dark: false },
      { name: 'Contact detail', path: `/audience/contacts/${ids.contact}`, compare: false, overlays: false, phone: false, dark: false },
      { name: 'List detail', path: `/audience/lists/${ids.list}`, compare: false, overlays: false, phone: false, dark: false },
      { name: 'Segment detail', path: `/audience/segments/${ids.segment}`, compare: false, overlays: false, phone: false, dark: false },
      { name: 'Settings sending', path: '/settings/sending', compare: false, overlays: false, phone: false, dark: false },
      { name: 'Settings account', path: '/settings/account', compare: false, overlays: false, phone: false, dark: false },
      { name: 'MCP approval', path: `/settings/mcp/${ids.mcp}`, compare: false, overlays: false, phone: false, dark: false },
    ];
    if (opts.only) {
      const re = new RegExp(opts.only, 'i');
      routes = routes.filter(r => re.test(r.name) || re.test(r.path));
    }

    const report = {
      generatedAt: new Date().toISOString(),
      clsGate: opts.clsGate,
      routes: [],
      throttledCls: [],
      navLatency: { blood: [], react: [] },
      e2e: null,
    };

    for (const r of routes) {
      const s = slug(r.name);
      const cookie = r.user === 'pia' ? pia : r.user === 'ona' ? ona : dana;
      const bLight = await measureRoute({
        browser, origin: bloodOrigin, distDir: opts.bloodDist, cookie, route: r,
        viewport: { width: 1440, height: 900 }, colorScheme: 'light', isBlood: true,
      });
      fs.writeFileSync(path.join(opts.outDir, `blood-${s}-light.png`), bLight.shot);

      let bDark = null, bPhone = null, rLight = null, diff = null;
      if (r.dark) {
        bDark = await measureRoute({
          browser, origin: bloodOrigin, distDir: opts.bloodDist, cookie, route: r,
          viewport: { width: 1440, height: 900 }, colorScheme: 'dark', isBlood: true,
        });
        fs.writeFileSync(path.join(opts.outDir, `blood-${s}-dark.png`), bDark.shot);
      }
      if (r.phone) {
        bPhone = await measureRoute({
          browser, origin: bloodOrigin, distDir: opts.bloodDist, cookie, route: r,
          viewport: { width: 390, height: 844 }, colorScheme: 'light', isMobile: true, isBlood: true,
        });
        fs.writeFileSync(path.join(opts.outDir, `blood-${s}-phone.png`), bPhone.shot);
      }
      if (r.overlays) {
        const td = await renderTextDensityOverlay(helperPage, bLight.shot, bLight.dom, `${opts.labelB} ${r.name}`);
        fs.writeFileSync(path.join(opts.outDir, `density-${s}.png`), td);
        const hm = await renderButtonHeatmap(helperPage, bLight.shot, bLight.dom, `${opts.labelB} ${r.name}`);
        fs.writeFileSync(path.join(opts.outDir, `heatmap-buttons-${s}.png`), hm);
      }
      if (hasReact && r.compare) {
        rLight = await measureRoute({
          browser, origin: reactProxy.origin, distDir: opts.reactDist, cookie, route: r,
          viewport: { width: 1440, height: 900 }, colorScheme: 'light', isBlood: false,
        });
        fs.writeFileSync(path.join(opts.outDir, `react-${s}-light.png`), rLight.shot);
        const lDiffs = diffLandmarks(rLight.dom.landmarks, bLight.dom.landmarks);
        const cmp = await renderCompareDiff(helperPage, rLight.shot, bLight.shot, lDiffs, opts.labelA, opts.labelB, r.name);
        fs.writeFileSync(path.join(opts.outDir, `compare-${s}.png`), cmp.sideBySidePng);
        diff = {
          pixelDiffPct: cmp.pixelDiffPct,
          shiftedLandmarks: lDiffs.filter(d => d.status === 'shifted').length,
          matchedLandmarks: lDiffs.filter(d => d.status === 'match').length,
          landmarks: lDiffs,
        };
      }

      const strip = (m) => m ? {
        perf: m.perf, wallMs: m.wallMs, jsHeapMb: m.jsHeapMb, domNodes: m.domNodes,
        bytes: m.bytes, errors: m.errors, mismatches: m.mismatches,
        text: { words: m.dom.text.words, mainWords: m.dom.text.mainWords, chars: m.dom.text.chars, lines: m.dom.text.lines, coveragePct: m.dom.text.coveragePct, maxCellPct: m.dom.text.maxCellPct, h1Count: m.dom.text.h1Count, headingCount: m.dom.text.headingCount },
        controls: { total: m.dom.controls.total, inMain: m.dom.controls.inMain, primaryCount: m.dom.controls.primaryCount, smallVisualCount: m.dom.controls.smallVisualCount, smallEffectiveCount: m.dom.controls.smallEffectiveCount, clusterCount: m.dom.controls.clusterCount },
        flatness: m.dom.flatness,
        horizontalOverflow: m.dom.horizontalOverflow,
      } : null;

      report.routes.push({
        name: r.name, path: r.path, staticTier: r.staticTier ?? 2,
        blood: strip(bLight),
        bloodDark: strip(bDark),
        bloodPhone: strip(bPhone),
        react: strip(rLight),
        diff,
      });
      console.log(`[route] ${r.name.padEnd(20)} CLS=${bLight.perf.cls.toFixed(4)} FCP=${bLight.perf.fcp}ms LCP=${bLight.perf.lcp}ms br=${fmtKb(bLight.bytes.total.br)} heap=${bLight.jsHeapMb}MB errs=${bLight.errors.length} mis=${bLight.mismatches.length}${diff ? ` diff=${diff.pixelDiffPct}%` : ''}`);
      if (bLight.errors.length) console.log('   ERRS:', bLight.errors.slice(0, 3));
      if (bLight.mismatches.length) console.log('   MISMATCH:', bLight.mismatches.slice(0, 2));
      if (bLight.perf.cls > opts.clsGate) console.log('   SHIFTS:', JSON.stringify(bLight.perf.shifts));
    }

    // Throttled out-of-order CLS pass on core routes
    if (bloodProxy) bloodProxy.setDelay(true);
    for (const name of ['Overview', 'Logs', 'Domains', 'API keys', 'SMTP & IMAP', 'Settings sending']) {
      const r = routes.find(x => x.name === name);
      if (!r) continue;
      const m = await measureRoute({
        browser, origin: bloodOrigin, distDir: opts.bloodDist, cookie: dana, route: r,
        viewport: { width: 1440, height: 900 }, colorScheme: 'light', isBlood: true, capture: false,
        delayFn: useDirect ? oooDelay : null,
      });
      report.throttledCls.push({ name, cls: m.perf.cls, shifts: m.perf.shifts, pass: m.perf.cls <= opts.clsGate });
      console.log(`[cls-ooo] ${name.padEnd(16)} CLS=${m.perf.cls.toFixed(5)} ${m.perf.cls <= opts.clsGate ? 'PASS' : 'FAIL'}`);
      if (m.perf.cls > opts.clsGate) console.log('   SHIFTS:', JSON.stringify(m.perf.shifts));
    }
    if (bloodProxy) bloodProxy.setDelay(false);

    // In-app route-switch latency
    const navSeq = [
      ['Logs', '/logs', 'Logs'],
      ['Domains', '/domains', 'Domains'],
      ['API keys', '/api-keys', 'API keys'],
      ['SMTP & IMAP', '/smtp-imap', 'SMTP & IMAP'],
      ['Overview', '/overview', 'Overview'],
    ];
    report.navLatency.blood = await measureNavLatency({ browser, origin: bloodOrigin, cookie: dana, sequence: navSeq });
    if (hasReact) {
      report.navLatency.react = await measureNavLatency({ browser, origin: reactProxy.origin, cookie: dana, sequence: navSeq });
    }

    // Interactive E2E + live heatmap
    report.e2e = await runInteractiveE2EAndLiveHeatmap({
      browser, origin: bloodOrigin, danaCookie: dana, onaCookie: ona, ids,
      helperPage, outDir: opts.outDir, externalEventsPath: opts.events,
    });
    for (const c of report.e2e.checks) {
      console.log(`[e2e] ${c.pass ? 'PASS' : 'FAIL'} ${c.name}${c.detail ? ` (${c.detail})` : ''}`);
    }

    // Write JSON + Markdown REPORT.md
    fs.writeFileSync(path.join(opts.outDir, 'report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(opts.report, formatMarkdown(report, opts));
    console.log(`[audit] wrote ${opts.report} and ${path.join(opts.outDir, 'report.json')}`);

    const gateFailures = [];
    let measurements = 0;
    for (const r of report.routes) {
      for (const [tag, m] of [['light', r.blood], ['dark', r.bloodDark], ['phone', r.bloodPhone]]) {
        if (!m) continue;
        measurements++;
        if (m.perf.cls > opts.clsGate) gateFailures.push(`${r.name} (${tag}) CLS ${m.perf.cls.toFixed(5)} > ${opts.clsGate}`);
        if (m.errors.length) gateFailures.push(`${r.name} (${tag}) ${m.errors.length} error(s): ${m.errors[0]}`);
        if (m.mismatches.length) gateFailures.push(`${r.name} (${tag}) ${m.mismatches.length} SSR mismatch(es)`);
        if (tag === 'phone' && m.horizontalOverflow) gateFailures.push(`${r.name} (phone) horizontal overflow`);
      }
    }
    for (const t of report.throttledCls) {
      measurements++;
      if (!t.pass) gateFailures.push(`${t.name} (ooo) CLS ${t.cls.toFixed(5)} > ${opts.clsGate}`);
    }
    for (const n of report.navLatency.blood) {
      measurements++;
      if (n.cls > opts.clsGate) gateFailures.push(`nav -> ${n.label} CLS ${n.cls.toFixed(5)} > ${opts.clsGate}`);
    }
    for (const c of report.e2e?.checks ?? []) {
      measurements++;
      if (!c.pass) gateFailures.push(`e2e: ${c.name}${c.detail ? ' (' + c.detail + ')' : ''}`);
    }
    if (process.env.SHARD_REPORT) {
      fs.appendFileSync(process.env.SHARD_REPORT, JSON.stringify({ id: 'blood', ran: measurements, total: measurements }) + '\n');
    }
    if (opts.strict && gateFailures.length) {
      for (const f of gateFailures) console.error(`::error title=Blood UI gate::${f}`);
      process.exitCode = 1;
    }
  } finally {
    await helperCtx.close().catch(() => {});
    await browser.close().catch(() => {});
    if (bloodProxy) await bloodProxy.close().catch(() => {});
    if (reactProxy) await reactProxy.close().catch(() => {});
    await fx.stop().catch(() => {});
  }
}

function formatMarkdown(rep, opts) {
  const lines = [];
  lines.push(`# Nightmail UI Audit Report`);
  lines.push(``);
  lines.push(`Generated: \`${rep.generatedAt}\` · CLS gate: \`<= ${rep.clsGate}\` · Viewport: \`1440×900\` (phone \`390×844\`) · Backend: real Nightmail API + PostgreSQL 17 (\`cls-fixture.mjs\`).`);
  lines.push(``);
  lines.push(`## 1. Bundle Size & Performance Scoreboard (${opts.labelB} vs ${opts.labelA})`);
  lines.push(``);
  lines.push(`| Route | Tier | Blood JS (br11) | Blood WASM (br11) | Blood CSS (br11) | Blood Total (raw / gz / br11) | React Total (raw / gz / br11) | Blood FCP / LCP | React FCP / LCP | Blood Heap | React Heap |`);
  lines.push(`| --- | :-: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |`);
  for (const r of rep.routes) {
    const b = r.blood, rc = r.react;
    const bt = `${fmtKb(b.bytes.total.raw)} / ${fmtKb(b.bytes.total.gz)} / **${fmtKb(b.bytes.total.br)}**`;
    const rt = rc ? `${fmtKb(rc.bytes.total.raw)} / ${fmtKb(rc.bytes.total.gz)} / ${fmtKb(rc.bytes.total.br)}` : '—';
    const bf = `${b.perf.fcp} / ${b.perf.lcp} ms`;
    const rf = rc ? `${rc.perf.fcp} / ${rc.perf.lcp} ms` : '—';
    lines.push(`| ${r.name} | T${r.staticTier} | ${fmtKb(b.bytes.js.br)} | ${fmtKb(b.bytes.wasm.br)} | ${fmtKb(b.bytes.css.br)} | ${bt} | ${rt} | ${bf} | ${rf} | ${b.jsHeapMb} MB | ${rc ? rc.jsHeapMb + ' MB' : '—'} |`);
  }
  lines.push(``);
  lines.push(`## 2. In-App Route-Switch Latency`);
  lines.push(``);
  lines.push(`| Target | Blood-web (ms) | Blood CLS | React app/ (ms) | React CLS |`);
  lines.push(`| --- | ---: | ---: | ---: | ---: |`);
  for (let i = 0; i < rep.navLatency.blood.length; i++) {
    const b = rep.navLatency.blood[i], rc = rep.navLatency.react[i];
    lines.push(`| ${b.label} | ${b.paintMs} | ${b.cls.toFixed(5)} | ${rc ? rc.paintMs : '—'} | ${rc ? rc.cls.toFixed(5) : '—'} |`);
  }
  lines.push(``);
  lines.push(`## 3. Layout Shift (CLS) & Hydration`);
  lines.push(``);
  lines.push(`| Route | Hydrated (ms) | Light CLS | Dark CLS | Phone CLS | SSR Mismatches | Errors | Phone Overflow |`);
  lines.push(`| --- | ---: | ---: | ---: | ---: | ---: | ---: | :-: |`);
  for (const r of rep.routes) {
    lines.push(`| ${r.name} | ${r.blood.perf.hydrated !== null ? r.blood.perf.hydrated : '—'} | ${r.blood.perf.cls.toFixed(5)} | ${r.bloodDark ? r.bloodDark.perf.cls.toFixed(5) : '—'} | ${r.bloodPhone ? r.bloodPhone.perf.cls.toFixed(5) : '—'} | ${r.blood.mismatches.length} | ${r.blood.errors.length} | ${r.bloodPhone ? (r.bloodPhone.horizontalOverflow ? 'YES' : 'no') : '—'} |`);
  }
  if (rep.throttledCls.length) {
    lines.push(``);
    lines.push(`### Out-of-order delayed API CLS (90–350 ms staggered)`);
    lines.push(``);
    lines.push(`| Route | CLS | Gate (<= ${rep.clsGate}) |`);
    lines.push(`| --- | ---: | :-: |`);
    for (const t of rep.throttledCls) lines.push(`| ${t.name} | ${t.cls.toFixed(5)} | ${t.pass ? 'PASS' : 'FAIL'} |`);
  }
  lines.push(``);
  lines.push(`## 4. Text Density, Button Affordance & Layout Diff`);
  lines.push(``);
  lines.push(`| Route | Words (main) | Coverage % | Peak 80×80 | Controls (main) | Primary CTAs | <44px (eff / vis) | Clusters | Gradients / Shadows | Pixel Diff vs React |`);
  lines.push(`| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :-: | ---: |`);
  for (const r of rep.routes) {
    const b = r.blood;
    lines.push(`| ${r.name} | ${b.text.words} (${b.text.mainWords}) | ${b.text.coveragePct}% | ${b.text.maxCellPct}% | ${b.controls.total} (${b.controls.inMain}) | ${b.controls.primaryCount} | ${b.controls.smallEffectiveCount} / ${b.controls.smallVisualCount} | ${b.controls.clusterCount} | ${b.flatness.gradientCount} / ${b.flatness.shadowCount} | ${r.diff ? r.diff.pixelDiffPct + '%' : '—'} |`);
  }
  lines.push(``);
  lines.push(`## 5. Interactive E2E Checks (real API)`);
  lines.push(``);
  if (rep.e2e) {
    lines.push(`Live interaction heatmap recorded **${rep.e2e.liveEventCount}** pointer/focus/click events (\`heatmap-live-overview.png\`).`);
    lines.push(``);
    for (const c of rep.e2e.checks) lines.push(`- [${c.pass ? 'x' : ' '}] **${c.name}**${c.detail ? ` — ${c.detail}` : ''}`);
  }
  lines.push(``);
  return lines.join('\n');
}

main().catch(err => { console.error(err); process.exit(1); });