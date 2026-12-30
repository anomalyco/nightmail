# Nightmail UI Audit Report

Generated: `2026-12-30T21:46:16.022Z` · CLS gate: `<= 0.001` · Viewport: `1440×900` (phone `390×844`) · Backend: real Nightmail API + PostgreSQL 17 (`cls-fixture.mjs`).

## 1. Bundle Size & Performance Scoreboard (Blood-web vs React app/)

| Route | Tier | Blood JS (br11) | Blood WASM (br11) | Blood CSS (br11) | Blood Total (raw / gz / br11) | React Total (raw / gz / br11) | Blood FCP / LCP | React FCP / LCP | Blood Heap | React Heap |
| --- | :-: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Overview | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 1288.3 KB / 372.9 KB / 321.5 KB | 64 / 388 ms | 280 / 416 ms | 2.73 MB | 6.78 MB |
| Overview first-run | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 76 / 256 ms | — | 2.68 MB | — |
| Logs | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 1243.8 KB / 354.4 KB / 304.9 KB | 180 / 340 ms | 344 / 344 ms | 2.93 MB | 7.21 MB |
| Email detail | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 1243.8 KB / 354.4 KB / 304.9 KB | 160 / 232 ms | 184 / 348 ms | 2.69 MB | 10.68 MB |
| Domains | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 1463.1 KB / 417.5 KB / 360.1 KB | 148 / 260 ms | 176 / 448 ms | 2.55 MB | 5.14 MB |
| Domain detail | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 1463.1 KB / 417.5 KB / 360.1 KB | 152 / 292 ms | 192 / 332 ms | 2.93 MB | 5.62 MB |
| API keys | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 1463.1 KB / 417.5 KB / 360.1 KB | 152 / 268 ms | 384 / 384 ms | 2.77 MB | 6 MB |
| SMTP & IMAP | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 1463.1 KB / 417.5 KB / 360.1 KB | 108 / 108 ms | 252 / 316 ms | 2.59 MB | 5.11 MB |
| Mail routing | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 1483.1 KB / 424.7 KB / 364.9 KB | 296 / 416 ms | 164 / 372 ms | 2.52 MB | 6.14 MB |
| Senders | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 1241.6 KB / 350.6 KB / 301.5 KB | 116 / 228 ms | 188 / 308 ms | 2.53 MB | 5.23 MB |
| Audience | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 1243.5 KB / 353.1 KB / 303.6 KB | 288 / 300 ms | 180 / 436 ms | 2.85 MB | 5.85 MB |
| Campaigns | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 2220.2 KB / 636.0 KB / 540.4 KB | 32 / 228 ms | 260 / 260 ms | 2.62 MB | 7.67 MB |
| Settings | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | 1463.1 KB / 417.5 KB / 360.1 KB | 180 / 308 ms | 248 / 248 ms | 2.66 MB | 5.11 MB |
| Billing | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 264 / 264 ms | — | 2.88 MB | — |
| Flows | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 240 / 248 ms | — | 2.72 MB | — |
| Operator | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 232 / 396 ms | — | 2.82 MB | — |
| Glass | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 36 / 484 ms | — | 2.82 MB | — |
| Pricing (T1) | T1 | 517 B | 0 B | 16.5 KB | 96.4 KB / 20.0 KB / **17.0 KB** | — | 44 / 44 ms | — | 1.28 MB | — |
| Docs (T1) | T1 | 517 B | 0 B | 16.5 KB | 96.4 KB / 20.0 KB / **17.0 KB** | 1303.0 KB / 371.0 KB / 319.3 KB | 44 / 44 ms | 148 / 376 ms | 0.82 MB | 8.8 MB |
| Privacy (T0) | T0 | 0 B | 0 B | 16.5 KB | 94.9 KB / 19.3 KB / **16.5 KB** | — | 152 / 152 ms | — | 2.24 MB | — |
| Home (T1) | T1 | 517 B | 0 B | 16.5 KB | 96.4 KB / 20.0 KB / **17.0 KB** | — | 104 / 104 ms | — | 1.28 MB | — |
| Compare (T0) | T0 | 0 B | 0 B | 16.5 KB | 94.9 KB / 19.3 KB / **16.5 KB** | — | 272 / 272 ms | — | 2.22 MB | — |
| Compare Resend (T0) | T0 | 0 B | 0 B | 16.5 KB | 94.9 KB / 19.3 KB / **16.5 KB** | — | 232 / 232 ms | — | 2.72 MB | — |
| Docs MCP (T0) | T0 | 0 B | 0 B | 16.5 KB | 94.9 KB / 19.3 KB / **16.5 KB** | — | 136 / 136 ms | — | 2.46 MB | — |
| Docs sendEmail (T1) | T1 | 517 B | 0 B | 16.5 KB | 96.4 KB / 20.0 KB / **17.0 KB** | — | 144 / 144 ms | — | 1.28 MB | — |
| Flow detail | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 164 / 308 ms | — | 3.01 MB | — |
| Flow review | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 152 / 248 ms | — | 2.92 MB | — |
| Support inbox | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 172 / 316 ms | — | 2.64 MB | — |
| Support detail | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 156 / 220 ms | — | 2.7 MB | — |
| Op workspace | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 196 / 332 ms | — | 2.81 MB | — |
| Op feedback | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 144 / 228 ms | — | 2.63 MB | — |
| Inbound thread | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 244 / 360 ms | — | 2.72 MB | — |
| Rule editor | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 260 / 372 ms | — | 2.62 MB | — |
| New rule | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 264 / 380 ms | — | 2.61 MB | — |
| Campaign edit | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 188 / 240 ms | — | 2.83 MB | — |
| Campaign review | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 36 / 196 ms | — | 2.85 MB | — |
| Template edit | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 164 / 344 ms | — | 2.73 MB | — |
| Contact detail | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 152 / 208 ms | — | 2.74 MB | — |
| List detail | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 152 / 220 ms | — | 2.83 MB | — |
| Segment detail | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 148 / 244 ms | — | 2.73 MB | — |
| Settings sending | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 180 / 256 ms | — | 2.55 MB | — |
| Settings account | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 108 / 108 ms | — | 2.63 MB | — |
| MCP approval | T2 | 11.8 KB | 392.0 KB | 18.8 KB | 1674.5 KB / 578.2 KB / **422.7 KB** | — | 176 / 236 ms | — | 2.7 MB | — |

