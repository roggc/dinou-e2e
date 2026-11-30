# E2E & Regression Test Specification for `dinou-e2e` / GitHub Actions: Checks `#101–#103` (`use(promise)`, `React.lazy()`, `onRequest` Auth Gate)

**Target Release:** Dinou `10.0.10`  
**Origin:** `dinou-benchmark` Pre-`10.0.10` Hardening Extension (`#101–#103`, [`scripts/verify.mjs`](scripts/verify.mjs))  
**Core Bug Guarded by This Spec:** React `#419` hydration failure when PPR dynamic holes render suspending Client Components such as React 19 `use(promise)` (`dinou/core/ppr-runtime.js` — `waitForAll: true` in `streamDynamicHoles()`, see [`xx-changelog-10.0.10.md`](xx-changelog-10.0.10.md)).

---

## 1. Test Classification & GitHub Actions Execution Model

All three checks (`#101`, `#102`, `#103`) are **production Playwright E2E tests** (plus one optional fast unit test for `ppr-runtime.js`), and **must run against a production build (`NODE_ENV=production`, `dinou build` + `dinou start`)**, because:
- `#101` verifies **pre-rendered PPR shell resumption** (`handlePprResume` + `streamDynamicHoles`) and **production error redaction** on rejected server promises.
- `#102` verifies **production code-splitting** (distinct split `.js` chunks in `.dinou/dist3` and on-demand network fetching on cold soft-navigation).
- `#103` verifies **production `onRequest` middleware execution** across Direct SSR, `/____rsc_page____` wire requests (`finalizePluginResponse` → `x-rsc-redirect`), `<Link prefetch>`, and `POST /____server_function____`.

| Spec | Recommended File in `dinou-e2e` | Suite Type | Runtime Target |
|---|---|---|---|
| `#101` | `tests/e2e/use-promise-streaming.spec.ts` (+ optional `tests/unit/ppr-runtime-waitforall.test.mjs`) | Production Playwright E2E (+ Unit) | Node prod (`esbuild` / `webpack` / `rollup`) |
| `#102` | `tests/e2e/react-lazy-codesplit.spec.ts` | Production Playwright E2E | Node prod (`esbuild` / `webpack` / `rollup`) |
| `#103` | `tests/e2e/middleware-auth-gate.spec.ts` | Production Playwright E2E | Node prod (`esbuild` / `webpack` / `rollup`) |

---

## 2. Shared Minimal Test Scaffolding

To make these fixtures 100% self-contained in `dinou-e2e` without depending on `dinou-benchmark`'s full state file, create the following lightweight shared helpers (or wire into your existing E2E state helper):

### 2.1 Mutable Server Test State (`src/e2e-101-103/state.ts`)

```ts
export type E2e101103State = {
  z101PromiseSeq: number;
  z101DelayMs: number;
  z101ShouldReject: boolean;
  z101PprShellSeq: number;
  z102Seq: number;
  z102PprShellSeq: number;
  z103ProtectedCount: number;
};

const STATE_SYM = Symbol.for("dinou.e2e.101_103.state.v1");

export function createDefaultState(): E2e101103State {
  return {
    z101PromiseSeq: 100,
    z101DelayMs: 20,
    z101ShouldReject: false,
    z101PprShellSeq: 100,
    z102Seq: 100,
    z102PprShellSeq: 100,
    z103ProtectedCount: 0,
  };
}

export function getState(): E2e101103State {
  const g = globalThis as Record<symbol, E2e101103State>;
  if (!g[STATE_SYM]) g[STATE_SYM] = createDefaultState();
  return g[STATE_SYM];
}

export function mutateState(patch: Partial<E2e101103State>): E2e101103State {
  return Object.assign(getState(), patch);
}

export function resetState(): E2e101103State {
  const g = globalThis as Record<symbol, E2e101103State>;
  g[STATE_SYM] = createDefaultState();
  return g[STATE_SYM];
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
```

### 2.2 State Control Actions & Shared Client Helpers (`src/e2e-101-103/controls-actions.ts` & `ui.tsx`)

```ts
// src/e2e-101-103/controls-actions.ts
"use server";
import { getState, mutateState, resetState, type E2e101103State } from "./state";

export async function e2eGetState() { return getState(); }
export async function e2eMutateState(patch: Partial<E2e101103State>) { return mutateState(patch); }
export async function e2eResetState() { return resetState(); }
```

