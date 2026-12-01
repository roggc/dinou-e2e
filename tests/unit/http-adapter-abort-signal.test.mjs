// tests/unit/http-adapter-abort-signal.test.mjs
// Fast Node.js unit regression guard for Dinou 10.0.10 Check #104:
// Verifies nodeToWebRequest(req, res) & sendWebResponseToNode() contract across Node 18-24:
// 1. Normal GET completion does NOT prematurely fire request.signal abort (neither during handler nor on res "close" after finish).
// 2. Premature SSE client disconnect fires BOTH request.signal "abort" AND ReadableStream.cancel() with zero leaked background ticks.
// 3. Disconnecting while an async handler is still resolving fires request.signal "abort" immediately.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

function resolveDinouCoreUrl(fileName) {
  const root = process.cwd();
  const candidates = [
    path.resolve(root, "dinou/core", fileName),
    path.resolve(root, "node_modules/dinou/dinou/core", fileName),
    path.resolve(root, "node_modules/dinou/core", fileName),
  ];
  const found = candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
  return pathToFileURL(found).href;
}

const { nodeToWebRequest, sendWebResponseToNode } = await import(
  resolveDinouCoreUrl("http-adapter.js")
);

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

test("nodeToWebRequest(req, res) aborts request.signal if client disconnects while handler is still in flight", async () => {
  let abortedInFlight = false;
  let releaseHandler;
  const handlerReached = new Promise((r) => {
    releaseHandler = r;
  });

  const server = http.createServer(async (req, res) => {
    const webReq = nodeToWebRequest(req, res);
    webReq.signal.addEventListener(
      "abort",
      () => {
        abortedInFlight = true;
      },
      { once: true }
    );
    releaseHandler();
    await new Promise((r) => setTimeout(r, 200));
    if (!res.writableEnded && !res.destroyed) {
      await sendWebResponseToNode(new Response("late", { status: 200 }), res);
    }
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    const req = http.get(`http://127.0.0.1:${port}/slow`);
    req.on("error", () => {});
    await handlerReached;
    req.destroy();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(abortedInFlight, true, "In-flight handler MUST receive request.signal abort when client disconnects");
  } finally {
    server.close();
  }
});
