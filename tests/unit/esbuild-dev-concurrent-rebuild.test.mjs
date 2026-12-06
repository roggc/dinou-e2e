// tests/unit/esbuild-dev-concurrent-rebuild.test.mjs
// Fast Node.js regression guard for Esbuild dev HMR concurrent rebuild coalescing:
// esbuild's `context.rebuild()` coalesces concurrent calls onto an in-flight build.
// When a `"use server"` file (skipping SWC) and a `"use client"` file (running SWC)
// change in the same watcher batch or while a rebuild is already in flight,
// `startEsbuildDev()` MUST serialize & batch SWC + esbuild rebuilds so client updates
// are never silently dropped from `globalThis.__DINOU_MEM_FILES__`.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const REPO_ROOT = process.cwd();

function resolveEsbuildDevUrl() {
  const candidates = [
    path.resolve(REPO_ROOT, "dinou/esbuild/dev.js"),
    path.resolve(REPO_ROOT, "node_modules/dinou/dinou/esbuild/dev.js"),
    path.resolve(REPO_ROOT, "node_modules/dinou/esbuild/dev.js"),
  ];
  const found = candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
  return pathToFileURL(found).href;
}

function createFixtureDir(prefix) {
  const base = path.join(REPO_ROOT, ".dinou");
  try {
    fs.mkdirSync(base, { recursive: true });
    return fs.mkdtempSync(path.join(base, prefix));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }
}

function removeDirSafe(dirPath) {
  try {
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 80,
    });
  } catch {}
}

function readClientChunkFromMem(substring) {
  const mem = globalThis.__DINOU_MEM_FILES__;
  if (!mem) return "";
  for (const [k, buf] of mem.entries()) {
    if (k.includes(substring) && k.endsWith(".js")) {
      return Buffer.isBuffer(buf) ? buf.toString("utf8") : String(buf);
    }
  }
  return "";
}

// Ensure SWC native binding cache uses a writable directory inside workspace if unset
if (!process.env.SWC_NATIVE_BINDING_CACHE) {
  const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
  try {
    fs.mkdirSync(swcCacheDir, { recursive: true });
    process.env.SWC_NATIVE_BINDING_CACHE = swcCacheDir;
  } catch {}
}

const { startEsbuildDev } = await import(resolveEsbuildDevUrl());

