# Nightmail UI Audit Report

Generated: `2026-12-30T19:23:24.157Z` · CLS gate: `<= 0.001` · Viewport: `1440×900` (phone `390×844`) · Backend: real Nightmail API + PostgreSQL 17 (`cls-fixture.mjs`).

## 1. Bundle Size & Performance Scoreboard (Blood-web vs React app/)

| Route | Tier | Blood JS (br11) | Blood WASM (br11) | Blood CSS (br11) | Blood Total (raw / gz / br11) | React Total (raw / gz / br11) | Blood FCP / LCP | React FCP / LCP | Blood Heap | React Heap |
| --- | :-: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Overview | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.8 KB / 313.6 KB / **240.3 KB** | 1288.3 KB / 372.9 KB / 321.6 KB | 164 / 304 ms | 344 / 344 ms | 2.81 MB | 6.48 MB |
| Overview first-run | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.8 KB / 313.6 KB / **240.3 KB** | — | 284 / 284 ms | — | 2.59 MB | — |
| Logs | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | 1243.8 KB / 354.4 KB / 305.0 KB | 192 / 212 ms | 640 / 652 ms | 2.97 MB | 7.44 MB |
| Email detail | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | 1243.8 KB / 354.4 KB / 305.0 KB | 696 / 968 ms | 348 / 700 ms | 2.84 MB | 10.4 MB |
| Domains | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | 1463.1 KB / 417.5 KB / 360.2 KB | 124 / 156 ms | 364 / 364 ms | 2.66 MB | 5.14 MB |
| Domain detail | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | 1463.1 KB / 417.5 KB / 360.2 KB | 172 / 172 ms | 248 / 436 ms | 2.68 MB | 5.69 MB |
| API keys | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | 1463.1 KB / 417.5 KB / 360.2 KB | 40 / 104 ms | 316 / 316 ms | 2.69 MB | 6 MB |
| SMTP & IMAP | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | 1463.1 KB / 417.5 KB / 360.2 KB | 140 / 140 ms | 380 / 524 ms | 2.61 MB | 5.56 MB |
| Mail routing | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | 1483.1 KB / 424.7 KB / 365.0 KB | 48 / 164 ms | 228 / 380 ms | 2.87 MB | 6.1 MB |
| Senders | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | 1241.6 KB / 350.6 KB / 301.6 KB | 44 / 180 ms | 240 / 240 ms | 2.64 MB | 5.27 MB |
| Audience | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | 1243.5 KB / 353.1 KB / 303.7 KB | 88 / 100 ms | 372 / 372 ms | 2.84 MB | 5.89 MB |
| Campaigns | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | 2220.2 KB / 636.0 KB / 540.5 KB | 120 / 128 ms | 232 / 356 ms | 2.66 MB | 7.43 MB |
| Settings | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | 1463.1 KB / 417.5 KB / 360.2 KB | 112 / 276 ms | 440 / 440 ms | 2.85 MB | 5.31 MB |
| Billing | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | — | 156 / 156 ms | — | 2.84 MB | — |
| Flows | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | — | 168 / 168 ms | — | 2.53 MB | — |
| Operator | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | — | 204 / 248 ms | — | 2.74 MB | — |
| Glass | T2 | 11.8 KB | 210.2 KB | 18.3 KB | 897.6 KB / 313.4 KB / **240.3 KB** | — | 44 / 44 ms | — | 2.63 MB | — |
| Pricing (T1) | T1 | 517 B | 0 B | 16.0 KB | 93.3 KB / 19.4 KB / **16.5 KB** | 18.3 KB / 6.7 KB / 5.8 KB | 148 / 148 ms | 64 / 64 ms | 1.28 MB | 1.37 MB |
| Docs (T1) | T1 | 517 B | 0 B | 16.0 KB | 93.3 KB / 19.4 KB / **16.5 KB** | 1369.6 KB / 385.4 KB / 332.0 KB | 164 / 164 ms | 260 / 608 ms | 0.89 MB | 9.13 MB |
| Privacy (T0) | T0 | 0 B | 0 B | 16.0 KB | 91.9 KB / 18.8 KB / **16.0 KB** | 18.3 KB / 6.7 KB / 5.8 KB | 200 / 200 ms | 48 / 48 ms | 2.21 MB | 0.87 MB |

## 2. In-App Route-Switch Latency

