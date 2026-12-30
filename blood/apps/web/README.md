# Nightmail Web UI (`blood-web`)

A pure-Blood rewrite of Nightmail's web dashboard and public pages built on [`anomalyco/blood-web`](https://github.com/anomalyco/blood-web) `v4` (`8c56cafee160479ff97fb72e04dc73f2e72e4ba1`) and **Blood `0.0.28`**.

- **Zero user-written JS/TS.** Every route, API client, JSON decoder, SVG chart, modal, and static page is written in Blood. Only `blood-web`'s verbatim dependency-free runtime bundles live in `vendor/blood-web/`.
- **Zero-import WASM.** `nm.wasm` compiles to a freestanding `wasm32-unknown-unknown` module exporting `bw_call` with `0` host imports, using `web.host.dispatch_prod` (no HMR snapshot bloat, no `web.Wire` required on `State`).
- **Automatic runtime tiers** (`web.build.Site`):
  - **Tier 0 (53 pages — 0 B JS, 0 B WASM):** `/legal` + 4 legal docs, `/compare` + all 34 `/compare/<vendor>` (sourced from `app/src/features/pricing/compare/`), all 12 `/docs/<guide>` (+ `.md` twins from `docs/*.md`), and `/404.html`.
  - **Tier 1 (272 pages — `blood-tap` only, 517 B br-11, 0 B WASM):** `/` (`home.html`), `/pricing` (7-volume calculator + sorted sourced competitor table), `/docs` (quickstart tabs, 12 guides, tag-group filter), and all 269 `/docs/api/<operationId>` pages (with `$ref`-resolved request body schemas).
  - **Tier 2 (27 SSR shells — SSR-hydrated SPA):** empty fallback `index.html` + 26 per-route SSR shells (`/overview.html`, `/logs.html`, `/domains.html`, `/api-keys.html`, `/smtp-imap.html`, `/onboarding.html`, `/settings/*.html`, …) so every cold load paints its exact skeleton immediately and hydrates in place.
- **Exact OpenCode Console design system:** `styles/tokens.css` is copied verbatim from `app/src/styles/tokens.css`, paired with `styles/theme-auto.css` (zero-JS `prefers-color-scheme: dark` on frame 0, overridden by `Tap.DocAttr` `data-theme`), `styles/icons.css` (exact Lucide glyphs via CSS `mask-image` + `currentColor`), `public/fonts/`, and `public/brand/`.

## Layout

- `workspace.blood` / `package.lock` — standalone workspace (independent of `blood/workspace.blood`).
- `ui/` (`nm.ui`, `caps: []`) — shared SSR + `wasm32` app: `fmt`, `json`, `model`, `decode`, `decode_w2`, `route`, `state`, `api`, `reduce`, `reduce_modal`, `reduce_net`, `primitives`, `shell`, `page_*`, `app`.
- `wasm/` (`nm.wasm`, `caps: []`) — thin `@export("bw_call")` cdylib entry.
- `site/` (`nm.site`, `caps: [.Fs, .Stdio, .Env]`) — `web.build.Site` generator emitting `dist/`.
- `PARITY.md` — full 21-feature parity matrix.

## Build

Requires Blood `0.0.28` on `PATH` (and optional `wasm-opt` for `-Oz` post-processing):

```sh
cd blood/apps/web
blood check --all-errors
mkdir -p target

# 1. Build zero-import WASM dashboard
blood build nm.wasm.bw_call -o target/nightmail.raw.wasm \
  --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
wasm-opt -Oz --all-features --strip-debug --strip-producers \
  target/nightmail.raw.wasm -o target/nightmail.wasm

# 2. Build and run the static site + SSR shell generator
blood build nm.site.main -o target/nm-site
./target/nm-site dist target/nightmail.wasm ../../..
```

## Nightmail `api/` cutover notes (not modified in this branch)

Serving `blood/apps/web/dist` directly from Nightmail's existing `api/` requires two small changes (handled automatically by `blood/tools/ui-audit/proxy.mjs` during audits):

1. **CSP (`script-src`):** add `'wasm-unsafe-eval'` on Tier 2 HTML responses (pages containing `data-bw-island`). Keep Tier 0 and Tier 1 pages without `'wasm-unsafe-eval'`.
2. **`.wasm` compression (`api/src/server.ts`):** extend `/\.(?:js|css|svg|json|map)$/` to include `|wasm` so Node/Docker serves `nightmail.<hash>.wasm` with brotli/gzip compression.