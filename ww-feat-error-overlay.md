# Feature: Dinou Dev Build Error Overlay (`10.2.0`)

## Summary

Previously, when a compilation or syntax error occurred during `dinou dev` (in Esbuild, SWC, Rollup, Webpack, RSC `ctxA`, SSR `ctxB`, PostCSS/Tailwind, `tsconfig.json`, or `dinou.config.*`), the error was only logged to the terminal. Because Dinou preserves the last valid bundle on disk (`write: false` in `ctxA`/`ctxB` and in-memory client bundles), the browser silently kept rendering the stale working page — even across `F5` reloads — giving zero visual feedback in the browser.

This feature adds a zero-dependency **Dinou Dev Build Error Overlay** across all three client bundlers (**Esbuild**, **Rollup**, and **Webpack**) and all server/config pipelines in `dinou dev`:

- Displays an isolated **Shadow DOM** error overlay (`#dinou-dev-build-error-overlay`) directly in the browser on compilation errors, with source badge (`Client Bundle`, `RSC / Server`, `SSR Engine`, `CSS / Tailwind`, `tsconfig.json`, `dinou.config`), clickable-style `file:line:column` location pill, syntax-highlighted code frame with caret pointer (`^`), **Copy**, **Dismiss** (`Esc`), and structured `console.error` output.
- **Multi-error pagination (`← 1 / N →`)**: when multiple distinct errors exist across compiler passes (e.g. an `"rsc"` file + a `"client"` file) or within a single Esbuild/Webpack compilation, the overlay header shows compact `← 1 / N →` pagination controls (also navigable via `ArrowLeft` / `ArrowRight` keys), while automatically deduplicating duplicate errors emitted at the same `file:line:column` by Client and SSR passes.
- **Minimizable floating pill on Dismiss (`Esc`)**: clicking **Dismiss** or pressing `Escape` hides the full-screen modal so you can inspect the running app, leaving a sleek interactive rose badge (`1 Build Error` / `N Build Errors`, `#dinou-reopen-btn`) in the bottom-left corner to reopen the overlay at any time; fixing all errors removes the badge automatically.
- **Persists across `F5` reloads and newly opened tabs** while the error remains active, via immediate WebSocket replay on client connection.
- **Auto-dismisses** the instant all failing build sources compile cleanly (`build-ok`), without requiring a manual refresh.
- **Zero production footprint (`0 B`) & hydration-safe mounting:** Esbuild and Rollup emit `/__hmr_client__.js` only in dev, and `client-webpack.jsx` loads `dev-error-overlay.js` dynamically strictly inside its `process.env.NODE_ENV !== "production"` guard. In the browser, mounting into `document.body` waits for `body[data-hydrated="true"]` (with a `1000ms` safety fallback) so `F5` replays never interfere with `hydrateRoot(document, app)`.
- **Opt-out & secret protection:** Setting `DINOU_DEV_OVERLAY=false` (or `0`) disables the overlay unconditionally (useful for CI/E2E runs), and `buildCodeFrame()` refuses to read `.env*` files or paths outside `projectRoot`.
- **Startup syntax error fallback**: if `dinou dev` starts with a pre-existing syntax error before any valid `rscModule`/`ssrModule` exists, HTTP HTML requests return a matching 500 error page connected to the HMR WebSocket that reloads automatically as soon as the error is fixed.

---

## Architecture & HMR Protocol

### WebSocket Messages

Two new HMR message types are added alongside `reload`, `style-update`, `rsc-update`, and `update`:

