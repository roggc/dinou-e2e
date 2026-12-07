# Technical Proposal: Dinou Dev Error Overlay (`<dinou-dev-overlay>`)

- **Target:** Dinou v10+ (Development Runtime across Esbuild, Rollup, and Webpack)
- **Status:** Draft / Architectural RFC
- **Production Footprint:** `0 B` (strictly dev-only; completely omitted from production Node, Netlify, Cloudflare, Deno, Bun, and static-export builds)

---

## 1. Executive Summary & Motivation

Dinou already provides a clean developer error fallback for **render-time crashes**:
- Server-side SSR/RSC render failures without a route-level `error.tsx` render a styled **"Dinou Dev Error"** card with cleaned stack traces (`cleanErrorStack()`) in `dinou/core/get-error-jsx.js`.
- Client-side render failures are caught by the root `ErrorBoundary` in `dinou/core/client.jsx` and `dinou/core/client-webpack.jsx`, displaying the same styled dev fallback.
- Initial layout/page server errors are propagated cleanly via `window.__DINOU_ERROR_*` globals.

However, several high-frequency development failure modes **never reach `get-error-jsx.js` or React's `ErrorBoundary`**, leaving the developer unaware of an error unless they inspect the terminal or browser DevTools console:

| Error Scenario in `npm run dev` | Current Behavior in Dinou | Proposed Behavior with Dev Error Overlay |
| :--- | :--- | :--- |
| **SSR / RSC / Client render crash** (no `error.tsx`) | Covered by `get-error-jsx.js` and root `ErrorBoundary`. | Enhanced with source-mapped code frames, framework-frame collapsing, and click-to-open-in-editor. |
| **Live compile / syntax / SWC / CSS / Pass A & B errors during HMR** | Browser stays frozen on the previous bundle; error appears only in terminal (Webpack also sets `devServer.client.overlay: false`). | Sent immediately over Dinou's existing HMR WebSocket; modal appears in-browser and **auto-dismisses** on the next successful save. |
| **Event handler, timer, or async Promise errors** (`onClick`, `setTimeout`, unhandled rejection) | React `ErrorBoundary` cannot catch these; only visible in DevTools Console. | Captured via `window.onerror` and `unhandledrejection` and surfaced directly in-browser. |
| **React 19 recoverable errors & hydration mismatches** (`onRecoverableError`, `emitPendingHydrationWarnings`) | React recovers or logs via `console.error` without tripping `ErrorBoundary`; invisible when DevTools is closed. | Surfaces a non-blocking **corner issue badge** (e.g., `1 Issue`), with smart detection for browser-extension attribute noise (e.g., `bis_skin_checked`). |
| **Routes with a custom `error.tsx`** | User's `error.tsx` replaces Dinou's dev card (intended for prod UX, often hides stack traces). | Optional minimizable dev badge/overlay gives instant access to the underlying technical stack without modifying `error.tsx`. |

---

## 2. Design Principles & Non-Goals

### Principles
1. **Zero Production Overhead:** All overlay client code, HMR error listeners, and `/____dinou_dev____/*` server endpoints must be gated behind `process.env.NODE_ENV !== "production"` / `dinou/node/dev.js` so production client bundles and edge/serverless outputs remain untouched.
2. **Zero Hydration Interference:** Dinou calls `hydrateRoot(document, app)`. The overlay MUST NOT mutate `document.body` or `document.documentElement` prior to hydration completion (`body[data-hydrated="true"]`). Any errors captured before hydration finishes are buffered in memory and flushed right after hydration commits (or immediately if initial hydration is skipped due to a fatal layout error).
3. **Never Hide or Suppress Real Errors:** Passive observation of `console.error` (if enabled for React 19 hydration diffs) MUST always forward the original `console.error` call untouched. Browser-extension classification must err on the side of showing real mismatches.
4. **Never Patch `react-dom` or Strip DOM Attributes:** Do not strip unknown attributes (`bis_skin_checked`, `fdprocessedid`, etc.) before `hydrateRoot()` — extensions often re-inject them via `MutationObserver` or break, and it creates a brittle arms race.
5. **Full Bundler Parity:** Esbuild, Rollup, and Webpack must feed the same normalized error payload into a single `<dinou-dev-overlay>` UI component.
6. **Defense-in-Depth for Local Dev Endpoints:** Code-frame resolution and editor-launching endpoints must be strictly confined to localhost/same-origin requests and paths inside `projectRoot`, using `POST` and argument-array process spawning (no shell interpolation).

