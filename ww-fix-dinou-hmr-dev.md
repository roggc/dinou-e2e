# Dinou Fixes Summary (`dinou` v10.1.0 — Ejected & Patched)

This document summarizes three related bugs discovered and fixed in Dinou (`v10.1.0`) while testing `react-enhanced-suspense` v6 (a hybrid RSC + RCC library) inside a live Dinou project (`test-10.1.0`).

It is intended as a handoff reference for upstream `dinou` maintenance and `dinou-e2e` test coverage.

---

## Executive Summary

| # | Issue | Affected File(s) | Scope |
|---|---|---|---|
| 1 | `Error: Currently React only supports one RSC renderer at a time.` after incremental HMR rebuilds in `dinou dev` | `dinou/node/dev.js` (`rsc-entry.mjs` template) | Dev server (`dinou dev`) |
| 2 | Third-party hybrid RSC+RCC npm packages whose `"use client"` boundary lives in an internal submodule (not the package entry point) were not discovered by the client-component scanner | `dinou/core/scan-dependency-components.js` | All targets & bundlers (Dev, Esbuild, Rollup, Webpack, Node, Bun, Deno, Cloudflare) |
| 3 | `dinou dev` externalized React-dependent / hybrid RSC+RCC packages in RSC (`ctxA`), breaking `react-server` condition resolution (e.g. `use()` in RSC) and bypassing `clientReferencesPlugin` for internal `"use client"` submodules | `dinou/node/dev.js` (`createDevExternalPackagesPlugin`) | Dev server (`dinou dev`) |

---

## Fix 1: Prevent `Currently React only supports one RSC renderer at a time.` on Dev HMR Rebuilds

### Symptom
While `npm run dev` was already running and new routes/components were added to `src/`, Dinou's incremental dev rebuild threw:

```text
Error: Currently React only supports one RSC renderer at a time.
    at new RequestInstance (.../.dinou/node-dev/chunks/rsc/chunk-XK3YS3TS.mjs:963:17)
    at createRequest (.../.dinou/node-dev/chunks/rsc/chunk-XK3YS3TS.mjs:1028:16)
    at exports.renderToReadableStream (.../.dinou/node-dev/chunks/rsc/chunk-XK3YS3TS.mjs:4822:217)
    at ...
    at renderRSCStream (.../.dinou/node-dev/chunks/rsc/chunk-ALEIZBJJ.mjs:153:12)
    at .../.dinou/node-dev/rsc-engine.mjs?v=1796935406705:6193:61
```

