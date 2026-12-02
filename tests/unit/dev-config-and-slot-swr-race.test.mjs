import test from "node:test";
import assert from "node:assert/strict";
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
