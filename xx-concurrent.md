# Dinou v10.0.10 Regression Brief (`Check #70`) — Concurrent Cold SSR `500 ReadableStream is locked` & Cross-Request Plugin Context Leakage in `inFlightGenerations`

> **Audience:** `dinou-e2e` Agent (TDD reproduction, regression test authoring, and core fix verification for Dinou `10.0.10`)  
> **Discovered In:** `dinou-benchmark` Phase 4 — **Check `#70`** (`rigorous-cube-70-plugin-ctx`) against Dinou `10.0.9` (Node.js AOT Dual-Bundle)  
> **Files Affected:** `dinou/core/request-context.js`, `dinou/core/handler.js`

---

## 1. Executive Summary of the Bug

On Dinou `10.0.9` in production mode (`NODE_ENV=production`, Node.js AOT Dual-Bundle / unified Edge handler), firing **two concurrent `GET` requests** with **no cookies and no query string** against a cold asymmetric 3D route:

- `L1` (`ppr = true`, `revalidate = 3600`)
- `L2` (`revalidate = 0` — Dynamic!)
- `Page` (`ppr = true`, `revalidate = 3600`)

with distinct custom headers read by a `dinou.config.js` `onRequest` plugin (e.g., `x-cube-tenant: tenant-alpha` vs `x-cube-tenant: tenant-beta`) causes:

- **Request A → `200 OK`**
- **Request B → `500 Internal Server Error`** with server log:

```text
[Edge ISG] Processing page for /rigorous/cube/plugin-ctx/dyn-l2/...
[http-adapter] Error in response stream: TypeError [ERR_INVALID_STATE]: Invalid state: ReadableStream is locked
    at setupReadableStreamDefaultReader (node:internal/webstreams/readablestream:2368:11)
    at new ReadableStreamDefaultReader (node:internal/webstreams/readablestream:846:5)
    at ReadableStream.getReader (node:internal/webstreams/readablestream:341:14)
    at WebResponseBridge.setEdgeStream (...)
    at handleRequestInner (...)
```

---

## 2. Exact Root Cause Analysis

In `dinou/core/handler.js` (Step 4 — Unified Engine Dynamic ISG / Render Path), Dinou `10.0.9` computes whether two concurrent requests can share a single in-flight render promise via `inFlightGenerations`:

```js
// Dinou 10.0.9 (BUGGY)
const canUseInFlight =
  !isDevelopment &&
  !isHeadRequest &&
  !isCfWorkers &&
  !hasCookies &&
  !hasPluginMutation &&
  !isDynamicConfig &&          // <-- ONLY checks page_functions, NOT ancestor layouts or PPR!
  !isPathBlocked &&
  allowISGValue !== false &&
  Object.keys(queryObj).length === 0;
```

### Three Coupled Defects

1. **`canUseInFlight` ignores ancestor dynamic layouts, PPR routes, and dynamic tombstones:**
   - On `Static PPR L1 → Dynamic L2 (revalidate = 0) → Static PPR Page (revalidate = 3600)`, `isDynamicConfig` is `false` (it reflects only `page_functions.ts`), while `hasDynamicLayoutConfig === true`, `hasStaticDynamicConfig === true`, `dynamicState.value === true`, and `isPprConfig === true`.
   - Therefore `canUseInFlight` evaluated to `true`!
   - Request A created `isgPromise` and inserted it into `inFlightGenerations.set(inFlightKey, isgPromise)`.
   - Request B arrived while Request A was rendering and grabbed the **same** `isgPromise` from `inFlightGenerations.get(inFlightKey)`.
   - Inside `isgPromise`, line `6965` (`if (inFlightKey) inFlightGenerations.delete(inFlightKey)`) tried to delete `inFlightKey` before returning `{ type: "stream", stream: htmlStream }` — **too late**, because Request B had already attached to `isgPromise`!
   - When `isgPromise` resolved to `{ type: "stream", stream: htmlStream }`, Request A called `bridge.setEdgeStream(result.stream)` (locking the single-consumer `ReadableStream`), and Request B immediately called `bridge.setEdgeStream(result.stream)` on the **already-locked stream** → `TypeError [ERR_INVALID_STATE]: Invalid state: ReadableStream is locked` → **HTTP 500**!

