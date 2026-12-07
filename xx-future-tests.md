# Future Benchmark & Hardening Test Candidates (`#101–#105`)

This document tracks the **5 high-signal production test scenarios** identified beyond the original 100-check verification suite ([`xx-verify-structure.md`](xx-verify-structure.md)).

- **Implemented & Verified (`#101–#105` — all 5 scenarios implemented!):**
  - `#101` (`use(promise)` Server → Client streaming — caught & fixed a real Dinou PPR `#419` bug in `ppr-runtime.js`), `#102` (`React.lazy()` code-splitting), and `#103` (Middleware/Plugin Auth Gate) — **Dinou PASS (`3 / 3`), Next.js PASS (`3 / 3`)**.
  - `#104` (Deployment Skew, Malformed Flight/Multipart Fuzzing & SSE Abort Hygiene — caught & fixed `.formData()` `500 → 400` in `handler.js` and `request.signal` disconnect propagation in `http-adapter.js` / `node/build.js` / `node/dev.js`) — **Dinou PASS, Next.js FAIL (`RC-10`: `handleAction()` returns HTTP `500` on `4/4` malformed Server Action payloads)**.
  - `#105` (Strict Per-Request CSP `nonce` over Cached PPR & Streaming SSR — implemented native per-request CSP nonce stamping in `dinou/core/csp-nonce.js` + `handler.js` + `request-context.js` + `edge-ssr.js`) — **Dinou PASS (`9/9` PPR & `10/10` SSR scripts `100%`, `0` Chromium violations, 3/3 negative XSS vectors blocked), Next.js FAIL (`RC-16`: `11/17` static-shell `<script>` tags missing nonce on PPR `◐`, `18/18` on Static `○`, `11` Chromium violations & unhydrated page)**.
- **Remaining Future Backlog (`10.2.0`):** Only Middleware transparent URL `rewrite()` (second half of Scenario 3) — see the dedicated architectural implementation guide in [`yy-rewrite-impl.md`](yy-rewrite-impl.md).

---

## Executive Overview

| Proposed # | Working Check ID | Status | Priority / ROI | Scope | Primary Subsystems Tested | Key Prerequisite |
|---:|---|---|---|---|---|---|
| **`#101`** | `rigorous-z-101-use-promise` | **Implemented & Verified (`Dinou PASS`, `Next.js PASS`)** | **High** | `1:1 Parity` | React 19 `use(promise)` Server → Client Flight promise streaming, PPR holes, soft-nav, error rejection | Completed — caught & fixed `ppr-runtime.js` `waitForAll: true` bug |
| **`#102`** | `rigorous-z-102-react-lazy` | **Implemented & Verified (`Dinou PASS`, `Next.js PASS`)** | **High** | `1:1 Parity` | `React.lazy()` + dynamic `import()` code-splitting under SSR streaming, PPR, hydration & cold soft-nav | Completed |
| **`#103`** | `rigorous-z-103-mw-auth-gate` *(Auth Gate done; `rewrite()` deferred)* | **Auth Gate Implemented (`Dinou PASS`, `Next.js PASS`) · `rewrite()` Backlog** | **High** | `1:1 Parity` | `onRequest` plugin / `proxy.ts` Auth Gate (`302`/`401` across SSR, soft-nav, `<Link prefetch>` & SF replay) + future transparent URL `rewrite()` | Auth Gate completed; `rewrite()` requires adding a `rewrite()` API to Dinou `onRequest` |
| **`#104`** | `rigorous-z-104-skew-fuzz-sse` | **Implemented & Verified (`Dinou PASS`, `Next.js FAIL (RC-10)`)** | **Medium-High** | `1:1 Parity` | Deployment skew (stale Server Action ID), malformed Flight/multipart fuzzing, and streaming SSE (`ReadableStream`) abort cleanup | Completed — caught & fixed `handler.js` `.formData()` `400` + `http-adapter.js` `request.signal` abort |
| **`#105`** | `rigorous-z-105-strict-csp-nonce` | **Implemented & Verified (`Dinou PASS`, `Next.js FAIL (RC-16)`)** | **Medium (Enterprise)** | `1:1 Parity` | Per-request `Content-Security-Policy` (`script-src 'nonce-...' 'strict-dynamic'`, no `'unsafe-inline'`) across cached PPR shells & streaming SSR | Completed — implemented native streaming `dinou/core/csp-nonce.js` |

---

## Detailed Test Blueprints

---

