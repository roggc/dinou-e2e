// tests/e2e/dev-error-overlay.spec.ts
// Comprehensive real-browser Playwright E2E suite for the Dinou 10.2.0 Dev Error Overlay
// (ww-feat-error-overlay.md):
//
// Test 1 (dinou dev:esbuild — Full Two-Tier Lifecycle):
//   1A. Client syntax error -> Rose blocking modal + deduplicated console.error ->
//       F5 hydration-safe WS replay (zero React hydration errors) -> Esc minimize to pill +
//       underlying click works -> Reopen modal -> Pill × hide + F5 restore
//   1B. Multi-error pagination (← 1 / 2 →, Next/Prev & ArrowLeft/ArrowRight) across
//       Server Component (`src/page.tsx`) + Client Component (`src/counter.tsx`) ->
//       non-premature dismissal when only Server file is fixed -> full auto-dismiss on
//       fixing Client file + RSC update + Server Function still works (0 ERR_MODULE_NOT_FOUND)
//   1C. CSS syntax error (`src/app.css`) -> Rose overlay -> fix -> auto-dismiss + styles apply
//   1D. Tier 2 Amber Runtime issues: sync onClick throw + unhandled Promise rejection ->
//       non-blocking Amber pill ("2 Runtime Issues") -> modal pagination (1 / 2), cleaned stack,
//       Copy, Esc minimize, Pill × close
//   1E. Custom `error.tsx` `onCaughtError` Amber pill ("Caught by ErrorBoundary" + Component Stack)
//       vs Built-in red Dinou Dev Error screen (`data-dinou-dev-error-screen="true"`) suppression
//   1F. Real React 19 Hydration attribute diff on `/hydration-warn` -> Amber Hydration Warning pill
//       + color-coded `-`/`+` diff (no browser-extension banner for app prop)
//
// Test 2 (Cold-Start Auto-Recovery & DINOU_DEV_OVERLAY=false Opt-Out):
//   2A. Cold-start syntax error before launching `dinou dev:esbuild` -> HTTP 500 HTML with
//       "Dinou Build Error", file & code frame, zero reload loop -> fix file -> auto-reloads to HTTP 200
//   2B. `DINOU_DEV_OVERLAY=false` suppresses both Tier 1 build errors and Tier 2 runtime collectors
//
// Test 3 (Multi-Bundler Parity & Zero Production Footprint):
//   3A. Live syntax error -> overlay -> fix -> auto-dismiss on `dev:rollup` and `dev:webpack`
//   3B. Production builds (`build:node:esbuild`, `build:node:rollup`, `build:node:webpack`)
//       contain 0 occurrences of `dinou-dev-build-error-overlay` (and 0 `__DINOU_DEV_OVERLAY__` in client bundles)

import { test, expect, type Page } from "@playwright/test";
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
const OVERLAY_SELECTOR = "#dinou-dev-build-error-overlay";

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
        version: "10.2.0",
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

let writeSeq = 0;
function writeFileWithFreshMtime(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  const future = new Date(Date.now() + 200 + ++writeSeq * 120);
  try {
    fs.utimesSync(filePath, future, future);
  } catch {}
}

