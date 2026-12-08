# Future Enhancement Proposal: Dependency-Graph-Aware Layout HMR (`layout: true` via `ctxA` Metafile)

> **Status:** Proposal / Future Enhancement (post-`10.1.0`, e.g., `10.1.x` / `10.2.0`)  
> **Scope:** Development mode only (`dinou/node/dev.js`) — **zero production impact** and **zero changes required in the 3 browser HMR clients**  
> **Related Work:** Builds on the `10.1.0` cross-route Dev HMR cache invalidation fix (`w-hmr-fix.md`)

---

## 1. Background & Problem Statement

In Dinou `10.1.0`, all three dev HMR clients (`dinou/esbuild/react-refresh/esm-hmr/client.js`, `dinou/rollup/react-refresh/esm-hmr/client.js`, and `dinou/core/client-webpack.jsx`) handle `{ type: "rsc-update", path, layout }` by:

1. Invalidating client router caches via `window.__DINOU_INVALIDATE_CLIENT_CACHE__({ allPages: true, allLayouts: refreshLayout })`.
2. Refreshing the active view via `window.__DINOU_ROUTER_REFRESH__({ layout: refreshLayout })`.

Currently, `dinou/node/dev.js` broadcasts:

```js
await broadcastToClients({ type: "rsc-update", path: absFilePath });
```

without setting `layout`, so each browser HMR client infers `refreshLayout` solely from the edited filename:

```js
const refreshLayout = Boolean(
  data.layout ||
    (data.path &&
      (/(?:^|[\\/])layout(?:_functions)?\.[jt]sx?$/i.test(data.path) ||
        /[\\/]@[^\\/]+[\\/]/i.test(data.path) ||
        /\.module\.css$/i.test(data.path)))
);
```

### The Remaining Edge Case

Suppose a **layout** (or `layout_functions.ts` or `@slot/*`) imports a **shared Server Component or server-only helper module** whose filename is *not* `layout*`, *not* inside `@slot/*`, and *not* a `.module.css` file — for example:

- `src/components/ServerNavbar.tsx` (a Server Component without `"use client"`, imported by `src/layout.tsx`)
- `src/lib/docs-sidebar.ts` (a navigation config/helper imported by `src/docs/layout.tsx` or `src/docs/layout_functions.ts`)
- `src/components/FooterLinks.tsx` (a shared Server Component imported by `src/layout.tsx`)

*(Note: Client Components marked with `"use client"` are **not** affected — React Fast Refresh already updates them directly in the browser without needing `refreshLayout`.)*

When a developer edits `src/components/ServerNavbar.tsx` or `src/lib/docs-sidebar.ts`:

1. `dinou/node/dev.js` detects `hasServerChanges = true`, rebuilds `ctxA` (`rsc-engine.mjs`), reloads `rscModule`, and sends `{ type: "rsc-update", path: ".../src/lib/docs-sidebar.ts" }`.
2. Because the path does not match the filename heuristic, the browser HMR client computes `refreshLayout = false`.
3. The browser clears `pageCache` and refetches `/____rsc_page____/...`, **without** clearing `layoutCache` or refetching `/____rsc_layout____/...`.
4. The updated server output inside the layout is not visible until the developer manually reloads (`F5`) or touches `layout.tsx`.

---

## 2. Why Not a Naive Client Heuristic?

A naive workaround would be to flip the client regex to `refreshLayout = true` for *every* non-`page.*` / non-`page_functions.*` file. That has a clear downside:

- In real applications, 80–90% of edits to shared server modules (`src/components/Card.tsx`, `src/components/CodeBlock.tsx`, `src/lib/markdown.ts`, `src/data/*.ts`) are imported **only by pages**, not by layouts.
- Setting `refreshLayout = true` indiscriminately would cause every edit to a page helper to trigger an unnecessary `/____rsc_layout____` network round-trip, re-execute every `layout_functions.ts` (`getProps()` — potentially running DB/auth/filesystem queries) and every parallel `@slot/*` in the active layout chain, and evict `layoutCache` across all visited layout branches.

