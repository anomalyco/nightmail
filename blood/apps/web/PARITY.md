# Nightmail `blood-web` Parity Matrix

Tracks every feature folder in `app/src/features/` (21 total) plus `AppShell` and shared UI primitives against `blood/apps/web/` (`anomalyco/blood-web` `v4 @ 8c56caf`, Blood `0.0.28`, base `nightmail @ 883926d`).

Status definitions:
- **`done`** — Core user workflows implemented in pure Blood, wired to the real `/v1/*` API, visually verified in Chrome (light/dark/phone where applicable), 0 user JS.
- **`partial`** — Working pure-Blood screen(s) wired to the real `/v1/*` API, with specific secondary sub-features or rich-editor/media extras remaining for Wave 3 (listed explicitly).
- **`blocked-upstream`** — Core capability requires a missing `blood-web` host API (documented with repro in `blood/UPSTREAM_GAPS_WEB.md`).
- **`todo`** — Not yet ported.

## Summary (21 feature folders in `app/src/features/`)

| Status | Count | Features |
| --- | ---: | --- |
| `done` | **9** | `overview`, `logs`, `onboarding`, `senders`, `score`, `newsletters`, `connect`, `legal`, `design-sheet` |
| `partial` | **10** | `settings` (Domains, API keys, SMTP & IMAP, General, Members, Webhooks, Activity, Billing, Account — missing BYO AWS/region provisioning & MCP approval & Stripe checkout), `inbound`, `audience`, `campaigns`, `flows`, `docs`, `pricing`, `home`, `operator`, `support-inbox` |
| `blocked-upstream` | **2** | `support` (live AI chat needs `WebSocket`), `ui-notes` (DOM screenshot/annotation capture needs `modern-screenshot` / DOM rect & canvas capture APIs) |
| `todo` | **0** | — |

*(Plus `AppShell` and shared UI primitives: **`done`**.)*

## Shared Foundation

| Component | Status | Notes |
| --- | :-: | --- |
| Design tokens & fonts | `done` | Verbatim `app/src/styles/tokens.css`, `public/fonts/` (Inter + OpenTUI Mono), `public/brand/`, plus zero-JS `theme-auto.css` |
| Icons & brand marks | `done` | 69 exact Lucide glyphs + `nm-wordmark` / `nm-mark` via CSS `mask-image` (`currentColor`, 0 SVG hydration mismatch) |
| UI primitives (`ui/primitives.blood`) | `done` | `Button`, `IconButton`, `ButtonLink`, `CopyButton` (`Tap.Copy`), `Input`/`Textarea`, `Select`, `Checkbox`, `Switch`, `Tabs` (segmented), `SubNav`, `Badge`, `StatusBadge`, `Alert`, `Card`, `Meter`, `DataTable` (32px head, 48/56px rows, `<640px` card slots), `Dialog`/sheet, `DropdownMenu`/action sheet, `Toast` (4s drain bar), `Kbd`, `PrivateAddress` (DOM-omitted masking), `EmptyState`, `ErrorState`, `Skeleton`/`TableSkeleton`, `Pager`, `ThemeToggle`, `EmailFrame` (`sandbox=""` iframe) |
| `AppShell` (`ui/shell.blood`) | `done` | Desktop `>=900px` 208px sidebar (collapsible Inbound/Outbound/Settings/Operator groups, workspace switcher, `Search ⌘K`), panel topbar (toggle, breadcrumbs, fixed-width Sender score pill, Help, More menu), `<900px` compact topbar + scrolling tabs, standing/billing banners, `⌘K` CommandMenu, `G`+letter / `/` / `Shift+P` / `Esc` shortcuts, sign-in gate |
| API client & router (`ui/api.blood`, `ui/route.blood`) | `done` | `X-Nightmail-Workspace` scoping, epoch-tagged in-flight cancellation, `std.json.Cursor` decoders, `std.json.Writer` payloads, legacy route aliases |

## All 21 Feature Folders

