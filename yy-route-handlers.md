# Architectural Implementation Guide: File-Based API Route Handlers (`route.ts`) in Dinou (`10.2.0`)

This document provides a complete, source-verified engineering blueprint for implementing **file-based API Route Handlers** (`src/.../route.(ts|tsx|js|jsx|mjs)`) in Dinou — enabling REST APIs, webhooks, Server-Sent Events (`text/event-stream`), OAuth callbacks, healthchecks, and dynamic `robots.txt` / `sitemap.xml` / `.json` endpoints using standard Web Fetch `Request → Response` handlers across **all 5 runtimes** (Node, Cloudflare Workers, Deno, Bun, Netlify) and **all 3 bundlers** (Esbuild, Rollup, Webpack).

> **Why this is the highest-ROI feature for `Dinou 10.2.0`:**
> Unlike transparent `rewrite()` ([`yy-rewrite-impl.md`](yy-rewrite-impl.md)), which requires coordinated changes across `client.jsx` and `client-webpack.jsx`, file-based `route.ts` handlers require **ZERO changes** to the client routers, **ZERO changes** to the 3D Caching Cube (`ppr-runtime.js`, `layout-composition.js`, `cache-slot.js`), and **ZERO changes** to the Esbuild/Rollup/Webpack client bundlers or Edge/Binary build targets — because `route-generator.js` (`collectSourceFiles`), `vfs.js` (`buildVfs`), and `get-file-path-and-dynamic-params.js` (`targetFileName`) **already support it natively**.

---

## 1. Proposed Public API & Filesystem Convention

### 1.1 File Naming & URL Mapping

Any directory inside `src/` (excluding `_`-prefixed private folders and `@`-prefixed parallel slot folders) may contain a `route.(ts|tsx|js|jsx|mjs)` file:

| File Path | Matched URL Pattern | `params` Shape |
|---|---|---|
| `src/api/health/route.ts` | `/api/health` | `{}` |
| `src/api/users/[id]/route.ts` | `/api/users/42` | `{ id: "42" }` |
| `src/api/files/[...path]/route.ts` | `/api/files/a/b/c` | `{ path: ["a", "b", "c"] }` |
| `src/api/docs/[[...slug]]/route.ts` | `/api/docs` or `/api/docs/v1/intro` | `{ slug?: string[] }` |
| `src/(v1)/api/webhooks/stripe/route.ts` | `/api/webhooks/stripe` | `{}` *(transparent route group)* |
| `src/robots.txt/route.ts` | `/robots.txt` | `{}` *(dot-segment directory)* |
| `src/sitemap.xml/route.ts` | `/sitemap.xml` | `{}` |

> **Precedence & Co-Location Rules:**
> 1. **No `page.*` + `route.*` co-location:** A directory MUST NOT contain both `page.(ts|tsx|js|jsx|mjs)` and `route.(ts|tsx|js|jsx|mjs)`. Fail fast with a clear build-time error during `generateRouteModulesCode` / `generateRouteTypes`.
> 2. **Static `public/` takes precedence:** In `node/build.js` (line `128`) and edge static asset handlers, physical files in `public/` (copied to `.dinou/dist3/`) are served first on `GET`/`HEAD`; if no physical file exists, the request falls through to `handleRequest()`, matching `src/robots.txt/route.ts` cleanly (identical to Next.js).

### 1.2 Handler Signature & Exports

