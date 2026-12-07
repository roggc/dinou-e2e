# Architectural Implementation Guide: Imperative `notFound()` Helper in Dinou (`10.2.0`)

This document provides a complete, source-verified engineering blueprint for implementing an imperative **`notFound()`** helper (and optional companion `isNotFoundError()`) in Dinou — allowing any Server Component, `getProps()` loader, PPR dynamic `<Suspense>` hole, `<DinouCacheSlot>`, Server Function, or API Route Handler to abort execution declaratively and render the nearest segment's `not_found.tsx` with HTTP **`404 Not Found`** (and mid-ISR tombstone invalidation), with **zero changes** required in `client.jsx` or `client-webpack.jsx`.

---

## 1. Proposed Public API

### 1.1 Exports (`dinou` & `dinou/server`)

```ts
// Usage in any Server Component, page.tsx, nested child, layout.tsx, or page_functions.ts:
import { notFound } from "dinou"; // also exported from "dinou/server"

export default async function ProductPage({ params }: PageProps<"/products/[id]">) {
  const product = await db.findProduct(params.id);
  if (!product) {
    notFound(); // never returns — throws branded Dinou NotFound sentinel
  }
  return <ProductView product={product} />;
}
```

Also export `isNotFoundError(error: unknown): boolean` so developers who write defensive `try { ... } catch (err)` blocks inside Server Components or `getProps()` can cleanly rethrow control-flow sentinels:

```ts
import { notFound, isNotFoundError } from "dinou";

try {
  return await fetchOrNotFound(id);
} catch (err) {
  if (isNotFoundError(err)) throw err;
  // handle real domain error
}
```

### 1.2 Sentinel Module (`dinou/core/not-found.js` — new, ~35 lines)

Follow Dinou's exact existing control-flow sentinel convention (`err.$$type === "dinou-internal-redirect"` used across `get-jsx.js`, `handler.js`, `ppr-runtime.js`, and `cache-revalidate.js`):

```js
// dinou/core/not-found.js
const NOT_FOUND_ERROR_TYPE = "dinou-internal-not-found";
const NOT_FOUND_DIGEST = "DINOU_NOT_FOUND";

/**
 * Imperatively halts rendering/execution and instructs Dinou to render
 * the nearest segment `not_found.tsx` boundary with HTTP 404 Not Found.
 * @returns {never}
 */
export function notFound() {
  const err = new Error("Not Found");
  err.name = "DinouNotFoundError";
  err.$$type = NOT_FOUND_ERROR_TYPE;
  err.digest = NOT_FOUND_DIGEST;
  err.status = 404;
  throw err;
}

/**
 * Type guard to detect a `notFound()` control-flow sentinel.
 * @param {unknown} err
 * @returns {boolean}
 */
export function isNotFoundError(err) {
  return Boolean(
    err &&
      typeof err === "object" &&
      (err.$$type === NOT_FOUND_ERROR_TYPE || err.digest === NOT_FOUND_DIGEST)
  );
}

export default notFound;
```

> **Optional future companions (`forbidden()` / `unauthorized()`):** The exact same 15-line pattern (`$$type = "dinou-internal-http-error"`, `status = 403 | 401`) can later support `forbidden()` and `unauthorized()` without changing the catch-site architecture.

---

## 2. Why Dinou Already Has 80% of the Plumbing Built In (Source-Verified)

Auditing `apps/dinou/dinou/core/` reveals two existing primitives that `notFound()` plugs directly into:

1. **`getJSX(..., /* forceNotFound = */ true)` (`dinou/core/get-jsx.js:201–280`):**
   - Already handles resolving the nearest segment `not_found.(tsx|jsx|ts|js|mjs)` via `getFilePathAndDynamicParams(reqSegments, query, srcFolder, "not_found", true, false)`, running its optional `page_functions.getProps()`, honoring `no_layout_not_found`, marking `isNotFound.value = true`, and composing it cleanly inside ancestor layouts!
