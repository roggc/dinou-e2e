# Feature: Dinou Dev Error Overlay (`10.2.0`)

## Summary

Previously, two major classes of errors during `dinou dev` never appeared visually in the browser:
1. **Compilation / syntax / bundler errors** (Esbuild, SWC, Rollup, Webpack, RSC `ctxA`, SSR `ctxB`, PostCSS/Tailwind, `tsconfig.json`, `dinou.config.*`) were only printed to the terminal while the browser kept rendering the last valid bundle — even across `F5` reloads.
2. **Client runtime, async, custom-boundary, and hydration issues** (`onClick`/`onSubmit`/`setTimeout` exceptions, unhandled Promise / Server Function rejections, React 19 `onRecoverableError` / `onCaughtError`, and React 19 hydration attribute diffs) never reached Dinou's root `ErrorBoundary` and were only visible if Chrome DevTools Console was open.

This feature adds a zero-dependency, **two-tier Dinou Dev Error Overlay** (`#dinou-dev-build-error-overlay`, Shadow DOM, **0 B in production**) across **Esbuild**, **Rollup**, and **Webpack**:

- **Tier 1 — Build Errors (Rose `#e11d48`, blocking modal):**
  - Opens automatically on compilation errors with source badge (`Client Bundle`, `RSC / Server`, `SSR Engine`, `CSS / Tailwind`, `tsconfig.json`, `dinou.config`), `file:line:column` location pill, syntax-highlighted code frame with caret pointer (`^`), **Copy**, **Dismiss** (`Esc`), and structured `console.error` output.
  - **Multi-error pagination (`← 1 / N →`)**: flattens and deduplicates errors across compiler passes and multi-error Esbuild/Webpack builds (`ArrowLeft` / `ArrowRight` shortcuts), eliminating duplicate Client+SSR+RSC noise on the same `file:line:column`.
  - **Minimizable & closable rose pill**: pressing `Esc` or **Dismiss** collapses the modal to a bottom-left pill (`● 1 Build Error` / `● N Build Errors` + `×`). Clicking the pill reopens the modal; clicking `×` hides the badge for the current view (reloading the page via `F5` or saving a still-broken file restores it).
  - **Persists across `F5` reloads** via WebSocket replay, **auto-dismisses** on `build-ok`, and serves a matching auto-recovering 500 HTML page on cold-start syntax errors.