The right solution is **exact server-side dependency tracking**, keeping page-only helper edits fast while giving layout-imported server modules instant, zero-`F5` HMR.

---

## 3. Proposed Design: Exact Reverse-Dependency Tracking via `ctxA` Esbuild `metafile`

`dinou/node/dev.js` already compiles the entire RSC server bundle (`rsc-engine.mjs`) through a single incremental esbuild context: `ctxA = await createRscContext()` (around lines 1583–1622).

Even better, **all three browser HMR clients already honor `data.layout` (`Boolean(data.layout || ...)`)**, so the WebSocket protocol requires **zero client changes** and works uniformly across `dev:esbuild`, `dev:rollup`, and `dev:webpack`.

### Step 1 — Enable `metafile: true` in `createRscContext()`

In `dinou/node/dev.js` (`createRscContext`):

```js
async function createRscContext() {
  return esbuild.context({
    entryPoints: { "rsc-engine": path.join(devDir, "rsc-entry.mjs") },
    outdir: devDir,
    splitting: true,
    metafile: true,
    // ...existing options unchanged
  });
}
```

### Step 2 — Build a `layoutDependentFiles` Set from `result.metafile`

After each `ctxA.rebuild()`, inspect `result.metafile.inputs` to find every source file transitively imported by any layout root (`layout.*`, `layout_functions.*`, or `@slot/*`):

```js
let layoutDependentFiles = new Set();

const IS_WIN = process.platform === "win32";
const normalizeGraphPath = (absPath) => {
  const resolved = path.resolve(absPath);
  return IS_WIN ? resolved.toLowerCase() : resolved;
};

const LAYOUT_ROOT_RE =
  /(?:^|\/)(?:layout(?:_functions)?\.(?:[jt]sx?|mjs)|@[^/]+\/.+\.(?:[jt]sx?|mjs))$/i;

function stripEsbuildInputKey(rawKey) {
  if (!rawKey || typeof rawKey !== "string") return null;
  // Ignore virtual/plugin-namespaced inputs (e.g. "dinou-virtual:...", "client-ref:...")
  // while preserving Windows drive letters like "C:/..."
  const colonIdx = rawKey.indexOf(":");
  if (colonIdx > 1) return null;
  const noQuery = rawKey.split("?")[0].split("#")[0];
  return noQuery || null;
}

function updateLayoutDependentFiles(metafile) {
  const nextSet = new Set();
  if (!metafile || !metafile.inputs) {
    layoutDependentFiles = nextSet;
    return;
  }

  const inputs = metafile.inputs;
  const srcRootNorm = normalizeGraphPath(path.join(projectRoot, "src"));
  const stack = [];
  const visited = new Set();

  // 1. Seed DFS with all layout.*, layout_functions.*, and @slot/* files under src/
  for (const rawKey of Object.keys(inputs)) {
    const cleanKey = stripEsbuildInputKey(rawKey);
    if (!cleanKey) continue;
    const slashKey = cleanKey.replace(/\\/g, "/");
    if (!LAYOUT_ROOT_RE.test(slashKey)) continue;
    const absKey = path.resolve(projectRoot, cleanKey);
    const normKey = normalizeGraphPath(absKey);
    if (!normKey.startsWith(srcRootNorm)) continue;
    if (!visited.has(rawKey)) {
      visited.add(rawKey);
      stack.push(rawKey);
    }
  }

  // 2. Traverse server-side imports transitively
  while (stack.length > 0) {
    const currentKey = stack.pop();
    const cleanCur = stripEsbuildInputKey(currentKey);
    if (cleanCur) {
      nextSet.add(normalizeGraphPath(path.resolve(projectRoot, cleanCur)));
    }
    const entry = inputs[currentKey];
    if (!entry || !Array.isArray(entry.imports)) continue;

    for (const imp of entry.imports) {
      if (!imp || imp.external || !imp.path) continue;
      // Skip node_modules dependencies; only project modules trigger chokidar HMR edits
      if (/(?:^|[\\/])node_modules(?:[\\/]|$)/.test(imp.path)) continue;
      if (!visited.has(imp.path) && Object.prototype.hasOwnProperty.call(inputs, imp.path)) {
        visited.add(imp.path);
        stack.push(imp.path);
      }
    }
  }

  layoutDependentFiles = nextSet;
}

function isLayoutDependentPath(absFilePath) {
  if (!absFilePath) return false;
  return layoutDependentFiles.has(normalizeGraphPath(absFilePath));
}
```