2. **`transitionPageToDynamicTombstone({ prevGen, notFound: true })` (`dinou/core/cache-revalidate.js:618–710`, `1218–1237`):**
   - Already handles transitioning a previously cached `200 OK` static/ISR/PPR route into a dynamic `404` tombstone across `FileSystemStorage`, `MemoryStorage`, `RedisStorage`, `CloudflareKVStorage`, and `DenoKVStorage` whenever `isNotFound.value === true` or `revalContext._statusCode === 404`!
3. **Existing `dinou-internal-redirect` catch sites:**
   - Every server render pipeline already checks `if (err && err.$$type === "dinou-internal-redirect")`, giving us the **exact map** of every catch site where `isNotFoundError(err)` must be handled.

---

## 3. Exact Codebase Touchpoints (~130 Lines Across 7 Files, `0` Lines in Client Routers)

| File | Exact Line(s) | Required Change |
|---|---|---|
| `dinou/core/not-found.js` *(new)* | — | Implement `notFound()` and `isNotFoundError(err)` |
| `dinou/index.js`, `dinou/server.js`, `dinou/index.d.ts`, `dinou/server.d.ts` | Exports | Re-export `notFound(): never` and `isNotFoundError(err: unknown): boolean` |
| `dinou/core/get-jsx.js` | Lines `486`, `574`, `623` + page/getProps catch | Re-throw `isNotFoundError(e)` from `@slot`, PPR layout probe, and layout probe so `notFound()` is **never** swallowed by `error.tsx`! |
| `dinou/core/handler.js` | Lines `2563`, `2689`, `4502`, `6325`, `6807` | Catch `isNotFoundError(err)` across Server Functions, Progressive Forms, RSC wire endpoints (`/____rsc_page____`, `/____rsc_layout____`), Direct SSR/ISG, and Streaming SSR — render `getJSX(..., forceNotFound: true)` with HTTP `404`, zero `console.error`, zero `dist2` caching |
| `dinou/core/ppr-runtime.js` | Lines `301`, `1005` | Catch `isNotFoundError(holeErr)` inside PPR dynamic holes — render nearest `not_found.tsx` into the hole + hoist `<meta name="robots" content="noindex" />` into `headHtml`, zero `[PPR Error]` fallback, zero `console.error` |
| `dinou/core/cache-revalidate.js` | Lines `1208`, `1866`, `1956`, `2036`, `2091` | Catch `isNotFoundError(e)` → set `isNotFound.value = true` and `revalContext._statusCode = 404` → automatically triggers `transitionPageToDynamicTombstone({ notFound: true })` |
| `dinou/core/cache-slot.js` | Live render & background SWR catches (`1118`, `1591`, `1957`) | Never poison slot cache or roll back silently on `isNotFoundError(err)`; propagate upward on live renders (and silently skip/evict on background SWR) |
| `dinou/core/build-static-pages.js` | Static pre-render loop (`1405`, `1781`) | If a `getStaticPaths` entry throws `notFound()` at build time, skip emitting `index.html` cleanly without failing the build |

> **Client Routers (`client.jsx` & `client-webpack.jsx`): ZERO changes needed.**
> When `/____rsc_page____/<route>` responds with HTTP `404` + `Content-Type: text/x-component` (a Flight payload of `not_found.tsx`), Dinou's client router already decodes and mounts the `not_found.tsx` element seamlessly inside the active layout (verified by Checks `#66`, `#85`, and `#90`).

---

## 4. Detailed Behavior Across Every Surface & Edge Case

### 4.1 Direct SSR / Cold ISG (`handler.js:6325` & `6807`)

