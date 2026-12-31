# Nightmail UI Audit Harness

Zero-extra-dependency Playwright + Canvas-in-Chromium CLI that audits **Blood-web** (`blood/apps/web/dist`) against **React** (`app/dist`) — or any two Blood-web builds — against a real throwaway Nightmail API + PostgreSQL 17 instance (`app/scripts/cls-fixture.mjs`).

## What it produces

1. **Layout & visual diff** (`compare-<route>.png`): 3-up side-by-side (`Baseline | Candidate | Pixel + DOM landmark bbox diff`).
2. **CLS gate**: `PerformanceObserver('layout-shift')` on cold load (light, dark, `390×844` phone), staggered out-of-order `/v1/*` responses (90–350 ms), and in-app navigation (default gate `<= 0.001`).
3. **Text density** (`density-<route>.png`): word/char/line counts, exact union coverage %, 80×80 grid hotspot cells, heading highlights, and HUD summary.
4. **Button & interaction heatmaps**:
   - **Static affordance** (`heatmap-buttons-<route>.png`): Gaussian prominence field (primary / secondary / muted), `<44×44 px` hit-area flags (respecting `::before` hit-area expansion), crowded clusters, and competing primary CTA alerts.
   - **Live interaction** (`heatmap-live-overview.png`): Gaussian KDE of real `pointermove`, `focusin`, and `click` events with numbered click pins and pointer trail. Pass `--events clicks.json` to ingest exported analytics events (`[{ "type": "click"|"move"|"hover"|"focus", "x": 420, "y": 180, "weight": 1 }]`).
5. **Performance & bundle-size scoreboard** (`REPORT.md` + `out/report.json`): raw, gzip-9, and brotli-11 JS/WASM/CSS bytes per route, TTFB/FCP/LCP/DCL/hydration time, in-app route-switch latency, JS heap MB, and DOM node count.
6. **Real-API E2E checks**: hydration mismatch detection, range switching, `SVGSVGElement` chart check, Sender score & `⌘K` dialogs, `Shift+P` `PrivateAddress` DOM-removal check, `Tap.DocAttr` theme toggle, sandboxed email `<iframe>`, API key create/revoke CRUD, Tier 1 tabs, `/connect`, and onboarding.

## Usage

```sh
LC_ALL=en_US.UTF-8 node blood/tools/ui-audit/audit.mjs \
  --repo . \
  --blood-dist blood/apps/web/dist \
  --react-dist app/dist \
  --out blood/tools/ui-audit/out \
  --report blood/tools/ui-audit/REPORT.md
```

Compare two Blood-web builds:

```sh
LC_ALL=en_US.UTF-8 node blood/tools/ui-audit/audit.mjs \
  --baseline-dist /path/to/prev-dist --label-a "Blood prev" \
  --blood-dist blood/apps/web/dist --label-b "Blood next"
```

Filter to specific routes: `--only 'overview|logs'`. Run Blood-only: `--mode blood`.