> Shared Tier 2 bundle (loaded once, cached across every dashboard route): **11.8 KB JS + 210.2 KB WASM + 18.3 KB CSS (br-11)** (`0 B` user-written JS).
> Tier 1 (`/pricing`, `/docs`): **517 B JS + 0 B WASM + 16.0 KB CSS (br-11)**.
> Tier 0 (`/legal/*`, `/404.html`): **0 B JS + 0 B WASM + 16.0 KB CSS (br-11)**.

| # | Feature (`app/src/features/`) | React LOC | Routes | Tier | Status | Light CLS | What's built / Wave 3 remainder |
| ---: | --- | ---: | --- | :-: | :-: | ---: | --- |
| 1 | `overview` | 1,297 | `/overview` | T2 | `done` | `0.00000` | 4 KPI cards (sparkbars + 20-cell gauges), smooth SVG spline chart w/ crisp HTML axes, `24h/7d/30d`, stream filter, panel toggle, first-run strip, daily limit, standing notice, next steps, campaigns rail, latest emails (failures first) |
| 2 | `logs` | 1,645 | `/logs`, `/logs/:id` | T2 | `done` | `0.00008` | Facet rail (status + stream counts via `/v1/logs/facets`), `All/Sent/Received`, `24h/7d/30d`, search, CSV copy-export modal, cursor pagination, sent & received detail (headers, events timeline, sandboxed `<iframe>` preview / text / HTML / raw, cancel scheduled). *Wave 3:* thread reply view, spam-check insight sheet, `Cmds.download` for direct `.csv` |
| 3 | `onboarding` | 1,368 | `/onboarding` | T2 | `done` | `0.00000` | Clean, cardless, single-path: auto-starts Hosted mail (`POST /v1/connection`), `1. Send your first email` → `2. Connect your agent` (MCP URL + create API key) → `3. Open dashboard`, `Skip` in top bar. *Wave 3:* BYO-AWS CloudFormation onboarding |
| 4 | `settings` *(incl. Domains, API keys, SMTP & IMAP)* | 5,156 | `/domains`, `/domains/:id`, `/api-keys`, `/smtp-imap`, `/settings/*`, `/settings/webhooks/:id` | T2 | `partial` | `0.00000–0.00007` | **Done:** Domains (list, add, DNS table w/ copy & verify, DMARC, MAIL FROM, receiving toggle & hosts, delete), API keys (list, tabs, show inactive, create w/ perms & domain scope, copy-once secret, revoke, agent tokens, app passwords), SMTP & IMAP (2 cards, copyable `.env`, create SMTP login & app password), Settings 640px layout (General, Members & invites, Webhooks + deliveries/test/rotate/delete, Activity, Billing & usage, Account). *Wave 3:* BYO AWS/SES region provisioning, MCP approval detail, custom webhook headers, top-up checkout redirect, `GET /v1/agents` parent grouping |
| 5 | `senders` | 277 | `/senders` | T2 | `done` | `0.00000` | List, create (name, client ref, daily limit, domains), edit daily limit, pause/resume, delete, create sender-scoped API key |
| 6 | `score` | 613 | Topbar pill + modal | T2 | `done` | `0.00000` | Fixed-width topbar pill (`86 • B`), breakdown dialog (score, grade, next band, 30d volume, limits, standing reasons, 6 weighted factor meters). *Wave 3:* history sparkline & self-service standing appeal |
| 7 | `inbound` | 5,454 | `/receiving`, `/receiving/addresses/:id`, `/receiving/inboxes/:id`, `/receiving/rules/:key` | T2 | `partial` | `0.00000` | Addresses, Inboxes (w/ messages & simulate), Rules (list + plain-text script editor/save), Destinations (endpoints + inbound webhooks), Routes (list/add/delete). *Wave 3:* CodeMirror autocomplete/linting, recipe wizard, visual flow builder, routing trace tester, thread inbox reply, inbound webhook detail |
| 8 | `audience` | 1,338 | `/audience`, `/audience/{lists,segments,topics,suppressions}`, `/audience/contacts/:id` | T2 | `partial` | `0.00000` | Contacts (search, add, delete, detail w/ consent), Lists, Segments, Topics, Suppressions, CSV paste import (preview + commit). *Wave 3:* `<input type="file">` CSV picker (blocked on Gap #6), list member management, compound segment rule builder, bulk actions |
| 9 | `campaigns` | 5,102 | `/campaigns`, `/campaigns/new`, `/campaigns/:id/{edit,review}`, `/campaigns/templates` | T2 | `partial` | `0.00002` | List & state filter, HTML/text composer w/ live sandboxed preview, review/stats, send test, schedule, pause/resume/cancel/archive, Templates (list, create, publish, delete). *Wave 3:* rich block editor (`@react-email/editor`), attachments upload (Gap #6), live collab presence (Gap #3), audience picker & readiness checklist, template editor |
| 10 | `newsletters` | 300 | `/newsletters`, `/newsletters/:id` | T2 | `done` | `0.00000` | List, create (name + From), subscriber counts, delete. *Wave 3:* per-newsletter issue list & settings edit |
| 11 | `flows` | 998 | `/flows`, `/flows/:id` | T2 | `partial` | `0.00000` | Flows list with state, revision, pending-review badge, updated date. *Wave 3:* SVG `FlowGraph` DAG, enrolled-people inspector, activation review page |
| 12 | `connect` | 214 | `/connect` | T2 | `done` | `0.00000` | Device-code entry, `/v1/agent/device/lookup`, approve/deny flow |
| 13 | `legal` | 306 | `/legal`, `/legal/{terms,privacy,acceptable-use,subprocessors}` | **T0** | `done` | `0.00000` | **0 B JS, 0 B WASM.** Rendered at build time from `app/src/features/legal/content/*.md` |
| 14 | `pricing` | 5,199 | `/pricing` | **T1** | `partial` | `0.00000` | **517 B br JS, 0 B WASM.** Exact `api/src/billing/rates.ts` rates + interactive `Tap.Tab` volume estimator (`5k/50k/250k/1M`). *Wave 3:* free-form calculator, sourced competitor `/compare/:vendor` and `/alternatives/:vendor` SEO pages |
| 15 | `docs` | 1,972 | `/docs` | **T1** | `partial` | `0.00000` | **517 B br JS, 0 B WASM.** Quickstart (`cURL`/`TypeScript`/`MCP`/`SMTP` tabs + copy), auth guide, full 269-operation reference parsed from `api/openapi.json`. *Wave 3:* per-operation schema/try-it pages, long-form guides, in-shell signed-in docs frame |
| 16 | `home` | 1,675 | `/` (`home.html`) | T2 | `partial` | `0.00000` | Clean flat landing page (signed-in/out CTA, pricing summary, cURL snippet). *Wave 3:* interactive 1980s CRT TV showcase (`app/src/features/home/tv/`, audio/video/WebGL) |
| 17 | `operator` | 2,947 | `/operator`, `/glass` | T2 | `partial` | `0.00000` | Review queue (`/v1/operator/workspaces`), Health (`/v1/operator/health`), Glass live board (places, weekly signups, 30-day activation funnel). *Wave 3:* workspace inspection/actions, sign-ups/waitlist, abuse clusters, deliverability view, operator notes |
| 18 | `support-inbox` | 1,360 | `/support` | T2 | `partial` | `0.00000` | Staff conversation list (`/v1/operator/support-inbox`). *Wave 3:* conversation thread view, replies/internal notes, agent feedback view |
| 19 | `support` | 2,443 | Help modal, `/support/continue/*` | T2 | `blocked-upstream` | — | Honest Help modal linking to `/docs` and noting the gap. Blocked on `blood-web` `WebSocket` API (Gap #3) for `nightmail-support` Durable Object streaming |
| 20 | `ui-notes` | 724 | Staff overlay | T2 | `blocked-upstream` | — | Blocked on DOM-to-image screenshot capture (`modern-screenshot`), `getBoundingClientRect`, and element-picker APIs in `blood-web` |
| 21 | `design-sheet` | 579 | `/_design-sheet` | T2 | `done` | `0.00000` | Interactive showcase of buttons, copy, kbd, status badges, `PrivateAddress`, and switch |