- **Tier 2 — Runtime, Caught & Hydration Issues (Amber `#d97706`, non-blocking pill):**
  - Captures all 4 runtime sources with **0 new dependencies, 0 extra HTTP endpoints, and 0 B in production**:
    1. **`window.onerror`**: uncaught exceptions in event handlers (`onClick`, `onSubmit`, `onChange`), timers (`setTimeout`/`requestAnimationFrame`), WebSocket callbacks, and `reportError()` calls (with noise filtering for `ResizeObserver loop`, third-party extensions, `AbortError`, and opaque cross-origin `"Script error."`).
    2. **`unhandledrejection`**: uncaught `async/await`, `fetch`, and unhandled Server Function rejections.
    3. **React 19 `hydrateRoot` callbacks** (`onRecoverableError`, `onUncaughtError`, `onCaughtError`) in `client.jsx` & `client-webpack.jsx` with `componentStack` attached — deduplicated via `WeakSet` (`dinouReactReportedErrors`) against React DEV's synthetic `window.error` and `reportError()`. For `caught` errors handled by `SlotErrorBoundary` in `dinou/core/slot.js`, `SlotErrorBoundary` sets `window.__DINOU_SLOT_ERROR_PENDING__ = true` (dev-only) while `<Suspense>` awaits `/____rsc_error____`, and a `SlotErrorCommitNotifier` wrapper calls `window.__DINOU_ON_SLOT_ERROR_COMMITTED__()` inside its **pre-paint `useLayoutEffect`** once the resolved error UI (either Dinou's built-in `DefaultDevError` or the user's custom `error.tsx`) has committed to the DOM — guaranteeing **zero amber pill flash** on routes without `error.tsx` and **exact same-frame appearance** on routes with a custom `error.tsx`.
    4. **Server Component Errors caught by a custom `error.tsx` (both SSR initial load and SPA navigation):**
       - On initial SSR load (`F5` / direct URL), `handler.js` exposes `window.__DINOU_ERROR_MESSAGE__` / `window.__DINOU_ERROR_STACK__`, which `dev-error-overlay.js` checks right after `body[data-hydrated="true"]`.
       - On client-side SPA navigation (`<Link>` / intercepted `<a>` fetching `/____rsc_page____` or `/____rsc_layout____`), `handler.js` attaches a dev-only `x-dinou-dev-error` header (`encodeURIComponent(JSON.stringify({ name, message, stack }))`, strictly gated by `if (isDevelopment)` so `0` exposure in production) alongside `x-dinou-has-error: true`, and `client.jsx` / `client-webpack.jsx` forward it to `window.__DINOU_DEV_OVERLAY__.reportRuntime(...)` (and clear previous route runtime issues cleanly in `navigate()`).
       - In both flows, when `!isBuiltInDinouErrorScreenVisible()` (`[data-dinou-dev-error-screen="true"]` absent), an amber corner pill (`● 1 Server Error | ×` — `Server Error (caught by error.tsx)`) appears with the server message and stack trace; on routes *without* `error.tsx`, `get-error-jsx.js` / `slot.js` / `handler.js` stamp `data-dinou-dev-error-screen="true"` so no redundant pill stays visible.
    5. **Passive React 19 Hydration Attribute Diff Observer**: taps `console.error` (always forwarding untouched), renders color-coded `-` / `+` diffs, and applies a strict 100%-match browser-extension classifier (`bis_skin_checked`, `bis_register`, `__processed_*`, Grammarly, ColorZilla, Dark Reader, `fdprocessedid`, LanguageTool, Video Speed Controller) showing an explanatory info banner only when 100% of mismatched attributes match known extensions.
  - Appears non-blockingly as a **closable amber corner pill** (`● 1 Runtime Issue` / `● N Runtime Issues` / `● 1 Hydration Warning` + `×`) so it never interrupts UX or Playwright E2E assertions; clicking opens the Amber modal with pagination, duplicate occurrence counter (`×N`), cleaned stack + component stack, **Copy**, and **Dismiss** (`Esc`). Auto-clears on HMR `update`, `rsc-update`, `build-ok`, or clicking **`×`** on the pill.

- **Zero production footprint (`0 B`), hydration-safe mounting, opt-out & secret protection:**
  - Esbuild and Rollup emit `/__hmr_client__.js` only in dev; `client-webpack.jsx` loads `dev-error-overlay.js` dynamically strictly inside `if (process.env.NODE_ENV !== "production")`.
  - DOM mounting waits for `body[data-hydrated="true"]` (with a `1000ms` safety fallback) so `F5` replays and initial warnings never interfere with `hydrateRoot(document, app)`.
  - Setting `DINOU_DEV_OVERLAY=false` (or `0`) disables both server build-error broadcasts and client runtime collectors (propagated via `handler.js` bootstrap `window.__DINOU_DEV_OVERLAY_DISABLED__ = true` and HMR `{ type: "overlay-disabled" }`).
  - `buildCodeFrame()` confines disk reads strictly inside `projectRoot` and refuses `.env*` files.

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
   - Dismisses `#dinou-dev-build-error-overlay`, clears stale runtime issues, and logs `[Dinou Dev] Build error resolved.` to the browser console.
