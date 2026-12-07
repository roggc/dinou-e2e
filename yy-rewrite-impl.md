# Architectural Implementation Guide: Transparent Middleware `rewrite()` in Dinou (`10.2.0`)

This document provides a complete, source-verified engineering blueprint for implementing **transparent server-side URL `rewrite()`** in Dinou's `onRequest` plugin hook — serving an internal route (e.g. `/internal/tenant-a/shop` or `/experiments/landing-b`) under a clean public URL (`/shop`) while keeping `window.location.pathname === "/shop"` intact across Direct SSR/SSG/PPR, soft `<Link>` navigation, `router.refresh()`, `<Link prefetch>`, Server Functions, and the 3D Caching Cube.

> **Why this is scoped for `Dinou 10.2.0` (not `10.1.0`):**
> Unlike per-request CSP `nonce` stamping (`dinou/core/csp-nonce.js`), which is 100% orthogonal at `handleRequest()`'s single HTTP exit point with zero client-router changes, transparent `rewrite()` breaks a foundational invariant used across **11 call sites in `client.jsx` and `client-webpack.jsx`**: that `window.location.pathname` statically determines the active `layoutKey` and `pageCache` identity. Implementing it cleanly requires coordinated changes across the server handler, both client routers, Server Function proxy headers, and cache-revalidation path resolution.

---

## 1. Proposed Public API (`onRequest` Plugin Hook)

Keep the API universal across all 5 runtimes (Node, Cloudflare Workers, Deno, Bun, Netlify) and idiomatic alongside `context.res.redirect(...)`:

### 1.1 Ergonomic API Shape

Add `context.rewrite(target, options?)` on `RequestContextStore` (and optionally a standalone `rewrite(target, options?)` helper exported from `"dinou"` / `"dinou/server"`):

```ts
// dinou.config.js
export default {
  plugins: [
    {
      name: "tenant-ab-rewrite",
      onRequest(request, context) {
        if (context.req.path === "/shop") {
          const variant = context.req.cookies.ab_variant === "beta" ? "beta" : "alpha";
          return context.rewrite(`/internal/shop/${variant}`);
        }
      },
    },
  ],
};
```

**Execution semantics:**
- `context.rewrite(target, options?)` returns a lightweight branded sentinel object `{ $$dinouRewrite: true, target, options }` AND records `context._rewriteTarget` on `rootContext`.
- Returning `context.rewrite(...)` immediately stops subsequent `onRequest` plugins from running (consistent with returning a `Response`), while calling `context.rewrite(...)` without `return` still allows downstream logging/CSP/header plugins (like `z105-csp-nonce`) to execute on the rewritten request.
- **Query string semantics:** Resolve `new URL(target, requestUrl.origin)`.
  - If `target` has no query string (`"/internal/shop/alpha"`), preserve the incoming request's original query parameters (`?sort=price`) by default (`preserveQuery: true`).
  - If `target` includes query parameters (`"/internal/shop/alpha?tier=pro"`), merge target params on top of incoming params (or replace when `{ preserveQuery: false }`).

### 1.2 Mandatory Security & Loop Guards

Before accepting a rewrite target in `handler.js`:
1. **Same-origin internal paths only:** Reject external origins (`https://evil.invalid`), protocol-relative (`//evil.invalid`), backslash (`/\evil.invalid`), null bytes (`\0`), and path traversal (`..`). Throw/log in dev and ignore or return `400` safely in prod.
2. **Forbidden internal wire prefixes:** Reject targets starting with `/____rsc_`, `/____server_function____`, or `/.dinou/` so a buggy plugin cannot forge internal RSC endpoints or expose private build artifacts.
3. **Rewrite loop cap:** Enforce a hard maximum rewrite depth (e.g., `MAX_REWRITES = 1` per HTTP request, or `<= 3` if explicit chained plugin rewrites are supported) so `A → B → A` can never infinite-loop.
4. **Stealth / Non-Leakage:** Never emit the raw rewritten target pathname into public HTML or unrequested headers unless strictly needed for layout lookup — prefer an opaque layout key or only the matched layout segment key (see §3.3).

---

## 2. Exact Codebase Touchpoints (Source-Verified)

### 2.1 Files to Modify