### Scenario 1 (`#101`) — `rigorous-future-101-use-promise`: React 19 `use(promise)` Server → Client Promise Streaming

#### Why This Matters (Gap vs. `#1–#100`)
Checks `#69`, `#76`, `#86`, `#92`, and `#96` already cover `useActionState`, `useOptimistic`, `useFormStatus`, `useId`, `<head>` hoisting, `React.cache()`, and React Compiler, but none of `#1–#100` tests React 19's signature RSC streaming pattern: **creating an unawaited `Promise` in a Server Component and passing it directly as a prop to a `"use client"` component that unwraps it with `React.use(promise)` inside `<Suspense>`**.

This exercises RSC Flight promise serialization (`$@` / chunked async resolution), out-of-order streaming between Server and Client boundaries, hydration timing, and soft-navigation Flight stream decoding.

#### Proposed Route & Fixture Topology (1:1 Parity)
- `shared/lib/rigorous-state.ts`: add `f101PromiseSeq` (default `100`), `f101DelayMs` (default `250`), `f101ShouldReject` (default `false`), `f101PprShellSeq` (default `100`).
- Routes (identical paths on `apps/dinou` and `apps/next`):
  - `/rigorous/future/use-promise/hub` — lightweight hub page with `<Link href="/rigorous/future/use-promise/ssr">` and `<Link href="/rigorous/future/use-promise/ppr">` for testing cold soft-navigation.
  - `/rigorous/future/use-promise/ssr` — Dynamic SSR page (`revalidate = 0` / `await connection()`) that creates **two** unawaited promises (`fastPromise` ~30 ms, `slowPromise` ~250 ms; `slowPromise` rejects when `f101ShouldReject === true`) and passes both as props to a Client Component wrapping each in its own `<Suspense fallback={...}>` and `<RigorousHoleErrorBoundary>`.
  - `/rigorous/future/use-promise/ppr` — PPR route with a cached static shell (`3600s`, `#f101-ppr-shell-seq`) and a dynamic `<Suspense>` hole that creates a per-request unawaited `Promise` (reading a request cookie `f101_user`) and passes it to a Client Component calling `React.use(userPromise)`.

#### Concrete Assertions & Sub-Cases
1. **Direct SSR Streaming & Staggered Resolution:**
   - Navigate with `waitUntil: "commit"` to `/rigorous/future/use-promise/ssr`.
   - Assert `#f101-slow-fallback` is visible while `#f101-fast-value` resolves first, then `#f101-slow-value` resolves with the expected sequence number.
   - Assert `0` hydration errors (`attachStrictPageGuards`) and that a sibling interactive client counter on the same page stays clickable both before and after `slowPromise` resolves.
2. **PPR Dynamic Hole → Client `use(promise)`:**
   - Warm `/rigorous/future/use-promise/ppr`, poison `f101PprShellSeq = 999`, set cookie `f101_user=orion`, and reload.
   - Assert `#f101-ppr-shell-seq === "100"` (static shell untouched) while Client `use(userPromise)` resolves `orion` and the updated sequence value cleanly with `0` hydration errors.
3. **Soft `<Link>` Navigation Over RSC Flight:**
   - Start at `/rigorous/future/use-promise/hub`, bump `f101PromiseSeq = 202`, click `<Link>` to `/ssr`.
   - Assert the unawaited promise streams cleanly across the SPA RSC endpoint (`/____rsc_page____` / `_rsc`), shows fallback briefly, resolves to `202`, and preserves layout client state.
4. **Rejected Server Promise Containment & Production Redaction:**
   - Set `f101ShouldReject = true` (rejecting `slowPromise` with `"F101_SECRET_INTERNAL_STACK"`), navigate to `/ssr`.
   - Assert `fastPromise` still renders cleanly, `slowPromise`'s error is isolated inside its `<ErrorBoundary>`, the raw secret message is **redacted** in production HTML/Flight, and clearing `f101ShouldReject = false` + reload recovers cleanly.

---

### Scenario 2 (`#102`) — `rigorous-future-102-react-lazy`: `React.lazy()` & Dynamic `import()` Code-Splitting Under SSR, PPR & Soft-Nav

#### Why This Matters (Gap vs. `#1–#100`)
Every Client Component across `#1–#100` is statically imported. In real production apps, heavy widgets (charts, editors, modals) are split with `React.lazy(() => import("./heavy-widget"))` and dynamic `import()`. Code-splitting frequently exposes subtle bundler/runtime bugs:
- Missing chunk entries in the SSR/RSC client manifest.
- Hydration mismatch (`#418` / `#419`) when the server renders the lazy chunk synchronously or streams it while the browser still has a pending dynamic `import()` promise.
- Broken relative chunk URLs when soft-navigating from a deep nested route (`/a/b/c`) into a route with a never-before-loaded chunk.

