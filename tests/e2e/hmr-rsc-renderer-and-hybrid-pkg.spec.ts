// tests/e2e/hmr-rsc-renderer-and-hybrid-pkg.spec.ts
// Regression E2E suite for the 3 bugs documented in ww-fix-dinou-hmr-dev.md:
// 1. Dev HMR incremental rebuild chunk split (0 -> 1 -> 0 "use client" files) throwing:
//    "Error: Currently React only supports one RSC renderer at a time."
// 2. Hybrid RSC+RCC third-party npm packages whose "use client" boundary lives in an internal submodule.
// 3. `dinou dev` externalizing React-dependent / hybrid RSC+RCC packages in RSC (`ctxA`), breaking
//    `react-server` `React.use(promise)` and bypassing `clientReferencesPlugin` for internal submodules.

import { test, expect } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";

const REPO_ROOT = process.cwd();
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(
        path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js")
      )
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");
const CLI_PATH = path.join(DINOU_ROOT, "cli.js");

function removeDirSafe(dirPath: string) {
  try {
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 80,
    });
  } catch {}
}

function createFixtureDir(prefix: string) {
  const inRepoTmpBase = path.join(REPO_ROOT, ".dinou");
  try {
    fs.mkdirSync(inRepoTmpBase, { recursive: true });
    return fs.mkdtempSync(path.join(inRepoTmpBase, prefix));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }
}

function writeDinouShim(tmpApp: string) {
  const dinouShimDir = path.join(tmpApp, "node_modules", "dinou");
  fs.mkdirSync(dinouShimDir, { recursive: true });
  const relTo = (relPath: string) => {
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
        version: "10.1.0",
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

async function getFreePortPair() {
  const getPort = () =>
    new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        srv.close((err) => (err ? reject(err) : resolve(port)));
      });
      srv.on("error", reject);
    });
  const port = await getPort();
  let hmrPort = await getPort();
  while (hmrPort === port) {
    hmrPort = await getPort();
  }
  return { port, hmrPort };
}

function killProcessTree(child: ReturnType<typeof spawn> | null) {
  if (!child) return;
  if (child.exitCode === null && child.pid) {
    try {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(child.pid), "/f", "/t"], {
          stdio: "ignore",
          timeout: 5000,
        });
      } else {
        try {
          process.kill(-child.pid, "SIGTERM");
        } catch {}
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    } catch {}
  }
  try {
    child.stdout?.destroy();
  } catch {}
  try {
    child.stderr?.destroy();
  } catch {}
  try {
    child.unref?.();
  } catch {}
}

function writeFileWithFreshMtime(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  const future = new Date(Date.now() + 150);
  try {
    fs.utimesSync(filePath, future, future);
  } catch {}
}

/**
 * Creates a clean Dinou app with ZERO "use client" and ZERO "use server" files in src/.
 * This forces esbuild `ctxA` (`splitting: true`) to keep `react-server-dom-webpack/server.edge`
 * merged in one initial chunk until the first "use client" file is added dynamically during `dinou dev`.
 */
function createPureRscApp(tmpApp: string) {
  fs.mkdirSync(path.join(tmpApp, "src"), { recursive: true });
  writeDinouShim(tmpApp);

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "hmr-rsc-singleton-app", type: "module" }, null, 2)
  );
  fs.writeFileSync(
    path.join(tmpApp, "dinou.config.mjs"),
    `export default { plugins: [] };\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/layout.tsx"),
    `import type { ReactNode } from "react";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <title>RSC Renderer Singularity Test</title>
      </head>
      <body>{children}</body>
    </html>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    `export default async function Page() {
  return (
    <main data-testid="rsc-root">
      <h1 data-testid="rsc-heading">hello-initial</h1>
    </main>
  );
}
`
  );
}

/**
 * Creates a Dinou app depending on a local third-party hybrid RSC+RCC npm package
 * modeled after `react-enhanced-suspense` v6:
 *   dist/esm/index.js          (no "use client")
 *     -> dist/esm/dispatcher.js (no "use client")
 *        -> dist/esm/server-part.js (pure RSC calling React.use(promise))
 *        -> dist/esm/client-part.js ("use client" using useState)
 */