### Root Cause
1. In `dinou/node/dev.js`, `createRscContext()` builds `.dinou/node-dev/rsc-engine.mjs` with `splitting: true` and `chunkNames: "chunks/rsc/[name]-[hash]"`, bundling both `react` (`react.react-server`) and `react-server-dom-webpack/server.edge` as hashed sub-chunks.
2. On initial boot, `rsc-engine.mjs?v=1` loads:
   - `chunk-<reactHash>.mjs` (`react.react-server`, containing `ReactSharedInternalsServer`)
   - `chunk-<rendererHash1>.mjs` (`react-server-dom-webpack/server.edge`, containing `DefaultAsyncDispatcher` #1)
   On the first RSC render, `RequestInstance` binds `ReactSharedInternalsServer.A = DefaultAsyncDispatcher_1`.
3. On a later structural/file rebuild (`ctxA.rebuild()`), Dinou reloads `rsc-engine.mjs?v=<timestamp>`. Because the import graph changed, esbuild can emit a **new chunk hash** for `react-server-dom-webpack/server.edge` (`chunk-<rendererHash2>.mjs`, creating `DefaultAsyncDispatcher` #2) while `react.react-server` keeps the **same chunk hash** (`chunk-<reactHash>.mjs`).
4. Node's ESM module cache keys by exact URL without propagating `?v=` to static sub-chunk imports, so `rsc-engine.mjs?v=<timestamp>` imports:
   - the **previously cached** `chunk-<reactHash>.mjs` (still holding `ReactSharedInternalsServer.A = DefaultAsyncDispatcher_1`), and
   - the **new** `chunk-<rendererHash2>.mjs` (holding `DefaultAsyncDispatcher_2`).
5. Previously, `rsc-entry.mjs` unconditionally executed:
   ```js
   import * as edgeRenderer from "react-server-dom-webpack/server.edge";
   globalThis.__DINOU_EDGE_RENDERER__ = edgeRenderer;
   ```
   Replacing `globalThis.__DINOU_EDGE_RENDERER__` with the new chunk instance caused React's invariant check in `RequestInstance` to fail:
   ```js
   if (null !== ReactSharedInternalsServer.A && ReactSharedInternalsServer.A !== DefaultAsyncDispatcher)
     throw Error("Currently React only supports one RSC renderer at a time.");
   ```

### Fix Applied
**File:** `dinou/node/dev.js` (lines 1103–1121, inside `generateEntryFiles()`)

Track the `React.__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE` object alongside `globalThis.__DINOU_EDGE_RENDERER__` in the generated `rsc-entry.mjs`:

```js
// Auto-generated RSC Engine entry for Dev (Dual-Bundle)
import "./env-setup.mjs";
import "./route-modules.mjs";
import React from "react";
import * as edgeRenderer from "react-server-dom-webpack/server.edge";
const reactServerInternals =
  React?.__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE || null;
if (
  !globalThis.__DINOU_EDGE_RENDERER__ ||
  (reactServerInternals &&
    globalThis.__DINOU_EDGE_RENDERER_REACT_INTERNALS__ !== reactServerInternals)
) {
  globalThis.__DINOU_EDGE_RENDERER__ = edgeRenderer;
  globalThis.__DINOU_EDGE_RENDERER_REACT_INTERNALS__ = reactServerInternals;
}
export { handleRequest } from "${dinouDirSlash}/core/handler.js";
```

### Why This Is Safe
- **First boot:** initializes both `globalThis.__DINOU_EDGE_RENDERER__` and `globalThis.__DINOU_EDGE_RENDERER_REACT_INTERNALS__`.
- **HMR rebuild where `react.react-server` chunk hash did NOT change:** preserves the existing renderer bound to that exact `reactServerInternals` singleton (also avoiding races with any in-flight streaming RSC requests).
- **HMR rebuild where `react.react-server` chunk hash DID change:** `reactServerInternals` is a new object reference, so it cleanly swaps to the new `edgeRenderer` compiled against the new React internals.

### Exact Minimal Reproduction (100% Deterministic for `dinou-e2e`)

Forensic inspection of `.dinou/node-dev/chunks/rsc/` and `.dinou/node-dev/route-modules.mjs` revealed the exact code-splitting transition that reliably triggers the bug on unpatched Dinou (`10.1.0`):

**Why the chunk hash flips deterministically:**
- `route-modules.mjs` registers every file under `src/` as a dynamic `() => import(...)` entry point for `ctxA` (`splitting: true`).
- When `src/` contains **zero `"use client"` files and zero `"use server"` files** (e.g. only pure Server Components `src/layout.tsx` and `src/page.tsx`):
  - Only the main `rsc-engine` subgraph (`rsc-entry.mjs`, `dinou/core/slot.js`, `get-jsx.js`, `get-error-jsx.js`) imports `"react-server-dom-webpack/server.edge"`.
  - esbuild merges `react-dom.react-server` + `react-server-dom-webpack/server.edge` + `slot.js` + `get-error-jsx.js` + `get-jsx.js` into **one combined chunk** (~270 KB, e.g. `chunk-XB7GVVBZ.mjs`).
  - Meanwhile, `react.react-server` is already in its own standalone shared chunk (~32 KB, e.g. `chunk-S2VDWBYO.mjs`) because `src/page.tsx` and `src/layout.tsx` share it.
- The moment the **first `"use client"` file (or `"use server"` file)** is created under `src/` while `dinou dev` is running:
  - `route-modules.mjs` adds it as a dynamic import chunk, and `clientReferencesPlugin` (or `serverReferencesPlugin`) transforms it to import `createClientModuleProxy` (or `registerServerReference`) from `"react-server-dom-webpack/server.edge"`.
  - Because `"react-server-dom-webpack/server.edge"` is now shared by multiple entry chunks (`rsc-engine` + the new dynamic chunk), esbuild **splits it out** into a **new standalone chunk** (~235 KB, e.g. `chunk-XK3YS3TS.mjs`) while moving `slot.js` + `get-error-jsx.js` + `get-jsx.js` into a separate ~36 KB chunk (`chunk-6KON5EMM.mjs`).
  - `react.react-server` (`chunk-S2VDWBYO.mjs`) keeps its **exact same hash**, so Node's ESM cache reuses it with `ReactSharedInternalsServer.A` still pointing to the old chunk's `DefaultAsyncDispatcher`.
  - *(Note: the reverse transition — deleting the last `"use client"` / `"use server"` file under `src/` — merges the chunk back to ~270 KB and triggers the exact same hash mismatch.)*

**Exact step-by-step reproduction sequence:**
1. Start from a clean Dinou app whose `src/` has **no `"use client"` and no `"use server"` files**:
   - `src/layout.tsx` (plain Server Component layout)
   - `src/page.tsx`:
     ```tsx
     export default async function Page() {
       return <>hello</>;
     }
     ```
   - Ensure `.dinou/` is clean (or freshly initialized).
2. Start `dinou dev` (do **not** restart it during the test).
3. Send **`GET /`** and assert HTTP `200` containing `hello`.
   - *Critical precondition:* this first request executes `RequestInstance` from the initial ~270 KB chunk, setting `ReactSharedInternalsServer.A = DefaultAsyncDispatcher_1` on the cached `react.react-server` chunk.
4. While `dinou dev` is still running, create **one `"use client"` file** in `src/` (and optionally render it in `src/page.tsx`):
   - Create `src/components/counter.tsx`:
     ```tsx
     "use client";

     export function Counter() {
       return <button type="button">Counter OK</button>;
     }
     ```
   - Update `src/page.tsx`:
     ```tsx
     import { Counter } from "./components/counter";

     export default function Page() {
       return (
         <div>
           <h1>rebuilt</h1>
           <Counter />
         </div>
       );
     }
     ```
   *(Creating a `"use server"` file instead of `"use client"` triggers the exact same split via `serverReferencesPlugin`.)*
5. Wait for `dinou dev` to finish rebuilding (`Rebuilt in ...ms` log / HMR reload signal). **Do not restart the dev server.**
6. Send **`GET /`** again:
   - **Unpatched Dinou (`10.1.0`):** crashes with `Error: Currently React only supports one RSC renderer at a time.`
   - **Patched Dinou (with Fix 1):** returns HTTP `200` with `rebuilt` and `Counter OK`, with zero RSC renderer errors.
7. *(Optional reverse check)* Delete `src/components/counter.tsx`, revert `src/page.tsx` back to `export default async function Page() { return <>hello</>; }`, wait for rebuild, and send **`GET /`** again — should also return HTTP `200` with zero errors.

*(Confirmed live in `test-10.1.0` on branch `test-hmr-fix`: recreating the test files while patched `dinou dev` was running reproduced the exact `chunk-XB7GVVBZ.mjs` → `chunk-XK3YS3TS.mjs` split while `chunk-S2VDWBYO.mjs` stayed cached, and HMR updated `/` cleanly with zero errors.)*

---

## Fix 2: Discover Internal `"use client"` Submodules in Hybrid RSC+RCC Dependencies

### Symptom
Hybrid React 19 packages like `react-enhanced-suspense` v6 expose a Server-compatible entry point that dynamically branches to an internal `"use client"` module:

```text
dist/esm/index.js                  (no "use client")
  └─> dist/esm/enhanced-suspense.js (no "use client")
        ├─> dist/esm/e-s-server-component.js (pure RSC)
        └─> dist/esm/e-s-client-component.js ("use client")
```

Before this fix, `scanDependencyForClientComponents()` only checked top-level entry files (`main`, `module`, `exports`, and package root files). As a result:
- `node_modules/react-enhanced-suspense/dist/{esm,cjs}/e-s-client-component.js` was **not** discovered.
- It was absent from `ssr-client-manifest.mjs`, `knownClientFiles`, and client bundle manifests across Esbuild, Rollup, Webpack, and dev mode.
- Any Server Component rendering a prop combination that delegates to `ESClientComponent` (e.g. `<Suspense timeouts={[1000]}>...</Suspense>`) emitted a client reference pointing to `e-s-client-component.js` that was missing from the SSR/browser manifests.

### Fix Applied
**File:** `dinou/core/scan-dependency-components.js` (lines 35–87, 156–157, 221–253)

1. Added bounded relative-import traversal (`MAX_IMPORT_GRAPH_FILES = 300`) starting from the package's entry points (`candidateFiles`):
   - `extractRelativeSpecifiers(code)` extracts relative ESM `import`/`export ... from` and CJS `require(...)` specifiers (`./...` or `../...`).
   - `resolveRelativeModuleFile(fromFile, specifier, resolvedDepDir)` resolves extensionless/indexed relative JS/TS modules strictly confined inside `resolvedDepDir` (ignoring `.d.ts` and paths escaping the package directory).
2. During the BFS in `scanDependencyForClientComponents()`:
   - When a file matches `useClientRegex` and `isSupportedClientModule()`, it is added to `clientFiles` and **traversal stops for that branch** (everything imported beneath a `"use client"` boundary is already client-side).
   - Otherwise (shared/RSC barrel or dispatcher), its relative imports are queued for inspection up to `MAX_IMPORT_GRAPH_FILES`.
3. Bumped `computeDepsCacheSignature()` cache prefix from `"v3"` to `"v4"` so existing `.dinou/deps-client-cache.json` files automatically invalidate and rescan.

### Impact
Because Esbuild (`get-esbuild-entries.js`), Rollup (`rollup-plugin-react-client-manifest.js`), Webpack (`webpack.config.js`), dev (`dinou/node/dev.js`), and production dual-engine builders (`node`, `bun`, `deno`, `cloudflare`) all consume `scanProjectDependenciesForClientComponents[Async]`, this single change fixes discovery across **all** bundlers and targets.

---

## Fix 3: Bundle React-Dependent & Hybrid Packages in `dinou dev` RSC (`ctxA`)

### Symptom
In production builds (`dinou/node/bundle-dual-engine.js`), `react-enhanced-suspense` was bundled into `rsc-engine.mjs` under `conditions: ["react-server"]` and its internal `e-s-client-component.js` was transformed by `clientReferencesPlugin` into `createClientModuleProxy(...)`.

In `dinou dev`, however, `createDevExternalPackagesPlugin(true)` previously only skipped externalization if the **resolved entry point itself** (`index.js`) was in `knownClientFiles`:

```js
if (resolved && knownClientFiles && knownClientFiles.has(path.resolve(resolved))) {
  return null;
}
return { path: args.path, external: true };
```

Consequently, `"react-enhanced-suspense"` was marked `external: true` inside `.dinou/node-dev/chunks/rsc/`:
1. Node loaded `node_modules/react-enhanced-suspense/dist/esm/index.js` natively **without** the `"react-server"` condition, binding its `import ... from "react"` to Node's **client** `react` instead of `ctxA`'s bundled `react.react-server` (breaking `use()` in `onSuccess` inside pure RSCs).
2. Internal `"use client"` submodules (`e-s-client-component.js`) bypassed `clientReferencesPlugin` and were never converted into client reference proxies in dev mode.

### Fix Applied
**File:** `dinou/node/dev.js` (line 29; lines 1448–1535; lines 1607–1643)

1. Imported `builtinModules` from `"node:module"` so Node built-ins fast-path directly to `external: true`.
2. Added cached helpers:
   - `extractBarePackageName(specifier)` (supports scoped `@scope/pkg` and unscoped `pkg/subpath`).
   - `findNodeModulePackageDir(pkgName, startDir)` (walks up `node_modules/<pkgName>/package.json`, cached in `pkgDirLookupCache`, also supporting ESM-only packages where `require.resolve` may fail).
   - `hasReactServerCondition(exportsField)` (recursively checks `package.json#exports` for a `"react-server"` condition).
   - `packageNeedsRscBundling(pkgDir)` (cached in `pkgReactUsageCache` for `package.json` reads): returns `true` if:
     1. Any path in `knownClientFiles` resides inside `pkgDir` (case-insensitive prefix check on `win32`), **or**
     2. `package.json` declares `react` or `react-dom` in `dependencies`, `peerDependencies`, or `optionalDependencies`, or defines a `"react-server"` export condition.
3. In `createDevExternalPackagesPlugin(true)` (RSC `ctxA` only — SSR `ctxB` intentionally keeps `react` and external packages unbundled so SSR shares the Node `react` singleton):
   - If `packageNeedsRscBundling(pkgDir)` is `true`, return `null` so esbuild bundles the package into `ctxA` under `conditions: ["react-server"]` and runs `clientReferencesPlugin` on any internal `"use client"` submodules.
   - Non-React server packages (DB drivers, native addons, `zod`, etc.) remain `external: true` for fast dev rebuilds.

---

## Verification Performed

All checks were run against the ejected & patched `./dinou/` inside `test-10.1.0`:

1. **Syntax checks:**
   - `node --check dinou/node/dev.js` — passed.
   - `node --check dinou/core/scan-dependency-components.js` — passed.
2. **Dependency scanner check:**
   - Verified `scanProjectDependenciesForClientComponentsAsync()` discovers both:
     - `node_modules/react-enhanced-suspense/dist/cjs/e-s-client-component.js`
     - `node_modules/react-enhanced-suspense/dist/esm/e-s-client-component.js`
3. **Dev Dual-Bundle build (`DINOU_BUILD_DEV_ONLY=true node dinou/cli.js dev`):**
   - Exited with code `0`.
   - `.dinou/node-dev/rsc-entry.mjs` includes the `globalThis.__DINOU_EDGE_RENDERER_REACT_INTERNALS__` guard.
   - `.dinou/node-dev/ssr-client-manifest.mjs` registers both ESM and CJS `e-s-client-component.js` modules.
   - `.dinou/node-dev/chunks/rsc/*.mjs` bundles `ESServerComponent` and wraps `node_modules/react-enhanced-suspense/dist/esm/e-s-client-component.js` with `createClientModuleProxy(...)`.
4. **Production builds across all 3 Dinou bundlers:**
   - `npm run build` (Esbuild) — passed; `.dinou/node/ssr-client-manifest.mjs` includes `e-s-client-component` chunks.
   - `npm run build:node:rollup` (Rollup) — passed.
   - `npm run build:node:webpack` (Webpack 5) — passed.

---

## Suggested Upstream & `dinou-e2e` Follow-Ups

1. **Port these two file changes to the upstream `dinou` repository:**
   - `dinou/core/scan-dependency-components.js`
   - `dinou/node/dev.js`
2. **Note on `knownClientFiles` cache invalidation in `dev.js`:**
   - `packageNeedsRscBundling()` checks `knownClientFiles` live on every resolve call (not cached), and only caches the static `package.json` React-dependency check in `pkgReactUsageCache`. If `package.json` changes during a dev session, clearing `pkgDirLookupCache` / `pkgReactUsageCache` alongside dependency rescans could be added as a minor polish.
3. **Recommended E2E tests for `dinou-e2e`:**
   - **Dev HMR RSC renderer stability:** Start `dinou dev`, fetch `/`, add a new route + Server Function + Client Component (forcing `chunks/rsc/` re-splitting), then fetch `/` and the new route again; assert HTTP 200 and zero `"Currently React only supports one RSC renderer at a time."` errors.
   - **Hybrid RSC+RCC npm package in dev & prod (Esbuild, Rollup, Webpack):** Create a local fixture package in `node_modules/` with:
     - `index.js` (no `"use client"`) re-exporting a component that branches to `./server-part.js` (calls `React.use(promise)`) and `./client-part.js` (`"use client"` using `useState`).
     - Render both the pure-RSC path (including `use(promise)` / `onSuccess`) and the client-delegated path directly from a Server Component page.
     - Assert SSR HTML + browser hydration succeed without errors in `dinou dev`, `build:node:esbuild`, `build:node:rollup`, and `build:node:webpack`.