| File | Role | Scope of Change |
|---|---|---|
| `dinou/core/handler.js` | Universal request dispatch (`handleRequestInner`, `/____rsc_*`, `/____server_function____`, SSR/SSG/PPR HTML) | Core rewrite dispatch, `publicPath` vs internal `pathname`, wire headers (`X-Dinou-Rewritten`, `X-Dinou-Layout-Key`), `x-dinou-target-path` layout resolution, SSR bootstrap script injection, Server Function `x-dinou-current-path` resolution |
| `dinou/core/request-context.js` | ALS context & `RESERVED_CTX_KEYS` | Add `"_rewriteTarget"`, `"_isRewritten"`, `"_publicPath"`, `"_resolvedPath"` to `RESERVED_CTX_KEYS` |
| `dinou/core/client.jsx` | Esbuild / Rollup client SPA router | Track rewritten routes & server-supplied layout keys, pass `X-Dinou-Target-Path` on layout fetches, force volatile `pageCache`, handle layout swaps on soft-nav / `router.refresh()`, reconcile `X-Dinou-Revalidated` |
| `dinou/core/client-webpack.jsx` | Webpack client SPA router | Exact mirror of `client.jsx` changes |
| `dinou/core/ppr-runtime.js` | Cached PPR shell resumption (`handlePprResume`) | Ensure PPR resume injects `window.__DINOU_REWRITTEN__` & `window.__DINOU_ACTIVE_LAYOUT__` onto the live response stream (NEVER into cached `.dinou/dist2` shell files) |
| `dinou/core/server-function-proxy.js` & `server-function-proxy-webpack.js` | Client Server Function caller & `X-Dinou-Revalidated` handler | Evict active rewritten entries from `pageCache` / `layoutCache` when `X-Dinou-Revalidated` fires |
| `dinou/index.d.ts` & `dinou/server.d.ts` | Public TypeScript declarations | Add `rewrite(target: string, options?: RewriteOptions): DinouRewriteResult` on `RequestContextStore`, `publicPath?: string` on `req`, and update `DinouPlugin.onRequest` return type to `Promise<Response \| DinouRewriteResult \| void> \| Response \| DinouRewriteResult \| void` |

---

## 3. Deep Technical Design by Layer

### 3.1 Server Request Lifecycle (`dinou/core/handler.js`)

Currently in `handleRequestInner()` (lines `2348–2410`):
- `pathname` is `const` (`url.pathname`), and `logicalPathname` is computed once via `normalizeLogicalRequestPathname(pathname, headersObj)` (lines `1822–1848`).
- After Step 4 (`Plugin onRequest Hook`), dispatch branches into:
  - Step 5: `POST /____server_function____` (line `2411`)
  - Step 5b: Progressive `<form action>` POST
  - Step 6: RSC wire endpoints `/____rsc_page____*`, `/____rsc_layout____*`, `/____rsc_payload____*`, `/____rsc_slot____*` (lines `2830–4530`)
  - Step 7: Page HTML SSR / SSG / ISR / PPR (`GET /*`, lines `4532–7390`)

**Required refactoring in `handleRequestInner()`:**
1. Change `let pathname = url.pathname;` and track:
   ```js
   const originalPathname = pathname;
   let publicPathname = logicalPathname;
   let isRewritten = false;
   let rewrittenTargetPath = null;
   ```
2. Extend `normalizeLogicalRequestPathname(pathname, headersObj)` (line `1822`):
   - For `/____rsc_layout____*` requests, if `headersObj["x-dinou-target-path"]` is present (e.g. `"/shop"`), set `logicalPathname` to that target path so `onRequest` plugins matching `context.req.path === "/shop"` run consistently on layout fetches too!
