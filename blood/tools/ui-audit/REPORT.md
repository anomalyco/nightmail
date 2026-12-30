# Nightmail UI Audit Report

Generated: `2026-12-30T20:01:15.632Z` · CLS gate: `<= 0.001` · Viewport: `1440×900` (phone `390×844`) · Backend: real Nightmail API + PostgreSQL 17 (`cls-fixture.mjs`).

## 1. Bundle Size & Performance Scoreboard (Blood-web vs React app/)

| Route | Tier | Blood JS (br11) | Blood WASM (br11) | Blood CSS (br11) | Blood Total (raw / gz / br11) | React Total (raw / gz / br11) | Blood FCP / LCP | React FCP / LCP | Blood Heap | React Heap |
| --- | :-: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Overview | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 1288.3 KB / 372.8 KB / 321.7 KB | 140 / 400 ms | 340 / 340 ms | 2.67 MB | 6.5 MB |
| Overview first-run | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 132 / 148 ms | — | 2.53 MB | — |
| Logs | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 1243.8 KB / 354.3 KB / 305.1 KB | 300 / 300 ms | 288 / 472 ms | 2.63 MB | 7.79 MB |
| Email detail | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 1243.8 KB / 354.3 KB / 305.1 KB | 60 / 60 ms | 224 / 472 ms | 2.67 MB | 10.39 MB |
| Domains | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 1463.1 KB / 417.5 KB / 360.2 KB | 28 / 128 ms | 300 / 300 ms | 2.7 MB | 5.29 MB |
| Domain detail | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 1463.1 KB / 417.5 KB / 360.2 KB | 136 / 136 ms | 300 / 300 ms | 2.71 MB | 5.69 MB |
| API keys | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 1463.1 KB / 417.5 KB / 360.2 KB | 152 / 272 ms | 236 / 236 ms | 2.73 MB | 6.02 MB |
| SMTP & IMAP | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 1463.1 KB / 417.5 KB / 360.2 KB | 32 / 32 ms | 172 / 312 ms | 2.65 MB | 5.11 MB |
| Mail routing | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 1483.1 KB / 424.6 KB / 365.0 KB | 28 / 152 ms | 316 / 316 ms | 2.7 MB | 6.14 MB |
| Senders | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 1241.6 KB / 350.6 KB / 301.7 KB | 152 / 212 ms | 284 / 448 ms | 2.68 MB | 5.25 MB |
| Audience | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 1243.5 KB / 353.1 KB / 303.8 KB | 192 / 328 ms | 236 / 236 ms | 2.87 MB | 5.89 MB |
| Campaigns | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 2220.2 KB / 636.0 KB / 540.6 KB | 156 / 280 ms | 228 / 312 ms | 2.6 MB | 7.44 MB |
| Settings | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | 1463.1 KB / 417.5 KB / 360.2 KB | 116 / 196 ms | 296 / 296 ms | 2.59 MB | 5.11 MB |
| Billing | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 132 / 132 ms | — | 2.71 MB | — |
| Flows | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 148 / 148 ms | — | 2.57 MB | — |
| Operator | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 48 / 264 ms | — | 2.81 MB | — |
| Glass | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 148 / 256 ms | — | 2.68 MB | — |
| Pricing (T1) | T1 | 517 B | 0 B | 16.1 KB | 93.5 KB / 19.5 KB / **16.6 KB** | — | 28 / 28 ms | — | 1.28 MB | — |
| Docs (T1) | T1 | 517 B | 0 B | 16.1 KB | 93.5 KB / 19.5 KB / **16.6 KB** | 1303.0 KB / 371.0 KB / 319.5 KB | 140 / 140 ms | 220 / 352 ms | 0.82 MB | 8.82 MB |
| Privacy (T0) | T0 | 0 B | 0 B | 16.1 KB | 92.1 KB / 18.8 KB / **16.1 KB** | — | 220 / 220 ms | — | 2.24 MB | — |
| Home (T1) | T1 | 517 B | 0 B | 16.1 KB | 93.5 KB / 19.5 KB / **16.6 KB** | — | 28 / 28 ms | — | 1.28 MB | — |
| Compare (T0) | T0 | 0 B | 0 B | 16.1 KB | 92.1 KB / 18.8 KB / **16.1 KB** | — | 132 / 132 ms | — | 2.23 MB | — |
| Compare Resend (T0) | T0 | 0 B | 0 B | 16.1 KB | 92.1 KB / 18.8 KB / **16.1 KB** | — | 180 / 180 ms | — | 2.72 MB | — |
| Docs MCP (T0) | T0 | 0 B | 0 B | 16.1 KB | 92.1 KB / 18.8 KB / **16.1 KB** | — | 152 / 152 ms | — | 2.48 MB | — |
| Docs sendEmail (T1) | T1 | 517 B | 0 B | 16.1 KB | 93.5 KB / 19.5 KB / **16.6 KB** | — | 156 / 156 ms | — | 1.27 MB | — |
| Flow detail | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 172 / 172 ms | — | 2.71 MB | — |
| Flow review | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 272 / 272 ms | — | 2.54 MB | — |
| Support inbox | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 120 / 256 ms | — | 2.71 MB | — |
| Support detail | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 292 / 292 ms | — | 2.66 MB | — |
| Op workspace | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 156 / 156 ms | — | 2.69 MB | — |
| Op feedback | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 148 / 220 ms | — | 2.61 MB | — |
| Inbound thread | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 140 / 140 ms | — | 2.66 MB | — |
| Rule editor | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 272 / 272 ms | — | 2.57 MB | — |
| New rule | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 152 / 176 ms | — | 2.56 MB | — |
| Campaign edit | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 152 / 152 ms | — | 2.79 MB | — |
| Campaign review | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 72 / 72 ms | — | 2.79 MB | — |
| Template edit | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 308 / 308 ms | — | 2.68 MB | — |
| Contact detail | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 144 / 144 ms | — | 2.69 MB | — |
| List detail | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 288 / 288 ms | — | 2.67 MB | — |
| Segment detail | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 52 / 148 ms | — | 2.61 MB | — |
| Settings sending | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 148 / 232 ms | — | 2.67 MB | — |
| Settings account | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 156 / 156 ms | — | 2.58 MB | — |
| MCP approval | T2 | 11.8 KB | 287.8 KB | 18.3 KB | 1233.3 KB / 424.2 KB / **317.9 KB** | — | 272 / 332 ms | — | 2.86 MB | — |