### Non-Goals
- Replacing user-authored `error.tsx` boundaries in production.
- Acting as a full browser DevTools / profiler replacement.
- Suppressing React hydration checks globally.

---

## 3. High-Level Architecture

```mermaid
flowchart TB
    subgraph Server["Dinou Dev Server (dinou/node/dev.js)"]
        E1["Esbuild Client (SWC / rebuild / CSS)"]
        E2["Rollup Client (watcher ERROR)"]
        E3["Webpack Client (stats.hasErrors)"]
        E4["Server Dual-Bundle (Pass A RSC / Pass B SSR / setupFiles)"]
        Store["DevErrorStore\n(tracks active build errors by channel)"]
        Bcast["broadcastToClients(msg)\nEsbuild / Rollup WS | Webpack dinou-hmr"]
        API["Dev HTTP Endpoints\nPOST /____dinou_dev____/stack-frame\nPOST /____dinou_dev____/open-editor"]

        E1 --> Store
        E2 --> Store
        E3 --> Store
        E4 --> Store
        Store --> Bcast
    end

    subgraph Browser["Browser (NODE_ENV !== 'production')"]
        HMR["HMR Clients\n(esbuild / rollup esm-hmr & client-webpack.jsx)"]
        Hooks["React 19 hydrateRoot Callbacks\n(onUncaughtError, onRecoverableError, onCaughtError)"]
        Global["Window Listeners\n(error, unhandledrejection)"]
        Hydr["Passive Hydration Diff Observer\n(React 19 console.error tap + Extension Classifier)"]
        Bus["Client Overlay Bus\n(dedup, storm throttle, pre-hydration queue)"]
        UI["dinou-dev-overlay Web Component\n(Shadow DOM + adoptedStyleSheets)\nModal (fatal) / Corner Pill (warnings & minimized)"]

        Bcast --> HMR
        HMR --> Bus
        Hooks --> Bus
        Global --> Bus
        Hydr --> Bus
        Bus --> UI
        UI <--> API
    end
```

---

## 4. Normalized Error Data Model & Severity Tiers

All server build errors and client runtime/hydration errors are normalized into one schema:

```ts
export type DinouDevErrorKind =
  | "build"        // Esbuild, Rollup, Webpack, SWC, PostCSS/Tailwind, RSC/SSR compile errors
  | "server"       // Unhandled SSR / RSC / Server Function runtime errors
  | "runtime"      // Uncaught client exceptions, event handlers, unhandled rejections
  | "hydration";   // React 19 hydration mismatches (structural #418 or attribute diffs)

export type DinouDevErrorSeverity = "blocking" | "warning";

export type DinouBuildChannel =
  | "client"
  | "rsc"
  | "ssr"
  | "css"
  | "config";

export interface DinouDevStackFrame {
  file: string;                 // Display path (preferably project-relative, e.g. "src/page.tsx")
  rawFile?: string;             // Original URL/chunk path before source-map resolution
  line?: number;                // 1-based line number
  column?: number;              // 1-based column number
  functionName?: string;
  isFramework?: boolean;        // True for react-dom, dinou internals, node:internal, /chunk-*
}

export interface DinouCodeFrame {
  file: string;
  line: number;
  column?: number;
  lines: Array<{
    number: number;
    text: string;
    isHighlight: boolean;
  }>;
}

export interface DinouHydrationHint {
  diff: string;                 // Raw React 19 component/attribute diff block
  likelyBrowserExtension: boolean;
  detectedExtensionAttrs: string[];
  suspectedExtensionName?: string; // e.g. "Urban VPN Proxy", "Grammarly", "ColorZilla"
}

export interface DinouDevError {
  id: string;                   // Stable fingerprint for deduplication
  kind: DinouDevErrorKind;
  severity: DinouDevErrorSeverity;
  channel?: DinouBuildChannel;  // Present when kind === "build"
  bundler?: "esbuild" | "rollup" | "webpack";
  name: string;                 // e.g. "SyntaxError", "TypeError", "HydrationWarning"
  message: string;
  stack?: string;
  frames?: DinouDevStackFrame[];
  codeFrame?: DinouCodeFrame;
  hydration?: DinouHydrationHint;
  timestamp: number;
  count: number;                // Incremented on duplicate occurrences
}
```

