# Dinou Post-`10.1.0` Feature Roadmap & Architectural Triage (`10.2.0+`)

**Baseline:** Dinou `10.1.0` (`105 / 105` verified green in [`scripts/verify.mjs`](scripts/verify.mjs) — `100 / 100` `1:1 Parity` + `5 / 5` `Dinou-Core`, vs. Next.js `16.4.6` at `69 / 105`; see [`xx-verify-structure.md`](xx-verify-structure.md), [`xx-changelog-10.0.10.md`](xx-changelog-10.0.10.md), and [`xx-reasons-nextjs-fails.md`](xx-reasons-nextjs-fails.md)).

This document provides an objective, architecture-first inventory of what features remain worth adding to Dinou core after `10.1.0`, what should be deferred until clear user demand materializes, and what should be **explicitly rejected** as core anti-features to preserve Dinou's speed, simplicity, edge/binary portability, and 3D Caching Cube clarity.

---

## Executive Decision Matrix

| Feature | Recommendation | Target | Complexity / Risk | Coupling to Client Router & 3D Cube |
|---|---|---|---|---|
| **1. File-based API Route Handlers (`route.ts`)** | **Implement (Priority #1)** | `10.2.0` | Low–Medium / Very Low Risk | **Zero** (pure server Web `Request → Response`) |
| **2. Imperative `notFound()` helper** | **Implement (Priority #2)** | `10.2.0` | Low / Low Risk | **Minimal** (reuses existing `not_found.tsx` & `404` status pipeline) |
| **3. Observability hook `onError(error, info)`** | **Implement (Priority #3)** | `10.2.0` | Very Low / Very Low Risk | **Zero** (server-only hook in `handler.js` / `ppr-runtime.js`) |
| **4. Transparent `context.rewrite()` in `onRequest`** | **Implement (Priority #4)** | `10.2.0` | Medium–High / Moderate Risk | **High** (`handler.js` + `client.jsx` + `client-webpack.jsx`; see [`yy-rewrite-impl.md`](yy-rewrite-impl.md)) |
| **5. Sub-routed Parallel `@slots` (`@panel/tab-b`)** | **Defer / Only on Strong Demand** | Unscheduled | High / High Risk | **Very High** (10 core files; see [`parallel-slots.md`](parallel-slots.md) & [`xx-fixes-10.0.10.md`](xx-fixes-10.0.10.md)) |
| **6. Route-level `loading.tsx` convention** | **Optional Sugar** | Unscheduled | Low / Low Risk | Low (auto-wraps `page.tsx` in `<Suspense>`) |
| **7. Intercepting routes `(.)`, `(..)`, `(...)`** | **Do NOT Implement** | Core Non-Goal | Very High / High Risk | Very High (fragile UX & cache model) |
| **8. Proprietary `generateMetadata()` / `metadata` API** | **Do NOT Implement** | Core Non-Goal | Unnecessary | Duplicates React 19 native `<title>`/`<meta>`/`<link>` hoisting |
| **9. Native `sharp` `<Image>` / proprietary font compiler in core** | **Do NOT Implement in Core** | Ecosystem Plugin | High Portability Cost | Breaks zero-native-dep edge & single-binary compilation |
| **10. Global `fetch()` monkey-patching for implicit caching** | **Do NOT Implement** | Core Non-Goal | High Confusion | Anti-pattern; inferior to Dinou's explicit 3D Caching Cube |

---

## Tier A — High-Value Features to Implement in Core (`10.2.0`)

Recommended execution order: start with the **three zero/low-coupling server features (`route.ts`, `notFound()`, `onError()`)**, then land **`context.rewrite()`** on top of a clean baseline.

---

### A1. File-Based API Route Handlers (`src/.../route.(ts|js)`) — *Highest ROI*

#### Why It Matters
Today, creating REST endpoints, webhooks (`/api/cube-webhook`), Server-Sent Events (`/api/z104-sse`), OAuth callbacks, healthchecks, or dynamic `robots.txt` / `sitemap.xml` endpoints requires writing manual `if (pathname === "/api/...")` dispatchers inside `plugin.onRequest` in `dinou.config.js`. That works for 1–2 hooks, but becomes unwieldy in real applications with 15–50 API endpoints.

#### Proposed Convention & API
Any `route.(ts|tsx|js|mjs)` file inside `src/` exports standard Web Fetch HTTP method handlers:

```ts
// src/api/users/[id]/route.ts
import type { RouteHandlerContext } from "dinou";

export async function GET(
  request: Request,
  { params, context }: RouteHandlerContext<"/api/users/[id]">
) {
  return Response.json({ id: params.id, userAgent: request.headers.get("user-agent") });
}

export async function DELETE(
  request: Request,
  { params }: RouteHandlerContext<"/api/users/[id]">
) {
  return new Response(null, { status: 204 });
}
```

#### Concrete Capabilities & Edge-Case Rules
- **Supported HTTP methods:** `GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`.
- **Automatic HTTP protocol compliance:**
  - If `GET` is exported and `HEAD` is not, automatically synthesize `HEAD` by invoking `GET` and stripping the body via existing `finalizeHeadResponse()`.
  - If a request hits a matched `route.ts` with an unexported method, automatically return **`405 Method Not Allowed`** with an accurate `Allow: GET, HEAD, DELETE, OPTIONS` header.
  - If `OPTIONS` is not explicitly exported, automatically respond **`204 No Content`** with `Allow` header.
- **Routing & dynamic parameters:** Reuse `getFilePathAndDynamicParams()` so `[id]`, `[...slug]`, `[[...slug]]`, and `(group)` folders work identically to `page.tsx`, with canonical percent-decoding (preserving `#88` parity).
- **Conflict guard:** Disallow co-locating `route.ts` and `page.tsx` in the exact same route directory (emit a clear build-time error).
- **Universal runtime & zero client overhead:**
  - Bundled in Pass A (`rsc-engine` / server bundle) and registered in a lightweight build-time route-handler manifest (VFS-safe for Cloudflare Workers, Deno, Bun, Netlify, and single-file compiled binaries).
  - Runs **after** `plugin.onRequest` (so Auth Gate / CORS / rate-limit middleware still protects API routes automatically) and **before** Step 7 Page SSR.
  - **Zero** changes to `client.jsx`, `client-webpack.jsx`, `ppr-runtime.js`, or any 3D Caching Cube logic.
- **Typegen (`generate-route-types.js`):** Emit typed `RouteHandlerContext<TRoute>` parameter inference for `route.ts` files.
- **Detailed Implementation Blueprint:** See **[`yy-route-handlers.md`](yy-route-handlers.md)** for exact file/line touchpoints, Step 5.05 ordering vs. progressive `<form action>` POSTs, RFC 9110 `HEAD`/`OPTIONS`/`405` rules, Dev HMR watcher update, and full unit/E2E test plan.

---

### A2. Imperative `notFound()` Helper (`dinou` / `dinou/server`)

#### Why It Matters
Dinou already has `redirect()`, `validateParams()`, `getContext().res.status(404)`, and automatic nearest-segment `not_found.tsx` resolution. However, when a deeply nested async Server Component (e.g., `<ProductDetails id={id} />`) discovers a missing database record, developers currently must manually set `getContext().res.status(404)` and return custom fallback JSX rather than aborting rendering declaratively.

#### Proposed API & Behavior
```tsx
import { notFound } from "dinou"; // also re-exported from "dinou/server"

export default async function ProductPage({ params }: PageProps<"/products/[id]">) {
  const product = await db.findProduct(params.id);
  if (!product) {
    notFound(); // never returns — throws branded $$dinouNotFound sentinel
  }
  return <ProductView product={product} />;
}
```

#### Implementation Notes
- Mirror Dinou's existing `redirect()` sentinel pattern (`dinou/core/not-found.js`, ~25 lines): throw an `Error` stamped with `err.$$dinouNotFound = true` (and `digest = "DINOU_NOT_FOUND"`).
- Catch `err.$$dinouNotFound` in:
  1. `handler.js` (Direct SSR, ISG/ISR regeneration, `/____rsc_page____`, `/____rsc_layout____`, and `getProps` execution) → render the nearest segment `not_found.tsx` with HTTP **`404`**, trigger `transitionPageToDynamicTombstone` during mid-ISR regeneration (preserving `#85` parity), and never poison `dist2` cache.
  2. `ppr-runtime.js` (PPR dynamic hole throwing `notFound()`) → render nearest `not_found.tsx` inside the hole boundary cleanly (preserving `#66` parity) without triggering generic `500` error logging or `error.tsx`.
  3. `ErrorBoundary` / `error.tsx` guards → ensure `notFound()` does not accidentally get swallowed as a `500` crash.
- **Optional companion helpers:** `forbidden()` (`403`) and `unauthorized()` (`401`) can follow the exact same 10-line pattern if desired, or wait until needed.
- **Detailed Implementation Blueprint:** See **[`yy-notFound-impl.md`](yy-notFound-impl.md)** for the `dinou/core/not-found.js` sentinel design, exact catch-site map across `get-jsx.js`, `handler.js`, `ppr-runtime.js`, `cache-revalidate.js`, `cache-slot.js`, and `build-static-pages.js`, PPR `noindex` SEO hygiene, and full test plan.

---

### A3. Centralized Production Observability Hook (`onError` in `dinou.config.js`)

#### Why It Matters
Production applications routinely integrate Sentry, Datadog, Honeycomb, or OpenTelemetry. Today, uncaught server errors in Dinou are logged via `console.error(...)` across several sites (`handler.js`, `ppr-runtime.js`, `cache-slot.js`), forcing teams to scrape stderr instead of receiving structured error callbacks with request context.

#### Proposed API
```ts
// dinou.config.js
export default {
  plugins: [
    {
      name: "sentry-telemetry",
      onError(error, info) {
        // info: {
        //   surface: "ssr" | "rsc-page" | "rsc-layout" | "ppr-hole" | "cache-slot" | "server-function" | "api-route" | "plugin",
        //   digest: string,
        //   path: string,
        //   method: string,
        //   request: Request,
        //   context: RequestContextStore,
        // }
        Sentry.captureException(error, { extra: info });
      },
    },
  ],
};
```

#### Implementation Notes
- Add a tiny isolated helper `reportDinouError(cfg, error, info)` (~25 lines) wrapped in its own `try/catch` so a faulty telemetry plugin can never break error handling.
- Invoke `reportDinouError()` from all server error boundaries (SSR, RSC page/layout, PPR hole error fallback, `<DinouCacheSlot>` throw/rollback, Server Functions, API route handlers), skipping benign control-flow sentinels (`$$dinouRedirect`, `$$dinouNotFound`) and benign client disconnect aborts (`AbortError`, `ECONNRESET`, `ERR_STREAM_PREMATURE_CLOSE`).
- **Zero client-bundle footprint** and **zero risk** to existing `#1–#105` behavior.
- **Detailed Implementation Blueprint:** See **[`yy-onError-impl.md`](yy-onError-impl.md)** for `dinou/core/error-reporter.js`, `WeakSet` deduplication, Edge `waitUntil`, the 10 audited instrumentation sites, and the critical Check `#91` `$$dinouAutoDigest` redaction safety rule.

---

### A4. Transparent Middleware `context.rewrite()` in `onRequest`

#### Why It Matters
Essential for multi-tenant custom domains/subdomains (`acme.app.com/dashboard` → `/tenants/acme/dashboard`), edge A/B experiments (`/pricing` → `/experiments/pricing-b`), and clean localized or legacy URL aliases (`/productos` → `/es/products`) without changing `window.location.pathname`.

#### Implementation Guide
See the complete source-verified architectural specification, wire-header protocol (`X-Dinou-Rewritten`, `X-Dinou-Layout-Key`, `X-Dinou-Target-Path`), client-router reconciliation plan, and 7-sub-case Check `#106` test spec in **[`yy-rewrite-impl.md`](yy-rewrite-impl.md)**.

---

## Tier B — Optional Features (Defer Unless Real User Demand Emerges)

### B1. Sub-Routed Parallel `@slots` (`@panel/tab-b/page.tsx`) — *Prefer Current Dinou Model*

- **Reference docs:** [`parallel-slots.md`](parallel-slots.md) (user-facing patterns) and [`xx-fixes-10.0.10.md`](xx-fixes-10.0.10.md) (full 10-file implementation analysis).
- **Why deferring is the right architectural call:**
  1. Dinou's current **layout-scoped `@slot` model** (`@sidebar/page.tsx` owned by its `layout.tsx`) is an **intentional competitive advantage**, not a missing feature:
     - **Zero `default.tsx` boilerplate** (eliminating one of Next.js App Router's most notoriously confusing footguns).
     - **Zero hard-reload `404` traps** when adding new sibling pages.
     - **True `0`-layout-fetch Horizontal Segmentation** and `O(1)` per-level layout caching across the 3D Cube.
  2. As demonstrated in [`parallel-slots.md`](parallel-slots.md), Patterns 1, 2, and 3 (`@sidebar`, contextual `@panel` via `(group)`/mini-layouts, and section-scoped URL modals via inverted `@gallery` + `{children}`) already work cleanly in Dinou today.
  3. The only pattern not natively expressed 1:1 is app-wide route-intercepting modals (`@modal/(.)login` over *any* arbitrary route with distinct soft-nav vs. F5 output), whereas supporting full sub-routed `@slots` requires invasive changes across 10 core modules (`get-file-path-and-dynamic-params.js`, `discover-layouts.js`, `generate-route-types.js`, `client.jsx`, `client-webpack.jsx`, `handler.js`, `layout-composition.js`, `ppr-runtime.js`, `generate-static.js`, `cache-revalidate.js`).
- **Decision:** Keep Dinou's simpler, faster layout-scoped `@slot` model as the documented standard. Revisit [`xx-fixes-10.0.10.md`](xx-fixes-10.0.10.md) only if real production users repeatedly ask for sub-routed `@slots`.

### B2. Route-Level `loading.tsx` Convention

- Purely syntactic sugar that automatically wraps a route's `page.tsx` in `<Suspense fallback={<Loading />}>`.
- Low risk to add later if desired for Next.js migration familiarity, but entirely optional — explicit `<Suspense>` boundaries are generally clearer and give finer-grained control over PPR shells vs. dynamic holes.

---

## Tier C — Explicit Core Non-Goals (Anti-Features)

Saying **"no"** to the wrong features is what keeps Dinou fast, predictable, portable, and maintainable:

1. **Intercepting Routes (`(.)`, `(..)`, `(..)(..)`, `(...)`):**
   - Cryptic filesystem syntax, brittle soft-nav vs. hard-reload divergence, poor cacheability, and rare genuine necessity when inverted `@slot` + `{children}` or `?modal=` query parameters solve 99% of modal flows cleanly.
2. **Proprietary `generateMetadata()` / `metadata` Object API:**
   - React 19 natively supports hoisting `<title>`, `<meta>`, and `<link>` directly inside JSX components (verified in `#86` and `#100`). Dinou's React-19-native approach actually *beats* Next.js on `#100` (where Next.js's Client-only `error.tsx` cannot export `metadata` and ends up with duplicate `<title>` tags).
3. **Bundling Native Image Optimization (`sharp`) or Proprietary Font Compilers in Core:**
   - Embedding native C++ binaries or Google-Fonts build magic into core undermines Dinou's edge-native Web Standards design (`Cloudflare Workers`, `Deno`, `Bun`, `Netlify`, and single-file standalone binaries `#78`). Image/font optimization belongs in optional userland or first-party plugins (`@dinou/image`) or CDN loaders (Cloudflare Images, Imgix, Unpic).
4. **Global `fetch()` Monkey-Patching for Implicit Caching:**
   - Implicitly patching `globalThis.fetch` to intercept and cache requests caused widespread debugging confusion in Next.js 13/14 and had to be walked back. Dinou's explicit 3D Caching Cube (`revalidate` + `<DinouCacheSlot>` + `ppr` + `React.cache()`) is strictly superior in predictability, composability, and performance.

---

## Summary Release Roadmap

| Release | Theme | Concrete Deliverables |
|---|---|---|
| **`10.1.0`** *(Ready Now)* | **Production Hardening + Native Strict CSP `nonce`** | Ship current verified codebase (`105 / 105` benchmark green, `100 / 100` `1:1 Parity`): 8 core bugfixes + native per-request CSP `nonce` across SSG/ISR/PPR/SSR (`dinou/core/csp-nonce.js`, `index.d.ts`, `server.d.ts`) + port [`xx-e2e-spec-101-103.md`](xx-e2e-spec-101-103.md), [`xx-e2e-spec-104.md`](xx-e2e-spec-104.md), and [`xx-e2e-spec-105.md`](xx-e2e-spec-105.md) to `dinou-e2e` CI across all 3 bundlers. |
| **`10.2.0`** *(Next Feature Milestone)* | **Full-Stack Ergonomics & Edge Routing** | **1)** File-based API Route Handlers (`src/.../route.ts`), **2)** Imperative `notFound()` helper, **3)** Centralized `onError()` observability hook, **4)** Transparent `context.rewrite()` in `onRequest` ([`yy-rewrite-impl.md`](yy-rewrite-impl.md)) + Check `#106`. |
| **Ecosystem / Optional** | **Zero-Bloat Extensions** | Optional external plugins (`@dinou/image`, telemetry presets); defer sub-routed `@slots` unless strongly requested. |
