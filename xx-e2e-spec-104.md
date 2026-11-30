# E2E & Unit Test Specification for `dinou-e2e` / GitHub Actions: Check `#104` (Deployment Skew, Malformed Fuzzing & SSE Abort Hygiene)

**Target Release:** Dinou `10.0.10`  
**Origin:** `dinou-benchmark` Pre-`10.0.10` Hardening Extension (`#104` `rigorous-z-104-skew-fuzz-sse`, [`scripts/verify.mjs`](scripts/verify.mjs))  
**Core Bugs Guarded by This Spec (see [`xx-changelog-10.0.10.md`](xx-changelog-10.0.10.md)):**
1. **HTTP `500` on Malformed `multipart/form-data` & Invalid Codec Arguments (`dinou/core/handler.js`):** Both `new Response(boundedBytes, ...).formData()` call sites (`POST /____server_function____` and progressive `<form action>` submissions) and `decodeServerFunctionArgs()` lacked `try/catch` guards, causing broken multipart boundaries/bodies or malformed codec tags to return `HTTP 500 Internal Server Error` instead of `400 Bad Request`.
2. **Missing `request.signal` Abort Propagation & Orphaned Response Stream Leaks (`dinou/core/http-adapter.js`, `dinou/node/build.js`, `dinou/node/dev.js`):** `nodeToWebRequest(req)` never attached an `AbortController` `signal`, so premature SSE/stream client disconnects on Node.js never flipped `request.signal.aborted` or fired `request.signal` `"abort"` listeners; additionally, disconnecting while `await fetch(webReq)` / `handleRequest(webReq)` was in flight skipped `webRes.body.cancel()`.

---

## 1. Test Classification & GitHub Actions Execution Model

Check `#104` splits cleanly into **one Production Playwright E2E spec** and **one fast Node Unit Test**:

| Spec | Recommended File in `dinou-e2e` | Suite Type | Runtime Target |
|---|---|---|---|
| `#104` E2E | `tests/e2e/skew-fuzz-sse.spec.ts` | Production Playwright E2E (`NODE_ENV=production`, `dinou build` + `dinou start`) | Node prod (`esbuild` / `webpack` / `rollup`) |
| `#104` Unit | `tests/unit/http-adapter-abort-signal.test.mjs` | Node built-in `node:test` (`< 200 ms`, no browser needed) | Node.js direct import of `dinou/core/http-adapter.js` |

**Why production mode matters for the E2E spec:**
- Verifies production Server Function manifest enforcement (`removed-module` / `removed-export` skew rejections) and production error redaction (zero stack-trace or file-path leaks).
- Verifies real HTTP/1.1 keep-alive connection health on the production Node orchestrator (`.dinou/node/server.mjs`) after hostile fuzz POSTs.
- Verifies zero-buffering SSE delivery under `Accept-Encoding: gzip, br` and full Node `ServerResponse` `"close"` → `request.signal` + `ReadableStream.cancel()` propagation.

---

## 2. Fixtures to Add in `dinou-e2e`

### 2.1 Mutable Server Test State (`src/e2e-104/state.ts`)

```ts
export type E2e104State = {
  z104PingCount: number;
  z104SseTicksProduced: number;
  z104SseCancelCalled: boolean;
  z104SseSignalAborted: boolean;
};

const STATE_SYM = Symbol.for("dinou.e2e.104.state.v1");

export function createDefaultState(): E2e104State {
  return {
    z104PingCount: 0,
    z104SseTicksProduced: 0,
    z104SseCancelCalled: false,
    z104SseSignalAborted: false,
  };
}

export function getE2e104State(): E2e104State {
  const g = globalThis as Record<symbol, E2e104State>;
  if (!g[STATE_SYM]) g[STATE_SYM] = createDefaultState();
  return g[STATE_SYM];
}

export function resetE2e104State(): E2e104State {
  const g = globalThis as Record<symbol, E2e104State>;
  g[STATE_SYM] = createDefaultState();
  return g[STATE_SYM];
}
```

### 2.2 Server Functions (`src/e2e-104/skew-fuzz/actions.ts`)

