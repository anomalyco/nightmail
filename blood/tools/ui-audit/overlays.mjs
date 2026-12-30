// Zero-dependency Canvas-in-Chromium renderers for:
//   1. Text-density overlay PNG (grid + per-line boxes + HUD)
//   2. Static button/affordance & hit-area heatmap PNG (<44x44 flags, clusters, competing primary CTAs)
//   3. Live interaction Gaussian KDE heatmap PNG (moves, hovers, focus, clicks + numbered pins)
//   4. Layout/pixel diff & side-by-side comparison PNG (React vs Blood-web, or build A vs build B)

const toDataUrl = (buf) => `data:image/png;base64,${buf.toString('base64')}`;
const fromDataUrl = (url) => Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');

/** Collects DOM text-density, interactive-control, and landmark bounding-box metrics from a live page. */
export async function collectDomAudit(page) {
  return page.evaluate(() => {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const isVisible = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      if (r.bottom <= 0 || r.top >= vh || r.right <= 0 || r.left >= vw) return false;
      // Ignore clipped sr-only / skip-link
      if (cs.clip === 'rect(0px, 0px, 0px, 0px)' || (r.width <= 1 && r.height <= 1)) return false;
      return true;
    };

    // 1. Text density via TreeWalker + Range.getClientRects()
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const textBoxes = [];
    let words = 0;
    let chars = 0;
    let lines = 0;
    let mainWords = 0;
    const mainEl = document.querySelector('main');
    let node;
    while ((node = walker.nextNode())) {
      const txt = node.nodeValue || '';
      const trimmed = txt.trim();
      if (!trimmed) continue;
      const parent = node.parentElement;
      if (!parent || /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|TITLE)$/i.test(parent.tagName)) continue;
      if (!isVisible(parent)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = [...range.getClientRects()].filter(r => r.width > 1 && r.height > 1 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw);
      if (!rects.length) continue;
      const wc = trimmed.split(/\s+/).length;
      words += wc;
      chars += trimmed.length;
      lines += rects.length;
      if (mainEl && mainEl.contains(parent)) mainWords += wc;
      const isHeading = !!parent.closest('h1,h2,h3');
      let cx0 = 0, cy0 = 0, cx1 = vw, cy1 = vh;
      for (let anc = parent; anc && anc !== document.body; anc = anc.parentElement) {
        const acs = getComputedStyle(anc);
        if (acs.overflowX === 'hidden' || acs.overflowX === 'clip' || acs.overflow === 'hidden') {
          const ar = anc.getBoundingClientRect();
          cx0 = Math.max(cx0, ar.left); cx1 = Math.min(cx1, ar.right);
          cy0 = Math.max(cy0, ar.top); cy1 = Math.min(cy1, ar.bottom);
        }
      }
      for (const r of rects) {
        const x = Math.max(cx0, r.left), y = Math.max(cy0, r.top);
        const w = Math.min(cx1, r.right) - x, h = Math.min(cy1, r.bottom) - y;
        if (w > 1 && h > 1) textBoxes.push({ x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), isHeading });
      }
    }

    // Rasterize text coverage on a 4px grid (exact union area, no double-counting)
    const step = 4;
    const gw = Math.ceil(vw / step), gh = Math.ceil(vh / step);
    const mask = new Uint8Array(gw * gh);
    for (const b of textBoxes) {
      const x0 = Math.floor(b.x / step), x1 = Math.min(gw, Math.ceil((b.x + b.w) / step));
      const y0 = Math.floor(b.y / step), y1 = Math.min(gh, Math.ceil((b.y + b.h) / step));
      for (let y = y0; y < y1; y++) {
        const row = y * gw;
        for (let x = x0; x < x1; x++) mask[row + x] = 1;
      }
    }
    let covered = 0;
    for (let i = 0; i < mask.length; i++) covered += mask[i];
    const coveragePct = +(100 * covered / (gw * gh)).toFixed(2);

    // 80x80 cell density for "where is it crowded?"
    const cell = 80;
    const cw = Math.ceil(vw / cell), ch = Math.ceil(vh / cell);
    const cells = [];
    let maxCellPct = 0;
    for (let cy = 0; cy < ch; cy++) {
      for (let cx = 0; cx < cw; cx++) {
        const x0 = Math.floor((cx * cell) / step), x1 = Math.min(gw, Math.floor(((cx + 1) * cell) / step));
        const y0 = Math.floor((cy * cell) / step), y1 = Math.min(gh, Math.floor(((cy + 1) * cell) / step));
        let hit = 0, tot = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { hit += mask[y * gw + x]; tot++; }
        const pct = tot ? hit / tot : 0;
        if (pct > maxCellPct) maxCellPct = pct;
        if (pct > 0.02) cells.push({ x: cx * cell, y: cy * cell, w: cell, h: cell, pct: +pct.toFixed(3) });
      }
    }

    // Headings & competing headings
    const headings = [...document.querySelectorAll('h1,h2,h3')].filter(isVisible).map(el => {
      const r = el.getBoundingClientRect();
      return { tag: el.tagName.toLowerCase(), text: (el.textContent || '').trim().slice(0, 60), x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
    });

    // 2. Interactive controls & prominence weighting
    const parseRgb = (s) => {
      const m = s && s.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([0-9.]+))?\)/);
      if (!m) return null;
      return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
    };
    const lum = (c) => (0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b) / 255;
    const bodyBg = parseRgb(getComputedStyle(document.body).backgroundColor) || { r: 255, g: 255, b: 255, a: 1 };
    const bodyLum = lum(bodyBg);

    const sel = 'button, a[href], input, select, textarea, [role="button"], [role="tab"], [role="switch"]';
    const seen = new Set();
    const controls = [];
    for (const el of document.querySelectorAll(sel)) {
      if (seen.has(el) || !isVisible(el)) continue;
      seen.add(el);
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const bg = parseRgb(cs.backgroundColor);
      const bd = parseRgb(cs.borderTopColor);
      const cls = typeof el.className === 'string' ? el.className : '';
      const isPrimaryCls = /primary|contrast/.test(cls) && !/ghost/.test(cls);
      const highContrastFill = bg && bg.a > 0.8 && Math.abs(lum(bg) - bodyLum) > 0.45 && el.tagName !== 'INPUT';
      const isPrimary = isPrimaryCls || highContrastFill;
      const isBordered = bd && bd.a > 0.08 && parseFloat(cs.borderTopWidth) >= 0.5 && !/sidenav|app-tab|facet/.test(cls);
      const tier = isPrimary ? 'primary' : (isBordered || el.getAttribute('aria-selected') === 'true' || /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) ? 'secondary' : 'muted';
      const weight = tier === 'primary' ? 1.0 : tier === 'secondary' ? 0.6 : 0.32;

      // Check ::before hit-area expansion (anomaly-ui rule)
      const before = getComputedStyle(el, '::before');
      let effW = r.width, effH = r.height;
      if (before && before.content && before.content !== 'none' && before.position === 'absolute') {
        const bw = parseFloat(before.width) || 0, bh = parseFloat(before.height) || 0;
        if (bw > effW) effW = bw;
        if (bh > effH) effH = bh;
      }
      const label = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 40);
      controls.push({
        tag: el.tagName.toLowerCase(),
        role: el.getAttribute('role') || '',
        label,
        tier,
        weight,
        inMain: !!(mainEl && mainEl.contains(el)),
        x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
        effW: Math.round(effW), effH: Math.round(effH),
        smallVisual: r.width < 44 || r.height < 44,
        smallEffective: effW < 44 || effH < 44,
      });
    }

    // Crowded clusters: controls whose center is within 48px of >= 3 other controls (in <main> or header)
    const clusters = [];
    for (let i = 0; i < controls.length; i++) {
      const a = controls[i];
      const ax = a.x + a.w / 2, ay = a.y + a.h / 2;
      let near = 0;
      for (let j = 0; j < controls.length; j++) {
        if (i === j) continue;
        const b = controls[j];
        const dx = ax - (b.x + b.w / 2), dy = ay - (b.y + b.h / 2);
        if (Math.hypot(dx, dy) < 52) near++;
      }
      if (near >= 3) clusters.push({ x: Math.round(ax), y: Math.round(ay), count: near + 1, label: a.label });
    }

    const primaryCtas = controls.filter(c => c.tier === 'primary');

    // 3. Landmarks for layout-diff comparison
    const landmarks = [];
    for (const q of ['aside', 'header', 'nav', 'main', 'h1', 'table', 'footer']) {
      const els = [...document.querySelectorAll(q)].filter(isVisible);
      els.slice(0, 4).forEach((el, idx) => {
        const r = el.getBoundingClientRect();
        landmarks.push({
          key: `${q}[${idx}]`,
          tag: q,
          label: (el.getAttribute('aria-label') || (q === 'h1' ? el.textContent : '') || '').trim().slice(0, 40),
          x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height),
        });
      });
    }

    // 4. Flat-visuals check (any non-overlay box-shadow or linear-gradient on page?)
    let gradientCount = 0;
    let shadowCount = 0;
    if (mainEl) {
      for (const el of mainEl.querySelectorAll('*')) {
        if (!isVisible(el)) continue;
        const cs = getComputedStyle(el);
        if (cs.backgroundImage && /gradient\(/.test(cs.backgroundImage)) gradientCount++;
        if (cs.boxShadow && cs.boxShadow !== 'none') shadowCount++;
      }
    }

    return {
      viewport: { w: vw, h: vh },
      text: {
        words, mainWords, chars, lines, coveragePct,
        maxCellPct: +(maxCellPct * 100).toFixed(1),
        h1Count: headings.filter(h => h.tag === 'h1').length,
        headingCount: headings.length,
        headings,
        boxes: textBoxes,
        cells,
      },
      controls: {
        total: controls.length,
        inMain: controls.filter(c => c.inMain).length,
        primaryCount: primaryCtas.length,
        primaryLabels: primaryCtas.map(c => c.label),
        smallVisualCount: controls.filter(c => c.smallVisual).length,
        smallEffectiveCount: controls.filter(c => c.smallEffective).length,
        clusterCount: clusters.length,
        clusters: clusters.slice(0, 20),
        items: controls,
      },
      landmarks,
      flatness: { gradientCount, shadowCount },
      horizontalOverflow: document.documentElement.scrollWidth > vw + 1,
    };
  });
}

