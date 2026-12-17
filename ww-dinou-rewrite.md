# Dinou RFC / Technical Design: Native Request URL Rewrite Support (`context.rewrite`)

- **Target Version:** `dinou@10.3.0`
- **Baseline Analyzed:** `dinou@10.2.1`
- **Implementation Status:** Implemented & E2E-verified across all bundlers (`esbuild`, `rollup`, `webpack`), all 3 browsers (`chromium`, `firefox`, `webkit`), multi-tenant concurrency stampede tests, and full `dinou-e2e` GitHub Actions matrix (Node, Cloudflare Workers, Deno, Bun, dev & prod).
- **Subsystems:** Plugin Middleware (`onRequest`), Universal Rewrite Module (`rewrite.js`), Universal Request Handler (`handler.js`), Request Context ALS (`request-context.js`), Relative Cache Revalidation (`cache-revalidate.js`), Segmented Client SPA Routers (`client.jsx` & `client-webpack.jsx`), 3D Cube Cache System (X / Y / Z), Security / CSRF
- **Motivating Use Cases:** Multi-tenant SaaS storefronts with wildcard subdomains (`taller-norte.tiendly.com`, `taller-norte.localhost:3000`) and verified custom domains (`www.tallernorte.es`) in **Tiendly**, plus cookie/header A/B experiments, i18n locale routing, and vanity URLs.

---

## 1. Executive Summary

In `dinou@10.2.1`, plugins registered in `dinou.config.ts` can inspect every incoming request via `plugin.onRequest(request, context)` and either:
- short-circuit the request by returning a Web `Response` (e.g. `302` redirect, API endpoint, webhook, `401`/`403` guard), or
- mutate `context` and let Dinou proceed with the original URL.

However, Dinou currently has **no native internal URL rewrite primitive** (analogous to `NextResponse.rewrite()`). In `dinou/core/handler.js`, `pathname` is captured once as an immutable `const` from `new URL(request.url).pathname` (line 2386), and both segmented RSC routing (line 2973) and SSR/SSG/ISR/PPR routing (line 4710) parse `reqSegments` directly from that original `pathname`.

Because Dinou uses a **3D Layered Segmentation architecture** (Horizontal `layout.rsc` + `page.rsc` separation, Vertical `<DinouCacheSlot>` micro-ISR, Temporal PPR shells, and a client-side segmented SPA router that predicts layout boundaries via `getLayoutKey(window.location.pathname)`), a naive rewrite that only mutates `pathname` on the server would introduce subtle, severe bugs:
1. **Client `layoutCache` collisions** during SPA navigation between rewritten routes and non-rewritten routes (e.g. `/` rewritten to `/s/taller-norte` colliding with `/item/123` under root layout `/`).
2. **Double-rewrite loops** when the client fetches `/____rsc_layout____/<resolved-layout>` on a tenant host.
3. **Broken `<DinouCacheSlot>` refreshes** (`/____rsc_slot____/<id>`) and **broken relative `revalidatePath("./")` / client router cache invalidation** after Server Function mutations.
4. **CDN / browser cache poisoning** across tenants if `Vary: Host` is omitted or if host-dependent chrome is baked into a shared static shell.

This document specifies a complete, zero-overhead, backward-compatible design for native request rewriting in Dinou across server, client, 3D cache storage, and security boundaries.

---

## 2. Goals & Non-Goals

### Goals
- Allow `plugin.onRequest(request, context)` to rewrite any route request transparently to another internal Dinou route while **preserving the browser's visible URL** (path, host, and optionally query parameters).
- Require plugin authors to write **a single rule on logical paths** (e.g. `"/"` → `"/s/taller-norte"`), automatically covering SSR/SSG/ISR/PPR HTML, `/____rsc_page____/*`, `/____rsc_layout____/*`, `/____rsc_payload_error____/*`, and `/____rsc_slot____/*`.
- Preserve **100% of Dinou's 3D Cube Cache System** (Horizontal layout/page isolation, Vertical `<DinouCacheSlot>` micro-ISR, Temporal PPR shells + holes) with zero cross-tenant cache pollution and zero extra network hops.
- Keep **segmented SPA navigation** (`<Link>`, `useRouter()`, `router.refresh({ layout: true })`, `popstate`) rock-solid with zero layout cache collisions and zero unnecessary layout unmounts.
- Enforce strict security invariants (no external proxy/SSRF, no internal `/____*` target injection, no open-host spoofing, automatic `Vary: Host`).

### Non-Goals
- **External HTTP reverse-proxying** (`context.rewrite("https://other-origin.com/...")`). Rewrites are strictly same-app internal route rewrites. External proxying should remain explicit via `fetch()` in `onRequest` so SSRF risks stay opt-in.
- **Rewriting static build assets** (`/.dinou/dist3/*`, `/.dinou/public/*`, `/main.js`, `/favicon.ico`) or `POST /____server_function____`.

---

## 3. Public Developer API Design

### 3.1. `context.rewrite(target, options?)` on `RequestContextStore`

Add a first-class `rewrite` method on `RequestContextStore` (mirroring `context.res.redirect(...)` and `context.cspNonce`), alongside read-only path metadata on `context.req`:

```ts
// dinou/index.d.ts
export interface RewriteOptions {
  /**
   * How to handle query string parameters when `target` contains a `?query`.
   * - `"merge"` (default): incoming query params are preserved; params in `target` override colliding keys.
   * - `"replace"`: `target`'s query string replaces the incoming query string completely.
   * - `"preserve"`: ignore query params in `target` and keep only the incoming query string.
   */
  query?: "merge" | "replace" | "preserve";

  /**
   * Optional HTTP status code override for the final rendered document response
   * (e.g. `200`, `404`, `410`). Ignored on internal `/____rsc_*` wire fetches.
   */
  status?: number;

  /**
   * Controls whether Dinou automatically adds `Host` (and `X-Forwarded-Host` when
   * `security.trustProxy` is true) to the HTTP `Vary` response header.
   * @default true
   */
  varyOnHost?: boolean;

  /**
   * Controls client router cache volatility for rewritten routes.
   * - `"dynamic"` (default): emits `X-Dinou-Cache-Mode: dynamic` so `<Link prefetch>` and
   *   subsequent navigations re-evaluate `onRequest` (essential for cookie/header A/B routing).
   * - `"preserve"`: preserves the rewritten target segment's own `revalidate` policy on the client.
   * @default "dynamic"
   */
  clientCache?: "dynamic" | "preserve";
}

/**
 * Branded sentinel returned by `context.rewrite()`.
 * Returning it from `onRequest` stops subsequent plugins; calling `context.rewrite()`
 * without returning allows downstream plugins (e.g. RBAC, CSP nonce, logging) to run on
 * the rewritten path.
 */
export interface DinouRewriteResult {
  readonly $$dinouRewrite: true;
  readonly target: string;
  readonly options?: RewriteOptions;
}

export interface RequestContextStore {
  req: {
    query: Query;
    cookies: Cookies;
    headers: Headers;
    /** Effective logical route pathname (updated immediately after `context.rewrite()`). */
    path: string;
    /** Original browser-facing logical route pathname before any rewrite (matches `window.location.pathname`). */
    publicPath: string;
    /** Raw HTTP wire URL pathname before RSC prefix normalization. */
    rawPath?: string;
    /** Whether one or more plugins rewrote this request. */
    rewritten: boolean;
    /** Whether the request targets an internal RSC wire endpoint (`/____rsc_*`). */
    isRscRequest?: boolean;
    /** Whether the request targets an internal framework endpoint (`/____server_function____`, `/____rsc_slot____/*`, etc.). */
    isInternalEndpoint?: boolean;
    method: "GET" | "POST" | string;
    env: DinouEnv;
    ctx?: any;
    [key: string]: any;
  };

  /**
   * Internally rewrites the current request to another Dinou route pathname
   * (e.g. `context.rewrite("/storefront/taller-norte")` or `context.rewrite("/internal/shop/beta?tier=pro")`)
   * without changing the browser URL.
   *
   * - Only valid inside `plugin.onRequest`.
   * - Accepts only safe relative internal paths starting with `"/"`.
   * - Updates `context.req.path` and `context.req.query` immediately while preserving
   *   `context.req.publicPath` as the browser-facing URL.
   * - Call without `return` to let downstream plugins (RBAC, `csp-nonce`, logging) execute on
   *   the rewritten path; `return context.rewrite(...)` to immediately stop further `onRequest` plugins.
   */
  rewrite?(target: string, options?: RewriteOptions): DinouRewriteResult;
}

/**
 * Request context passed into `plugin.onRequest(request, context)`.
 * Guarantees `context.rewrite(target, options?)` is always defined during the middleware phase
 * (eliminating `context.rewrite?.(...)` optional-chaining noise under TypeScript `strict: true`).
 */
export interface OnRequestContext extends RequestContextStore {
  rewrite(target: string, options?: RewriteOptions): DinouRewriteResult;
}

// Updated DinouPlugin.onRequest return signature:
export interface DinouPlugin {
  onRequest?(
    request: Request,
    context: OnRequestContext
  ): Promise<Response | DinouRewriteResult | void> | Response | DinouRewriteResult | void;
}

export interface EffectiveHostOptions {
  /** Include `:port` in the returned host string (default: `false`, returns lowercase hostname only). */
  includePort?: boolean;
  /** Optional explicit DinouConfig to read `security.trustProxy` from. */
  config?: DinouConfig;
}