When `page.tsx`, a nested async Server Component, `layout.tsx`, or `page_functions.getProps()` calls `notFound()`:
1. `isNotFoundError(err)` is caught at `handler.js:6325` (right beside `dinou-internal-redirect`):
   - Set `isNotFound.value = true`, `bridge.status(404)`, `genMeta.status = 404`.
   - Do **NOT** set `isError = true`, do **NOT** call `console.error`, do **NOT** invoke `onError()` telemetry.
   - Re-render the page using `getJSX(reqPath, queryObj, isNotFound, isDevelopment, /* forceNotFound = */ true, ...)`!
   - If the `not_found.tsx` lives inside a nested segment under a healthy cached layout, keep ancestor layouts intact (preserving `#90` nested `not_found.tsx` parity); if `no_layout_not_found` exists beside that `not_found.tsx`, render standalone without layouts.
   - **Cache rule:** Never write a dynamic `notFound()` response into `.dinou/dist2` / `StorageAdapter` as a `200 OK` static entry (mark `dynamicState.value = true` / skip static commit so a future creation of the DB record immediately succeeds with `200 OK`!).
2. **Late throw during React streaming SSR (`handler.js:6807`):**
   - If a deeply nested async component inside `<Suspense>` throws `notFound()` *before* headers flush, catch `isNotFoundError(ssrErr)` identically and return HTTP `404` + `not_found.tsx`.
   - If headers have already flushed (`200 OK` stream in flight), render nearest `not_found.tsx` inside the boundary + emit `<meta name="robots" content="noindex" />` so crawlers never index a soft-404.

### 4.2 Soft `<Link>` Navigation (`/____rsc_page____` & `/____rsc_layout____`, `handler.js:4502`)

1. Catch `isNotFoundError(err)` in the RSC wire `catch` block (`handler.js:4502`):
   - Call `getJSX(reqPath, queryObj, isNotFound, isDevelopment, /* forceNotFound = */ true, { segment })`.
   - Set `bridge.status(404)`, `bridge.setHeader("Content-Type", "text/x-component")`, `bridge.setHeader("X-Dinou-Cache-Mode", "dynamic")`, `bridge.setHeader("Cache-Control", "no-store, no-cache, must-revalidate")`.
   - Stream `pipeRSC(nfJsx, bridge, manifest, platformContext)`.
2. **Result in browser:** Soft `<Link>` renders the nearest segment `not_found.tsx` cleanly inside the persistent L1 layout (preserving L1 client state & `mountId`, `0` console errors, `0` ErrorBoundary flashes!).

### 4.3 PPR Dynamic Holes (`ppr-runtime.js:301` & `1005`)

When a PPR route's static shell has already flushed (`200 OK`) and a dynamic `<Suspense>` hole calls `notFound()`:
1. Both `ppr-runtime.js:301` (spliced RSC hole) and `ppr-runtime.js:1005` (streamed HTML hole) catch `isNotFoundError(holeErr)` right next to `dinou-internal-redirect`:
   - Do **NOT** log `console.error` or render `[PPR Error: ...]`.
   - Resolve the nearest `not_found.tsx` via `getFilePathAndDynamicParams(reqSegments, queryObj, srcFolder, "not_found", true, false)` + `importModule(notFoundPath)` (falling back to a clean minimal `<div>Not Found</div>` if no `not_found.tsx` exists).
   - Render that `not_found.tsx` element as the hole's resolved content (`resolvedHolesOut` + `html`).
   - Prepend `<meta name="robots" content="noindex" />` to `headHtml` so `buildPprHoleChunk()` hoists `noindex` into `<head>` (matching standard PPR soft-404 SEO hygiene).

### 4.4 Mid-ISR Transitions & Distributed Tombstones (`cache-revalidate.js:1208–1237`)