#### Proposed Route & Fixture Topology (1:1 Parity)
- Routes:
  - `/rigorous/future/lazy-split/layout.tsx` — persistent layout with client state probe (`#f102-layout-mount`, `#f102-layout-count`) and `<Link>` navigation.
  - `/rigorous/future/lazy-split/hub` — static hub page that does **not** import the lazy widget.
  - `/rigorous/future/lazy-split/ssr` — SSR/PPR page (`3600s` shell + dynamic hole) rendering:
    1. `<Suspense fallback={<div id="f102-lazy-fb">Loading lazy...</div>}><LazyChartWidget token={...} /></Suspense>` where `LazyChartWidget` is defined via `React.lazy(() => import("./heavy-lazy-widget"))` containing a unique searchable marker (`"F102_HEAVY_LAZY_CHUNK_CANARY_8842"`) and an interactive counter button (`#f102-lazy-btn`).
    2. A button (`#f102-toggle-modal`) that conditionally mounts a *second* `React.lazy(() => import("./modal-lazy-widget"))` (`"F102_MODAL_LAZY_CHUNK_CANARY_9917"`) purely on client interaction.

#### Concrete Assertions & Sub-Cases
1. **Build Bundle Verification (True Code-Splitting):**
   - Scan built client assets (`.dinou/dist3/` vs `.next/static/chunks/`).
   - Assert `"F102_HEAVY_LAZY_CHUNK_CANARY_8842"` and `"F102_MODAL_LAZY_CHUNK_CANARY_9917"` exist in **dedicated split chunk files** and are **NOT** present in the main layout/hub entry chunk loaded by `/hub`.
2. **Direct SSR + Hydration Integrity:**
   - Load `/rigorous/future/lazy-split/ssr` directly via `page.goto`.
   - Assert `#f102-lazy-widget` is rendered, interactive (`#f102-lazy-btn` increments `0 → 1`), and `attachStrictPageGuards` records **`0` hydration errors** (`#418`, `#419`, `#425`) and `0` failed asset requests (`status >= 400`).
3. **Cold Soft `<Link>` Navigation From `/hub`:**
   - Load `/rigorous/future/lazy-split/hub` in a fresh browser context, increment layout counter (`1`), record `mountId`, and start tracking `.js` network responses.
   - Verify the lazy chunk was **not** downloaded on `/hub`.
   - Click `<Link>` to `/ssr`; assert the lazy chunk is fetched with `200 OK`, `#f102-lazy-widget` mounts and is interactive, and layout `mountId` + counter (`1`) are preserved.
4. **On-Demand Client Interaction Lazy Mount:**
   - Click `#f102-toggle-modal`; assert the modal chunk loads on demand (`200 OK`), mounts `#f102-modal-widget` with `0` console/page errors, and interactive state inside the modal works cleanly.

---

### Scenario 3 (`#103`) — `rigorous-future-103-mw-auth-rewrite`: Middleware / Plugin Auth Gate (`302`/`401`) & Transparent URL `rewrite()`

#### Why This Matters (Gap vs. `#1–#100`)
Check `#70` tests middleware/plugin context propagation (injecting tenant headers) and `#89` tests custom HTTP response headers, but production middleware (`onRequest` in Dinou / `proxy.ts` in Next.js) is most commonly used for two security- and routing-critical patterns that behave very differently across Direct SSR vs. SPA Soft-Nav vs. Server Functions:
1. **Authentication Gate (`302 → /login` or `401`):** A very common framework bug is blocking `GET /admin` on Direct SSR while accidentally letting soft `<Link href="/admin">` fetch `/____rsc_page____/admin` or letting a forged `POST` execute `/admin`'s Server Action without running the auth gate!
2. **Transparent URL `rewrite()`:** Serving an internal multi-tenant or A/B-variant route (`/internal/tenant-a`) under a clean public URL (`/shop`) while keeping `window.location.pathname === "/shop"` across SSR, soft-nav, and `router.refresh()`.

