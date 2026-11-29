// tests/unit/compiled-vfs-and-deno-kv.test.mjs
// Series Z — Phase 3 — Stage 4 (Check #Z14):
// Cross-OS Compiled Binaries (Windows .exe + Linux), Embedded VFS Integrity
// & Deno KV Large-Payload Seeding (>800 KiB atomic transaction limit).

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const IS_WIN = process.platform === "win32";
const BIN_EXT = IS_WIN ? ".exe" : "";
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js"))
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");
const CLI_PATH = path.join(DINOU_ROOT, "cli.js");
const SWC_CACHE_DIR = path.join(REPO_ROOT, ".dinou", ".swc-cache");
fs.mkdirSync(SWC_CACHE_DIR, { recursive: true });

function createTempDir(prefix, preferOsTmp = false) {
  if (!preferOsTmp) {
    const base = path.join(REPO_ROOT, ".dinou");
    try {
      fs.mkdirSync(base, { recursive: true });
      return fs.mkdtempSync(path.join(base, prefix));
    } catch {}
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function removeDirSafe(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 150,
    });
  } catch {}
}

function hasBinary(cmd) {
  const res = spawnSync(cmd, ["--version"], { encoding: "utf8", timeout: 10_000 });
  return res.status === 0;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function killProcessTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  try {
    if (IS_WIN) {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(child.pid)], {
        stdio: "ignore",
        timeout: 5000,
      });
    } else {
      child.kill("SIGTERM");
    }
  } catch {}
  try {
    child.stdout?.destroy?.();
    child.stderr?.destroy?.();
  } catch {}
}