Suppose `/products/42` was cached with `revalidate = 60` (`200 OK` static/PPR), then product `42` is deleted from the database, and either TTL expires or `revalidatePage("/products/42")` / `revalidateTag("product:42")` runs:
1. `cache-revalidate.js` re-executes `/products/42`, which calls `notFound()`.
2. Catch `isNotFoundError(e)` at lines `1208`, `1866`, `1956`, `2036`, `2091`:
   - Set `isNotFound.value = true;` and `revalContext._statusCode = 404;`.
   - Lines `1218–1237` immediately invoke `transitionPageToDynamicTombstone({ prevGen, notFound: true })`, preserving `._old` causal snapshots for in-flight tabs while flipping all fresh requests (across Node, Redis, Cloudflare KV, and Deno KV) to live HTTP **`404`** `not_found.tsx`!
3. If product `42` is later re-created and `revalidatePage("/products/42")` runs again, the route cleanly recovers back to `200 OK`!

### 4.5 `<DinouCacheSlot>` & Server Functions & Route Handlers

- **`<DinouCacheSlot>` (`cache-slot.js`):**
  - On live render: never write to cache and never roll back silently — rethrow `isNotFoundError(err)` so the enclosing page/hole handles the 404.
  - On background SWR revalidation (`1118`, `1591`): swallow cleanly without logging a `500` error (and evict stale cache key so the next live request sees the 404).
- **Server Functions (`handler.js:2563` & `2689`):**
  - Catch `isNotFoundError(e)` and respond with HTTP `404` (`Response.json({ error: "Not Found", digest: "DINOU_NOT_FOUND" }, { status: 404 })`) without logging `console.error`.
- **API Route Handlers (`route.ts`):**
  - Catch `isNotFoundError(err)` in `dispatchApiRouteHandler()` and return `new Response("Not Found", { status: 404 })`.

### 4.6 Interaction With `render-jsx-to-client-jsx.js` During PPR Build

- At `render-jsx-to-client-jsx.js:872` (PPR build-time `<Suspense>` postpone catcher): verify `isNotFoundError(err)` is **never** treated as a PPR postpone! If a static shell calls `notFound()` at build time, it propagates cleanly to `build-static-pages.js` (which skips generating `index.html`) rather than emitting a broken dynamic hole.

---

## 5. Verification & Test Plan

### 5.1 Unit Tests (`tests/unit/not-found.test.mjs`)
- `notFound()` throws an `Error` matching `isNotFoundError(err) === true` with `digest === "DINOU_NOT_FOUND"` and `status === 404`.
- `isNotFoundError(new Error("boom")) === false`, `isNotFoundError(null) === false`.

### 5.2 Production E2E Tests (`tests/e2e/imperative-not-found.spec.ts`)
1. **Direct SSR from deeply nested async Server Component:** returns HTTP **`404`**, renders nearest segment `not_found.tsx` inside L1 layout, `0` console/hydration errors, `0` `onError()` telemetry calls.
2. **Soft `<Link>` navigation:** navigates to a page calling `notFound()`, renders nested `not_found.tsx` inside mounted L1 layout (preserving L1 client counter & `mountId`), then recovers on soft-nav back to healthy sibling.
3. **`getProps()` throwing `notFound()`:** returns HTTP `404` + nearest `not_found.tsx` on both Direct SSR and soft-nav.
4. **PPR Dynamic Hole calling `notFound()`:** static shell renders intact (`100`), hole renders nearest `not_found.tsx` (NOT `[PPR Error]`), and `<meta name="robots" content="noindex">` is hoisted into `<head>`.
5. **Mid-ISR `200 → 404 → 200` lifecycle:** warm cached ISR route (`200 OK`), toggle DB flag so component calls `notFound()`, trigger `revalidatePage()` / wait 1s TTL → next request returns true HTTP **`404`** + `not_found.tsx` (and causal `_old` tab still hydrates cleanly); restore DB flag → recovers to `200 OK`.
6. **Build-time SSG (`getStaticPaths`):** one pre-listed ID throws `notFound()` during `dinou build` → build succeeds (`exit 0`), valid IDs are pre-rendered, and requesting the skipped ID returns HTTP `404`.
7. **Server Function & `route.ts`:** calling `notFound()` returns HTTP `404` cleanly without stack leaks or `500`.