## 2. In-App Route-Switch Latency

| Target | Blood-web (ms) | Blood CLS | React app/ (ms) | React CLS |
| --- | ---: | ---: | ---: | ---: |
| Logs | 3.6 | 0.00041 | 108.9 | 0.00000 |
| Domains | 3.9 | 0.00043 | 144.6 | 0.00000 |
| API keys | 3.4 | 0.00001 | 126 | 0.00000 |
| SMTP & IMAP | 134.2 | 0.00000 | 8.7 | 0.00000 |
| Overview | 94.1 | 0.00000 | 18 | 0.00000 |

## 3. Layout Shift (CLS) & Hydration

| Route | Hydrated (ms) | Light CLS | Dark CLS | Phone CLS | SSR Mismatches | Errors | Phone Overflow |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | :-: |
| Overview | 61 | 0.00000 | 0.00000 | 0.00000 | 0 | 0 | no |
| Overview first-run | 42.8 | 0.00000 | — | — | 0 | 0 | — |
| Logs | 45.1 | 0.00011 | 0.00011 | 0.00000 | 0 | 0 | no |
| Email detail | 26.3 | 0.00000 | — | 0.00000 | 0 | 0 | no |
| Domains | 29.4 | 0.00001 | 0.00001 | 0.00000 | 0 | 0 | no |
| Domain detail | 23.4 | 0.00000 | — | — | 0 | 0 | — |
| API keys | 32.7 | 0.00000 | 0.00000 | 0.00000 | 0 | 0 | no |
| SMTP & IMAP | 41.4 | 0.00000 | — | 0.00000 | 0 | 0 | no |
| Mail routing | 29.6 | 0.00000 | — | — | 0 | 0 | — |
| Senders | 29.8 | 0.00000 | — | — | 0 | 0 | — |
| Audience | 33.9 | 0.00000 | — | — | 0 | 0 | — |
| Campaigns | 34 | 0.00002 | — | — | 0 | 0 | — |
| Settings | 65.1 | 0.00000 | — | — | 0 | 0 | — |
| Billing | 35.5 | 0.00029 | — | — | 0 | 0 | — |
| Flows | 32 | 0.00000 | — | — | 0 | 0 | — |
| Operator | 30.6 | 0.00000 | — | — | 0 | 0 | — |
| Glass | 44.9 | 0.00006 | — | — | 0 | 0 | — |
| Pricing (T1) | — | 0.00000 | — | — | 0 | 0 | — |
| Docs (T1) | — | 0.00000 | — | — | 0 | 0 | — |
| Privacy (T0) | — | 0.00000 | — | — | 0 | 0 | — |
| Home (T1) | — | 0.00000 | — | — | 0 | 0 | — |
| Compare (T0) | — | 0.00000 | — | — | 0 | 0 | — |
| Compare Resend (T0) | — | 0.00000 | — | — | 0 | 0 | — |
| Docs MCP (T0) | — | 0.00000 | — | — | 0 | 0 | — |
| Docs sendEmail (T1) | — | 0.00000 | — | — | 0 | 0 | — |
| Flow detail | 20.8 | 0.00000 | — | — | 0 | 0 | — |
| Flow review | 19.4 | 0.00000 | — | — | 0 | 0 | — |
| Support inbox | 33.3 | 0.00000 | — | — | 0 | 0 | — |
| Support detail | 20.3 | 0.00000 | — | — | 0 | 0 | — |
| Op workspace | 24.3 | 0.00000 | — | — | 0 | 0 | — |
| Op feedback | 49.1 | 0.00000 | — | — | 0 | 0 | — |
| Inbound thread | 23.1 | 0.00001 | — | — | 0 | 0 | — |
| Rule editor | 21.3 | 0.00000 | — | — | 0 | 0 | — |
| New rule | 28.5 | 0.00000 | — | — | 0 | 0 | — |
| Campaign edit | 29.7 | 0.00000 | — | — | 0 | 0 | — |
| Campaign review | 20.4 | 0.00000 | — | — | 0 | 0 | — |
| Template edit | 21.3 | 0.00000 | — | — | 0 | 0 | — |
| Contact detail | 20.3 | 0.00000 | — | — | 0 | 0 | — |
| List detail | 22.7 | 0.00000 | — | — | 0 | 0 | — |
| Segment detail | 22.7 | 0.00000 | — | — | 0 | 0 | — |
| Settings sending | 36.5 | 0.00000 | — | — | 0 | 0 | — |
| Settings account | 39.9 | 0.00000 | — | — | 0 | 0 | — |
| MCP approval | 26 | 0.00000 | — | — | 0 | 0 | — |

