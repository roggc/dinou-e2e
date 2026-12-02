import http from "node:http";
import { expect, test, type APIRequestContext } from "@playwright/test";

const isCloudflare =
  (process.env.TEST_CMD || "").includes("cloudflare") ||
  (process.env.TEST_CMD || "").includes("wrangler");
const isDeno = (process.env.TEST_CMD || "").includes("deno");
const isProd =
  (process.env.TEST_CMD || "npm run build:esbuild && npm run start:esbuild").includes("start") ||
  isCloudflare ||
  isDeno;

const hasStackLeak = (body: string) =>
  /\bat\s+\S+\s*\(|node_modules[/\\]|\.mjs:\d+|\.tsx:\d+/i.test(body || "");

async function pollUntilReady(request: APIRequestContext, maxRetries = 600) {
  const port = process.env.PORT || 3000;
  for (let i = 0; i < maxRetries; i++) {
    try {
      const response = await request.get(`http://localhost:${port}/__DINOU_STATUS_PLAYWRIGHT__`);
      const json = await response.json();
      if (json.isReady === true) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("Timeout waiting for server /__DINOU_STATUS_PLAYWRIGHT__ ready");
}

test.describe.serial("Check #104 — Deployment Skew, Malformed Fuzzing & SSE Abort Hygiene (/e2e-104/skew-fuzz)", () => {
  test.beforeAll(async ({ request }) => {
    if (!isProd || Boolean(process.env.IS_STATIC_EXPORT)) return;
    await pollUntilReady(request);
  });

  test.beforeEach(async () => {
    test.skip(
      !isProd || Boolean(process.env.IS_STATIC_EXPORT),
      "Check #104 requires production server mode (manifest skew enforcement, error redaction & SSE abort)"
    );
  });

  test("stale action IDs, malformed JSON/multipart/binary/empty fuzzing, keep-alive health & SSE abort cleanup", async ({
    browser,
    baseURL,
  }) => {
    const base = baseURL || "http://localhost:3000";
    const ctx = await browser.newContext({ baseURL: base });
    try {
      const page = await ctx.newPage();
      const pageErrors: string[] = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));

      await page.goto("/e2e-104/skew-fuzz", { waitUntil: "networkidle" });
      await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 20000 });
      await page.waitForFunction(() => Boolean((window as any).__E2E_104__), { timeout: 15000 });
      await page.evaluate(() => (window as any).__E2E_104__.resetState());

      // 1. Capture valid Server Function POST wire headers & verify baseline 0 -> 1
      const [capturedReq] = await Promise.all([
        page.waitForRequest(
          (req) => req.method() === "POST" && req.url().includes("/____server_function____")
        ),
        page.click("#btn-z104-ping"),
      ]);
      const capturedAction = {
        url: capturedReq.url(),
        headers: await capturedReq.allHeaders(),
      };
      await expect(page.locator("#z104-ping-count")).toHaveText("1", { timeout: 15000 });

      const baseActionHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(capturedAction.headers)) {
        const lk = k.toLowerCase();
        if (
          lk.startsWith(":") ||
          ["content-length", "host", "connection", "content-type", "accept-encoding"].includes(lk)
        ) {
          continue;
        }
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
        const res = await fetch(capturedAction.url, {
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
      await expect(page.locator("#z104-ping-count")).toHaveText("2", { timeout: 15000 });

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
        const res = await fetch(capturedAction.url, {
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
      await expect(page.locator("#z104-ping-count")).toHaveText("3", { timeout: 15000 });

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
            reject(
              new Error(`SSE timed out waiting for tick:2 (received=${received.slice(0, 120)})`)
            );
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
                  try {
                    const sock = req.socket as any;
                    if (sock && typeof sock.resetAndDestroy === "function") {
                      sock.resetAndDestroy();
                    }
                  } catch {}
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

      if (isCloudflare) {
        // Wrangler dev puts an internal ProxyWorker Durable Object (hardcoded
        // compatibilityDate: "2023-12-18", without `enable_request_signal`) in front of
        // the user Worker via loopback `fetch()`. Dinou returns the plugin's raw
        // `new Response(stream)` untouched, but on Linux `workerd` does not propagate
        // abrupt TCP close across that two-hop local dev proxy for tiny SSE payloads.
        // Verify live SSE production + post-disconnect Worker health, and whenever the
        // local proxy DOES propagate abort/cancel (e.g. Windows IOCP), assert zero leaks.
        await page.waitForTimeout(500);
        const cfState1 = await page.evaluate(() => (window as any).__E2E_104__.getState());
        expect(cfState1.z104SseTicksProduced).toBeGreaterThanOrEqual(2);
        if (cfState1.z104SseSignalAborted || cfState1.z104SseCancelCalled) {
          expect(cfState1.z104SseTicksProduced).toBeLessThan(20);
          await page.waitForTimeout(350);
          const cfState2 = await page.evaluate(() => (window as any).__E2E_104__.getState());
          expect(cfState2.z104SseTicksProduced).toBe(cfState1.z104SseTicksProduced);
        }
        // Confirm Worker remains healthy & responsive after abrupt client SSE disconnect (3 -> 4)
        await page.click("#btn-z104-ping");
        await expect(page.locator("#z104-ping-count")).toHaveText("4", { timeout: 15000 });
      } else {
        let sseState1: {
          z104SseSignalAborted: boolean;
          z104SseCancelCalled: boolean;
          z104SseTicksProduced: number;
        } = {
          z104SseSignalAborted: false,
          z104SseCancelCalled: false,
          z104SseTicksProduced: 0,
        };
        await expect
          .poll(
            async () => {
              sseState1 = await page.evaluate(() => (window as any).__E2E_104__.getState());
              return Boolean(sseState1.z104SseSignalAborted && sseState1.z104SseCancelCalled);
            },
            {
              timeout: 1500,
              intervals: [100, 150, 200],
            }
          )
          .toBe(true);
        expect(sseState1.z104SseTicksProduced).toBeGreaterThanOrEqual(2);
        expect(sseState1.z104SseTicksProduced).toBeLessThan(15);

        await page.waitForTimeout(350);
        const sseState2 = await page.evaluate(() => (window as any).__E2E_104__.getState());
        expect(sseState2.z104SseTicksProduced).toBe(sseState1.z104SseTicksProduced);
      }

      await page.evaluate(() => (window as any).__E2E_104__.resetState());
      expect(pageErrors).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});
