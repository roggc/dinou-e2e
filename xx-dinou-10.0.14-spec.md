# Dinou `10.0.14` Technical Improvement Specification

> **Purpose:** Self-contained engineering specification for implementing four cohesive runtime and HTML-delivery improvements in **Dinou (`10.0.14`)**, derived directly from code-level profiling and 1:1 benchmarking of `dinou@10.0.13` vs. `next@16.5.0` on a 167-page / 96-layout React 19.3.1 application (`dinou-benchmark`).
>
> **Target Repository:** `dinou` (implement and test against `dinou-e2e` across all 3 bundlers — `esbuild`, `webpack`, `rollup` — and all runtime adapters — `node`, `bun`, `deno`, `cloudflare`, `netlify` — then validate against all 105 checks in `dinou-benchmark`).

---

## Executive Summary & Motivation

Profiling `dinou@10.0.13` on `dinou-benchmark` (`167` pages, `96` layouts, `28` unique client modules) revealed four high-leverage gaps in static/ISR HTML delivery and per-request HTML payload size:

| # | Gap in `dinou@10.0.13` | Measured Cost on `dinou-benchmark` (`167` pages) | Target State in `dinou@10.0.14` |
| :-: | :--- | :--- | :--- |
| **1** | **SSG / ISR cached `index.html` omits inline RSC** (`window.__DINOU_INLINE_RSC__` is injected on Dynamic SSR, PPR streaming, and first-hit ISG, but NOT persisted in `dist2/index.html`) | Real browsers perform **3 HTTP requests** to hydrate `/` (`GET /` `54.0 KB` + `/____rsc_page_static____/` `38.1 KB` + `/____rsc_layout_static____/` `0.6 KB` = `92.7 KB`, adding +1 full network RTT before interactivity and `3×` server request count). | Persisted SSG/ISR `index.html` embeds inline RSC (`__DINOU_INLINE_RSC__=true`, `__DINOU_RSC_L__`, `__DINOU_RSC_P__`) across build SSG, on-demand ISG, lazy `revalidateLayout` re-composition, and `revalidatePage`/`Path`/`Tag` → **1 HTTP request, `0` extra hydration fetches** across all **12 / 12** rendering modes. |
| **2** | **Redundant `<script type="importmap">` aliases** duplicated across 5 files (`node/bundle-dual-engine.js`, `node/dev.js`, `bun/build.js`, `cloudflare/build.js`, `deno/build.js`) | `28` unique client modules emit **`210` entries** (`7.5` aliases/file: `src/...`, `/src/...`, `./src/...`, `dinou/...`, etc.) = **`19,903 B` (`19.4 KiB`)** in **every HTML response** on every route, even though RSC Flight payloads already emit final hashed URLs (`/chunk-HASH.js`). | Unified `core/import-map.js` shared by `dev` and all production builds; emits **only actually needed canonical entries** (or omits `<script type="importmap">` entirely when empty) → **`19.9 KB` → `0–2.5 KB`** (**`-17.4` to `-19.9 KB` per HTML response**). |
| **3** | **Inline `window.__DINOU_LAYOUTS__` array repeated in every HTML response** | **`10,210 B` (`10.0 KiB`)** of layout paths injected inline in **every HTML response** across all 167 routes (SSG, ISR, SSR, PPR). | Generated module (`.dinou/routes/dinou-layouts.js`) imported identically by `client.jsx` and `client-webpack.jsx` in **both `dev` and `prod`** (kept live-updated by the `dev` file watcher on layout add/delete/rename) → **`0 B` in HTML** (`~0.8 KiB` gzip inside the browser-cached `main-*.js` bundle), **zero dev/prod disparity**. |
| **4** | **Cached static HTML served with `Transfer-Encoding: chunked` via Web `ReadableStream` reader loop** | `GET /` (`dist2/index.html`) goes through `bridge.toResponse()` → `webResponse.body.getReader()` async loop → `res.write()` without `Content-Length`, paying `ReadableStream` + chunked-framing overhead on every static cache hit. | Fast-path pre-encoded `Buffer` + `Content-Length` + direct `res.end(buf)` in `core/http-adapter.js` for non-streaming complete responses (strictly skipping `Content-Length` when compression middleware is active or on `HEAD`/streaming/SSE/PPR). |