1. **`{ type: "build-error", error: FormattedDevBuildError, errors: FormattedDevBuildError[] }`**
   - Sent immediately when any tracked build source fails. `errors` contains all unique active errors (most recently failing source first, deduplicated by `file:line:column`), while `error` mirrors `errors[0]` for backward compatibility.
   - Replayed automatically to newly connecting WebSocket clients whenever `globalThis.__DINOU_DEV_BUILD_ERRORS__` (or `globalThis.__DINOU_DEV_BUILD_ERROR__`) is non-empty (ensuring `F5` reloads and new tabs display the overlay immediately with full pagination).
   - `FormattedDevBuildError` shape:
     ```ts
     {
       title: "Dinou Build Error",
       source: string,     // e.g. "RSC / Server" | "SSR Engine" | "Client Bundle" | "CSS / Tailwind" | "tsconfig.json" | "dinou.config"
       sourceKey: string,  // "rsc" | "ssr" | "client" | "css" | "tsconfig" | "config"
       message: string,    // ANSI-stripped error message
       file: string,       // workspace-relative forward-slash path (remapped from .dinou/swc/ when applicable)
       line: number,       // 1-based line (0 if unavailable)
       column: number,     // 1-based column (0 if unavailable)
       frame: string,      // disk code frame (or bundler frame fallback), ANSI-stripped
       stack: string,      // fallback stack trace when no frame is available
       timestamp: number,
     }
     ```
2. **`{ type: "build-ok" }`**
   - Sent only when `devBuildErrors.size` transitions back to `0` (all failing sources compiled cleanly).
   - Dismisses `#dinou-dev-build-error-overlay` and logs `[Dinou Dev] Build error resolved.` to the browser console.

### Per-Source Error State (`devBuildErrors` Map)

`dinou/node/dev.js` tracks active build errors in a `Map<string, FormattedDevBuildError[]>` keyed by build source (`"rsc"`, `"ssr"`, `"client"`, `"css"`, `"tsconfig"`, `"config"`):

- **Flattened multi-error list (`getActiveDevBuildErrors()`):** Iterates `devBuildErrors` from most recently updated source to oldest, flattens each source's error list, and deduplicates via `dedupeDevBuildErrors()` so every unique `file:line:column` appears once (with the most recently introduced error as slide `1 / N`).
- **No premature dismissal:** If `"rsc"` has a syntax error and the user edits a CSS or `"use client"` file (so `"client"` / `"css"` succeeds), `clearDevBuildError("client")` sees `"rsc"` is still in `devBuildErrors` and keeps the overlay active until `"rsc"` actually succeeds.
- **Same-location deduplication across Client & SSR passes:** When a `"use client"` (or shared) file fails in both the Client bundle (`"client"`) and the SSR engine (`"ssr"`) at the exact same `file:line:column`, `reportDevBuildError()` checks whether every error reported by that source is already covered by another source in `devBuildErrors`. If so, it stores the source behind existing sources and skips re-broadcasting whenever the deduplicated active location signature is unchanged — avoiding flicker between `Client Bundle` and `SSR Engine` cards and preventing duplicate `console.error` logs in browser DevTools, while still dropping individual fixed errors when a multi-error build shrinks from 2 errors to 1. Likewise, `clearDevBuildError()` suppresses redundant `build-error` broadcasts during the ~15ms window between `"client"` and `"ssr"` recovering on the same location, while immediately updating the overlay when the active error list changes.
- **No spurious reloads during broken builds:** `flushPendingBroadcasts()` clears pending `reload`, `style-update`, and `rsc-update` flags and returns early whenever `devBuildErrors.size > 0`.
- **No TDZ on cold start:** `clientBundlerHandle`, `clientBundlerPromise`, `devBuildErrors`, `reportDevBuildError`, and `clearDevBuildError` are declared *before* `doInitialBuild()` runs.
- **No double-reporting:** `rebuildRscEngine()` and `rebuildSsrEngine()` mark caught errors with `err.__dinouBuildErrorReported = true` so `doRebuildBatch()`'s `catch` block only reports errors not already captured by those helpers.

---

## Files Created & Modified

### New Files

