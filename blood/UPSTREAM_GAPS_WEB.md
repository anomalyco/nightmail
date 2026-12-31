# Upstream Gaps: `blood-web` & `blood` (Nightmail Web UI Rewrite)

Every verified bug, missing API, and ergonomics/perf issue encountered while rewriting Nightmail's web UI in pure Blood (`blood/apps/web/`, ~9,200 LOC, 33 built pages, 0 user-written JS/TS).

- **`anomalyco/blood-web`:** `dev @ 8c56cafee160479ff97fb72e04dc73f2e72e4ba1` (`v4`)
- **`anomalyco/blood`:** `0.0.28` (`#43475fb3`, store vintage `#b6a0044a`; repo ref `e16ae182153d793b35f1fb31cc6eb32de3181190`)
- **Host / Browser:** macOS arm64, Google Chrome for Testing `158.0.8127.18` (Playwright `chromium-1254`)
- **Prototype patches:** 5 standalone prototype `.patch` files (`0001`–`0005`, kept outside this repo) were verified with `git apply --check` against `blood-web @ 8c56caf` and `blood check pkg/web`. Note: `blood-web/CONTRIBUTING.md` asks not to paste patches into public issues.

## Summary

| # | Repo | Severity | Title | Patch |
| --- | --- | --- | --- | --- |
| 1 | `blood-web` | **Blocker** | `CREATE_EL` calls `document.createElement` instead of `createElementNS` for SVG | `0001-svg-create-element-ns.patch` |
| 2 | `blood-web` | **Major** | `View.html` (`.RawHtml`) always triggers SSR hydration mismatch (`ADOPT_TEXT` vs element) | — |
| 3 | `blood-web` | **Blocker** | No `WebSocket` API in `Cmds`/`Subs` (blocks live AI support chat & collab presence) | — |
| 4 | `blood-web` | **Major** | `is_safe_attr_name` unconditionally blocks `srcdoc` with no sandboxed iframe helper | — |
| 5 | `blood-web` | **Major** | `Tap.Copy` overwrites `el.textContent`, destroying child icons; no `Cmds.copy` | `0003-tap-copy-preserve-children.patch` |
| 6 | `blood-web` | **Major** | No `File` / `FileReader` / multipart `FormData` upload or `Cmds.download` (Blob) | — |
| 7 | `blood-web` | **Major** | `View.mount` requires unused `S: Wire` bound (conflicts with `web.host.dispatch_prod`) | `0002-view-mount-drop-unused-wire-bound.patch` |
| 8 | `blood-web` | **Major** | `Form.to_urlencoded` does not percent-encode keys or values | `0004-form-to-urlencoded-percent-encode.patch` |
| 9 | `blood-web` | **Minor** | `web.build.Site` omits `blood-tap` on Tier 2 pages that only emit `data-bw-tap` post-mount | — |
| 10 | `blood-web` | **Minor** | `Tap.DocAttr { remember: true }` writes `localStorage["bw:<name>"]` with no pre-paint restore; no `localStorage` / `Cmds.set_doc_attr` | — |
| 11 | `blood-web` | **Minor** | `FieldKind` lacks `Password`/`Time`/`DatetimeLocal`/`Hidden`; `View.field` ignores `inputmode` and `hint`; `View.checkbox` lacks `Attrs`; no `View.bool_prop` | `0005-field-kind-password-and-inputmode.patch` |
| 12 | `blood-web` | **Minor** | Missing SPA host primitives: `Cmds.set_title`, `Cmds.scroll_to`, `Subs.route` hash, `matchMedia`, `ResizeObserver`, `beforeunload`, `Env` timezone offset | — |
| 13 | `blood-web` | **Minor** | `blood-net.js` hardcodes `cache: "no-store"` and omits `credentials` option on `Request` | — |
| 14 | `blood-web` | **Minor** | `README.md` measured JS runtime sizes are stale vs shipped `js/*.min.js` | — |
| 15 | `blood` | **Major** | Generic `fn helper<M>(mut v: web.View<M>, ...)` fails `view_escapes` when a child closure captures a local/param | — |
| 16 | `blood` | **Minor** | Inline string interpolation `"${x}"` passed to a `view str` named arg (`Attrs.key`, `Attrs.class`, `Head.title`) fails `view_escapes` | — |
| 17 | `blood` | **Perf** | `wasm32-unknown-unknown` emits SIMD (`v128`) by default (requires `--enable-simd` / `--all-features` in `wasm-opt`); full 9.2K-LOC SPA is 900 KB raw / 767 KB `wasm-opt -Oz` / 215 KB br-11 | — |
| 18 | `blood-web` | **Minor** | No code-splitting / lazy sub-island loader API for multi-section SPAs | — |
| 19 | `blood-web` | **Minor** | No declarative Tier 1 `Tap.Filter` for 0-WASM static search/filtering | — |
| 20 | `blood` | **Minor** | `"${expr}"` silently escapes `$` with no lint warning on field access | — |