### Two-Tier Presentation Policy
- **`blocking` (Expanded Modal Overlay):**
  - Any `build` error (syntax/SWC/bundler/CSS/Pass A/Pass B).
  - Uncaught client runtime errors (`onUncaughtError`, `window.onerror`, `unhandledrejection`).
  - Users can press `Esc` or click **Minimize** to collapse it into the corner pill while inspecting the DOM.
- **`warning` (Non-Blocking Corner Pill):**
  - React 19 attribute hydration diffs (`emitPendingHydrationWarnings`), especially when classified as `likelyBrowserExtension: true`.
  - Recoverable errors (`onRecoverableError`).
  - Errors caught by a user's custom `error.tsx` (`onCaughtError`).
  - Clicking the pill opens the full modal view on demand without interrupting workflow.

---

## 5. Unified HMR WebSocket Protocol

Dinou already abstracts client messaging across all three bundlers through `broadcastToClients(msg)` in `dinou/node/dev.js`:
- **Esbuild:** `hmrEngine.value.broadcastMessage(msg)` -> `dinou/esbuild/react-refresh/esm-hmr/client.js`
- **Rollup:** `getHmrEngine().broadcastMessage(msg)` -> `dinou/rollup/react-refresh/esm-hmr/client.js`
- **Webpack:** `devServer.sendMessage(clients, "dinou-hmr", msg)` -> `dinou/core/client-webpack.jsx`

We extend this protocol with two new message types:

```ts
// Push or replace the active build error for a given channel
type DinouHmrBuildErrorMessage = {
  type: "dinou:build-error";
  error: DinouDevError;
};

// Clear active build error(s) once the corresponding pipeline succeeds
type DinouHmrBuildClearMessage = {
  type: "dinou:build-clear";
  channel: DinouBuildChannel | "all";
};
```