1. **`dinou/core/dev-error-overlay.js`**
   - Exports `showDinouBuildErrorOverlay(errorOrErrors)` and `clearDinouBuildErrorOverlay()`, and attaches `window.__DINOU_DEV_OVERLAY__ = { show, clear }`.
   - Accepts either a single error object or an array of errors. When `errors.length > 1`, renders compact `← 1 / N →` pagination buttons (`#dinou-prev-btn`, `#dinou-pager-count`, `#dinou-next-btn`) in the header with wrap-around navigation and `ArrowLeft` / `ArrowRight` keyboard shortcuts.
   - Deduplicates browser `console.error` output per active error session (`dinouLoggedErrorKeys`) so adding or fixing one error in a multi-error session never re-spams already-logged errors.
   - Renders into a fixed full-viewport host `<div id="dinou-dev-build-error-overlay">` using an open Shadow DOM root (`z-index: 2147483647`) so host app CSS (Tailwind, resets, dark/light themes) can never break overlay styling.
   - Highlights both standard `> line | ...` + `| ^^^` frames and SWC box frames (`│` / `|` followed by `·` / `:` carets).
   - Supports **Copy** (clipboard, copying the currently viewed error) and **Dismiss** button / `Escape` key, which minimizes the overlay into an unobstructed bottom-left floating badge (`#dinou-reopen-btn`, `"1 Build Error"` / `"N Build Errors"`) that reopens the modal at the last active slide when clicked, and disappears completely on `build-ok`.
   - Hydration-safe mount gate: delays DOM insertion until `document.body.getAttribute("data-hydrated") === "true"` (polling every `50ms`, max `1000ms` fallback), canceling the timer cleanly if `build-ok` arrives first.
   - Zero external dependencies.

2. **`dinou/core/format-dev-build-error.js`**
   - Exports `stripAnsi`, `mapSwcMirrorToSource`, `toDisplayPath`, `buildSingleLineFrame`, `buildCodeFrame`, `getDevBuildErrorLocationKey`, `dedupeDevBuildErrors`, `formatDevBuildErrors`, `formatDevBuildError`, and `renderStartupBuildErrorHtml`.
   - `formatDevBuildErrors(err, { source, projectRoot, maxErrors = 20 })` formats all errors in multi-error Esbuild (`err.errors[]`) and Webpack (`statsJson.errors[]`) results and deduplicates them by location; `formatDevBuildError()` remains as a backward-compatible wrapper returning `[0]`.
   - `buildCodeFrame()` confines disk reads strictly inside `projectRoot` (via `path.resolve` + `fs.realpathSync`) and blocks `.env*` files so secrets can never leak into code frames.
   - `renderStartupBuildErrorHtml(errorOrErrors, { hmrPort, isWebpack })` renders matching `← 1 / N →` pagination when multiple startup errors exist, and compares incoming `build-error` timestamps against `renderedTs` so the initial WS replay on connect never triggers a reload loop.

### Modified Files

3. **`dinou/esbuild/react-refresh/esm-hmr-plugin.js`** & **`dinou/rollup/react-refresh/rollup-plugin-esm-hmr.js`**
   - Read `dinou/core/dev-error-overlay.js`, strip `export ` before `function` declarations (`.replace(/\bexport\s+(?=function\b)/g, "")`), and prepend it inline to `/__hmr_client__.js` so no extra HTTP request or bundler resolution is needed.

4. **`dinou/esbuild/react-refresh/esm-hmr/client.js`** & **`dinou/rollup/react-refresh/esm-hmr/client.js`**
   - Handle `data.type === "build-error"` (`window.__DINOU_DEV_OVERLAY__?.show(data.error)`), `data.type === "build-ok"` (`window.__DINOU_DEV_OVERLAY__?.clear()`), and clear the overlay on `data.type === "reload"`.
   - Intentionally do **not** dismiss an active build error on `update` or `style-update` (only `build-ok` or `reload`).

5. **`dinou/esbuild/react-refresh/esm-hmr/server.js`** & **`dinou/rollup/react-refresh/esm-hmr/server.js`**
   - Inside `EsmHmrEngine.connectClient(client)`: if `globalThis.__DINOU_DEV_BUILD_ERROR__` is set and `client.readyState === WebSocket.OPEN`, immediately send `{ type: "build-error", error: globalThis.__DINOU_DEV_BUILD_ERROR__ }`.