#### Why `ctxA`'s Metafile Is Naturally Accurate for RSC Boundaries

Because `ctxA` runs `clientReferencesPlugin`, any `"use client"` file imported by `layout.tsx` is replaced with a synthetic client-reference proxy stub in the RSC bundle. Consequently:

- `ctxA`'s `metafile` **automatically stops at `"use client"` boundaries** — it will never misclassify client-only helper modules imported by a Client Component inside a layout as server layout dependencies.
- Conversely, **every** pure server helper, Markdown/data module, or shared Server Component transitively imported by `layout.tsx`, `layout_functions.ts`, or `@slot/*` **is** present in `ctxA`'s `metafile.inputs` and gets captured in `layoutDependentFiles` — including multi-hop chains (`layout.tsx` -> `ServerNavbar.tsx` -> `docs-nav.ts` -> `i18n-labels.ts`).

### Step 3 — Update `layoutDependentFiles` Across Every `ctxA.rebuild()` Call Site

In `dinou/node/dev.js`, extract a small helper or update every `ctxA.rebuild()` call site so the dependency set is never stale:

1. `doInitialBuild()` (~line 1739)
2. Lazy initial build path (~line 2707)
3. Structural rebuild path in `doRebuildBatch()` (`needsStructureRebuild`, ~line 2151)
4. Incremental server rebuild path in `doRebuildBatch()` (`hasServerChanges`, ~line 2179)
5. Both `ctxA.dispose(); ctxA = await createRscContext(); await ctxA.rebuild();` recovery/recreation paths (~lines 2480 and 2594)

Example:

```js
const rscBuildResult = await ctxA.rebuild();
updateLayoutDependentFiles(rscBuildResult?.metafile);
```

### Step 4 — Pass `layout` Flag in `flushPendingBroadcasts()`

In `dinou/node/dev.js` (`flushPendingBroadcasts`, around line 1894):

```js
for (const absFilePath of rscPaths) {
  const affectsLayout = isLayoutDependentPath(absFilePath);
  await broadcastToClients({
    type: "rsc-update",
    path: absFilePath,
    ...(affectsLayout ? { layout: true } : {}),
  });
}
```

*(Optional polish: if a single batch contains multiple edited files in `rscPaths`, emitting a single coalesced `{ type: "rsc-update", path: rscPaths[0], layout: rscPaths.some(isLayoutDependentPath) }` avoids redundant double refreshes on multi-file saves while preserving exact `layout` semantics.)*

---

## 4. Edge Cases & Subtle Interactions to Verify

1. **Dynamic `import()` inside `layout.tsx` / `layout_functions.ts`:**
   - Static dynamic imports (`await import("../lib/nav")`) appear in `entry.imports` with `kind: "dynamic-import"` and are traversed automatically by the BFS/DFS above.
2. **File edited *and* import newly added/removed in the same save:**
   - Because `updateLayoutDependentFiles(rscBuildResult.metafile)` runs **after** `ctxA.rebuild()` finishes and **before** `flushPendingBroadcasts()`, newly added layout imports are immediately reflected in the same rebuild cycle.
   - *Subtle case — removing an import from `layout.tsx`*: `layout.tsx` itself was edited, so `layout.tsx` matches both `LAYOUT_ROOT_RE` and the client regex → `layout: true` anyway.
3. **File moved/renamed or deleted (`add` / `unlink`):**
   - Already sets `needsStructureRebuild = true` → full `reload` broadcast, so `layoutCache` is wiped completely and `layoutDependentFiles` is rebuilt from the new `ctxA.rebuild()`.