### Out-of-order delayed API CLS (90–350 ms staggered)

| Route | CLS | Gate (<= 0.001) |
| --- | ---: | :-: |
| Overview | 0.00000 | PASS |
| Logs | 0.00011 | PASS |
| Domains | 0.00001 | PASS |
| API keys | 0.00000 | PASS |
| SMTP & IMAP | 0.00000 | PASS |

## 4. Text Density, Button Affordance & Layout Diff

| Route | Words (main) | Coverage % | Peak 80×80 | Controls (main) | Primary CTAs | <44px (eff / vis) | Clusters | Gradients / Shadows | Pixel Diff vs React |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :-: | ---: |
| Overview | 179 (154) | 9.88% | 50% | 39 (21) | 0 | 35 / 35 | 0 | 0 / 0 | 6.85% |
| Overview first-run | 96 (74) | 4.48% | 55.8% | 26 (11) | 0 | 23 / 23 | 0 | 0 / 0 | — |
| Logs | 280 (255) | 14.03% | 70.5% | 51 (33) | 0 | 51 / 51 | 0 | 0 / 0 | 8.61% |
| Email detail | 72 (45) | 4.76% | 71.5% | 25 (6) | 0 | 25 / 25 | 0 | 0 / 0 | 6.11% |
| Domains | 60 (35) | 5.27% | 50% | 25 (7) | 1 | 25 / 25 | 0 | 0 / 0 | 3.64% |
| Domain detail | 119 (92) | 11.11% | 54% | 38 (19) | 0 | 38 / 38 | 0 | 0 / 0 | 7.3% |
| API keys | 190 (164) | 10.07% | 69.8% | 32 (14) | 1 | 32 / 32 | 0 | 0 / 0 | 7.41% |
| SMTP & IMAP | 108 (81) | 6.58% | 70% | 25 (7) | 0 | 25 / 25 | 0 | 0 / 0 | 4.06% |
| Mail routing | 129 (94) | 7.2% | 54% | 49 (22) | 1 | 49 / 49 | 0 | 0 / 0 | 9.62% |
| Senders | 56 (24) | 4.96% | 44% | 28 (4) | 1 | 28 / 28 | 0 | 0 / 0 | 3.43% |
| Audience | 163 (131) | 8.6% | 52% | 59 (35) | 1 | 59 / 59 | 0 | 0 / 0 | 6.88% |
| Campaigns | 77 (45) | 4.55% | 74.3% | 36 (12) | 1 | 36 / 36 | 0 | 0 / 0 | 3.62% |
| Settings | 79 (45) | 5.17% | 35% | 38 (12) | 1 | 37 / 37 | 0 | 0 / 0 | 4.44% |
| Billing | 99 (65) | 6.47% | 50% | 46 (20) | 2 | 46 / 46 | 0 | 0 / 0 | — |
| Flows | 148 (113) | 7.62% | 45% | 42 (15) | 0 | 42 / 42 | 0 | 0 / 0 | — |
| Operator | 90 (58) | 4.62% | 35% | 34 (10) | 0 | 34 / 34 | 0 | 0 / 0 | — |
| Glass | 158 (133) | 8.33% | 70% | 20 (2) | 0 | 20 / 20 | 0 | 0 / 0 | — |
| Pricing (T1) | 115 (110) | 8.2% | 76% | 18 (12) | 0 | 18 / 18 | 0 | 0 / 0 | — |
| Docs (T1) | 202 (197) | 13.79% | 90% | 28 (22) | 1 | 16 / 16 | 0 | 0 / 0 | 7.02% |
| Privacy (T0) | 277 (272) | 16.05% | 85% | 10 (4) | 1 | 10 / 10 | 0 | 0 / 0 | — |
| Home (T1) | 109 (95) | 9.98% | 75% | 21 (8) | 1 | 21 / 21 | 0 | 0 / 0 | — |
| Compare (T0) | 363 (358) | 20.47% | 81% | 21 (15) | 1 | 6 / 6 | 0 | 0 / 0 | — |
| Compare Resend (T0) | 139 (134) | 9.01% | 80% | 8 (2) | 1 | 8 / 8 | 0 | 0 / 0 | — |
| Docs MCP (T0) | 271 (266) | 14.56% | 85% | 10 (4) | 1 | 10 / 10 | 0 | 0 / 0 | — |
| Docs sendEmail (T1) | 1023 (1018) | 32.28% | 100% | 8 (2) | 1 | 8 / 8 | 0 | 0 / 0 | — |
| Flow detail | 118 (83) | 6.58% | 47.8% | 34 (7) | 1 | 34 / 34 | 0 | 0 / 0 | — |
| Flow review | 100 (65) | 6.32% | 66.5% | 29 (2) | 1 | 29 / 29 | 0 | 0 / 0 | — |
| Support inbox | 59 (34) | 3.61% | 53.8% | 23 (5) | 0 | 23 / 23 | 0 | 0 / 0 | — |
| Support detail | 209 (182) | 11.95% | 52.5% | 28 (9) | 2 | 28 / 28 | 0 | 0 / 0 | — |
| Op workspace | 133 (99) | 8.66% | 50% | 39 (14) | 0 | 39 / 39 | 0 | 0 / 0 | — |
| Op feedback | 81 (47) | 5.05% | 35% | 30 (5) | 0 | 30 / 30 | 0 | 0 / 0 | — |
| Inbound thread | 183 (148) | 10.09% | 65% | 35 (8) | 1 | 34 / 34 | 0 | 0 / 0 | — |
| Rule editor | 54 (19) | 3.33% | 35% | 36 (9) | 1 | 35 / 35 | 0 | 0 / 0 | — |
| New rule | 196 (160) | 10.42% | 59.5% | 39 (12) | 1 | 39 / 39 | 0 | 0 / 0 | — |
| Campaign edit | 73 (41) | 4.29% | 45% | 46 (22) | 1 | 45 / 45 | 0 | 0 / 0 | — |
| Campaign review | 114 (82) | 7.26% | 80% | 34 (10) | 1 | 34 / 34 | 0 | 0 / 0 | — |
| Template edit | 51 (19) | 3.35% | 32.5% | 38 (14) | 1 | 37 / 37 | 0 | 0 / 0 | — |
| Contact detail | 83 (51) | 5.75% | 60% | 42 (18) | 0 | 42 / 42 | 0 | 0 / 0 | — |
| List detail | 95 (63) | 5.8% | 40% | 49 (25) | 0 | 49 / 49 | 0 | 0 / 0 | — |
| Segment detail | 55 (23) | 3.08% | 32.5% | 34 (10) | 1 | 34 / 34 | 0 | 0 / 0 | — |
| Settings sending | 63 (29) | 4.2% | 37.5% | 34 (8) | 0 | 34 / 34 | 0 | 0 / 0 | — |
| Settings account | 86 (52) | 5.22% | 36.3% | 42 (16) | 0 | 42 / 42 | 0 | 0 / 0 | — |
| MCP approval | 59 (24) | 4.01% | 35% | 36 (10) | 0 | 36 / 36 | 0 | 0 / 0 | — |

