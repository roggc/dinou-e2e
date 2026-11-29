// tests/unit/react-compiler-parity.test.mjs
// Series Z — Phase 2 — Stage 5 — Check #Z10:
// React Compiler Deep Interoperability Across Esbuild, Rollup & Webpack.
// Verifies across all 3 bundlers:
// 1. Default (`reactCompiler` omitted -> enabled) emits React Compiler memoization
//    (`react/compiler-runtime` / `Symbol.for("react.memo_cache_sentinel")`) on user
//    Client Components WITHOUT manual React.memo/useMemo.
// 2. `"use no memo"` selectively disables memoization per component while leaving
//    sibling compiled components memoized.
// 3. `reactCompiler: false` cleanly disables React Compiler transforms across all 3 bundlers.
// 4. `"use server"` modules are cleanly rewritten to client proxies (zero server secret leak)
//    and compiled Node AOT SSR + RSC render cleanly with zero errors.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function resolveDinouRoot() {
  const candidates = [
    path.resolve(REPO_ROOT, "dinou"),
    path.resolve(process.cwd(), "dinou"),
    path.resolve(REPO_ROOT, "node_modules/dinou/dinou"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "cli.js"))) return c;
  }
  throw new Error("Unable to locate dinou/cli.js");
}

const DINOU_ROOT = resolveDinouRoot();
const CLI_PATH = path.join(DINOU_ROOT, "cli.js");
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
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  } catch {}
}