6. **`dinou/core/client-webpack.jsx`**
   - Dynamically imports `import(/* webpackMode: "eager" */ "./dev-error-overlay.js")` strictly inside the existing `if (process.env.NODE_ENV !== "production" && ...)` WebSocket block so Webpack production builds tree-shake it to **0 B**.
   - Handles `msg.type === "build-error"`, `msg.type === "build-ok"`, and clears overlay on `msg.type === "reload"` inside the `parsed.type === "dinou-hmr"` listener.

7. **`dinou/esbuild/helpers-esbuild/swc-disk-cache.js`**
   - Adds optional `options = {}` parameter to `transformToDisk(srcPath, projectRoot, options)` and `syncAllSwcFiles(srcDir, projectRoot, options)` invoking `options.onTransformError(err, normSrc, targetPath)` when SWC fails (while keeping the existing fallback behavior intact for unimported/orphan files).

8. **`dinou/esbuild/dev.js`**
   - Accepts `options.onBuildError` and `options.onBuildSuccess`.
   - Tracks `recentSwcErrors` keyed by normalized mirror path (populated during both `syncAllSwcFiles` and incremental `drainRebuildQueue`, cleared when a file transforms cleanly).
   - When `currentCtx.rebuild()` fails on a `.dinou/swc/...js` file that also failed SWC, `resolveClientBuildError(err)` surfaces the real SWC error tagged with `__dinouIsSwcError = true` and `__dinouSourceFile = srcPath` (avoiding misleading TS-in-JS esbuild errors when raw TSX was written to the `.js` mirror).
   - Calls `onBuildError(..., "client")` / `onBuildSuccess("client")` in `createEsbuildContext()` and `drainRebuildQueue()`, and `onBuildError(err, "css")` / `onBuildSuccess("css")` in `refreshStyles()`.

9. **`dinou/node/dev.js`**
   - Imports `{ formatDevBuildError, renderStartupBuildErrorHtml } from "../core/format-dev-build-error.js"`.
   - Adds `devBuildErrors`, `isDevOverlayDisabled()` (`DINOU_DEV_OVERLAY=false|0`), `getActiveDevBuildErrors()`, `reportDevBuildError(source, err)`, `clearDevBuildError(source)`.
   - Wires `reportDevBuildError` / `clearDevBuildError` into:
     - `rebuildRscEngine()` (`"rsc"`)
     - `rebuildSsrEngine()` (`"ssr"`)
     - `doRebuildBatch()` `catch` fallback (`"rsc"`, only if `!err?.__dinouBuildErrorReported`)
     - `startEsbuildDev({ ..., onBuildError, onBuildSuccess })` (`"client"` & `"css"`, where `"client"` success also clears `"css"`)
     - Rollup watcher `BUNDLE_END` (`clearDevBuildError("client")`) and `ERROR` (`reportDevBuildError("client", event.error)`)
     - Webpack `compiler.hooks.done` (`stats.hasErrors()` → `reportDevBuildError("client", firstErr)` else `clearDevBuildError("client")`) + `devServer.webSocketServer.implementation.on("connection", ...)` replay on connect
     - `triggerTsconfigReload()` (`"tsconfig"`) and `triggerDinouConfigReload()` (`"config"`)
   - Guards `flushPendingBroadcasts()` when `devBuildErrors.size > 0`.
   - Wraps `parseExports()`, `transformServerFunctions()`, and `buildSsrServerReferenceModule()` inside `clientReferencesPlugin`, `serverReferencesPlugin`, and `serverReferencesPluginSsr` with `toEsbuildPluginError(err, args.path, loadedCode)` (caught outside `getCachedFileTransform` so errors are never cached). Returning structured esbuild `{ errors: [{ text, location: { file: args.path, line, column, lineText } }] }` instead of throwing prevents esbuild from blaming the internal caller `.dinou/node-dev/route-modules.mjs` and ensures Client/SSR/RSC errors on the same `"use client"` or `"use server"` file deduplicate cleanly.
   - Adds cold-start HTML fallback in the HTTP request handler when `(!rscModule || !fs.existsSync(rscOutfile) || (!ssrModule && !fs.existsSync(ssrOutfile))) && globalThis.__DINOU_DEV_BUILD_ERROR__ && !pathname.startsWith("/____rsc_")`.