export declare function getEffectiveHost(
  request: Request | null | undefined,
  context?: RequestContextStore,
  options?: EffectiveHostOptions
): string;
```

#### Why Dual-Mode `context.rewrite(...)` (Sentinel Return OR Chained Call)?
1. **Multi-plugin composability (critical for auth/RBAC & CSP):**
   Suppose Plugin 1 is a tenant-host router (`ops.taller-norte.tiendly.com/` → `/ops/taller-norte`) and Plugin 2 is an RBAC guard on `/ops/[shop]` (or a `csp-nonce` plugin).
   - Calling `context.rewrite("/ops/taller-norte")` **without `return`** updates `context.req.path = "/ops/taller-norte"`, sets `context.req.rewritten = true`, keeps `context.req.publicPath = "/"`, and **continues executing Plugin 2**, so RBAC and CSP headers apply automatically to the rewritten route!
   - Conversely, `return context.rewrite("/internal/shop/beta")` returns `{ $$dinouRewrite: true, target, options }` and **immediately stops** subsequent `onRequest` plugins — mirroring the ergonomics of `return new Response(...)` for standalone routing plugins.
2. **Consistency across all 5 runtimes (Node, Cloudflare Workers, Deno, Bun, Netlify):**
   `context.rewrite(...)` works identically everywhere `onRequest` runs, alongside `context.cspNonce`, `context.user`, and `context.res.setHeader(...)`.
3. **Ergonomic helper for safe host resolution:**
   Export a companion utility from `dinou/config` (and `dinou/server`), `getEffectiveHost(request, context)`, which returns the normalized lowercase hostname using `X-Forwarded-Host` **only** when `security.trustProxy === true` (matching `validateServerFunctionCsrf` in `handler.js` lines 2109–2119).

### 3.2. Example Usage in Tiendly (`dinou.config.ts`)

```ts
import { defineConfig, getEffectiveHost } from "dinou/config";
import { resolveTenantHostFromHostname } from "./src/server/domain/domains";