2. **`canUseInFlight` ignores custom request-scoped plugin properties on `rootContext` / `rootContext.req`:**
   - `hasPluginMutation` only checked `bridge.cookies.length > 0 || bridge.statusCode !== 200`.
   - When a plugin `onRequest(request, rootContext)` attaches header-driven properties like `rootContext.cubePluginTenant = "tenant-alpha"` and `rootContext.req.cubeTraceId = "trace-tenant-alpha"` without setting a cookie or changing status, `hasPluginMutation` was `false`.
   - Even if the response had been a buffered HTML string instead of a stream, coalescing Request B onto Request A's `isgPromise` would have **leaked `tenant-alpha`'s response to `tenant-beta`**!

3. **Cold Implicit-Bailout Race (Defense-in-Depth Gap):**
   - Even on a non-PPR, non-plugin, static-config cold ISG route (where `canUseInFlight` legitimately starts as `true`), if the component triggers an **implicit dynamic bailout** during render (e.g., reading `getContext().req.headers` on first hit), `isgPromise` returns `{ type: "stream", stream: htmlStream }`.
   - Any coalesced follower (`!isInFlightOwner`) that attached before the bailout was discovered still tried to consume the owner's single-use `ReadableStream` and threw `ReadableStream is locked` (`500`).
   - Additionally, `finally { if (inFlightKey) inFlightGenerations.delete(inFlightKey); }` did not verify `isInFlightOwner && inFlightGenerations.get(inFlightKey) === isgPromise`.

### Why Existing Phase 4 Test `21.` Missed This Bug
In earlier tests, concurrent requests either:
- Carried a **cookie** (`hasCookies === true` → `canUseInFlight = false`), OR
- Carried a **query parameter** (`Object.keys(queryObj).length > 0` → `canUseInFlight = false`), OR
- Hit a route that had already been warmed by a preceding single request, OR
- Tested a single dynamic page (`isDynamicConfig === true` → `canUseInFlight = false`) rather than an **asymmetric dynamic `L2` + static PPR `Page` with header-only requests**.

---

## 3. Minimal Reproduction (Exact Check `#70` Setup)

### 3.1. `dinou.config.js` Plugin (`onRequest`)

```js
export default {
  plugins: [
    {
      name: "cube-tenant-ctx",
      onRequest(request, rootContext) {
        const pathname = new URL(request.url).pathname;
        if (
          !pathname.includes("/plugin-ctx") &&
          !pathname.startsWith("/____rsc_slot____")
        ) {
          return;
        }
        const headerTenant = request.headers.get("x-cube-tenant");
        let cookieTenant = "";
        const rawCookie = request.headers.get("cookie") || "";
        if (rawCookie) {
          const m = rawCookie.match(/(?:^|;\s*)cube_tenant=([^;]+)/);
          if (m) cookieTenant = decodeURIComponent(m[1]);
        }
        const tenant = headerTenant || cookieTenant || "";
        if (tenant) {
          rootContext.cubePluginTenant = tenant;
          if (rootContext.req) {
            rootContext.req.cubeTraceId = `trace-${tenant}`;
          }
        }
      },
    },
  ],
};
```

### 3.2. Route Tree (`Static PPR L1 → Dynamic L2 → Static PPR Page`)

1. **`plugin-ctx/layout_functions.ts`**: `export const ppr = true; export const revalidate = 3600; export const getCacheTags = () => ["cube-plug-l1"];`
2. **`plugin-ctx/layout.tsx`**:
   - Reads `shellTenant = ctx?.cubePluginTenant ?? "none"` in the static shell (must remain `"none"` in cached `shell.layout.own.json` and never touch `req.headers`).
   - Wraps `<DinouCacheSlot id="cube-plug-l1-dyn-slot" tags={["cube-plug-l1-dyn-slot-tag"]} revalidate={0}>` inside `<Suspense>` (reads `ctx.cubePluginTenant` & `ctx.req.cubeTraceId`, with `void ctx?.req?.headers` on the async host so `L1` stays Static PPR!).
   - Renders a `<Suspense>` PPR hole (`void ctx?.req?.headers; await sleep(15);`) reading `ctx.cubePluginTenant` & `ctx.req.cubeTraceId`.
   - Renders `<Link id="link-plug-dyn-l2" href="/.../plugin-ctx/dyn-l2">` and `<RigorousClientProbe id="plug-l1" />`.