3. **`{ type: "overlay-disabled" }`**
   - Sent on WebSocket connect when `DINOU_DEV_OVERLAY=false` (or `0`), ensuring client runtime collectors also stay disabled even if `.env` is toggled mid-session.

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
   - Exports `showDinouBuildErrorOverlay(errorOrErrors)`, `clearDinouBuildErrorOverlay()`, `reportDinouRuntimeError(err, meta)`, `clearDinouRuntimeIssues()`, and `classifyHydrationDiff(diffText)`, and attaches `window.__DINOU_DEV_OVERLAY__ = { show, clear, reportRuntime, clearRuntime, disable }`.
   - Two-tier Shadow DOM UI inside `#dinou-dev-build-error-overlay` (`z-index: 2147483647`):
     - **Build channel (Rose `#e11d48`)**: opens as modal, minimizes on Dismiss/`Esc` to a closable bottom-left pill (`#dinou-reopen-btn` + `#dinou-pill-close-btn` `×`). Clicking `×` hides the badge for the current view (recoverable via `F5` reload or next failed save).
     - **Runtime / Caught / Server / Hydration channel (Amber `#d97706`)**: opens non-blockingly as a closable bottom-left pill (`● N Runtime Issues` / `● 1 Server Error` / `● 1 Hydration Warning` + `×`); clicking opens the Amber modal with pagination (`← 1 / N →` + `ArrowLeft`/`ArrowRight`), duplicate counter (`×N`), color-coded `-`/`+` hydration diff & strict 100%-match browser-extension banner, cleaned stack (supporting `meta.stack` for SSR errors) + React component stack, **Copy**, and **Dismiss** (`Esc`).
   - Installs dev-only `window` `"error"`, `"unhandledrejection"`, passive `console.error` React 19 hydration observer, and post-hydration `window.__DINOU_ERROR_MESSAGE__` SSR check (`installDinouRuntimeCollectors()`), deduplicating via `WeakSet` + fingerprint (capped at 20 items), discarding stale delayed ticks via `dinouRuntimeClearEpoch`, pruning redundant pills via `watchForBuiltInErrorScreen()` when `SlotErrorRenderer` mounts `DefaultDevError`, and filtering known browser noise (`ResizeObserver`, extension frames, opaque `"Script error."`, `AbortError`).
   - Hydration-safe mount gate: delays DOM insertion until `document.body.getAttribute("data-hydrated") === "true"` (polling every `50ms`, max `1000ms` fallback).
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
   - Handle `data.type === "overlay-disabled"`, `data.type === "build-error"`, `data.type === "build-ok"`, and clear the overlay on `data.type === "reload"`.
   - Call `window.__DINOU_DEV_OVERLAY__?.clearRuntime?.()` on `rsc-update` and successful Fast Refresh `update` (without dismissing active Build Errors).

5. **`dinou/esbuild/react-refresh/esm-hmr/server.js`** & **`dinou/rollup/react-refresh/esm-hmr/server.js`**
   - Inside `EsmHmrEngine.connectClient(client)`: if `DINOU_DEV_OVERLAY=false|0`, sends `{ type: "overlay-disabled" }`; otherwise, if `globalThis.__DINOU_DEV_BUILD_ERRORS__` is non-empty, immediately replays `{ type: "build-error", error, errors }`.

6. **`dinou/core/client.jsx`** & **`dinou/core/client-webpack.jsx`**
   - Stamp `data-dinou-dev-error-screen={isDev ? "true" : undefined}` on the root `ErrorBoundary` dev fallback container so `onCaughtError` suppresses redundant pills when Dinou's built-in red dev screen is already shown.
   - In `onRecoverableError(error, errorInfo)`, `onUncaughtError(error, errorInfo)`, and `onCaughtError(error, errorInfo)`, forward errors + `componentStack` strictly under `if (process.env.NODE_ENV !== "production")` to `window.__DINOU_DEV_OVERLAY__?.reportRuntime` (`0 B` in prod).
   - In `getPagePayload()` and `getLayoutPayload()` (dev-only, active target check `!isPrefetch || getCurrentRoute() === url` / `!isPrefetch || getLayoutKey(window.location.pathname) === layoutKey` so clicking a `<Link>` while its hover prefetch is still in flight still reports the server error while hover-only prefetches never trigger spurious pills), parse `x-dinou-dev-error` when `x-dinou-has-error: true` and report `kind: "server"` to `window.__DINOU_DEV_OVERLAY__.reportRuntime`, and call `window.__DINOU_DEV_OVERLAY__?.clearRuntime?.()` at the start of SPA `navigate()`.
   - In **`dinou/core/slot.js`**, `SlotErrorBoundary` sets `window.__DINOU_SLOT_ERROR_PENDING__ = true` (dev-only) on error and wraps `SlotErrorRenderer` / `InnerErrorBoundary` fallback in `SlotErrorCommitNotifier` (calling `window.__DINOU_ON_SLOT_ERROR_COMMITTED__()` inside `useLayoutEffect` pre-paint).
   - `client-webpack.jsx` dynamically imports `import(/* webpackMode: "eager" */ "./dev-error-overlay.js")` strictly inside `if (process.env.NODE_ENV !== "production")`, handles `overlay-disabled`, `build-error`, `build-ok`, `reload`, and clears runtime issues on `rsc-update`.