```tsx
// src/e2e-101-103/ui.tsx
"use client";
import { Component, useEffect, useState, type ReactNode } from "react";
import { e2eGetState, e2eMutateState, e2eResetState } from "./controls-actions";

export function E2eStateBridge() {
  useEffect(() => {
    (window as any).__E2E_STATE__ = {
      getState: e2eGetState,
      mutateState: e2eMutateState,
      resetState: e2eResetState,
    };
  }, []);
  return null;
}

export function LayoutProbe({ id, label }: { id: string; label: string }) {
  const [mountId, setMountId] = useState("ssr");
  const [count, setCount] = useState(0);
  useEffect(() => {
    setMountId(`m-${Math.random().toString(36).slice(2, 8)}`);
  }, []);
  return (
    <div data-testid={id}>
      <span>{label}</span>
      <strong id={`${id}-mount`}>{mountId}</strong>
      <strong id={`${id}-count`}>{count}</strong>
      <button id={`${id}-btn`} type="button" onClick={() => setCount((c) => c + 1)}>+1</button>
    </div>
  );
}

export class HoleErrorBoundary extends Component<
  { id: string; children: ReactNode },
  { hasError: boolean; message: string }
> {
  state = { hasError: false, message: "" };
  static getDerivedStateFromError(err: unknown) {
    return { hasError: true, message: err instanceof Error ? err.message : String(err) };
  }
  render() {
    if (this.state.hasError) {
      return <div id={this.props.id}>Isolated Hole Error: {this.state.message}</div>;
    }
    return this.props.children;
  }
}
```

### 2.3 Strict Playwright Page Guard Helper (in Test Spec)

```ts
function attachStrictGuards(page: Page, { allowErrorBoundary = false } = {}) {
  const hydrationErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (
      (msg.type() === "error" || msg.type() === "warning") &&
      /hydrat|didn't match|did not match|server rendered html|418|419|422|423|425/i.test(text)
    ) {
      hydrationErrors.push(text);
    }
  });
  page.on("pageerror", (err) => {
    const msg = err?.message || String(err);
    if (/hydrat|418|419|422|423|425/i.test(msg)) hydrationErrors.push(msg);
    else if (!allowErrorBoundary) pageErrors.push(msg);
  });
  return {
    assertClean(label: string) {
      expect(hydrationErrors, `[${label}] hydration errors`).toEqual([]);
      expect(pageErrors, `[${label}] pageerrors`).toEqual([]);
    },
  };
}
```

---

## 3. Suite A — Check `#101`: React 19 `use(promise)` Server → Client Streaming & PPR `#419` Guard

### 3.1 Core Bug Context (`dinou/core/ppr-runtime.js`)
Inside `streamDynamicHoles()`, Dinou buffers each dynamic hole's SSR HTML to a string via `await new Response(htmlStream).text()` and slices out `<dinou-ppr-extract data-h="..."></dinou-ppr-extract>`. Before `10.0.10`, the three `platformContext.renderHtmlStream(...)` calls inside `streamDynamicHoles()` omitted `waitForAll: true`. Whenever a PPR dynamic hole rendered a suspending Client Component (such as React 19 `use(promise)` inside `<Suspense>`), React emitted an incomplete `<!--$?--><template id="B:0">` inside `<dinou-ppr-extract>` and streamed the completion `<div hidden id="S:0">...</div><script>$RC("B:0","S:0")</script>` *after* `</dinou-ppr-extract>`, which `extractPprHoleHtml()` stripped — causing **`Minified React error #419`** on client hydration.

**Fix verified in `10.0.10`:** Pass `waitForAll: true` to all three buffered `platformContext.renderHtmlStream(...)` calls in `dinou/core/ppr-runtime.js` (`streamDynamicHoles`).

### 3.2 Fixture Files (`src/z101-use-promise/`)