```ts
"use server";

import { getE2e104State, resetE2e104State } from "../state";

export async function z104ValidPingAction(tag: string) {
  const s = getE2e104State();
  s.z104PingCount += 1;
  return { ok: true, pong: `${tag}:#${s.z104PingCount}`, count: s.z104PingCount };
}

export async function z104GetState() {
  return getE2e104State();
}

export async function z104ResetState() {
  return resetE2e104State();
}
```

### 2.3 Client Component (`src/e2e-104/skew-fuzz/skew-client.tsx`)

```tsx
"use client";

import { useEffect, useState } from "react";
import { z104GetState, z104ResetState, z104ValidPingAction } from "./actions";

export function SkewClient({ initialCount }: { initialCount: number }) {
  const [count, setCount] = useState(initialCount);
  const [lastPong, setLastPong] = useState("none");

  useEffect(() => {
    (window as any).__E2E_104__ = {
      getState: z104GetState,
      resetState: z104ResetState,
    };
  }, []);

  async function onPing() {
    const res = await z104ValidPingAction("pong");
    setCount(res.count);
    setLastPong(res.pong);
  }

  return (
    <section id="z104-client-panel">
      <div id="z104-ping-count">{count}</div>
      <div id="z104-last-pong">{lastPong}</div>
      <button id="btn-z104-ping" type="button" onClick={onPing}>
        Ping Valid Action
      </button>
    </section>
  );
}
```

### 2.4 Route Files (`src/e2e-104/skew-fuzz/page_functions.ts` & `page.tsx`)

```ts
// src/e2e-104/skew-fuzz/page_functions.ts
export const revalidate = 0;
```

```tsx
// src/e2e-104/skew-fuzz/page.tsx
import { getE2e104State } from "../state";
import { SkewClient } from "./skew-client";

