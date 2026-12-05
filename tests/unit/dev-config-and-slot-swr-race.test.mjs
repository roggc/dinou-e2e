import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function resolveDinouFile(relPath) {
  const candidates = [
    path.resolve(REPO_ROOT, "dinou", relPath),
    path.resolve(REPO_ROOT, "node_modules/dinou/dinou", relPath),
    path.resolve(REPO_ROOT, "node_modules/dinou", relPath),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(`Could not locate dinou/${relPath} in ejected or node_modules paths`);
}

function makeTempWorkspace(prefix) {
  const base = path.join(REPO_ROOT, ".dinou");
  try {
    fs.mkdirSync(base, { recursive: true });
    return fs.mkdtempSync(path.join(base, prefix));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }
}

test("load-dinou-config.js: concurrent dev loads avoid temp-file races and clean up temp bundles", async () => {
  const loadCfgPath = resolveDinouFile("core/load-dinou-config.js");
  const mod1 = await import(pathToFileURL(loadCfgPath).href);
  const mod2 = await import(`${pathToFileURL(loadCfgPath).href}?instance=concurrent`);

  const tmpDir = makeTempWorkspace("tmp-dev-cfg-concurrent-");
  const prevDev = process.env.DINOU_DEV;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevGlobalDev = globalThis.__DINOU_DEV__;
  const prevAotCfg = globalThis.__DINOU_AOT_CONFIG__;
  const prevCfg = globalThis.__DINOU_CONFIG__;

  try {
    process.env.DINOU_DEV = "true";
    process.env.NODE_ENV = "development";
    globalThis.__DINOU_DEV__ = true;
    delete globalThis.__DINOU_AOT_CONFIG__;
    delete globalThis.__DINOU_CONFIG__;

    const cfgPath = path.join(tmpDir, "dinou.config.mjs");
    fs.writeFileSync(
      cfgPath,
      `export default { plugins: [{ name: "concurrent-v1", onRequest() {} }] };\n`,
      "utf8"
    );

    // Interleave concurrent loads across two separate ESM module instances
    // (simulating dinou/node/dev.js + bundled rsc-engine.mjs)
    const results = await Promise.all([
      mod1.getDinouConfig(tmpDir),
      mod2.getDinouConfig(tmpDir),
      mod1.getDinouConfig(tmpDir),
      mod2.getDinouConfig(tmpDir),
      (async () => {
        mod1.clearDinouConfigCache(tmpDir);
        return mod2.getDinouConfig(tmpDir);
      })(),
      mod1.getDinouConfig(tmpDir),
    ]);

    for (const cfg of results) {
      assert.ok(Array.isArray(cfg?.plugins), "expected plugins array");
      assert.equal(cfg.plugins.length, 1);
      assert.equal(cfg.plugins[0].name, "concurrent-v1");
    }

    const dotDinou = path.join(tmpDir, ".dinou");
    if (fs.existsSync(dotDinou)) {
      const leftover = fs
        .readdirSync(dotDinou)
        .filter((f) => f.startsWith("dinou.config.bundled."));
      assert.deepEqual(leftover, [], "expected temp bundled config files to be cleaned up");
    }
  } finally {
    mod1.clearDinouConfigCache(tmpDir);
    if (prevDev === undefined) delete process.env.DINOU_DEV;
    else process.env.DINOU_DEV = prevDev;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevGlobalDev === undefined) delete globalThis.__DINOU_DEV__;
    else globalThis.__DINOU_DEV__ = prevGlobalDev;
    if (prevAotCfg !== undefined) globalThis.__DINOU_AOT_CONFIG__ = prevAotCfg;
    if (prevCfg !== undefined) globalThis.__DINOU_CONFIG__ = prevCfg;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("load-dinou-config.js: transient broken/empty config never poisons devConfigCacheByCwd", async () => {
  const loadCfgPath = resolveDinouFile("core/load-dinou-config.js");
  const mod = await import(pathToFileURL(loadCfgPath).href);

  const tmpDir = makeTempWorkspace("tmp-dev-cfg-poison-");
  const prevDev = process.env.DINOU_DEV;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevGlobalDev = globalThis.__DINOU_DEV__;
  const prevAotCfg = globalThis.__DINOU_AOT_CONFIG__;
  const prevCfg = globalThis.__DINOU_CONFIG__;

  try {
    process.env.DINOU_DEV = "true";
    process.env.NODE_ENV = "development";
    globalThis.__DINOU_DEV__ = true;
    delete globalThis.__DINOU_AOT_CONFIG__;
    delete globalThis.__DINOU_CONFIG__;

    const cfgPath = path.join(tmpDir, "dinou.config.mjs");

    // 1. Write invalid syntax and pin mtime
    const fixedTime = new Date(Date.now() - 5000);
    fs.writeFileSync(cfgPath, `export default { plugins: [ BROKEN_SYNTAX`, "utf8");
    fs.utimesSync(cfgPath, fixedTime, fixedTime);

    const origErr = console.error;
    console.error = () => {};
    let brokenCfg;
    try {
      brokenCfg = await mod.getDinouConfig(tmpDir);
    } finally {
      console.error = origErr;
    }
    assert.deepEqual(brokenCfg.plugins, []);

    // 2. Restore valid config with the EXACT SAME mtimeMs — must NOT hit poisoned cache!
    fs.writeFileSync(
      cfgPath,
      `export default { plugins: [{ name: "recovered-plugin", onRequest() {} }] };\n`,
      "utf8"
    );
    fs.utimesSync(cfgPath, fixedTime, fixedTime);

    const recovered = await mod.getDinouConfig(tmpDir);
    assert.equal(recovered.plugins.length, 1);
    assert.equal(recovered.plugins[0].name, "recovered-plugin");

    // 3. Mid-write 0-byte file must also never poison the cache
    mod.clearDinouConfigCache(tmpDir);
    fs.writeFileSync(cfgPath, "", "utf8");
    fs.utimesSync(cfgPath, fixedTime, fixedTime);
    await mod.getDinouConfig(tmpDir);

    fs.writeFileSync(
      cfgPath,
      `export default { plugins: [{ name: "after-empty-write", onRequest() {} }] };\n`,
      "utf8"
    );
    fs.utimesSync(cfgPath, fixedTime, fixedTime);

    const afterEmpty = await mod.getDinouConfig(tmpDir);
    assert.equal(afterEmpty.plugins.length, 1);
    assert.equal(afterEmpty.plugins[0].name, "after-empty-write");
  } finally {
    mod.clearDinouConfigCache(tmpDir);
    if (prevDev === undefined) delete process.env.DINOU_DEV;
    else process.env.DINOU_DEV = prevDev;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevGlobalDev === undefined) delete globalThis.__DINOU_DEV__;
    else globalThis.__DINOU_DEV__ = prevGlobalDev;
    if (prevAotCfg !== undefined) globalThis.__DINOU_AOT_CONFIG__ = prevAotCfg;
    if (prevCfg !== undefined) globalThis.__DINOU_CONFIG__ = prevCfg;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("load-dinou-config.js: clearDinouConfigCache propagates across separate module instances (dev.js vs rsc-engine)", async () => {
  const loadCfgPath = resolveDinouFile("core/load-dinou-config.js");
  const devInstance = await import(pathToFileURL(loadCfgPath).href);
  const rscInstance = await import(`${pathToFileURL(loadCfgPath).href}?instance=rsc-engine`);

  const tmpDir = makeTempWorkspace("tmp-dev-cfg-cross-");
  const prevDev = process.env.DINOU_DEV;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevGlobalDev = globalThis.__DINOU_DEV__;
  const prevAotCfg = globalThis.__DINOU_AOT_CONFIG__;
  const prevCfg = globalThis.__DINOU_CONFIG__;

  try {
    process.env.DINOU_DEV = "true";
    process.env.NODE_ENV = "development";
    globalThis.__DINOU_DEV__ = true;
    delete globalThis.__DINOU_AOT_CONFIG__;
    delete globalThis.__DINOU_CONFIG__;

    const cfgPath = path.join(tmpDir, "dinou.config.mjs");
    const fixedTime = new Date(Date.now() - 10000);
    // Same byte length for v1 and v2 + pinned identical mtimeMs
    fs.writeFileSync(
      cfgPath,
      `export default { plugins: [{ name: "plugin-v1", onRequest() {} }] };\n`,
      "utf8"
    );
    fs.utimesSync(cfgPath, fixedTime, fixedTime);

    const cfg1 = await rscInstance.getDinouConfig(tmpDir);
    assert.equal(cfg1.plugins[0].name, "plugin-v1");

    // Overwrite with identical byte length & mtimeMs, then clear cache ONLY from devInstance
    fs.writeFileSync(
      cfgPath,
      `export default { plugins: [{ name: "plugin-v2", onRequest() {} }] };\n`,
      "utf8"
    );
    fs.utimesSync(cfgPath, fixedTime, fixedTime);
    devInstance.clearDinouConfigCache(tmpDir);

    const cfg2 = await rscInstance.getDinouConfig(tmpDir);
    assert.equal(
      cfg2.plugins[0].name,
      "plugin-v2",
      "rscInstance must observe clearDinouConfigCache() called by devInstance"
    );
  } finally {
    devInstance.clearDinouConfigCache(tmpDir);
    if (prevDev === undefined) delete process.env.DINOU_DEV;
    else process.env.DINOU_DEV = prevDev;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevGlobalDev === undefined) delete globalThis.__DINOU_DEV__;
    else globalThis.__DINOU_DEV__ = prevGlobalDev;
    if (prevAotCfg !== undefined) globalThis.__DINOU_AOT_CONFIG__ = prevAotCfg;
    if (prevCfg !== undefined) globalThis.__DINOU_CONFIG__ = prevCfg;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("handler.js: simultaneous page + slot TTL expiry triggers single revalidation (never clobbers page._old.rsc)", async () => {
  const handlerPath = resolveDinouFile("core/handler.js");
  const src = fs.readFileSync(handlerPath, "utf8");

  // 1. Direct SSR HTML hit path: slot-only SWR MUST be skipped when page itself is already expired
  assert.match(
    src,
    /if\s*\(\s*!isHeadRequest\s*&&\s*isPageSlotTtlExpired\s*&&\s*!isExpired\s*\)/,
    "Direct SSR HTML hit must guard slot-only background SWR with !isExpired"
  );
  // 2. Full page SWR MUST also skip if a slot-only SWR for the same route is already in flight
  assert.match(
    src,
    /if\s*\(\s*!isHeadRequest\s*&&\s*isExpired\s*&&\s*!regenerating\.has\(reqPath\)\s*&&\s*!regenerating\.has\(pageSlotRevalKey\)\s*\)/,
    "Full page background SWR must not race with an active slot-only SWR on the same route"
  );
  // 3. PPR RSC hit path: slot-only SWR MUST also be skipped when the PPR page itself is expired
  assert.match(
    src,
    /if\s*\(\s*!isPprPageExpired\s*&&\s*pMeta\s*&&\s*Array\.isArray\(pMeta\.slotTags\)/,
    "PPR RSC hit must guard slot-only background SWR with !isPprPageExpired"
  );
});

test("cache-slot.js + cache-revalidate.js: post-slot-refresh host sync bypasses stale in-flight SWR coalescing and preserves slotSnapshotGenTime watermark", async () => {
  const cacheSlotSrc = fs.readFileSync(resolveDinouFile("core/cache-slot.js"), "utf8");
  const cacheRevalSrc = fs.readFileSync(resolveDinouFile("core/cache-revalidate.js"), "utf8");

  // 1. getSlotJSX host sync must pass forceNewPass: true so a freshly written slot.json
  //    never coalesces onto an already-running background slot SWR that read stale data.
  assert.match(
    cacheSlotSrc,
    /revalidateLayout\([^)]*onlyRefreshSlots:\s*true[\s\S]*?forceNewPass:\s*true/,
    "getSlotJSX must pass forceNewPass: true to revalidateLayout"
  );
  assert.match(
    cacheSlotSrc,
    /revalidatePage\([^)]*onlyRefreshSlots:\s*true[\s\S]*?forceNewPass:\s*true/,
    "getSlotJSX must pass forceNewPass: true to revalidatePage"
  );

  // 2. revalidatePage & revalidateLayout must bypass inflight dedup when forceNewPass is true
  assert.match(
    cacheRevalSrc,
    /const forceNewPass = Boolean\(internalOptions\?\.forceNewPass\);[\s\S]*?const useInflightDedup =\s*!isCloudflareWorkersRuntime\(\)\s*&&\s*!isInsideRevalQueue\s*&&\s*!forceNewPass;/,
    "revalidatePage/revalidateLayout must skip inflight coalescing when forceNewPass is true"
  );

  // 3. pageSlotsGeneratedAt & layoutSlotsGeneratedAt must stamp the pre-HTML-render slot snapshot watermark
  //    (slotSnapshotGenTime / layoutSlotSnapshotGenTime) rather than post-render commitGenTime so a
  //    concurrent slot write during HTML/KV I/O can never be masked on subsequent reload.
  assert.match(
    cacheRevalSrc,
    /slotSnapshotGenTime\s*=\s*nextMonotonicGenTime\(newGenTime\)/,
    "revalidatePage must capture slotSnapshotGenTime immediately after slot reads"
  );
  assert.match(
    cacheRevalSrc,
    /currentMeta\.pageSlotsGeneratedAt\s*=\s*slotSnapshotGenTime\s*>\s*0\s*\?\s*slotSnapshotGenTime\s*:\s*commitGenTime/,
    "revalidatePage must persist slotSnapshotGenTime as pageSlotsGeneratedAt"
  );
  assert.match(
    cacheRevalSrc,
    /currentMeta\.layoutSlotsGeneratedAt\s*=\s*layoutSlotSnapshotGenTime\s*>\s*0\s*\?\s*layoutSlotSnapshotGenTime\s*:\s*commitLayoutGenTime/,
    "revalidateLayout must persist layoutSlotSnapshotGenTime as layoutSlotsGeneratedAt"
  );
});

test("http-adapter.js: nodeToWebRequest keeps Request.signal alive across mid-stream GC and releases it on finish/close", () => {
  const adapterUrl = pathToFileURL(resolveDinouFile("core/http-adapter.js")).href;
  const script = `
    import { EventEmitter } from "node:events";
    import { nodeToWebRequest, sendWebResponseToNode } from ${JSON.stringify(adapterUrl)};

    function makeMockReqRes() {
      const req = new EventEmitter();
      req.method = "GET";
      req.url = "/api/z104-sse";
      req.headers = { host: "localhost:3000" };
      req.aborted = false;
      const res = new EventEmitter();
      res.writableEnded = false;
      res.destroyed = false;
      res.headersSent = false;
      res.statusCode = 200;
      res.req = req;
      res.setHeader = () => {};
      res.getHeader = () => undefined;
      res.write = () => true;
      res.end = () => { res.writableEnded = true; res.emit("finish"); };
      return { req, res };
    }

    // Case 1: Mid-stream GC after webReq leaves scope must NOT drop request.signal abort listener
    const { req: req1, res: res1 } = makeMockReqRes();
    let signalAborted = false;
    let cancelCalled = false;
    let weakReq1;
    let weakSig1;

    await (async () => {
      const webReq = nodeToWebRequest(req1, res1);
      weakReq1 = new WeakRef(webReq);
      weakSig1 = new WeakRef(webReq.signal);
      webReq.signal.addEventListener("abort", () => { signalAborted = true; }, { once: true });
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("data: tick1\\n\\n"));
        },
        cancel() {
          cancelCalled = true;
        },
      });
      const webRes = new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
      await sendWebResponseToNode(webRes, res1);
    })();

    // Force multiple GC cycles while the SSE response is still open
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
      global.gc();
    }

    // Premature client disconnect
    res1.destroyed = true;
    res1.emit("close");
    await new Promise((r) => setTimeout(r, 20));

    // Force GC after close to ensure retainedWebRequest is released (no memory leak)
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
      global.gc();
    }
    const collectedAfterClose = weakReq1.deref() === undefined && weakSig1.deref() === undefined;

    // Case 2: Normal response finish must also release retainedWebRequest for GC
    const { req: req2, res: res2 } = makeMockReqRes();
    let weakReq2;
    let weakSig2;
    (() => {
      const webReq = nodeToWebRequest(req2, res2);
      weakReq2 = new WeakRef(webReq);
      weakSig2 = new WeakRef(webReq.signal);
    })();
    res2.end();
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 10));
      global.gc();
    }
    const collectedAfterFinish = weakReq2.deref() === undefined && weakSig2.deref() === undefined;

    console.log(JSON.stringify({
      signalAborted,
      cancelCalled,
      collectedAfterClose,
      collectedAfterFinish,
    }));
  `;

  const out = execFileSync(process.execPath, ["--expose-gc", "--input-type=module", "-e", script], {
    encoding: "utf8",
    timeout: 15000,
  });
  const result = JSON.parse(out.trim().split(/\r?\n/).pop());
  assert.equal(result.signalAborted, true, "request.signal abort listener must fire even after mid-stream GC");
  assert.equal(result.cancelCalled, true, "ReadableStream.cancel() must fire on premature client disconnect");
  assert.equal(result.collectedAfterClose, true, "Request.signal must be eligible for GC after response close");
  assert.equal(result.collectedAfterFinish, true, "Request.signal must be eligible for GC after normal finish");
});

test("client.jsx + client-webpack.jsx: static initial hydration buffers body inside fetchWithInitialHydrationRetry and retries mid-body stream drops", async () => {
  for (const rel of ["core/client.jsx", "core/client-webpack.jsx"]) {
    const src = fs.readFileSync(resolveDinouFile(rel), "utf8");

    assert.match(
      src,
      /const INITIAL_HYDRATION_RETRY_DELAYS = \[60, 180, 450, 1000, 2000\];/,
      `${rel} must use widened initial hydration retry backoff`
    );
    assert.match(
      src,
      /fetchWithInitialHydrationRetry\(\s*fetchPageOnce,\s*isInitialHydration,\s*shouldBufferStaticInitialPage\s*\)/,
      `${rel} must pass shouldBufferStaticInitialPage to fetchWithInitialHydrationRetry`
    );
    assert.match(
      src,
      /fetchWithInitialHydrationRetry\(\s*fetchLayoutOnce,\s*isInitialHydration,\s*shouldBufferStaticInitialLayout\s*\)/,
      `${rel} must pass shouldBufferStaticInitialLayout to fetchWithInitialHydrationRetry`
    );

    // Extract actual isNavigationAbortError + fetchWithInitialHydrationRetry definitions
    // and execute them behaviorally against mid-body drops, dynamic streams, redirects, and 500s.
    const abortMatch = src.match(
      /const isNavigationAbortError = [\s\S]*?^};/m
    );
    const retryMatch = src.match(
      /const INITIAL_HYDRATION_RETRY_DELAYS = \[[^\]]+\];[\s\S]*?const fetchWithInitialHydrationRetry = [\s\S]*?^};/m
    );
    assert.ok(abortMatch, `${rel}: could not extract isNavigationAbortError`);
    assert.ok(retryMatch, `${rel}: could not extract fetchWithInitialHydrationRetry`);

    const makeHarness = ({ staticExport = false, unloading = false } = {}) => {
      let isUnloading = unloading;
      const fn = new Function(
        "isStaticExportMode",
        "isStaticExportUnloading",
        `${abortMatch[0]}\n${retryMatch[0]}\nreturn { isNavigationAbortError, fetchWithInitialHydrationRetry };`
      );
      const exportsObj = fn(
        () => staticExport,
        () => isUnloading
      );
      return {
        ...exportsObj,
        setUnloading: (v) => {
          isUnloading = Boolean(v);
        },
      };
    };

    // 1. Mid-body stream drop (attempt 1) + header drop (attempt 2) -> recovers cleanly on attempt 3
    //    and preserves Dinou cache headers while stripping stale content-encoding/content-length.
    {
      const { fetchWithInitialHydrationRetry } = makeHarness();
      let calls = 0;
      const res = await fetchWithInitialHydrationRetry(
        async () => {
          calls += 1;
          if (calls === 1) {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              headers: new Headers({ "content-type": "text/x-component" }),
              arrayBuffer: async () => {
                throw new TypeError("Error in input stream");
              },
            };
          }
          if (calls === 2) {
            throw new TypeError("Load failed");
          }
          return new Response('0:["$","div",null,"ok"]\n', {
            status: 200,
            headers: {
              "content-type": "text/x-component",
              "x-dinou-cache-mode": "static",
              "x-dinou-revalidate": "3600",
              "content-encoding": "gzip",
              "content-length": "999",
            },
          });
        },
        true,
        true
      );
      assert.equal(calls, 3, `${rel}: should retry mid-body and header drops`);
      assert.equal(res.__dinouBuffered, true, `${rel}: recovered static response must be marked buffered`);
      assert.equal(res.headers.get("x-dinou-cache-mode"), "static");
      assert.equal(res.headers.get("x-dinou-revalidate"), "3600");
      assert.equal(res.headers.get("content-encoding"), null);
      assert.equal(res.headers.get("content-length"), null);
      assert.equal(await res.text(), '0:["$","div",null,"ok"]\n');
    }

    // 2. Dynamic / PPR streaming (shouldBufferStaticBody = false) must NOT call arrayBuffer()
    {
      const { fetchWithInitialHydrationRetry } = makeHarness();
      let arrayBufferCalled = false;
      const rawStreamRes = {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "text/x-component" }),
        arrayBuffer: async () => {
          arrayBufferCalled = true;
          throw new Error("must not buffer streaming response");
        },
      };
      const out = await fetchWithInitialHydrationRetry(async () => rawStreamRes, true, false);
      assert.equal(out, rawStreamRes, `${rel}: streaming response must pass through untouched`);
      assert.equal(arrayBufferCalled, false);
    }

    // 3. x-rsc-redirect and HTTP 500 non-RSC responses must short-circuit without buffering or retrying
    {
      const { fetchWithInitialHydrationRetry } = makeHarness();
      let calls = 0;
      const redirectRes = {
        ok: true,
        status: 200,
        headers: new Headers({ "x-rsc-redirect": "/login" }),
        arrayBuffer: async () => {
          throw new Error("must not buffer redirect");
        },
      };
      const outRedirect = await fetchWithInitialHydrationRetry(
        async () => {
          calls += 1;
          return redirectRes;
        },
        true,
        true
      );
      assert.equal(calls, 1);
      assert.equal(outRedirect, redirectRes);

      let errCalls = 0;
      const err500Res = {
        ok: false,
        status: 500,
        headers: new Headers({ "content-type": "text/plain" }),
        arrayBuffer: async () => {
          throw new Error("must not buffer non-RSC 500");
        },
      };
      const out500 = await fetchWithInitialHydrationRetry(
        async () => {
          errCalls += 1;
          return err500Res;
        },
        true,
        true
      );
      assert.equal(errCalls, 1);
      assert.equal(out500, err500Res);
    }
  }
});
