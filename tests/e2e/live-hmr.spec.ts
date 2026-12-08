// tests/e2e/live-hmr.spec.ts
// Series Z — Phase 1 — Stage 4 (Check #Z4 — Part A Browser E2E):
// Real-browser Live File-Edit HMR & React Fast Refresh state preservation (`count === 42`)
// across Esbuild, Rollup, and Webpack dev servers.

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
        version: "10.0.7",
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
  fs.writeFileSync(filePath, content, "utf8");
  const future = new Date(Date.now() + 100);
  try {
    fs.utimesSync(filePath, future, future);
  } catch {}
}

function createBrowserHmrApp(tmpApp: string) {
  fs.mkdirSync(path.join(tmpApp, "src"), { recursive: true });
  writeDinouShim(tmpApp);

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "z4-browser-hmr-app", type: "module" }, null, 2)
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
        <title>Z4 Browser HMR</title>
        <link rel="stylesheet" href="/styles.css" />
      </head>
      <body>{children}</body>
    </html>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/hmr.module.css"),
    `.box {\n  color: rgb(255, 0, 0);\n}\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/hmr-actions.ts"),
    `"use server";\n\nexport async function hmrAction() {\n  return "action-v1";\n}\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/hmr-client.tsx"),
    `"use client";

import { useState } from "react";
import { hmrAction } from "./hmr-actions";

export default function HmrClientCounter() {
  const [count, setCount] = useState(0);
  const [actVal, setActVal] = useState("idle");
  return (
    <div data-testid="z4-client">
      <span data-testid="z4-client-label">CLIENT_LABEL_V1</span>
      <span data-testid="z4-client-count">{count}</span>
      <button type="button" data-testid="z4-set-42" onClick={() => setCount(42)}>
        Set 42
      </button>
      <button
        type="button"
        data-testid="z4-run-action"
        onClick={async () => setActVal(await hmrAction())}
      >
        Run Action
      </button>
      <span data-testid="z4-action-val">{actVal}</span>
    </div>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/page_functions.ts"),
    `export const dynamic = true;\nexport async function getProps() {\n  return { banner: "PF_V1" };\n}\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    `import styles from "./hmr.module.css";
import HmrClientCounter from "./hmr-client";

export default function HmrPage({ banner }: { banner?: string }) {
  return (
    <main data-testid="z4-page">
      <h1 data-testid="z4-server-token">SERVER_TOKEN_V1</h1>
      <div data-testid="z4-pf-banner">{banner || "none"}</div>
      <div data-testid="z4-css-box" className={styles.box}>Styled Box</div>
      <HmrClientCounter />
    </main>
  );
}
`
  );
}