7. **`dinou/core/handler.js`**
   - In both main and error dev HTML bootstrap scripts, injects `window.__DINOU_DEV_OVERLAY_DISABLED__ = true;` when `DINOU_DEV_OVERLAY === "false" || "0"`.
   - On RSC error responses (`x-dinou-has-error: true`), sets dev-only `x-dinou-dev-error` header (`encodeURIComponent(JSON.stringify({ name, message, stack }))`, strictly under `if (isDevelopment)`), and stamps `data-dinou-dev-error-screen="true"` on the emergency HTML dev error fallbacks.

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

10. **`dinou/core/slot.js` & `dinou/core/get-error-jsx.js`** (E2E Verification Fixes)
    - Added `"data-dinou-dev-error-screen": isDev ? "true" : undefined` to `DefaultDevError` (`slot.js`) and the server-rendered default dev error container (`get-error-jsx.js`), matching the root `ErrorBoundary` in `client.jsx`/`client-webpack.jsx` so route-level render crashes without a custom `error.tsx` properly suppress the redundant Amber pill.

11. **`dinou/core/dev-error-overlay.js`, `dinou/node/dev.js`, & `dinou/core/format-dev-build-error.js`** (E2E Verification Fixes)
    - **React 19 DEV `invokeGuardedCallbackDev` deduplication & async `SlotErrorRenderer` suppression (`dev-error-overlay.js`):**
      - Tracks errors claimed by React 19 `onCaughtError` / `onUncaughtError` / `onRecoverableError` in `dinouReactReportedErrors` (`WeakSet`), defers raw `window` `"error"` / `"unhandledrejection"` enqueues by one tick (`setTimeout(..., 0)`), and prunes any earlier superseded `_fromWindowEvent` entry for the same `Error` instance — preventing duplicate raw `"Runtime Error"` slides alongside `"Caught by ErrorBoundary"` on routes with a custom `error.tsx`.
      - Starts a lightweight, auto-disconnecting `MutationObserver` (`watchForBuiltInErrorScreen()`, 3s cap) whenever a `caught`/`uncaught` issue is enqueued, immediately pruning the redundant Amber pill once `SlotErrorRenderer`'s async `getErrorRSC()` fetch resolves and mounts `[data-dinou-dev-error-screen="true"]`.
    - **Deferred `rsc-update` delivery across multi-error recovery (`node/dev.js`):**
      - Added `deferredRscUpdatePaths` so Server Component paths edited/fixed while another source (e.g., a broken `"use client"` file or CSS file) keeps `devBuildErrors.size > 0` are preserved across `catch` / suppressed `flushPendingBroadcasts()` calls and flushed automatically once the last remaining build error clears (avoiding stale Server Component UI until `F5`), while cleared when a full `reload` is broadcast.
    - **Esbuild-wrapped PostCSS badge label (`format-dev-build-error.js`):**
      - `formatEsbuildItem()` sets display `source: SOURCE_LABELS.css` (`"CSS / Tailwind"`) when unwrapping a PostCSS `item.detail` `CssSyntaxError` reported under `"client"`, while keeping `sourceKey: "client"` so `clearDevBuildError("client")` clears it cleanly.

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
7. **Security & opt-out**: verifies `buildCodeFrame()` returns `""` for `.env`, `.env.local`, and files outside `projectRoot`, and verifies `DINOU_DEV_OVERLAY=false` suppresses `build-error` broadcasts, emits `{ type: "overlay-disabled" }`, and disables runtime collectors.
8. **Hydration extension classifier**: verifies `classifyHydrationDiff()` returns `likelyBrowserExtension: true` when 100% of `-`/`+` diff lines are known extension attributes (`bis_skin_checked`, `bis_register`, `fdprocessedid`, `data-gramm`), and `likelyBrowserExtension: false` whenever even one real app prop (`className`, `style`, etc.) is present.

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
   - Start `dinou dev` with `DINOU_DEV_OVERLAY=false`, introduce a syntax error and trigger an `onClick` runtime throw, assert `#dinou-dev-build-error-overlay` is NOT mounted.
   - Verify production builds (Esbuild, Rollup, Webpack) contain zero occurrences of `dinou-dev-build-error-overlay`.
