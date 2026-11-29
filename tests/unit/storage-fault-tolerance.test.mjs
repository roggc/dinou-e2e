// tests/unit/storage-fault-tolerance.test.mjs
// Series Z — Phase 2 — Stage 3 (Check #Z8): Remote Storage Outage, Timeout & Fault-Tolerance Resilience
// Verifies:
// 1. Per-operation bounded `timeoutMs` guards across RedisStorage, CloudflareKVStorage & DenoKVStorage
//    (zero hangs on stalled/blackholed sockets, zero leaked unhandledRejections)
// 2. Zero `_deletedKeys` / InvertedTagIndex poisoning on failed/timed-out `set()` and `delete()`
//    across RedisStorage, CloudflareKVStorage, DenoKVStorage & FileSystemStorage
// 3. Compiled Node AOT integration across Direct SSR (Static & PPR), /____rsc_page____,
//    /____rsc_slot____, <DinouCacheSlot>, background SWR & revalidateTag() under:
//    (a) Hard outage (ECONNREFUSED / 503), (b) Stalled/hung I/O (5000ms vs 150ms timeout),
//    and (c) Intermittent flap -> clean recovery with zero leaked locks
// 4. Strict TypeScript definitions for `timeoutMs` on remote storage adapters in dinou/server.d.ts

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const REPO_ROOT = process.cwd();
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js"))
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");
const CLI_PATH = path.join(DINOU_ROOT, "cli.js");
const TSC_BIN = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const SWC_CACHE_DIR = path.join(REPO_ROOT, ".dinou", ".swc-cache");

function createTempDir(prefix) {
  const base = path.join(REPO_ROOT, ".dinou");
  try {
    fs.mkdirSync(base, { recursive: true });
    return fs.mkdtempSync(path.join(base, prefix));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }
}

function removeDirSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {}
}

function sleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (typeof t.unref === "function") t.unref();
  });
}

// Deterministic fault-injecting mock Redis client
function createFaultyRedisClient() {
  const store = new Map();
  let mode = "ok"; // "ok" | "fail" | "hang"
  let hangMs = 5000;
  let callCount = 0;

  const guard = async (op) => {
    callCount++;
    if (mode === "fail") {
      const err = new Error(`ECONNREFUSED redis ${op}`);
      err.code = "ECONNREFUSED";
      throw err;
    }
    if (mode === "hang") {
      await sleep(hangMs);
      throw new Error(`Late hang rejection after ${hangMs}ms (${op})`);
    }
  };

  return {
    store,
    setMode(nextMode, nextHangMs = 5000) {
      mode = nextMode;
      hangMs = nextHangMs;
    },
    getCallCount: () => callCount,
    async get(k) {
      await guard("get");
      return store.has(k) ? store.get(k) : null;
    },
    async set(k, v) {
      await guard("set");
      store.set(k, v);
      return "OK";
    },
    async del(k) {
      await guard("del");
      return store.delete(k) ? 1 : 0;
    },
    async exists(k) {
      await guard("exists");
      return store.has(k) ? 1 : 0;
    },
    async keys(pattern) {
      await guard("keys");
      const prefix = String(pattern || "*").replace(/\*$/, "");
      return Array.from(store.keys()).filter((k) => k.startsWith(prefix));
    },
  };
}

// Deterministic fault-injecting mock Cloudflare KV namespace
function createFaultyCloudflareKv() {
  const store = new Map(); // key -> { value, metadata }
  let mode = "ok";
  let hangMs = 5000;

  const guard = async (op) => {
    if (mode === "fail") {
      const err = new Error(`503 Service Unavailable KV ${op}`);
      err.status = 503;
      throw err;
    }
    if (mode === "hang") {
      await sleep(hangMs);
      throw new Error(`Late KV hang rejection (${op})`);
    }
  };

  return {
    store,
    setMode(nextMode, nextHangMs = 5000) {
      mode = nextMode;
      hangMs = nextHangMs;
    },
    async get(k) {
      await guard("get");
      return store.has(k) ? store.get(k).value : null;
    },
    async getWithMetadata(k) {
      await guard("getWithMetadata");
      if (!store.has(k)) return { value: null, metadata: null };
      const entry = store.get(k);
      return { value: entry.value, metadata: entry.metadata || null };
    },
    async put(k, v, opts) {
      await guard("put");
      store.set(k, { value: v, metadata: opts?.metadata || null });
    },
    async delete(k) {
      await guard("delete");
      store.delete(k);
    },
    async list(opts = {}) {
      await guard("list");
      const prefix = opts?.prefix || "";
      const keys = [];
      for (const [name, entry] of store.entries()) {
        if (!prefix || name.startsWith(prefix)) {
          keys.push({ name, metadata: entry.metadata || undefined });
        }
      }
      return { keys, list_complete: true };
    },
  };
}