/** Computes bounding-box drift between two `collectDomAudit` landmark sets. */
export function diffLandmarks(aList, bList) {
  const bMap = new Map(bList.map(x => [x.key, x]));
  const diffs = [];
  for (const a of aList) {
    const b = bMap.get(a.key);
    if (!b) { diffs.push({ key: a.key, status: 'missing-in-b', a }); continue; }
    const dx = b.x - a.x, dy = b.y - a.y, dw = b.w - a.w, dh = b.h - a.h;
    const maxDelta = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dw), Math.abs(dh));
    diffs.push({ key: a.key, status: maxDelta <= 4 ? 'match' : 'shifted', dx, dy, dw, dh, maxDelta, a, b });
  }
  for (const b of bList) {
    if (!aList.some(a => a.key === b.key)) diffs.push({ key: b.key, status: 'added-in-b', b });
  }
  return diffs;
}

async function runCanvas(helperPage, fn, arg) {
  const res = await helperPage.evaluate(fn, arg);
  return res;
}

export async function renderTextDensityOverlay(helperPage, shotBuf, audit, title) {
  const url = await runCanvas(helperPage, async ({ imgUrl, text, title }) => {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = imgUrl; });
    const hud = 44;
    const c = document.createElement('canvas');
    c.width = img.width; c.height = img.height + hud;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, hud);
    ctx.fillStyle = 'rgba(255,255,255,0.38)';
    ctx.fillRect(0, hud, img.width, img.height);

    // 80x80 grid cells colored by density
    for (const cell of text.cells) {
      const p = cell.pct;
      if (p < 0.12) ctx.fillStyle = 'rgba(16, 185, 129, 0.14)';
      else if (p < 0.28) ctx.fillStyle = 'rgba(245, 158, 11, 0.24)';
      else ctx.fillStyle = 'rgba(220, 38, 38, 0.34)';
      ctx.fillRect(cell.x, hud + cell.y, cell.w, cell.h);
      if (p >= 0.20) {
        ctx.fillStyle = 'rgba(17,17,17,0.72)';
        ctx.font = '600 10px ui-monospace, monospace';
        ctx.fillText(`${Math.round(p * 100)}%`, cell.x + 4, hud + cell.y + 12);
      }
    }
    // Individual text line rects
    for (const b of text.boxes) {
      ctx.fillStyle = b.isHeading ? 'rgba(59, 92, 246, 0.28)' : 'rgba(15, 23, 42, 0.10)';
      ctx.strokeStyle = b.isHeading ? 'rgba(59, 92, 246, 0.9)' : 'rgba(15, 23, 42, 0.28)';
      ctx.lineWidth = b.isHeading ? 1.5 : 0.75;
      ctx.fillRect(b.x, hud + b.y, b.w, b.h);
      ctx.strokeRect(b.x, hud + b.y, b.w, b.h);
    }

    // HUD bar
    ctx.fillStyle = '#111111';
    ctx.fillRect(0, 0, c.width, hud);
    ctx.fillStyle = '#FAFAFA';
    ctx.font = '600 13px -apple-system, Inter, sans-serif';
    const hdr = `TEXT DENSITY · ${title}`;
    ctx.fillText(hdr, 14, 26);
    const sx = 14 + ctx.measureText(hdr).width + 24;
    ctx.font = '400 12px ui-monospace, monospace';
    ctx.fillStyle = '#D4D4D4';
    const stat = `words=${text.words} (main=${text.mainWords})  chars=${text.chars}  lines=${text.lines}  coverage=${text.coveragePct}%  peakCell=${text.maxCellPct}%  headings=${text.headingCount} (h1=${text.h1Count})`;
    ctx.fillText(stat, sx, 26);
    return c.toDataURL('image/png');
  }, { imgUrl: toDataUrl(shotBuf), text: audit.text, title });
  return fromDataUrl(url);
}