7. **Runtime & Caught Errors (Amber non-blocking pill + `×` close)**:
   - Click a button whose `onClick` throws `new TypeError("Boom")` and another whose async handler rejects without `catch`: assert an amber pill (`#dinou-reopen-btn`, `"2 Runtime Issues"`) appears without blocking clicks; clicking `#dinou-reopen-btn` opens the Amber modal with `1 / 2` pagination, cleaned stack, Copy, and Dismiss (`Esc`); minimizing and clicking `#dinou-pill-close-btn` (`×`) clears and removes the pill cleanly.
   - On a route with a custom `error.tsx`, trigger a **client** render crash: assert the custom `error.tsx` UI stays visible AND the amber corner pill appears with `Caught by ErrorBoundary` + React Component Stack on click.
   - On a route with a custom `error.tsx`, trigger a **Server Component** crash both via **SPA navigation** (`<Link>` / `<a>` click → `x-dinou-dev-error` header) and via **direct SSR load** (`page.goto` / `F5` → `window.__DINOU_ERROR_MESSAGE__`): assert the custom `error.tsx` UI renders AND the amber corner pill (`1 Server Error`) appears with `Server Error (caught by error.tsx)` and the server stack trace; navigating cleanly away to a healthy route clears the pill.
   - On a route *without* `error.tsx`, trigger both a **client** render crash and an **SSR** crash: assert Dinou's built-in red `Dinou Dev Error` (`data-dinou-dev-error-screen="true"`) renders and no amber pill remains visible (`watchForBuiltInErrorScreen()`).
   - Dismiss a Rose Build Error modal to its pill, click `#dinou-pill-close-btn` (`×`) to hide the pill, then `page.reload()` and assert the Build Error overlay is restored.

---

## Suggested `CHANGELOG.md` Entry (`10.2.0`)

```markdown
## [10.2.0] - 2026-12-13

### Added

- **Dev Error Overlay in the browser (`dinou dev`, zero dependencies, 0 B in production)**:
  - Added a two-tier Shadow DOM dev error overlay (`dinou/core/dev-error-overlay.js`) and unified multi-bundler error formatter (`dinou/core/format-dev-build-error.js`) supporting **Esbuild**, **Rollup**, **Webpack**, **SWC**, **PostCSS/Tailwind**, **RSC (`ctxA`)**, **SSR (`ctxB`)**, **`tsconfig.json`**, and **`dinou.config.*`**.
  - **Build Errors (Rose modal):** broadcasts `{ type: "build-error", error, errors }` and `{ type: "build-ok" }` over the dev HMR WebSocket with file/line/column location, highlighted code frames (blocking `.env*` and out-of-root paths), multi-error pagination (`← 1 / N →` + `ArrowLeft`/`ArrowRight`), exact source-location reporting from RSC/SSR `onLoad` plugins, Client+SSR+RSC deduplication, minimizable & closable corner pill (`×`), hydration-safe `F5` reload replay, and cold-start auto-recovering 500 error HTML.
  - **Runtime, Caught & Hydration Issues (Amber non-blocking pill):** captures uncaught event-handler/timer errors (`window.onerror`), unhandled Promise/Server Function rejections (`unhandledrejection`), React 19 `hydrateRoot` callbacks (`onRecoverableError`, `onUncaughtError`, `onCaughtError` with Component Stack, coexisting cleanly with both custom `error.tsx` and Dinou's built-in dev error screen), and React 19 hydration attribute diffs with a strict 100%-match browser-extension classifier (`bis_skin_checked`, Grammarly, Dark Reader, etc.). Auto-clears on HMR updates or via the pill's `×` button, and can be disabled entirely via `DINOU_DEV_OVERLAY=false`.
```