### Net Payload Impact on `dinou-benchmark`

- **Route `/` (SSG · 50 cards):**
  - `10.0.13`: `54.0 KB` HTML (no RSC) + `38.7 KB` across 2 extra hydration fetches = **`92.7 KB` across 3 HTTP requests**.
  - `10.0.14`: `23.8 KB` HTML + `~40 KB` inline RSC + `~0–2.5 KB` importmap + `0 B` layouts = **`~64–66 KB` in 1 HTTP request** (smaller than Next.js's `74.1 KB`, **0 extra hydration fetches**, and **100% 1:1 protocol parity** across all 12 benchmark routes).
- **All other 11 routes (`/items/42`, `/dashboard`, `/ppr`, `/messages`, and all 7 3D Cube routes):**
  - Lose **`~27–30 KB` of redundant inline boilerplate** on every single HTML response (dropping `/items/42` from `32.2 KB` down to `~6–8 KB` even *with* inline RSC!).

---

## Change 1 — Inline RSC in Cached SSG / ISR `index.html`

### 1.1 Current Behavior in `dinou@10.0.13`

Dinou already implements the inline RSC mechanism (`window.__DINOU_INLINE_RSC__`, `window.__DINOU_RSC_P__`, `window.__DINOU_RSC_L__`, `consumeInlineRscResponse("P" | "L")` in `core/client.jsx:456-495` and `core/client-webpack.jsx:456-495`), and already uses it for:
- **Dynamic SSR** (`core/handler.js:6595-6661` and `core/handler.js:7128-7189`)
- **PPR runtime streaming** (`core/ppr-runtime.js:1493-1504`)
- **First-hit on-demand ISG response** (`core/handler.js:7075-7112`)

However, persisted `dist2/index.html` files for SSG and ISR routes currently do **not** contain the inline RSC payload because:
1. In `core/handler.js:7038`, `await storage.set(htmlKey, fullHtml, genMeta)` is executed **before** `injectInlineRscIntoHtmlString(...)` at line `7091`, and line `7075` explicitly skips build-time SSG via `!platformContext?.isSSG`.
2. In `core/handler.js:5262-5288` (lazy HTML re-composition after `revalidateLayout`), `recomposedHtml` is saved directly without calling `injectInlineRscIntoHtmlString(...)`.
3. In `core/cache-revalidate.js:1131-1170` (`revalidatePage` / `revalidatePath` / `revalidateTag`), `newHtml` is composed from `activeLayoutRscText` and `pageRscForCompose` and saved directly without calling `injectInlineRscIntoHtmlString(...)`.

As a result, every SSG/ISR cache hit serves `index.html` with `window.__DINOU_USE_STATIC__ = true` and no `window.__DINOU_INLINE_RSC__`, causing `client.jsx:978-1003` and `client.jsx:1207-1219` to fall back to `fetch("/____rsc_page_static____/...")` and `fetch("/____rsc_layout_static____/...")` during initial hydration.

### 1.2 Implementation Plan

#### A. Extract shared inline-RSC helper (`dinou/core/inline-rsc.js`)
Move `formatRscPushScript`, `formatRscDoneScript`, `injectInlineRscIntoHtmlString` (currently duplicated/defined in `core/handler.js:330-376` and `core/ppr-runtime.js`) into a single shared module `dinou/core/inline-rsc.js` so `handler.js`, `cache-revalidate.js`, and `ppr-runtime.js` share identical, XSS-safe serialization (`safeJsonForInlineScript` escaping `</script>`, `<!--`, `\u2028`, `\u2029`).

Guard against double-injection inside `injectInlineRscIntoHtmlString`:
- If `fullHtml.includes("window.__DINOU_INLINE_RSC__")`, return `fullHtml` unchanged (or strip any stale inline block before re-injecting if ever re-called).

#### B. Build-time SSG + On-demand ISG persistence (`dinou/core/handler.js:7005-7115`)
When generating a non-PPR, non-error static/ISG HTML document (`!genMeta.ppr && !isError`):
1. Ensure `pageRscText` and (when `hasLayoutSeg` is true) `layoutRscText` are available **before** calling `storage.set(htmlKey, fullHtml, genMeta)`.
   - Note: `layoutRscText` may come from `precomputedLayoutRscText` or by rendering `context._resolvedLayoutClientJsx` (as already done at lines `7076-7089`).
   - **Remove `!platformContext?.isSSG`** from this injection condition so build-time `build-static-pages.js` produces the exact same self-contained `index.html` as runtime ISG.
2. Call `fullHtml = injectInlineRscIntoHtmlString(fullHtml, layoutRscText, pageRscText, hasLayoutSeg, cacheMeta)` **before** persisting `htmlKey`:
   ```js
   const cacheMeta = {
     pageCacheMode: "static",
     layoutCacheMode: hasDynamicLayoutConfig ? "dynamic" : "static",
     pageRevalidate: typeof revalidate === "number" && revalidate >= 1 ? revalidate : null,
     layoutRevalidate:
       !hasDynamicLayoutConfig && typeof layoutMinRevalidate === "number" && layoutMinRevalidate >= 1
         ? layoutMinRevalidate
         : null,
   };
   fullHtml = injectInlineRscIntoHtmlString(fullHtml, layoutRscText, pageRscText, hasLayoutSeg, cacheMeta);
   await storage.set(htmlKey, fullHtml, genMeta);
   ```
3. **Important:** Keep `storage.set(pageRscKey, pageRscText)` and `storage.set(rscKey, rscPayload)` intact! Separate `.rsc` files are still required for:
   - Client-side soft `<Link>` navigations (`/____rsc_page____`, `/____rsc_layout____`)
   - Lazy HTML re-composition after `revalidateLayout`
   - `dinou export-static` soft navigations

4. **Do NOT inject into PPR `shell.html`:** Keep the `!genMeta.ppr` guard strictly in place. PPR routes persist a clean static `shell.html` and inject inline RSC dynamically during `handlePprResume()` (`core/ppr-runtime.js:1493-1504`) once dynamic holes finish streaming.

#### C. Lazy HTML re-composition after `revalidateLayout` (`dinou/core/handler.js:5223-5289`)
When `!isPprRoute` and `recomposedHtml` is produced from `layoutRscText` + `pageRscText`:
1. Compute `cacheMeta` from the active page & layout metadata (`pageCacheMode: "static"`, `layoutCacheMode: "static"`, `pageRevalidate`, `layoutRevalidate`).
2. Call `recomposedHtml = injectInlineRscIntoHtmlString(recomposedHtml, layoutRscText, pageRscText, true, cacheMeta)` **before** assigning `cachedItem.content = recomposedHtml` and calling `storage.set(htmlKey, recomposedHtml, updatedMeta)`.

#### D. Explicit revalidation (`dinou/core/cache-revalidate.js:1131-1180` and any fallback full-HTML path)
When `revalidatePage` / `revalidatePath` / `revalidateTag` regenerates a non-PPR route (`!isRoutePpr`):
1. In both branches (`composedFromCachedLayout` with `activeLayoutRscText` + `pageRscForCompose`, and `!hasActiveLayoutChain` with `pageRscForCompose`, plus any fallback branch producing `newHtml`):
   - Call `newHtml = injectInlineRscIntoHtmlString(newHtml, activeLayoutRscText, pageRscForCompose, hasActiveLayoutChain, cacheMeta)` **before** persisting `htmlKey` to storage.
2. Verify that `cacheMeta.pageRevalidate` and `cacheMeta.layoutRevalidate` match the route/layout config (preserving Check `#83` finite client ISR 1s TTL!).

#### E. Client hydration verification (`dinou/core/client.jsx` & `dinou/core/client-webpack.jsx`)
Verify both `fetchPage` (`~line 978-1055`) and `fetchLayout` (`~line 1200-1275`) when **both** `window.__DINOU_USE_STATIC__ === true` **and** `window.__DINOU_INLINE_RSC__ === true`:
1. Confirm `consumeInlineRscResponse("P")` and `consumeInlineRscResponse("L")` execute on initial hydration (`isInitialHydration && !version`) and return a `Response`-like stream **without** calling `fetch(...)`.
2. Confirm `applyPageCachePolicy(url, initPageMode, initPageReval)` and `applyLayoutCachePolicy(...)` properly register the hydrated page & layout into `pageCache` / `layoutCache` with their static mode and TTL (`revalidate` seconds):
   - Check `#23`: revisiting `/` or `/rigorous/hs` via normal `<Link>` hits `pageCache` (`0` RSC fetches), while `<Link fresh>` bypasses it.
   - Check `#31`: `refreshSlot` on unmounted static Page B + soft-nav back (`0` page RSC fetches).
   - Check `#83`: finite client ISR 1s TTL expires in client cache after 1s even when initially hydrated via inline RSC!
3. Confirm **`staticExport` (`dinou export-static`, Check `#103`)** works seamlessly:
   - Initial load of exported `index.html` hydrates directly from inline RSC (`0` `.rsc` fetches!).
   - Subsequent `<Link>` soft navigations still fetch static `page.rsc` / `layout.rsc` files normally.
4. Confirm **`_old` causal hydration (Checks `#77`, `#81`)** remains 100% green:
   - In fact, embedding RSC inline inside `index.html` makes initial hydration strictly atomic (HTML and RSC belong to the exact same snapshot — zero `_old` race possible on initial load!). Verify whether any check asserts specific network requests to `/____rsc_page_old_static____` on Tab A; inspect Checks `#77` & `#81` in `dinou-benchmark/scripts/verify.mjs` during validation.
5. Confirm **`csp-nonce.js` (Check `#100`)**:
   - `csp-nonce.js` stamps `nonce="..."` onto all `<script>` opening tags at HTTP delivery time on cached SSG/ISR/PPR HTML. Confirm 100% `<script>` coverage and `0` Chromium `securitypolicyviolation` events on SSG, PPR, and SSR.

### 1.3 Subtle Edge Cases to Audit for Change 1
- **Asymmetric chains (`Dynamic Layout -> Static Page` or `Static Layout -> Dynamic Page`, Checks `#37`, `#47`, `#48`, `#49`, `#56`):**
  - If an ancestor layout is dynamic (`hasDynamicLayoutConfig`), the route is rendered dynamically at request time (not cached as static `index.html`), so it already goes through the dynamic inline-RSC path (`handler.js:6654` / `7165`). Confirm `layoutCacheMode: "dynamic"` and `pageCacheMode: "static"` remain accurately emitted.
- **Routes with `no_layout` / `reset_layout` (Checks `#15`, `#64`, `#103`):**
  - When `hasLayoutSeg === false` (e.g., `no_layout` route), `injectInlineRscIntoHtmlString` must emit only `P` (not `L`), and `client.jsx` must not expect `L`.
- **CacheSlots inside static pages (`<DinouCacheSlot>` with `revalidate={1}` or `revalidate={0}`, Checks `#20`, `#27`, `#38`, `#42`, `#78`):**
  - When a cached static page contains a `revalidate={1}` slot that expires and re-composes `index.html`, confirm the freshly spliced slot JSX is reflected in BOTH the HTML and the newly injected inline `pageRscText` / `layoutRscText`!
  - In `cache-revalidate.js` (`onlyRefreshSlots` / `didSpliceOnlyPageSlots`), verify `pageRscForCompose` and `activeLayoutRscText` already contain the updated slot content before calling `injectInlineRscIntoHtmlString`.
- **Disk footprint of `.dinou/dist2`:**
  - Persisting inline RSC inside `dist2/index.html` will modestly increase `dist2` disk size (on `dinou-benchmark`, `dist2` is currently `10.63 MB`; expect `~12–14 MB`, still `~5×` smaller than Next.js's `80.4 MB` runtime dir).

---

## Change 2 — Deduplicate / Prune `<script type="importmap">` (Unified in `dev` & `prod`)

### 2.1 Current Behavior in `dinou@10.0.13`

Currently, identical ~75-line importmap generation blocks are copy-pasted across **5 files**:
- `dinou/node/dev.js:781-848`
- `dinou/node/bundle-dual-engine.js:351-430`
- `dinou/bun/build.js:375-454`
- `dinou/cloudflare/build.js:430-509`
- `dinou/deno/build.js:376-455`

For every entry in `clientManifest` (plus `link`, `client-redirect`, `slot`), each block emits `6–8` alias keys (`specifier`, `src/...`, `/src/...`, `./src/...`, `dinou/...`, `/dinou/...`, `./dinou/...`, plus `generateAllUrlVariants(...)`). On `dinou-benchmark`:
- Unique client chunks in `importmap`: **`28`**
- Total emitted keys: **`210`** (`7.5` aliases/file)
- Bytes injected into **every single HTML response**: **`19,903 B`**

Furthermore, inspecting the actual `dist2/*.rsc` payloads and `dist3/*.js` client bundles produced by `esbuild` on `dinou-benchmark` shows:
- RSC `I[...]` references already emit final browser URLs (e.g. `1:"/rigorous-ui-8b4263d1-DMA2NNSI.js"`, `1:"/dinouSlot-AWJUKOFX.js"`).
- `0` files in `dist3/*.js` import `src/...` or `dinou/...` bare specifiers.

### 2.2 Implementation Plan

1. **Create a single shared helper `dinou/core/import-map.js`:**
   - Replace all 5 duplicated importmap blocks (`node/dev.js`, `node/bundle-dual-engine.js`, `bun/build.js`, `cloudflare/build.js`, `deno/build.js`) with one shared function `buildImportMapHtml({ parsedClientManifest, projectRoot, isWebpackBuild, ... })`.
   - Guarantees **100% identical behavior across `dev` and all production targets**.

2. **Audit actual runtime consumers across all 3 bundlers (`esbuild`, `webpack`, `rollup`) + `dev` + `node_modules` `"use client"` packages (`#Z13` in `dinou-e2e`):**
   - Check `react-server-dom-esm/client` in `core/client.jsx`: how does `createFromFetch` / `createFromReadableStream` resolve module IDs from `I[id, chunks, name]` in:
     1. `esbuild` (`dev` and `build`)
     2. `rollup` (`dev` and `build`)
     3. `webpack` (already skips `importmap` via `!isWebpackBuild`)
     4. Third-party `"use client"` packages from `node_modules` (e.g. Tailwind / UI libraries)
     5. Dynamic `React.lazy()` chunks (Check `#97`)
     6. `dinou export-static` (Check `#103`) and compiled VFS binaries (Check `#104`)
   - **Rule for pruning:**
     - **Case A (if `react-server-dom-esm` always receives resolved `/chunk-HASH.js` URLs in both `esbuild` and `rollup`):** Only include a specifier in `imports` if a module ID in `clientManifest` or a chunk import is actually a bare/non-URL specifier (not starting with `/` or `./` or `http`). If `Object.keys(imports).length === 0`, emit `importMapHtml = ""` (**saves the full `19.9 KB`!**).
     - **Case B (if any bundler/mode still emits a relative/bare specifier in Flight or client ESM):** Emit **at most 1 canonical key per unique module** — the exact specifier string emitted in `clientManifest` / Flight — never 7.5 speculative path variants (`src/...`, `/src/...`, `./src/...`, `dinou/...`, `file:///...`). That still cuts `19.9 KB` → **`~2.0–2.5 KB`** (**saves `~17.5 KB` per HTML response**).

3. **Test explicitly:**
   - All 3 bundlers (`esbuild`, `webpack`, `rollup`) in both `dev` (HMR + cold start) and `prod` (`build` + `start`).
   - Check `#97` (`React.lazy()` code splitting), `#100` (strict CSP nonce), `#103` (`export-static`), `#104` (compiled Node/Bun/Deno binaries), and `dinou-e2e` `#Z13` (`node_modules` `"use client"`).

---

## Change 3 — Remove Inline `window.__DINOU_LAYOUTS__` from HTML (100% Unified in `dev` & `prod`)

### 3.1 Current Behavior in `dinou@10.0.13`

`window.__DINOU_LAYOUTS__ = [...]` is currently injected inline as a `<script>` in **every HTML document** across 8 separate call sites:
- `core/handler.js:5234`, `5690-5691`, `6609`, `6896`, `7387`
- `core/cache-revalidate.js:1096-1097`
- `core/ppr-runtime.js:1143-1150`

On `dinou-benchmark` (`96` layouts), this adds **`10,210 B` (`10.0 KiB`)** of static routing metadata to **every single HTML response** on every route, even though the layout list only changes when files are added/removed in `src/`.

### 3.2 Unified `dev` + `prod` Architecture (Zero Dev/Prod Disparity)

**Design principle:** Do **NOT** inline `window.__DINOU_LAYOUTS__` in `dev` while bundling it in `prod`. Both `dev` and `prod` must use the **exact same client delivery path**.

#### Recommended Design: Generated `.dinou/routes/dinou-layouts.js` Imported by the Client Entry
1. **Generate `.dinou/routes/dinou-layouts.js`** using `discoverLayoutsFromFs(srcDir, fs)` (the exact same function already used in `node/bundle-dual-engine.js:432`, `bun/build.js:456`, `cloudflare/build.js:511`, `deno/build.js`):
   ```js
   // Auto-generated by Dinou — do not edit manually
   export const DINOU_LAYOUTS = [ /* sorted layout descriptors */ ];
   ```
   - **During `build`** (`esbuild`, `webpack`, `rollup` client build, prior to compiling `main.js`): write `.dinou/routes/dinou-layouts.js` once before running the client bundler.
   - **During `dev`** (`node/dev.js` / `esbuild/dev.js` / `webpack` / `rollup`):
     - Write `.dinou/routes/dinou-layouts.js` at dev startup (before initial client bundle).
     - Whenever the dev filesystem watcher detects an `add` / `unlink` / `rename` of a layout file (`layout.*`, `reset_layout`, `no_layout`) or directory in `src/`, re-run `discoverLayoutsFromFs(srcDir, fs)` and write `.dinou/routes/dinou-layouts.js` **only if the serialized JSON actually changed** (avoiding unnecessary rebuilds on normal component edits!).
     - Because `main.js` imports `.dinou/routes/dinou-layouts.js`, modifying it automatically triggers the normal incremental client rebuild/HMR pipeline in `dev` — using the **exact same import path as production**!
2. **Consume `DINOU_LAYOUTS` in `core/client.jsx` and `core/client-webpack.jsx`:**
   - Replace:
     ```js
     const rawLayouts = (typeof window !== "undefined" && window.__DINOU_LAYOUTS__) || ["", "docs"];
     ```
   - With:
     ```js
     import { DINOU_LAYOUTS } from ".../.dinou/routes/dinou-layouts.js"; // resolved via bundler alias e.g. "virtual:dinou-layouts" or ".dinou/routes/dinou-layouts.js"
     const rawLayouts =
       (typeof window !== "undefined" && Array.isArray(window.__DINOU_LAYOUTS__) && window.__DINOU_LAYOUTS__) ||
       DINOU_LAYOUTS ||
       ["", "docs"];
     ```
   - Keeping the `window.__DINOU_LAYOUTS__` fallback preserves 100% backward compatibility with any custom tests or external scripts that might inspect or override it, while emitting **zero bytes** in HTML!
   - *Tip for clean bundler resolution across `esbuild`, `webpack`, and `rollup`:* Use a concrete file path generated at `<projectRoot>/.dinou/routes/dinou-layouts.js` plus a tiny bundler alias (`"dinou/generated-layouts"` → `<projectRoot>/.dinou/routes/dinou-layouts.js`) in all 3 bundler configs (`esbuild`, `webpack`, `rollup`) so `core/client.jsx` and `core/client-webpack.jsx` inside `node_modules/dinou` can cleanly `import { DINOU_LAYOUTS } from "dinou/generated-layouts";` without fragile relative paths.
3. **Remove inline `window.__DINOU_LAYOUTS__ = ...` injections from HTML generation:**
   - Remove the inline script emission in `core/handler.js` (`5234`, `5690-5691`, `6609`, `6896`, `7387`), `core/cache-revalidate.js` (`1096-1097`), and `core/ppr-runtime.js` (`1143-1150`).
   - **Keep `globalThis.__DINOU_LAYOUTS__` on the server!** Server-side routing, `handler.js:getDiscoveredLayouts()`, and `cache-revalidate.js` still need `globalThis.__DINOU_LAYOUTS__` in server bundles (`node`, `bun`, `cloudflare`, `deno`). Only the **client HTML inline `<script>`** is removed.

### 3.3 Impact & Edge Cases for Change 3
- **Client JS bundle delta:** On `dinou-benchmark` (`96` layouts = `10.2 KB` raw JSON with repetitive `/rigorous/cube/...` prefixes), gzipping inside `main-*.js` adds only **~`0.7–1.0 KiB` gzip** (one-time browser-cached asset!) while eliminating **`10.2 KB` raw** from **every single HTML response** across all 167 routes!
- **Dev HMR latency:** Since `.dinou/routes/dinou-layouts.js` is only rewritten when the serialized layout list changes, editing `page.tsx` (as in `scripts/hmr.mjs`) touches `0` extra files → **zero regression on HMR speed**.
- **Verify:**
  - Adding a new `layout.tsx` or `no_layout` in `dev` updates the client router's layout list cleanly.
  - All 3 bundlers (`esbuild`, `webpack`, `rollup`), `export-static` (`#103`), compiled binaries (`#104`), and `error.tsx` hydration (`#25`, `#74`, `#95`) continue to recognize all layout boundaries identically.

---

## Change 4 — Fast-Path `Buffer` + `Content-Length` Delivery for Complete Cached HTML Responses

### 4.1 Current Behavior in `dinou@10.0.13`

In `core/handler.js:5693`, cached static/ISR HTML hits call:
```js
bridge.end(content);
return bridge.toResponse();
```
This wraps the already-complete HTML string in a Web `Response` without `Content-Length`. Then `core/http-adapter.js:252` (`sendWebResponseToNode`) always streams `webResponse.body.getReader()` chunk-by-chunk via `await reader.read()` → `res.write(chunk)` → `res.end()`. Because `Content-Length` is unset, Node's `http.ServerResponse` sends `Transfer-Encoding: chunked` on every static HTML cache hit, paying:
- Web `ReadableStream` allocation + `getReader()` + async promise ticks per request
- UTF-8 encoding on every hit
- HTTP/1.1 chunked transfer framing overhead

### 4.2 Implementation Plan

1. **Attach a raw pre-encoded `Buffer` fast-path symbol on non-streaming `Response`s:**
   - Define an internal symbol (e.g. `export const DINOU_RAW_BODY = Symbol.for("dinou.rawResponseBody");`) in `core/http-adapter.js`.
   - In `ResponseBridge.toResponse()` (when the response body is a complete `string` or `Buffer`/`Uint8Array`, not a `ReadableStream` and not `HEAD` / empty):
     - Encode to `Buffer` (`Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8")`).
     - Attach `response[DINOU_RAW_BODY] = buf`.
     - If `headers` does not already have `Content-Length` and does not have `Content-Encoding` (other than `identity`), set `Content-Length` to `String(buf.byteLength)`.
     - *(Note: If `csp-nonce.js` transforms the HTML response on a route with a per-request CSP nonce header, `csp-nonce.js` returns a new streaming/transformed `Response` without `DINOU_RAW_BODY`, so it naturally stays on the streaming path!)*
2. **Optional in-memory `Buffer` caching on `FileSystemStorage` / memory cache hits:**
   - When `storage.get(htmlKey)` serves an unmodified static `index.html` from RAM cache and `content` is unchanged (no post-processing replacements — which becomes the 100% common case once Change 3 removes the `window.__DINOU_LAYOUTS__` fallback `.replace("</head>", ...)`!), cache the UTF-8 `Buffer` alongside the string in the storage memory entry (invalidated automatically whenever `storage.set()` / `storage.delete()` updates that key).
   - That eliminates even the per-request `Buffer.from(html, "utf8")` allocation on static cache hits!
3. **Fast-path write in `sendWebResponseToNode(webResponse, res)` (`core/http-adapter.js:240-260`):**
   - Remember lines `167-190` already detect `hasMiddlewareCompression` and strip `Content-Length` when an upstream compression middleware (`gzip`/`br`) is active (Check `#94`).
   - Right before the `webResponse.body.getReader()` branch (line `252`):
     ```js
     const rawBuf = webResponse[DINOU_RAW_BODY];
     if (rawBuf && !hasMiddlewareCompression) {
       if (res.destroyed || res.writableEnded) return;
       if (!res.getHeader("content-length")) {
         res.setHeader("Content-Length", String(rawBuf.byteLength));
       }
       res.end(rawBuf);
       return;
     }
     ```
   - When `hasMiddlewareCompression` is `true` (e.g. Check `#94` gzip/br middleware), fall through or write `rawBuf` without `Content-Length` (`res.end(rawBuf)` without setting `Content-Length` works with Express/Node compression middlewares too — verify Check `#94` explicitly!).
4. **Bun / Deno / Cloudflare / Netlify adapters:**
   - Standard `new Response(buf, { status, headers })` with `Content-Length` set works natively on `Bun.serve`, `Deno.serve`, Cloudflare Workers, and Netlify Functions too — giving `Bun.serve` a pre-sized fixed-length `Uint8Array` response with zero extra branching.

### 4.3 Safety Invariants to Preserve for Change 4
- **`HEAD` requests (Check `#85`):** Strictly `0`-byte body (`res.end()`), exact status and headers (`Content-Length` may be preserved per RFC 9110 §9.3.2, body MUST be empty).
- **Streaming gzip / brotli (Check `#94`):** Must NEVER emit an uncompressed `Content-Length` when compression middleware is active, and PPR/SSR/SSE streams MUST continue flushing chunks incrementally without buffering.
- **CSP nonce streaming (Check `#100`):** Must NEVER bypass `csp-nonce.js` stamping on cached SSG/ISR/PPR responses when `Content-Security-Policy` contains a `nonce-...`.
- **Cache invalidation:** If a pre-encoded `Buffer` is cached alongside `cachedItem.content`, any `storage.set(key, ...)` or `storage.delete(key)` MUST overwrite/evict the cached `Buffer` atomically so stale bytes can never be served.

---

## Verification & Rollout Checklist

### Phase A — Inside the `dinou` Repository
1. Run full unit & integration test suite (`dinou-e2e`):
   - All **3 bundlers** (`esbuild`, `webpack`, `rollup`) in both `dev` and `build`/`start`
   - Dev watcher test: add/remove a `layout.tsx` live in `dev` and verify `DINOU_LAYOUTS` updates without restarting
   - `node_modules` `"use client"` test (`#Z13`) — verify `<script type="importmap">` pruning breaks nothing
   - `export-static` + compiled executables (`Node` / `Bun` / `Deno`) + `Cloudflare` / `Netlify` adapters
   - Verify via Playwright network monitor on a pure SSG page that initial hydration makes **`0` requests to `/____rsc_page_static____` and `0` requests to `/____rsc_layout_static____`**!
2. Inspect `curl -i http://localhost:<port>/` on a production SSG page:
   - `Content-Length` header present (no `Transfer-Encoding: chunked`)
   - Contains `window.__DINOU_INLINE_RSC__=true`, `__DINOU_RSC_P__`, `__DINOU_RSC_L__`
   - Contains **no** `window.__DINOU_LAYOUTS__` inline array
   - Contains **no** redundant 7.5× `importmap` aliases (empty or minimal canonical entries only)

### Phase B — Validation on `dinou-benchmark` (Before & After Publishing `dinou@10.0.14`)
1. Test against `dinou-benchmark` (`verify.mjs`):
   - **Standard 100 checks (`#1–#100`):** `100 / 100 PASS` (`--runs=5` = `500 / 500`, `0` flaky), paying special attention to:
     - `#16`, `#36` (lazy HTML re-composition after `revalidateLayout` + `0` hydration errors)
     - `#23`, `#31` (client `pageCache` deduplication & `slotOverrideCache`)
     - `#25`, `#74`, `#95` (`error.tsx` & `<title>` hoisting)
     - `#77`, `#81` (causal `_old` hydration & mid-ISR status transitions)
     - `#83` (client router coherence & finite 1s static ISR client TTL)
     - `#85` (RFC 9110 `HEAD` empty body & custom headers)
     - `#94` (graceful `SIGTERM` & streaming `gzip`/`br` without mismatched `Content-Length`)
     - `#97` (`React.lazy()` split chunks)
     - `#100` (strict per-request CSP `nonce` on cached PPR + SSG + SSR with `100%` `<script>` coverage & `0` violations)
   - **Opt-in Dinou-Core checks (`#101–#105`):** `--only=dinou --dinou-core=only` (`5 / 5 PASS`, specifically `#103` `export-static` and `#104` compiled binaries).
2. Publish `dinou@10.0.14` to npm.
3. Bump `dinou` to `10.0.14` in `dinou-benchmark` (`bench.config.mjs`, `apps/dinou/package.json`, `pnpm shared`, `pnpm install`), commit & push, and run the full droplet benchmark suite (`bench.mjs`, `verify.mjs --runs=5`, `diagnose-timeouts.mjs`, and Bun `build:bun:pure:compile` bonus).