4. **Shared module imported by *both* a `layout.tsx` and a `page.tsx`:**
   - Appears in `layoutDependentFiles` → broadcasts `{ type: "rsc-update", path, layout: true }`.
   - The HMR client clears both `pageCache` (`allPages: true`) and `layoutCache` (`allLayouts: true`) and calls `router.refresh({ layout: true })`, updating both the layout and the page in a single pass with zero `F5` and preserving Client Component state inside the layout (because `Router` transitions `layoutVersion` inside `startTransition` without changing element keys).
5. **Shared module imported *only* by `page.tsx` (never by any layout):**
   - Not in `layoutDependentFiles` → `layout` is omitted (`false`).
   - Behavior stays 100% identical to `10.1.0`: clears `pageCache` only, skips `/____rsc_layout____`, and does not re-run `layout_functions.ts`.
6. **Alias paths (`tsconfig.json` paths like `@/components/Navbar`) and CSS Modules:**
   - Esbuild's `metafile.inputs` records **resolved file paths** after `serverTsconfigAliasesPlugin` and `alias` resolution, so path aliases (`@/...`, `~/...`) work out of the box without any extra alias resolution logic.
   - Note on `serverCssModulesPlugin`: if `serverCssModulesPlugin` uses a custom namespace, `.module.css` files are already matched by the browser HMR client fallback regex (`/\.module\.css$/i`), so CSS Modules continue working seamlessly.
7. **Windows path casing & separators (`\` vs `/`):**
   - `normalizeGraphPath()` calls `path.resolve(...)` and lowercases on `win32`, ensuring `chokidar` paths (`C:\...\src\lib\nav.ts`) always match esbuild `metafile` keys (`src/lib/nav.ts`).
8. **Performance overhead:**
   - Esbuild builds the `metafile` object in memory during bundling; no file is written to disk.
   - The DFS visits only project files in `ctxA`'s graph (typically tens to a few hundred modules), taking `< 1–3 ms` per rebuild in dev mode.

---

## 5. Verification & Regression Test Plan (When Implemented)

Extend the cross-route HMR matrix in `tests/e2e/live-hmr.spec.ts` (across `dev:esbuild`, `dev:rollup`, and `dev:webpack`) with two targeted assertions:

1. **Positive case — Server helper imported by `layout.tsx`:**
   - Add `src/hmr-cross-route/shared-nav-data.ts` exporting `export const NAV_LABEL = "SHARED_NAV_V1";`, imported by `src/hmr-cross-route/layout.tsx` (and rendered as `<span data-testid="shared-nav">{NAV_LABEL}</span>`).
   - While viewing `/hmr-cross-route/a`, edit `shared-nav-data.ts` (`"SHARED_NAV_V1"` → `"SHARED_NAV_V2"`).
   - Assert `[data-testid="shared-nav"]` updates live to `"SHARED_NAV_V2"` with **zero `F5` reload** (`__HMR_SENTINEL__` intact).
   - Navigate out to `/`, edit `shared-nav-data.ts` (`"SHARED_NAV_V2"` → `"SHARED_NAV_V3"`), verify `/hmr-cross-route` is evicted from `window.__DINOU_LAYOUT_CACHE__`, then soft-navigate back to `/hmr-cross-route/a` via `<Link>` and assert `"SHARED_NAV_V3"`.

2. **Negative case — Server helper imported *only* by `a/page.tsx`:**
   - Add `src/hmr-cross-route/page-only-helper.ts` exporting `export const PAGE_HELPER = "HELPER_V1";`, imported solely by `src/hmr-cross-route/a/page.tsx`.
   - Record all `/____rsc_layout____` requests while viewing `/hmr-cross-route/a`, then edit `page-only-helper.ts` (`"HELPER_V1"` → `"HELPER_V2"`).
   - Assert the page updates live to `"HELPER_V2"`, `#layout-mount-id` and `#layout-counter` remain preserved, and **zero** `/____rsc_layout____` requests were triggered (proving zero performance regression for page-only helpers).