### Late-Join / Page Reload Synchronization
If a build is already failing when the user opens or reloads a tab:
1. `DevErrorStore` in `dinou/node/dev.js` retains the current active `Map<DinouBuildChannel, DinouDevError>`.
2. Whenever a new HMR WebSocket client connects (`ws` `"connection"` event in `esm-hmr/server.js`, or initial sync in Webpack dev server), any active errors in `DevErrorStore` are immediately replayed to that socket.
3. Alternatively (or as fallback if WebSocket hasn't connected yet), a lightweight `GET /____dinou_dev____/status` call or inline dev bootstrap payload lets the overlay render active build errors immediately after a reload.

---

## 6. Server-Side Capture Points (Bundlers & Dual-Bundle Engine)

Every error source maps cleanly to existing hooks in Dinou's dev server:

### 6.1 Esbuild Client (`dinou/esbuild/dev.js`)
- **SWC transform errors** (`transformToDisk(...).catch(...)` around line 303): Parse SWC error message, file path, line, and column -> report to `DevErrorStore.set("client", err)`.
- **Esbuild rebuild errors** (`currentCtx.rebuild().catch(...)` around line 332): Esbuild rejects with `err.errors[]` where each entry already includes `text`, `location.file`, `location.line`, `location.column`, and `location.lineText` — enabling instant code frames without even needing source maps.
- **CSS / PostCSS / Tailwind errors** (`cssRefreshRef.refresh()` around line 424): Report to `DevErrorStore.set("css", err)`.
- **Clear trigger:** On successful `currentCtx.rebuild()` -> `DevErrorStore.clear("client")`; on successful CSS refresh -> `DevErrorStore.clear("css")`.

### 6.2 Rollup Client (`dinou/node/dev.js`)
- **`currentWatcher.on("event", ...)`** (around line 2870):
  - When `event.code === "ERROR"`: Extract `event.error.message`, `event.error.id` / `event.error.loc` (`file`, `line`, `column`), and `event.error.frame` (Rollup generates a ready-to-use code frame!). Call `DevErrorStore.set("client", ...)`.
  - When `event.code === "BUNDLE_END"`: Call `DevErrorStore.clear("client")`.

### 6.3 Webpack Client (`dinou/node/dev.js` & `dinou/webpack/webpack.config.js`)
- Keep `devServer.client.overlay: false` in `dinou/webpack/webpack.config.js` so Webpack's legacy overlay does not collide with Dinou's unified overlay.
- In `compiler.hooks.done` (around line 3021):
  - If `stats.hasErrors()`: Read `stats.toJson({ all: false, errors: true, errorDetails: true })`, normalize the first/primary error (`moduleName`, `loc`, `message`), and call `DevErrorStore.set("client", ...)`.
  - Else: Call `DevErrorStore.clear("client")`.

### 6.4 Server Dual-Bundle Engine (Pass A RSC & Pass B SSR) & Config (`dinou/node/dev.js`)
- **`doRebuildBatch()`** (around line 2224):
  - Catch esbuild Pass A (RSC) or Pass B (SSR) compilation failures -> normalize `err.errors[0]` -> `DevErrorStore.set("rsc" | "ssr", ...)`.
  - On successful `doRebuildBatch()` completion -> `DevErrorStore.clear("rsc")` and `DevErrorStore.clear("ssr")`.
- **`dinou.config.ts` / `setupFiles` reload errors** (`executeSetupFilesInDevProcess` & config reload catch): Report to `DevErrorStore.set("config", ...)` and clear on next valid reload.

---

## 7. Client-Side Collectors & React 19 Hydration Diagnostics

A single dev-only module (`dinou/core/dev-overlay-client.js`) is imported conditionally under `if (process.env.NODE_ENV !== "production")` from `dinou/core/client.jsx` and `dinou/core/client-webpack.jsx`.

### 7.1 React 19 `hydrateRoot` Hooks
Wire Dinou's existing root callbacks (`dinou/core/client.jsx:2180-2247` and `client-webpack.jsx:2250-2254`) into the overlay bus (after preserving Dinou's existing filters for `isStaticExportUnloading()`, `isNavigationAbortError()`, benign hidden-tab `ViewTransition` aborts, and `isDinouNavError`):
- **`onUncaughtError(error, errorInfo)`** -> emit `{ kind: "runtime", severity: "blocking", componentStack: errorInfo?.componentStack }`.
- **`onRecoverableError(error, errorInfo)`** -> detect structural hydration mismatches (`Hydration failed` / `#418`) as `{ kind: "hydration", severity: "warning" }` (or `"blocking"` if configured); other recoverable errors as `"warning"`.
- **`onCaughtError(error, errorInfo)`** -> emit as `"warning"` (corner pill only), so a custom `error.tsx` renders cleanly while still giving the developer one-click access to the dev stack trace.

### 7.2 Global Browser Runtime Hooks
- `window.addEventListener("error", (event) => ...)`: captures uncaught exceptions in event handlers, timers, and module scripts (`event.error`, `event.filename`, `event.lineno`, `event.colno`).
- `window.addEventListener("unhandledrejection", (event) => ...)`: captures unhandled async errors (including failed `"use server"` invocations when unhandled by the caller).

### 7.3 React 19 Attribute Hydration Diff Observer & Browser Extension Classifier
In React 19 (`react-dom-client.development.js`), attribute mismatches during hydration do **not** call `onRecoverableError` and do **not** tear down the tree; instead, `diffHydratedProperties()` accumulates diffs and emits one consolidated `console.error` via `emitPendingHydrationWarnings()` containing `"https://react.dev/link/hydration-mismatch"`. (In `react-dom-client.production.js`, `diffHydratedProperties` does not exist at all.)