// Deterministic fault-injecting mock Deno KV instance
function createFaultyDenoKv() {
  const store = new Map(); // JSON(keyArray) -> { key, value }
  let mode = "ok";
  let hangMs = 5000;

  const guard = async (op) => {
    if (mode === "fail") {
      const err = new Error(`Deno KV unavailable (${op})`);
      err.code = "ECONNRESET";
      throw err;
    }
    if (mode === "hang") {
      await sleep(hangMs);
      throw new Error(`Late Deno KV hang rejection (${op})`);
    }
  };

  return {
    store,
    setMode(nextMode, nextHangMs = 5000) {
      mode = nextMode;
      hangMs = nextHangMs;
    },
    async get(keyArr) {
      await guard("get");
      const k = JSON.stringify(keyArr);
      return store.has(k) ? { key: keyArr, value: store.get(k).value } : { key: keyArr, value: null };
    },
    async set(keyArr, value) {
      await guard("set");
      store.set(JSON.stringify(keyArr), { key: keyArr, value });
      return { ok: true };
    },
    async delete(keyArr) {
      await guard("delete");
      store.delete(JSON.stringify(keyArr));
    },
    atomic() {
      const ops = [];
      return {
        set(keyArr, value) {
          ops.push({ type: "set", keyArr, value });
          return this;
        },
        delete(keyArr) {
          ops.push({ type: "delete", keyArr });
          return this;
        },
        async commit() {
          await guard("atomic.commit");
          for (const op of ops) {
            if (op.type === "set") {
              store.set(JSON.stringify(op.keyArr), { key: op.keyArr, value: op.value });
            } else {
              store.delete(JSON.stringify(op.keyArr));
            }
          }
          return { ok: true };
        },
      };
    },
    list({ prefix }) {
      const prefixJson = JSON.stringify(prefix || []).slice(0, -1);
      return {
        async *[Symbol.asyncIterator]() {
          await guard("list");
          for (const [k, entry] of store.entries()) {
            if (!prefix || k.startsWith(prefixJson)) {
              yield entry;
            }
          }
        },
      };
    },
  };
}