export async function renderButtonHeatmap(helperPage, shotBuf, audit, title) {
  const url = await runCanvas(helperPage, async ({ imgUrl, controls, title }) => {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = imgUrl; });
    const hud = 44;
    const w = img.width, h = img.height;
    const c = document.createElement('canvas');
    c.width = w; c.height = h + hud;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, hud);
    ctx.fillStyle = 'rgba(10, 12, 18, 0.28)';
    ctx.fillRect(0, hud, w, h);

    // Accumulate Gaussian prominence field on a 1/2-res alpha canvas
    const sc = 0.5;
    const hw = Math.ceil(w * sc), hh = Math.ceil(h * sc);
    const field = new Float32Array(hw * hh);
    for (const it of controls.items) {
      const cx = (it.x + it.w / 2) * sc;
      const cy = (it.y + it.h / 2) * sc;
      const rad = Math.max(18, Math.min(54, Math.hypot(it.w, it.h) * 0.35)) * sc * 1.6;
      const r2 = rad * rad;
      const x0 = Math.max(0, Math.floor(cx - rad)), x1 = Math.min(hw - 1, Math.ceil(cx + rad));
      const y0 = Math.max(0, Math.floor(cy - rad)), y1 = Math.min(hh - 1, Math.ceil(cy + rad));
      for (let y = y0; y <= y1; y++) {
        const dy = y - cy;
        for (let x = x0; x <= x1; x++) {
          const d2 = (x - cx) * (x - cx) + dy * dy;
          if (d2 >= r2) continue;
          field[y * hw + x] += it.weight * Math.exp(-d2 / (r2 * 0.32));
        }
      }
    }
    let maxF = 1.0;
    for (let i = 0; i < field.length; i++) if (field[i] > maxF) maxF = field[i];
    const hc = document.createElement('canvas');
    hc.width = hw; hc.height = hh;
    const hctx = hc.getContext('2d');
    const id = hctx.createImageData(hw, hh);
    const ramp = (t) => {
      // blue -> cyan -> green -> yellow -> red
      if (t < 0.25) { const u = t / 0.25; return [30, Math.round(100 + 120 * u), 246]; }
      if (t < 0.5) { const u = (t - 0.25) / 0.25; return [Math.round(30 + 10 * u), 220, Math.round(246 - 160 * u)]; }
      if (t < 0.75) { const u = (t - 0.5) / 0.25; return [Math.round(40 + 210 * u), Math.round(220 - 15 * u), Math.round(86 - 66 * u)]; }
      const u = (t - 0.75) / 0.25;
      return [250, Math.round(205 - 165 * u), Math.round(20 + 20 * u)];
    };
    for (let i = 0; i < field.length; i++) {
      const t = Math.min(1, field[i] / Math.max(1.2, maxF * 0.85));
      if (t < 0.04) continue;
      const [r, g, b] = ramp(t);
      id.data[i * 4] = r; id.data[i * 4 + 1] = g; id.data[i * 4 + 2] = b;
      id.data[i * 4 + 3] = Math.round(Math.min(0.68, t * 0.72) * 255);
    }
    hctx.putImageData(id, 0, 0);
    ctx.drawImage(hc, 0, hud, w, h);

    // Outline controls & flag <44x44 effective hit targets
    for (const it of controls.items) {
      ctx.save();
      if (it.tier === 'primary') {
        ctx.strokeStyle = '#FF2D55'; ctx.lineWidth = 2.5;
        ctx.strokeRect(it.x - 1, hud + it.y - 1, it.w + 2, it.h + 2);
        ctx.fillStyle = '#FF2D55';
        ctx.font = '700 9px ui-monospace, monospace';
        ctx.fillText('PRIMARY', it.x, Math.max(hud + 10, hud + it.y - 4));
      } else if (it.smallEffective) {
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)'; ctx.lineWidth = 1; ctx.setLineDash([3, 2]);
        ctx.strokeRect(it.x, hud + it.y, it.w, it.h);
      } else {
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.65)'; ctx.lineWidth = 1;
        ctx.strokeRect(it.x, hud + it.y, it.w, it.h);
      }
      ctx.restore();
    }

    // HUD
    ctx.fillStyle = '#111111'; ctx.fillRect(0, 0, w, hud);
    ctx.fillStyle = '#FAFAFA'; ctx.font = '600 13px -apple-system, Inter, sans-serif';
    const hdr = `AFFORDANCE HEATMAP · ${title}`;
    ctx.fillText(hdr, 14, 26);
    const sx = 14 + ctx.measureText(hdr).width + 24;
    ctx.fillStyle = '#D4D4D4'; ctx.font = '400 12px ui-monospace, monospace';
    const warn = controls.primaryCount > 1 ? '  [!] >1 PRIMARY CTA' : '';
    ctx.fillText(`controls=${controls.total} (main=${controls.inMain})  primary=${controls.primaryCount}  <44px=${controls.smallEffectiveCount} (vis=${controls.smallVisualCount})  clusters=${controls.clusterCount}${warn}`, sx, 26);
    return c.toDataURL('image/png');
  }, { imgUrl: toDataUrl(shotBuf), controls: audit.controls, title });
  return fromDataUrl(url);
}