To surface this cleanly in the overlay without ever hiding genuine bugs:
1. **Passive Dev-Only Tap:** Wrap `console.error` only in `NODE_ENV !== "production"`, immediately invoking the original `origConsoleError.apply(console, args)` untouched.
2. **Signature Match:** When `args[0]` is a string containing `"A tree hydrated but some attributes of the server rendered HTML didn't match"` or `"https://react.dev/link/hydration-mismatch"`, extract the formatted diff argument (`args[2]` or trailing diff block).
3. **Strict Extension Classification Heuristic:**
   Parse every diff line starting with `- ` or `+ ` (after trimming leading indentation):
   - Curated known browser-extension attribute patterns:
     - `bis_skin_checked`, `bis_register`, `/^__processed_[0-9a-f-]+__$/i` *(Urban VPN / Bitdefender / BiS injectors)*
     - `data-new-gr-c-s-check-loaded`, `data-gr-ext-installed`, `data-gramm`, `data-gramm_editor` *(Grammarly)*
     - `cz-shortcut-listen` *(ColorZilla)*
     - `fdprocessedid` *(Firefox / password & form-fill extensions)*
     - `/^data-darkreader-/i` *(Dark Reader)*
     - `data-lt-installed` *(LanguageTool)*
     - `vsc-initialized` *(Video Speed Controller)*
     - `data-arp-*`, `data-extension-*`
   - **Rule:** Set `likelyBrowserExtension = true` **if and only if** there is at least one diff line AND **100%** of mismatched lines match a known extension attribute pattern.
   - If *even a single* mismatched line belongs to application props (`className`, `style`, `href`, text content, element tags), set `likelyBrowserExtension = false` so the developer is never misled into ignoring a real app bug.
4. **UX Treatment:**
   - Always show as a non-blocking **corner pill** (`Hydration Warning`).
   - When `likelyBrowserExtension === true`, display an info banner inside the drawer:
     > *"All detected attribute differences (`bis_skin_checked`, `bis_register`) match known browser-extension injections. Production React 19 ignores attribute diffs during hydration; verify in an Incognito window or disable extensions on `localhost`."*