---

## Detailed Reports & Minimal Repros

### 1. `blood-web` · Blocker — `CREATE_EL` does not use `createElementNS` for SVG elements
- **Location:** `js/blood-core.js:635-641` (`case 1: // CREATE_EL`)
- **Symptom:** `const el = document.createElement(tag);` creates `HTMLUnknownElement` instead of `SVGSVGElement` / `SVGPathElement` whenever an `<svg>` (or child `<path>`, `<rect>`, `<circle>`, `<line>`, `<text>`) is created on the client after hydration or on a client-mounted island. SSR-rendered SVGs render only because the HTML5 parser puts them in the SVG namespace (and `SET_ATTR` at line 684 already guards `typeof el.className === "string"` for `SVGAnimatedString`). Dynamically created icons and charts are completely invisible.
- **Minimal repro:**
  ```blood
  namespace repro
  @derive(Default, web.Wire) pub struct S { pub show: bool = false }
  pub enum M { Toggle }
  pub fn draw(s: S, mut v: web.View<M>) {
      v.button("t", "Show", .Toggle)
      if s.show {
          v.el("svg") { v =>
              v.attr("viewBox", "0 0 24 24")
              v.attr("width", "24"); v.attr("height", "24")
              v.el("circle") { v => v.attr("cx", "12"); v.attr("cy", "12"); v.attr("r", "10"); v.attr("fill", "red") }
          }
      }
  }
  pub fn on(mut s: S, _m: M, mut _c: web.Cmds<M>) { s.show = true }
  ```
- **Observed:** After clicking `Show`, `document.querySelector('svg') instanceof SVGSVGElement === false` (`HTMLUnknownElement`); nothing paints.
- **Workaround in Nightmail:** Lucide icons use CSS `mask-image: url("data:image/svg+xml,...")` on `<span>` (`styles/icons.css`). Dynamic charts (Overview activity spline) emit `<svg>...</svg>` through `v.html(web.Html.trusted(...))` strictly after data loads (because `CREATE_HTML` uses `span.innerHTML`, invoking the HTML5 foreign-content parser).
- **Suggested fix:** Track SVG namespace (either an `SVG_TAGS` set in `blood-core.js`, or a namespace flag on `OP_CREATE_EL` so ambiguous `<a>`/`<title>` inside `<svg>` also get `SVG_NS`). See `0001-svg-create-element-ns.patch`.

### 2. `blood-web` · Major — `View.html` (`.RawHtml`) always fails SSR hydration adoption
- **Location:** `pkg/web/diff/reconcile.blood:294-296`, `js/blood-core.js:649-656`, `pkg/web/ssr.blood`
- **Symptom:** `SsrSink.push_raw_str` emits raw HTML with no wrapper; `CREATE_HTML` wraps it in a `<span>`; and `emit_adopt` emits `ops.adopt_text_b(h, parent_dom, child_idx, empty)` (`ADOPT_TEXT`, expecting `nodeType === 3`). Any `v.html(Html.trusted("<svg>...</svg>"))` or `<p>...</p>` present during SSR causes `mismatch = true` and logs `blood-web: SSR mismatch; remounting island`, discarding and recreating the entire island DOM.
- **Minimal repro:**
  ```blood
  namespace repro
  @derive(Default, web.Wire) pub struct S {}
  pub enum M {}
  pub fn draw(_s: S, mut v: web.View<M>) {
      v.div { v => v.html(web.Html.trusted("<strong>hi</strong>")) }
  }
  ```
  Render with `View.mount` (SSR) and hydrate with `blood-boot.min.js`.