| File | Purpose |
|---|---|
| `src/z101-use-promise/layout.tsx` | Persistent layout with `<E2eStateBridge />`, `<LayoutProbe id="z101-layout" />`, and `<Link>`s to `/hub`, `/ssr`, `/ppr` |
| `src/z101-use-promise/promise-client.tsx` | `"use client"` consumers using `React.use(promise)` inside `<Suspense>` + `<HoleErrorBoundary>` + live click counter |
| `src/z101-use-promise/hub/page.tsx` | Static hub route for cold soft-navigation testing |
| `src/z101-use-promise/ssr/page_functions.ts` | `export function revalidate() { return 0; }` (Dynamic SSR) |
| `src/z101-use-promise/ssr/page.tsx` | Creates unawaited `fastPromise` (20 ms) and `slowPromise` (`z101DelayMs`, rejects with `"Z101_SECRET_PROMISE_STACK_CANARY"` if `z101ShouldReject`) and passes both unawaited to `<Z101PromiseConsumer />` |
| `src/z101-use-promise/ppr/page_functions.ts` | `export function ppr() { return true; } export function revalidate() { return 3600; }` |
| `src/z101-use-promise/ppr/page.tsx` | Cached static shell (`shell:${z101PprShellSeq}`) + dynamic `<Suspense>` hole reading cookie `z101_user` and passing unawaited `userPromise` (40 ms) to `<Z101PprPromiseConsumer />` |

#### Key Source Snippets

```tsx
// src/z101-use-promise/promise-client.tsx
"use client";
import { Suspense, use, useState } from "react";
import { HoleErrorBoundary } from "../e2e-101-103/ui";

export type Z101PromisePayload = { label: string; seq: number };
export type Z101PprPayload = { user: string; seq: number };

function FastReader({ promise }: { promise: Promise<Z101PromisePayload> }) {
  const data = use(promise);
  return <div id="z101-fast-value">{`${data.label}:${data.seq}`}</div>;
}

function SlowReader({ promise }: { promise: Promise<Z101PromisePayload> }) {
  const data = use(promise);
  return <div id="z101-slow-value">{`${data.label}:${data.seq}`}</div>;
}

export function Z101PromiseConsumer({
  fastPromise,
  slowPromise,
}: {
  fastPromise: Promise<Z101PromisePayload>;
  slowPromise: Promise<Z101PromisePayload>;
}) {
  const [clicks, setClicks] = useState(0);
  return (
    <div id="z101-consumer">
      <button id="z101-client-btn" type="button" onClick={() => setClicks((c) => c + 1)}>Click</button>
      <span id="z101-client-count">{clicks}</span>
      <Suspense fallback={<div id="z101-fast-fb">Loading fast...</div>}>
        <FastReader promise={fastPromise} />
      </Suspense>
      <div id="z101-slow-container">
        <HoleErrorBoundary id="z101-slow-err">
          <Suspense fallback={<div id="z101-slow-fb">Loading slow...</div>}>
            <SlowReader promise={slowPromise} />
          </Suspense>
        </HoleErrorBoundary>
      </div>
    </div>
  );
}

function PprReader({ promise }: { promise: Promise<Z101PprPayload> }) {
  const data = use(promise);
  return <div id="z101-ppr-promise-val">{`ppr:${data.user}:${data.seq}`}</div>;
}

export function Z101PprPromiseConsumer({ userPromise }: { userPromise: Promise<Z101PprPayload> }) {
  const [clicks, setClicks] = useState(0);
  return (
    <div id="z101-ppr-consumer">
      <button id="z101-ppr-client-btn" type="button" onClick={() => setClicks((c) => c + 1)}>Click PPR</button>
      <span id="z101-ppr-client-count">{clicks}</span>
      <Suspense fallback={<div id="z101-ppr-promise-fb">Loading PPR promise...</div>}>
        <PprReader promise={userPromise} />
      </Suspense>
    </div>
  );
}
```

```tsx
// src/z101-use-promise/ppr/page.tsx
import { Suspense } from "react";
import { getContext } from "dinou";
import { getState, sleep } from "../../e2e-101-103/state";
import { Z101PprPromiseConsumer, type Z101PprPayload } from "../promise-client";

async function makeUserPromise(user: string, seq: number): Promise<Z101PprPayload> {
  await sleep(40);
  return { user, seq };
}

async function Z101PprHole() {
  const ctx = getContext();
  const user = String(ctx?.req?.cookies?.z101_user || "guest");
  const s = getState();
  return <Z101PprPromiseConsumer userPromise={makeUserPromise(user, s.z101PromiseSeq)} />;
}

export default function Z101PprPromisePage() {
  const s = getState();
  return (
    <div id="z101-ppr-page">
      <div id="z101-ppr-shell-seq">{`shell:${s.z101PprShellSeq}`}</div>
      <Suspense fallback={<div id="z101-ppr-hole-fb">Loading PPR hole...</div>}>
        <Z101PprHole />
      </Suspense>
    </div>
  );
}
```