export async function renderLiveHeatmap(helperPage, shotBuf, events, title) {
  const url = await runCanvas(helperPage, async ({ imgUrl, events, title }) => {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = imgUrl; });
    const hud = 44;
    const w = img.width, h = img.height;
    const c = document.createElement('canvas');
    c.width = w; c.height = h + hud;
    const ctx = c.getContext('2d');
    ctx.drawImage(img, 0, hud);
    ctx.fillStyle = 'rgba(10, 12, 18, 0.35)';
    ctx.fillRect(0, hud, w, h);

    const sc = 0.5, hw = Math.ceil(w * sc), hh = Math.ceil(h * sc);
    const field = new Float32Array(hw * hh);
    const weights = { move: 0.14, hover: 0.45, focus: 0.5, click: 1.0 };
    const radii = { move: 28, hover: 42, focus: 36, click: 52 };
    for (const ev of events) {
      const wt = (ev.weight ?? weights[ev.type] ?? 0.5);
      const rad = (radii[ev.type] ?? 40) * sc;
      const cx = ev.x * sc, cy = ev.y * sc, r2 = rad * rad;
      const x0 = Math.max(0, Math.floor(cx - rad)), x1 = Math.min(hw - 1, Math.ceil(cx + rad));
      const y0 = Math.max(0, Math.floor(cy - rad)), y1 = Math.min(hh - 1, Math.ceil(cy + rad));
      for (let y = y0; y <= y1; y++) {
        const dy = y - cy;
        for (let x = x0; x <= x1; x++) {
          const d2 = (x - cx) * (x - cx) + dy * dy;
          if (d2 < r2) field[y * hw + x] += wt * Math.exp(-d2 / (r2 * 0.3));
        }
      }
    }
    let maxF = 0.01;
    for (let i = 0; i < field.length; i++) if (field[i] > maxF) maxF = field[i];
    const hc = document.createElement('canvas'); hc.width = hw; hc.height = hh;
    const hctx = hc.getContext('2d');
    const id = hctx.createImageData(hw, hh);
    for (let i = 0; i < field.length; i++) {
      const t = Math.min(1, field[i] / (maxF * 0.8));
      if (t < 0.03) continue;
      const r = t < 0.5 ? Math.round(t * 2 * 180) : 255;
      const g = t < 0.5 ? Math.round(140 + t * 220) : Math.round(250 - (t - 0.5) * 2 * 210);
      const b = t < 0.5 ? Math.round(255 - t * 2 * 200) : 30;
      id.data[i * 4] = r; id.data[i * 4 + 1] = g; id.data[i * 4 + 2] = b;
      id.data[i * 4 + 3] = Math.round(Math.min(0.75, t * 0.8) * 255);
    }
    hctx.putImageData(id, 0, 0);
    ctx.drawImage(hc, 0, hud, w, h);

    // Pointer trail
    const moves = events.filter(e => e.type === 'move' || e.type === 'click');
    if (moves.length > 1) {
      ctx.beginPath();
      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 1.25;
      ctx.moveTo(moves[0].x, hud + moves[0].y);
      for (let i = 1; i < moves.length; i++) ctx.lineTo(moves[i].x, hud + moves[i].y);
      ctx.stroke();
    }
    // Numbered click pins
    const clicks = events.filter(e => e.type === 'click');
    clicks.forEach((ev, idx) => {
      ctx.beginPath();
      ctx.arc(ev.x, hud + ev.y, 10, 0, Math.PI * 2);
      ctx.fillStyle = '#111111'; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = '#FFFFFF'; ctx.stroke();
      ctx.fillStyle = '#FFFFFF'; ctx.font = '700 10px ui-monospace, monospace';
      ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(idx + 1), ev.x, hud + ev.y + 0.5);
    });
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';

    ctx.fillStyle = '#111111'; ctx.fillRect(0, 0, w, hud);
    ctx.fillStyle = '#FAFAFA'; ctx.font = '600 13px -apple-system, Inter, sans-serif';
    const hdr = `LIVE INTERACTION HEATMAP · ${title}`;
    ctx.fillText(hdr, 14, 26);
    const sx = 14 + ctx.measureText(hdr).width + 24;
    ctx.fillStyle = '#D4D4D4'; ctx.font = '400 12px ui-monospace, monospace';
    ctx.fillText(`events=${events.length}  clicks=${clicks.length}  moves=${events.filter(e => e.type === 'move').length}  focus=${events.filter(e => e.type === 'focus').length}`, sx, 26);
    return c.toDataURL('image/png');
  }, { imgUrl: toDataUrl(shotBuf), events, title });
  return fromDataUrl(url);
}