- **Observed:** `console.warn("blood-web: SSR mismatch; remounting island", ...)` and full `COMMIT:remount`.
- **Workaround in Nightmail:** Never call `v.html` in SSR-rendered initial states; only call it once async data reaches `.Ready` (and on Tier 0/1 non-hydrated pages).
- **Suggested fix:** Wrap `.RawHtml` in a matching `<span data-bw-raw>` (or `display: contents` span) in both `SsrSink` and `CREATE_HTML`, and adopt it with `ADOPT_EL("span")` without recursing into its children.

### 3. `blood-web` · Blocker — No `WebSocket` API in `Cmds` / `Subs`
- **Location:** `pkg/web/cmd.blood`, `pkg/web/subs.blood`, `js/blood-net.js`
- **Symptom:** `blood-net.js` supports `fetch` and one-way `EventSource` (SSE), with no bidirectional `WebSocket` subscription or send command.
- **Impact on Nightmail:** Blocks the live AI support chat panel (`app/src/features/support/socket.ts`, which connects over `wss://` to the `nightmail-support` Durable Object per `support/PROTOCOL.md`) and real-time collaborative campaign presence (`useCampaignSync.ts`).
- **Suggested fix:** Add `Subs.socket(key, url, opts, f: (move SocketEvent) -> M)` and `Cmds.socket_send(key, Body)` / `Cmds.socket_close(key)` as a lazy chunk or inside `blood-net.js`.

### 4. `blood-web` · Major — `is_safe_attr_name` blocks `srcdoc` with no sandboxed iframe API
- **Location:** `pkg/web/safe.blood:116` (`if eq_ci(name, "srcdoc") { return false }`)
- **Symptom:** `View.attr("srcdoc", ...)` is unconditionally rejected, and `is_safe_url` also rejects `blob:` and `data:`. There is no safe way to render untrusted HTML email previews inside `<iframe sandbox="" srcdoc="...">` via `View.el`.
- **Minimal repro:**
  ```blood
  v.el("iframe") { v =>
      v.attr("sandbox", "")
      v.attr("srcdoc", "<p>Hello</p>") // silently dropped by is_safe_attr_name
  }
  ```
- **Workaround in Nightmail:** `email_frame` in `ui/primitives.blood` uses `v.html(web.Html.trusted("<iframe sandbox=\"\" referrerpolicy=\"no-referrer\" srcdoc=\"${web.escape_html(wrapped)}\"></iframe>"))` (plus an inner `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">`), only in post-load `.Ready` states.
- **Suggested fix:** Keep `srcdoc` blocked on arbitrary `View.attr`, and add a dedicated `View.sandboxed_frame(html: str, a: Attrs = Attrs {})` that hardcodes `sandbox=""` (never `allow-scripts` or `allow-same-origin`) and `referrerpolicy="no-referrer"`.

### 5. `blood-web` · Major — `Tap.Copy` wipes out child elements (icons) on click; no `Cmds.copy`
- **Location:** `js/blood-tap.js:24-35`, `pkg/web/types.blood:119`
- **Symptom:** `types.blood` documents `Tap.Copy` as *"sets `data-bw-copied="1"` for 1400 ms after a successful clipboard write (useful for styling icon-only buttons)"*, but `blood-tap.js` unconditionally executes `el.textContent = done` and later `el.textContent = orig` (where `orig` falls back to `"Copy"` when `el.textContent` is empty). Clicking an icon-only `<button data-bw-tap="copy"><svg>...</svg></button>` destroys the `<svg>` and permanently replaces it with the text `"Copy"`. Additionally, Tier 2 apps have no `Cmds.copy(text)` to copy from a keyboard shortcut or after an async API call.
- **Workaround in Nightmail:** `copy_btn` renders text-only `"Copy"` / `"Copied"` buttons with no child icon elements.
- **Suggested fix:** Only mutate `el.textContent` when `el.children.length === 0` (see `0003-tap-copy-preserve-children.patch`), and add `Cmds.copy(text)` for Tier 2.

### 6. `blood-web` · Major — No `File` / `FileReader` / multipart upload or `Cmds.download`
- **Location:** `pkg/web/types.blood`, `pkg/web/cmd.blood`, `js/blood-core.js`
- **Symptom:** `InputEvent` only carries `value: str`, `checked: bool`, `composing: bool` — reading bytes/text from `<input type="file">` is impossible in pure Blood, and there is no `Cmds.download(filename, mime, bytes)` (Blob URL) to save generated files.
- **Impact on Nightmail:** Audience CSV import uses a paste-CSV textarea (`POST /v1/contact-imports` works end-to-end); campaign attachment/image uploads cannot pick local files; Logs CSV export opens a copyable CSV modal instead of downloading `logs.csv`.