## 2. In-App Route-Switch Latency

| Target | Blood-web (ms) | Blood CLS | React app/ (ms) | React CLS |
| --- | ---: | ---: | ---: | ---: |
| Logs | 2.6 | 0.00049 | 114.3 | 0.00000 |
| Domains | 3.1 | 0.00043 | 65.1 | 0.00000 |
| API keys | 23.3 | 0.00001 | 44.3 | 0.00000 |
| SMTP & IMAP | 135 | 0.00000 | 33.6 | 0.00000 |
| Overview | 87.4 | 0.00000 | 116.5 | 0.00000 |

## 3. Layout Shift (CLS) & Hydration

| Route | Hydrated (ms) | Light CLS | Dark CLS | Phone CLS | SSR Mismatches | Errors | Phone Overflow |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | :-: |
| Overview | 60.4 | 0.00000 | 0.00000 | 0.00000 | 0 | 0 | no |
| Overview first-run | 38 | 0.00000 | — | — | 0 | 0 | — |
| Logs | 32.9 | 0.00000 | 0.00008 | 0.00000 | 0 | 0 | no |
| Email detail | 21.1 | 0.00000 | — | 0.00000 | 0 | 0 | no |
| Domains | 30.1 | 0.00001 | 0.00001 | 0.00000 | 0 | 0 | no |
| Domain detail | 25 | 0.00000 | — | — | 0 | 0 | — |
| API keys | 33.8 | 0.00000 | 0.00000 | 0.00000 | 0 | 0 | no |
| SMTP & IMAP | 33.9 | 0.00000 | — | 0.00000 | 0 | 0 | no |
| Mail routing | 33.3 | 0.00000 | — | — | 0 | 0 | — |
| Senders | 35.3 | 0.00000 | — | — | 0 | 0 | — |
| Audience | 42.9 | 0.00000 | — | — | 0 | 0 | — |
| Campaigns | 30.4 | 0.00002 | — | — | 0 | 0 | — |
| Settings | 38 | 0.00000 | — | — | 0 | 0 | — |
| Billing | 37.3 | 0.00029 | — | — | 0 | 0 | — |
| Flows | 30.8 | 0.00000 | — | — | 0 | 0 | — |
| Operator | 36 | 0.00000 | — | — | 0 | 0 | — |
| Glass | 31.9 | 0.00005 | — | — | 0 | 0 | — |
| Pricing (T1) | — | 0.00000 | — | — | 0 | 0 | — |
| Docs (T1) | — | 0.00000 | — | — | 0 | 0 | — |
| Privacy (T0) | — | 0.00000 | — | — | 0 | 0 | — |
| Home (T1) | — | 0.00000 | — | — | 0 | 0 | — |
| Compare (T0) | — | 0.00000 | — | — | 0 | 0 | — |
| Compare Resend (T0) | — | 0.00000 | — | — | 0 | 0 | — |
| Docs MCP (T0) | — | 0.00000 | — | — | 0 | 0 | — |
| Docs sendEmail (T1) | — | 0.00000 | — | — | 0 | 0 | — |
| Flow detail | 20.2 | 0.00000 | — | — | 0 | 0 | — |
| Flow review | 20 | 0.00000 | — | — | 0 | 0 | — |
| Support inbox | 33.4 | 0.00000 | — | — | 0 | 0 | — |
| Support detail | 24.6 | 0.00000 | — | — | 0 | 0 | — |
| Op workspace | 20.3 | 0.00000 | — | — | 0 | 0 | — |
| Op feedback | 31.7 | 0.00000 | — | — | 0 | 0 | — |
| Inbound thread | 29 | 0.00000 | — | — | 0 | 0 | — |
| Rule editor | 21.1 | 0.00000 | — | — | 0 | 0 | — |
| New rule | 32.5 | 0.00000 | — | — | 0 | 0 | — |
| Campaign edit | 21.9 | 0.00000 | — | — | 0 | 0 | — |
| Campaign review | 21.8 | 0.00000 | — | — | 0 | 0 | — |
| Template edit | 18.8 | 0.00000 | — | — | 0 | 0 | — |
| Contact detail | 20.3 | 0.00000 | — | — | 0 | 0 | — |
| List detail | 20.1 | 0.00000 | — | — | 0 | 0 | — |
| Segment detail | 29.6 | 0.00025 | — | — | 0 | 0 | — |
| Settings sending | 29.3 | 0.00000 | — | — | 0 | 0 | — |
| Settings account | 30.3 | 0.00000 | — | — | 0 | 0 | — |
| MCP approval | 24.6 | 0.00000 | — | — | 0 | 0 | — |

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
| Overview | 164 (139) | 9.81% | 50% | 39 (21) | 0 | 35 / 35 | 0 | 0 / 0 | 6.98% |
| Overview first-run | 113 (91) | 5.43% | 56.5% | 30 (15) | 0 | 23 / 23 | 0 | 0 / 0 | — |
| Logs | 240 (215) | 14.07% | 50% | 50 (32) | 0 | 50 / 50 | 0 | 0 / 0 | 8.51% |
| Email detail | 64 (37) | 4.87% | 50% | 25 (6) | 0 | 25 / 25 | 0 | 0 / 0 | 6.12% |
| Domains | 52 (27) | 4.18% | 50% | 25 (7) | 1 | 25 / 25 | 0 | 0 / 0 | 3.42% |
| Domain detail | 104 (77) | 10.32% | 50% | 38 (19) | 1 | 38 / 38 | 0 | 0 / 0 | 6.97% |
| API keys | 175 (149) | 9.75% | 75% | 32 (14) | 1 | 32 / 32 | 0 | 0 / 0 | 7.31% |
| SMTP & IMAP | 108 (81) | 6.58% | 70% | 25 (7) | 0 | 25 / 25 | 0 | 0 / 0 | 4.06% |
| Mail routing | 106 (71) | 7.12% | 57% | 49 (22) | 1 | 49 / 49 | 0 | 0 / 0 | 9.6% |
| Senders | 62 (30) | 5.38% | 36.5% | 28 (4) | 1 | 28 / 28 | 0 | 0 / 0 | 3.64% |
| Audience | 126 (94) | 8.47% | 52% | 56 (32) | 1 | 56 / 56 | 0 | 0 / 0 | 6.73% |
| Campaigns | 77 (45) | 4.55% | 74.3% | 36 (12) | 1 | 36 / 36 | 0 | 0 / 0 | 3.62% |
| Settings | 79 (45) | 5.23% | 47.5% | 38 (12) | 1 | 37 / 37 | 0 | 0 / 0 | 4.54% |
| Billing | 99 (65) | 6.55% | 50% | 46 (20) | 2 | 46 / 46 | 0 | 0 / 0 | — |
| Flows | 148 (113) | 7.66% | 46.3% | 42 (15) | 0 | 42 / 42 | 0 | 0 / 0 | — |
| Operator | 90 (58) | 4.62% | 35% | 34 (10) | 0 | 34 / 34 | 0 | 0 / 0 | — |
| Glass | 158 (133) | 8.26% | 70% | 20 (2) | 0 | 20 / 20 | 0 | 0 / 0 | — |
| Pricing (T1) | 115 (110) | 8.2% | 76% | 18 (12) | 0 | 18 / 18 | 0 | 0 / 0 | — |
| Docs (T1) | 202 (197) | 13.79% | 90% | 28 (22) | 1 | 16 / 16 | 0 | 0 / 0 | 7.02% |
| Privacy (T0) | 277 (272) | 16.05% | 85% | 10 (4) | 1 | 10 / 10 | 0 | 0 / 0 | — |
| Home (T1) | 109 (95) | 9.98% | 75% | 21 (8) | 1 | 21 / 21 | 0 | 0 / 0 | — |
| Compare (T0) | 363 (358) | 20.47% | 81% | 21 (15) | 1 | 6 / 6 | 0 | 0 / 0 | — |
| Compare Resend (T0) | 139 (134) | 9.01% | 80% | 8 (2) | 1 | 8 / 8 | 0 | 0 / 0 | — |
| Docs MCP (T0) | 271 (266) | 14.56% | 85% | 10 (4) | 1 | 10 / 10 | 0 | 0 / 0 | — |
| Docs sendEmail (T1) | 1023 (1018) | 32.28% | 100% | 8 (2) | 1 | 8 / 8 | 0 | 0 / 0 | — |
| Flow detail | 111 (76) | 6.89% | 56% | 34 (7) | 1 | 34 / 34 | 0 | 0 / 0 | — |
| Flow review | 97 (62) | 6.02% | 66.5% | 32 (5) | 1 | 32 / 32 | 0 | 0 / 0 | — |
| Support inbox | 111 (86) | 8.09% | 75% | 31 (13) | 0 | 31 / 31 | 0 | 0 / 0 | — |
| Support detail | 205 (178) | 12.07% | 52.5% | 29 (10) | 2 | 29 / 29 | 0 | 0 / 0 | — |
| Op workspace | 149 (115) | 8.79% | 55% | 38 (13) | 0 | 38 / 38 | 0 | 0 / 0 | — |
| Op feedback | 81 (47) | 5.06% | 35% | 30 (5) | 0 | 30 / 30 | 0 | 0 / 0 | — |
| Inbound thread | 170 (135) | 10.04% | 65% | 35 (8) | 1 | 34 / 34 | 0 | 0 / 0 | — |
| Rule editor | 50 (15) | 2.97% | 35% | 35 (8) | 1 | 34 / 34 | 0 | 0 / 0 | — |
| New rule | 196 (160) | 10.42% | 59.5% | 39 (12) | 1 | 39 / 39 | 0 | 0 / 0 | — |
| Campaign edit | 66 (34) | 3.88% | 32.5% | 44 (20) | 1 | 43 / 43 | 0 | 0 / 0 | — |
| Campaign review | 73 (41) | 5.1% | 48.3% | 34 (10) | 1 | 34 / 34 | 0 | 0 / 0 | — |
| Template edit | 45 (13) | 2.78% | 32.5% | 34 (10) | 1 | 33 / 33 | 0 | 0 / 0 | — |
| Contact detail | 71 (39) | 4.64% | 48.8% | 36 (12) | 0 | 36 / 36 | 0 | 0 / 0 | — |
| List detail | 56 (24) | 4.23% | 40% | 32 (8) | 0 | 32 / 32 | 0 | 0 / 0 | — |
| Segment detail | 44 (12) | 2.78% | 32.5% | 31 (7) | 1 | 31 / 31 | 0 | 0 / 0 | — |
| Settings sending | 63 (29) | 4.27% | 46% | 34 (8) | 0 | 34 / 34 | 0 | 0 / 0 | — |
| Settings account | 83 (49) | 5.26% | 46% | 42 (16) | 0 | 42 / 42 | 0 | 0 / 0 | — |
| MCP approval | 49 (14) | 3.58% | 50% | 29 (3) | 0 | 29 / 29 | 0 | 0 / 0 | — |

## 5. Interactive E2E Checks (real API)

Live interaction heatmap recorded **81** pointer/focus/click events (`heatmap-live-overview.png`).

- [x] **Overview range switch (7d / 30d)** — 7d=2,405, 30d=10,375
- [x] **Overview activity chart is real SVGSVGElement**
- [x] **Sender score breakdown modal**
- [x] **Command menu (⌘K) opens**
- [x] **PrivateAddress masking (Shift+P) removes address from DOM**
- [x] **Theme toggle sets data-theme="dark" via Tap.DocAttr** — data-theme=dark
- [x] **Email detail renders sandboxed iframe (sandbox="")**
- [x] **Email detail Text tab shows real body**
- [x] **API key create returns copy-once secret** — nm_8b1c9…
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