3. When a plugin invokes `context.rewrite(rawTarget, opts)` during Step 4:
   - Validate and sanitize `rawTarget` (same-origin internal path, no traversal, no `/____rsc_*`).
   - Update `queryObj` if `rawTarget` carries query parameters.
   - Compute `rewrittenTargetPath` (normalized pathname, e.g. `"/internal/shop/alpha"`).
   - Mark `isRewritten = true`, `rootContext._isRewritten = true`, `rootContext._publicPath = publicPathname`, `rootContext._resolvedPath = rewrittenTargetPath`.
   - Update `simReq`:
     - `simReq.publicPath = publicPathname` (`"/shop"` — what the user's browser URL bar shows)
     - `simReq.path = rewrittenTargetPath` (`"/internal/shop/alpha"` — what Dinou's router, params, and segment loaders resolve)
     - `simReq.url = rewrittenTargetPath + mergedSearch`
   - Rewrite `pathname` **preserving the wire protocol prefix**:
     - Direct HTML (`GET /shop`) → `pathname = "/internal/shop/alpha"`
     - Page RSC (`GET /____rsc_page____/shop`, `_static`, `_old`, `_old_static`) → `pathname = "/____rsc_page____/internal/shop/alpha"` (and force live/non-`_static` resolution if needed!)
     - Layout RSC (`GET /____rsc_layout____/...` with `x-dinou-target-path: /shop`) → resolve the rewritten target's actual layout key via `getActiveLayoutChain(rewrittenSegments, queryObj, srcFolder)` and rewrite `pathname = "/____rsc_layout____" + resolvedCleanLayoutKey`!
     - Slot RSC (`GET /____rsc_slot____/<id>` with `x-dinou-current-path: /shop`) → keep `/____rsc_slot____/<id>` intact; only `simReq.path` updates to `"/internal/shop/alpha"`.
     - Server Function (`POST /____server_function____` with `x-dinou-current-path: /shop`) → keep `/____server_function____` intact, and rewrite `simReq.headers["x-dinou-current-path"]` to `"/internal/shop/alpha"` so relative `revalidatePath("./")` / `revalidatePage("./")` inside the action invalidates the actual rewritten route artifact on disk/KV!

### 3.2 Cached Artifact Isolation (Zero Cache Poisoning)

A rewritten route `/shop` may resolve to a **cached static/ISR/PPR route** `/internal/shop/alpha` (`revalidate = 3600`):
- **Golden Rule (same principle as `csp-nonce.js`):**
  - **NEVER** persist rewrite metadata (`window.__DINOU_REWRITTEN__`, `window.__DINOU_ACTIVE_LAYOUT__`, or `window.__DINOU_PAGE_CACHE_MODE__ = "dynamic"`) into `.dinou/dist2`, `MemoryStorage`, `RedisStorage`, `CloudflareKVStorage`, or `DenoKVStorage`.
  - Cached files for `/internal/shop/alpha` remain 100% pure and shareable whether accessed directly at `/internal/shop/alpha`, via `/shop`, or via another alias `/store`.
  - Inject rewrite bootstrap metadata **strictly into the live outgoing HTTP `Response`** at delivery time (in `handler.js` for cached HTML / dynamic SSR, and in `ppr-runtime.js` `handlePprResume` for cached PPR shells).

### 3.3 Client Router Protocol (`client.jsx` & `client-webpack.jsx`)

This is the most critical piece — solving all **11 `getLayoutKey(window.location.pathname)` call sites** in `client.jsx` (lines `95, 334, 860, 1209, 1714, 1719, 1805, 1836, 2026`) without breaking non-rewritten routes or adding network round-trips to normal navigations:

#### A. Wire Headers & Bootstrap Globals (emitted ONLY when `isRewritten === true`)
1. **On Direct SSR / SSG / PPR HTML response:**
   - Emit inside `<head>` (at response delivery time, never persisted to cache):
     ```html
     <script>
       window.__DINOU_REWRITTEN__ = true;
       window.__DINOU_ACTIVE_LAYOUT__ = "/internal/shop"; // or null for no_layout
       window.__DINOU_PAGE_CACHE_MODE__ = "dynamic";
       window.__DINOU_LAYOUT_CACHE_MODE__ = "dynamic";
     </script>
     ```
   - `client.jsx` line `2021` already honors `window.__DINOU_ACTIVE_LAYOUT__` on initial hydration! Extend it to also handle explicit `null` (`window.__DINOU_ACTIVE_LAYOUT__ === null` for rewritten `no_layout` targets, distinguishing `undefined` vs `null`).
2. **On `/____rsc_page____/*` wire response:**
   - Emit:
     - `X-Dinou-Rewritten: 1`
     - `X-Dinou-Layout-Key: <resolvedLayoutKey>` (e.g. `"/"`, `"/internal/shop"`, or `"__NONE__"` for `no_layout`)
     - `X-Dinou-Cache-Mode: dynamic` (forces `volatilePageCacheKeys.add(url)` on the client so future `<Link href="/shop">` navigations ALWAYS re-ask the server in case cookies/headers/A-B variant changed!)

#### B. Client-Side Rewritten Route Registry (`client.jsx` & `client-webpack.jsx`)
Maintain a small LRU-bounded map (max 50 entries, matching `pageCache`):
```js
// Maps public route pathname (e.g. "/shop") -> server-reported layoutKey (e.g. "/internal/shop" or null)
const rewrittenLayoutKeys = new Map();
```
1. **Helper `resolveEffectiveLayoutKey(pathname)`:**
   - Replaces raw `getLayoutKey(pathname)` across `Router`, `navigate()`, `refresh()`, `setBoundedLayoutCache()`, and `prefetch()`:
     ```js
     const resolveEffectiveLayoutKey = (pathname) => {
       const clean = pathname.split("?")[0].split("#")[0] || "/";
       if (rewrittenLayoutKeys.has(clean)) {
         return rewrittenLayoutKeys.get(clean);
       }
       return getLayoutKey(clean);
     };
     ```
2. **When `/____rsc_page____/shop` responds with `X-Dinou-Rewritten: 1`:**
   - Parse `serverLayoutKey = raw === "__NONE__" ? null : raw`.
   - Record `rewrittenLayoutKeys.set(cleanUrl, serverLayoutKey)`.
   - Force `applyPageCachePolicy(url, "dynamic", null)`.
   - **Layout mismatch reconciliation (the key to A/B & cross-layout rewrites!):**
     - Compare `serverLayoutKey` with the `layoutKey` currently active for `url`.
     - **Case 1 (`serverLayoutKey === currentLayoutKey`):** Same layout tree (e.g. both under root `"/"`). Zero extra network requests! Page swaps immediately while `window.location.pathname` stays `"/shop"`.
     - **Case 2 (`serverLayoutKey !== currentLayoutKey`):** Cross-layout rewrite (e.g., `/shop` rewrote to `/internal/tenant-a/shop` which has its own `layout.tsx`, or a cookie change during `router.refresh()` switched `Layout A → Layout B`):
       - Evict the mismatched layout entry and trigger a React state update (`setRewrittenLayoutEpoch((n) => n + 1)`) so `Router` re-reads `resolveEffectiveLayoutKey(cleanRoutePath)` → gets `serverLayoutKey` and fetches `/____rsc_layout____` with header `X-Dinou-Target-Path: /shop`!
       - Because the response arrives before or during React's `startTransition`, React commits the new layout + new page atomically without flashing the wrong layout and without changing `window.location.pathname`!
3. **Pass `X-Dinou-Target-Path` on `/____rsc_layout____` fetches (`getLayoutPayload`, line `1185`):**
   - When `rewrittenLayoutKeys.has(activePublicPath)` (or unconditionally pass `X-Dinou-Target-Path: activePublicPath` on layout fetches), the server's `onRequest` hook ALWAYS sees `context.req.path === "/shop"` on layout fetches and rewrites them cleanly to the active variant's layout!
4. **On `router.refresh()` (`refresh()`, line `1787`):**
   - If `rewrittenLayoutKeys.has(currentPathname)` (or `window.__DINOU_REWRITTEN__`), `refresh()` should also clear the current layout cache entry when `X-Dinou-Layout-Key` changes on the refreshed page response (even for page-only `router.refresh()`, because an A/B cookie flip might move `/shop` from Layout A to Layout B!).
   - Keep `window.location.pathname` strictly unchanged (`"/shop"`).
5. **On `<Link prefetch>` (`window.__DINOU_PREFETCH__`, line `1829`):**
   - If a prefetched `/____rsc_page____/shop` responds with `X-Dinou-Rewritten: 1`, do **NOT** pin it permanently in `pageCache` (mark volatile via `X-Dinou-Cache-Mode: dynamic`) so changing an A/B cookie between hover/prefetch and click never serves the wrong variant.
6. **On `popstate` (Browser Back / Forward):**
   - Preserve `window.location.pathname === "/shop"` cleanly; because rewritten routes are marked volatile, returning via `<Link>` re-evaluates `onRequest`, while `popstate` restores the cached snapshot (or re-fetches if evicted).

### 3.4 Interaction With `usePathname()`, `useParams()`, and Server Functions

| Primitive | Expected Behavior Under `/shop → /internal/shop/[variant]` | Notes |
|---|---|---|
| `window.location.pathname` | `"/shop"` | Never mutated by a rewrite |
| Client `usePathname()` | `"/shop"` | Mirrors browser URL bar (matches Next.js `usePathname()`) |
| Server `getContext().req.path` | `"/internal/shop/alpha"` | Internal resolved route (consistent with `getProps` / `params`) |
| Server `getContext().req.publicPath` | `"/shop"` | New field exposing the original pre-rewrite browser pathname |
| Route `params` in `page.tsx` / `page_functions.ts` | `{ variant: "alpha" }` | Extracted from rewritten target `/internal/shop/[variant]` |
| Server Function `revalidatePath("./")` | Invalidates `/internal/shop/alpha` | Works because `handler.js` rewrites `x-dinou-current-path` via `onRequest` before `createServerFunctionContext` |
| Client `X-Dinou-Revalidated` | Evicts `/shop` from `pageCache` | In `server-function-proxy.js`, when `rewrittenLayoutKeys.size > 0` and any `pages` invalidation arrives, evict active rewritten route key from `pageCache` |
| `dinou export-static` | N/A (`onRequest` does not run on zero-logic static hosts) | Skip cleanly when `isStaticExportMode()` is active |

---

## 4. Phased Implementation Plan (Recommended Order for `10.2.0`)

To keep diffs auditable and minimize regression risk across `#1–#105`:

1. **Phase 1 — Server-Side Core (`handler.js`, `request-context.js`, `ppr-runtime.js`, `.d.ts`):**
   - Implement `context.rewrite(target, options)` sentinel, security/loop validators, `simReq.publicPath`, wire-prefix-preserving rewrite dispatch (HTML + `/____rsc_page____` + `/____rsc_layout____` + `/____rsc_slot____` + `/____server_function____`), and response-delivery-only headers/globals (`X-Dinou-Rewritten`, `X-Dinou-Layout-Key`, `window.__DINOU_REWRITTEN__`, `window.__DINOU_ACTIVE_LAYOUT__`).
   - Add fast Node unit tests (`tests/unit/rewrite-security.test.mjs`) for loop protection, open-rewrite/external-origin rejection, `/____rsc_*` prefix rejection, query merging, and zero `.dinou/dist2` cache poisoning.
2. **Phase 2 — Client Router Parity (`client.jsx`, `client-webpack.jsx`, `server-function-proxy*.js`):**
   - Introduce `rewrittenLayoutKeys` LRU map, `resolveEffectiveLayoutKey()`, `X-Dinou-Target-Path` header on layout fetches, dynamic layout reconciliation on `X-Dinou-Layout-Key` mismatch, `router.refresh()` A/B layout swap handling, and `X-Dinou-Revalidated` eviction.
3. **Phase 3 — Benchmark Check `#106` (`rigorous-z-106-mw-rewrite`, `1:1 Parity` vs. Next.js `NextResponse.rewrite`):**
   - Implement identical fixtures on `apps/dinou` (`onRequest` `context.rewrite`) and `apps/next` (`proxy.ts` `NextResponse.rewrite`):
     - Public URL `/rigorous/z/mw-rewrite/shop` rewriting by cookie `z106_variant` (`"alpha"` vs `"beta"`) to `/rigorous/z/mw-rewrite/internal/[variant]` (where `alpha` and `beta` have **distinct nested `layout.tsx` segments**, PPR cached shells + dynamic holes, and a Server Action calling `revalidatePath("./")`).
     - Assert across **all 7 sub-cases**:
       1. Direct SSR (`variant=alpha`): renders `alpha` layout + page + dynamic hole while `new URL(page.url()).pathname === "/rigorous/z/mw-rewrite/shop"` (0 hydration errors).
       2. Direct SSR (`variant=beta`) on same cached static/PPR internal targets: renders `beta` layout + page with zero cross-contamination and zero `.dinou/dist2` poisoning.
       3. Soft `<Link href="/rigorous/z/mw-rewrite/shop">` from `/public`: mounts the rewritten nested layout, renders `alpha`, keeps `window.location.pathname === "/rigorous/z/mw-rewrite/shop"`, 0 errors.
       4. Cookie switch (`alpha → beta`) + `router.refresh()`: swaps cleanly from `alpha` layout+page to `beta` layout+page while URL bar remains `"/rigorous/z/mw-rewrite/shop"`.
       5. `<Link prefetch>` before cookie switch → switch cookie → click `<Link>`: serves fresh `beta` (no stale prefetch cache poisoning).
       6. Server Action calling `revalidatePath("./")` from `/shop`: invalidates `/internal/beta` cleanly and updates DOM on refresh.
       7. Security negative checks: plugin attempting `context.rewrite("https://evil.invalid")` or `context.rewrite("//evil.invalid")` or `context.rewrite("/____rsc_page____/x")` is safely rejected without crashing or open-redirecting.
4. **Phase 4 — Full Regression Gate:**
   - Run the complete **`106 / 106`** `dinou-benchmark` suite (`--checks=1-106`) AND the `dinou-e2e` 3-bundler matrix (`esbuild` / `webpack` / `rollup` + `dev` HMR + Cloudflare/Deno/Bun/Netlify adapters) to confirm **zero regressions** across the entire 3D Caching Cube (`#14–#90`) and Series Z (`#91–#105`).