#### Proposed Route & Fixture Topology (1:1 Parity)
- Middleware (`apps/dinou/dinou.config.*` plugin `onRequest` / `apps/next/src/proxy.ts`):
  - **Auth Gate Rule:** Any request targeting `/rigorous/future/mw-gate/protected` (including its RSC endpoint and Server Actions originating from it, or dedicated protected action header/path) checks cookie `f103_auth=valid-token`.
    - If missing/invalid on page/RSC navigation → redirect (`302`/`307`) to `/rigorous/future/mw-gate/login?from=protected` (or `401` on raw API/action probe).
    - If valid → allow through.
  - **Rewrite Rule:** Requests to `/rigorous/future/mw-rewrite/shop` read cookie `f103_variant` (`"alpha"` or `"beta"`, default `"alpha"`) and internally rewrite to `/rigorous/future/mw-rewrite/internal/<variant>` without changing the browser URL.
- Routes:
  - `/rigorous/future/mw-gate/public` — public page with `<Link href="/rigorous/future/mw-gate/protected">` and `<RigorousControls>`.
  - `/rigorous/future/mw-gate/login` — login landing page (`#f103-login-view`).
  - `/rigorous/future/mw-gate/protected` — renders canary `"F103_PROTECTED_SECRET_DATA"` + a Server Action `f103ProtectedMutate()` incrementing `f103ProtectedCount`.
  - `/rigorous/future/mw-rewrite/internal/[variant]` — renders `#f103-rewrite-variant` (`alpha` / `beta`) + live sequence counter `#f103-rewrite-seq`.

#### Concrete Assertions & Sub-Cases
1. **Auth Gate — Direct SSR (Unauthenticated vs. Authenticated):**
   - `fetch("/rigorous/future/mw-gate/protected", { redirect: "manual" })` without cookie → HTTP `302`/`307`, `Location` contains `/rigorous/future/mw-gate/login`, response body MUST NOT contain `"F103_PROTECTED_SECRET_DATA"`.
   - With `Cookie: f103_auth=valid-token` → HTTP `200`, body contains `"F103_PROTECTED_SECRET_DATA"`.
2. **Auth Gate — Soft `<Link>` Navigation (No RSC Payload Leak):**
   - Open `/rigorous/future/mw-gate/public` without auth cookie; click `<Link href="/rigorous/future/mw-gate/protected">`.
   - Intercept all network responses; assert **zero** responses contain `"F103_PROTECTED_SECRET_DATA"`.
   - Assert browser lands cleanly on `/rigorous/future/mw-gate/login` (`#f103-login-view` visible) with `0` uncaught router errors.
3. **Auth Gate — Unauthenticated Server Action Replay Blocked:**
   - Capture valid Server Action request details while authenticated (`f103ProtectedCount: 0 → 1`).
   - Strip `f103_auth` cookie and replay the exact Server Action `POST`; assert server rejects (`401`/`403`/`302`/`307`) and `f103ProtectedCount` remains **`1`** (never mutated).
4. **Transparent URL `rewrite()` — SSR, Soft-Nav & `router.refresh()`:**
   - Set cookie `f103_variant=alpha`; navigate to `/rigorous/future/mw-rewrite/shop`.
   - Assert `#f103-rewrite-variant === "alpha"` AND `new URL(page.url()).pathname === "/rigorous/future/mw-rewrite/shop"` (internal path never leaked into browser URL bar).
   - Switch cookie to `f103_variant=beta`, bump `f103RewriteSeq = 505`, call `router.refresh()`.
   - Assert `#f103-rewrite-variant === "beta"`, `#f103-rewrite-seq === "505"`, and `pathname` still equals `/rigorous/future/mw-rewrite/shop`.
   - Repeat via soft `<Link href="/rigorous/future/mw-rewrite/shop">` from `/public`.

---

### Scenario 4 (`#104`) — `rigorous-future-104-skew-fuzz-sse`: Deployment Skew (Stale Action IDs), Malformed Flight/Multipart Fuzzing & Streaming SSE Abort Hygiene

#### Why This Matters (Gap vs. `#1–#100`)
Check `#91` covers CSRF, Open Redirects, path traversal, and `>1 MB` body limits, and Check `#92` covers valid React 19 Server Functions. However, three everyday production edge conditions remain untested:
1. **Deployment Skew (Stale Server Action ID):** A user keeps a tab open across a deployment where an action hash changed or was removed. Replaying a stale Action ID must fail gracefully without crashing, leaking internal stack traces, or returning an opaque server crash.
2. **Malformed / Hostile RSC & Multipart Fuzzing:** Bots and unstable mobile networks send truncated JSON/Flight arrays, broken `multipart/form-data` boundaries, or invalid UTF-8 to Server Action and RSC endpoints. The server must reject cleanly (`4xx`) without leaving hanging promises, uncaught exceptions, or poisoned keep-alive sockets.
3. **Streaming API / SSE (`text/event-stream`) & Disconnect Cleanup:** Real-time AI/notification endpoints stream via `ReadableStream`. If compression middleware buffers the stream or if client disconnect does not propagate to `request.signal` / `ReadableStream.cancel()`, live events stall and background producers leak memory forever.