function createHybridPackageApp(tmpApp: string) {
  fs.mkdirSync(path.join(tmpApp, "src"), { recursive: true });
  writeDinouShim(tmpApp);

  const pkgDir = path.join(tmpApp, "node_modules", "fake-hybrid-rsc-pkg");
  const esmDir = path.join(pkgDir, "dist", "esm");
  fs.mkdirSync(esmDir, { recursive: true });

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify(
      {
        name: "hybrid-rsc-pkg-e2e-app",
        version: "1.0.0",
        type: "module",
        dependencies: {
          "fake-hybrid-rsc-pkg": "1.0.0",
        },
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(tmpApp, "dinou.config.mjs"),
    `export default { plugins: [] };\n`
  );

  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify(
      {
        name: "fake-hybrid-rsc-pkg",
        version: "1.0.0",
        type: "module",
        module: "./dist/esm/index.js",
        main: "./dist/esm/index.js",
        peerDependencies: {
          react: "^19.0.0",
        },
        exports: {
          ".": {
            import: "./dist/esm/index.js",
            default: "./dist/esm/index.js",
          },
        },
      },
      null,
      2
    )
  );

  fs.writeFileSync(
    path.join(esmDir, "index.js"),
    `export { HybridSuspense } from "./dispatcher.js";\n`
  );
  fs.writeFileSync(
    path.join(esmDir, "dispatcher.js"),
    `import { createElement } from "react";
import { HybridServerPart } from "./server-part.js";
import { HybridClientPart } from "./client-part.js";

export function HybridSuspense(props) {
  if (props.mode === "client") {
    return createElement(HybridClientPart, { label: props.label });
  }
  return createElement(HybridServerPart, { dataPromise: props.dataPromise });
}
`
  );
  fs.writeFileSync(
    path.join(esmDir, "server-part.js"),
    `import { createElement, use } from "react";

export function HybridServerPart({ dataPromise }) {
  const resolved = use(dataPromise);
  return createElement("div", { "data-testid": "hybrid-rsc-val" }, resolved);
}
`
  );
  fs.writeFileSync(
    path.join(esmDir, "client-part.js"),
    `"use client";
import { createElement, useState } from "react";

export function HybridClientPart({ label }) {
  const [clicks, setClicks] = useState(0);
  return createElement(
    "div",
    { "data-testid": "hybrid-client-box" },
    createElement("span", { "data-testid": "hybrid-client-label" }, label),
    createElement("span", { "data-testid": "hybrid-client-clicks" }, String(clicks)),
    createElement(
      "button",
      {
        type: "button",
        "data-testid": "hybrid-client-btn",
        onClick: () => setClicks((c) => c + 1),
      },
      "Increment Hybrid"
    )
  );
}
`
  );

  fs.writeFileSync(
    path.join(tmpApp, "src/layout.tsx"),
    `import type { ReactNode } from "react";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <title>Hybrid RSC+RCC Package E2E</title>
      </head>
      <body>{children}</body>
    </html>
  );
}
`
  );

  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    `import { Suspense } from "react";
import { HybridSuspense } from "fake-hybrid-rsc-pkg";

export default function HybridPage() {
  const asyncData = new Promise<string>((resolve) =>
    setTimeout(() => resolve("RSC_USE_RESOLVED"), 15)
  );
  return (
    <main data-testid="hybrid-page">
      <Suspense fallback={<span data-testid="hybrid-loading">loading</span>}>
        <HybridSuspense mode="server" dataPromise={asyncData} />
      </Suspense>
      <HybridSuspense mode="client" label="CLIENT_SUBMODULE_OK" />
    </main>
  );
}
`
  );
}

async function waitForDevReady(
  baseUrl: string,
  devProc: ReturnType<typeof spawn>,
  getLogs: () => string
) {
  await expect
    .poll(
      async () => {
        if (devProc.exitCode !== null) {
          throw new Error(`dev server exited early: ${getLogs()}`);
        }
        try {
          const res = await fetch(`${baseUrl}/__DINOU_STATUS_PLAYWRIGHT__`);
          if (!res.ok) return false;
          const json: any = await res.json();
          return Boolean(json?.isReady);
        } catch {
          return false;
        }
      },
      { timeout: 60000, intervals: [300] }
    )
    .toBe(true);
}