function httpRequest({ port, method = "GET", reqPath, headers = {}, body = null, timeoutMs = 15000 }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        agent: false,
        headers: {
          host: `127.0.0.1:${port}`,
          connection: "close",
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", reject);
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms for ${method} ${reqPath}`));
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function waitForReady(port, child, getLogs, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Compiled binary exited early (code=${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await httpRequest({ port, reqPath: "/", timeoutMs: 2000 });
      if (res.status === 200 && res.body.includes("Z14_HOME_OK")) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for compiled binary on port ${port}:\n${getLogs()}`);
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

test("1. [#Z14] Embedded VFS (dinou/core/vfs.js): Cross-OS drive letters, mixed slashes, _ignored exclusion, deterministic sort, empty-cwd authority & nested /src/ disambiguation", () => {
  const tmpDir = createTempDir("tmp-z14-vfs-", true);
  try {
    const fakeSrc = path.join(tmpDir, "build-origin", "src");
    fs.mkdirSync(path.join(fakeSrc, "zeta"), { recursive: true });
    fs.mkdirSync(path.join(fakeSrc, "alpha"), { recursive: true });
    fs.mkdirSync(path.join(fakeSrc, "_ignored_dir"), { recursive: true });
    fs.mkdirSync(path.join(fakeSrc, "docs", "src"), { recursive: true });

    fs.writeFileSync(path.join(fakeSrc, "page.tsx"), "export default () => 'root';");
    fs.writeFileSync(path.join(fakeSrc, "zeta", "page.tsx"), "export default () => 'zeta';");
    fs.writeFileSync(path.join(fakeSrc, "alpha", "page.tsx"), "export default () => 'alpha';");
    fs.writeFileSync(path.join(fakeSrc, "_ignored_dir", "page.tsx"), "export default () => 'secret';");
    fs.writeFileSync(path.join(fakeSrc, "docs", "src", "page.tsx"), "export default () => 'nested-src';");

    // Empty deploy directory whose own path ALSO contains `/src/` (adversarial runtime cwd!)
    const emptyDeployCwd = path.join(tmpDir, "workspace", "src", "deploy-empty");
    fs.mkdirSync(emptyDeployCwd, { recursive: true });

    const probeScript = `
      import assert from "node:assert/strict";
      import path from "node:path";
      import { pathToFileURL } from "node:url";

      process.env.NODE_ENV = "production";
      globalThis.__DINOU_VFS__ = {};

      const vfsMod = await import(${JSON.stringify(
        pathToFileURL(path.join(DINOU_ROOT, "core/vfs.js")).href
      )});

      // 1. Build VFS from build-origin/src
      vfsMod.buildVfs(${JSON.stringify(fakeSrc)}, ${JSON.stringify(fakeSrc)});

      // 2. Switch runtime cwd to an EMPTY deploy dir whose own path contains "/src/" (no src/ subdir on disk!)
      process.chdir(${JSON.stringify(emptyDeployCwd)});

      // 3. Cross-OS drive-letter & mixed-separator lookups against embedded VFS
      assert.equal(vfsMod.existsSync("D:\\\\arbitrary\\\\deploy\\\\src\\\\page.tsx"), true);
      assert.equal(vfsMod.existsSync("d:/arbitrary/deploy/src/alpha/page.tsx"), true);
      assert.equal(vfsMod.existsSync("/opt/app/src/zeta/page.tsx"), true);
      assert.equal(vfsMod.existsSync("src/docs/src/page.tsx"), true);

      // 4. _ignored directory MUST be excluded from both existsSync & readdirSync
      assert.equal(vfsMod.existsSync("src/_ignored_dir/page.tsx"), false);
      assert.equal(vfsMod.existsSync(path.join(process.cwd(), "src", "_ignored_dir", "page.tsx")), false);
      const rootNames = vfsMod.readdirSync(path.join(process.cwd(), "src"));
      assert.deepEqual(
        rootNames,
        ["alpha", "docs", "page.tsx", "zeta"],
        "VFS readdirSync must be deterministically sorted and exclude _ignored_dir"
      );

      // 5. withFileTypes parity
      const typed = vfsMod.readdirSync("D:\\\\deploy\\\\src", { withFileTypes: true });
      const alphaEntry = typed.find((e) => e.name === "alpha");
      const pageEntry = typed.find((e) => e.name === "page.tsx");
      assert.equal(alphaEntry.isDirectory(), true);
      assert.equal(alphaEntry.isFile(), false);
      assert.equal(pageEntry.isDirectory(), false);
      assert.equal(pageEntry.isFile(), true);

      // 6. Adversarial runtime cwd containing "/src/" + nonexistent nested ".../src/missing/src/page.tsx"
      // MUST return false (MUST NOT erroneously match root "src/page.tsx" via lastIndexOf("/src")!)
      const adversarialMissing = path.join(process.cwd(), "src", "missing", "src", "page.tsx");
      assert.equal(
        vfsMod.existsSync(adversarialMissing),
        false,
        "Nonexistent nested /src/missing/src/page.tsx MUST NOT falsely match root src/page.tsx!"
      );
      const adversarialExisting = path.join(process.cwd(), "src", "docs", "src", "page.tsx");
      assert.equal(
        vfsMod.existsSync(adversarialExisting),
        true,
        "Existing nested /src/docs/src/page.tsx under a cwd containing /src/ MUST resolve!"
      );

      // 7. Authoritative VFS isolation: missing files under runtime src/ return false cleanly
      assert.equal(vfsMod.existsSync(path.join(process.cwd(), "src", "nonexistent.tsx")), false);
      assert.deepEqual(vfsMod.readdirSync(path.join(process.cwd(), "src", "nonexistent")), []);

      console.log("Z14_VFS_OK");
    `;

    const res = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", probeScript],
      {
        cwd: tmpDir,
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: "production" },
        timeout: 30_000,
      }
    );
    assert.equal(
      res.status,
      0,
      `VFS probe failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
    );
    assert.ok(res.stdout.includes("Z14_VFS_OK"));
  } finally {
    removeDirSafe(tmpDir);
  }
});

test("2. [#Z14] Deno KV large-payload seeding (dinou/deno/seed-kv.js) & DenoKVStorage round-trip (>800 KiB pages/slots + Unicode keys) under strict Deno KV limits & live Deno", async () => {
  const tmpApp = createTempDir("tmp-z14-denokv-", true);
  try {
    const dist2 = path.join(tmpApp, ".dinou", "dist2");
    fs.mkdirSync(path.join(dist2, "medium"), { recursive: true });
    fs.mkdirSync(path.join(dist2, "huge"), { recursive: true });
    fs.mkdirSync(path.join(dist2, "café", "東京"), { recursive: true });
    fs.mkdirSync(path.join(dist2, "ppr-page"), { recursive: true });
    fs.mkdirSync(path.join(dist2, "slots", "big-slot"), { recursive: true });

    const smallHtml = "<!DOCTYPE html><html><body>Z14_SMALL_HTML</body></html>";
    const mediumHtml = "<!DOCTYPE html><html><body>" + "M".repeat(64 * 1024) + "</body></html>";
    // > 950 KB exceeds Deno KV's official 800 KiB (819,200 byte) per-atomic-transaction limit!
    const hugeHtml =
      "<!DOCTYPE html><html><body>HUGE_START_" +
      "H".repeat(950 * 1024) +
      "_HUGE_END</body></html>";
    const unicodeHtml =
      "<!DOCTYPE html><html><body>café-東京-" + "🔥日本語".repeat(4000) + "</body></html>";
    const pprShellHtml =
      "<!DOCTYPE html><html><body>PPR_SHELL_" + "P".repeat(48 * 1024) + "</body></html>";
    const bigSlotJson = JSON.stringify({
      type: "slot",
      payload: "S".repeat(900 * 1024),
      marker: "BIG_SLOT_END",
    });

    fs.writeFileSync(path.join(dist2, "index.html"), smallHtml, "utf8");
    fs.writeFileSync(
      path.join(dist2, "metadata.json"),
      JSON.stringify({ generatedAt: 1700000001000, revalidate: 3600 }),
      "utf8"
    );
    fs.writeFileSync(path.join(dist2, "medium", "index.html"), mediumHtml, "utf8");
    fs.writeFileSync(path.join(dist2, "huge", "index.html"), hugeHtml, "utf8");
    fs.writeFileSync(
      path.join(dist2, "huge", "metadata.json"),
      JSON.stringify({ generatedAt: 1700000002000, revalidate: 3600 }),
      "utf8"
    );
    fs.writeFileSync(path.join(dist2, "café", "東京", "index.html"), unicodeHtml, "utf8");
    fs.writeFileSync(path.join(dist2, "ppr-page", "shell.html"), pprShellHtml, "utf8");
    fs.writeFileSync(
      path.join(dist2, "ppr-page", "metadata.json"),
      JSON.stringify({ generatedAt: 1700000003000, ppr: true }),
      "utf8"
    );
    fs.writeFileSync(path.join(dist2, "slots", "big-slot", "slot.json"), bigSlotJson, "utf8");
    fs.writeFileSync(
      path.join(dist2, "slots", "big-slot", "slot.metadata.json"),
      JSON.stringify({ generatedAt: 1700000004000, tags: ["big"] }),
      "utf8"
    );

    // Part A: Strict Deno KV limit-enforcing mock harness in Node (max 64 KiB/value, max 800 KiB/atomic, max 1000 ops/atomic)
    const mockHarnessPath = path.join(tmpApp, "_z14_denokv_mock.mjs");
    fs.writeFileSync(
      mockHarnessPath,
      `import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

const MAX_VALUE_BYTES = 65536;
const MAX_ATOMIC_BYTES = 819200; // Official Deno KV 800 KiB atomic transaction byte cap
const MAX_ATOMIC_OPS = 1000;

const store = new Map();
const keyOf = (arr) => JSON.stringify(arr);
const byteSize = (val) => Buffer.byteLength(JSON.stringify(val ?? null), "utf8");

function createLimitEnforcingKv() {
  return {
    async get(key) {
      const k = keyOf(key);
      return store.has(k) ? { key, value: store.get(k) } : { key, value: null };
    },
    async set(key, value) {
      const sz = byteSize(value);
      if (sz > MAX_VALUE_BYTES) {
        throw new TypeError(\`value too large (\${sz} > \${MAX_VALUE_BYTES})\`);
      }
      store.set(keyOf(key), value);
      return { ok: true };
    },
    async delete(key) {
      store.delete(keyOf(key));
    },
    list({ prefix }) {
      const prefixJson = JSON.stringify(prefix).slice(0, -1);
      return {
        async *[Symbol.asyncIterator]() {
          for (const [k, value] of store.entries()) {
            if (k.startsWith(prefixJson)) {
              yield { key: JSON.parse(k), value };
            }
          }
        },
      };
    },
    atomic() {
      const ops = [];
      let totalBytes = 0;
      return {
        set(key, value) {
          const sz = byteSize(value);
          if (sz > MAX_VALUE_BYTES) {
            throw new TypeError(\`value too large (\${sz} > \${MAX_VALUE_BYTES})\`);
          }
          totalBytes += sz + byteSize(key);
          ops.push({ type: "set", key, value });
          return this;
        },
        delete(key) {
          ops.push({ type: "delete", key });
          return this;
        },
        async commit() {
          if (ops.length > MAX_ATOMIC_OPS) {
            throw new TypeError(\`too many mutations (\${ops.length} > \${MAX_ATOMIC_OPS})\`);
          }
          if (totalBytes > MAX_ATOMIC_BYTES) {
            throw new TypeError(\`total mutation size too large (\${totalBytes} > \${MAX_ATOMIC_BYTES})\`);
          }
          for (const op of ops) {
            if (op.type === "set") store.set(keyOf(op.key), op.value);
            else store.delete(keyOf(op.key));
          }
          return { ok: true };
        },
      };
    },
    async close() {},
  };
}

const mockKv = createLimitEnforcingKv();
globalThis.Deno = {
  cwd: () => process.cwd(),
  env: { get: (k) => process.env[k] },
  exit: (code) => process.exit(code),
  openKv: async () => mockKv,
};

// Run real dinou/deno/seed-kv.js against strict limit-enforcing Deno KV mock!
await import(${JSON.stringify(
        pathToFileURL(path.join(DINOU_ROOT, "deno/seed-kv.js")).href
      )});

// Verify byte-for-byte reassembly through real DenoKVStorage!
const { DenoKVStorage } = await import(${JSON.stringify(
        pathToFileURL(path.join(DINOU_ROOT, "core/storage-adapter.js")).href
      )});
const adapter = new DenoKVStorage(mockKv);

assert.equal((await adapter.get("index.html"))?.content, ${JSON.stringify(smallHtml)});
assert.equal((await adapter.get("medium/index.html"))?.content, ${JSON.stringify(mediumHtml)});
assert.equal((await adapter.get("huge/index.html"))?.content, ${JSON.stringify(hugeHtml)});
assert.equal((await adapter.get("café/東京/index.html"))?.content, ${JSON.stringify(unicodeHtml)});
assert.equal((await adapter.get("ppr-page/shell.html"))?.content, ${JSON.stringify(pprShellHtml)});
assert.equal((await adapter.get("slots/big-slot/slot.json"))?.content, ${JSON.stringify(bigSlotJson)});

// Also verify DenoKVStorage.set() + get() + delete() for a >950 KB payload!
const runtimeHuge = "RUNTIME_HUGE_" + "R".repeat(960 * 1024) + "_END";
await adapter.set("runtime-huge/index.html", runtimeHuge, { tags: ["rh"] });
assert.equal((await adapter.get("runtime-huge/index.html"))?.content, runtimeHuge);
await adapter.delete("runtime-huge/index.html");
assert.equal(await adapter.get("runtime-huge/index.html"), null);

console.log("Z14_DENOKV_MOCK_OK");
`
    );

    const mockRes = spawnSync(process.execPath, [mockHarnessPath], {
      cwd: tmpApp,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "production" },
      timeout: 60_000,
    });
    assert.equal(
      mockRes.status,
      0,
      `Deno KV strict-limit mock harness failed:\nSTDOUT:\n${mockRes.stdout}\nSTDERR:\n${mockRes.stderr}`
    );
    assert.ok(mockRes.stdout.includes("Z14_DENOKV_MOCK_OK"));

    // Part B: Real `deno --unstable-kv` end-to-end seeding & reading when `deno` is installed!
    if (hasBinary("deno")) {
      const kvDbPath = path.join(tmpApp, ".dinou", "real-z14.db");
      const seedRes = spawnSync(
        "deno",
        ["run", "-A", "--unstable-kv", path.join(DINOU_ROOT, "deno/seed-kv.js")],
        {
          cwd: tmpApp,
          encoding: "utf8",
          env: {
            ...process.env,
            NODE_ENV: "production",
            DENO_KV_PATH: kvDbPath,
          },
          timeout: 60_000,
        }
      );
      assert.equal(
        seedRes.status,
        0,
        `Live 'deno run seed-kv.js' failed on 950 KB payload:\nSTDOUT:\n${seedRes.stdout}\nSTDERR:\n${seedRes.stderr}`
      );

      const verifyDenoPath = path.join(tmpApp, "_z14_verify_real_deno_kv.mjs");
      fs.writeFileSync(
        verifyDenoPath,
        `import assert from "node:assert/strict";
import { DenoKVStorage } from ${JSON.stringify(
          pathToFileURL(path.join(DINOU_ROOT, "core/storage-adapter.js")).href
        )};

const kv = await Deno.openKv(${JSON.stringify(kvDbPath)});
const adapter = new DenoKVStorage(kv);
assert.equal((await adapter.get("index.html"))?.content, ${JSON.stringify(smallHtml)});
assert.equal((await adapter.get("huge/index.html"))?.content, ${JSON.stringify(hugeHtml)});
assert.equal((await adapter.get("café/東京/index.html"))?.content, ${JSON.stringify(unicodeHtml)});
assert.equal((await adapter.get("ppr-page/shell.html"))?.content, ${JSON.stringify(pprShellHtml)});
assert.equal((await adapter.get("slots/big-slot/slot.json"))?.content, ${JSON.stringify(bigSlotJson)});

const liveHuge = "LIVE_DENO_HUGE_" + "D".repeat(960 * 1024) + "_END";
await adapter.set("live-huge/index.html", liveHuge);
assert.equal((await adapter.get("live-huge/index.html"))?.content, liveHuge);
await kv.close();
console.log("Z14_REAL_DENO_KV_OK");
`
      );
      const realReadRes = spawnSync(
        "deno",
        ["run", "-A", "--unstable-kv", verifyDenoPath],
        {
          cwd: tmpApp,
          encoding: "utf8",
          timeout: 60_000,
        }
      );
      assert.equal(
        realReadRes.status,
        0,
        `Live Deno KV readback failed:\nSTDOUT:\n${realReadRes.stdout}\nSTDERR:\n${realReadRes.stderr}`
      );
      assert.ok(realReadRes.stdout.includes("Z14_REAL_DENO_KV_OK"));
    }
  } finally {
    removeDirSafe(tmpApp);
  }
});

test("3. [#Z14] Truly self-contained compiled binaries copied to an EMPTY temp directory (zero src/, .dinou/ or public/): SSR, nested layout, Pure PPR, <DinouCacheSlot>, static asset & Server Function", async () => {
  const tmpApp = createTempDir("tmp-z14-compiled-");
  const emptyRunRoot = createTempDir("tmp-z14-empty-run-", true);
  try {
    writeDinouShim(tmpApp);

    fs.mkdirSync(path.join(tmpApp, "public"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/section"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/ppr"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "z14-compiled-app", type: "module" }, null, 2)
    );
    fs.writeFileSync(
      path.join(tmpApp, "public/hello.txt"),
      "Z14_EMBEDDED_STATIC_ASSET_OK",
      "utf8"
    );

    fs.writeFileSync(
      path.join(tmpApp, "src/actions.ts"),
      `"use server";
export async function echoCompiledAction(input: string) {
  return { ok: true, fromCompiled: \`Z14_SF_OK:\${input}\` };
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/ActionBtn.tsx"),
      `"use client";
import { echoCompiledAction } from "./actions";
export default function ActionBtn() {
  return <button onClick={() => echoCompiledAction("btn")}>Call SF</button>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/layout.tsx"),
      `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><title>Z14 Compiled Binary</title></head>
      <body><div data-root-layout="ok">{children}</div></body>
    </html>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `import ActionBtn from "./ActionBtn";
export default function HomePage() {
  return <main><div>Z14_HOME_OK</div><ActionBtn /></main>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/section/layout.tsx"),
      `import type { ReactNode } from "react";
export default function SectionLayout({ children }: { children: ReactNode }) {
  return <section data-nested-layout="Z14_NESTED_LAYOUT_OK">{children}</section>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/section/page.tsx"),
      `export default function SectionPage() {
  return <div>Z14_SECTION_PAGE_OK</div>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/ppr/page_functions.ts"),
      `export function ppr() { return true; }
export const revalidate = 3600;
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/ppr/page.tsx"),
      `import { Suspense } from "react";
import { DinouCacheSlot, getContext } from "dinou/server";

async function DynamicPprHole() {
  const ctx = getContext();
  const tag = String(ctx.req.query?.tag || "default");
  await new Promise((r) => setTimeout(r, 15));
  return <div data-z14-hole="ok">{\`Z14_PPR_HOLE:\${tag}\`}</div>;
}

async function CachedSlotBody() {
  return <div data-z14-slot="ok">Z14_CACHE_SLOT_OK</div>;
}

export default function PprPage() {
  return (
    <main>
      <div>Z14_PPR_STATIC_SHELL_OK</div>
      <DinouCacheSlot id="z14-slot" tags={["z14"]} revalidate={3600}>
        <CachedSlotBody />
      </DinouCacheSlot>
      <Suspense fallback={<div>Z14_LOADING</div>}>
        <DynamicPprHole />
      </Suspense>
    </main>
  );
}
`
    );

    const targets = [
      {
        label: "Node",
        cmd: "build:node:compile",
        artifact: path.join(tmpApp, "dist", `server${BIN_EXT}`),
        enabled: hasBinary("bun"),
      },
      {
        label: "Bun",
        cmd: "build:bun:compile",
        artifact: path.join(tmpApp, "dist", `server${BIN_EXT}`),
        enabled: hasBinary("bun"),
      },
      {
        label: "Deno",
        cmd: "build:deno:compile",
        artifact: path.join(tmpApp, "dist", `deno-server${BIN_EXT}`),
        enabled: hasBinary("deno"),
      },
    ];

    for (const target of targets) {
      if (!target.enabled) continue;

      removeDirSafe(path.join(tmpApp, "dist"));
      const buildRes = spawnSync(process.execPath, [CLI_PATH, target.cmd], {
        cwd: tmpApp,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_ENV: "production",
          SWC_NATIVE_BINDING_CACHE: SWC_CACHE_DIR,
        },
        timeout: 240_000,
      });
      assert.equal(
        buildRes.status,
        0,
        `[${target.label}] ${target.cmd} failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
      );
      assert.ok(
        fs.existsSync(target.artifact),
        `[${target.label}] Compiled executable missing at ${target.artifact}`
      );

      // Copy ONLY the standalone executable + .dinou/dist3 into a completely isolated deploy dir
      // (ZERO src/, ZERO node_modules/, ZERO dinou/, ZERO public/, ZERO .dinou/dist1 or dist2!)
      const isolatedDir = path.join(emptyRunRoot, `run-${target.label.toLowerCase()}`);
      fs.mkdirSync(isolatedDir, { recursive: true });
      const copiedBin = path.join(isolatedDir, path.basename(target.artifact));
      fs.copyFileSync(target.artifact, copiedBin);
      if (!IS_WIN) {
        fs.chmodSync(copiedBin, 0o755);
      }
      fs.cpSync(
        path.join(tmpApp, ".dinou", "dist3"),
        path.join(isolatedDir, ".dinou", "dist3"),
        { recursive: true }
      );
      assert.equal(fs.existsSync(path.join(isolatedDir, "src")), false);
      assert.equal(fs.existsSync(path.join(isolatedDir, "node_modules")), false);
      assert.equal(fs.existsSync(path.join(isolatedDir, "public")), false);
      assert.equal(fs.existsSync(path.join(isolatedDir, ".dinou", "dist1")), false);
      assert.equal(fs.existsSync(path.join(isolatedDir, ".dinou", "dist2")), false);

      const port = await getFreePort();
      const logs = [];
      const child = spawn(copiedBin, [], {
        cwd: isolatedDir,
        env: {
          ...process.env,
          NODE_ENV: "production",
          PORT: String(port),
          HOST: "127.0.0.1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      child.stdout.on("data", (d) => logs.push(d.toString("utf8")));
      child.stderr.on("data", (d) => logs.push(d.toString("utf8")));
      const getLogs = () => logs.join("");

      try {
        await waitForReady(port, child, getLogs);

        // 1. Nested layout + SSR strictly from embedded VFS
        const secRes = await httpRequest({ port, reqPath: "/section" });
        assert.equal(secRes.status, 200, `[${target.label}] /section expected 200`);
        assert.ok(
          secRes.body.includes("Z14_NESTED_LAYOUT_OK") &&
            secRes.body.includes("Z14_SECTION_PAGE_OK"),
          `[${target.label}] /section missing nested layout or page text`
        );

        // 2. Pure PPR + <DinouCacheSlot> strictly from embedded VFS
        const pprRes = await httpRequest({ port, reqPath: "/ppr?tag=emptycwd" });
        assert.equal(pprRes.status, 200, `[${target.label}] /ppr expected 200`);
        assert.ok(
          pprRes.body.includes("Z14_PPR_STATIC_SHELL_OK") &&
            pprRes.body.includes("Z14_CACHE_SLOT_OK") &&
            pprRes.body.includes("Z14_PPR_HOLE:emptycwd"),
          `[${target.label}] /ppr missing static shell, cache slot, or dynamic hole`
        );

        // 3. Granular /____rsc_slot____ endpoint strictly from compiled binary
        const slotRes = await httpRequest({
          port,
          reqPath: "/____rsc_slot____/z14-slot",
          headers: { "x-dinou-current-path": "/ppr" },
        });
        assert.equal(slotRes.status, 200, `[${target.label}] /____rsc_slot____ expected 200`);
        assert.ok(
          slotRes.body.includes("Z14_CACHE_SLOT_OK"),
          `[${target.label}] /____rsc_slot____ missing slot content`
        );

        // 4. Embedded public/ static asset strictly from compiled binary (zero public/ dir in cwd!)
        const assetRes = await httpRequest({ port, reqPath: "/hello.txt" });
        assert.equal(assetRes.status, 200, `[${target.label}] /hello.txt expected 200`);
        assert.equal(assetRes.body, "Z14_EMBEDDED_STATIC_ASSET_OK");

        // 5. POST /____server_function____ strictly from compiled binary
        const sfBody = JSON.stringify({
          id: "file:///src/actions.ts#echoCompiledAction",
          args: [target.label],
        });
        const sfRes = await httpRequest({
          port,
          method: "POST",
          reqPath: "/____server_function____",
          headers: {
            origin: `http://127.0.0.1:${port}`,
            "content-type": "application/json",
            "x-server-function-call": "1",
            "content-length": String(Buffer.byteLength(sfBody)),
          },
          body: sfBody,
        });
        assert.equal(
          sfRes.status,
          200,
          `[${target.label}] Server Function expected 200, got ${sfRes.status}: ${sfRes.body}`
        );
        assert.ok(
          sfRes.body.includes(`Z14_SF_OK:${target.label}`),
          `[${target.label}] Server Function missing expected return payload`
        );
      } finally {
        killProcessTree(child);
      }
    }
  } finally {
    removeDirSafe(tmpApp);
    removeDirSafe(emptyRunRoot);
  }
});