## 5. Interactive E2E Checks (real API)

Live interaction heatmap recorded **96** pointer/focus/click events (`heatmap-live-overview.png`).

- [x] **Overview range switch (7d / 30d)** — 7d=2,367, 30d=10,338
- [x] **Overview activity chart is real SVGSVGElement**
- [x] **Sender score breakdown modal**
- [x] **Command menu (⌘K) opens**
- [x] **PrivateAddress masking (Shift+P) removes address from DOM**
- [x] **Theme toggle sets data-theme="dark" via Tap.DocAttr** — data-theme=dark
- [x] **Email detail renders sandboxed iframe (sandbox="")**
- [x] **Email detail Text tab shows real body**
- [x] **API key create returns copy-once secret** — nm_d8382…
- [x] **Created API key appears in table**
- [x] **Revoked API key disappears from active table**
- [x] **Tier 1 /pricing tab switches to $199 (0 WASM)**
- [x] **Tier 1 /docs tab switches to TypeScript (0 WASM)**
- [x] **Connect /connect loads device code**
- [x] **Flow detail renders SVG FlowGraph DAG**
- [x] **Flow Validate calls POST /v1/flows/validate**
- [x] **Support detail loads timeline & note composer** — cards=9
- [x] **Operator workspace updates topicLimit (150)**
- [x] **Billing Ledger tab renders**
- [x] **Campaign block toolbar inserts <h2>**
- [x] **Rule editor Check calls POST /v1/rules/check**
- [x] **Docs /docs/api/sendEmail resolves $ref body fields (0 WASM)**
- [x] **Compare /compare/resend is Tier 0 (0 scripts) with sourced prices**
- [x] **Home / is Tier 1 (0 WASM islands)** — scripts=1
- [x] **Zero uncaught pageerrors during E2E**
- [x] **Onboarding step 1 renders cardless with Skip** — h1="Send your first email"
- [x] **Onboarding step 2 (Connect your agent)** — h1="Connect your agent"