function collectJsFiles(dir: string, skipDirs = new Set<string>()): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      results.push(...collectJsFiles(full, skipDirs));
    } else if (/\.(?:mjs|cjs|js)$/i.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

function makeCounterSource(label: string) {
  return `"use client";

import { useState } from "react";
import { pingOverlayAction } from "./actions";

export default function CounterPanel() {
  const [count, setCount] = useState(0);
  const [sfReply, setSfReply] = useState("idle");

  return (
    <section data-testid="counter-panel">
      <span data-testid="client-marker">${label}</span>
      <span data-testid="click-count">{count}</span>
      <button
        type="button"
        data-testid="btn-inc"
        onClick={() => setCount((c) => c + 1)}
      >
        Increment
      </button>
      <button
        type="button"
        data-testid="btn-ping-sf"
        onClick={async () => {
          const out = await pingOverlayAction("recovered");
          setSfReply(out);
        }}
      >
        Ping SF
      </button>
      <span data-testid="sf-reply">{sfReply}</span>
      <button
        type="button"
        data-testid="btn-throw"
        onClick={() => {
          throw new TypeError("BoomClick");
        }}
      >
        Throw Sync Error
      </button>
      <button
        type="button"
        data-testid="btn-reject"
        onClick={() => {
          Promise.reject(new Error("AsyncBoom"));
        }}
      >
        Trigger Unhandled Rejection
      </button>
    </section>
  );
}
`;
}

function makeHomePageSource(serverLabel: string, includeLinks = false) {
  const linkImport = includeLinks ? `import { Link } from "dinou";\n` : "";
  const navLinks = includeLinks
    ? `      <nav data-testid="overlay-nav">
        <Link data-testid="link-server-crash-custom" href="/server-crash-custom">
          Server Crash Custom
        </Link>
        <Link data-testid="link-server-crash-default" href="/server-crash-default">
          Server Crash Default
        </Link>
      </nav>\n`
    : "";
  return `${linkImport}import CounterPanel from "./counter";

export default function HomePage() {
  return (
    <main data-testid="overlay-home">
      <h1 data-testid="server-marker">${serverLabel}</h1>
      <div data-testid="css-box" className="overlay-styled-box">
        CSS Probe
      </div>
${navLinks}      <CounterPanel />
    </main>
  );
}
`;
}

function createOverlayFixtureApp(
  tmpApp: string,
  opts: { includeExtraRoutes?: boolean; brokenInitialPage?: boolean } = {}
) {
  const { includeExtraRoutes = true, brokenInitialPage = false } = opts;
  fs.mkdirSync(path.join(tmpApp, "src"), { recursive: true });
  writeDinouShim(tmpApp);

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "dev-error-overlay-app", type: "module" }, null, 2)
  );
  fs.writeFileSync(
    path.join(tmpApp, "dinou.config.mjs"),
    `export default { plugins: [] };\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/app.css"),
    `.overlay-styled-box {\n  color: rgb(220, 38, 38);\n}\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/layout.tsx"),
    `import type { ReactNode } from "react";
import "./app.css";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <title>Dev Error Overlay E2E</title>
        <link rel="stylesheet" href="/styles.css" />
      </head>
      <body>{children}</body>
    </html>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/actions.ts"),
    `"use server";

export async function pingOverlayAction(tag: string) {
  return \`OVERLAY_SF_OK:\${tag}\`;
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/counter.tsx"),
    makeCounterSource("CLIENT_OK_V1")
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    brokenInitialPage
      ? `export default function BrokenColdStartPage() {\n  const coldBroken = ;\n  return <div>{coldBroken}</div>;\n}\n`
      : makeHomePageSource("SERVER_OK_V1", includeExtraRoutes)
  );

  if (includeExtraRoutes) {
    // Route with custom error.tsx -> should render custom fallback + Amber pill on render crash
    fs.mkdirSync(path.join(tmpApp, "src/caught-custom"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpApp, "src/caught-custom/crasher.tsx"),
      `"use client";

import { useState } from "react";

export default function CustomCrasher() {
  const [boom, setBoom] = useState(false);
  if (boom) {
    throw new Error("CustomBoundaryRenderBoom");
  }
  return (
    <button
      type="button"
      data-testid="btn-crash-custom"
      onClick={() => setBoom(true)}
    >
      Crash Custom Boundary
    </button>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/caught-custom/error.tsx"),
      `"use client";

export default function CustomErrorFallback({ error }: { error: Error }) {
  return (
    <section data-testid="custom-error-fallback">
      <h2>Custom Error UI</h2>
      <p data-testid="custom-error-msg">{error?.message}</p>
    </section>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/caught-custom/page.tsx"),
      `import CustomCrasher from "./crasher";

export default function CaughtCustomPage() {
  return (
    <main data-testid="caught-custom-page">
      <CustomCrasher />
    </main>
  );
}
`
    );

    // Route WITHOUT error.tsx -> should render built-in red dev screen WITHOUT redundant Amber pill
    fs.mkdirSync(path.join(tmpApp, "src/caught-default"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpApp, "src/caught-default/crasher.tsx"),
      `"use client";

import { useState } from "react";

export default function DefaultCrasher() {
  const [boom, setBoom] = useState(false);
  if (boom) {
    throw new Error("DefaultBoundaryRenderBoom");
  }
  return (
    <button
      type="button"
      data-testid="btn-crash-default"
      onClick={() => setBoom(true)}
    >
      Crash Default Boundary
    </button>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/caught-default/page.tsx"),
      `import DefaultCrasher from "./crasher";

export default function CaughtDefaultPage() {
  return (
    <main data-testid="caught-default-page">
      <DefaultCrasher />
    </main>
  );
}
`
    );

    // Route with intentional React 19 hydration attribute diff -> Amber Hydration Warning pill
    fs.mkdirSync(path.join(tmpApp, "src/hydration-warn"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpApp, "src/hydration-warn/probe.tsx"),
      `"use client";

export default function HydrationProbe() {
  const envAttr = typeof window === "undefined" ? "ssr-value" : "client-value";
  return (
    <div data-testid="hyd-probe" data-app-mismatch={envAttr}>
      Hydration Probe
    </div>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/hydration-warn/page.tsx"),
      `import HydrationProbe from "./probe";

export default function HydrationWarnPage() {
  return (
    <main data-testid="hydration-warn-page">
      <HydrationProbe />
    </main>
  );
}
`
    );

    // Server Component crash route WITH custom error.tsx (dynamic -> runs at request time)
    fs.mkdirSync(path.join(tmpApp, "src/server-crash-custom"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpApp, "src/server-crash-custom/page_functions.ts"),
      `export const dynamic = true;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/server-crash-custom/error.tsx"),
      `"use client";

import { Link } from "dinou";

export default function ServerCustomErrorFallback({ error }: { error: Error }) {
  return (
    <section data-testid="server-custom-error-fallback">
      <h2>Server Custom Error UI</h2>
      <p data-testid="server-custom-error-msg">{error?.message}</p>
      <Link data-testid="link-back-home" href="/">
        Back Home
      </Link>
    </section>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/server-crash-custom/page.tsx"),
      `export default async function ServerCrashCustomPage() {
  throw new Error("ServerCustomBoom");
}
`
    );

    // Server Component crash route WITHOUT error.tsx (dynamic -> runs at request time)
    fs.mkdirSync(path.join(tmpApp, "src/server-crash-default"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpApp, "src/server-crash-default/page_functions.ts"),
      `export const dynamic = true;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/server-crash-default/page.tsx"),
      `export default async function ServerCrashDefaultPage() {
  throw new Error("ServerDefaultBoom");
}
`
    );
  }
}

async function waitForDevReady(
  devProc: ReturnType<typeof spawn>,
  baseUrl: string,
  getLogs: () => string,
  timeout = 60000
) {
  await expect
    .poll(
      async () => {
        if (devProc.exitCode !== null) {
          throw new Error(`Dev server exited early:\n${getLogs()}`);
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
      { timeout, intervals: [300] }
    )
    .toBe(true);
}

async function waitHydrated(page: Page, timeout = 20000) {
  await page.waitForSelector('body[data-hydrated="true"]', {
    state: "attached",
    timeout,
  });
}

test.describe("🔥 Dev Error Overlay Two-Tier E2E Suite (10.2.0 / ww-feat-error-overlay.md)", () => {
  test("1. dinou dev:esbuild Tier 1 Rose Build Errors: client error, F5 hydration-safe replay, Esc/pill/×, CSS error, multi-error pagination & recovery", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Standalone Dev Error Overlay E2E suite runs in chromium to keep CI fast"
    );
    test.setTimeout(180000);

    const tmpApp = createFixtureDir("tmp-dev-overlay-tier1-");
    const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
    fs.mkdirSync(swcCacheDir, { recursive: true });
    let devProc: ReturnType<typeof spawn> | null = null;
    let logs = "";

    const consoleErrors: string[] = [];
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    try {
      createOverlayFixtureApp(tmpApp, { includeExtraRoutes: false });
      const { port, hmrPort } = await getFreePortPair();
      const baseUrl = `http://localhost:${port}`;

      const counterPath = path.join(tmpApp, "src/counter.tsx");
      const pagePath = path.join(tmpApp, "src/page.tsx");
      const cssPath = path.join(tmpApp, "src/app.css");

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

      await waitForDevReady(devProc, baseUrl, () => logs);

      await page.goto(baseUrl);
      await waitHydrated(page);
      await expect(page.getByTestId("server-marker")).toHaveText("SERVER_OK_V1");
      await expect(page.getByTestId("client-marker")).toHaveText("CLIENT_OK_V1");
      await expect(page.getByTestId("css-box")).toHaveCSS(
        "color",
        "rgb(220, 38, 38)"
      );
      await expect(page.locator(OVERLAY_SELECTOR)).toHaveCount(0);

      // Give HMR WebSocket client time to finish handshake
      await page.waitForTimeout(400);

      const overlay = page.locator(OVERLAY_SELECTOR);
      const modalCard = overlay.locator('.card[role="alertdialog"]');
      const reopenBtn = overlay.locator("#dinou-reopen-btn");
      const pagerCount = overlay.locator("#dinou-pager-count");

      // =====================================================================
      // 1A. CSS syntax error -> Rose overlay -> fix -> auto-dismiss + styles apply
      // =====================================================================
      writeFileWithFreshMtime(
        cssPath,
        `.overlay-styled-box {\n  color: rgb(22, 163, 74);\n  /* unclosed block\n`
      );
      await expect(modalCard).toBeVisible({ timeout: 25000 });
      await expect(overlay.locator(".badge-source")).toHaveText(
        "CSS / Tailwind"
      );
      await expect(overlay.locator(".location")).toContainText("app.css");

      writeFileWithFreshMtime(
        cssPath,
        `.overlay-styled-box {\n  color: rgb(22, 163, 74);\n}\n`
      );
      await expect(overlay).toHaveCount(0, { timeout: 25000 });
      await expect(page.getByTestId("css-box")).toHaveCSS(
        "color",
        "rgb(22, 163, 74)",
        { timeout: 20000 }
      );

      // =====================================================================
      // 1B. Client Component syntax error -> Rose modal -> F5 hydration-safe
      //     replay -> Esc minimize to pill + click-through -> reopen -> pill × + F5 restore
      // =====================================================================
      consoleErrors.length = 0;
      writeFileWithFreshMtime(
        counterPath,
        `"use client";\n\nexport default function CounterPanel() {\n  const brokenClient = ;\n  return <div>{brokenClient}</div>;\n}\n`
      );

      await expect(modalCard).toBeVisible({ timeout: 25000 });
      await expect(modalCard).toHaveAttribute("data-channel", "build");
      await expect(overlay.locator(".badge-primary")).toHaveText(
        "Dinou Build Error"
      );
      await expect(overlay.locator(".location")).toContainText("src/counter.tsx");
      await expect(overlay.locator(".frame")).toContainText(
        "const brokenClient = ;"
      );
      // Single unique error -> pager must NOT be shown
      await expect(pagerCount).toHaveCount(0);

      // Wait briefly to confirm deduplicated console.error (only 1 for same file:line:col)
      await page.waitForTimeout(500);
      const buildConsoleLogs = consoleErrors.filter((m) =>
        m.includes("[Dinou Build Error]")
      );
      expect(buildConsoleLogs.length).toBe(1);

      // Reload page (F5): WS replay restores modal AFTER body[data-hydrated="true"]
      // with ZERO React hydration mismatch errors
      consoleErrors.length = 0;
      await page.reload();
      await waitHydrated(page);
      await expect(modalCard).toBeVisible({ timeout: 20000 });
      await expect(overlay.locator(".location")).toContainText("src/counter.tsx");
      const hydrationErrorsOnReload = consoleErrors.filter(
        (m) =>
          m.includes("hydrated") ||
          m.includes("hydration-mismatch") ||
          m.includes("Hydration failed")
      );
      expect(hydrationErrorsOnReload).toEqual([]);

      // Press Escape -> minimizes modal to bottom-left Rose pill without blocking clicks
      await page.keyboard.press("Escape");
      await expect(modalCard).toHaveCount(0);
      await expect(reopenBtn).toBeVisible();
      await expect(reopenBtn).toContainText("1 Build Error");

      // Underlying page button works cleanly while minimized
      await page.getByTestId("btn-inc").click();
      await expect(page.getByTestId("click-count")).toHaveText("1");

      // Click reopen badge -> modal reopens
      await reopenBtn.click();
      await expect(modalCard).toBeVisible();

      // Minimize again and click pill × -> hides overlay for current view
      await overlay.locator("#dinou-close-btn").click();
      await expect(reopenBtn).toBeVisible();
      await overlay.locator("#dinou-pill-close-btn").click();
      await expect(overlay).toHaveCount(0);

      // Reloading page (F5) restores the active Build Error overlay via WS replay
      await page.reload();
      await waitHydrated(page);
      await expect(modalCard).toBeVisible({ timeout: 20000 });
      await expect(overlay.locator(".location")).toContainText("src/counter.tsx");

      // =====================================================================
      // 1C. Multi-error pagination (← 1 / 2 →) + Server Component syntax error
      //     + non-premature dismissal + full auto-dismiss & RSC/SF recovery
      // =====================================================================
      writeFileWithFreshMtime(
        pagePath,
        `import CounterPanel from "./counter";\n\nexport default function HomePage() {\n  const brokenServer = ;\n  return <CounterPanel />;\n}\n`
      );

      await expect(pagerCount).toHaveText("1 / 2", { timeout: 25000 });

      // Esbuild parses multiple files concurrently in Go goroutines, so either
      // src/page.tsx or src/counter.tsx may be slide 1 / 2 while the other is 2 / 2.
      const slide1Loc = (await overlay.locator(".location").textContent()) || "";
      const slide1Frame = (await overlay.locator(".frame").textContent()) || "";
      const slide1Source =
        (await overlay.locator(".badge-source").textContent()) || "";

      // Navigate to slide 2 via Next button
      await overlay.locator("#dinou-next-btn").click();
      await expect(pagerCount).toHaveText("2 / 2");
      const slide2Loc = (await overlay.locator(".location").textContent()) || "";
      const slide2Frame = (await overlay.locator(".frame").textContent()) || "";
      const slide2Source =
        (await overlay.locator(".badge-source").textContent()) || "";

      const slides = [
        { loc: slide1Loc, frame: slide1Frame, source: slide1Source },
        { loc: slide2Loc, frame: slide2Frame, source: slide2Source },
      ];
      const serverSlide = slides.find((s) => s.loc.includes("src/page.tsx"));
      const clientSlide = slides.find((s) => s.loc.includes("src/counter.tsx"));
      expect(
        serverSlide,
        `Expected src/page.tsx in slides: ${JSON.stringify(slides)}`
      ).toBeTruthy();
      expect(
        clientSlide,
        `Expected src/counter.tsx in slides: ${JSON.stringify(slides)}`
      ).toBeTruthy();
      expect(serverSlide!.source).toBe("RSC / Server");
      expect(serverSlide!.frame).toContain("const brokenServer = ;");
      expect(clientSlide!.frame).toContain("const brokenClient = ;");

      // Navigate back to slide 1 via ArrowLeft & forward via ArrowRight
      await page.keyboard.press("ArrowLeft");
      await expect(pagerCount).toHaveText("1 / 2");
      await expect(overlay.locator(".location")).toHaveText(slide1Loc);
      await page.keyboard.press("ArrowRight");
      await expect(pagerCount).toHaveText("2 / 2");
      await expect(overlay.locator(".location")).toHaveText(slide2Loc);

      // Fix ONLY src/page.tsx while src/counter.tsx remains broken ->
      // overlay MUST NOT dismiss prematurely, pager disappears, shows src/counter.tsx
      writeFileWithFreshMtime(pagePath, makeHomePageSource("SERVER_OK_V2"));
      await expect(pagerCount).toHaveCount(0, { timeout: 25000 });
      await expect(modalCard).toBeVisible();
      await expect(overlay.locator(".location")).toContainText("src/counter.tsx");

      // Fix src/counter.tsx -> build-ok auto-dismisses overlay, RSC + Client update cleanly
      writeFileWithFreshMtime(counterPath, makeCounterSource("CLIENT_OK_V2"));
      await expect(overlay).toHaveCount(0, { timeout: 30000 });
      await expect(page.getByTestId("server-marker")).toHaveText(
        "SERVER_OK_V2",
        { timeout: 15000 }
      );
      await expect(page.getByTestId("client-marker")).toHaveText(
        "CLIENT_OK_V2",
        { timeout: 15000 }
      );

      // Server Function still works with zero ERR_MODULE_NOT_FOUND
      await expect
        .poll(
          async () => {
            await waitHydrated(page, 10000);
            const txt = await page.getByTestId("sf-reply").textContent();
            if (txt === "OVERLAY_SF_OK:recovered") return txt;
            await page.getByTestId("btn-ping-sf").click();
            await page.waitForTimeout(250);
            return await page.getByTestId("sf-reply").textContent();
          },
          { timeout: 20000, intervals: [300, 500] }
        )
        .toBe("OVERLAY_SF_OK:recovered");
      expect(logs).not.toContain("ERR_MODULE_NOT_FOUND");
    } finally {
      killProcessTree(devProc);
      removeDirSafe(tmpApp);
    }
  });

  test("2. dinou dev:esbuild Tier 2 Amber Runtime, Custom error.tsx Caught, Built-in Dev Error Suppression & Hydration Warning", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Standalone Dev Error Overlay E2E suite runs in chromium to keep CI fast"
    );
    test.setTimeout(180000);

    const tmpApp = createFixtureDir("tmp-dev-overlay-tier2-");
    const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
    fs.mkdirSync(swcCacheDir, { recursive: true });
    let devProc: ReturnType<typeof spawn> | null = null;
    let logs = "";

    try {
      createOverlayFixtureApp(tmpApp, { includeExtraRoutes: true });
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

      await waitForDevReady(devProc, baseUrl, () => logs);

      await page.goto(baseUrl);
      await waitHydrated(page);
      await page.waitForTimeout(300);

      const overlay = page.locator(OVERLAY_SELECTOR);
      const modalCard = overlay.locator('.card[role="alertdialog"]');
      const reopenBtn = overlay.locator("#dinou-reopen-btn");
      const pagerCount = overlay.locator("#dinou-pager-count");

      // =====================================================================
      // 2A. Tier 2 Amber Runtime issues: sync onClick throw + unhandled Promise
      //     rejection -> non-blocking pill -> Amber modal 1/2 -> Esc + pill × close
      // =====================================================================
      await page.getByTestId("btn-throw").click();
      await expect(reopenBtn).toBeVisible({ timeout: 10000 });
      await expect(reopenBtn).toContainText("1 Runtime Issue");
      await expect(modalCard).toHaveCount(0); // non-blocking!

      // Triggering a second distinct issue (unhandled rejection) while pill is shown works non-blockingly
      await page.getByTestId("btn-reject").click();
      await expect(reopenBtn).toContainText("2 Runtime Issues", {
        timeout: 10000,
      });

      // Open Amber modal
      await reopenBtn.click();
      await expect(modalCard).toBeVisible();
      await expect(modalCard).toHaveAttribute("data-channel", "runtime");
      await expect(overlay.locator(".badge-primary")).toHaveText(
        "Dinou Runtime Issue"
      );
      await expect(pagerCount).toHaveText("1 / 2");
      // Most recent issue (unhandled rejection) is first
      await expect(overlay.locator(".badge-source")).toHaveText(
        "Unhandled Rejection"
      );
      await expect(overlay.locator(".message")).toContainText("AsyncBoom");
      await expect(overlay.locator("#dinou-copy-btn")).toBeVisible();

      // Page to slide 2 -> sync onClick TypeError
      await overlay.locator("#dinou-next-btn").click();
      await expect(pagerCount).toHaveText("2 / 2");
      await expect(overlay.locator(".message")).toContainText("BoomClick");
      await expect(overlay.locator(".stack")).toBeVisible();

      // Esc minimizes back to pill; clicking pill × removes the overlay completely
      await page.keyboard.press("Escape");
      await expect(modalCard).toHaveCount(0);
      await expect(reopenBtn).toBeVisible();
      await overlay.locator("#dinou-pill-close-btn").click();
      await expect(overlay).toHaveCount(0);

      // =====================================================================
      // 2B. Real React 19 Hydration attribute diff -> Amber Hydration Warning pill
      // =====================================================================
      await page.goto(`${baseUrl}/hydration-warn`);
      await waitHydrated(page);
      await expect(reopenBtn).toBeVisible({ timeout: 10000 });
      await expect(reopenBtn).toContainText("Hydration Warning");
      await reopenBtn.click();
      await expect(modalCard).toHaveAttribute("data-channel", "runtime");
      await expect(overlay.locator(".badge-primary")).toHaveText(
        "Dinou Hydration Warning"
      );
      await expect(overlay.locator(".badge-source")).toHaveText(
        "Hydration Warning"
      );
      await expect(overlay.locator(".frame")).toContainText(
        "data-app-mismatch"
      );
      // App prop mismatch must NOT show browser-extension banner
      await expect(overlay.locator(".ext-banner")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await overlay.locator("#dinou-pill-close-btn").click();
      await expect(overlay).toHaveCount(0);

      // =====================================================================
      // 2C. Custom error.tsx onCaughtError Amber pill vs Built-in red dev screen
      // =====================================================================
      await page.goto(`${baseUrl}/caught-custom`);
      await waitHydrated(page);
      await page.getByTestId("btn-crash-custom").click();
      await expect(page.getByTestId("custom-error-fallback")).toBeVisible({
        timeout: 15000,
      });
      await expect(page.getByTestId("custom-error-msg")).toContainText(
        "CustomBoundaryRenderBoom"
      );
      // Amber pill appears alongside custom error.tsx (deduplicated to 1 issue, no raw window error dupe)
      await expect(reopenBtn).toBeVisible({ timeout: 10000 });
      await expect(reopenBtn).toContainText("1 Runtime Issue");
      await reopenBtn.click();
      await expect(pagerCount).toHaveCount(0);
      await expect(modalCard).toHaveAttribute("data-channel", "runtime");
      await expect(overlay.locator(".badge-source")).toHaveText(
        "Caught by ErrorBoundary"
      );
      await expect(overlay.locator(".message")).toContainText(
        "CustomBoundaryRenderBoom"
      );
      await expect(overlay.locator(".section-label")).toHaveText(
        "Component Stack"
      );
      await page.keyboard.press("Escape");
      await overlay.locator("#dinou-pill-close-btn").click();
      await expect(overlay).toHaveCount(0);

      // Route WITHOUT error.tsx -> Dinou's built-in red dev screen suppresses Amber pill
      // with ZERO single-frame flash (verified via pre-click MutationObserver + SlotErrorCommitNotifier)
      await page.goto(`${baseUrl}/caught-default`);
      await waitHydrated(page);
      await page.evaluate(() => {
        (window as any).__DINOU_OVERLAY_FLASH_COUNT__ = 0;
        const obs = new MutationObserver(() => {
          if (document.getElementById("dinou-dev-build-error-overlay")) {
            (window as any).__DINOU_OVERLAY_FLASH_COUNT__ += 1;
          }
        });
        obs.observe(document.documentElement, { childList: true, subtree: true });
        (window as any).__DINOU_FLASH_OBS__ = obs;
      });
      await page.getByTestId("btn-crash-default").click();
      await expect(
        page.locator('[data-dinou-dev-error-screen="true"]')
      ).toBeVisible({ timeout: 15000 });
      await page.waitForTimeout(400);
      await expect(overlay).toHaveCount(0);
      const clientFlashCount = await page.evaluate(() => {
        (window as any).__DINOU_FLASH_OBS__?.disconnect?.();
        return (window as any).__DINOU_OVERLAY_FLASH_COUNT__;
      });
      expect(clientFlashCount).toBe(0);

      // =====================================================================
      // 2D. Server Component crash WITH custom error.tsx:
      //     (i) SPA <Link> navigation (x-dinou-dev-error header) -> Amber "1 Server Error"
      //         -> <Link> back to / auto-clears pill via navigate()
      //     (ii) Direct SSR load (window.__DINOU_ERROR_MESSAGE__) -> Amber "1 Server Error"
      // =====================================================================
      await page.goto(baseUrl);
      await waitHydrated(page);
      await expect(overlay).toHaveCount(0);

      // (i) SPA navigation to crashing Server Component with custom error.tsx
      await page.getByTestId("link-server-crash-custom").click();
      await expect(page.getByTestId("server-custom-error-fallback")).toBeVisible({
        timeout: 15000,
      });
      await expect(page.getByTestId("server-custom-error-msg")).toContainText(
        "ServerCustomBoom"
      );
      await expect(reopenBtn).toBeVisible({ timeout: 10000 });
      await expect(reopenBtn).toContainText("1 Server Error");
      await reopenBtn.click();
      await expect(modalCard).toHaveAttribute("data-channel", "runtime");
      await expect(overlay.locator(".badge-source")).toHaveText(
        "Server Error (caught by error.tsx)"
      );
      await expect(overlay.locator(".message")).toContainText("ServerCustomBoom");
      await expect(overlay.locator(".stack")).toBeVisible();

      // Minimize modal and SPA-navigate back to healthy / -> pill clears automatically
      await page.keyboard.press("Escape");
      await expect(reopenBtn).toBeVisible();
      await page.getByTestId("link-back-home").click();
      await expect(page.getByTestId("server-marker")).toHaveText("SERVER_OK_V1", {
        timeout: 15000,
      });
      await expect(overlay).toHaveCount(0, { timeout: 10000 });

      // (ii) Direct SSR load (page.goto / F5) on crashing Server Component with custom error.tsx
      await page.goto(`${baseUrl}/server-crash-custom`);
      await waitHydrated(page);
      await expect(page.getByTestId("server-custom-error-fallback")).toBeVisible({
        timeout: 15000,
      });
      await expect(reopenBtn).toBeVisible({ timeout: 10000 });
      await expect(reopenBtn).toContainText("1 Server Error");
      await reopenBtn.click();
      await expect(modalCard).toHaveAttribute("data-channel", "runtime");
      await expect(overlay.locator(".badge-source")).toHaveText(
        "Server Error (caught by error.tsx)"
      );
      await expect(overlay.locator(".message")).toContainText("ServerCustomBoom");
      await expect(overlay.locator(".stack")).toBeVisible();

      // =====================================================================
      // 2E. Server Component crash WITHOUT error.tsx (direct SSR & SPA <Link>):
      //     Built-in red Dinou Dev Error screen renders with NO Amber pill
      // =====================================================================
      await page.goto(`${baseUrl}/server-crash-default`);
      await expect(
        page.locator('[data-dinou-dev-error-screen="true"]')
      ).toBeVisible({ timeout: 15000 });
      await page.waitForTimeout(400);
      await expect(overlay).toHaveCount(0);

      await page.goto(baseUrl);
      await waitHydrated(page);
      await page.getByTestId("link-server-crash-default").click();
      await expect(
        page.locator('[data-dinou-dev-error-screen="true"]')
      ).toBeVisible({ timeout: 15000 });
      await page.waitForTimeout(400);
      await expect(overlay).toHaveCount(0);
    } finally {
      killProcessTree(devProc);
      removeDirSafe(tmpApp);
    }
  });

  test("3. Cold-start syntax error HTTP 500 auto-recovery (zero reload loop) & DINOU_DEV_OVERLAY=false opt-out", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Standalone Dev Error Overlay E2E suite runs in chromium to keep CI fast"
    );
    test.setTimeout(180000);

    const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
    fs.mkdirSync(swcCacheDir, { recursive: true });

    // -----------------------------------------------------------------------
    // 2A. Cold-start broken src/page.tsx -> HTTP 500 HTML -> zero reload loop
    //     -> fix file -> browser auto-reloads to healthy HTTP 200 page
    // -----------------------------------------------------------------------
    const tmpCold = createFixtureDir("tmp-dev-overlay-coldstart-");
    let coldProc: ReturnType<typeof spawn> | null = null;
    let coldLogs = "";

    try {
      createOverlayFixtureApp(tmpCold, {
        includeExtraRoutes: false,
        brokenInitialPage: true,
      });
      const { port, hmrPort } = await getFreePortPair();
      const baseUrl = `http://localhost:${port}`;
      const pagePath = path.join(tmpCold, "src/page.tsx");

      coldProc = spawn(process.execPath, [CLI_PATH, "dev:esbuild"], {
        cwd: tmpCold,
        detached: process.platform !== "win32",
        env: {
          ...process.env,
          PORT: String(port),
          HMR_PORT: String(hmrPort),
          SWC_NATIVE_BINDING_CACHE: swcCacheDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      coldProc.stdout?.on("data", (d) => (coldLogs += d.toString()));
      coldProc.stderr?.on("data", (d) => (coldLogs += d.toString()));

      // Wait until the dev server is listening and serves the 500 cold-start error HTML
      await expect
        .poll(
          async () => {
            if (coldProc && coldProc.exitCode !== null) {
              throw new Error(`Cold-start dev server exited early:\n${coldLogs}`);
            }
            try {
              const res = await fetch(baseUrl);
              const body = await res.text();
              return res.status === 500 && body.includes("Dinou Build Error");
            } catch {
              return false;
            }
          },
          { timeout: 60000, intervals: [300] }
        )
        .toBe(true);

      const res = await page.goto(baseUrl);
      expect(res?.status()).toBe(500);
      await expect(page.locator("body")).toContainText("Dinou Build Error");
      await expect(page.locator("body")).toContainText("src/page.tsx");
      await expect(page.locator("body")).toContainText("const coldBroken = ;");

      // Stamp window marker and wait 1.5s to prove initial WS replay does NOT reload-loop
      await page.evaluate(() => {
        (window as any).__DINOU_COLD_STABLE__ = 1;
      });
      await page.waitForTimeout(1500);
      const stillStable = await page.evaluate(
        () => (window as any).__DINOU_COLD_STABLE__
      );
      expect(stillStable).toBe(1);

      // Fix src/page.tsx on disk -> browser auto-reloads via WS build-ok / reload to healthy HTTP 200
      writeFileWithFreshMtime(pagePath, makeHomePageSource("COLD_RECOVERED_OK"));
      await expect(page.getByTestId("server-marker")).toHaveText(
        "COLD_RECOVERED_OK",
        { timeout: 35000 }
      );
      await waitHydrated(page);
      await expect(page.locator(OVERLAY_SELECTOR)).toHaveCount(0);
    } finally {
      killProcessTree(coldProc);
      removeDirSafe(tmpCold);
    }

    // -----------------------------------------------------------------------
    // 2B. DINOU_DEV_OVERLAY=false suppresses both build errors & runtime issues
    // -----------------------------------------------------------------------
    const tmpOptOut = createFixtureDir("tmp-dev-overlay-optout-");
    let optOutProc: ReturnType<typeof spawn> | null = null;
    let optOutLogs = "";

    try {
      createOverlayFixtureApp(tmpOptOut, { includeExtraRoutes: false });
      const { port, hmrPort } = await getFreePortPair();
      const baseUrl = `http://localhost:${port}`;
      const counterPath = path.join(tmpOptOut, "src/counter.tsx");

      optOutProc = spawn(process.execPath, [CLI_PATH, "dev:esbuild"], {
        cwd: tmpOptOut,
        detached: process.platform !== "win32",
        env: {
          ...process.env,
          PORT: String(port),
          HMR_PORT: String(hmrPort),
          DINOU_DEV_OVERLAY: "false",
          SWC_NATIVE_BINDING_CACHE: swcCacheDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      optOutProc.stdout?.on("data", (d) => (optOutLogs += d.toString()));
      optOutProc.stderr?.on("data", (d) => (optOutLogs += d.toString()));

      await waitForDevReady(optOutProc, baseUrl, () => optOutLogs);
      await page.goto(baseUrl);
      await waitHydrated(page);

      // Verify handler.js injected the disabled flag
      const disabledFlag = await page.evaluate(
        () => (window as any).__DINOU_DEV_OVERLAY_DISABLED__
      );
      expect(disabledFlag).toBe(true);

      // Trigger sync throw & unhandled rejection -> overlay MUST NOT mount
      await page.getByTestId("btn-throw").click();
      await page.getByTestId("btn-reject").click();
      await page.waitForTimeout(500);
      await expect(page.locator(OVERLAY_SELECTOR)).toHaveCount(0);

      // Introduce syntax error -> overlay MUST NOT mount
      writeFileWithFreshMtime(
        counterPath,
        `"use client";\nexport default function CounterPanel() { const x = ; return <div />; }\n`
      );
      await page.waitForTimeout(2500);
      await expect(page.locator(OVERLAY_SELECTOR)).toHaveCount(0);
    } finally {
      killProcessTree(optOutProc);
      removeDirSafe(tmpOptOut);
    }
  });

  test("4. Multi-bundler parity (dev:rollup & dev:webpack) & 0 B production footprint across esbuild, rollup, webpack", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Standalone Dev Error Overlay E2E suite runs in chromium to keep CI fast"
    );
    test.setTimeout(300000);

    const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
    fs.mkdirSync(swcCacheDir, { recursive: true });

    // -----------------------------------------------------------------------
    // 3A. Rollup & Webpack dev overlay live build-error -> fix -> auto-dismiss
    // -----------------------------------------------------------------------
    for (const bundler of ["rollup", "webpack"] as const) {
      const tmpApp = createFixtureDir(`tmp-dev-overlay-${bundler}-`);
      let devProc: ReturnType<typeof spawn> | null = null;
      let logs = "";

      try {
        createOverlayFixtureApp(tmpApp, { includeExtraRoutes: false });
        const { port, hmrPort } = await getFreePortPair();
        const baseUrl = `http://localhost:${port}`;
        const counterPath = path.join(tmpApp, "src/counter.tsx");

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

        await waitForDevReady(devProc, baseUrl, () => logs, 90000);
        await page.goto(baseUrl);
        await waitHydrated(page);
        await expect(page.getByTestId("client-marker")).toHaveText(
          "CLIENT_OK_V1"
        );
        await page.waitForTimeout(500);

        // Introduce syntax error in Client Component -> Rose overlay appears
        writeFileWithFreshMtime(
          counterPath,
          `"use client";\n\nexport default function CounterPanel() {\n  const brokenBundler = ;\n  return <div>{brokenBundler}</div>;\n}\n`
        );

        const overlay = page.locator(OVERLAY_SELECTOR);
        const modalCard = overlay.locator('.card[role="alertdialog"]');
        await expect(modalCard).toBeVisible({ timeout: 35000 });
        await expect(modalCard).toHaveAttribute("data-channel", "build");
        await expect(overlay.locator(".badge-primary")).toHaveText(
          "Dinou Build Error"
        );
        await expect(overlay.locator(".location")).toContainText(
          "src/counter.tsx"
        );

        // Fix file -> overlay auto-dismisses & updated component renders
        writeFileWithFreshMtime(
          counterPath,
          makeCounterSource(`CLIENT_${bundler.toUpperCase()}_FIXED`)
        );
        await expect(overlay).toHaveCount(0, { timeout: 35000 });
        await expect(page.getByTestId("client-marker")).toHaveText(
          `CLIENT_${bundler.toUpperCase()}_FIXED`,
          { timeout: 35000 }
        );
      } finally {
        killProcessTree(devProc);
        removeDirSafe(tmpApp);
      }
    }

    // -----------------------------------------------------------------------
    // 3B. Zero production footprint (0 B) across Esbuild, Rollup, and Webpack
    // -----------------------------------------------------------------------
    for (const bundler of ["esbuild", "rollup", "webpack"] as const) {
      const tmpProd = createFixtureDir(`tmp-prod-overlay-check-${bundler}-`);
      try {
        createOverlayFixtureApp(tmpProd, {
          includeExtraRoutes: bundler === "esbuild",
        });
        const buildRes = spawnSync(
          process.execPath,
          [CLI_PATH, `build:node:${bundler}`],
          {
            cwd: tmpProd,
            env: {
              ...process.env,
              NODE_ENV: "production",
              SWC_NATIVE_BINDING_CACHE: swcCacheDir,
            },
            encoding: "utf8",
            timeout: 120000,
          }
        );
        expect(
          buildRes.status,
          `build:node:${bundler} failed:\n${buildRes.stdout}\n${buildRes.stderr}`
        ).toBe(0);

        const allEmittedJs = collectJsFiles(
          path.join(tmpProd, ".dinou"),
          new Set(["swc", "node-dev"])
        );
        expect(
          allEmittedJs.length,
          `Expected emitted production JS bundles for ${bundler}`
        ).toBeGreaterThan(0);

        const overlayHits: string[] = [];
        for (const file of allEmittedJs) {
          const content = fs.readFileSync(file, "utf8");
          if (content.includes("dinou-dev-build-error-overlay")) {
            overlayHits.push(path.relative(tmpProd, file));
          }
        }
        expect(
          overlayHits,
          `Found dev overlay code in ${bundler} production bundles`
        ).toEqual([]);

        // Client bundles (.dinou/public and .dinou/dist3) must have 0 dev overlay/slot-hook/header refs
        const clientDirs = [
          path.join(tmpProd, ".dinou", "public"),
          path.join(tmpProd, ".dinou", "dist3"),
        ];
        const forbiddenClientSymbols = [
          "__DINOU_DEV_OVERLAY__",
          "__DINOU_SLOT_ERROR_PENDING__",
          "__DINOU_ON_SLOT_ERROR_COMMITTED__",
          "x-dinou-dev-error",
        ];
        const clientHits: string[] = [];
        let clientFileCount = 0;
        for (const dir of clientDirs) {
          for (const file of collectJsFiles(dir)) {
            clientFileCount++;
            const content = fs.readFileSync(file, "utf8");
            for (const sym of forbiddenClientSymbols) {
              if (content.includes(sym)) {
                clientHits.push(`${path.relative(tmpProd, file)} (${sym})`);
              }
            }
          }
        }
        expect(clientFileCount).toBeGreaterThan(0);
        expect(
          clientHits,
          `Found dev overlay symbols in ${bundler} production client bundles`
        ).toEqual([]);

        // For esbuild production server, verify x-dinou-dev-error header is NEVER exposed on RSC errors
        if (bundler === "esbuild") {
          const { port: prodPort } = await getFreePortPair();
          const prodBaseUrl = `http://localhost:${prodPort}`;
          let prodProc: ReturnType<typeof spawn> | null = null;
          let prodLogs = "";
          try {
            prodProc = spawn(
              process.execPath,
              [CLI_PATH, "start:node:esbuild"],
              {
                cwd: tmpProd,
                detached: process.platform !== "win32",
                env: {
                  ...process.env,
                  NODE_ENV: "production",
                  PORT: String(prodPort),
                },
                stdio: ["ignore", "pipe", "pipe"],
              }
            );
            prodProc.stdout?.on("data", (d) => (prodLogs += d.toString()));
            prodProc.stderr?.on("data", (d) => (prodLogs += d.toString()));

            await expect
              .poll(
                async () => {
                  if (prodProc && prodProc.exitCode !== null) {
                    throw new Error(
                      `Production server exited early:\n${prodLogs}`
                    );
                  }
                  try {
                    const res = await fetch(`${prodBaseUrl}/`);
                    return res.status === 200;
                  } catch {
                    return false;
                  }
                },
                { timeout: 30000, intervals: [200] }
              )
              .toBe(true);

            const rscErrRes = await fetch(
              `${prodBaseUrl}/____rsc_page____/server-crash-custom`
            );
            expect(rscErrRes.headers.get("x-dinou-has-error")).toBe("true");
            expect(rscErrRes.headers.get("x-dinou-dev-error")).toBeNull();
          } finally {
            killProcessTree(prodProc);
          }
        }
      } finally {
        removeDirSafe(tmpProd);
      }
    }
  });
});