3. **`plugin-ctx/page_functions.ts`** + **`page.tsx`**: Simple static hub (`revalidate = 3600`) to test soft `<Link>` navigation into `dyn-l2`.
4. **`plugin-ctx/dyn-l2/layout_functions.ts`**: `export const revalidate = 0;` (Dynamic L2!)
5. **`plugin-ctx/dyn-l2/layout.tsx`**:
   - Reads `ctx.cubePluginTenant` & `ctx.req.cubeTraceId` directly in `L2` host (`#cube-plug-l2-host-tenant`, `#cube-plug-l2-host-trace`).
   - Hosts `<DinouCacheSlot id="cube-plug-l2-dyn-slot" tags={["cube-plug-l2-dyn-slot-tag"]} revalidate={0}>` reading `ctx.cubePluginTenant` & `ctx.req.cubeTraceId`.
6. **`plugin-ctx/dyn-l2/page_functions.ts`**: `export const ppr = true; export const revalidate = 3600; export const getCacheTags = () => ["cube-plug-page"];`
7. **`plugin-ctx/dyn-l2/page.tsx`**:
   - Static shell displays `shellTenant = ctx?.cubePluginTenant ?? "none"` (must stay `"none"`).
   - `<Suspense>` PPR hole (`void ctx?.req?.headers; await sleep(15);`) reads `ctx.cubePluginTenant` & `ctx.req.cubeTraceId`.

### 3.3. Triggering the Failure (Must Run Against Cold Production Server!)

**Crucial preconditions to reproduce reliably:**
1. Run compiled production build (`dinou build` + `dinou start` / `node .dinou/node/server.mjs`).
2. **Do NOT warm `/plugin-ctx/dyn-l2` first.**
3. **Send NO cookies and NO query string** — only `x-cube-tenant` headers:

```js
const [resA, resB] = await Promise.all([
  fetch(`${base}/.../plugin-ctx/dyn-l2`, {
    headers: { "x-cube-tenant": "tenant-alpha" },
  }),
  fetch(`${base}/.../plugin-ctx/dyn-l2`, {
    headers: { "x-cube-tenant": "tenant-beta" },
  }),
]);
const [htmlA, htmlB] = await Promise.all([resA.text(), resB.text()]);

// On Dinou 10.0.9 (before fix): resA.status === 200, resB.status === 500 ("Internal Server Error")!
// Expected (after fix):
assert(resA.status === 200 && resB.status === 200);
assert(htmlA.includes("tenant-alpha") && htmlA.includes("trace-tenant-alpha"));
assert(!htmlA.includes("tenant-beta"));
assert(htmlB.includes("tenant-beta") && htmlB.includes("trace-tenant-beta"));
assert(!htmlB.includes("tenant-alpha"));
```

### 3.4. Full 4-Stage Assertions in Check `#70`

After Stage 1 (concurrent header-only SSR above), Check `#70` also verifies:
- **Stage 2 — Soft `<Link>` navigation (`/plugin-ctx` → `/plugin-ctx/dyn-l2`) with cookie `cube_tenant=tenant-soft`:**
  - `L1` shell stays `100` with `shell-tenant === "none"`, `L1` client probe `mountId` & counter survive, `Page` shell stays `100` with `shell-tenant === "none"`, and `L1` hole, `L1` dyn slot, `L2` host, `L2` dyn slot, and `Page` hole all observe `tenant-soft` / `trace-tenant-soft`.
- **Stage 3 — Live `refreshSlot` (`/____rsc_slot____`) with switched cookie `cube_tenant=tenant-slot` while poisoning `L2` dynamic host (`999`):**
  - `refreshSlot("cube-plug-l2-dyn-slot", { fresh: true })` and `refreshSlot("cube-plug-l1-dyn-slot", { fresh: true })` update both dynamic slots with `tenant-slot` / `trace-tenant-slot`, while enclosing dynamic `L2` host stays at `791` (NOT poisoned `999`!).
- **Stage 4 — Background `revalidateLayout` + `revalidatePage` cleanliness:**
  - Clear `cube_tenant` cookie, bump static shell counters (`797` / `798`), call `revalidateLayout("/.../plugin-ctx")` & `revalidatePage("/.../plugin-ctx/dyn-l2")`, then reload with `cube_tenant=tenant-after`.
  - Verify static shells updated to `797` / `798` AND `shell-tenant` stayed `"none"` (zero user tenant leaked into cached static shells!), while dynamic holes rendered `tenant-after`.