test("Esbuild dev serializes & batches concurrent notifyFileChanged / notifyFilesChanged without dropping client updates", async () => {
  const tmpApp = createFixtureDir("tmp-unit-esbuild-race-");
  const origCwd = process.cwd();
  let handle = null;

  try {
    fs.mkdirSync(path.join(tmpApp, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "esbuild-race-unit", type: "module" })
    );
    fs.writeFileSync(
      path.join(tmpApp, "dinou.config.mjs"),
      "export default { plugins: [] };\n"
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/layout.tsx"),
      `import type { ReactNode } from "react";\nexport default function RootLayout({ children }: { children: ReactNode }) { return <html lang="en"><body>{children}</body></html>; }\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/hmr.module.css"),
      `.box { color: rgb(255, 0, 0); }\n`
    );
    const actionsPath = path.join(tmpApp, "src/hmr-actions.ts");
    const clientPath = path.join(tmpApp, "src/hmr-client.tsx");
    fs.writeFileSync(
      actionsPath,
      `"use server";\nexport async function hmrAction() { return "action-v1"; }\n`
    );
    fs.writeFileSync(
      clientPath,
      `"use client";\nimport { useState } from "react";\nimport { hmrAction } from "./hmr-actions";\nexport default function HmrClientCounter() {\n  const [count, setCount] = useState(0);\n  return (<div><button onClick={() => hmrAction()}>{count}</button></div>);\n}\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `import styles from "./hmr.module.css";\nimport HmrClientCounter from "./hmr-client";\nexport default function HmrPage() { return <main><div className={styles.box}>Box</div><HmrClientCounter /></main>; }\n`
    );

    process.chdir(tmpApp);
    let buildCount = 0;
    handle = await startEsbuildDev({
      hmrPort: 0,
      onBuildEnd: () => {
        buildCount++;
      },
    });

    // 1. Staggered concurrent calls (simulates `"use server"` skipping SWC and triggering
    //    Rebuild #1 before `"use client"` finishes SWC): must NEVER coalesce and drop client update.
    for (let i = 1; i <= 6; i++) {
      const marker = `STAGGERED_BUTTON_${i}`;
      fs.writeFileSync(
        actionsPath,
        `"use server";\nexport async function hmrAction() { return "v-${i}"; }\nexport async function hmrActionAdded() { return "added-${i}"; }\n`
      );
      fs.writeFileSync(
        clientPath,
        `"use client";\nimport { useState } from "react";\nimport { hmrAction, hmrActionAdded } from "./hmr-actions";\nexport default function HmrClientCounter() {\n  const [count, setCount] = useState(0);\n  return (<div><button onClick={() => hmrAction()}>{count}</button><button data-testid="${marker}" onClick={() => hmrActionAdded()}>Added</button></div>);\n}\n`
      );

      const p1 = handle.notifyFileChanged(actionsPath);
      await new Promise((r) => setTimeout(r, 8));
      const p2 = handle.notifyFileChanged(clientPath);
      await Promise.all([p1, p2]);

      const clientJs = readClientChunkFromMem("hmr-client");
      assert.ok(
        clientJs.includes(marker),
        `Staggered trial ${i}: client bundle in __DINOU_MEM_FILES__ missed ${marker}`
      );
      assert.ok(
        clientJs.includes("hmrActionAdded"),
        `Staggered trial ${i}: client bundle in __DINOU_MEM_FILES__ missed hmrActionAdded proxy`
      );
    }

    // 2. Same-tick batched call via `notifyFilesChanged([actionsPath, clientPath])`
    //    must transform all files before building and complete in ONE esbuild pass.
    assert.equal(
      typeof handle.notifyFilesChanged,
      "function",
      "startEsbuildDev must expose notifyFilesChanged"
    );
    const batchMarker = "BATCHED_SINGLE_PASS_BUTTON";
    fs.writeFileSync(
      actionsPath,
      `"use server";\nexport async function hmrAction() { return "batch"; }\nexport async function hmrActionAdded() { return "batch-added"; }\n`
    );
    fs.writeFileSync(
      clientPath,
      `"use client";\nimport { useState } from "react";\nimport { hmrAction, hmrActionAdded } from "./hmr-actions";\nexport default function HmrClientCounter() {\n  const [count, setCount] = useState(0);\n  return (<div><button onClick={() => hmrAction()}>{count}</button><button data-testid="${batchMarker}" onClick={() => hmrActionAdded()}>Batch</button></div>);\n}\n`
    );
    const buildsBeforeBatch = buildCount;
    await handle.notifyFilesChanged([actionsPath, clientPath]);
    assert.equal(
      buildCount - buildsBeforeBatch,
      1,
      "notifyFilesChanged([a, b]) must compile both files in a single esbuild pass"
    );
    assert.ok(
      readClientChunkFromMem("hmr-client").includes(batchMarker),
      "Batched client bundle must include the updated client marker"
    );

    // 3. Rapid consecutive edits to the SAME client file while an earlier rebuild is in flight
    //    must not drop the second edit.
    fs.writeFileSync(
      clientPath,
      `"use client";\nexport default function HmrClientCounter() { return <div data-testid="SAME_FILE_FIRST" />; }\n`
    );
    const firstEditPromise = handle.notifyFileChanged(clientPath);
    await new Promise((r) => setTimeout(r, 8));
    fs.writeFileSync(
      clientPath,
      `"use client";\nexport default function HmrClientCounter() { return <div data-testid="SAME_FILE_SECOND" />; }\n`
    );
    const secondEditPromise = handle.notifyFileChanged(clientPath);
    await Promise.all([firstEditPromise, secondEditPromise]);

    const finalClientJs = readClientChunkFromMem("hmr-client");
    assert.ok(
      finalClientJs.includes("SAME_FILE_SECOND"),
      "Rapid second edit to the same client file must not be dropped"
    );
  } finally {
    if (handle) {
      await handle.close();
    }
    process.chdir(origCwd);
    removeDirSafe(tmpApp);
  }
});