### 3.3 E2E Assertions (`tests/e2e/use-promise-streaming.spec.ts`)
1. **Staggered Direct SSR Streaming + Live Interactivity:**
   - Mutate `{ z101PromiseSeq: 1011, z101DelayMs: 450, z101ShouldReject: false }`.
   - `page.goto("/z101-use-promise/ssr", { waitUntil: "commit" })`.
   - Assert `#z101-fast-value` becomes `"fast:1011"` **while `#z101-slow-fb` is still visible**.
   - Click `#z101-client-btn` (`"1"`), wait for `#z101-slow-value === "slow:1011"`, confirm `#z101-client-count === "1"`, and assert `guards.assertClean("z101-ssr")`.
2. **PPR Dynamic Hole → Client `use(promise)` (Direct `#419` Regression Guard):**
   - Load `/z101-use-promise/ppr` (`#z101-ppr-shell-seq === "shell:100"`).
   - Set cookie `z101_user=orion`, poison `z101PprShellSeq: 999`, bump `z101PromiseSeq: 1012`, reload.
   - Assert `#z101-ppr-shell-seq === "shell:100"`, `#z101-ppr-promise-val === "ppr:orion:1012"`, click `#z101-ppr-client-btn` → `"1"`, and assert **`0` React `#419` / `#418` hydration errors**.
3. **Soft `<Link>` Navigation `/hub → /ssr`:**
   - Load `/hub`, click `#z101-layout-btn` (`"1"`), record `#z101-layout-mount`, bump `{ z101PromiseSeq: 1013, z101DelayMs: 120 }`, click `#link-z101-ssr`.
   - Assert `#z101-fast-value === "fast:1013"`, `#z101-slow-value === "slow:1013"`, layout `mountId` & counter `"1"` preserved, `0` errors.
4. **Rejected Server Promise Isolation, Production Redaction & Recovery:**
   - Mutate `{ z101PromiseSeq: 1014, z101DelayMs: 60, z101ShouldReject: true }`.
   - Raw `fetch("/z101-use-promise/ssr")` HTML MUST NOT contain `"Z101_SECRET_PROMISE_STACK_CANARY"`.
   - In a page with `{ allowErrorBoundary: true }`, navigate to `/ssr`: assert `#z101-fast-value === "fast:1014"`, `#z101-slow-container` matches `/Isolated Hole Error|Error/i` AND does NOT contain `"Z101_SECRET_PROMISE_STACK_CANARY"`.
   - Mutate `{ z101PromiseSeq: 1015, z101ShouldReject: false }`, reload in clean page → `#z101-slow-value === "slow:1015"`, `0` errors.

### 3.4 Optional Fast Unit Test (`tests/unit/ppr-runtime-waitforall.test.mjs`)
To guard against regressions even before Playwright boots, a 15-line Node unit test can assert that `streamDynamicHoles()` passes `waitForAll: true` in its `options` object whenever invoking `platformContext.renderHtmlStream(...)` (on skeleton, direct fallback, and hole error paths).

---

## 4. Suite B — Check `#102`: `React.lazy()` & Dynamic `import()` Code-Splitting Under SSR, PPR & Cold Soft-Nav

### 4.1 Fixture Files (`src/z102-lazy-split/`)