### 7. `blood-web` · Major — `View.mount` requires unused `S: Wire` bound
- **Location:** `pkg/web/app.blood:119`
- **Symptom:** `web.host.dispatch_prod` intentionally lets production apps omit `Wire` on `State` (`S: std.Storable`), dropping snapshot/restore code. However, `View.mount<M, S: Wire, C, P: Wire + Default + Storable>` still requires `S: Wire` even though its body only encodes `P` (`encode<P>(props)`), never `S`.
- **Workaround in Nightmail:** `site/main.blood` renders the wrapper `<div data-bw-island="nightmail" data-bw-props="..." ...>` and calls `web.render_view<nm.ui.Msg>` directly.
- **Suggested fix:** Drop `: Wire` from `S` in `View.mount` (see `0002-view-mount-drop-unused-wire-bound.patch`, verified with `blood check pkg/web`).

### 8. `blood-web` · Major — `Form.to_urlencoded` does not percent-encode keys or values
- **Location:** `pkg/web/types.blood:262-271`
- **Symptom:** `Form.to_urlencoded` writes `f.items[i].0`, `'='`, `f.items[i].1` verbatim with no percent-encoding, while `Form.from_urlencoded` calls `percent_decode`. Sending `Body.Form(f)` with values containing `&`, `=`, `+`, `%`, or spaces corrupts or injects parameters.
- **Minimal repro:**
  ```blood
  let f = web.Form.new()
  f.set("q", "a&b=c+d")
  // Returns "q=a&b=c+d" instead of "q=a%26b%3Dc%2Bd"
  ```
- **Suggested fix:** Percent-encode per `application/x-www-form-urlencoded` (see `0004-form-to-urlencoded-percent-encode.patch`).

### 9. `blood-web` · Minor — `web.build.Site` omits `blood-tap` when a Tier 2 island only emits `data-bw-tap` dynamically
- **Location:** `pkg/web/build/build.blood` (`Site.add_page` / `Site.build`)
- **Symptom:** `has_tap` is detected solely from the initial SSR HTML. If a Tier 2 dashboard only renders `v.tap(.Copy { ... })` or `v.tap(.DocAttr { ... })` inside a closed menu, modal, or after an async fetch, `blood-tap.<hash>.js` is never injected into that page. Adding it manually via `site.add_asset` + `Head.Tag.script` works, but duplicates the asset and reports it as `user=1493B` in `Report.format_table()`.
- **Suggested fix:** Add `pub include_tap: bool = false` on `PageOptions` (or `Site.always_tap_on_islands`).

### 10. `blood-web` · Minor — `Tap.DocAttr { remember: true }` has no pre-paint restore; no `localStorage` API
- **Location:** `js/blood-tap.js:46-48`, `pkg/web/head.blood`, `pkg/web/cmd.blood`
- **Symptom:** `Tap.DocAttr` saves `localStorage.setItem("bw:" + name, val)`, but neither `blood-tap.js` nor `Head` reads it back on reload. Also Tier 2 has no `localStorage`/`sessionStorage` read/write (needed to persist selected workspace, sidebar collapsed state, open groups, privacy mode, onboarding skip, and theme across reloads).
- **Workaround in Nightmail:** `styles/theme-auto.css` mirrors `:root[data-theme='dark']` inside `@media (prefers-color-scheme: dark) { :root:not([data-theme='light']) { ... } }` for zero-JS system theme on frame 0; `Tap.DocAttr` toggles within a session.

### 11. `blood-web` · Minor — `FieldKind` gaps, unused `FieldOptions` fields, `View.checkbox` styling, no `View.bool_prop`
- **Location:** `pkg/web/types.blood:76-94`, `pkg/web/view.blood`
- **Symptom:** `FieldKind` lacks `Password`, `Time`, `DatetimeLocal`, `Hidden` (and `File`/`Range`/`Color`). `View.field` ignores `o.inputmode`, `o.hint`, and `o.bare`. `View.checkbox` accepts no `class` or `disabled`. `ViewCore.set_bool_prop` is not exposed on `View<M>` (needed for controlled `<option selected>`, `<dialog open>`, `indeterminate`).
- **Patch:** `0005-field-kind-password-and-inputmode.patch` adds the missing `FieldKind` variants and wires `inputmode` + `hint`.