async function waitForProdReady(
  baseUrl: string,
  proc: ReturnType<typeof spawn>,
  getLogs: () => string
) {
  await expect
    .poll(
      async () => {
        if (proc.exitCode !== null) {
          throw new Error(`prod server exited early: ${getLogs()}`);
        }
        try {
          const res = await fetch(`${baseUrl}/__DINOU_STATUS_PLAYWRIGHT__`);
          if (res.ok) {
            const json: any = await res.json();
            return Boolean(json?.isReady);
          }
          const home = await fetch(`${baseUrl}/`);
          return home.status > 0;
        } catch {
          return false;
        }
      },
      { timeout: 60000, intervals: [300] }
    )
    .toBe(true);
}

test.describe("🔥 Dev HMR RSC Renderer Singularity & Hybrid RSC+RCC npm Package Regression Suite", () => {
  test("Bug 1 — dinou dev HMR incremental rebuild (0 -> 1 -> 0 'use client' chunk split) does NOT throw 'Currently React only supports one RSC renderer at a time.'", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Standalone dev HMR regression suite runs in chromium to keep CI fast"
    );
    test.setTimeout(180000);

    const tmpApp = createFixtureDir("tmp-bug1-rsc-renderer-");
    const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
    fs.mkdirSync(swcCacheDir, { recursive: true });
    let devProc: ReturnType<typeof spawn> | null = null;
    let logs = "";

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      createPureRscApp(tmpApp);
      const { port, hmrPort } = await getFreePortPair();
      const baseUrl = `http://localhost:${port}`;

      devProc = spawn(process.execPath, [CLI_PATH, "dev:esbuild"], {
        cwd: tmpApp,
        detached: process.platform !== "win32",
        env: {
          ...process.env,
          PORT: String(port),
          HMR_PORT: String(hmrPort),
          SWC_NATIVE_BINDING_CACHE: swcCacheDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      devProc.stdout?.on("data", (d) => (logs += d.toString()));
      devProc.stderr?.on("data", (d) => (logs += d.toString()));

      await waitForDevReady(baseUrl, devProc, () => logs);

      // Step 1: Initial GET / executes RequestInstance in initial combined chunk,
      // binding ReactSharedInternalsServer.A = DefaultAsyncDispatcher_1.
      const res1 = await fetch(`${baseUrl}/`);
      const html1 = await res1.text();
      expect(res1.status, `Initial GET / failed.\nLogs:\n${logs}`).toBe(200);
      expect(html1).toContain("hello-initial");

      await page.goto(baseUrl);
      await page.waitForSelector('body[data-hydrated="true"]', {
        state: "attached",
        timeout: 20000,
      });
      await expect(page.getByTestId("rsc-heading")).toHaveText("hello-initial");

      // Step 2: While dinou dev is still running (DO NOT restart), add the FIRST "use client"
      // file in src/ and import it from src/page.tsx -> forces ctxA to split
      // react-server-dom-webpack/server.edge into a new chunk hash while react.react-server stays cached.
      const logCursor1 = logs.length;
      const counterPath = path.join(tmpApp, "src/components/counter.tsx");
      const pagePath = path.join(tmpApp, "src/page.tsx");

      writeFileWithFreshMtime(
        counterPath,
        `"use client";

import { useState } from "react";

export function Counter() {
  const [n, setN] = useState(0);
  return (
    <button
      type="button"
      data-testid="counter-btn"
      onClick={() => setN((v) => v + 1)}
    >
      Counter OK:{n}
    </button>
  );
}
`
      );
      writeFileWithFreshMtime(
        pagePath,
        `import { Counter } from "./components/counter";

export default function Page() {
  return (
    <main data-testid="rsc-root">
      <h1 data-testid="rsc-heading">rebuilt-with-client</h1>
      <Counter />
    </main>
  );
}
`
      );

      // Wait for structural rebuild to finish
      await expect
        .poll(() => logs.slice(logCursor1).includes("Rebuilt in"), {
          timeout: 45000,
          intervals: [250, 500],
        })
        .toBe(true);

      // Step 3: GET / after chunk-splitting HMR rebuild MUST succeed (HTTP 200) with zero
      // "Currently React only supports one RSC renderer at a time." error!
      const res2 = await fetch(`${baseUrl}/`);
      const html2 = await res2.text();
      expect(
        logs,
        `Detected duplicate RSC renderer crash in dev server logs!`
      ).not.toContain("Currently React only supports one RSC renderer at a time");
      expect(
        html2,
        `Detected duplicate RSC renderer crash in HTML response!`
      ).not.toContain("Currently React only supports one RSC renderer at a time");
      expect(
        res2.status,
        `GET / after adding first 'use client' file returned ${res2.status}.\nBody:\n${html2}\nLogs:\n${logs}`
      ).toBe(200);
      expect(html2).toContain("rebuilt-with-client");
      expect(html2).toMatch(/Counter OK:(?:<!--\s*-->)?0/);

      // Also verify live browser hydration & interactivity of the newly added Client Component
      await page.goto(baseUrl);
      await page.waitForSelector('body[data-hydrated="true"]', {
        state: "attached",
        timeout: 20000,
      });
      await expect(page.getByTestId("rsc-heading")).toHaveText(
        "rebuilt-with-client"
      );
      await expect(page.getByTestId("counter-btn")).toHaveText("Counter OK:0");
      await page.getByTestId("counter-btn").click();
      await expect(page.getByTestId("counter-btn")).toHaveText("Counter OK:1");

      // Step 4 (Reverse transition 1 -> 0): Remove the last "use client" file and revert page.tsx
      // -> esbuild merges server.edge back into the combined chunk; GET / must still succeed!
      const logCursor2 = logs.length;
      fs.unlinkSync(counterPath);
      writeFileWithFreshMtime(
        pagePath,
        `export default async function Page() {
  return (
    <main data-testid="rsc-root">
      <h1 data-testid="rsc-heading">reverted-pure-rsc</h1>
    </main>
  );
}
`
      );

      await expect
        .poll(() => logs.slice(logCursor2).includes("Rebuilt in"), {
          timeout: 45000,
          intervals: [250, 500],
        })
        .toBe(true);

      const res3 = await fetch(`${baseUrl}/`);
      const html3 = await res3.text();
      expect(logs).not.toContain(
        "Currently React only supports one RSC renderer at a time"
      );
      expect(html3).not.toContain(
        "Currently React only supports one RSC renderer at a time"
      );
      expect(
        res3.status,
        `GET / after deleting last 'use client' file returned ${res3.status}.\nBody:\n${html3}\nLogs:\n${logs}`
      ).toBe(200);
      expect(html3).toContain("reverted-pure-rsc");

      expect(pageErrors).toEqual([]);
    } finally {
      killProcessTree(devProc);
      await new Promise((r) => setTimeout(r, 400));
      removeDirSafe(tmpApp);
    }
  });

  test("Bugs 2 & 3 — dinou dev:esbuild renders and hydrates hybrid RSC+RCC npm package (React.use() in RSC + internal 'use client' submodule)", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Standalone dev hybrid package suite runs in chromium to keep CI fast"
    );
    test.setTimeout(180000);

    const tmpApp = createFixtureDir("tmp-bug2-3-hybrid-dev-");
    const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
    fs.mkdirSync(swcCacheDir, { recursive: true });
    let devProc: ReturnType<typeof spawn> | null = null;
    let logs = "";

    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });

    try {
      createHybridPackageApp(tmpApp);
      const { port, hmrPort } = await getFreePortPair();
      const baseUrl = `http://localhost:${port}`;

      devProc = spawn(process.execPath, [CLI_PATH, "dev:esbuild"], {
        cwd: tmpApp,
        detached: process.platform !== "win32",
        env: {
          ...process.env,
          PORT: String(port),
          HMR_PORT: String(hmrPort),
          SWC_NATIVE_BINDING_CACHE: swcCacheDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      devProc.stdout?.on("data", (d) => (logs += d.toString()));
      devProc.stderr?.on("data", (d) => (logs += d.toString()));

      await waitForDevReady(baseUrl, devProc, () => logs);

      // Verify SSR HTML response (both React.use() RSC branch & internal 'use client' branch)
      const res = await fetch(`${baseUrl}/`);
      const html = await res.text();
      expect(
        res.status,
        `GET / failed in dev:esbuild.\nHTML:\n${html}\nLogs:\n${logs}`
      ).toBe(200);
      expect(html).toContain("RSC_USE_RESOLVED");
      expect(html).toContain("CLIENT_SUBMODULE_OK");

      // Verify real browser hydration & interactive state in internal 'use client' submodule
      await page.goto(baseUrl);
      await page.waitForSelector('body[data-hydrated="true"]', {
        state: "attached",
        timeout: 20000,
      });
      await expect(page.getByTestId("hybrid-rsc-val")).toHaveText(
        "RSC_USE_RESOLVED",
        { timeout: 15000 }
      );
      await expect(page.getByTestId("hybrid-client-label")).toHaveText(
        "CLIENT_SUBMODULE_OK"
      );
      await expect(page.getByTestId("hybrid-client-clicks")).toHaveText("0");
      await page.getByTestId("hybrid-client-btn").click();
      await expect(page.getByTestId("hybrid-client-clicks")).toHaveText("1");

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    } finally {
      killProcessTree(devProc);
      await new Promise((r) => setTimeout(r, 400));
      removeDirSafe(tmpApp);
    }
  });

  for (const bundler of ["esbuild", "rollup", "webpack"] as const) {
    test(`Bug 2 — production build:node:${bundler} renders and hydrates hybrid RSC+RCC npm package with internal 'use client' submodule`, async ({
      page,
      browserName,
    }) => {
      test.skip(
        browserName !== "chromium",
        "Standalone production hybrid package matrix runs in chromium to keep CI fast"
      );
      test.setTimeout(180000);

      const tmpApp = createFixtureDir(`tmp-bug2-hybrid-prod-${bundler}-`);
      const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
      fs.mkdirSync(swcCacheDir, { recursive: true });
      let serverProc: ReturnType<typeof spawn> | null = null;
      let logs = "";

      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });

      try {
        createHybridPackageApp(tmpApp);

        const buildRes = spawnSync(
          process.execPath,
          [CLI_PATH, `build:node:${bundler}`],
          {
            cwd: tmpApp,
            encoding: "utf8",
            env: {
              ...process.env,
              SWC_NATIVE_BINDING_CACHE: swcCacheDir,
            },
            timeout: 120000,
          }
        );
        expect(
          buildRes.status,
          `build:node:${bundler} failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
        ).toBe(0);

        const { port } = await getFreePortPair();
        const baseUrl = `http://127.0.0.1:${port}`;
        serverProc = spawn(
          process.execPath,
          [CLI_PATH, `start:node:${bundler}`],
          {
            cwd: tmpApp,
            detached: process.platform !== "win32",
            env: {
              ...process.env,
              PORT: String(port),
              NODE_ENV: "production",
            },
            stdio: ["ignore", "pipe", "pipe"],
          }
        );
        serverProc.stdout?.on("data", (d) => (logs += d.toString()));
        serverProc.stderr?.on("data", (d) => (logs += d.toString()));

        await waitForProdReady(baseUrl, serverProc, () => logs);

        const res = await fetch(`${baseUrl}/`);
        const html = await res.text();
        expect(
          res.status,
          `GET / failed in prod (${bundler}).\nHTML:\n${html}\nLogs:\n${logs}`
        ).toBe(200);
        expect(html).toContain("RSC_USE_RESOLVED");
        expect(html).toContain("CLIENT_SUBMODULE_OK");

        await page.goto(baseUrl);
        await page.waitForSelector('body[data-hydrated="true"]', {
          state: "attached",
          timeout: 20000,
        });
        await expect(page.getByTestId("hybrid-rsc-val")).toHaveText(
          "RSC_USE_RESOLVED",
          { timeout: 15000 }
        );
        await expect(page.getByTestId("hybrid-client-label")).toHaveText(
          "CLIENT_SUBMODULE_OK"
        );
        await expect(page.getByTestId("hybrid-client-clicks")).toHaveText("0");
        await page.getByTestId("hybrid-client-btn").click();
        await expect(page.getByTestId("hybrid-client-clicks")).toHaveText("1");

        expect(pageErrors).toEqual([]);
        expect(consoleErrors).toEqual([]);
      } finally {
        killProcessTree(serverProc);
        await new Promise((r) => setTimeout(r, 400));
        removeDirSafe(tmpApp);
      }
    });
  }
});