| File | Purpose |
|---|---|
| `src/z102-lazy-split/layout.tsx` | Persistent layout with `<E2eStateBridge />`, `<LayoutProbe id="z102-layout" />`, and `<Link>`s to `/hub`, `/ssr`, `/ppr` |
| `src/z102-lazy-split/hub/page.tsx` | Static hub page with **zero** imports of either lazy widget |
| `src/z102-lazy-split/heavy-lazy-widget.tsx` | `"use client"` default export containing canary `"Z102_HEAVY_LAZY_CHUNK_CANARY_8842"`, `#z102-heavy-token`, and interactive `#z102-heavy-btn` / `#z102-heavy-count` |
| `src/z102-lazy-split/modal-lazy-widget.tsx` | `"use client"` default export containing canary `"Z102_MODAL_LAZY_CHUNK_CANARY_9917"`, `#z102-modal-label`, and interactive `#z102-modal-btn` / `#z102-modal-count` |
| `src/z102-lazy-split/lazy-host-client.tsx` | `"use client"` declaring `const HeavyLazyWidget = lazy(() => import("./heavy-lazy-widget"))` and `const ModalLazyWidget = lazy(() => import("./modal-lazy-widget"))` (conditionally mounted on clicking `#z102-open-modal`) |
| `src/z102-lazy-split/ssr/page_functions.ts` + `page.tsx` | Dynamic SSR (`revalidate = 0`) rendering `<Z102LazyHostClient token={\`ssr:${s.z102Seq}\`} />` |
| `src/z102-lazy-split/ppr/page_functions.ts` + `page.tsx` | Pure PPR (`ppr = true`, `revalidate = 3600`) with cached shell `shell:${s.z102PprShellSeq}` and dynamic `<Suspense>` hole reading cookie `z102_user` and rendering `<Z102LazyHostClient token={\`ppr:${user}:${s.z102Seq}\`} />` |

#### Key Source Snippet (`lazy-host-client.tsx`)

```tsx
"use client";
import { Suspense, lazy, useState } from "react";

const HeavyLazyWidget = lazy(() => import("./heavy-lazy-widget"));
const ModalLazyWidget = lazy(() => import("./modal-lazy-widget"));

export function Z102LazyHostClient({ token }: { token: string }) {
  const [showModal, setShowModal] = useState(false);
  return (
    <div id="z102-lazy-host">
      <Suspense fallback={<div id="z102-heavy-fb">Loading heavy chunk...</div>}>
        <HeavyLazyWidget token={token} />
      </Suspense>
      <button id="z102-open-modal" type="button" onClick={() => setShowModal(true)}>
        Open Lazy Modal
      </button>
      {showModal ? (
        <Suspense fallback={<div id="z102-modal-fb">Loading modal chunk...</div>}>
          <ModalLazyWidget />
        </Suspense>
      ) : null}
    </div>
  );
}
```

### 4.2 E2E Assertions (`tests/e2e/react-lazy-codesplit.spec.ts`)
1. **Build-Artifact Split Verification:**
   - Recursively walk `.dinou/dist3` (works identically for `esbuild`, `webpack`, and `rollup` prod outputs) checking all `.js`/`.mjs` files.
   - Assert `"Z102_HEAVY_LAZY_CHUNK_CANARY_8842"` and `"Z102_MODAL_LAZY_CHUNK_CANARY_9917"` exist in **distinct** split chunk files (no single file contains both canaries).
2. **Direct SSR + Hydration:**
   - Fresh context: listen for any `.js` response with `status >= 400`.
   - `page.goto("/z102-lazy-split/ssr", { waitUntil: "networkidle" })`.
   - Assert `#z102-heavy-token === "ssr:100"`, click `#z102-heavy-btn` → `"1"`, assert `0` failed `.js` requests and `0` hydration errors.
3. **Pure PPR + Lazy Widget Inside Dynamic Hole:**
   - Warm `/z102-lazy-split/ppr` (`shell:100`), set cookie `z102_user=lyra`, poison `z102PprShellSeq: 999`, bump `z102Seq: 1021`, reload.
   - Assert `#z102-ppr-shell-seq === "shell:100"`, `#z102-heavy-token === "ppr:lyra:1021"`, click `#z102-heavy-btn` → `"1"`, `0` hydration errors.