### 3.5. Bonus Regression Case to Add in `dinou-e2e`: Cold Implicit-Bailout Concurrent SSR

Also add a test where a **static-config, non-PPR, non-plugin** cold route (`revalidate = 3600`, `allowISG = true`, `getStaticPaths: () => []`, NO cookies, NO query string, NO `onRequest` custom context) calls `getContext().req.headers["x-probe"]` during render (triggering an **implicit dynamic bailout** mid-render):

```js
const [r1, r2] = await Promise.all([
  fetch(`${base}/.../cold-implicit-bailout/item-1`, { headers: { "x-probe": "probe-1" } }),
  fetch(`${base}/.../cold-implicit-bailout/item-1`, { headers: { "x-probe": "probe-2" } }),
]);
// Both must return 200 OK (never 500 ReadableStream is locked), with probe-1 in r1 and probe-2 in r2!
```

---

## 4. Applied Core Fix (Dinou `10.0.10`)

### 4.1. `dinou/core/request-context.js`

Add and export `hasCustomContextProperties(ctx)` right beside `copyCustomContextProperties(source, target)`:

```js
function hasCustomContextProperties(ctx) {
  if (!ctx || typeof ctx !== "object") return false;
  for (const key of Object.keys(ctx)) {
    if (!RESERVED_CTX_KEYS.has(key)) return true;
  }
  if (ctx.req && typeof ctx.req === "object") {
    for (const key of Object.keys(ctx.req)) {
      if (!RESERVED_REQ_KEYS.has(key)) return true;
    }
  }
  return false;
}
```

### 4.2. `dinou/core/handler.js`

1. Import `hasCustomContextProperties` from `./request-context.js`.
2. Harden `canUseInFlight` and extract `runEdgeIsgRender`:

```js
const hasCustomPluginContext = hasCustomContextProperties(rootContext);
const canUseInFlight =
  !isDevelopment &&
  !isHeadRequest &&
  !isCfWorkers &&
  !hasCookies &&
  !hasPluginMutation &&
  !hasCustomPluginContext &&
  !isDynamicConfig &&
  !hasDynamicLayoutConfig &&
  !hasStaticDynamicConfig &&
  !dynamicState.value &&
  !isPprConfig &&
  !isPathBlocked &&
  allowISGValue !== false &&
  Object.keys(queryObj).length === 0;
const inFlightKey = canUseInFlight ? (simReq.url || reqPath) : null;
const runEdgeIsgRender = async () => {
  // ... existing Edge ISG render body ...
};

let isgPromise = inFlightKey ? inFlightGenerations.get(inFlightKey) : null;
let isInFlightOwner = false;
if (!isgPromise) {
  isInFlightOwner = true;
  isgPromise = runEdgeIsgRender();
  if (inFlightKey) {
    inFlightGenerations.set(inFlightKey, isgPromise);
  }
}

try {
  let result = await isgPromise;
  if (
    result &&
    result.type === "stream" &&
    (!isInFlightOwner || result.stream?.locked)
  ) {
    // Coalesced follower received a single-consumer dynamic stream (e.g. cold implicit bailout);
    // execute an independent per-request render rather than consuming an already-locked stream.
    result = await runEdgeIsgRender();
  }
  // ... existing redirect / header / stream / html handling ...
} finally {
  if (
    inFlightKey &&
    isInFlightOwner &&
    inFlightGenerations.get(inFlightKey) === isgPromise
  ) {
    inFlightGenerations.delete(inFlightKey);
  }
}
```

---

## 5. Verification Checklist for `dinou-e2e`

- [ ] **Red before fix:** Reproduce `resA.status === 200 && resB.status === 500` (`ReadableStream is locked`) on Dinou `10.0.9` with concurrent header-only `GET` requests to cold asymmetric `/plugin-ctx/dyn-l2` (and cold implicit-bailout route).
- [ ] **Green after fix:** Both concurrent responses return `200 OK` with strict per-request tenant/header isolation (`0` cross-request leaks).
- [ ] **No stampede regressions:** Static ISG cold-miss coalescing, cache-slot stampede dedup (`6 concurrent -> 1`), and 12-way PPR shell TTL stampede (`execCount === 1`) remain `100%` green.
- [ ] **Cross-runtime / Cross-bundler:** Verify across Node AOT, Bun, Deno, and Cloudflare Workers × Esbuild, Rollup, and Webpack.