test.describe("🔥 Series Z — Phase 1 — Stage 4 (Check #Z4): Real-Browser Live HMR & Fast Refresh Across All 3 Bundlers", () => {
  for (const bundler of ["esbuild", "rollup", "webpack"] as const) {
    test(`Live File-Edit HMR & Fast Refresh (${bundler}): state preservation (42), Server Component, CSS Module value & class rename, 'use server' edit + new export & syntax-error recovery`, async ({
      page,
      browserName,
    }) => {
      test.skip(
        browserName !== "chromium",
        "Standalone live HMR bundler matrix runs in chromium to keep CI fast"
      );
      test.setTimeout(180000);

      const tmpApp = createFixtureDir(`tmp-z4-browser-hmr-${bundler}-`);
      const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
      fs.mkdirSync(swcCacheDir, { recursive: true });
      let devProc: ReturnType<typeof spawn> | null = null;
      let logs = "";

      try {
        createBrowserHmrApp(tmpApp);
        const { port, hmrPort } = await getFreePortPair();
        const baseUrl = `http://localhost:${port}`;

        devProc = spawn(process.execPath, [CLI_PATH, `dev:${bundler}`], {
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

        // Wait until dev server is ready
        await expect
          .poll(
            async () => {
              if (devProc && devProc.exitCode !== null) {
                throw new Error(`dev:${bundler} exited early: ${logs}`);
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

        await page.goto(baseUrl);
        await page.waitForSelector('body[data-hydrated="true"]', {
          state: "attached",
          timeout: 20000,
        });
        await expect(page.getByTestId("z4-server-token")).toHaveText("SERVER_TOKEN_V1");
        await expect(page.getByTestId("z4-client-label")).toHaveText("CLIENT_LABEL_V1");
        await expect(page.getByTestId("z4-pf-banner")).toHaveText("PF_V1");

        // Give HMR WS client a brief moment to complete handshake
        await page.waitForTimeout(500);

        const pagePath = path.join(tmpApp, "src/page.tsx");
        const clientPath = path.join(tmpApp, "src/hmr-client.tsx");
        const cssPath = path.join(tmpApp, "src/hmr.module.css");
        const actionsPath = path.join(tmpApp, "src/hmr-actions.ts");

        // 1. Client Component Fast Refresh: set counter to 42, edit label on disk
        await page.getByTestId("z4-set-42").click();
        await expect(page.getByTestId("z4-client-count")).toHaveText("42");

        writeFileWithFreshMtime(
          clientPath,
          fs.readFileSync(clientPath, "utf8").replace("CLIENT_LABEL_V1", "CLIENT_LABEL_V2")
        );
        await expect(page.getByTestId("z4-client-label")).toHaveText(
          "CLIENT_LABEL_V2",
          { timeout: 30000 }
        );
        if (bundler !== "webpack") {
          // Esbuild & Rollup perform true React Fast Refresh preserving React state = 42!
          await expect(page.getByTestId("z4-client-count")).toHaveText("42");
        } else {
          // Re-set to 42 on Webpack after its client-change reload so Server Component rsc-update below proves state retention!
          await page.waitForSelector('body[data-hydrated="true"]', {
            state: "attached",
            timeout: 15000,
          });
          await page.getByTestId("z4-set-42").click();
          await expect(page.getByTestId("z4-client-count")).toHaveText("42");
        }

        // 2. Server Component live edit -> updates DOM automatically with ZERO full reload (count stays 42!)
        writeFileWithFreshMtime(
          pagePath,
          fs.readFileSync(pagePath, "utf8").replace("SERVER_TOKEN_V1", "SERVER_TOKEN_V2")
        );
        await expect(page.getByTestId("z4-server-token")).toHaveText(
          "SERVER_TOKEN_V2",
          { timeout: 30000 }
        );
        await expect(page.getByTestId("z4-client-count")).toHaveText("42");

        // 3. CSS Module live edit: (3A) color value change + (3B) class export rename verified via computed CSS
        // Use Playwright's web-first `toHaveCSS` (navigation-safe across full HMR reloads triggered by class renames;
        // raw `expect.poll(() => locator.evaluate(...))` aborts immediately on `Execution context was destroyed`).
        await expect(page.getByTestId("z4-css-box")).toHaveCSS(
          "color",
          "rgb(255, 0, 0)",
          { timeout: 15000 }
        );

        writeFileWithFreshMtime(cssPath, `.box {\n  color: rgb(0, 128, 0);\n}\n`);
        await expect(page.getByTestId("z4-css-box")).toHaveCSS(
          "color",
          "rgb(0, 128, 0)",
          { timeout: 30000 }
        );

        // 3B: Rename class `.box` -> `.boxRenamed` and update `page.tsx`
        writeFileWithFreshMtime(
          cssPath,
          `.boxRenamed {\n  color: rgb(12, 34, 56);\n}\n`
        );
        writeFileWithFreshMtime(
          pagePath,
          fs.readFileSync(pagePath, "utf8").replace("styles.box", "styles.boxRenamed")
        );
        await expect(page.getByTestId("z4-css-box")).toHaveCSS(
          "color",
          "rgb(12, 34, 56)",
          { timeout: 30000 }
        );

        // 4. "use server" live edit: invoke initial action -> edit return value & add brand-new export -> invoke BOTH!
        // Note: CSS Module class renames and new Server Function exports trigger full HMR reloads.
        // Wait for hydration (`body[data-hydrated="true"]`) and poll the click so an unhydrated SSR paint
        // or a two-batch Windows chokidar reload settling mid-click never leaves the button click dropped.
        const clickActionAndExpect = async (
          buttonTestId: string,
          expectedText: string
        ) => {
          await expect
            .poll(
              async () => {
                try {
                  await page.waitForSelector('body[data-hydrated="true"]', {
                    state: "attached",
                    timeout: 5000,
                  });
                  const current = await page
                    .getByTestId("z4-action-val")
                    .textContent();
                  if (current === expectedText) return current;
                  await page.getByTestId(buttonTestId).click({ timeout: 3000 });
                  await page.waitForTimeout(250);
                  return await page.getByTestId("z4-action-val").textContent();
                } catch (err) {
                  return `ERR: ${err instanceof Error ? err.message : String(err)}`;
                }
              },
              { timeout: 30000, intervals: [300, 500, 800] }
            )
            .toBe(expectedText);
        };

        await clickActionAndExpect("z4-run-action", "action-v1");

        writeFileWithFreshMtime(
          actionsPath,
          `"use server";\n\nexport async function hmrAction() {\n  return "action-v2";\n}\n\nexport async function hmrActionAdded() {\n  return "added-v2";\n}\n`
        );
        writeFileWithFreshMtime(
          clientPath,
          `"use client";

import { useState } from "react";
import { hmrAction, hmrActionAdded } from "./hmr-actions";

export default function HmrClientCounter() {
  const [count, setCount] = useState(0);
  const [actVal, setActVal] = useState("idle");
  return (
    <div data-testid="z4-client">
      <span data-testid="z4-client-label">CLIENT_LABEL_V3</span>
      <span data-testid="z4-client-count">{count}</span>
      <button type="button" data-testid="z4-set-42" onClick={() => setCount(42)}>
        Set 42
      </button>
      <button
        type="button"
        data-testid="z4-run-action"
        onClick={async () => setActVal(await hmrAction())}
      >
        Run Action
      </button>
      <button
        type="button"
        data-testid="z4-run-added"
        onClick={async () => setActVal(await hmrActionAdded())}
      >
        Run Added
      </button>
      <span data-testid="z4-action-val">{actVal}</span>
    </div>
  );
}
`
        );

        await expect(page.getByTestId("z4-run-added")).toBeVisible({
          timeout: 35000,
        });
        await clickActionAndExpect("z4-run-action", "action-v2");
        await clickActionAndExpect("z4-run-added", "added-v2");

        // 5. Intentional syntax error -> dev server survives -> restore valid code -> browser recovers!
        const validPage = fs.readFileSync(pagePath, "utf8");
        writeFileWithFreshMtime(
          pagePath,
          `export default function Broken( { return <div><<<BROKEN; }\n`
        );
        await page.waitForTimeout(1500);
        expect(devProc.exitCode).toBeNull();

        writeFileWithFreshMtime(
          pagePath,
          validPage.replace("SERVER_TOKEN_V2", "RECOVERED_V3")
        );
        await expect(page.getByTestId("z4-server-token")).toHaveText(
          "RECOVERED_V3",
          { timeout: 35000 }
        );
      } finally {
        killProcessTree(devProc);
        await new Promise((r) => setTimeout(r, 400));
        removeDirSafe(tmpApp);
      }
    });
  }
});

function createCrossRouteHmrApp(tmpApp: string) {
  fs.mkdirSync(path.join(tmpApp, "src/hmr-cross-route/@sidebar"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(tmpApp, "src/hmr-cross-route/a"), {
    recursive: true,
  });
  fs.mkdirSync(path.join(tmpApp, "src/hmr-cross-route/b"), {
    recursive: true,
  });
  writeDinouShim(tmpApp);

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "z4-cross-route-hmr-app", type: "module" }, null, 2)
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
        <title>Cross-Route HMR</title>
      </head>
      <body>{children}</body>
    </html>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    `import { Link } from "dinou";
export default function RootHomePage() {
  return (
    <main data-testid="root-home">
      <h1>ROOT_HOME</h1>
      <Link href="/hmr-cross-route/a" data-testid="root-to-a">
        Go to Cross-Route A
      </Link>
    </main>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/hmr-cross-route/layout-probe.tsx"),
    `"use client";

import { useEffect, useState } from "react";

let nextMountSeq = 0;

export default function LayoutStateProbe() {
  const [mountId, setMountId] = useState("pending");
  const [count, setCount] = useState(0);
  useEffect(() => {
    setMountId("m-" + (++nextMountSeq));
  }, []);
  return (
    <div data-testid="layout-probe">
      <span id="layout-mount-id" data-testid="layout-mount-id">
        {mountId}
      </span>
      <span id="layout-counter" data-testid="layout-counter">
        {count}
      </span>
      <button
        type="button"
        id="layout-inc"
        data-testid="layout-inc"
        onClick={() => setCount((c) => c + 1)}
      >
        Inc Layout Counter
      </button>
    </div>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/hmr-cross-route/layout_functions.ts"),
    `export async function getProps() {
  return { banner: "LAYOUT_V1" };
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/hmr-cross-route/@sidebar/page.tsx"),
    `export default function SidebarSlot() {
  return <aside data-testid="sidebar-token">SIDEBAR_V1</aside>;
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/hmr-cross-route/layout.tsx"),
    `import type { ReactNode } from "react";
import { Link } from "dinou";
import LayoutStateProbe from "./layout-probe";

export default function CrossRouteLayout({
  children,
  sidebar,
  banner,
}: {
  children: ReactNode;
  sidebar?: ReactNode;
  banner?: string;
}) {
  return (
    <section data-testid="cross-layout">
      <div data-testid="layout-banner">{banner || "none"}</div>
      <LayoutStateProbe />
      {sidebar}
      <nav>
        <Link href="/" data-testid="nav-root">
          Root
        </Link>
        <Link href="/hmr-cross-route/a" data-testid="nav-a">
          Page A
        </Link>
        <Link href="/hmr-cross-route/b" data-testid="nav-b">
          Page B
        </Link>
      </nav>
      <div data-testid="cross-children">{children}</div>
    </section>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/hmr-cross-route/a/page.tsx"),
    `export default function PageA() {
  return <article data-testid="page-a-token">PAGE_A_V1</article>;
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/hmr-cross-route/b/page.tsx"),
    `export default function PageB() {
  return <article data-testid="page-b-token">PAGE_B_V1</article>;
}
`
  );
}

test.describe("🔥 v10.1.0 Dev HMR Regression: Cross-Route pageCache & layoutCache Invalidation Across All 3 Bundlers", () => {
  for (const bundler of ["esbuild", "rollup", "webpack"] as const) {
    test(`Cross-route rsc-update (${bundler}): visited pageCache, hover-prefetched pageCache, layout_functions.ts & @slot/page.tsx`, async ({
      page,
      browserName,
    }) => {
      test.skip(
        browserName !== "chromium",
        "Standalone live HMR bundler matrix runs in chromium to keep CI fast"
      );
      test.setTimeout(180000);

      const tmpApp = createFixtureDir(`tmp-v10-1-0-cross-hmr-${bundler}-`);
      const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
      fs.mkdirSync(swcCacheDir, { recursive: true });
      let devProc: ReturnType<typeof spawn> | null = null;
      let logs = "";

      const pageErrors: string[] = [];
      const hydrationErrors: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error") {
          const text = msg.text();
          if (/hydrat|418|425|did not match/i.test(text)) {
            hydrationErrors.push(text);
          }
        }
      });

      try {
        createCrossRouteHmrApp(tmpApp);
        const { port, hmrPort } = await getFreePortPair();
        const baseUrl = `http://localhost:${port}`;

        devProc = spawn(process.execPath, [CLI_PATH, `dev:${bundler}`], {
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

        await expect
          .poll(
            async () => {
              if (devProc && devProc.exitCode !== null) {
                throw new Error(`dev:${bundler} exited early: ${logs}`);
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

        const pageAPath = path.join(tmpApp, "src/hmr-cross-route/a/page.tsx");
        const layoutFnPath = path.join(
          tmpApp,
          "src/hmr-cross-route/layout_functions.ts"
        );
        const sidebarPath = path.join(
          tmpApp,
          "src/hmr-cross-route/@sidebar/page.tsx"
        );

        const hasPageCacheKey = (targetPath: string) =>
          page.evaluate((p) => {
            const cache = (window as any).__DINOU_PAGE_CACHE__;
            if (!cache || typeof cache.keys !== "function") return false;
            return Array.from(cache.keys() as Iterable<string>).some(
              (k) => k === p || k.startsWith(p + "?")
            );
          }, targetPath);

        const hasLayoutCacheKey = (fragment: string) =>
          page.evaluate((frag) => {
            const cache = (window as any).__DINOU_LAYOUT_CACHE__;
            if (!cache || typeof cache.keys !== "function") return false;
            return Array.from(cache.keys() as Iterable<string>).some((k) =>
              k.includes(frag)
            );
          }, fragment);

        // =====================================================================
        // Scenario 1: Cross-route Server Component edit (visited pageCache)
        // =====================================================================
        await page.goto(`${baseUrl}/hmr-cross-route/a`);
        await page.waitForSelector('body[data-hydrated="true"]', {
          state: "attached",
          timeout: 20000,
        });
        await expect(page.getByTestId("page-a-token")).toHaveText("PAGE_A_V1");
        await expect(page.getByTestId("layout-banner")).toHaveText("LAYOUT_V1");
        await expect(page.getByTestId("sidebar-token")).toHaveText("SIDEBAR_V1");
        await expect(page.getByTestId("layout-mount-id")).not.toHaveText(
          "pending"
        );
        await page.waitForTimeout(500);

        const initialMountId = (
          await page.getByTestId("layout-mount-id").textContent()
        )?.trim();
        expect(initialMountId).toBeTruthy();

        await page.getByTestId("layout-inc").click();
        await expect(page.getByTestId("layout-counter")).toHaveText("1");

        // Soft-navigate to /b; /a remains warm in pageCache as a static route
        await page.getByTestId("nav-b").click();
        await expect(page.getByTestId("page-b-token")).toHaveText("PAGE_B_V1");
        await page.mouse.move(1, 1);
        expect(await hasPageCacheKey("/hmr-cross-route/a")).toBe(true);

        // Mark window to prove no full F5 reload occurs during rsc-update
        await page.evaluate(() => {
          (window as any).__HMR_SENTINEL__ = "s1-alive";
        });

        // Edit /a/page.tsx while currently viewing /b
        const refreshB1 = page.waitForResponse(
          (res) =>
            res.url().includes("/____rsc_page____/hmr-cross-route/b") &&
            res.status() === 200,
          { timeout: 30000 }
        );
        writeFileWithFreshMtime(
          pageAPath,
          fs.readFileSync(pageAPath, "utf8").replace("PAGE_A_V1", "PAGE_A_V2")
        );
        await refreshB1;

        // Cached /a entry must be evicted while active layout state is preserved
        expect(await hasPageCacheKey("/hmr-cross-route/a")).toBe(false);
        await expect(page.getByTestId("layout-mount-id")).toHaveText(
          initialMountId!
        );
        await expect(page.getByTestId("layout-counter")).toHaveText("1");
        expect(
          await page.evaluate(() => (window as any).__HMR_SENTINEL__)
        ).toBe("s1-alive");

        // Soft-navigate back to /a via <Link> (NO F5!) -> must render PAGE_A_V2
        await page.getByTestId("nav-a").click();
        await expect(page.getByTestId("page-a-token")).toHaveText("PAGE_A_V2", {
          timeout: 15000,
        });
        await expect(page.getByTestId("layout-mount-id")).toHaveText(
          initialMountId!
        );
        await expect(page.getByTestId("layout-counter")).toHaveText("1");

        // =====================================================================
        // Scenario 2: Hover-prefetched route edit (prefetched pageCache)
        // =====================================================================
        // Move cursor off nav-a before reloading so the new page doesn't auto-hover nav-a
        await page.mouse.move(1, 1);
        await page.goto(`${baseUrl}/hmr-cross-route/b`);
        await page.waitForSelector('body[data-hydrated="true"]', {
          state: "attached",
          timeout: 20000,
        });
        await expect(page.getByTestId("page-b-token")).toHaveText("PAGE_B_V1");
        await page.waitForTimeout(500);

        // /a has never been visited in this fresh load
        expect(await hasPageCacheKey("/hmr-cross-route/a")).toBe(false);

        // Hover <Link href="/hmr-cross-route/a"> to populate pageCache via prefetch
        const prefetchARes = page.waitForResponse(
          (res) =>
            res.url().includes("/____rsc_page____/hmr-cross-route/a") &&
            res.status() === 200,
          { timeout: 15000 }
        );
        await page.getByTestId("nav-a").hover();
        await prefetchARes;
        await page.mouse.move(1, 1);
        expect(await hasPageCacheKey("/hmr-cross-route/a")).toBe(true);

        // Edit /a/page.tsx while still on /b -> prefetched /a entry must be evicted
        const refreshB2 = page.waitForResponse(
          (res) =>
            res.url().includes("/____rsc_page____/hmr-cross-route/b") &&
            res.status() === 200,
          { timeout: 30000 }
        );
        writeFileWithFreshMtime(
          pageAPath,
          fs.readFileSync(pageAPath, "utf8").replace("PAGE_A_V2", "PAGE_A_V3")
        );
        await refreshB2;

        expect(await hasPageCacheKey("/hmr-cross-route/a")).toBe(false);

        // Click <Link href="/hmr-cross-route/a"> -> must render PAGE_A_V3 (not stale PAGE_A_V2)
        await page.getByTestId("nav-a").click();
        await expect(page.getByTestId("page-a-token")).toHaveText("PAGE_A_V3", {
          timeout: 15000,
        });

        // =====================================================================
        // Scenario 3: layout_functions.ts & @sidebar/page.tsx edits (live + cross-layout)
        // =====================================================================
        await expect(page.getByTestId("layout-banner")).toHaveText("LAYOUT_V1");
        await expect(page.getByTestId("sidebar-token")).toHaveText("SIDEBAR_V1");

        await page.evaluate(() => {
          (window as any).__HMR_SENTINEL__ = "s3-alive";
        });

        // 3A. Live edit layout_functions.ts while viewing /hmr-cross-route/a
        writeFileWithFreshMtime(
          layoutFnPath,
          fs
            .readFileSync(layoutFnPath, "utf8")
            .replace("LAYOUT_V1", "LAYOUT_V2")
        );
        await expect(page.getByTestId("layout-banner")).toHaveText(
          "LAYOUT_V2",
          { timeout: 30000 }
        );

        // 3B. Live edit @sidebar/page.tsx while viewing /hmr-cross-route/a
        writeFileWithFreshMtime(
          sidebarPath,
          fs
            .readFileSync(sidebarPath, "utf8")
            .replace("SIDEBAR_V1", "SIDEBAR_V2")
        );
        await expect(page.getByTestId("sidebar-token")).toHaveText(
          "SIDEBAR_V2",
          { timeout: 30000 }
        );
        expect(
          await page.evaluate(() => (window as any).__HMR_SENTINEL__)
        ).toBe("s3-alive");

        // 3C. Navigate out to `/` (different layout branch), edit layout_functions.ts,
        //     then soft-navigate back to `/hmr-cross-route/a` without F5
        await page.getByTestId("nav-root").click();
        await expect(page.getByTestId("root-home")).toBeVisible({
          timeout: 15000,
        });
        await page.mouse.move(1, 1);
        expect(await hasLayoutCacheKey("/hmr-cross-route")).toBe(true);

        writeFileWithFreshMtime(
          layoutFnPath,
          fs
            .readFileSync(layoutFnPath, "utf8")
            .replace("LAYOUT_V2", "LAYOUT_V3")
        );

        // Wait for rsc-update to evict cached /hmr-cross-route layout entry
        await expect
          .poll(() => hasLayoutCacheKey("/hmr-cross-route"), {
            timeout: 30000,
            intervals: [200, 400, 600],
          })
          .toBe(false);

        expect(
          await page.evaluate(() => (window as any).__HMR_SENTINEL__)
        ).toBe("s3-alive");

        // Soft-navigate back via <Link> -> must render LAYOUT_V3 & SIDEBAR_V2
        await page.getByTestId("root-to-a").click();
        await expect(page.getByTestId("layout-banner")).toHaveText(
          "LAYOUT_V3",
          { timeout: 15000 }
        );
        await expect(page.getByTestId("sidebar-token")).toHaveText("SIDEBAR_V2");
        await expect(page.getByTestId("page-a-token")).toHaveText("PAGE_A_V3");
        expect(
          await page.evaluate(() => (window as any).__HMR_SENTINEL__)
        ).toBe("s3-alive");

        expect(pageErrors).toEqual([]);
        expect(hydrationErrors).toEqual([]);
      } finally {
        killProcessTree(devProc);
        await new Promise((r) => setTimeout(r, 400));
        removeDirSafe(tmpApp);
      }
    });
  }
});