> **Note for main `dinou` repo:** Check whether Bun/Deno dev servers (if separate from `dinou/node/dev.js`) should receive the same `devBuildErrors` wiring and `format-dev-build-error.js` import. Also ensure `dinou/core/dev-error-overlay.js` and `dinou/core/format-dev-build-error.js` are included in the published npm package / eject file list if an explicit manifest is used.

---

## Suggested Test Plan for `dinou-e2e`

### A. Unit Tests (`format-dev-build-error.js` & HMR Replay)
1. **Esbuild syntax error**: real `esbuild.build()` failure → verifies workspace-relative `file`, 1-based `line` & `column`, disk code frame with `>` highlight and aligned `^` caret, and zero ANSI codes.
2. **SWC syntax error (Windows ASCII `,-[` & Unix Unicode `╭─[`)**: verifies both formats parse `file`, `line`, exact caret-inferred `column`, ANSI-free message, and disk code frame.
3. **SWC mirror remapping**: Esbuild error pointing at `.dinou/swc/src/components/Demo.js` maps to `src/components/Demo.tsx` and produces an accurate frame (and falls back to `location.lineText` if mirror line numbers diverged from original source).
4. **Rollup / PostCSS / Webpack / Generic errors**: verifies each shape extracts `source`, `file`, `line`, `column`, `message`, and `frame` (including Webpack string `loc: "10:4-12"` not being misclassified as Rollup).
5. **HMR `connectClient` replay**: verifies both Esbuild and Rollup `EsmHmrEngine.prototype.connectClient` send `{ type: "build-error", error }` immediately when `globalThis.__DINOU_DEV_BUILD_ERROR__` is set, and send nothing when `null`.
6. **Startup HTML loop guard**: verifies `renderStartupBuildErrorHtml` embeds `renderedTs` so initial WS replay does not loop, and reloads on `build-ok` / `reload`.
7. **Security & opt-out**: verifies `buildCodeFrame()` returns `""` for `.env`, `.env.local`, and files outside `projectRoot`, and verifies `DINOU_DEV_OVERLAY=false` suppresses `build-error` broadcasts and overlay mounting.

### B. Playwright E2E Tests (across Esbuild, Rollup, and Webpack where applicable)
1. **Client Component syntax error → overlay → auto-dismiss**:
   - Start `dinou dev` on a clean app and open the page in Playwright.
   - Write a syntax error (e.g. `const broken = ;`) into a `"use client"` component.
   - Assert `#dinou-dev-build-error-overlay` appears automatically (no reload needed), and its Shadow DOM displays `"Dinou Build Error"`, the relative file path + line number, and the broken code line.
   - Reload the page (`page.reload()`): assert `#dinou-dev-build-error-overlay` reappears immediately after reload (testing WS replay persistence).
   - Press `Escape` (or click Dismiss): assert the modal closes and the bottom-left floating reopen badge (`#dinou-reopen-btn`) appears inside `#dinou-dev-build-error-overlay` without blocking clicks on the underlying app; click `#dinou-reopen-btn` and assert the full modal reopens cleanly.
   - Restore the valid file and save: assert `#dinou-dev-build-error-overlay` (including the floating badge if minimized) is completely removed from the DOM, the page renders cleanly, and Fast Refresh / HMR resumes normally.
   - *(Optional assertion)*: Verify only a single `[Dinou Build Error]` console error is emitted per broken save (deduplicated across Client + SSR passes at the same `file:line:column`).