4. **Cold Soft `<Link>` Navigation `/hub → /ssr` + On-Demand Modal Click:**
   - Fresh context with a `page.on("response")` listener inspecting `.js`/`.mjs` response texts across three phases (`"hub"`, `"ssr-nav"`, `"modal"`):
     - On `/hub`: assert **neither** `HEAVY_CANARY` nor `MODAL_CANARY` was downloaded.
     - Click `#z102-layout-btn` (`"1"`), record `layoutMount`, mutate `z102Seq: 1022`.
     - Switch phase → `"ssr-nav"`, click `#link-z102-ssr`: assert `#z102-heavy-token === "ssr:1022"`, `#z102-heavy-btn` works (`"1"`), **`HEAVY_CANARY` WAS fetched on demand**, **`MODAL_CANARY` STILL NOT fetched**, and layout `mountId` & count `"1"` survived.
     - Switch phase → `"modal"`, click `#z102-open-modal`: assert `#z102-modal-label === "Modal Chunk Loaded"`, `#z102-modal-btn` works (`"1"`), **`MODAL_CANARY` WAS fetched on demand**, and `0` errors.

---

## 5. Suite C — Check `#103`: `onRequest` Plugin Auth Gate (Direct SSR, Soft `<Link>`, `<Link prefetch>`, `Set-Cookie` & Server Action Replay)

### 5.1 Plugin Configuration (`dinou.config.js`)

Add this plugin to the test app's `dinou.config.js` `plugins` array:

```js
{
  name: "z103-mw-auth-gate",
  onRequest(request, rootContext) {
    const reqUrl = new URL(request.url);
    const rawPath = reqUrl.pathname;
    const logicalPath = rootContext?.req?.path || rawPath;
    const rawCookie = request.headers.get("cookie") || "";
    const isAuthed = /(?:^|;\s*)z103_auth=valid-session-103(?:;|$)/.test(rawCookie);

    // 1. Hard-deny 401 API/route endpoint
    if (logicalPath === "/z103-mw-gate/api-denied") {
      if (!isAuthed) {
        return new Response("Z103_ACCESS_DENIED", { status: 401 });
      }
      return Response.json({ ok: true, secret: "Z103_API_SECRET_OK" });
    }

    // 2. Block unauthenticated Server Function POSTs originating from /protected
    if (rawPath === "/____server_function____" && request.method === "POST") {
      const referer = request.headers.get("referer") || "";
      let refPath = "";
      try { refPath = new URL(referer).pathname; } catch {}
      if (refPath.startsWith("/z103-mw-gate/protected") && !isAuthed) {
        return Response.json({ error: "unauthorized" }, { status: 401 });
      }
      return;
    }

    // 3. Auth gate on /protected (covers BOTH Direct SSR and /____rsc_page____ / /____rsc_layout____!)
    if (logicalPath.startsWith("/z103-mw-gate/protected") && !isAuthed) {
      const headers = new Headers({
        Location: "/z103-mw-gate/login?from=protected",
        "Cache-Control": "no-store, no-cache, must-revalidate",
      });
      headers.append("Set-Cookie", "z103_gate_reason=unauth; Path=/");
      return new Response("", { status: 302, headers });
    }
  },
}
```

### 5.2 Fixture Files (`src/z103-mw-gate/`)

| File | Purpose |
|---|---|
| `src/z103-mw-gate/actions.ts` | `"use server"` exporting `z103SignInAction()` (sets `z103_auth=valid-session-103; Path=/` via `getContext().res.cookie`) and `z103ProtectedMutateAction()` (increments `z103ProtectedCount` **without** duplicating auth checks inside the action, proving the middleware gate actually intercepted the replay!) |
| `src/z103-mw-gate/mw-gate-client.tsx` | `"use client"` buttons `#btn-z103-login` (`z103SignInAction`) and `#btn-z103-protected-mutate` (`z103ProtectedMutateAction`) |
| `src/z103-mw-gate/public/page.tsx` | Renders `<E2eStateBridge />`, `<Link id="link-z103-protected" href="/z103-mw-gate/protected">`, `<Link id="link-z103-protected-prefetch" href="/z103-mw-gate/protected" prefetch>`, and `<Link id="link-z103-login" href="/z103-mw-gate/login">` |
| `src/z103-mw-gate/login/page_functions.ts` + `page.tsx` | Dynamic (`revalidate = 0`) reading `getContext()?.req?.query?.from`, rendering `#z103-login-view`, `#z103-login-from`, `<Z103LoginControls />`, and `<Link id="link-z103-back-public" href="/z103-mw-gate/public">` |
| `src/z103-mw-gate/protected/page_functions.ts` + `page.tsx` | Dynamic (`revalidate = 0`) rendering secret canary `"Z103_PROTECTED_SECRET_CANARY_7741"`, `#z103-protected-view`, `#z103-protected-count`, and `<Z103ProtectedControls />` |