### 12. `blood-web` · Minor — Missing SPA host primitives
- `Cmds.set_title(str)` — `document.title` cannot update on client-side route transitions (stays at the initial SSR shell's `<title>`).
- `Cmds.scroll_to(x, y)` / `scroll_into_view(Id)` — `blood-net.js` does not reset scroll position on SPA navigation (neither `window` nor a scrollable `<main>` panel).
- `Subs.route` drops `location.hash` (`blood-net.js` sends `pathname + search` only) and ignores same-path hash clicks — blocks `/settings#billing`-style hash routing (Nightmail Blood-web uses `/settings/billing` and `?section=billing`).
- `Env` lacks browser timezone offset / IANA name (and `Intl` formatting) — timestamps in pure Blood render in UTC rather than the viewer's local zone.
- No `Subs.media(query)` (`matchMedia`), `ResizeObserver` / `getBoundingClientRect`, `beforeunload` (unsaved-changes guard), or `BroadcastChannel` (cross-tab sign-out). (Responsive `<900px` shell & `<640px` cards work cleanly via pure CSS `@media`.)
- `Cmds.focus(id)` requires knowing the exact scoped `web.Id` (root-relative `Id.root().child(...)` works only when no keyed ancestor wraps the field); a `View.autofocus` or `Cmds.focus_selector` / `Id` return from `View.field` would be much easier to use inside nested keyed dialogs.

### 13. `blood-web` · Minor — `blood-net.js` hardcodes `cache: "no-store"` and omits `credentials`
- **Location:** `js/blood-net.js` (`runFetch`)
- **Symptom:** `const init = { method, headers, signal: entry.ac.signal, cache: "no-store" };` prevents cross-origin cookie auth (`credentials: "include"`) and HTTP cache reuse. Works fine same-origin (`same-origin` default).

### 14. `blood-web` · Minor — `README.md` JS runtime size table is stale
- **Observed at `8c56caf`:** `blood-boot.min.js` is `30,343 B` raw (README says `20,595 B`), `blood-boot-prod.min.js` is `28,056 B` raw (unlisted in README), `blood-net.min.js` is `6,346 B` raw (README says `4,491 B`), `blood-tap.min.js` is `1,493 B` raw (README says `1,420 B`).

### 15. `blood` · Major — Generic `fn<M>(mut v: web.View<M>, ...)` rejected with `view_escapes`
- **Version:** Blood `0.0.28` (`#43475fb3`)
- **Symptom:** Writing a reusable UI helper generic over `M` (so it can be shared between `View<Msg>` in an island and `View<()>` in a Tier 0/1 static page, without `M: std.Storable` per `blood-web/AGENTS.md`) is rejected by `[access]` whenever the element closure captures a local or parameter.
- **Minimal repro:**
  ```blood
  namespace repro
  pub fn badge<M>(mut v: web.View<M>, label: str, active: bool) {
      v.span(class: "badge") { v =>
          if active { v.attr("data-on", "1") }
          v.text(label)
      }
  }
  ```
- **Exact error:**
  ```text
  [access] rejected view_escapes: borrowed view (borrowed at expr 9)
    `v` borrows `active` here
    hint: `v` holds a view of `active` past its lender...
  ```
- **Workaround in Nightmail:** Use concrete `web.View<Msg>` in `ui/primitives.blood`, and tiny inline `web.View<()>` helpers in `site/pages_public.blood`.

### 16. `blood` · Minor — Inline `"${...}"` in `view str` named arguments rejected with `view_escapes`
- **Version:** Blood `0.0.28` (`#43475fb3`)
- **Symptom:** Because `web.Attrs.{key, class, label}` and `web.Head.title` are `view str`, passing an interpolated string directly fails `[access]` because the desugared `__fmt0` temporary is scoped too tightly (and `Head` cannot be returned from a helper that formats `title`).
- **Minimal repro:**
  ```blood
  v.el("tr", key: "row-${i}") { v => v.text("ok") }
  ```
- **Exact error:**
  ```text
  [access] rejected view_escapes: borrowed view
    borrows `__fmt0` here
  ```
- **Workaround:** Bind `let k = "row-${i}"` on the preceding line, then `v.el("tr", key: k)`.

### 17. `blood` · Perf / Tooling — Default `wasm32` SIMD (`v128`) & binary size of a 9.2K-LOC SPA
- **Observed:** `blood build nm.wasm.bw_call --emit cdylib --target wasm32-unknown-unknown --opt z --lto full` emits `v128` SIMD instructions by default, so `wasm-opt -Oz` fails validation unless `--enable-simd` (or `--all-features`) is passed.
- **Measured size (entire 21-feature Nightmail dashboard, 0 imports):**
  - `blood build --opt z --lto full`: `900,390 B` raw / `290,922 B` gz-9 / `213,408 B` br-11
  - `+ wasm-opt -Oz --all-features --strip-debug --strip-producers`: `766,739 B` raw / `285,382 B` gz-9 / `215,252 B` br-11 (note: `-Oz` cuts raw by 15% and gz by 2%, slightly raises br-11 by ~0.5%!).
  - Worth investigating upstream: `blood-web` README notes `std.json.Cursor.as_f64` and `View` closure monomorphization; also note `wasm32` code-size vs `React` (Blood's single 210 KB br-11 WASM is **already smaller** than React's 305–540 KB br-11 per-route bundles!).

### 18. `blood-web` · Minor — No lazy sub-island / route-level WASM code splitting
- For very large apps (e.g. adding a pure-Blood rich email editor, syntax-highlighted rule editor, and staff-only Operator/Glass consoles), loading one WASM module means every user downloads staff-only and editor code. Supporting dynamically mounted child `data-bw-island` modules (or `blood-boot` watching for newly inserted `data-bw-island` nodes via `MutationObserver` / an explicit `OP_MOUNT_ISLAND`) would let heavy features split cleanly.
- **Wave 3 measurement (14.0K LOC, 17/21 features `done`):** adding staff-only Operator/Glass/Support inbox, Flows DAG, and full editors grew the single `nightmail.wasm` from `766,937 B` raw (`210.2 KB` br-11) to `1,110,355 B` raw (`287.8 KB` br-11 after `wasm-opt -Oz`; `1,303,989 B` raw / `285.8 KB` br-11 before `wasm-opt`). Splitting staff-only consoles into a second island would keep customer-facing cold loads near ~200 KB br-11.
- **Post-QA measurement (19.6K LOC, full dashboard QA pass):** adding lossless draft/segment editors, recipe/route/CSV/bulk-subscribe modals, DNS setup diagnosis, newsletter detail, `/support/continue` & `/support/actions`, and structured Operator/Glass views grew the single `nightmail.wasm` to `1,559,202 B` raw (`556,039 B` gz / `401,450 B` = `392.0 KB` br-11 after `wasm-opt -Oz`; `1,795,612 B` raw / `402,584 B` = `393.1 KB` br-11 before `wasm-opt`).

### 19. `blood-web` · Minor — No declarative Tier 1 `Tap.Filter` for 0-WASM static search/filtering
- **Location:** `pkg/web/types.blood` (`Tap`), `js/blood-tap.js`
- **Symptom:** `blood-tap.js` supports `Tab`, `Copy`, `Toggle`, and `DocAttr`, which handle preset-volume pricing calculators and category tabs cleanly with 0 B WASM, but cannot filter a static list (e.g. 269 OpenAPI operations on `/docs`) by a typed `<input type="search">` substring without upgrading the page to a Tier 2 WASM island.
- **Suggested fix:** Optional `Tap.Filter { group: str }` matching `data-bw-filter-text` on `input` events (~15 lines in `blood-tap.js`, keeping static docs at 0 B WASM).

### 20. `blood` · Minor — `"$${expr}"` silently escapes `$$` into a literal `$` with no lint warning on field expressions
- **Version:** Blood `0.0.28` (`#43475fb3`)
- **Symptom:** Writing currency formatting like `"$${b.per_thousand} / 1,000"` parses `$$` as a single literal `$` followed by literal text `{b.per_thousand}`, silently rendering `${b.per_thousand}` in the UI with no compiler error or lint warning (for a local `"$${d}"`, only `unused_local` happened to fire).
- **Minimal repro:**
  ```blood
  pub struct Price { pub rate: str }
  pub fn label(p: Price) -> str { "$${p.rate} / 1,000" } // returns "${p.rate} / 1,000" with 0 warnings
  ```
- **Workaround:** Build with `let s = "$"; s.push(p.rate)` (or `"$$${p.rate}"`).
- **Suggested fix:** Add a `blood lint` warning when `$${` appears in a string literal and looks like an unintended escaped interpolation (suggesting `$$${...}`).