export async function renderCompareDiff(helperPage, aBuf, bBuf, landmarkDiffs, labelA, labelB, title) {
  const res = await runCanvas(helperPage, async ({ aUrl, bUrl, landmarkDiffs, labelA, labelB, title }) => {
    const load = (u) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = u; });
    const [ia, ib] = await Promise.all([load(aUrl), load(bUrl)]);
    const w = Math.min(ia.width, ib.width), h = Math.min(ia.height, ib.height);
    const ca = document.createElement('canvas'); ca.width = w; ca.height = h;
    const cb = document.createElement('canvas'); cb.width = w; cb.height = h;
    const xa = ca.getContext('2d'), xb = cb.getContext('2d');
    xa.drawImage(ia, 0, 0); xb.drawImage(ib, 0, 0);
    const da = xa.getImageData(0, 0, w, h).data;
    const db = xb.getImageData(0, 0, w, h).data;
    const cd = document.createElement('canvas'); cd.width = w; cd.height = h;
    const xd = cd.getContext('2d');
    const dd = xd.createImageData(w, h);
    let changed = 0;
    const total = w * h;
    for (let i = 0; i < total; i++) {
      const o = i * 4;
      const dr = Math.abs(da[o] - db[o]);
      const dg = Math.abs(da[o + 1] - db[o + 1]);
      const dbb = Math.abs(da[o + 2] - db[o + 2]);
      if (dr + dg + dbb > 48) {
        changed++;
        dd.data[o] = 239; dd.data[o + 1] = 68; dd.data[o + 2] = 68; dd.data[o + 3] = 255;
      } else {
        const g = Math.round((db[o] + db[o + 1] + db[o + 2]) / 3 * 0.4 + 140);
        dd.data[o] = g; dd.data[o + 1] = g; dd.data[o + 2] = g; dd.data[o + 3] = 255;
      }
    }
    xd.putImageData(dd, 0, 0);
    // Overlay shifted landmark boxes
    for (const d of landmarkDiffs) {
      if (d.status !== 'shifted') continue;
      xd.strokeStyle = 'rgba(59, 92, 246, 0.85)'; xd.lineWidth = 1.5;
      xd.strokeRect(d.a.x, d.a.y, d.a.w, d.a.h);
      xd.strokeStyle = 'rgba(16, 185, 129, 0.9)'; xd.lineWidth = 1.5;
      xd.strokeRect(d.b.x, d.b.y, d.b.w, d.b.h);
    }

    const pct = +(100 * changed / total).toFixed(2);
    // Side-by-side 3-up (scaled to fit ~2160px wide cleanly)
    const scale = w > 720 ? 0.5 : 1;
    const pw = Math.round(w * scale), ph = Math.round(h * scale);
    const hud = 40, gap = 8;
    const sbs = document.createElement('canvas');
    sbs.width = pw * 3 + gap * 2; sbs.height = ph + hud;
    const sx = sbs.getContext('2d');
    sx.fillStyle = '#111111'; sx.fillRect(0, 0, sbs.width, sbs.height);
    sx.drawImage(ia, 0, hud, pw, ph);
    sx.drawImage(ib, pw + gap, hud, pw, ph);
    sx.drawImage(cd, (pw + gap) * 2, hud, pw, ph);
    sx.fillStyle = '#FAFAFA'; sx.font = '600 13px -apple-system, Inter, sans-serif';
    sx.fillText(`${labelA} · ${title}`, 10, 25);
    sx.fillText(`${labelB} · ${title}`, pw + gap + 10, 25);
    sx.fillText(`Pixel + DOM diff (${pct}% changed)`, (pw + gap) * 2 + 10, 25);
    return { pct, sbsUrl: sbs.toDataURL('image/png') };
  }, { aUrl: toDataUrl(aBuf), bUrl: toDataUrl(bBuf), landmarkDiffs, labelA, labelB, title });
  return { pixelDiffPct: res.pct, sideBySidePng: fromDataUrl(res.sbsUrl) };
}