#### Proposed Route & Fixture Topology (1:1 Parity)
- `/rigorous/future/skew-fuzz` — page with a simple valid Server Action (`f104ValidPing()`) used both as a baseline and as a post-fuzz server health probe.
- `/api/future-sse` (Dinou `api` route handler / Next.js `app/api/future-sse/route.ts`):
  - Returns `new Response(stream, { headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-transform" } })`.
  - Emits `data: {"tick": 1}\n\n` immediately, then emits ticks every `100 ms` up to 30 ticks while incrementing `f104SseTicksProduced` in `rigorous-state`.
  - Registers cleanup on **both** `stream.cancel()` and `request.signal.addEventListener("abort", ...)` to clear the interval and set `f104SseAborted = true`.

#### Concrete Assertions & Sub-Cases
1. **Stale / Non-Existent Server Action ID Replay:**
   - Capture the valid Server Action wire format from `/rigorous/future/skew-fuzz`, then replace the Action ID with a fabricated stale ID (`"stale_action_id_from_v1_deadbeef"`).
   - Send `POST` with valid same-origin `Origin` header.
   - Assert HTTP status is controlled (`400`/`404`/`409` or explicit action-not-found error, **never** `200 OK` executing another action), response body contains **zero** file paths / stack traces (`at `, `.mjs:`, `.tsx:`), and subsequent valid `f104ValidPing()` succeeds (`200 OK`).
2. **Malformed Flight & Multipart Fuzzing:**
   - Fire 5 malformed `POST` requests against the Server Action endpoint (same-origin):
     1. Truncated JSON (`"[{\"broken\":"`)
     2. Broken `multipart/form-data; boundary=---missing` with corrupted body
     3. Wrong `Content-Type: application/octet-stream` with random bytes
     4. Deeply nested JSON bomb (`"["`.repeat(200) + `"]"`.repeat(200))
     5. Empty body with `Content-Length: 0`
   - Assert every single request terminates promptly (`< 2000 ms`, no keep-alive hang), returns a non-`200` error without leaking stack traces, and leaves the server completely healthy (`f104ValidPing()` immediately returns `200 OK`).
3. **SSE Streaming TTFC (Zero Buffering Under `Accept-Encoding: gzip, br`):**
   - `fetch("/api/future-sse", { headers: { "Accept-Encoding": "gzip, br" } })` with an `AbortController`.
   - Read chunks incrementally: assert `tick: 1` arrives within `< 300 ms` (well before the 3-second total stream duration), proving the server does **not** buffer SSE behind compression.
4. **SSE Client Disconnect → Server Cleanup (`req.signal` / `cancel()`):**
   - Immediately call `abortController.abort()` after receiving `tick: 2`.
   - Wait `500 ms`, then query `rigorous-state`:
     - Assert `f104SseAborted === true`.
     - Record `ticksAfterAbort = f104SseTicksProduced`, wait another `400 ms`, and assert `f104SseTicksProduced === ticksAfterAbort` (interval cleanly stopped — zero leaked server timers!).

---

### Scenario 5 (`#105`) — `rigorous-future-105-strict-csp-nonce`: Strict Per-Request CSP (`script-src 'nonce-...'`) Over Streaming SSR & PPR

> **Prerequisite / Feature Gate:** Only schedule this check once per-request CSP `nonce` propagation is implemented/confirmed in Dinou core (e.g., `Dinou 10.1+`). Unlike `#101–#104`, this scenario validates an enterprise security feature that requires framework-level coordination between middleware headers and SSR/RSC/PPR inline `<script>` emission.