### 7.4 Pre-Hydration Buffering & Storm Protection
- **Hydration Gate:** Do not append `<dinou-dev-overlay>` to the DOM until either:
  1. `document.body?.getAttribute("data-hydrated") === "true"` (set by Dinou's `client.jsx` / `client-webpack.jsx` post-hydration), OR
  2. A short safety fallback (e.g., `1500ms` after `DOMContentLoaded`) in case hydration itself hangs or fails before setting `data-hydrated`.
- **Deduplication & Throttling:** Fingerprint errors by `kind + name + message + topFrame`. Identical repeated errors (e.g., inside `requestAnimationFrame` or a broken render loop) increment `error.count` in place rather than spawning duplicate entries. Cap the active error list at `20` items (FIFO eviction of oldest warnings).

---

## 8. Shadow DOM UI Specification (`<dinou-dev-overlay>`)

Implemented in vanilla JS (`dinou/core/dev-overlay-ui.js`, zero external runtime dependencies, ~4–6 KB uncompressed):

- **Host Element:** Custom Element `<dinou-dev-overlay>` appended to `document.documentElement` (or `document.body` post-hydration) with `attachShadow({ mode: "open" })`.
- **Styling Isolation & CSP Compatibility:**
  - Prefer `new CSSStyleSheet()` + `shadowRoot.adoptedStyleSheets = [sheet]` (avoids injecting inline `<style>` tags in most browsers).
  - Fallback to `<style>` stamped with any CSP nonce discovered on existing `<script nonce>` tags if `adoptedStyleSheets` is unavailable or blocked.
- **Visual Modes:**
  1. **Corner Pill (Minimized / Warning State):** Fixed bottom-left (`z-index: 2147483647`), subtle pill showing Dinou dot + count (`1 Error` in rose `#e11d48`, or `1 Warning` in amber `#d97706`), click to expand, `×` to dismiss.
  2. **Modal Dialog (Blocking / Expanded State):**
     - **Top Bar:** Kind badge (`Build Error · Esbuild`, `Server Error`, `Runtime Error`, `Hydration Warning`), pagination (`1 of 3` with `←` / `→` shortcuts), **Copy for AI / Issue** button (copies structured Markdown: route, bundler, message, code frame, cleaned stack), **Minimize (`Esc`)**, and **Clear**.
     - **Primary Summary:** Error `name` + `message`.
     - **Source Code Frame:** Clickable file header (`src/page.tsx:42:15` -> opens editor), 7-line context window with highlighted target line and column caret (`^`).
     - **Hydration Diff / Extension Banner** *(when `kind === "hydration"`)*: Color-coded `-` / `+` diff viewer + extension hint banner when applicable.
     - **Call Stack:** Reuses Dinou's `cleanErrorStack()` filtering by default, with a toggle switch **"Show framework & vendor frames"** for deep debugging.

### Coexistence with `get-error-jsx.js` and Root `ErrorBoundary`
- When a route has **no custom `error.tsx`** and crashes during SSR/CSR render, Dinou's existing `"Dinou Dev Error"` page renders as the document body. The overlay should detect this (`data-dinou-dev-error-screen="true"` marker on the fallback container) and **avoid opening a redundant modal on top of an identical error**, instead either staying minimized or upgrading the screen seamlessly once Phase 2 code frames are available.
- When a route **does** have a custom `error.tsx`, the user's `error.tsx` renders normally while the overlay shows a subtle corner pill so the developer can inspect the full stack trace on click.

---

## 9. Dev Server Support Endpoints (Phase 2)

Mounted **exclusively** inside `dinou/node/dev.js` (never registered in `dinou/node/build.js`, `handler.js`, or any edge adapter) under Dinou's internal four-underscore namespace:

### 9.1 `POST /____dinou_dev____/stack-frame`
Resolves a browser stack frame back to original source coordinates and returns a code frame.

- **Request Body:**
  ```json
  { "file": "http://localhost:3000/my-page-f136c8b1.js", "line": 123, "column": 14 }
  ```
- **Resolution Pipeline (Bundler-Agnostic):**
  1. Strip origin & query params (`?mtime=...`, `?v=...`) to obtain the chunk path (e.g., `/my-page-f136c8b1.js`).
  2. Look up the matching `.map` buffer in:
     - In-memory VFS (`globalThis.__DINOU_MEM_FILES__`) — primary path for Esbuild, Rollup, and Webpack dev memory plugins.
     - Fallback disk locations (`.dinou/public/`, `.dinou/node-dev/`).
  3. Decode VLQ source map mappings (using `@jridgewell/trace-mapping`, tiny zero-dep library, ~10 KB) to map `(line, column)` -> `(source, origLine, origColumn)`.
  4. **Chained SWC Mirror Unwrapping (Esbuild Dev):** Because Esbuild dev compiles client entries from `.dinou/swc/...` mirror files, if the mapped source points inside `.dinou/swc/`, automatically resolve the corresponding `.dinou/swc/...js.map` (or map path back to `src/...`) so the user always sees their original TypeScript/TSX file.
  5. Read the original file (confined to `projectRoot`) and slice `[origLine - 3 .. origLine + 3]` into `DinouCodeFrame`.
- **Response (`200 OK`):**
  ```json
  {
    "resolvedFile": "src/example-to-delete/new-proposal/my-page.tsx",
    "absoluteFile": "c:/Users/.../src/example-to-delete/new-proposal/my-page.tsx",
    "line": 87,
    "column": 12,
    "codeFrame": { "...": "..." }
  }
  ```

### 9.2 `POST /____dinou_dev____/open-editor`
Opens a resolved source file at a specific line and column in the developer's local IDE.

- **Request Body:**
  ```json
  { "file": "src/page.tsx", "line": 42, "column": 5 }
  ```
- **Implementation:** Use `launch-editor` (same lightweight utility used by Vite and Next.js) or a minimal cross-platform launcher supporting `DINOU_EDITOR` / `VISUAL` / `EDITOR` (`code -g`, `cursor -g`, `webstorm --line`, etc.).

### 9.3 Security Hardening for `/____dinou_dev____/*`
Because dev servers run on `localhost` while the developer browses untrusted websites in other tabs:
1. **Localhost + Origin Validation:** Require `POST` with `Content-Type: application/json`, and verify `Origin` / `Host` matches the local dev server origin (`http://localhost:<PORT>` or `http://127.0.0.1:<PORT>`). Reject cross-origin requests with `403 Forbidden`.
2. **Strict Path Confinement:** Canonicalize requested file paths with `path.resolve(projectRoot, file)` and verify `fs.realpathSync` starts with `projectRoot + path.sep` (reusing the same confinement principle as `resolveConfinedStaticFile` in `dinou/core/static-assets.js`). Never read files outside `projectRoot` and reject `.env*` files from code-frame reads.
3. **No Shell Execution:** Invoke editor binaries with `child_process.spawn(bin, args, { shell: false })` — never interpolate file paths into shell command strings.

---

## 10. Configuration & Environment Controls

Add an optional `devOverlay` field to `DinouConfig` in `dinou/index.d.ts`:

```ts
export interface DinouDevOverlayConfig {
  /** Enable or disable the dev error overlay entirely. @default true */
  enabled?: boolean;
  /** Initial corner position for the minimized pill/badge. @default "bottom-left" */
  position?: "bottom-left" | "bottom-right" | "top-left" | "top-right";
  /** Automatically open the modal on runtime/build errors, or start collapsed as a badge. @default true */
  autoOpenOnBuildError?: boolean;
  /** Observe React 19 hydration attribute warnings and classify known browser extensions. @default true */
  hydrationWarnings?: boolean;
  /** Editor command override for click-to-open (e.g. "code", "cursor"). Falls back to DINOU_EDITOR / EDITOR. */
  editor?: string;
}

export interface DinouConfig {
  // ...existing options
  /**
   * Configure the development-only in-browser error overlay (`<dinou-dev-overlay>`).
   * Completely stripped in production builds. Can also be disabled via `DINOU_DEV_OVERLAY=false`.
   * @default true
   */
  devOverlay?: boolean | DinouDevOverlayConfig;
}
```

### Environment Variable Override (CI & E2E Tests)
- `DINOU_DEV_OVERLAY=false` disables the overlay unconditionally in `dev` mode. This ensures Playwright/Puppeteer test suites running against `npm run dev` can assert clean DOM state or test custom `error.tsx` flows without overlay interference.

---

## 11. Phased Implementation Plan

### Phase 1 — Core Overlay & Live Build/Runtime Errors (MVP: ~1–2 days)
**Goal:** Immediate high-impact DX win with minimal surface area and zero source-map complexity.
- [ ] Create `dinou/core/dev-overlay-ui.js` (`<dinou-dev-overlay>` Shadow DOM Web Component: modal + corner pill + copy-as-markdown + keyboard shortcuts).
- [ ] Create `dinou/core/dev-overlay-client.js` (event bus, deduplication, pre-hydration queue waiting for `data-hydrated="true"`, `window.onerror`, `unhandledrejection`, `hydrateRoot` hook integration).
- [ ] Add `DevErrorStore` in `dinou/node/dev.js` and wire `dinou:build-error` / `dinou:build-clear` broadcasts for:
  - Esbuild client (`dinou/esbuild/dev.js`: SWC, esbuild rebuild, CSS refresh),
  - Rollup client (`dinou/node/dev.js`: `ERROR` / `BUNDLE_END`),
  - Webpack client (`dinou/node/dev.js`: `stats.hasErrors()`),
  - Server Pass A (RSC) & Pass B (SSR) rebuilds (`doRebuildBatch`).
- [ ] Handle `dinou:build-error` / `dinou:build-clear` in `dinou/esbuild/react-refresh/esm-hmr/client.js`, `dinou/rollup/react-refresh/esm-hmr/client.js`, and `dinou/core/client-webpack.jsx`.
- [ ] Wire `devOverlay` config in `dinou/index.d.ts`, `dinou/core/load-dinou-config.js`, and `DINOU_DEV_OVERLAY=false`.
- [ ] Note: Build errors from Esbuild, SWC, and Rollup already carry exact original file paths, line/column numbers, and source excerpts — so Phase 1 already renders crisp build code frames out of the box!

### Phase 2 — Source-Map Unmapping & Click-to-Open-in-Editor (~2–4 days)
**Goal:** Turn obfuscated browser chunk stacks (`my-page-f136c8b1.js:123`) into original TypeScript code frames across all three bundlers.
- [ ] Ensure dev source maps are generated and accessible in `globalThis.__DINOU_MEM_FILES__` (Esbuild `sourcemap: true`, Rollup `sourcemap: true`, Webpack `devtool: "cheap-module-source-map"`).
- [ ] Implement `POST /____dinou_dev____/stack-frame` in `dinou/node/dev.js` using `@jridgewell/trace-mapping`, including chained unmapping for `.dinou/swc/` mirror files.
- [ ] Implement `POST /____dinou_dev____/open-editor` with strict localhost `Origin` validation and `projectRoot` path confinement.
- [ ] Add clickable frames and lazy code-frame fetching in `<dinou-dev-overlay>`.

### Phase 3 — React 19 Hydration Diagnostics & Polish (~1–2 days)
**Goal:** Best-in-class React 19 hydration debugging without false alarms from browser extensions.
- [ ] Add passive dev-only `console.error` observer for React 19 hydration diff payloads (`emitPendingHydrationWarnings`).
- [ ] Implement the strict 100%-match browser-extension attribute classifier + curated signature dictionary (`bis_skin_checked`, `bis_register`, `__processed_*`, Grammarly, ColorZilla, Dark Reader, `fdprocessedid`, etc.).
- [ ] Render dedicated color-coded `-` / `+` hydration diff view and extension explanation banner.
- [ ] Polish coexistence with custom `error.tsx` and Dinou's built-in `get-error-jsx.js` screen (`data-dinou-dev-error-screen="true"`).

---

## 12. Verification & Testing Strategy

1. **Unit Tests:**
   - Error normalization for Esbuild, SWC, Rollup, and Webpack error shapes.
   - Hydration diff parser & extension classifier:
     - 100% extension attrs (`bis_skin_checked`, `bis_register`) -> `likelyBrowserExtension: true`.
     - Mixed extension attrs + 1 app prop mismatch (`className` or text) -> `likelyBrowserExtension: false`.
   - Path confinement & CSRF `Origin` validation for `/____dinou_dev____/*` (reject `../`, `.env`, cross-origin requests, `GET` requests).
2. **Bundler Parity E2E Tests (`dev`, `dev:rollup`, `dev:webpack`):**
   - Introduce a syntax error in a Client Component -> verify `<dinou-dev-overlay>` opens automatically -> fix file -> verify overlay auto-closes without manual reload.
   - Introduce a syntax error in a Server Component (`src/page.tsx`) -> verify overlay displays Pass A RSC build error -> fix file -> verify overlay clears and RSC refreshes.
   - Trigger an uncaught error inside an `onClick` handler and an unhandled Promise rejection -> verify overlay captures both.
   - Trigger an error inside a route with custom `error.tsx` -> verify user `error.tsx` remains visible and overlay appears as a non-blocking corner pill.
   - Verify `DINOU_DEV_OVERLAY=false` disables mounting completely.
3. **Production & Hydration Regression Checks:**
   - Run `npm run build` (Esbuild, Rollup, Webpack) and `npm run export-static`: assert zero occurrences of `dinou-dev-overlay` or `____dinou_dev____` in `.dinou/dist1`, `.dinou/dist3`, or `out/`.
   - Verify zero hydration mismatches introduced by the overlay in clean Chromium sessions (`data-hydrated="true"` timing gate).