export default function Page() {
  const s = getE2e104State();
  return (
    <main id="z104-page">
      <h1>Z104 Deployment Skew, Fuzzing &amp; SSE</h1>
      <SkewClient initialCount={s.z104PingCount} />
    </main>
  );
}
```

### 2.5 SSE Streaming `onRequest` Plugin (`dinou.config.js`)

Add this plugin entry inside `plugins: [...]` in your `dinou-e2e` fixture's `dinou.config.js`:

```js
{
  name: "e2e-104-sse-stream",
  onRequest(request) {
    const pathname = new URL(request.url).pathname;
    if (pathname !== "/api/z104-sse" || request.method !== "GET") {
      return;
    }
    const stateSym = Symbol.for("dinou.e2e.104.state.v1");
    const encoder = new TextEncoder();
    let timer = null;
    let closed = false;
    let tick = 0;

    const stopTimer = () => {
      closed = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };

    const onSignalAbort = () => {
      const st = globalThis[stateSym];
      if (st) st.z104SseSignalAborted = true;
      stopTimer();
    };

    if (request.signal) {
      if (request.signal.aborted) {
        onSignalAbort();
      } else {
        request.signal.addEventListener("abort", onSignalAbort, { once: true });
      }
    }

    const stream = new ReadableStream({
      start(controller) {
        const emitTick = () => {
          if (closed) return;
          tick += 1;
          const st = globalThis[stateSym];
          if (st) st.z104SseTicksProduced = tick;
          try {
            controller.enqueue(encoder.encode(`data: {"tick":${tick}}\n\n`));
          } catch {
            stopTimer();
            return;
          }
          if (tick >= 40) {
            stopTimer();
            try {
              controller.close();
            } catch {}
          }
        };
        emitTick();
        timer = setInterval(emitTick, 80);
      },
      cancel() {
        const st = globalThis[stateSym];
        if (st) st.z104SseCancelCalled = true;
        stopTimer();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  },
}
```

---

## 3. Production Playwright E2E Spec (`tests/e2e/skew-fuzz-sse.spec.ts`)

```ts
import http from "node:http";
import { expect, test } from "@playwright/test";

const hasStackLeak = (body: string) =>
  /\bat\s+\S+\s*\(|node_modules[/\\]|\.mjs:\d+|\.tsx:\d+/i.test(body || "");

test.describe("Check #104 — Deployment Skew, Malformed Fuzzing & SSE Abort Hygiene", () => {
  test("stale action IDs, malformed JSON/multipart/binary/empty fuzzing, keep-alive health & SSE abort cleanup", async ({
    page,
    baseURL,
  }) => {
    const base = baseURL || "http://127.0.0.1:3000";
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));

    await page.goto(`${base}/e2e-104/skew-fuzz`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => Boolean((window as any).__E2E_104__));
    await page.evaluate(() => (window as any).__E2E_104__.resetState());

    // 1. Capture valid Server Function POST wire headers & verify baseline 0 -> 1
    let capturedAction: { url: string; headers: Record<string, string> } | null = null;
    const onReq = (req: import("@playwright/test").Request) => {
      if (req.method() === "POST" && req.url().includes("/____server_function____")) {
        capturedAction = { url: req.url(), headers: { ...req.headers() } };
      }
    };
    page.on("request", onReq);
    await page.click("#btn-z104-ping");
    await expect(page.locator("#z104-ping-count")).toHaveText("1");
    page.off("request", onReq);
    expect(capturedAction).not.toBeNull();

    const baseActionHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(capturedAction!.headers)) {
      const lk = k.toLowerCase();
      if (["content-length", "host", "connection", "content-type"].includes(lk)) continue;
      baseActionHeaders[k] = v;
    }

    // 2. Deployment Skew: stale / removed module & removed export -> controlled 4xx, 0 stack leak
    const skewPayloads = [
      {
        label: "removed-module",
        body: JSON.stringify({
          id: "file:///src/e2e-104/skew-fuzz/deleted-v1.ts#oldAction",
          args: ["skew"],
        }),
      },
      {
        label: "removed-export",
        body: JSON.stringify({
          id: "file:///src/e2e-104/skew-fuzz/actions.ts#deletedV1Export",
          args: ["skew"],
        }),
      },
    ];

    for (const sp of skewPayloads) {
      const res = await fetch(capturedAction!.url, {
        method: "POST",
        headers: { ...baseActionHeaders, "content-type": "application/json" },
        body: sp.body,
        signal: AbortSignal.timeout(3000),
      });
      const text = await res.text();
      expect(res.status, `skew ${sp.label}`).toBeGreaterThanOrEqual(400);
      expect(res.status, `skew ${sp.label}`).toBeLessThan(500);
      expect(hasStackLeak(text), `skew ${sp.label} leaked stack`).toBe(false);
    }

    const afterSkew = await page.evaluate(() => (window as any).__E2E_104__.getState());
    expect(afterSkew.z104PingCount).toBe(1);
    await page.click("#btn-z104-ping");
    await expect(page.locator("#z104-ping-count")).toHaveText("2");

    // 3. Malformed Fuzzing (JSON, corrupt multipart, invalid codec, binary, deep JSON, empty body)
    const fuzzCases = [
      {
        label: "truncated-json",
        ct: "application/json",
        body: '{"id":"x","args":[{"broken":',
      },
      {
        label: "corrupt-multipart",
        ct: "multipart/form-data; boundary=----Z104BrokenBoundary",
        body: "--not-a-valid-boundary\r\n",
      },
      {
        label: "invalid-codec-bigint",
        ct: "application/json",
        body: JSON.stringify({
          id: "file:///src/e2e-104/skew-fuzz/actions.ts#z104ValidPingAction",
          __dinou_codec: 1,
          args: [{ $dinou_sf: "bi", v: "not-a-valid-bigint" }],
        }),
      },
      {
        label: "binary-octet",
        ct: "application/octet-stream",
        body: new Uint8Array([0xff, 0x00, 0xfe, 0x01, 0x80]),
      },
      {
        label: "deep-json",
        ct: "application/json",
        body: "[".repeat(200) + "]".repeat(200),
      },
      {
        label: "empty-body",
        ct: "application/json",
        body: "",
      },
    ];

    for (const fc of fuzzCases) {
      const res = await fetch(capturedAction!.url, {
        method: "POST",
        headers: { ...baseActionHeaders, "content-type": fc.ct },
        body: fc.body,
        signal: AbortSignal.timeout(3000),
      });
      const text = await res.text();
      expect(res.status, `fuzz ${fc.label}`).toBeGreaterThanOrEqual(400);
      expect(res.status, `fuzz ${fc.label}`).toBeLessThan(500);
      expect(hasStackLeak(text), `fuzz ${fc.label} leaked stack`).toBe(false);
    }

    // Also guard progressive <form action> page POST with corrupt multipart -> 400 (not 500)
    {
      const progRes = await fetch(`${base}/e2e-104/skew-fuzz`, {
        method: "POST",
        headers: {
          origin: base,
          "content-type": "multipart/form-data; boundary=----Z104BrokenProgBoundary",
        },
        body: "--corrupt-progressive-body\r\n",
        signal: AbortSignal.timeout(3000),
      });
      const progText = await progRes.text();
      expect(progRes.status).toBe(400);
      expect(hasStackLeak(progText)).toBe(false);
    }

    // Post-fuzz keep-alive health & live Server Function execution (2 -> 3)
    for (let i = 0; i < 3; i++) {
      const health = await fetch(`${base}/e2e-104/skew-fuzz`, {
        signal: AbortSignal.timeout(3000),
      });
      expect(health.status).toBe(200);
      await health.text();
    }
    await page.click("#btn-z104-ping");
    await expect(page.locator("#z104-ping-count")).toHaveText("3");

    // 4. Streaming SSE TTFC (< 500ms under gzip/br) + client disconnect -> request.signal & cancel()
    const sseResult = await new Promise<{ status: number; ttfcMs: number; ct: string }>(
      (resolve, reject) => {
        const t0 = performance.now();
        let ttfcMs = -1;
        let received = "";
        let settled = false;
        const finish = (v: { status: number; ttfcMs: number; ct: string }) => {
          if (settled) return;
          settled = true;
          clearTimeout(guard);
          resolve(v);
        };
        const guard = setTimeout(() => {
          req.destroy();
          reject(new Error(`SSE timed out waiting for tick:2 (received=${received.slice(0, 120)})`));
        }, 4000);

        const req = http.get(
          `${base}/api/z104-sse`,
          { headers: { "Accept-Encoding": "gzip, br", Accept: "text/event-stream" } },
          (res) => {
            const status = res.statusCode || 0;
            const ct = String(res.headers["content-type"] || "");
            res.on("data", (chunk: Buffer) => {
              if (ttfcMs < 0) ttfcMs = Math.round(performance.now() - t0);
              received += chunk.toString("utf8");
              if (received.includes('"tick":2')) {
                req.destroy();
                res.destroy();
                finish({ status, ttfcMs, ct });
              }
            });
            res.on("error", () => {});
          }
        );
        req.on("error", (err) => {
          if (!settled) {
            clearTimeout(guard);
            reject(err);
          }
        });
      }
    );

    expect(sseResult.status).toBe(200);
    expect(sseResult.ct).toContain("text/event-stream");
    expect(sseResult.ttfcMs).toBeLessThan(500);

    await page.waitForTimeout(350);
    const sseState1 = await page.evaluate(() => (window as any).__E2E_104__.getState());
    expect(sseState1.z104SseSignalAborted).toBe(true);
    expect(sseState1.z104SseCancelCalled).toBe(true);
    expect(sseState1.z104SseTicksProduced).toBeGreaterThanOrEqual(2);
    expect(sseState1.z104SseTicksProduced).toBeLessThan(15);

    await page.waitForTimeout(350);
    const sseState2 = await page.evaluate(() => (window as any).__E2E_104__.getState());
    expect(sseState2.z104SseTicksProduced).toBe(sseState1.z104SseTicksProduced);

    expect(pageErrors).toEqual([]);
  });
});
```

---

## 4. Fast Unit Test (`tests/unit/http-adapter-abort-signal.test.mjs`)

Run directly with `node --test tests/unit/http-adapter-abort-signal.test.mjs` in CI (no build or browser required) to lock down the exact Node.js `nodeToWebRequest(req, res)` contract across Node 18–24:

```js
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { nodeToWebRequest, sendWebResponseToNode } from "dinou/core/http-adapter.js";

test("nodeToWebRequest(req, res) does NOT prematurely abort on normal GET completion", async () => {
  let abortedDuringHandler = false;
  let abortedAfterFinish = false;

  const server = http.createServer(async (req, res) => {
    const webReq = nodeToWebRequest(req, res);
    webReq.signal.addEventListener("abort", () => {
      abortedAfterFinish = true;
    });
    // Wait a tick so Node finishes reading the empty GET IncomingMessage
    await new Promise((r) => setTimeout(r, 30));
    abortedDuringHandler = webReq.signal.aborted;
    await sendWebResponseToNode(new Response("ok", { status: 200 }), res);
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/ok`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "ok");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(abortedDuringHandler, false, "GET must not abort while response is open");
    assert.equal(abortedAfterFinish, false, "Completed response must not fire abort on close");
  } finally {
    server.close();
  }
});

test("nodeToWebRequest(req, res) fires request.signal abort and ReadableStream.cancel() on SSE client disconnect", async () => {
  let signalAborted = false;
  let cancelCalled = false;
  let ticks = 0;

  const server = http.createServer(async (req, res) => {
    const webReq = nodeToWebRequest(req, res);
    let timer = null;
    const stop = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };
    webReq.signal.addEventListener(
      "abort",
      () => {
        signalAborted = true;
        stop();
      },
      { once: true }
    );

    const enc = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        const emit = () => {
          ticks += 1;
          try {
            controller.enqueue(enc.encode(`data: ${ticks}\n\n`));
          } catch {
            stop();
          }
        };
        emit();
        timer = setInterval(emit, 40);
      },
      cancel() {
        cancelCalled = true;
        stop();
      },
    });

    await sendWebResponseToNode(
      new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/event-stream; charset=utf-8" },
      }),
      res
    );
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    await new Promise((resolve, reject) => {
      let buf = "";
      const req = http.get(`http://127.0.0.1:${port}/sse`, (res) => {
        res.on("data", (chunk) => {
          buf += chunk.toString("utf8");
          if (buf.includes("data: 2")) {
            req.destroy();
            res.destroy();
            resolve();
          }
        });
        res.on("error", () => {});
      });
      req.on("error", () => {});
      setTimeout(() => reject(new Error("SSE unit test timeout")), 3000);
    });

    await new Promise((r) => setTimeout(r, 150));
    assert.equal(signalAborted, true, "request.signal must abort on client disconnect");
    assert.equal(cancelCalled, true, "ReadableStream.cancel() must run on client disconnect");
    const frozenTicks = ticks;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(ticks, frozenTicks, "No background ticks may fire after disconnect");
  } finally {
    server.close();
  }
});
```

---

## 5. GitHub Actions Integration Checklist

1. **Unit job (fast, runs on every PR across Node 20/22/24):**
   ```yaml
   - name: Run HTTP adapter abort-signal unit test
     run: node --test tests/unit/http-adapter-abort-signal.test.mjs
   ```
2. **Production E2E job (runs after `dinou build` with `NODE_ENV=production`):**
   ```yaml
   - name: Run Check #104 E2E (Deployment Skew, Fuzzing & SSE Abort)
     run: npx playwright test tests/e2e/skew-fuzz-sse.spec.ts
   ```
3. **Key Regression Signals Guaranteed:**
   - Any future regression removing `try/catch` around `.formData()` or `decodeServerFunctionArgs()` in `dinou/core/handler.js` immediately fails `corrupt-multipart` / `invalid-codec-bigint` / progressive form POST with `HTTP 500` instead of `400`.
   - Any future regression dropping `res` from `nodeToWebRequest(req, res)` or attaching `abort` blindly to `req.on("close")` immediately fails either the unit test (`GET` false-positive abort) or the SSE disconnect assertions (`signalAborted === false` / leaked ticks).