| Target | Blood-web (ms) | Blood CLS | React app/ (ms) | React CLS |
| --- | ---: | ---: | ---: | ---: |
| Logs | 10.3 | 0.00049 | 105.6 | 0.00000 |
| Domains | 9.7 | 0.00043 | 14.9 | 0.00000 |
| API keys | 128.1 | 0.00001 | 12.7 | 0.00000 |
| SMTP & IMAP | 121.3 | 0.00000 | 101.9 | 0.00000 |
| Overview | 49.3 | 0.00000 | 50.8 | 0.00000 |

## 3. Layout Shift (CLS) & Hydration

| Route | Hydrated (ms) | Light CLS | Dark CLS | Phone CLS | SSR Mismatches | Errors | Phone Overflow |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | :-: |
| Overview | 60.1 | 0.00000 | 0.00000 | 0.00000 | 0 | 0 | no |
| Overview first-run | 28.5 | 0.00000 | — | — | 0 | 0 | — |
| Logs | 114.7 | 0.00008 | 0.00008 | 0.00000 | 0 | 0 | no |
| Email detail | 320.9 | 0.00000 | — | 0.00000 | 0 | 0 | no |
| Domains | 41.5 | 0.00001 | 0.00001 | 0.00000 | 0 | 0 | no |
| Domain detail | 23.2 | 0.00000 | — | — | 0 | 0 | — |
| API keys | 46.3 | 0.00000 | 0.00000 | 0.00000 | 0 | 0 | no |
| SMTP & IMAP | 35.3 | 0.00000 | — | 0.00000 | 0 | 0 | no |
| Mail routing | 56.4 | 0.00000 | — | — | 0 | 0 | — |
| Senders | 35.6 | 0.00000 | — | — | 0 | 0 | — |
| Audience | 62.4 | 0.00000 | — | — | 0 | 0 | — |
| Campaigns | 36.8 | 0.00002 | — | — | 0 | 0 | — |
| Settings | 115.7 | 0.00000 | — | — | 0 | 0 | — |
| Billing | 99.4 | 0.00007 | — | — | 0 | 0 | — |
| Flows | 32.3 | 0.00000 | — | — | 0 | 0 | — |
| Operator | 61.5 | 0.00000 | — | — | 0 | 0 | — |
| Glass | 37 | 0.00005 | — | — | 0 | 0 | — |
| Pricing (T1) | — | 0.00000 | — | — | 0 | 0 | — |
| Docs (T1) | — | 0.00000 | — | — | 0 | 0 | — |
| Privacy (T0) | — | 0.00000 | — | — | 0 | 0 | — |

### Out-of-order delayed API CLS (90–350 ms staggered)

| Route | CLS | Gate (<= 0.001) |
| --- | ---: | :-: |
| Overview | 0.00000 | PASS |
| Logs | 0.00008 | PASS |
| Domains | 0.00001 | PASS |
| API keys | 0.00000 | PASS |
| SMTP & IMAP | 0.00000 | PASS |

## 4. Text Density, Button Affordance & Layout Diff

| Route | Words (main) | Coverage % | Peak 80×80 | Controls (main) | Primary CTAs | <44px (eff / vis) | Clusters | Gradients / Shadows | Pixel Diff vs React |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :-: | ---: |
| Overview | 162 (137) | 9.17% | 50% | 39 (21) | 0 | 35 / 35 | 0 | 0 / 0 | 6.83% |
| Overview first-run | 105 (83) | 5.21% | 56.5% | 30 (15) | 0 | 23 / 23 | 0 | 0 / 0 | — |
| Logs | 240 (215) | 14.07% | 50% | 50 (32) | 0 | 50 / 50 | 0 | 0 / 0 | 8.5% |
| Email detail | 64 (37) | 4.7% | 79% | 25 (6) | 0 | 25 / 25 | 0 | 0 / 0 | 6.1% |
| Domains | 52 (27) | 4.18% | 50% | 25 (7) | 1 | 25 / 25 | 0 | 0 / 0 | 3.42% |
| Domain detail | 104 (77) | 10.32% | 50% | 38 (19) | 1 | 38 / 38 | 0 | 0 / 0 | 6.97% |
| API keys | 175 (149) | 9.75% | 65.8% | 32 (14) | 1 | 32 / 32 | 0 | 0 / 0 | 7.33% |
| SMTP & IMAP | 108 (81) | 6.58% | 70% | 25 (7) | 0 | 25 / 25 | 0 | 0 / 0 | 4.06% |
| Mail routing | 101 (68) | 6.84% | 54% | 45 (20) | 1 | 45 / 45 | 0 | 0 / 0 | 9.49% |
| Senders | 62 (30) | 5.38% | 36.5% | 28 (4) | 1 | 28 / 28 | 0 | 0 / 0 | 3.64% |
| Audience | 126 (94) | 8.47% | 52% | 56 (32) | 1 | 56 / 56 | 0 | 0 / 0 | 6.73% |
| Campaigns | 77 (45) | 4.55% | 74.3% | 36 (12) | 1 | 36 / 36 | 0 | 0 / 0 | 3.62% |
| Settings | 61 (28) | 3.99% | 47.5% | 34 (9) | 1 | 33 / 33 | 0 | 0 / 0 | 4.08% |
| Billing | 79 (46) | 5.27% | 50% | 31 (6) | 0 | 31 / 31 | 0 | 0 / 0 | — |
| Flows | 146 (113) | 7.51% | 38.8% | 25 (0) | 0 | 25 / 25 | 0 | 0 / 0 | — |
| Operator | 81 (53) | 4.69% | 35% | 22 (2) | 0 | 22 / 22 | 0 | 0 / 0 | — |
| Glass | 61 (36) | 3.45% | 42.5% | 18 (0) | 0 | 18 / 18 | 0 | 0 / 0 | — |
| Pricing (T1) | 87 (77) | 6.73% | 76% | 15 (6) | 1 | 15 / 15 | 0 | 0 / 0 | 99.08% |
| Docs (T1) | 127 (123) | 10.81% | 90% | 15 (10) | 1 | 15 / 15 | 0 | 0 / 0 | 6.1% |
| Privacy (T0) | 272 (268) | 16.57% | 85% | 6 (1) | 1 | 6 / 6 | 0 | 0 / 0 | 10.5% |