function writeDinouShim(tmpApp) {
  const dinouShimDir = path.join(tmpApp, "node_modules", "dinou");
  fs.mkdirSync(dinouShimDir, { recursive: true });
  const relTo = (relPath) => {
    const rel = path
      .relative(dinouShimDir, path.join(DINOU_ROOT, relPath))
      .replace(/\\/g, "/");
    return rel.startsWith(".") ? rel : "./" + rel;
  };
  fs.writeFileSync(
    path.join(dinouShimDir, "package.json"),
    JSON.stringify(
      {
        name: "dinou",
        version: "10.0.8",
        type: "module",
        exports: {
          ".": "./index.js",
          "./server": "./server.js",
          "./config": "./config.js",
        },
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(dinouShimDir, "index.js"),
    `export * from ${JSON.stringify(relTo("index.js"))};\nexport { default } from ${JSON.stringify(relTo("index.js"))};\n`
  );
  fs.writeFileSync(
    path.join(dinouShimDir, "server.js"),
    `export * from ${JSON.stringify(relTo("server.js"))};\n`
  );
  fs.writeFileSync(
    path.join(dinouShimDir, "config.js"),
    `export * from ${JSON.stringify(relTo("core/config.js"))};\nexport { default } from ${JSON.stringify(relTo("core/config.js"))};\n`
  );
}

test("1. [#Z8] Remote adapters enforce bounded timeoutMs on stalled/hung I/O with zero unhandled rejections", async () => {
  const {
    RedisStorage,
    CloudflareKVStorage,
    DenoKVStorage,
  } = await import(pathToFileURL(path.join(DINOU_ROOT, "core/storage-adapter.js")).href);

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  try {
    const TIMEOUT_MS = 120;
    const HANG_MS = 3500;
    const MAX_ALLOWED_MS = 1000;

    const redisClient = createFaultyRedisClient();
    redisClient.setMode("hang", HANG_MS);
    const redisStorage = new RedisStorage(redisClient, {
      prefix: "z8:timeout:",
      hydrateFromDisk: false,
      timeoutMs: TIMEOUT_MS,
    });

    const cfKv = createFaultyCloudflareKv();
    cfKv.setMode("hang", HANG_MS);
    const cfStorage = new CloudflareKVStorage(cfKv, {
      hydrateFromDisk: false,
      timeoutMs: TIMEOUT_MS,
    });

    const denoKv = createFaultyDenoKv();
    denoKv.setMode("hang", HANG_MS);
    const denoStorage = new DenoKVStorage(denoKv, {
      hydrateFromDisk: false,
      timeoutMs: TIMEOUT_MS,
    });

    const adapters = [
      { name: "RedisStorage", storage: redisStorage },
      { name: "CloudflareKVStorage", storage: cfStorage },
      { name: "DenoKVStorage", storage: denoStorage },
    ];

    for (const { name, storage } of adapters) {
      assert.equal(storage.timeoutMs, TIMEOUT_MS, `[${name}] Expected storage.timeoutMs === ${TIMEOUT_MS}`);

      // get() must reject with timeout well within MAX_ALLOWED_MS (not hang 3500ms!)
      const t0 = Date.now();
      await assert.rejects(
        () => storage.get("page/index.html"),
        (err) => err?.code === "DINOU_STORAGE_TIMEOUT" || /timed out/i.test(String(err?.message)),
        `[${name}] get() must time out cleanly on hung socket`
      );
      assert.ok(Date.now() - t0 < MAX_ALLOWED_MS, `[${name}] get() took ${Date.now() - t0}ms`);

      // set() must time out cleanly
      const t1 = Date.now();
      await assert.rejects(
        () => storage.set("page/index.html", "<html>hi</html>", { generatedAt: Date.now() }),
        (err) => err?.code === "DINOU_STORAGE_TIMEOUT" || /timed out/i.test(String(err?.message)),
        `[${name}] set() must time out cleanly on hung socket`
      );
      assert.ok(Date.now() - t1 < MAX_ALLOWED_MS, `[${name}] set() took ${Date.now() - t1}ms`);

      // has() must time out cleanly
      const t2 = Date.now();
      await assert.rejects(
        () => storage.has("page/index.html"),
        (err) => err?.code === "DINOU_STORAGE_TIMEOUT" || /timed out/i.test(String(err?.message)),
        `[${name}] has() must time out cleanly on hung socket`
      );
      assert.ok(Date.now() - t2 < MAX_ALLOWED_MS, `[${name}] has() took ${Date.now() - t2}ms`);

      // keys(), isKeyDeleted(), getTagInvalidatedAtAsync(), markTagInvalidatedAsync() must settle within budget!
      const t3 = Date.now();
      const listedKeys = await storage.keys();
      assert.deepEqual(listedKeys, []);
      assert.equal(await storage.isKeyDeleted("page/index.html"), false);
      assert.equal(await storage.getTagInvalidatedAtAsync("tag-a"), 0);
      await storage.markTagInvalidatedAsync("tag-a");
      assert.ok(Date.now() - t3 < MAX_ALLOWED_MS * 2, `[${name}] aux ops took ${Date.now() - t3}ms`);

      if (typeof storage.getSlotMetadata === "function") {
        const t4 = Date.now();
        await assert.rejects(
          () => storage.getSlotMetadata("slot-1"),
          (err) => err?.code === "DINOU_STORAGE_TIMEOUT" || /timed out/i.test(String(err?.message))
        );
        assert.ok(Date.now() - t4 < MAX_ALLOWED_MS, `[${name}] getSlotMetadata() took ${Date.now() - t4}ms`);
      }

      if (typeof storage.listKeysWithMetadata === "function") {
        const t5 = Date.now();
        const map = await storage.listKeysWithMetadata();
        assert.equal(map, null);
        assert.ok(Date.now() - t5 < MAX_ALLOWED_MS, `[${name}] listKeysWithMetadata() took ${Date.now() - t5}ms`);
      }
    }

    assert.equal(unhandled.length, 0, `Unexpected unhandled rejections: ${unhandled.map(String).join("; ")}`);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("2. [#Z8] Failed set()/delete() never poison _deletedKeys, _mutationEpoch, or InvertedTagIndex across all 4 adapters", async () => {
  const {
    RedisStorage,
    CloudflareKVStorage,
    DenoKVStorage,
    FileSystemStorage,
  } = await import(pathToFileURL(path.join(DINOU_ROOT, "core/storage-adapter.js")).href);

  const redisClient = createFaultyRedisClient();
  const cfKv = createFaultyCloudflareKv();
  const denoKv = createFaultyDenoKv();

  const remoteCases = [
    {
      name: "RedisStorage",
      client: redisClient,
      storage: new RedisStorage(redisClient, { prefix: "z8:idx:", hydrateFromDisk: false, timeoutMs: 250 }),
    },
    {
      name: "CloudflareKVStorage",
      client: cfKv,
      storage: new CloudflareKVStorage(cfKv, { hydrateFromDisk: false, timeoutMs: 250 }),
    },
    {
      name: "DenoKVStorage",
      client: denoKv,
      storage: new DenoKVStorage(denoKv, { hydrateFromDisk: false, timeoutMs: 250 }),
    },
  ];

  for (const { name, client, storage } of remoteCases) {
    // 1. Healthy write -> healthy delete -> isDeleted === true
    await storage.set("blog/index.html", "<html>v1</html>", { tags: ["blog"], generatedAt: 100 });
    assert.equal(storage.isDeleted("blog/index.html"), false);
    await storage.delete("blog/index.html");
    assert.equal(storage.isDeleted("blog/index.html"), true);

    // 2. Outage during set() MUST NOT clear _deletedKeys or bump _mutationEpoch!
    const epochBeforeFailedSet = storage._mutationEpoch;
    client.setMode("fail");
    await assert.rejects(() => storage.set("blog/index.html", "<html>v2</html>", { tags: ["blog"], generatedAt: 200 }));
    assert.equal(
      storage.isDeleted("blog/index.html"),
      true,
      `[${name}] Failed set() poisoned _deletedKeys (cleared tombstone even though write failed!)`
    );
    assert.equal(
      storage._mutationEpoch,
      epochBeforeFailedSet,
      `[${name}] Failed set() bumped _mutationEpoch even though write failed!`
    );

    // 3. Recover -> write succeeds -> now _deletedKeys is cleared cleanly
    client.setMode("ok");
    await storage.set("blog/index.html", "<html>v2</html>", { tags: ["blog"], generatedAt: 200 });
    assert.equal(storage.isDeleted("blog/index.html"), false);
    const readBack = await storage.get("blog/index.html");
    assert.equal(readBack?.content, "<html>v2</html>");

    // 4. Outage during delete() MUST NOT poison _deletedKeys as deleted!
    const epochBeforeFailedDel = storage._mutationEpoch;
    client.setMode("fail");
    await assert.rejects(() => storage.delete("blog/index.html"));
    assert.equal(
      storage.isDeleted("blog/index.html"),
      false,
      `[${name}] Failed delete() poisoned _deletedKeys even though remote delete failed!`
    );
    assert.equal(
      storage._mutationEpoch,
      epochBeforeFailedDel,
      `[${name}] Failed delete() bumped _mutationEpoch even though remote delete failed!`
    );

    // 5. Recover -> artifact is still readable & clean delete now works
    client.setMode("ok");
    const stillThere = await storage.get("blog/index.html");
    assert.equal(stillThere?.content, "<html>v2</html>");
    await storage.delete("blog/index.html");
    assert.equal(storage.isDeleted("blog/index.html"), true);
    assert.equal(await storage.get("blog/index.html"), null);
  }

  // 6. FileSystemStorage failure safety (write into path blocked by file where directory expected -> ENOTDIR/EEXIST)
  const fsTmp = createTempDir("tmp-z8-fs-");
  try {
    const fsStorage = new FileSystemStorage(fsTmp);
    // Warm tag index
    await fsStorage.set("good/index.html", "<html>good</html>", { tags: ["good-tag"], generatedAt: 100 });
    assert.ok(fsStorage.findTargetsByTag("good-tag").pagePaths.has("/good"));

    // Create a regular file named "blocked" so writing "blocked/sub/index.html" throws ENOTDIR/EEXIST!
    fs.writeFileSync(path.join(fsTmp, "blocked"), "not-a-directory", "utf8");
    fsStorage._markDeleted("blocked/sub/index.html");
    const epochBeforeFsFail = fsStorage._mutationEpoch;
    await assert.rejects(() =>
      fsStorage.set("blocked/sub/index.html", "<html>fail</html>", { tags: ["bad-tag"], generatedAt: 200 })
    );
    assert.equal(
      fsStorage.isDeleted("blocked/sub/index.html"),
      true,
      "[FileSystemStorage] Failed set() must not clear _deletedKeys"
    );
    assert.equal(
      fsStorage._mutationEpoch,
      epochBeforeFsFail,
      "[FileSystemStorage] Failed set() must not bump _mutationEpoch"
    );
    assert.equal(
      fsStorage.findTargetsByTag("bad-tag").pagePaths.size,
      0,
      "[FileSystemStorage] Failed set() must not poison InvertedTagIndex"
    );
    assert.ok(
      fsStorage.findTargetsByTag("good-tag").pagePaths.has("/good"),
      "[FileSystemStorage] Existing InvertedTagIndex entries must remain intact"
    );
  } finally {
    removeDirSafe(fsTmp);
  }
});

test("3. [#Z8] Compiled Node AOT integration: Direct SSR (Static & PPR), RSC, <DinouCacheSlot>, SWR & revalidateTag under Hard Outage, Stalled I/O & Recovery", async () => {
  const tmpApp = createTempDir("tmp-z8-aot-");
  try {
    fs.mkdirSync(path.join(tmpApp, "src/static-page"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/ppr-slot"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/swr-page"), { recursive: true });
    writeDinouShim(tmpApp);

    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "z8-fault-app", type: "module" }, null, 2)
    );
    fs.writeFileSync(
      path.join(tmpApp, "dinou.config.mjs"),
      `export default { plugins: [] };\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/state.ts"),
      `export function getState() {
  const g = globalThis as any;
  if (!g.__Z8_STATE__) {
    g.__Z8_STATE__ = { staticSeq: 1, pprShellSeq: 1, pprHoleSeq: 1, slotSeq: 1, swrSeq: 1 };
  }
  return g.__Z8_STATE__;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/layout.tsx"),
      `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><title>Z8 Fault Tolerance</title></head>
      <body>{children}</body>
    </html>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `export default function HomePage() { return <main>Z8 Home</main>; }\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/static-page/page.tsx"),
      `import { getState } from "../state";
export default function StaticPage() {
  const s = getState().staticSeq;
  return <main data-static-seq={String(s)}>{\`StaticSeq:\${s}\`}</main>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/static-page/page_functions.ts"),
      `export const revalidate = 3600;
export function getCacheTags() { return ["z8-static-tag"]; }
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/ppr-slot/page.tsx"),
      `import { Suspense } from "react";
import { DinouCacheSlot } from "dinou/server";
import { getState } from "../state";

async function DynamicHole() {
  await new Promise((r) => setTimeout(r, 15));
  const h = getState().pprHoleSeq;
  return <span data-hole-seq={String(h)}>{\`HoleSeq:\${h}\`}</span>;
}

export default function PprSlotPage() {
  const sh = getState().pprShellSeq;
  return (
    <main data-ppr-shell={String(sh)}>
      <span id="shell">{\`ShellSeq:\${sh}\`}</span>
      <DinouCacheSlot id="z8-slot" revalidate={3600} tags={["z8-slot-tag"]}>
        {async () => {
          const sl = getState().slotSeq;
          return <span data-slot-seq={String(sl)}>{\`SlotSeq:\${sl}\`}</span>;
        }}
      </DinouCacheSlot>
      <Suspense fallback={<span>loading-hole</span>}>
        <DynamicHole />
      </Suspense>
    </main>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/ppr-slot/page_functions.ts"),
      `export const ppr = true;
export const revalidate = 3600;
export function getCacheTags() { return ["z8-ppr-tag"]; }
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/swr-page/page.tsx"),
      `import { getState } from "../state";
export default function SwrPage() {
  const sw = getState().swrSeq;
  return <main data-swr-seq={String(sw)}>{\`SwrSeq:\${sw}\`}</main>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/swr-page/page_functions.ts"),
      `export const revalidate = 1;
export function getCacheTags() { return ["z8-swr-tag"]; }
`
    );

    const buildRes = spawnSync(process.execPath, [CLI_PATH, "build:node:esbuild"], {
      cwd: tmpApp,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "production",
        DINOU_DEV: "",
        NODE_OPTIONS: "",
        SWC_NATIVE_BINDING_CACHE: SWC_CACHE_DIR,
      },
      timeout: 120_000,
    });
    assert.equal(
      buildRes.status,
      0,
      `build:node:esbuild failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
    );

    // Run fault-injection harness against the compiled Dual-Engine in an isolated child process
    const probePath = path.join(tmpApp, "__z8_probe.mjs");
    fs.writeFileSync(
      probePath,
      `import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TMP_APP = ${JSON.stringify(tmpApp)};
const DINOU_ROOT = ${JSON.stringify(DINOU_ROOT)};
const unhandled = [];
process.on("unhandledRejection", (r) => unhandled.push(r));

const { RedisStorage, setStorageAdapter } = await import(
  pathToFileURL(path.join(DINOU_ROOT, "core/storage-adapter.js")).href
);
const rscMod = await import(pathToFileURL(path.join(TMP_APP, ".dinou/node/rsc-engine.mjs")).href);
const ssrMod = await import(pathToFileURL(path.join(TMP_APP, ".dinou/node/ssr-engine.mjs")).href);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sleepUnref = (ms) => new Promise((resolve) => {
  const t = setTimeout(resolve, ms);
  if (typeof t.unref === "function") t.unref();
});

const backingStore = new Map();
let faultMode = "fail"; // "ok" | "fail" | "hang"
const HANG_MS = 4000;
const guard = async (op) => {
  if (faultMode === "fail") {
    const err = new Error("ECONNREFUSED redis " + op);
    err.code = "ECONNREFUSED";
    throw err;
  }
  if (faultMode === "hang") {
    await sleepUnref(HANG_MS);
    throw new Error("Late hang rejection " + op);
  }
};
const faultyRedis = {
  async get(k) { await guard("get"); return backingStore.has(k) ? backingStore.get(k) : null; },
  async set(k, v) { await guard("set"); backingStore.set(k, v); return "OK"; },
  async del(k) { await guard("del"); return backingStore.delete(k) ? 1 : 0; },
  async exists(k) { await guard("exists"); return backingStore.has(k) ? 1 : 0; },
  async keys(pat) {
    await guard("keys");
    const pre = String(pat || "*").replace(/\\*$/, "");
    return Array.from(backingStore.keys()).filter((k) => k.startsWith(pre));
  },
};

const storage = new RedisStorage(faultyRedis, {
  prefix: "z8:aot:",
  hydrateFromDisk: false,
  timeoutMs: 120,
});
setStorageAdapter(storage);
globalThis[Symbol.for("dinou.storage.adapter")] = storage;
// Ensure the compiled bundle's internal storage helper uses our fault-injected storage
if (typeof rscMod.setStorageAdapter === "function") {
  rscMod.setStorageAdapter(storage);
}

const platformContext = {
  runtime: "node-bundle",
  renderHtmlStream: ssrMod.renderHtml,
};

const getHtml = async (urlPath) => {
  const res = await rscMod.handleRequest(new Request("http://localhost:3000" + urlPath), platformContext);
  return { status: res.status, text: await res.text() };
};

// ============================================================
// PHASE A: HARD OUTAGE (ECONNREFUSED on every Redis call)
// ============================================================
faultMode = "fail";
globalThis.__Z8_STATE__ = { staticSeq: 10, pprShellSeq: 10, pprHoleSeq: 10, slotSeq: 10, swrSeq: 10 };

const aStatic = await getHtml("/static-page");
assert.equal(aStatic.status, 200, "Hard outage: GET /static-page must degrade to 200 live SSR");
assert.ok(aStatic.text.includes("StaticSeq:10"), "Expected live StaticSeq:10, got: " + aStatic.text.slice(0, 400));

const aPpr = await getHtml("/ppr-slot");
assert.equal(aPpr.status, 200, "Hard outage: GET /ppr-slot must degrade to 200 live SSR");
assert.ok(aPpr.text.includes("ShellSeq:10"), "Expected live ShellSeq:10");
assert.ok(aPpr.text.includes("SlotSeq:10"), "Expected live SlotSeq:10");
assert.ok(aPpr.text.includes("HoleSeq:10"), "Expected live HoleSeq:10");

const aRsc = await getHtml("/____rsc_page____/static-page");
assert.equal(aRsc.status, 200, "Hard outage: /____rsc_page____ must degrade to 200 live RSC");
assert.ok(aRsc.text.includes("StaticSeq:10"));

const aSlotRsc = await getHtml("/____rsc_slot____/z8-slot");
assert.equal(aSlotRsc.status, 200, "Hard outage: /____rsc_slot____ must degrade to 200 live slot render");
assert.ok(aSlotRsc.text.includes("SlotSeq:10"));

// revalidateTag during hard outage MUST NOT crash or throw unhandled rejections
const revalMod = await import(pathToFileURL(path.join(DINOU_ROOT, "core/cache-revalidate.js")).href);
await revalMod.revalidateTag("z8-static-tag");
await revalMod.revalidateTag("z8-slot-tag");

// ============================================================
// PHASE B: STALLED / HUNG STORAGE (4000ms hang vs 120ms timeout)
// ============================================================
faultMode = "hang";
globalThis.__Z8_STATE__.staticSeq = 20;
globalThis.__Z8_STATE__.pprShellSeq = 20;
globalThis.__Z8_STATE__.pprHoleSeq = 20;
globalThis.__Z8_STATE__.slotSeq = 20;

const hangStart = Date.now();
const bStatic = await getHtml("/static-page");
const hangElapsed = Date.now() - hangStart;
assert.equal(bStatic.status, 200, "Hung Redis: GET /static-page must still return 200 live SSR");
assert.ok(bStatic.text.includes("StaticSeq:20"));
assert.ok(
  hangElapsed < 2500,
  "Hung Redis: GET /static-page must complete well under 4000ms stall, took " + hangElapsed + "ms"
);

const hangPprStart = Date.now();
const bPpr = await getHtml("/ppr-slot");
const hangPprElapsed = Date.now() - hangPprStart;
assert.equal(bPpr.status, 200, "Hung Redis: GET /ppr-slot must return 200 live SSR");
assert.ok(bPpr.text.includes("SlotSeq:20"));
assert.ok(bPpr.text.includes("HoleSeq:20"));
assert.ok(
  hangPprElapsed < 3000,
  "Hung Redis: GET /ppr-slot took " + hangPprElapsed + "ms (expected bounded timeout)"
);

// ============================================================
// PHASE C: RECOVERY AFTER FLAP -> CLEAN CACHING & REVALIDATION
// ============================================================
faultMode = "ok";
globalThis.__Z8_STATE__.staticSeq = 30;
globalThis.__Z8_STATE__.pprShellSeq = 30;
globalThis.__Z8_STATE__.pprHoleSeq = 30;
globalThis.__Z8_STATE__.slotSeq = 30;

const c1 = await getHtml("/static-page");
assert.equal(c1.status, 200);
assert.ok(c1.text.includes("StaticSeq:30"));

// Mutate state without revalidating -> cached HIT must stay frozen at 30!
globalThis.__Z8_STATE__.staticSeq = 31;
const c2 = await getHtml("/static-page");
assert.equal(c2.status, 200);
assert.ok(c2.text.includes("StaticSeq:30"), "Expected cached StaticSeq:30 after Redis recovery, got: " + c2.text.slice(0, 400));

// Now revalidateTag("z8-static-tag") -> MUST invalidate cleanly and serve 31!
const rscRevalTag = rscMod.revalidateTag || revalMod.revalidateTag;
await rscRevalTag("z8-static-tag");
const c3 = await getHtml("/static-page");
assert.equal(c3.status, 200);
assert.ok(c3.text.includes("StaticSeq:31"), "Expected fresh StaticSeq:31 after revalidateTag, got: " + c3.text.slice(0, 400));

// Same check for PPR + <DinouCacheSlot>
const p1 = await getHtml("/ppr-slot");
assert.equal(p1.status, 200);
assert.ok(p1.text.includes("SlotSeq:30"));
globalThis.__Z8_STATE__.slotSeq = 35;
globalThis.__Z8_STATE__.pprHoleSeq = 35;
const p2 = await getHtml("/ppr-slot");
assert.equal(p2.status, 200);
assert.ok(p2.text.includes("HoleSeq:35"), "PPR hole must run dynamically on resume");
assert.ok(p2.text.includes("SlotSeq:30"), "Cached slot must stay frozen at 30 until revalidated");
await rscRevalTag("z8-slot-tag");
const p3 = await getHtml("/ppr-slot");
assert.equal(p3.status, 200);
assert.ok(p3.text.includes("SlotSeq:35"), "Expected fresh SlotSeq:35 after revalidateTag");

// ============================================================
// PHASE D: BACKGROUND SWR FAILURE ISOLATION & LOCK RELEASE
// ============================================================
globalThis.__Z8_STATE__.swrSeq = 40;
const swr1 = await getHtml("/swr-page");
assert.equal(swr1.status, 200);
assert.ok(swr1.text.includes("SwrSeq:40"));

// Expire TTL (1s) and fail Redis DURING background SWR revalidation
await sleep(1150);
globalThis.__Z8_STATE__.swrSeq = 41;
// Let initial read succeed so SWR triggers, then fail all subsequent writes!
let swrReads = 0;
const origGet = faultyRedis.get;
faultyRedis.get = async (k) => {
  swrReads++;
  if (swrReads <= 2) return origGet(k);
  const err = new Error("ECONNREFUSED during background SWR");
  err.code = "ECONNREFUSED";
  throw err;
};
const origSet = faultyRedis.set;
faultyRedis.set = async () => {
  const err = new Error("ECONNREFUSED write during background SWR");
  err.code = "ECONNREFUSED";
  throw err;
};

const swrStale = await getHtml("/swr-page");
assert.equal(swrStale.status, 200, "SWR stale serve must still return 200 OK");
await sleep(250); // Wait for detached background SWR task to fail and release locks

// Restore Redis & verify locks were cleanly released so SWR/revalidation succeeds!
faultyRedis.get = origGet;
faultyRedis.set = origSet;
const regSet = globalThis[Symbol.for("dinou.regenerating.set")];
const inFlightGen = globalThis[Symbol.for("dinou.inflight.generations")];
const inFlightPageReval = globalThis[Symbol.for("dinou.page.inflight.revalidations")];
assert.equal(regSet ? regSet.size : 0, 0, "regenerating lock set must be empty after failed SWR");
assert.equal(inFlightGen ? inFlightGen.size : 0, 0, "inFlightGenerations must be empty");
assert.equal(inFlightPageReval ? inFlightPageReval.size : 0, 0, "inflightPageRevalidations must be empty");

await rscRevalTag("z8-swr-tag");
const swrRecovered = await getHtml("/swr-page");
assert.equal(swrRecovered.status, 200);
assert.ok(swrRecovered.text.includes("SwrSeq:41"), "Expected SwrSeq:41 after SWR failure recovery");

assert.equal(unhandled.length, 0, "Zero unhandled rejections allowed, got: " + unhandled.map(String).join("; "));
console.log("Z8_AOT_FAULT_OK");
`,
      "utf8"
    );

    const probeRes = spawnSync(process.execPath, [probePath], {
      cwd: tmpApp,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "production",
        DINOU_DEV: "",
        NODE_OPTIONS: "",
      },
      timeout: 60_000,
    });
    assert.equal(
      probeRes.status,
      0,
      `#Z8 AOT fault-tolerance probe failed:\nSTDOUT:\n${probeRes.stdout}\nSTDERR:\n${probeRes.stderr}`
    );
    assert.ok(probeRes.stdout.includes("Z8_AOT_FAULT_OK"));
  } finally {
    removeDirSafe(tmpApp);
  }
});

test("4. [#Z8] Strict TypeScript definitions accept timeoutMs on RedisStorage, CloudflareKVStorage & DenoKVStorage", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dinou-z8-types-"));
  try {
    const serverDts = path.join(DINOU_ROOT, "server.d.ts").replace(/\\/g, "/");
    fs.writeFileSync(
      path.join(tmpDir, "check-storage-types.ts"),
      `import { RedisStorage, CloudflareKVStorage, DenoKVStorage } from ${JSON.stringify(serverDts.replace(/\.d\.ts$/, ""))};

export function createStorages(redis: any, cfKv: any, denoKv: any) {
  const r = new RedisStorage(redis, { prefix: "app:", hydrateFromDisk: false, timeoutMs: 2500 });
  const c = new CloudflareKVStorage(cfKv, { hydrateFromDisk: false, timeoutMs: 2500 });
  const d = new DenoKVStorage(denoKv, { hydrateFromDisk: false, timeoutMs: 2500 });
  return { r, c, d };
}
`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            strict: true,
            noEmit: true,
            module: "ESNext",
            moduleResolution: "Bundler",
            skipLibCheck: true,
            target: "ES2022",
            typeRoots: [path.join(REPO_ROOT, "node_modules", "@types")],
          },
          include: ["check-storage-types.ts"],
        },
        null,
        2
      )
    );
    const res = spawnSync(process.execPath, [TSC_BIN, "-p", path.join(tmpDir, "tsconfig.json")], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(
      res.status,
      0,
      `Expected strict tsc --noEmit to accept timeoutMs on remote storage adapters:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
    );
  } finally {
    removeDirSafe(tmpDir);
  }
});