Export named uppercase HTTP method functions (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`, `OPTIONS`):

```ts
// src/api/users/[id]/route.ts
import type { RouteHandlerContext } from "dinou";
import { revalidateTag } from "dinou/server";

export async function GET(
  request: Request,
  { params, query, context }: RouteHandlerContext<"/api/users/[id]">
): Promise<Response> {
  return Response.json({
    id: params.id,
    format: query.format ?? "full",
    tenant: context.tenant ?? "default",
  });
}

export async function POST(
  request: Request,
  { params }: RouteHandlerContext<"/api/users/[id]">
): Promise<Response> {
  const payload = await request.json();
  await revalidateTag(`user:${params.id}`);
  return Response.json({ updated: true, id: params.id, payload }, { status: 201 });
}
```

**Why passing `{ params, query, context }` (sync object, not `Promise`) fits Dinou:**
- Matches Dinou's synchronous `params` & `query` ergonomics in `page.tsx` (`PageProps`) and `getContext()`.
- `request` is the untouched standard Web `Request` (including `request.signal` wired to premature Node.js client disconnect since `10.1.0`, raw readable stream body for HMAC webhook verification or streaming file uploads, and standard `request.headers`).
- `getContext()` works synchronously inside `route.ts` via `requestStorage.run(rootContext, ...)` — so `getContext().env` (Cloudflare KV/D1/R2 bindings + secrets), `getContext().req.cookies`, `getContext().res.cookie()`, and `revalidateTag()` / `revalidatePath()` / `revalidatePage()` / `revalidateLayout()` all work identically to Server Functions!

### 1.3 Automatic HTTP Protocol Compliance (RFC 9110)

| Incoming Method | Exported Handlers in `route.ts` | Dinou Automatic Behavior |
|---|---|---|
| `GET` | `GET` exported | Executes `GET(request, ctx)` |
| `HEAD` | `HEAD` exported | Executes `HEAD(request, ctx)` (body stripped by `finalizeHeadResponse`) |
| `HEAD` | Only `GET` exported (no `HEAD`) | Executes `GET(request, ctx)` and strips body cleanly via `finalizeHeadResponse()` (cancelling stream body, preserving `status` & headers) |
| `OPTIONS` | `OPTIONS` exported | Executes `OPTIONS(request, ctx)` (full custom CORS preflight control) |
| `OPTIONS` | `OPTIONS` NOT exported | Automatically responds **`204 No Content`** with `Allow: <exported methods + HEAD/OPTIONS>` |
| Any unsupported method (e.g. `DELETE`) | Not exported | Automatically responds **`405 Method Not Allowed`** with `Allow: <exported methods>` |

---

## 2. Why Dinou's Existing Architecture Makes This Almost Zero-Risk (Source-Verified)

An audit of `apps/dinou/dinou/` reveals that **4 of the 5 hardest pieces already work out of the box**:

1. **Bundling & Edge Module Registry (`dinou/core/route-generator.js:6–63`):**
   - `collectSourceFiles(srcDir)` already collects **every** `.(ts|tsx|js|jsx|mjs)` file in `src/` (skipping `_`-prefixed directories) and emits lazy loaders into `globalThis.__DINOU_ROUTE_MODULES__["src/..."]`.
   - `cloudflare/build.js`, `deno/build.js`, `bun/build.js`, `node/bundle-dual-engine.js`, and Netlify adapters all consume `generateRouteModulesCode()` — so `route.ts` is **automatically bundled into Pass A (`rsc-engine`) across all 5 runtimes with zero adapter changes**.
2. **Virtual File System (`dinou/core/vfs.js:103–120`):**
   - `buildVfs()` indexes every non-`_` file and directory in `src/` — so `route.ts` works automatically on Cloudflare Workers, Deno Deploy, and standalone single-file compiled executables (`#78`) where `fs` is absent at runtime.
3. **Dynamic Route Matching & LRU Caching (`dinou/core/get-file-path-and-dynamic-params.js:1–1040`):**
   - `getFilePathAndDynamicParams(reqSegments, queryObj, srcFolder, "route")` already accepts `"route"` as its 4th argument (`targetFileName`), giving full `[id]`, `[...slug]`, `[[...slug]]`, `[[opt]]`, `(group)`, canonical UTF-8 `safeDecode`, VFS support, and `routeMatchCache` LRU caching for free!
4. **Client Bundle Isolation (`esbuild`, `webpack`, `rollup`):**
   - `esbuild/helpers-esbuild/get-esbuild-entries.js:184`, `webpack/helpers/get-webpack-entries.js:181`, and `rollup/rollup-plugins/rollup-plugin-react-client-manifest.js:388` strictly match `page.*`, `layout.*`, `error.*`, and `not_found.*`. They **already ignore `route.*`**, guaranteeing `0` bytes of server API handler code ever enter `.dinou/dist3/`.
   - `build-static-pages.js` strictly looks for `page.*`, so SSG never mistakes a `route.ts` for an HTML page.

---

## 3. Exact Codebase Touchpoints (~180 Lines Total Across 5 Files)

| File | Action | Approx. Size | Purpose |
|---|---|---:|---|
| `dinou/core/route-handler.js` | **Create (new)** | ~110 lines | `dispatchApiRouteHandler()`: resolves `route.*` via `getFilePathAndDynamicParams(..., "route")`, loads module via `importModule()`, handles `HEAD`/`OPTIONS`/`405` + `Allow`, merges `bridge` headers/cookies, handles `redirect()` & prod error redaction |
| `dinou/core/handler.js` | **Edit** | ~25 lines | Call `dispatchApiRouteHandler()` at **Step 5.05** (critically **after** Step 4 `onRequest` & Step 5 `/____server_function____`, and **before** Step 5.1 progressive `<form action>` POSTs!) |
| `dinou/core/route-generator.js` | **Edit** | ~20 lines | Validate build-time co-location conflict (`page.*` + `route.*` in the same directory) |
| `dinou/core/generate-route-types.js` | **Edit** | ~45 lines | Collect `route.*` patterns into `DinouApiRouteParamsMap` / `DinouApiRoutePattern` (explicitly excluded from `DinouLinkTarget` so `<Link>` stays page-only!) |
| `dinou/node/dev.js` | **Edit** | 1 line | Add `route` to the Dev HMR structural watcher regex (line `2331`: `...|not_found|route|dinou`) so adding/editing/deleting `route.ts` refreshes types, route modules, and `routeMatchCache` live |
| `dinou/index.d.ts` & `dinou/server.d.ts` | **Edit** | ~30 lines | Export `RouteHandlerContext<TRoute>` and `DinouApiRoutePattern` / `DinouApiRouteParamsMap` |

---

## 4. Critical Subtle Traps & Exact Solutions

### 4.1 Trap #1: Progressive `<form action>` POST Interception (`handler.js:2612–2625`)

**The Bug You Would Hit If Misordered:**
In `dinou/core/handler.js` lines `2612–2622`, Step 5.1 intercepts **any** `POST` with `Content-Type: multipart/form-data` or `application/x-www-form-urlencoded` and consumes `request.body` to check for React progressive `$ACTION_*` form fields!
If `dispatchApiRouteHandler()` ran *after* Step 5.1, a `POST /api/upload` (`multipart/form-data`) or `POST /api/webhook` (`application/x-www-form-urlencoded`) would have its body consumed (or rejected as `400 Invalid form data`) before `route.ts` ever saw it!

**The Exact Placement in `handleRequestInner()`:**
```text
Step 1: Anti-bot shield (`/.env`, `/.git/config`) & reserved Cloudflare dist2 guard
Step 2: Playwright status endpoint (`/__DINOU_STATUS_PLAYWRIGHT__`)
Step 3: DevTools manifest
Step 4: Plugin `onRequest` hooks (Auth Gate, CORS, rate-limiting, CSP, custom context)
Step 5: Server Functions RPC (`POST /____server_function____`)
---> Step 5.05: File-Based API Route Handlers (`route.(ts|tsx|js|jsx|mjs)`)  <--- INSERT HERE!
Step 5.1: Progressive `<form action>` POSTs (only runs for non-route.ts page paths!)
Step 6: Internal RSC wire endpoints (`/____rsc_*`)
Step 7: Page HTML SSR / SSG / ISR / PPR (`GET /*`)
```

- **Guard on Step 5.05:** Skip immediately if `isRscWireRequest` or `pathname === "/____server_function____"` or `platformContext?.isSSG`.
- **Decode path safely first:** Run `decodePathSegmentsSafely(pathname)` — return `400 Bad Request` on invalid percent-encoding (identical to Step 6/7).
- **Result:** `POST /api/upload` (`multipart/form-data`) receives the completely untouched raw `Request` stream (preserving streaming uploads and raw-body HMAC signature verification!), while `onRequest` plugins still guard API routes automatically.

### 4.2 Trap #2: Merging `onRequest` / `getContext().res` Headers & Cookies

An `onRequest` plugin may set `ctx.res.setHeader("X-Request-Id", "req-1")` or `ctx.res.cookie(...)` before `route.ts` runs, OR the handler itself may call `getContext().res.cookie("session", "xyz", { httpOnly: true })` and return `Response.json({ ok: true })`.
- Reuse the exact same header/cookie merging logic as `finalizePluginResponse()` (`handler.js:1846–1870`):
  - Copy any headers from `bridge.headers` that are not already set on the returned `Response`.
  - Append all `bridge.cookies` as `Set-Cookie` headers without overwriting `Set-Cookie` headers set directly on the returned `Response`.
  - **Do NOT** run `applyCspNonceToHtmlResponse()` unless the `route.ts` explicitly returns `Content-Type: text/html` and a CSP nonce is active (already handled automatically by `applyCspNonceToHtmlResponse`'s `text/html` check!).

### 4.3 Trap #3: Error Handling, Production Redaction & Non-`Response` Returns

Inside `dispatchApiRouteHandler()`:
1. Wrap handler execution inside `requestStorage.run(rootContext, () => handler(request, handlerContext))`.
2. If the handler throws Dinou's `redirect()` sentinel (`err?.$$dinouRedirect`):
   - Validate target via `resolveInternalRedirectTarget()` (preventing open redirects) and return `new Response(null, { status: err.status || 302, headers: { Location: safeTarget } })`.
3. If the handler throws an unexpected error:
   - Log server-side (and notify future `onError` hook with `surface: "api-route"`).
   - **Never leak stack traces or internal file paths in production** (preserving Check `#91` parity): expose `err.message` only when `isDevelopment || Boolean(err?.digest) || err?.expose === true`; otherwise return `Response.json({ error: "Internal Server Error" }, { status: 500 })`.
4. If the handler returns a non-`Response` value (e.g. `undefined` or plain object `{}`):
   - Log an explicit developer error (`[Dinou] Route handler "${routeRelPath}" (${method}) must return a Web Response instance.`) and return HTTP `500` rather than crashing `sendWebResponseToNode()`.
5. **Preserve `request.signal` and `ReadableStream` streaming:**
   - Because `nodeToWebRequest(req, res)` wires `request.signal` (since `10.1.0`) and `sendWebResponseToNode()` flushes chunks immediately via `res.flush()` + `reader.cancel()`, returning `new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } })` from `src/api/events/route.ts` works with **zero buffering** and **immediate client-disconnect timer cleanup** out of the box!

### 4.4 Trap #4: Default Caching Policy (Dynamic by Default + Optional Phase 2 Caching)

- **Phase 1 (`10.2.0` Core):** All `route.ts` handlers execute **dynamically on every request** (matching Next.js 15/16's default, eliminating the #1 source of surprise stale API responses). Handlers can still set standard HTTP `Cache-Control` headers for CDN/browser caching.
- **Phase 2 (Optional Enhancement):** Support opt-in static/ISR caching on `GET` handlers that explicitly export `export const revalidate = 60` (or `false`) and optional `export const getCacheTags = ...`:
  - Persist `{ body, status, headers }` under `StorageAdapter` (compatible with `revalidatePath` / `revalidateTag`).
  - Emit `revalidate = false` `GET` handlers (e.g. `src/robots.txt/route.ts`, `src/sitemap.xml/route.ts`, `src/api/catalog.json/route.ts`) as static files into `out/` during `dinou export-static`!

---

## 5. TypeScript Type Generation Design (`generate-route-types.js` & `index.d.ts`)

Extend `generate-route-types.js` so `route.*` files are discovered alongside `page.*`, but emitted into a **separate** API route map (never polluting `DinouLinkTarget` used by `<Link href="...">`):

```ts
// Auto-generated in .dinou/types/routes.d.ts
export interface DinouApiRouteParamsMap {
  "/api/health": Record<never, never>;
  "/api/users/[id]": { id: string };
  "/api/files/[...path]": { path: string[] };
  "/robots.txt": Record<never, never>;
}

// Public type in dinou/index.d.ts
export type DinouApiRoutePattern = keyof DinouApiRouteParamsMap extends never
  ? string
  : keyof DinouApiRouteParamsMap;

export interface RouteHandlerContext<
  TRouteOrParams extends DinouApiRoutePattern | object = any
> {
  params: TRouteOrParams extends keyof DinouApiRouteParamsMap
    ? DinouApiRouteParamsMap[TRouteOrParams]
    : TRouteOrParams extends object
      ? TRouteOrParams
      : Record<string, string | string[] | undefined>;
  query: Query;
  context: RequestContextStore;
}
```

And check during `generateRouteTypes()` / `generateRouteModulesCode()`:
- If a directory has both `hasEntryFile(entries, "page")` and `hasEntryFile(entries, "route")`, throw a clear error naming both files.

---

## 6. Verification & Test Plan (Unit + E2E + Cross-Runtime)

### 6.1 Fast Unit Tests (`tests/unit/route-handlers.test.mjs`)
1. Method dispatch: `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, custom `OPTIONS`.
2. Auto `HEAD` synthesis from `GET` (exact status & headers, strictly `0`-byte body, stream cancelled).
3. Auto `OPTIONS` (`204 No Content` + `Allow`) and unsupported method **`405 Method Not Allowed`** + `Allow`.
4. Conflict error when `page.tsx` and `route.ts` co-exist in the same folder.
5. Non-`Response` return guard (`500`, zero process crash) & prod error redaction (`0` stack leak).
6. Dynamic params decoding (`café`, `hello world`, `c++ guide`, `[...slug]`, `[[...slug]]`, `(group)`).

### 6.2 Production E2E & Cross-Runtime Tests (`tests/e2e/route-handlers.spec.ts` / Benchmark Check)
1. **CRUD + Dynamic Params:** `GET`/`POST`/`DELETE` on `/api/items/[id]` + `405` on unexported `PATCH` + `HEAD` (`0` bytes) + `OPTIONS` (`204` + `Allow`).
2. **Multipart & Form-Encoded POST Preservation:** `POST /api/upload` with `multipart/form-data` binary file + `POST /api/webhook` with `application/x-www-form-urlencoded` raw body (proving Step 5.1 progressive forms never hijack `route.ts` bodies!).
3. **Middleware Integration:** `onRequest` Auth Gate blocks unauthorized `GET /api/secret` (`401`) and injects `X-Request-Id` / `context.tenant` onto authorized requests.
4. **3D Cube Revalidation from `route.ts`:** `POST /api/revalidate` calling `revalidateTag()` / `revalidatePage()` refreshes a cached PPR page and `<DinouCacheSlot>` cleanly (replacing the manual `onRequest` webhook from `#84`!).
5. **Streaming SSE from `route.ts`:** `GET /api/events/route.ts` streaming `text/event-stream` with `TTFC < 50 ms` and immediate `request.signal` + `ReadableStream.cancel()` timer cleanup on client disconnect (replacing the manual `onRequest` SSE plugin from `#104`!).
6. **Dot-Segment Endpoints:** `src/robots.txt/route.ts` and `src/sitemap.xml/route.ts` returning `text/plain` / `application/xml` with `200 OK`, while `public/` static assets still win when present.
7. **Zero Client Bundle Leakage:** Scan `.dinou/dist3/` across Esbuild, Rollup, and Webpack to assert zero secret/canary strings from `route.ts` appear in any client JS asset.
8. **All 5 Runtimes + Single-File Binaries + Dev HMR:** Verify `route.ts` works on Node prod, Dev HMR (creating & editing `route.ts` live), Cloudflare Workers, Deno, Bun, and compiled single-file executables (`#78`).