function writeDinouShim(appDir) {
  const nmDinou = path.join(appDir, "node_modules", "dinou");
  fs.mkdirSync(nmDinou, { recursive: true });
  const rel = (sub) => {
    const r = path.relative(nmDinou, path.join(DINOU_ROOT, sub)).replace(/\\/g, "/");
    return r.startsWith(".") ? r : "./" + r;
  };
  fs.writeFileSync(
    path.join(nmDinou, "package.json"),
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
  fs.writeFileSync(path.join(nmDinou, "index.js"), `export * from ${JSON.stringify(rel("index.js"))};\n`);
  fs.writeFileSync(path.join(nmDinou, "server.js"), `export * from ${JSON.stringify(rel("server.js"))};\n`);
  fs.writeFileSync(
    path.join(nmDinou, "config.js"),
    `export * from ${JSON.stringify(rel("core/config.js"))};\nexport { default } from ${JSON.stringify(rel("core/config.js"))};\n`
  );
}

function walkJsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkJsFiles(full));
    } else if (/\.m?js$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function createCompilerFixtureApp({ reactCompiler = true } = {}) {
  const tmpApp = createTempDir(`tmp-z10-rc-${reactCompiler ? "on" : "off"}-`);
  fs.mkdirSync(path.join(tmpApp, "src/compiler-lab"), { recursive: true });
  writeDinouShim(tmpApp);

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "z10-react-compiler-app", type: "module" }, null, 2)
  );
  fs.writeFileSync(
    path.join(tmpApp, "dinou.config.mjs"),
    reactCompiler
      ? `export default { plugins: [] };\n`
      : `export default { reactCompiler: false, plugins: [] };\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/layout.tsx"),
    `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><title>Z10 React Compiler</title></head>
      <body>{children}</body>
    </html>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    `export default function HomePage() { return <main>Z10 Home</main>; }\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/compiler-lab/actions.ts"),
    `"use server";
const SERVER_ONLY_SECRET_CANARY = "Z10_SERVER_ONLY_CANARY_987654";

export async function echoCompiledAction(prev: string[], formData: FormData) {
  const msg = String(formData.get("msg") || "");
  return [...prev, msg.toUpperCase() + ":" + SERVER_ONLY_SECRET_CANARY.length];
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/compiler-lab/CompiledWidget.tsx"),
    `"use client";
import { useActionState, useOptimistic, useState } from "react";
import { useSearchParams } from "dinou";
import { echoCompiledAction } from "./actions";

function LeafDisplay({ label, onPing }: { label: string; onPing: () => void }) {
  return (
    <div data-leaf={label}>
      <span>{label}</span>
      <button type="button" onClick={onPing}>Z10_LEAF_PING</button>
    </div>
  );
}

export function CompiledAutoMemoPanel() {
  const [count, setCount] = useState(0);
  const [pings, setPings] = useState(0);
  const searchParams = useSearchParams();
  const [items, formAction] = useActionState(echoCompiledAction, []);
  const [optItems, addOpt] = useOptimistic(items, (cur: string[], v: string) => [...cur, v]);

  const handlePing = () => {
    setPings((p) => p + 1);
  };

  return (
    <section data-compiled-panel="Z10_COMPILED_PANEL_MARKER" data-filter={searchParams.get("f") || "none"}>
      <button type="button" onClick={() => setCount((c) => c + 1)}>{count}:{pings}</button>
      <LeafDisplay label="Z10_STATIC_LEAF_COMPILED" onPing={handlePing} />
      <form
        action={(fd) => {
          addOpt("pending");
          return formAction(fd);
        }}
      >
        <input name="msg" defaultValue="hi" />
        <span>{optItems.join(",")}</span>
      </form>
    </section>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/compiler-lab/NoMemoWidget.tsx"),
    `"use client";
import { useState } from "react";

function PlainLeaf({ label }: { label: string }) {
  "use no memo";
  return <span data-nomemo-leaf={label}>{label}</span>;
}

export function OptOutNoMemoPanel() {
  "use no memo";
  const [count, setCount] = useState(0);
  return (
    <section data-nomemo-panel="Z10_NOMEMO_PANEL_MARKER">
      <button type="button" onClick={() => setCount((c) => c + 1)}>{count}</button>
      <PlainLeaf label="Z10_STATIC_LEAF_NOMEMO" />
    </section>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/compiler-lab/page.tsx"),
    `import { DinouCacheSlot } from "dinou/server";
import { CompiledAutoMemoPanel } from "./CompiledWidget";
import { OptOutNoMemoPanel } from "./NoMemoWidget";

export default function CompilerLabPage() {
  return (
    <main>
      <DinouCacheSlot id="z10-unit-slot" revalidate={3600}>
        {async () => <span>Z10_UNIT_SLOT_OK</span>}
      </DinouCacheSlot>
      <CompiledAutoMemoPanel />
      <OptOutNoMemoPanel />
    </main>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/compiler-lab/page_functions.ts"),
    `export const revalidate = 0;\n`
  );

  return tmpApp;
}

function runBuild(tmpApp, bundler) {
  const res = spawnSync(process.execPath, [CLI_PATH, `build:node:${bundler}`], {
    cwd: tmpApp,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_ENV: "production",
      DINOU_DEV: "",
      NODE_OPTIONS: "",
      SWC_NATIVE_BINDING_CACHE: SWC_CACHE_DIR,
    },
    timeout: 180_000,
  });
  assert.equal(
    res.status,
    0,
    `[${bundler}] build:node:${bundler} failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
  );
}

/**
 * Finds the emitted client chunk containing a specific unique marker string
 * and returns its source text.
 */
function findChunkWithMarker(dist3Dir, marker) {
  for (const file of walkJsFiles(dist3Dir)) {
    const src = fs.readFileSync(file, "utf8");
    if (src.includes(marker)) {
      return { file: path.basename(file), src };
    }
  }
  return null;
}

const MEMO_SENTINEL_RE = /react\.memo_cache_sentinel/;

test("1. [#Z10] Default reactCompiler: true emits memo cache slots across Esbuild, Rollup & Webpack, honors \"use no memo\", isolates \"use server\" & renders cleanly via Node AOT SSR", async () => {
  const bundlers = ["esbuild", "rollup", "webpack"];
  for (const bundler of bundlers) {
    const tmpApp = createCompilerFixtureApp({ reactCompiler: true });
    try {
      runBuild(tmpApp, bundler);

      const dist3Dir = path.join(tmpApp, ".dinou/dist3");
      const allJsFiles = walkJsFiles(dist3Dir);
      assert.ok(allJsFiles.length > 0, `[${bundler}] Expected client JS files in .dinou/dist3`);

      // 1a. Verify React Compiler emitted memo-cache sentinel directly inside CompiledWidget's chunk!
      const compiledChunk = findChunkWithMarker(dist3Dir, "Z10_COMPILED_PANEL_MARKER");
      assert.ok(
        compiledChunk,
        `[${bundler}] Could not locate client chunk containing Z10_COMPILED_PANEL_MARKER`
      );
      const allBundleText = allJsFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");
      assert.match(
        compiledChunk.src,
        MEMO_SENTINEL_RE,
        `[${bundler}] CompiledAutoMemoPanel chunk (${compiledChunk.file}) did not emit React Compiler react.memo_cache_sentinel!`
      );

      // 1b. Verify "use no memo" opt-out component chunk does NOT emit memo-cache sentinel inside its own file
      const noMemoChunk = findChunkWithMarker(dist3Dir, "Z10_NOMEMO_PANEL_MARKER");
      assert.ok(
        noMemoChunk,
        `[${bundler}] Could not locate client chunk containing Z10_NOMEMO_PANEL_MARKER`
      );
      assert.notEqual(
        noMemoChunk.file,
        compiledChunk.file,
        `[${bundler}] Expected separate client chunks for CompiledWidget and NoMemoWidget`
      );
      assert.doesNotMatch(
        noMemoChunk.src,
        MEMO_SENTINEL_RE,
        `[${bundler}] "use no memo" chunk (${noMemoChunk.file}) must NOT emit react.memo_cache_sentinel!`
      );

      // 1c. Verify "use server" module was NOT leaked into client bundles
      assert.equal(
        allBundleText.includes("Z10_SERVER_ONLY_CANARY_987654"),
        false,
        `[${bundler}] Server Action secret canary leaked into .dinou/dist3!`
      );

      // 1d. Verify compiled Node AOT SSR renders /compiler-lab cleanly in isolated child process (cwd=tmpApp)
      const ssrProbePath = path.join(tmpApp, "__z10_ssr_probe.mjs");
      fs.writeFileSync(
        ssrProbePath,
        `import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
const rscMod = await import(pathToFileURL(${JSON.stringify(path.join(tmpApp, ".dinou/node/rsc-engine.mjs"))}).href);
const ssrMod = await import(pathToFileURL(${JSON.stringify(path.join(tmpApp, ".dinou/node/ssr-engine.mjs"))}).href);
const res = await rscMod.handleRequest(
  new Request("http://localhost:3000/compiler-lab?f=compiled"),
  { runtime: "node-bundle", renderHtmlStream: ssrMod.renderHtml }
);
assert.equal(res.status, 200, "SSR /compiler-lab returned " + res.status);
const html = await res.text();
assert.ok(html.includes("Z10_UNIT_SLOT_OK"), "Missing DinouCacheSlot output");
assert.ok(html.includes("Z10_COMPILED_PANEL_MARKER"), "Missing CompiledAutoMemoPanel");
assert.ok(html.includes("Z10_NOMEMO_PANEL_MARKER"), "Missing OptOutNoMemoPanel");
assert.ok(html.includes('data-filter="compiled"'), "Missing useSearchParams SSR value");
assert.equal(html.includes("Z10_SERVER_ONLY_CANARY_987654"), false, "Server Action canary leaked into SSR HTML!");
console.log("Z10_SSR_OK");
`,
        "utf8"
      );
      const probeRes = spawnSync(process.execPath, [ssrProbePath], {
        cwd: tmpApp,
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: "production", DINOU_DEV: "", NODE_OPTIONS: "" },
        timeout: 30_000,
      });
      assert.equal(
        probeRes.status,
        0,
        `[${bundler}] SSR probe failed:\nSTDOUT:\n${probeRes.stdout}\nSTDERR:\n${probeRes.stderr}`
      );
      assert.ok(probeRes.stdout.includes("Z10_SSR_OK"));
    } finally {
      removeDirSafe(tmpApp);
    }
  }
});

test("2. [#Z10] reactCompiler: false cleanly disables React Compiler transforms across Esbuild, Rollup & Webpack", async () => {
  const bundlers = ["esbuild", "rollup", "webpack"];
  for (const bundler of bundlers) {
    const tmpApp = createCompilerFixtureApp({ reactCompiler: false });
    try {
      runBuild(tmpApp, bundler);

      const dist3Dir = path.join(tmpApp, ".dinou/dist3");
      const allJsFiles = walkJsFiles(dist3Dir);
      assert.ok(allJsFiles.length > 0, `[${bundler}] Expected client JS files in .dinou/dist3`);

      const compiledChunk = findChunkWithMarker(dist3Dir, "Z10_COMPILED_PANEL_MARKER");
      assert.ok(compiledChunk, `[${bundler}] Missing CompiledAutoMemoPanel chunk with reactCompiler: false`);
      assert.doesNotMatch(
        compiledChunk.src,
        MEMO_SENTINEL_RE,
        `[${bundler}] Expected ZERO react.memo_cache_sentinel in CompiledAutoMemoPanel (${compiledChunk.file}) when reactCompiler: false!`
      );
      assert.doesNotMatch(
        compiledChunk.src,
        /compiler-runtime/,
        `[${bundler}] Expected zero compiler-runtime reference in CompiledAutoMemoPanel when reactCompiler: false`
      );
    } finally {
      removeDirSafe(tmpApp);
    }
  }
});