### 5.3 E2E Assertions (`tests/e2e/middleware-auth-gate.spec.ts`)
1. **Direct SSR & Hard-Deny `401` (Unauthenticated vs. Authenticated):**
   - `fetch("/z103-mw-gate/protected", { redirect: "manual" })` without cookie → `status === 302`, `Location` includes `/z103-mw-gate/login?from=protected`, `Set-Cookie` includes `z103_gate_reason=unauth`, body does **not** contain `"Z103_PROTECTED_SECRET_CANARY_7741"`.
   - `fetch("/z103-mw-gate/api-denied")` without cookie → `401` + `"Z103_ACCESS_DENIED"`.
   - Repeat both with `Cookie: z103_auth=valid-session-103` → `200 OK` with `"Z103_PROTECTED_SECRET_CANARY_7741"` and `"Z103_API_SECRET_OK"`.
2. **Soft `<Link>` Navigation Auth Gate (Zero RSC Leak + `Set-Cookie` Forwarded):**
   - Fresh context (no cookies); attach a `page.on("response")` listener inspecting all non-asset response bodies for `"Z103_PROTECTED_SECRET_CANARY_7741"`.
   - Visit `/z103-mw-gate/public`, click `#link-z103-protected`.
   - Assert browser lands on `/z103-mw-gate/login`, `#z103-login-from === "protected"`, **zero** responses leaked `"Z103_PROTECTED_SECRET_CANARY_7741"`, `document.cookie` contains `z103_gate_reason=unauth`, and `0` console/router errors.
3. **`<Link prefetch>` Before Login (No Redirect Cache Poisoning):**
   - Fresh context (no cookies). Visit `/z103-mw-gate/public`, hover `#link-z103-protected-prefetch`, wait `400 ms` (confirm zero secret leaked).
   - Click `#link-z103-login` → click `#btn-z103-login` (`#z103-login-status === "signed-in"`) → click `#link-z103-back-public`.
   - Click `#link-z103-protected-prefetch`: assert browser enters `/z103-mw-gate/protected` cleanly (`#z103-protected-secret === "Z103_PROTECTED_SECRET_CANARY_7741"`) instead of being stuck on a cached unauthenticated redirect!
4. **Authenticated Server Action + Unauthenticated Replay Rejection:**
   - Capture the raw `POST /____server_function____` request (`url`, `headers`, `postData`) when clicking `#btn-z103-protected-mutate` while authenticated.
   - Assert `#z103-protected-live-count === "1"` and server state `z103ProtectedCount === 1`.
   - Strip `cookie`, `content-length`, `host`, and `connection` headers from the captured request (preserving `origin`, `referer`, `x-server-function-call`, `content-type`, and `body`) and replay it via `fetch(url, { method: "POST", ... })`.
   - Assert response status is `401` (or `403`/`302`/`307`) AND server state `z103ProtectedCount` remains **`1`** (zero unauthorized mutation).

---

## 6. CI / GitHub Actions Checklist

- **Build Mode:** Run against `NODE_ENV=production` (`dinou build` + `dinou start`).
- **Multi-Bundler Matrix (`dinou-e2e`):** All three specs are bundler-agnostic; running them across `esbuild`, `webpack`, and `rollup` in CI will also catch any bundler-specific chunk-splitting (`#102`) or React 19 Flight promise (`#101`) regressions.
- **Test Isolation:** Always create a fresh `browser.newContext()` per sub-test (so cookies like `z101_user`, `z102_user`, `z103_auth`, and `z103_gate_reason` never bleed across tests) and reset state in `afterEach` / `finally`.
- **Reference Implementation:** Complete working fixtures and Playwright assertions can be inspected directly in `dinou-benchmark`:
  - Fixtures: `apps/dinou/src/rigorous/z/{use-promise,lazy-split,mw-gate}/`
  - Plugin: `apps/dinou/dinou.config.js` (`z103-mw-auth-gate`)
  - Runner assertions: `scripts/verify.mjs` (Checks `#101–#103`)