export default defineConfig({
  plugins: [
    {
      name: "tiendly-multitenant-domains",
      async onRequest(request, context) {
        // Never rewrite APIs, uploads, static assets, or POST /____server_function____
        // (Allow `/____rsc_slot____/*` through so slot refreshes resolve the rewritten path!)
        const p = context.req.path;
        if (
          p === "/____server_function____" ||
          p.startsWith("/api/") ||
          p.startsWith("/uploads/")
        ) {
          return;
        }

        const hostname = getEffectiveHost(request, context);
        const resolved = await resolveTenantHostFromHostname(hostname);
        if (!resolved.isTenantHost) return;

        if (!resolved.tenant) {
          return new Response("Storefront not found", {
            status: 404,
            headers: { Vary: "Host" },
          });
        }

        const { shop, mode } = resolved.tenant;
        context.tenantHost = { mode, hostname, shopSlug: shop.slug };

        // Rewrite storefront root & sub-routes while keeping shared routes (/item/*, /auth, /account, /ops/*) intact.
        // Call without `return` so downstream auth/RBAC plugins run on the rewritten route!
        if (p === "/") {
          context.rewrite(`/storefront/${shop.slug}`);
        } else if (
          !p.startsWith("/storefront/") &&
          !p.startsWith("/item/") &&
          !p.startsWith("/auth") &&
          !p.startsWith("/account") &&
          !p.startsWith("/ops/")
        ) {
          context.rewrite(`/storefront/${shop.slug}${p}`);
        }
      },
    },
  ],
});
```

> **Architectural Tip (Dedicated `/storefront/[shop]` with `reset_layout` vs Shared `/s/[shop]`):**
> Notice two important Dinou routing details:
> 1. In `dinou/core/discover-layouts.js`, folders prefixed with `_` (e.g. `src/_tenant/`) are ignored as private non-route folders — always use a public route folder name such as `src/storefront/[shop]/` (or `src/internal/...`).
> 2. Placing an empty `reset_layout` marker file in `src/storefront/[shop]/reset_layout` gives white-label hosts their own full `<html><body>` branded `layout.tsx` (zero global marketplace navigation chrome) while sharing the exact same `<DinouCacheSlot>` Micro-ISR catalog cache as `src/s/[shop]/` and keeping **100% static/ISR/PPR shells** for BOTH views without host-conditional branching inside cached HTML!

---

## 4. End-to-End Request Lifecycle Across All 7 Dinou Channels

When `plugin.onRequest` invokes `context.rewrite(target, options)`, Dinou must apply the rewrite consistently across **every** internal transport channel in `dinou/core/handler.js`.

### 4.1. Channel Behavior Matrix

| # | Incoming HTTP Request | Initial `context.req.path` | Plugin calls `context.rewrite("/_tenant/taller-norte")` | Effective Internal Dispatch in `handler.js` |
|---|---|---|---|---|
| **1** | **Static Assets / Bundles** (`/main.js`, `/.dinou/dist3/*`, `/favicon.ico`) | *(Bypassed before `onRequest` in Node/Edge asset layer)* | Never called for bundled assets | Served directly from static asset layer |
| **2** | **Document SSR / SSG / ISR / PPR** `GET /?sort=price` | `"/"` | `rewritten = true`, `path = "/_tenant/taller-norte"` | `effectivePathname = "/_tenant/taller-norte"`, `reqSegments = ["_tenant", "taller-norte"]`, merged `queryObj` |
| **3** | **RSC Page Wire** `GET /____rsc_page____/` (or `_static`, `_old`, `_old_static`, `____rsc_payload____`, `____rsc_payload_error____`) | `"/"` (stripped by `normalizeLogicalRequestPathname`) | `path = "/_tenant/taller-norte"` | Rewrites to `/____rsc_page____/_tenant/taller-norte` (disabling `_static` short-circuit when needed); emits `X-Dinou-Layout-Key`, `X-Dinou-Rewritten: 1`, and `X-Dinou-Cache-Mode: dynamic` |
| **4** | **RSC Layout Wire** `GET /____rsc_layout____/*` (or `_static`) with `X-Dinou-Target-Path: <publicPath>` | `headers["x-dinou-target-path"]` (falls back to stripped URL pathname if header absent) | `path = "/_tenant/taller-norte"` (or untouched if non-rewritten!) | Resolves active leaf layout via `getActiveLayoutChain()` on the rewritten path (`exactLayoutKey: true`), preventing both double-rewrites and root-layout collisions (Section 5.3) |
| **5** | **Granular Slot Refresh** `GET /____rsc_slot____/shop-kpis?fresh=1` with `x-dinou-current-path: /` | `"/"` (from `x-dinou-current-path`, line 1845) | `path = "/_tenant/taller-norte"` | Keeps `/____rsc_slot____/shop-kpis` intact; passes `currentPath = "/_tenant/taller-norte"` to `getSlotJSX()` |
| **6** | **Server Function** `POST /____server_function____` with `x-dinou-current-path: /` | `"/"` (derived from `x-dinou-current-path`, with `isInternalEndpoint: true`) | Resolves internal `resolvedPath = "/_tenant/taller-norte"` **without** altering the POST RPC endpoint | Keeps `POST /____server_function____` intact; stores **both** `publicPath = "/"` (for relative `redirect("./gracias")` → `"/gracias"`) and `resolvedPath = "/_tenant/taller-norte"` (for relative `revalidatePath("./")` / `revalidatePage("./")`!). CSRF checks `Origin === Host` natively. |
| **7** | **404 / Error Boundary** | `"/missing"` → rewritten to `"/_tenant/taller-norte/missing"` | `path = "/_tenant/taller-norte/missing"` | Resolves nearest `not_found.tsx` / `error.tsx` starting from `src/_tenant/[shop]/` (tenant-branded 404!) |
| **8** | **Static Export (`dinou export-static`)** | N/A | Skipped cleanly when `isStaticExportMode()` is active | `onRequest` does not execute on zero-logic static hosts |

### 4.2. Reconstructing `effectivePathname` After the Plugin Loop (`handler.js`)

In `dinou/core/handler.js` (lines 2385–2488):

1. Introduce mutable `let effectivePathname = pathname;` and `let rewriteState = null;`, tracking `publicPathname = logicalPathname`.
2. In `dinou/core/request-context.js`, add `"_allowRewrite"`, `"_rewriteTarget"`, `"_isRewritten"`, `"_publicPath"`, and `"_resolvedPath"` to `RESERVED_CTX_KEYS` so `copyCustomContextProperties()` never treats internal rewrite state as arbitrary user-defined properties.
3. Attach `rewrite(target, options)` onto `rootContext` with `rootContext._allowRewrite = true` before the `onRequest` loop, and immediately set `rootContext._allowRewrite = false` after the loop (so calling `getContext().rewrite()` inside a Server Component fails loudly).
4. Inside the `onRequest` plugin loop:
   - When `context.rewrite(target, options)` is invoked:
     - Validate `target` (Section 7.1) and increment `rewriteCount` (reject if `rewriteCount > MAX_REWRITES`, default `4`).
     - Parse `target` into `{ targetPath, targetSearchParams }` via `new URL(target, url.origin)`.
     - Apply query merge policy (`"merge"` | `"replace"` | `"preserve"`) onto `simReq.query` / `queryObj` and `rootContext.req.query`.
     - Update `simReq.path = targetPath`, `simReq.publicPath = publicPathname`, `simReq.url = targetPath + mergedSearch`, `rootContext.req.path = targetPath`, `rootContext.req.publicPath = publicPathname`, `rootContext.req.rewritten = true`.
     - Record `rewriteState = { publicPath: publicPathname, targetPath, status: options?.status, varyOnHost: options?.varyOnHost !== false, clientCache: options?.clientCache ?? "dynamic" }`.
     - Return `{ $$dinouRewrite: true, target: targetPath, options }`.
   - If the plugin explicitly **returns** that sentinel (`result && result.$$dinouRewrite === true`), `break` out of the plugin loop (stopping subsequent plugins). If the plugin calls `context.rewrite(...)` **without returning**, continue the loop so downstream plugins (RBAC, `csp-nonce`, logging) inspect the rewritten `context.req.path`.
5. Immediately after the `onRequest` loop finishes, if `rewriteState` is set:
   - **Case A — RSC Page / Payload / Error wire request (`/____rsc_page*____`, `/____rsc_payload*____`, `/____rsc_payload_error____`):**
     Extract the wire prefix (normalizing `_static` → live `/____rsc_page____` when `clientCache === "dynamic"` so fresh rewrites never stick to a stale static wire route) and rebuild:
     ```js
     effectivePathname = wirePrefix + (rewriteState.targetPath === "/" ? "" : rewriteState.targetPath);
     ```
   - **Case B — RSC Layout wire request (`/____rsc_layout*____`):**
     Resolve the active leaf layout key of `rewriteState.targetPath` using `getActiveLayoutChain(rewrittenSegments, queryObj, srcFolder)` and rewrite:
     ```js
     const leafLayoutKey = resolvedChain[0]?.cleanLayoutKey ?? "";
     effectivePathname = layoutWirePrefix + (leafLayoutKey ? "/" + leafLayoutKey : "");
     ```
     *(If `resolvedChain.length === 0`, the target is `no_layout`.)*
   - **Case C — Granular Slot RSC request (`/____rsc_slot____/*`):**
     Keep `/____rsc_slot____/<slotId>` intact; pass `rewrittenSlotCurrentPath = rewriteState.targetPath` into `getSlotJSX(slotId, { req, currentPath, fresh })` (lines 2909–2933).
   - **Case D — Server Function (`POST /____server_function____`):**
     Keep `effectivePathname = "/____server_function____"` intact! Do **NOT** overwrite `simReq.headers["x-dinou-current-path"]` blindly (which would break relative `redirect("./...")` — see Section 7.3). Instead, attach **both** `context._publicPath = publicPathname` (used by `res.redirect("./...")`) and `context._resolvedPath = rewriteState.targetPath` (used by relative `revalidatePath("./")` / `revalidatePage("./")` / `revalidateLayout("./")`).
   - **Case E — Standard Document SSR / SSG / ISR / PPR (`GET` / `HEAD`):**
     ```js
     effectivePathname = rewriteState.targetPath;
     ```
6. Pass `effectivePathname` (instead of raw `pathname`) to Step 6 (`____rsc_*`), Step 7 (Document SSR/SSG/ISR/PPR), `status` override (if set on non-error document responses), and `Vary: Host` finalization (Section 6.4).

---

## 5. The Hardest Problem (Solved): Segmented Client SPA Router & Layout Key Reconciliation

This is the single most critical design invariant for Dinou.

### 5.1. Why Naive Server-Only Rewrites Break Dinou's Client Router

In `dinou/core/client.jsx` (lines 338–420 and 2161–2170), Dinou keeps layouts mounted across navigations by computing a client-side `layoutKey` directly from the **browser URL** (`window.location.pathname`) matched against the build-time `window.__DINOU_LAYOUTS__` array:

```js
// Current client.jsx (lines 2161–2170)
const layoutKey = useMemo(() => {
  if (
    typeof window !== "undefined" &&
    window.__DINOU_ACTIVE_LAYOUT__ &&
    route === getCurrentRoute()
  ) {
    return window.__DINOU_ACTIVE_LAYOUT__;
  }
  return getLayoutKey(cleanRoutePath);
}, [cleanRoutePath, route, layoutVersion]);
```

Now trace what happens on `https://taller-norte.tiendly.com` where:
- `/` rewrites to `/_tenant/taller-norte` (active layout: `src/_tenant/[shop]/layout.tsx`, key `"/_tenant/taller-norte"`),
- `/about` rewrites to `/_tenant/taller-norte/about` (active layout: `"/_tenant/taller-norte"`), and
- `/item/itm-1` is **not** rewritten (active layout: `src/layout.tsx`, key `"/"`).

**Failure Mode 1 — Stale Wrong Layout (Collision on `"/"`):**
1. User loads `https://taller-norte.tiendly.com/` (SSR). `getLayoutKey("/")` returns `"/"`. Client stores `TenantLayout` inside `layoutCache.get("/")`.
2. User clicks `<Link href="/item/itm-1">`.
3. Client computes `getLayoutKey("/item/itm-1")` → **`"/"`**.
4. `layoutCache.has("/")` is **true**! Client reuses `TenantLayout` instead of `RootLayout`!

**Failure Mode 2 — Missing Tenant Layout (Reverse Collision):**
1. User lands on `https://taller-norte.tiendly.com/item/itm-1`. Client stores `RootLayout` inside `layoutCache.get("/")`.
2. User clicks `<Link href="/">`.
3. Client computes `getLayoutKey("/")` → **`"/"`** → cache hit! Client renders `/_tenant/taller-norte`'s page inside `RootLayout` with **no `TenantLayout` at all**!

**Failure Mode 3 — Broken `exactLayoutKey: true` on Rewritten Sub-Routes:**
1. User clicks `<Link href="/about">` (which rewrites to `/_tenant/taller-norte/about`).
2. `getLayoutKey("/about")` returns `"/"`, so client fetches `/____rsc_layout____/`.
3. If `onRequest` rewrites `GET /____rsc_layout____/` using `"/"` → `"/_tenant/taller-norte"`, it happens to work ONLY because `"/"` had a rule. If instead `/promo/summer` rewrites to `/c/fotografia` (layout `/c/fotografia`), then `GET /____rsc_layout____/` has path `"/"` (not `"/promo/summer"`!), so `onRequest` **cannot even know** the user navigated to `/promo/summer`!

**Failure Mode 4 — Client Router Cache Invalidation Mismatch:**
When a Server Function calls `revalidatePage("/_tenant/taller-norte")`, Dinou sends `invalidateClientRouterCache({ pages: ["/_tenant/taller-norte"] })`. In `client.jsx` (lines 830–840), `pageCache` is keyed by the browser URL `"/"`, NOT `"/_tenant/taller-norte"`, so the stale client `pageCache` entry is **never evicted**!

### 5.2. The Solution: Server-Authoritative Layout Key Protocol (`client.jsx` & `client-webpack.jsx`)

Dinou solves all four failure modes cleanly — across both `dinou/core/client.jsx` (Esbuild/Rollup) and `dinou/core/client-webpack.jsx` (Webpack), covering all 11 `getLayoutKey()` call sites — with a compact, deterministic protocol:

#### Step 1 — Initial HTML Delivery-Time Bootstrap Stamping (Storage-Safe & Zero Race Conditions!)
Cached static/ISR/PPR HTML files in `StorageAdapter` (`dist2/storefront/taller-norte/index.html` or `shell.html`) remain **100% pure and rewrite-agnostic** (identical principle to `dinou/core/csp-nonce.js`). At the **single HTTP exit point** in `handleRequest()` (`dinou/core/handler.js`, right **before** `applyCspNonceToHtmlResponse`), whenever `rewriteState !== null`, `applyRewriteToResponse()` (`dinou/core/rewrite.js`) streams a dedicated inline bootstrap snippet right before `</head>` (automatically covering dynamic SSR, cached SSG/ISR, and streamed PPR resume via `handlePprResume` with **zero edits required in `ppr-runtime.js`**, AND automatically receiving CSP `nonce="..."` stamping when CSP is active!):

```html
<script>
  window.__DINOU_REWRITTEN__=true;
  window.__DINOU_REWRITE_CLIENT_CACHE__="dynamic"; // or "preserve"
  window.__DINOU_REWRITTEN_LAYOUT_KEY__="/storefront/taller-norte"; // or explicit `null` for rewritten no_layout
  window.__DINOU_REWRITTEN_TARGET_PATH__="/storefront/taller-norte"; // omitted when security.exposeRewrittenPathHeader === false
</script>
```
*(Using dedicated `__DINOU_REWRITTEN_*` globals guarantees cached target scripts that later set `window.__DINOU_PAGE_CACHE_MODE__="static"` inside `<body>` can never overwrite rewrite volatility or layout identity; and checking `window.__DINOU_REWRITTEN_LAYOUT_KEY__ !== undefined` cleanly distinguishes explicit `null` (`no_layout`) from `undefined`!)*

During initial hydration on `client.jsx` / `client-webpack.jsx`:
- Maintain two **LRU-bounded** in-memory maps (max 50 entries, matching `pageCache`) plus a single helper `resolveEffectiveLayoutKey(pathname)` replacing raw `getLayoutKey(pathname)` at all call sites (`Router`, `navigate()`, `refresh()`, `setBoundedLayoutCache()`, `clearErroredCaches()`, and `prefetch()`):
  ```js
  // publicPathname -> authoritative server layoutKey (string | null)
  const rewrittenLayoutKeys = new Map();
  // publicPathname -> rewritten internal pathname (optional, for targeted cache invalidation)
  const rewrittenTargetPaths = new Map();

  const resolveEffectiveLayoutKey = (pathname) => {
    const clean = normalizeCachePathname(pathname);
    if (rewrittenLayoutKeys.has(clean)) {
      return rewrittenLayoutKeys.get(clean);
    }
    return getLayoutKey(clean);
  };
  ```
- For initial route `"/"`, seed `rewrittenLayoutKeys.set("/", "/_tenant/taller-norte")` (or `null` for `no_layout`) and `rewrittenTargetPaths.set("/", "/_tenant/taller-norte")`.
- Initial inline RSC layout (`consumeInlineRscResponse("L")`) is stored in `layoutCache` under `"/_tenant/taller-norte"` (NOT `"/"`) — **zero collision with `RootLayout` (`"/"`)!**

#### Step 2 — Authoritative Headers on `GET /____rsc_page____/*`
On every `/____rsc_page____/*` response (and always when `rewriteState !== null`), `handler.js` emits:
```http
X-Dinou-Rewritten: 1
X-Dinou-Layout-Key: /_tenant/taller-norte
X-Dinou-Cache-Mode: dynamic
```
*(When the rewritten target has `no_layout`, emit `X-Dinou-Layout-Key: __NONE__`. When `clientCache === "dynamic"`, `X-Dinou-Cache-Mode: dynamic` forces `volatilePageCacheKeys.add(url)` on the client so future `<Link>` navigations and `<Link prefetch>` hover fetches never serve a stale cookie/A-B variant!)*

#### Step 3 — Client Navigation, `<Link prefetch>`, `router.refresh()`, and `popstate`
When the user navigates to `nextPath` (e.g. `"/about"`, `"/item/itm-1"`, or `"/shop"`):

1. **Zero Overhead on Non-Rewritten Apps:**
   If `!window.__DINOU_REWRITTEN__` and `rewrittenLayoutKeys.size === 0`, behavior is **100% identical to `dinou@10.2.1`** (parallel page + layout fetches).
2. **Rewritten Route Detection & Atomic Layout Swap (Multi-Tenant + Cookie A/B):**
   When `getPagePayload(nextPath)` receives headers (at TTFB, before the RSC body finishes streaming):
   - If `res.headers.get("x-dinou-rewritten") === "1"`:
     - Parse `serverLayoutKey = raw === "__NONE__" ? null : raw`.
     - Record `rewrittenLayoutKeys.set(cleanUrl, serverLayoutKey)` (LRU-bounded) and apply `applyPageCachePolicy(url, res.headers.get("x-dinou-cache-mode"), null)`.
     - Compare `serverLayoutKey` with the active `layoutKey` for `nextPath`:
       - **Match (`serverLayoutKey === activeLayoutKey`):** Same layout tree (e.g. `/` → `/about`, both `"/_tenant/taller-norte"`). **`layoutCache` HIT — zero layout network request, zero layout unmount!**
       - **Mismatch (`serverLayoutKey !== activeLayoutKey`):** Cross-layout transition (e.g. `/` → `/item/itm-1`, or cookie flip `Layout A → Layout B` on `router.refresh()`): evict the mismatched entry and bump a React state counter (`setRewrittenLayoutEpoch((n) => n + 1)`), causing `Router` to re-evaluate `resolveEffectiveLayoutKey(cleanRoutePath)` and fetch `/____rsc_layout____` cleanly inside the active `startTransition` — committing layout + page atomically with zero flash and `window.location.pathname` untouched!
   - Conversely, if a previously rewritten route stops rewriting (no `X-Dinou-Rewritten: 1` header, e.g. feature flag turned off), delete it from `rewrittenLayoutKeys` and reconcile back to `getLayoutKey(cleanUrl)`.
3. **`<Link prefetch>` (`window.__DINOU_PREFETCH__`):**
   Because rewritten responses carry `X-Dinou-Cache-Mode: dynamic`, a prefetched rewritten route is marked volatile and never pinned permanently in `pageCache`, preventing stale A/B variants if a cookie changes between hover and click.
4. **`router.refresh()` and `popstate`:**
   - Even on page-only `router.refresh()`, if the refreshed `/____rsc_page____` response returns a new `X-Dinou-Layout-Key` (e.g. cookie A/B switch), `client.jsx` automatically clears the old layout cache entry and swaps to the new layout while keeping `window.location.pathname` unchanged.
   - `router.refresh({ layout: true })` clears `resolveEffectiveLayoutKey(currentPathname)` instead of raw `getLayoutKey(currentPathname)`.
   - `popstate` preserves `window.location.pathname` cleanly and reconciles via `resolveEffectiveLayoutKey()`.

### 5.3. Resolving `GET /____rsc_layout____/*` Without Double-Rewrites or Root Collisions

A subtle challenge arises whenever `client.jsx` fetches a layout over `/____rsc_layout____/*` on a tenant host such as `taller-norte.tiendly.com`:
- **Hazard A (Double-rewrite):** Client requests `GET /____rsc_layout____/_tenant/taller-norte`. If a naive plugin rewrites without a prefix guard, `"/_tenant/taller-norte"` could become `"/_tenant/taller-norte/_tenant/taller-norte"`.
- **Hazard B (Root-layout collision):** User navigates from `/` (`/_tenant/taller-norte`) to `/item/itm-1` (whose layout is `RootLayout`, key `"/"`). Client needs `GET /____rsc_layout____/`. Without knowing which page triggered the fetch, `onRequest` sees `context.req.path === "/"` and mistakenly rewrites it to `TenantLayout` instead of `RootLayout`!

**Clean, Unforgeable Solution (`X-Dinou-Target-Path`):**
1. On every `GET /____rsc_layout____/*` fetch, `getLayoutPayload()` sends the browser-facing target page pathname in a dedicated header:
   ```http
   GET /____rsc_layout____/
   X-Dinou-Target-Path: /item/itm-1
   ```
2. In `handler.js` (`normalizeLogicalRequestPathname`, lines 1825–1851):
   - When `isLayoutReq` and `headersObj["x-dinou-target-path"]` is a valid path starting with `"/"`, set `logicalPathname` to that target page path so `onRequest` **always evaluates the exact public page route being navigated to**!
   - When `X-Dinou-Target-Path` is absent (e.g. direct `curl /____rsc_layout____/ops/taller-norte` or legacy tests), fall back to the stripped URL pathname (100% backward compatible with `dinou@10.2.1`).
3. Trace all 4 cases on `Host: taller-norte.tiendly.com`:
   - `GET /____rsc_layout____/` + `X-Dinou-Target-Path: /item/itm-1` → `onRequest` sees `"/item/itm-1"` (no rewrite) → verifies `"/"` is in `/item/itm-1`'s active layout chain → serves `RootLayout` (`"/"`).
   - `GET /____rsc_layout____/storefront/taller-norte` + `X-Dinou-Target-Path: /` → `onRequest` sees `"/"` → rewrites to `"/storefront/taller-norte"` → `getActiveLayoutChain` resolves leaf layout `"/storefront/taller-norte"` → serves `StorefrontLayout`.
   - `GET /____rsc_layout____/storefront/taller-norte` + `X-Dinou-Target-Path: /about` → `onRequest` sees `"/about"` → rewrites to `"/storefront/taller-norte/about"` → `getActiveLayoutChain` resolves leaf layout `"/storefront/taller-norte"` → serves `StorefrontLayout`.
   - **Anti-forging security invariant (`403 Forbidden`):** If a malicious client sends `GET /____rsc_layout____/ops/secret-shop` with a forged `X-Dinou-Target-Path: /public` (and no rewrite occurs), `handler.js` verifies whether `"ops/secret-shop"` actually belongs to `getActiveLayoutChain("/public")`; since it does not, Dinou immediately rejects with **`403 Forbidden`**, making RBAC bypass via forged `X-Dinou-Target-Path` impossible!

### 5.4. Client Router Cache Invalidation & `X-Dinou-Revalidated`

In `dinou/core/client.jsx`, `dinou/core/client-webpack.jsx`, and `dinou/core/server-function-proxy*.js`:
1. **`invalidateClientRouterCache(hint)` (lines 824–859):**
   When a Server Function returns `X-Dinou-Revalidated` with `hint.pages` containing an internal rewritten path (e.g. `"/_tenant/taller-norte"` or `"/internal/shop/alpha"`):
   - Match both `pageTargets.has(kPath)` AND `pageTargets.has(rewrittenTargetPaths.get(kPath))` — and if `rewrittenTargetPaths` is omitted (opaque mode) while `rewrittenLayoutKeys.has(kPath)` and `hint.pages.length > 0`, conservatively evict active rewritten entries from `pageCache`.
   - Result: calling `revalidatePage("/_tenant/taller-norte")` or `revalidatePath("./")` on the server cleanly evicts `pageCache.get("/")` on the browser at `https://taller-norte.tiendly.com/`!
2. **Expected Behavior Summary Across Primitives:**

| Primitive | Behavior Under `/shop` → `/internal/shop/[variant]` (or `taller-norte.tiendly.com/` → `/_tenant/taller-norte`) |
|---|---|
| `window.location.pathname` & client `usePathname()` | Public URL (`"/shop"` / `"/"`) — never mutated by a rewrite |
| Server `getContext().req.publicPath` | Public URL (`"/shop"` / `"/"`) |
| Server `getContext().req.path` | Internal resolved path (`"/internal/shop/alpha"` / `"/_tenant/taller-norte"`) |
| Route `params` in `page.tsx` / `layout.tsx` | Extracted from rewritten target (`{ variant: "alpha" }` / `{ shop: "taller-norte" }`) |
| Server Function `redirect("./gracias")` | Resolves against `publicPath` → `"/gracias"` (never leaks internal route!) |
| Server Function `revalidatePath("./")` | Resolves against server-derived `_resolvedPath` → invalidates real cache artifact |
| `dinou export-static` | Cleanly bypassed (`isStaticExportMode()`) |

---

## 6. Interaction With the 3D Cube Cache System (X, Y, Z)

### 6.1. Horizontal Axis (`X` — Layout / Page Isolation)
- All `StorageAdapter` keys (`layout.rsc`, `page.rsc`, `layout.metadata.json`, `metadata.json`, `index.html`, `shell.html`) are derived from `effectivePathname` (the **rewritten internal route**, e.g. `_tenant/taller-norte/...`).
- **Benefit:** On-demand ISG (`allowISG = true`), `revalidateLayout("/_tenant/taller-norte")`, `revalidatePage("/_tenant/taller-norte")`, and `revalidateTag("shop:taller-norte")` work out of the box with **zero duplicate cache storage** and **zero cross-tenant key collision**.
- **Rule for App Authors:** Never inspect `Host` inside a **static/ISR** (`revalidate !== 0`) layout or page unless the `Host` maps 1-to-1 to a unique rewritten route parameter (like `[shop]`). If a route serves both `tiendly.com/s/taller-norte` (with marketplace header) and `taller-norte.tiendly.com/` (white-label header), either:
  1. **Recommended:** Rewrite white-label hosts to a dedicated route group/prefix (`/_tenant/[shop]`), keeping both variants 100% static/ISR/PPR-cacheable, OR
  2. Put the host-dependent chrome inside a dynamic `<Suspense>` PPR hole (`ppr = true`) reading `getContext().tenantHost`.

### 6.2. Vertical Axis (`Y` — `<DinouCacheSlot>` Micro-ISR)
- `<DinouCacheSlot id="shop-taller-norte-kpis" ...>` keys storage by explicit `id`, which is already tenant-scoped.
- On client-triggered `refreshSlot(id, { fresh: true })`, `client.jsx` sends `GET /____rsc_slot____/<id>?fresh=1` with `X-Dinou-Current-Path: <window.location.pathname>`.
- Because `handler.js` passes `x-dinou-current-path` through `onRequest`, `context.rewrite()` translates `currentPath` from `"/"` to `"/_tenant/taller-norte"` before calling `getSlotJSX(slotId, { req, currentPath, fresh })` (lines 2909–2933).

### 6.3. Temporal Axis (`Z` — PPR + `noDynamic()`)
- Pre-rendered or ISG-warmed `shell.html` for `/storefront/taller-norte` is read from `StorageAdapter` via `effectivePathname`.
- Dynamic `<Suspense>` PPR holes stream immediately on the rewritten request, with full access to `getContext().req.publicPath` (`"/"`), `getContext().req.path` (`"/storefront/taller-norte"`), and custom plugin properties (`getContext().tenantHost`).
- Because `applyRewriteToResponse()` runs at the single HTTP exit point in `handleRequest()` (right before `applyCspNonceToHtmlResponse()`), streamed PPR shells resumed via `handlePprResume()` automatically receive the delivery-time `<script>window.__DINOU_REWRITTEN__=true;...</script>` bootstrap (plus automatic CSP `nonce="..."` stamping!) with **zero changes to `ppr-runtime.js`** and without ever mutating `shell.html` in `.dinou/dist2`, `MemoryStorage`, `RedisStorage`, `CloudflareKVStorage`, or `DenoKVStorage`.

### 6.4. Upstream HTTP / CDN Caching (`Vary: Host`)
- Whenever `rewriteState !== null && rewriteState.varyOnHost !== false`, `handler.js` appends `Host` (and `X-Forwarded-Host` if `security.trustProxy === true`) to the HTTP `Vary` response header on both Document HTML and `/____rsc_*` responses.
- This guarantees reverse proxies and CDNs (Cloudflare, CloudFront, Fastly, Varnish) partition cached responses by hostname and never serve Tenant A's rewritten `/` to Tenant B.

---

## 7. Security Invariants & Edge Cases

### 7.1. Strict Target Validation (Anti-SSRF & Anti-Traversal)
`context.rewrite(target, options)` MUST validate `target` synchronously and throw an explicit `Error` on invalid input:
1. Must be a non-empty string starting with `"/"` and **not** `"//"` (blocks protocol-relative URLs and external `http://` / `https://` targets).
2. Must not contain control characters (`[\u0000-\u001F\u007F]`), backslashes (`\`), or path traversal segments (`..` after URL decoding).
3. Must not target reserved internal Dinou prefixes: `/____rsc_`, `/____server_function____`, `/__DINOU_`, `/.dinou/`.
4. Must not match `isBotScannerRequest(targetPath)` or `isReservedCloudflareDist2RequestPath(targetPath)`.
5. Must reject rewrites exceeding `MAX_REWRITES = 4` across the plugin chain to prevent infinite rewrite cycles.

### 7.2. Trusted Host Resolution (Anti-Host-Header Spoofing)
- Never read `X-Forwarded-Host` unless `dinouConfig.security.trustProxy === true` (or `DINOU_TRUST_PROXY=true`), mirroring `validateServerFunctionCsrf` (`handler.js` lines 2109–2119).
- Provide `getEffectiveHost(request, context)` in `dinou/config` so plugin authors do not re-implement unsafe header parsing.

### 7.3. Server Functions, CSRF, and Separating `publicPath` vs `resolvedPath`
- **CSRF (`POST /____server_function____`):** `validateServerFunctionCsrf` in `handler.js` (lines 2169–2173) already verifies `new URL(origin).host === expectedHost`. Therefore, Server Functions invoked from `https://taller-norte.tiendly.com` or `https://www.tallernorte.es` pass CSRF validation automatically without enumerating every tenant domain in `security.allowedOrigins`!
- **Critical Separation (`redirect("./")` vs `revalidatePath("./")`):**
  In `handler.js` (lines 1753–1768), relative `res.redirect("./gracias")` inside a Server Function reads `simReq.headers["x-dinou-current-path"]`. Therefore, Dinou MUST **NOT** blindly overwrite `x-dinou-current-path` with the rewritten target path — doing so would cause `redirect("./gracias")` to leak the internal route (`"/_tenant/taller-norte/gracias"` or `"/internal/shop/gracias"`) into the browser's URL bar!
  Instead, `createServerFunctionContext` must preserve **both** paths separately:
  - **`context._publicPath`** (from `x-dinou-current-path`, e.g. `"/"` or `"/shop"`) → used by `res.redirect("./...")` so relative redirects stay on the public browser URL (`"/gracias"`).
  - **`context._resolvedPath`** (server-computed by running `onRequest` on `x-dinou-current-path`, e.g. `"/_tenant/taller-norte"` or `"/internal/shop/beta"`) → used by relative `revalidatePath("./")`, `revalidatePage("./")`, and `revalidateLayout("./")` so cache revalidation targets the real storage artifact without ever trusting a client-supplied internal path header!

### 7.4. Internal Path Information Disclosure
- By default, `X-Dinou-Layout-Key` is emitted on `/____rsc_page____/*` responses so the client router can reconcile layouts accurately.
- For apps that consider internal folder names sensitive (e.g. A/B experiment bucket names like `/_exp/pricing-v2`), Dinou can optionally support `security.exposeRewrittenPathHeader?: boolean` (default `false` in production):
  - `X-Dinou-Layout-Key` carries only the **layout directory key** (or an HMAC-hashed opaque layout token when `security.opaqueRewriteHeaders = true`), and `X-Dinou-Rewritten-Path` is omitted unless needed for relative invalidation (or replaced with a server-side `X-Dinou-Invalidate-Public` hint!).

### 7.5. Cookies & Authentication Across Multi-Tenant Domains (App-Level Guidance)
- **Wildcard subdomains (`*.tiendly.com`):** Set `Set-Cookie: tiendly_session=...; Domain=.tiendly.com; Path=/; HttpOnly; SameSite=Lax; Secure` so buyers keep one unified session across the Plaza and every tenant subdomain.
- **Custom domains (`www.tallernorte.es`):** Browsers isolate cookies by eTLD+1. Apps should either issue a first-party session cookie on the custom domain or use a signed short-lived handoff token to `tiendly.com` for checkout/account management (standard Shopify/Stripe Checkout pattern).

---

## 8. Exact Implemented Patch Map in Dinou Core (`dinou@10.2.2`)

| File | Exact Changes Implemented |
|---|---|
| `dinou/core/rewrite.js` *(NEW)* | **Zero-Node-builtin (`node:*`-free, Edge-safe)** module exporting `MAX_REWRITES`, `REWRITE_NONE_LAYOUT_TOKEN`, `validateRewriteTarget()`, `getEffectiveHost()`, `mergeRewriteQuery()`, `appendVaryHeader()`, `buildRewriteBootstrapScript()`, `createHeadCloseInjector()`, and `applyRewriteToResponse()`. *(Must NOT import `static-assets.js` or any `node:*` built-in because `config.js` / `server.js` re-export `getEffectiveHost`.)* |
| `dinou/index.d.ts` | Add `RewriteOptions`, `DinouRewriteResult`, `EffectiveHostOptions`, `OnRequestContext` (non-optional `rewrite()` inside `onRequest`), `req.publicPath`, `req.rewritten`, `req.isInternalEndpoint`, `security.exposeRewrittenPathHeader`, updated `DinouPlugin.onRequest` signature, and `getEffectiveHost`. |
| `dinou/server.d.ts` | Re-export `OnRequestContext`, `RewriteOptions`, `DinouRewriteResult`, `EffectiveHostOptions`, and `getEffectiveHost`. |
| `dinou/core/config.js` & `dinou/server.js` | Re-export `getEffectiveHost` from `./rewrite.js` / `./core/rewrite.js`. |
| `dinou/core/request-context.js` | Add `publicPath`, `rewritten`, `isInternalEndpoint` to fallback contexts and register `"rewrite"`, `"_allowRewrite"`, `"_rewriteTarget"`, `"_isRewritten"`, `"_publicPath"`, `"_resolvedPath"`, `"_resolveRewrittenPath"` in `RESERVED_CTX_KEYS` (and `publicPath` / `rewritten` / `isInternalEndpoint` in `RESERVED_REQ_KEYS`). |
| `dinou/core/cache-revalidate.js` | Make `normalizeRevalidatePath()` async and resolve relative `revalidatePath("./")` / `revalidatePage("./")` / `revalidateLayout("./")` via `ctx._resolvedPath` or lazy server-side `await ctx._resolveRewrittenPath(currentPathname)`. |
| `dinou/core/handler.js` | 1. Attach `rootContext.rewrite()` before the `onRequest` loop; honor sentinel early-return (`result?.$$dinouRewrite === true`) vs chained plugin execution; lock `_allowRewrite = false` in `finally`.<br>2. In `normalizeLogicalRequestPathname()`, read `X-Dinou-Target-Path` for `____rsc_layout____/*` requests; reject forged headers whose requested layout key does not belong to `getActiveLayoutChain(targetPath)` with `403 Forbidden`.<br>3. Reconstruct `pathname` across Document SSR/SSG/ISR/PPR, `/____rsc_page____` (stripping `_static` when `clientCache !== "preserve"`), `/____rsc_layout____` (resolving leaf layout via `getActiveLayoutChain`, returning `204` + `__NONE__` for `no_layout`), `/____rsc_slot____` (`rewrittenSlotCurrentPath`), and progressive `<form action>` POSTs.<br>4. On `POST /____server_function____`, keep `context._publicPath` (for relative `redirect("./")`) separate from lazy server-side `context._resolveRewrittenPath` (for relative `revalidatePath("./")`).<br>5. Disable stale cached HTML ETag/`304` when `rootContext?._isRewritten` is true (`canUseHtmlEtag`).<br>6. Run `applyRewriteToResponse()` at the single HTTP exit point in `handleRequest()` **right before `applyCspNonceToHtmlResponse()`** (covering SSR, cached SSG/ISR, streamed PPR `handlePprResume`, `Vary: Host`, status override, and automatic CSP nonce stamping on the injected rewrite `<script>`). |
| `dinou/core/client.jsx` & `dinou/core/client-webpack.jsx` | 1. Seed LRU-bounded `rewrittenLayoutKeys` (max 50) & `rewrittenTargetPaths` from `window.__DINOU_REWRITTEN__`, `window.__DINOU_REWRITTEN_LAYOUT_KEY__` (distinguishing explicit `null` for `no_layout` from `undefined`), and `window.__DINOU_REWRITTEN_TARGET_PATH__`.<br>2. Replace all `getLayoutKey()` call sites with `resolveEffectiveLayoutKey()`.<br>3. In `getPagePayload()`, read `X-Dinou-Rewritten`, `X-Dinou-Layout-Key`, `X-Dinou-Rewritten-Path`, and `X-Dinou-Cache-Mode`, triggering atomic layout reconciliation (`setRewriteLayoutEpoch`) on mismatch.<br>4. In `getLayoutPayload()`, attach `X-Dinou-Target-Path: <publicBrowserPath>`.<br>5. In `invalidateClientRouterCache()` and `router.refresh()`, reconcile public browser routes against `rewrittenTargetPaths` and `rewrittenLayoutKeys` (automatically covers `server-function-proxy.js` & `server-function-proxy-webpack.js`). |
| `dinou/core/http-adapter.js` & Edge adapters | Verify static built assets (`.dinou/dist3/*`, `public/*`) are served *before* `handleRequest()` / `onRequest` across Node, Cloudflare Workers, Deno, Bun, and Netlify so tenant rewrites never intercept JS/CSS/font bundles. |
| `dinou/core/navigation.js` *(follow-up fix)* | Make `usePathname()` hydration-safe on rewritten routes: return `ctx.req.publicPath \|\| ctx.req.path` on dynamic SSR/404 (`!_isStaticHtmlRender && !_isPprRuntimeResume`), and use `useSyncExternalStore` during client hydration on static/PPR rewritten shells to match `window.__DINOU_REWRITTEN_TARGET_PATH__` with zero React `#418` errors before transitioning synchronously to the public pathname. |
| `dinou/core/handler.js` & `dinou/core/rewrite.js` *(follow-up fix)* | Pass `null` body (instead of `""`) to `new Response(null, { status: 204, ... })` on rewritten `no_layout` `/____rsc_layout____/*` responses and guard `204`/`205`/`304` null-body statuses inside `applyRewriteToResponse()` (Fetch spec compliance across Node `undici`, Cloudflare Workers, Deno, and Bun). |
| `dinou/core/rewrite.js`, `dinou/core/client.jsx`, `dinou/core/client-webpack.jsx` & `dinou/core/handler.js` *(follow-up fix)* | Percent-encode non-ASCII / Unicode path values in HTTP wire headers to prevent Fetch `ByteString` `TypeError`s on CJK/Unicode routes (e.g. `/encoded-params/東京/...`): encode `X-Dinou-Layout-Key` per segment and `X-Dinou-Rewritten-Path` outside `0x21–0x7E` (`/u` surrogate-pair safe, never double-encoding `%XX`) in `applyRewriteToResponse()`; decode `X-Dinou-Layout-Key` via `normalizeCachePathname()` and ASCII-encode outgoing `x-dinou-target-path` / `x-dinou-current-path` in `client.jsx` & `client-webpack.jsx`; percent-encode `leafCleanKey` segments in `handler.js` when rewriting `/____rsc_layout____/*`. |
| `dinou/core/client.jsx` & `dinou/core/client-webpack.jsx` *(follow-up fix)* | Fix prefetch-to-click race condition on rewritten routes: in `getPagePayload()`, invoke `notifyRewriteLayoutChange()` when `(!isPrefetch \|\| isCurrentPublicRoute)` so an in-flight `<Link>` hover prefetch promoted to the active navigation still reconciles layout swaps / `no_layout` unmounts; in `getLayoutPayload()`, handle `204` + `X-Dinou-Layout-Key: __NONE__` by evicting the speculative `layoutCache` entry, recording `null` in `rewrittenLayoutKeys`, and calling `notifyRewriteLayoutChange()` cleanly instead of passing an empty `204` body to `createFromFetch()`. |

---

## 9. Verification & Automated Test Matrix

Any PR implementing or testing this RFC in `dinou-e2e` / `dinou-benchmark` should cover all 15 cases below (across `esbuild`, `webpack`, and `rollup` bundlers):

> **Testing Note for `dinou-e2e` (Custom `Host` Headers in Node vs Chromium):**
> - In Node.js (`undici` / `globalThis.fetch`), `Host` is a forbidden Fetch header and is silently overwritten with the socket host (`127.0.0.1`). For Node HTTP assertions with custom `Host` headers (e.g. `Host: www.tallernorte.es` or `Host: taller-norte.localhost:3000`), use `node:http` (`http.request({ hostname: "127.0.0.1", port, path, headers: { Host } })`).
> - In Playwright / Chromium, `http://<slug>.localhost:<port>/` resolves directly to `127.0.0.1` per RFC 6761 with zero `/etc/hosts` changes.

1. **Basic Document Rewrite (SSR + SSG/ISR + PPR):** `GET /` with `Host: taller-norte.localhost` renders `/storefront/taller-norte` (with `reset_layout`) with HTTP `200`, zero redirect, zero hydration warnings, and `window.location.pathname === "/"`.
2. **3D Cube Storage Isolation (Zero `.dinou/dist2` Poisoning):** Verify `.dinou/dist2/storefront/taller-norte/` stores `layout.rsc`, `page.rsc`, `shell.html` cleanly without persisting `window.__DINOU_REWRITTEN__` onto disk; verify direct access to `/storefront/taller-norte` does NOT receive rewrite bootstrap globals while rewritten access DOES (including cached PPR resume via `handlePprResume` + automatic CSP `nonce="..."` stamping on the injected `<script>`).
3. **Sibling Rewritten SPA Navigation (Zero Layout Unmount):** On `taller-norte.localhost`, navigate `/` → `/about` (both rewriting under layout `/storefront/taller-norte`). Assert `StorefrontLayout` stays mounted (client state preserved, zero `/____rsc_layout____` refetch).
4. **Cross-Layout SPA Navigation (Zero Collision on `"/"`):**
   - Direction A: Start at `/` (`/storefront/taller-norte`), click `<Link href="/item/itm-1">` (non-rewritten, `RootLayout` `"/"`). Assert `StorefrontLayout` unmounts and `RootLayout` mounts cleanly.
   - Direction B: Start at `/item/itm-1` (`RootLayout` `"/"`), click `<Link href="/">` (`/storefront/taller-norte`). Assert `StorefrontLayout` mounts cleanly (no stale `RootLayout` collision!).
5. **Rewritten `no_layout` Target:** Rewrite `/landing` → `/bare/landing` (which has `no_layout`). Assert `window.__DINOU_REWRITTEN_LAYOUT_KEY__ === null` and `X-Dinou-Layout-Key: __NONE__` work on both direct SSR and soft `<Link>` navigation.
6. **Cookie A/B Switch + `router.refresh()` Atomic Layout Swap:** Public `/shop` rewrites by cookie (`alpha` vs `beta`, each with distinct nested `layout.tsx` + PPR holes). Switch cookie `alpha → beta` and call `router.refresh()` → asserts atomic swap from `Layout A` to `Layout B` while URL remains `"/shop"`.
7. **`<Link prefetch>` Volatility Under A/B Rewrites:** Hover/prefetch `<Link href="/shop">` while cookie=`alpha`, switch cookie to `beta`, then click `<Link href="/shop">` → serves fresh `beta` (no stale prefetch cache poisoning).
8. **Query Parameter Policies:** Verify `query: "merge"` (default), `query: "replace"`, and `query: "preserve"` for `/?sort=asc&page=2` rewritten to `/storefront/taller-norte?source=sub&sort=desc`.
9. **Multi-Plugin Chaining vs Sentinel Short-Circuit:**
   - Calling `context.rewrite("/ops/taller-norte")` without `return` runs Plugin 2 (RBAC guard on `/ops/`), redirecting unauthenticated requests cleanly (`302` / `x-rsc-redirect`).
   - Returning `return context.rewrite(...)` stops subsequent `onRequest` plugins immediately.
10. **Granular `<DinouCacheSlot>` Refresh:** Call `refreshSlot("shop-kpis", { fresh: true })` from rewritten `/` and verify `GET /____rsc_slot____/shop-kpis?fresh=1` resolves `currentPath = "/storefront/taller-norte"` and updates the slot live.
11. **Server Function Relative `revalidatePath("./")` + Client Cache Eviction:** Invoke a `"use server"` mutation from `http://taller-norte.localhost/` (or `/shop`) calling `revalidatePath("./")` / `revalidatePage("./")`. Assert CSRF passes, real storage artifact (`/storefront/taller-norte` or `/internal/shop/beta`) is revalidated via lazy `_resolveRewrittenPath`, and client `pageCache` entry (`"/"` / `"/shop"`) is evicted via `X-Dinou-Revalidated`.
12. **Server Function Relative `redirect("./gracias")`:** Invoke a Server Function calling `redirect("./gracias")` from `http://taller-norte.localhost/`. Assert browser navigates to `http://taller-norte.localhost/gracias` (NEVER leaking `/storefront/taller-norte/gracias`!).
13. **Branded 404 & Error Boundaries:** Request `GET /does-not-exist` on `taller-norte.localhost` (rewritten to `/storefront/taller-norte/does-not-exist`). Assert `src/storefront/[shop]/not_found.tsx` renders with HTTP `404`.
14. **CDN Safety (`Vary: Host`) & Anti-Forging `X-Dinou-Target-Path` (`403`):** Assert rewritten responses include `Vary: Host` (and `X-Forwarded-Host` when `trustProxy: true`), non-rewritten responses are unaffected, and `GET /____rsc_layout____/ops/taller-norte` with forged `X-Dinou-Target-Path: /explore` returns `403 Forbidden`.
15. **Security Rejections & Multi-Bundler Parity:** Assert `context.rewrite()` rejects `"https://evil.invalid"`, `"//evil.invalid/x"`, `"/\\evil.invalid"`, `"/../etc/passwd"`, `"/____rsc_page____/x"`, `"/____server_function____"`, `"/.dinou/..."`, `"/__dinou_dist2/..."`, rewrite loops (`> 4`), and invocation inside Server Components or `POST /____server_function____`; confirm full pass across `esbuild`, `webpack`, `rollup`, and clean no-op in `dinou export-static`.

---

## 10. Downstream Integration Status in Tiendly (Completed & Verified)

All 4 Tiendly multi-tenant items have been implemented and E2E-verified in Chrome against the ejected Dinou core:
1. `customDomain`, `customDomainVerified`, and `domainVerificationToken` columns added to `shops` in `src/server/db/schema.ts` with idempotent auto-migrations in `src/server/db/client.ts`.
2. Pluggable `DomainAdapter` in `src/server/adapters/domains.ts` (simulated DNS/TLS in demo mode, `node:dns/promises` CNAME+TXT fallback in prod, swappable for Cloudflare for SaaS / Caddy On-Demand TLS).
3. White-label storefront `src/storefront/[shop]/` (using Dinou `reset_layout`, `/about` sibling route, branded `not_found.tsx`, and shared `<DinouCacheSlot>` catalog cache).
4. `tiendly-multitenant-domains` plugin in `dinou.config.ts` using `getEffectiveHost` + chained `context.rewrite()`, plus the **"Dominio propio y escaparate de marca blanca"** manager in `/ops/[shop]`.

---

## 11. Developer & Coding-Agent Guide (`dinou-docs` Reference)

> This section is written from the perspective of an application developer (or AI coding agent) building a Dinou app with `context.rewrite()`, intended as the direct source of truth for user-facing documentation in `dinou-docs`.

### 11.1. What `context.rewrite()` Does (and When to Use It)

`context.rewrite(target, options?)` lets a Dinou plugin (`onRequest` in `dinou.config.ts` / `dinou.config.mjs`) transparently render **another internal route** in your `src/` directory **without changing the URL in the user's browser**.

- Use **`context.res.redirect()`** when the browser URL *should* change (e.g., redirecting unauthenticated users to `/login` or canonicalizing an old URL).
- Use **`context.rewrite()`** when the browser URL *must stay the same* while serving a different internal page/layout:
  - **Multi-tenant SaaS & white-label custom domains** (`acme.myapp.com/` or `www.acme.es/products` → `/storefront/acme/products`)
  - **Cookie / header / geo A/B experiments** (`/pricing` → `/_experiments/pricing-b` while keeping `/pricing` in the address bar)
  - **i18n / locale prefix routing** (`/about` → `/es/about`)
  - **Vanity URLs & custom status pages** (`/old-promo` → `/promo-archive` with `{ status: 410 }`)

You only write **one rewrite rule on logical paths** (`context.req.path`, such as `"/"` or `"/products"`). Dinou automatically handles:
- Initial HTML SSR, cached SSG/ISR, and streaming PPR (`handlePprResume` + automatic CSP `nonce` stamping)
- Client SPA soft navigation (`<Link>`, `useRouter()`, `popstate`, `router.refresh()`) across `/____rsc_page____/*` and `/____rsc_layout____/*`
- Granular `<DinouCacheSlot>` refreshes (`/____rsc_slot____/*`)
- Server Functions (`revalidatePath("./")` vs `redirect("./gracias")`)
- All runtimes (Node.js, Cloudflare Workers, Deno, Bun, Netlify) and all bundlers (Esbuild, Rollup, Webpack)

*(Note: Static assets in `public/` and built client bundles in `.dinou/dist3/` are served before `onRequest`, so your rewrite rules will never accidentally intercept JS, CSS, or font files. In `dinou export-static`, there is no server runtime, so `onRequest` / `context.rewrite()` is a clean no-op.)*

---

### 11.2. Quick-Start Examples

#### A. Multi-Tenant Subdomains & Custom Domains (with `getEffectiveHost`)

```ts
// dinou.config.ts
import { getEffectiveHost, type DinouConfig } from "dinou/config";
// Also available from "dinou/server"

const CUSTOM_DOMAINS: Record<string, string> = {
  "www.tallernorte.es": "taller-norte",
};

const config: DinouConfig = {
  // Enable ONLY if Dinou sits behind a trusted reverse proxy (Nginx, Cloudflare, ALB)
  // that sets and sanitizes X-Forwarded-Host:
  security: {
    trustProxy: false,
  },
  plugins: [
    {
      name: "multi-tenant-router",
      onRequest(request, context) {
        const host = getEffectiveHost(request, context);
        const p = context.req.path;

        // Resolve tenant slug from custom domain or wildcard subdomain (*.myapp.com / *.localhost)
        let slug = CUSTOM_DOMAINS[host];
        if (!slug && host.endsWith(".localhost")) {
          slug = host.slice(0, -".localhost".length);
        }
        if (!slug) return;

        // Attach tenant metadata for downstream plugins & Server Components via getContext()
        context.tenant = { slug, host };

        // Rewrite public tenant paths -> internal white-label route tree `src/storefront/[shop]/`
        // Guard against double-rewriting internal paths or shared marketplace routes (`/item/*`)
        if (p === "/") {
          context.rewrite(`/storefront/${slug}`);
        } else if (!p.startsWith("/storefront/") && !p.startsWith("/item/")) {
          context.rewrite(`/storefront/${slug}${p}`);
        }
      },
    },
  ],
};

export default config;
```

Pair this with a white-label layout folder using `reset_layout` and a tenant-scoped `not_found.tsx`:

```text
src/
├── layout.tsx                          # Main platform RootLayout
├── item/[id]/page.tsx                  # Shared non-rewritten route (uses RootLayout cleanly)
└── storefront/[shop]/
    ├── reset_layout                    # Empty marker file: isolates tenant <html>/<body> from RootLayout
    ├── layout.tsx                      # Tenant-branded layout
    ├── layout_functions.ts             # export const ppr = true; export const revalidate = 3600;
    ├── not_found.tsx                   # Tenant-branded 404 page
    ├── page.tsx                        # Rewritten from "/"
    └── products/
        ├── page.tsx                    # Rewritten from "/products"
        └── page_functions.ts           # export const ppr = true; export const revalidate = 3600;
```

#### B. Cookie A/B Experiment + Atomic Layout Swap (`router.refresh()`)

```ts
// dinou.config.ts
{
  name: "ab-experiment",
  onRequest(request, context) {
    if (context.req.path === "/shop") {
      const cookie = request.headers.get("cookie") || "";
      const bucket = cookie.includes("exp_shop=beta") ? "beta" : "alpha";
      // Default `clientCache: "dynamic"` ensures <Link prefetch> and `router.refresh()`
      // always re-evaluate the cookie and atomically swap layouts if the bucket changed.
      return context.rewrite(`/internal/shop/${bucket}`);
    }
  },
}
```

#### C. Chaining Plugins vs Short-Circuiting (`return`)

`context.rewrite()` returns a branded sentinel (`DinouRewriteResult`), giving you explicit control over plugin execution order:

- **Chain downstream plugins (do NOT `return`):** call `context.rewrite("/ops/acme")` without returning it. Downstream plugins (RBAC auth guards, CSP nonce stamping, analytics/logging) will still execute and see `context.req.path === "/ops/acme"`, `context.req.publicPath === <original>`, and `context.req.rewritten === true`.
- **Stop subsequent plugins (explicit `return`):** `return context.rewrite("/internal/promo")` short-circuits the remaining `onRequest` plugins immediately and proceeds straight to rendering `/internal/promo`.

#### D. Query Policies & HTTP Status Overrides

```ts
// Merge target query params on top of incoming params (default)
context.rewrite("/catalog/featured?source=promo&sort=desc"); // query: "merge"

// Replace incoming query params completely
context.rewrite("/catalog/featured?source=promo", { query: "replace" });

// Keep only incoming query params (ignore target query string)
context.rewrite("/catalog/featured?ignored=1", { query: "preserve" });

// Render an archived page with HTTP 410 Gone and keep its static client cache policy
return context.rewrite("/archive/legacy-offer", {
  status: 410,
  clientCache: "preserve",
});
```

---

### 11.3. API & Runtime Behavior Quick Reference

| Surface | Behavior on Rewritten Routes |
|---|---|
| `context.rewrite(target, opts?)` | Valid **only inside `plugin.onRequest(request, context)`** (throws if called in Server Components, `getProps()`, or Server Functions). |
| `opts.query` | `"merge"` (default) \| `"replace"` \| `"preserve"`. |
| `opts.status` | Optional document HTTP status code override (e.g. `200`, `404`, `410`). Ignored on internal `/____rsc_*` wire fetches. |
| `opts.varyOnHost` | Default `true`. Appends `Vary: Host` (plus `X-Forwarded-Host` when `security.trustProxy: true`). Set `false` only if your rewrite does not depend on host. |
| `opts.clientCache` | Default `"dynamic"` (re-evaluates `onRequest` on `<Link prefetch>` & SPA re-visits — required for cookie/header A/B routing). Set `"preserve"` to honor the target route's static `revalidate` client cache when the rewrite is deterministic. |
| `getEffectiveHost(req, ctx, opts?)` | Returns normalized lowercase hostname (strip port by default; pass `{ includePort: true }` to keep port). Ignores `X-Forwarded-Host` unless `security.trustProxy: true` or `DINOU_TRUST_PROXY=true`. |
| `context.req.path` | The **internal rewritten pathname** (e.g. `"/storefront/taller-norte/products"`). |
| `context.req.publicPath` | The **public browser pathname** (e.g. `"/products"`). Equal to `req.path` when not rewritten. |
| `context.req.rewritten` | `true` if `context.rewrite()` was applied to this request, `false` otherwise. |
| `context.req.isInternalEndpoint` | `true` on internal Dinou wire endpoints (`/____rsc_*`, `/____server_function____`). |
| `usePathname()` | Returns the **public browser pathname** cleanly with zero React `#418` hydration mismatch (even on pre-rendered static/PPR shells). |
| `revalidatePath("./")` / `revalidatePage("./")` / `revalidateLayout("./")` in Server Functions | Automatically resolves against the **internal rewritten path** on the server AND evicts the matching **public URL** from the browser's client router cache. |
| `redirect("./gracias")` in Server Functions | Automatically resolves against the **public browser URL** (navigates to `/gracias`, never leaking `/storefront/taller-norte/gracias`). |
| `no_layout` targets | Supported on both direct SSR and soft `<Link>` SPA navigation (unmounts previous layout cleanly). |

---

### 11.4. Caching, 3D Cube & Multi-Tenant Best Practices (Critical Rules)

1. **Always include the tenant ID in `<DinouCacheSlot id={...}>` on multi-tenant routes (CRITICAL):**
   - By design, `<DinouCacheSlot>` keys its cache globally by its `id` prop (`slots/${slotId}/slot.json`), which allows truly global fragments (like a shared header or announcement banner) to be reused across pages.
   - Therefore, **any `<DinouCacheSlot>` inside a multi-tenant route MUST include the tenant identifier in its `id`** so tenants never overwrite or read each other's cached slot:
     ```tsx
     // ❌ WRONG in multi-tenant routes — both tenants share slots/products-slot/slot.json!
     <DinouCacheSlot id="products-slot" revalidate={3600}>
       {() => <TenantCatalog shop={params.shop} />}
     </DinouCacheSlot>

     // ✅ CORRECT — each tenant has an isolated slot key: slots/products-taller-norte/slot.json
     <DinouCacheSlot id={`products-${params.shop}`} revalidate={3600}>
       {() => <TenantCatalog shop={params.shop} />}
     </DinouCacheSlot>
     ```
2. **Never store per-user or per-request private data inside `<DinouCacheSlot>`:**
   - `<DinouCacheSlot>` is a shared public/catalog fragment cache.
   - Private, user-specific, or request-header/cookie-dependent data (shopping carts, authenticated user panels, secret tokens, live request context via `getContext()`) must live in a **dynamic `<Suspense>` PPR hole**, not inside `<DinouCacheSlot>`:
     ```tsx
     export default function TenantProductsPage({ params }: { params: { shop: string } }) {
       return (
         <section>
           {/* Cached per-tenant catalog (3D Vertical Micro-ISR) */}
           <DinouCacheSlot id={`products-${params.shop}`} revalidate={3600}>
             {() => <CatalogGrid shop={params.shop} />}
           </DinouCacheSlot>

           {/* Per-request private data streamed via PPR <Suspense> hole */}
           <Suspense fallback={<CartSkeleton />}>
             <PrivateUserCart shop={params.shop} />
           </Suspense>
         </section>
       );
     }
     ```
3. **3D Cube storage isolation is automatic for pages and layouts:**
   - Pre-rendered and on-demand ISG/PPR artifacts in `.dinou/dist2/` (and `inFlightGenerations` stampede keys) are always keyed by the **internal rewritten path** (e.g. `/storefront/taller-norte/products` vs `/storefront/tienda-sur/products`), never by the shared public path (`/products`).
   - Cached HTML/PPR shells on disk remain 100% pure (rewrite bootstrap scripts are streamed at response exit time, never persisted to storage), and cached HTML `ETag`/`304` is automatically bypassed on rewritten responses to prevent stale cross-variant responses.
4. **Never trust `X-Forwarded-Host` without a real reverse proxy:**
   - Leave `security.trustProxy: false` (the default) unless your deployment terminates HTTP behind a proxy that overwrites `X-Forwarded-Host`. Using `getEffectiveHost(request, context)` enforces this automatically.
5. **Security constraints enforced automatically by Dinou:**
   - **Same-app internal paths only:** `context.rewrite()` throws on external URLs (`https://...`), protocol-relative URLs (`//...`), backslashes (`\`), relative traversal (`.`, `..`, `%2e%2e`), control characters, malformed percent-encoding, and reserved Dinou internal prefixes (`/____rsc_*`, `/____server_function____`, `/__dinou_*`, `/.dinou`, `/__dinou_dist2`).
   - **Loop protection:** at most **4 rewrites per request** (`MAX_REWRITES = 4`); a 5th rewrite throws immediately.
   - **Anti-forging on `/____rsc_layout____/*`:** forged `X-Dinou-Target-Path` headers referencing layouts outside the target route's active layout chain are rejected with `403 Forbidden`.
   - **Local multi-tenant testing:** `http://<tenant>.localhost:3000/` resolves directly to `127.0.0.1` in Chromium, Firefox, and WebKit (RFC 6761) with zero `/etc/hosts` configuration required.