2. **Server Component (`src/page.jsx`) syntax error → overlay → auto-dismiss + RSC refresh**:
   - Introduce a syntax error in a Server Component (`src/page.jsx`).
   - Assert `#dinou-dev-build-error-overlay` appears with source badge `"RSC / Server"` and the exact file/line.
   - Verify `page.reload()` still shows the overlay (rather than silently showing stale SSR HTML).
   - Fix `src/page.jsx` with a new visible text marker and save: assert the overlay closes automatically (`build-ok`) AND the new text renders via `rsc-update` (and Server Functions still work with zero `ERR_MODULE_NOT_FOUND`).
3. **Multi-error pagination (`← 1 / N →`) & non-premature dismissal**:
   - Break a `"use client"` component (`"client"` + `"ssr"` active → single deduplicated error, no pager shown).
   - Keep it broken and break a pure Server file (e.g. `src/layout_functions.js` or `src/page.jsx`) → assert `#dinou-pager-count` appears showing `"1 / 2"` on the Server error, clicking `#dinou-next-btn` (or pressing `ArrowRight`) navigates to `"2 / 2"` showing the Client component error, and `ArrowLeft` / `#dinou-prev-btn` navigates back to `"1 / 2"`.
   - Fix the Server file while the Client file is still broken → assert the overlay remains visible with the pager removed, showing the Client component error.
   - Fix the Client file → assert overlay closes automatically (`build-ok`).
4. **Cold-start syntax error recovery**:
   - Introduce a syntax error *before* starting `dinou dev`.
   - Start `dinou dev` and navigate to `/`: assert HTTP 500 response renders `"Dinou Build Error"` with file/line/code frame (not `"Cannot read properties of null"`), and does **not** reload-loop.
   - Fix the file on disk → assert the browser automatically reloads and renders the healthy page (HTTP 200).
5. **CSS / Tailwind syntax error**:
   - Introduce an invalid CSS block in `src/app.css` → assert overlay shows the CSS error → fix `src/app.css` → assert overlay auto-dismisses and styles apply.
6. **Zero hydration interference & production footprint**:
   - Trigger an active build error, reload (`page.reload()`), assert overlay appears **after** `body[data-hydrated="true"]` with zero React hydration mismatch console errors.
   - Start `dinou dev` with `DINOU_DEV_OVERLAY=false`, introduce a syntax error, assert `#dinou-dev-build-error-overlay` is NOT mounted.
   - Verify production builds (Esbuild, Rollup, Webpack) contain zero occurrences of `dinou-dev-build-error-overlay`.

---

## Suggested `CHANGELOG.md` Entry (`10.2.0`)

```markdown
## [10.2.0] - 2026-12-13

### Added

- **Dev Build Error Overlay in the browser (`dinou dev`)**:
  - Added a zero-dependency Shadow DOM build error overlay (`dinou/core/dev-error-overlay.js`) and unified multi-bundler error formatter (`dinou/core/format-dev-build-error.js`) supporting **Esbuild**, **Rollup**, **Webpack**, **SWC**, **PostCSS/Tailwind**, **RSC (`ctxA`)**, **SSR (`ctxB`)**, **`tsconfig.json`**, and **`dinou.config.*`**.
  - Broadcasts `{ type: "build-error", error, errors }` and `{ type: "build-ok" }` over the dev HMR WebSocket so compilation/syntax errors appear immediately in the browser with file/line/column location, highlighted code frame, multi-error pagination (`← 1 / N →` + `ArrowLeft`/`ArrowRight` shortcuts), Copy, minimizable floating reopen badge on Dismiss (`Esc`), exact source-location reporting from RSC/SSR `onLoad` plugins (avoiding `.dinou/node-dev/route-modules.mjs` caller errors), same-location Client+SSR+RSC deduplication, and auto-dismiss as soon as all failing build sources compile cleanly.
  - Replays active build errors immediately on WebSocket connection so errors remain visible across `F5` reloads and newly opened tabs, and serves a matching auto-recovering 500 error page if `dinou dev` starts with a pre-existing syntax error.
```