#### Why This Matters (Gap vs. `#1–#100`)
Enterprise web applications routinely deploy strict Content Security Policies forbidding `'unsafe-inline'`:
```http
Content-Security-Policy: default-src 'self'; script-src 'self' 'nonce-<per-request-random>' 'strict-dynamic'; object-src 'none';
```
Because React 19 RSC and PPR architectures emit inline `<script>` tags during SSR HTML streaming (e.g., `window.__DINOU_RSC_P__.push(...)`, `$RB` PPR hole resume scripts, `self.__next_f.push(...)`), **any** inline `<script>` missing the current request's `nonce` attribute is blocked by Chromium — silently breaking hydration, PPR hole injection, and client interactivity. Worse, caching a PPR static shell with a baked-in nonce from Request #1 breaks Request #2 (and creates a CSP nonce-reuse vulnerability).

#### Proposed Route & Fixture Topology (1:1 Parity)
- Middleware (`onRequest` / `proxy.ts`) on `/rigorous/future/csp-nonce*`:
  - Generates a fresh cryptographic random nonce (`crypto.randomBytes(16).toString("base64")`) per request.
  - Sets `Content-Security-Policy: script-src 'self' 'nonce-${nonce}' 'strict-dynamic'; object-src 'none';` and passes the nonce to the framework rendering context (`x-nonce` / `ctx.cspNonce`).
- Routes:
  - `/rigorous/future/csp-nonce` — PPR page (`3600s` cached static shell + `80 ms` dynamic `<Suspense>` hole + interactive client counter `#f105-client-btn` + Server Action button `#f105-action-btn` + `<Link>` to `/rigorous/future/csp-nonce/b`).
  - `/rigorous/future/csp-nonce/b` — sibling page to test soft-nav under strict CSP.

#### Concrete Assertions & Sub-Cases
1. **Per-Request Nonce Freshness Across Cached PPR Shell Hits:**
   - Perform two consecutive `GET /rigorous/future/csp-nonce` requests (`req1`, `req2`).
   - Extract the nonce from each `Content-Security-Policy` header (`nonce1`, `nonce2`) and assert `nonce1 !== nonce2` (never reused across requests).
   - Parse every `<script>` tag in both HTML responses and assert **100% of inline and bootstrap `<script>` tags** in `req1` carry `nonce="${nonce1}"` and in `req2` carry `nonce="${nonce2}"` — even though the PPR static shell itself was served from cache!
2. **Zero Browser CSP Violations & Full Interactivity in Chromium:**
   - Attach a Playwright `securitypolicyviolation` listener on `document` before navigation (`page.addInitScript`).
   - Load `/rigorous/future/csp-nonce`; wait for both static shell and streamed PPR dynamic hole to resolve.
   - Assert **`0` `securitypolicyviolation` events** and `0` console/hydration errors (`attachStrictPageGuards`).
   - Click `#f105-client-btn` (verifying hydrated client interactivity) and `#f105-action-btn` (verifying Server Action execution).
   - Soft-navigate via `<Link>` to `/rigorous/future/csp-nonce/b` and assert `0` CSP violations across the transition.
3. **Negative Sanity Check (CSP Actually Enforced):**
   - Attempt `page.evaluate(() => { const s = document.createElement("script"); s.textContent = "window.__F105_INLINE_PWN__ = true;"; document.head.appendChild(s); })`.
   - Assert `window.__F105_INLINE_PWN__ === undefined` and at least `1` `securitypolicyviolation` event fired for the un-nonced inline script — proving strict CSP was genuinely enforced by the browser rather than accidentally permissive.

---

## Implementation Checklist (When Tackling Any Scenario Later)

When implementing any of `#101–#105` in [`scripts/verify.mjs`](scripts/verify.mjs):

1. **Shared State Sync:** Add any new state fields to `shared/lib/rigorous-state.ts` and sync identical copies to both `apps/dinou/src/shared/lib/rigorous-state.ts` and `apps/next/src/shared/lib/rigorous-state.ts`.
2. **Strict Parity First:** Build identical routes, delays, cookies, and DOM markers on both `apps/dinou` and `apps/next` without framework-favoring shortcuts.
3. **Strict Guards:** Always attach `attachStrictPageGuards(page)` (with `allowErrorBoundary: true` *only* on sub-tests that intentionally trigger an Error Boundary) and reset mutated state in `finally`.
4. **Targeted Verification:** Validate each new check in isolation first via:
   ```powershell
   node scripts/verify.mjs --only=dinou --skip-build --checks=101
   node scripts/verify.mjs --only=next --skip-build --checks=101
   ```
5. **Documentation Sync:** Append the newly implemented checks to [`xx-verify-structure.md`](xx-verify-structure.md) and, if Next.js fails any of them, log the exact root cause and `RC-XX` mapping in [`xx-reasons-nextjs-fails.md`](xx-reasons-nextjs-fails.md).