## 5. Interactive E2E Checks (real API)

Live interaction heatmap recorded **95** pointer/focus/click events (`heatmap-live-overview.png`).

- [x] **Overview range switch (7d / 30d)** — 7d=2,373, 30d=10,348
- [x] **Overview activity chart is real SVGSVGElement**
- [x] **Sender score breakdown modal**
- [x] **Command menu (⌘K) opens**
- [x] **PrivateAddress masking (Shift+P) removes address from DOM**
- [x] **Theme toggle sets data-theme="dark" via Tap.DocAttr** — data-theme=dark
- [x] **Email detail renders sandboxed iframe (sandbox="")**
- [x] **Email detail Text tab shows real body**
- [x] **API key create returns copy-once secret** — nm_dcad7…
- [x] **Created API key appears in table**
- [x] **Revoked API key disappears from active table**
- [x] **Tier 1 /pricing tab switches to $199 (0 WASM)**
- [x] **Tier 1 /docs tab switches to TypeScript (0 WASM)**
- [x] **Connect /connect loads device code**
- [x] **Zero uncaught pageerrors during E2E**
- [x] **Onboarding step 1 renders cardless with Skip** — h1="Send your first email"
- [x] **Onboarding step 2 (Connect your agent)** — h1="Connect your agent"

## 6. Build Times & Output Size

| Step | Blood-web | React `app/` |
| --- | ---: | ---: |
| Type/borrow check | 0.99 s (`blood check`) | included in `tsc -b` |
| Cold full build | 26.9 s WASM + 23.7 s SSG bin + 0.42 s SSG run | 32.8 s (`bun run build`, 26.6 s JS plugins) |
| Incremental release build | 11.0 s WASM + 2.5 s `wasm-opt -Oz` + 6.9 s SSG bin + 0.14 s SSG run | — |
| Dev WASM build (`--dev`) | 6.2 s | — |
| Total `dist/` size | **3.2 MB** (33 HTML pages) | 47 MB |

*Notes:*
- `Overview` and `Overview first-run` rows reflect the follow-up `--only '^Overview'` pass (`2026-12-30T19:25:58.819Z`) after adding the matching `.ov-chart-y` skeleton column and waiting on `me_st` in the Overview rail (all 20/20 routes and 5/5 out-of-order CLS checks pass `<= 0.001`).
- React's `Pricing` and `Privacy` external-asset totals exclude CSS inlined into their build-time painted HTML; React's `Pricing` page still ships 4 `<script>` tags, whereas Blood-web's `/legal/*` ships **0** `<script>` tags and `/pricing` & `/docs` ship only `blood-tap` (517 B br-11, 0 B WASM).
- Desktop `<44px` counts reflect the OpenCode Console's 28px desktop control height; on touch devices (`@media (pointer: coarse)`), `.ui-btn`, `.topbar-btn`, `.topbar__toggle`, and `.ui-tab` expand their hit area to 44×44 px via `::before`.
