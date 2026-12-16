import { test, expect } from "@playwright/test";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

function resolveDinouRoot(): string {
  const candidates = [
    path.resolve(process.cwd(), "dinou"),
    path.resolve(process.cwd(), "node_modules/dinou/dinou"),
    path.resolve(process.cwd(), "node_modules/dinou"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "cli.js"))) return c;
  }
  throw new Error("Could not locate dinou/cli.js");
}

const dinouRoot = resolveDinouRoot();
const cliPath = path.join(dinouRoot, "cli.js");
const repoRoot = process.cwd();

function createTmpDir(): string {
  const inRepoParent = path.join(repoRoot, ".dinou");
  try {
    fs.mkdirSync(inRepoParent, { recursive: true });
    return fs.mkdtempSync(path.join(inRepoParent, "tmp-e2e-ppr-isg-"));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), "dinou-e2e-ppr-isg-"));
  }
}

function getFreePort(): Promise<number> {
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

function killProcessTree(child: ReturnType<typeof spawn> | null) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
      });
    } else {
      child.kill("SIGTERM");
    }
  } catch {}
}

function httpGet(
  port: number,
  reqPath: string
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        headers: { connection: "close" },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );
    req.on("error", reject);
  });
}

async function waitForReady(
  port: number,
  child: ReturnType<typeof spawn>,
  getLogs: () => string
) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await httpGet(port, "/");
      if (res.status === 200 && res.body.includes("home-shell")) {
        return;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server did not become ready:\n${getLogs()}`);
}

function createFixtureApp(baseDir: string): { appDir: string; stateFile: string } {
  const appDir = path.join(baseDir, "ppr-isg-e2e-app");
  const nmDinou = path.join(appDir, "node_modules", "dinou");
  fs.mkdirSync(nmDinou, { recursive: true });

  const relTo = (subpath: string): string => {
    const rel = path
      .relative(nmDinou, path.join(dinouRoot, subpath))
      .replace(/\\/g, "/");
    return rel.startsWith(".") ? rel : "./" + rel;
  };

  fs.writeFileSync(
    path.join(nmDinou, "package.json"),
    JSON.stringify(
      {
        name: "dinou",
        version: "10.2.1",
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
    path.join(nmDinou, "index.js"),
    `export * from ${JSON.stringify(relTo("index.js"))};\nexport { default } from ${JSON.stringify(relTo("index.js"))};\n`
  );
  fs.writeFileSync(
    path.join(nmDinou, "server.js"),
    `export * from ${JSON.stringify(relTo("server.js"))};\n`
  );
  fs.writeFileSync(
    path.join(nmDinou, "config.js"),
    `export * from ${JSON.stringify(relTo("core/config.js"))};\nexport { default } from ${JSON.stringify(relTo("core/config.js"))};\n`
  );

  fs.writeFileSync(
    path.join(appDir, "package.json"),
    JSON.stringify(
      { name: "ppr-isg-e2e-app", private: true, type: "module" },
      null,
      2
    )
  );

  const stateFile = path.join(appDir, "state.json");
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ rootHeaderExtraSuspense: false, counts: {} })
  );
  const stateFileLit = JSON.stringify(stateFile);

  const write = (rel: string, content: string) => {
    const full = path.join(appDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  };

  write(
    "src/state.ts",
    `import fs from "node:fs";
const FILE = ${stateFileLit};
export function readState() {
  return JSON.parse(fs.readFileSync(FILE, "utf8"));
}
export function setFlag(key: string, val: any) {
  const s = readState();
  s[key] = val;
  fs.writeFileSync(FILE, JSON.stringify(s), "utf8");
}
export function bumpCount(key: string): number {
  const s = readState();
  s.counts = s.counts || {};
  const next = (Number(s.counts[key]) || 0) + 1;
  s.counts[key] = next;
  fs.writeFileSync(FILE, JSON.stringify(s), "utf8");
  return next;
}
`
  );

  write(
    "src/actions.ts",
    `"use server";
import { revalidateLayout } from "dinou/server";
import { setFlag } from "./state";

export async function toggleRootExtraAndRevalidate(enabled: boolean) {
  setFlag("rootHeaderExtraSuspense", Boolean(enabled));
  await revalidateLayout("/");
  return { ok: true, enabled: Boolean(enabled) };
}
`
  );

  write(
    "src/client-controls.tsx",
    `"use client";
import { useState } from "react";
import { toggleRootExtraAndRevalidate } from "./actions";

export function CounterAndReval({ label }: { label: string }) {
  const [n, setN] = useState(0);
  const [status, setStatus] = useState("idle");

  return (
    <div data-testid={\`controls-\${label}\`}>
      <button
        type="button"
        data-testid={\`inc-\${label}\`}
        onClick={() => setN((v) => v + 1)}
      >
        count:{n}
      </button>
      <button
        type="button"
        data-testid="toggle-extra-layout-reval"
        onClick={async () => {
          setStatus("pending");
          await toggleRootExtraAndRevalidate(true);
          setStatus("done");
        }}
      >
        Toggle Extra Layout Hole
      </button>
      <span data-testid="reval-status">{status}</span>
    </div>
  );
}
`
  );

  write(
    "src/layout_functions.ts",
    `export const ppr = true;
export const revalidate = 3600;
`
  );
  write(
    "src/layout.tsx",
    `import { Suspense, type ReactNode } from "react";
import { getContext, Link } from "dinou";
import { readState } from "./state";

async function RootHeaderHole() {
  await new Promise((r) => setTimeout(r, 10));
  const ctx = getContext();
  const u = ctx?.req?.cookies?.u || "anon";
  return <span data-testid="root-hdr-resolved">{\`HDR:\${u}\`}</span>;
}

async function RootExtraHole() {
  await new Promise((r) => setTimeout(r, 10));
  const ctx = getContext();
  const u = ctx?.req?.cookies?.u || "anon";
  return <span data-testid="root-extra-resolved">{\`EXTRA:\${u}\`}</span>;
}

async function RootFooterHole() {
  await new Promise((r) => setTimeout(r, 10));
  const ctx = getContext();
  const u = ctx?.req?.cookies?.u || "anon";
  return <span data-testid="root-ftr-resolved">{\`FTR:\${u}\`}</span>;
}

export default function RootLayout({ children }: { children: ReactNode }) {
  const s = readState();
  return (
    <html lang="en">
      <head>
        <meta charSet="UTF-8" />
        <title>PPR Scoped Holes + Cold ISG Browser E2E</title>
      </head>
      <body>
        <header id="root-hdr">
          <div id="root-hdr-slot">
            <Suspense fallback={<span>FB_HDR</span>}>
              <RootHeaderHole />
            </Suspense>
          </div>
          {s.rootHeaderExtraSuspense ? (
            <div id="root-extra-slot">
              <Suspense fallback={<span>FB_EXTRA</span>}>
                <RootExtraHole />
              </Suspense>
            </div>
          ) : null}
          <nav>
            <Link to="/ops/retrolab-bcn" data-testid="nav-ops">
              Ops
            </Link>
            <Link to="/ops/browser-cold-shop/cube/x?q=soft1" data-testid="nav-cold-x">
              Cold X
            </Link>
          </nav>
        </header>
        <main id="root-main">{children}</main>
        <footer id="root-ftr">
          <div id="root-ftr-slot">
            <Suspense fallback={<span>FB_FTR</span>}>
              <RootFooterHole />
            </Suspense>
          </div>
        </footer>
      </body>
    </html>
  );
}
`
  );

  write(
    "src/page_functions.ts",
    `export const ppr = true;
export const revalidate = 3600;
`
  );
  write(
    "src/page.tsx",
    `import { Suspense } from "react";
import { getContext } from "dinou";
import { bumpCount } from "./state";
import { CounterAndReval } from "./client-controls";

async function HomeHole({ label }: { label: string }) {
  await new Promise((r) => setTimeout(r, 10));
  const ctx = getContext();
  const u = ctx?.req?.cookies?.u || "anon";
  const tag = ctx?.req?.query?.tag || "notag";
  return <span data-testid={\`home-hole-\${label}\`}>{\`PAGE_\${label}:\${u}:\${tag}\`}</span>;
}

export default function HomePage() {
  const exec = bumpCount("home-page-shell");
  return (
    <section id="home-shell" data-testid="home-shell" data-page-exec={String(exec)}>
      <CounterAndReval label="home" />
      <div id="home-box-a">
        <Suspense fallback={<span>FB_A</span>}>
          <HomeHole label="A" />
        </Suspense>
      </div>
      <div id="home-box-b">
        <Suspense fallback={<span>FB_B</span>}>
          <HomeHole label="B" />
        </Suspense>
      </div>
      <div id="home-box-c">
        <Suspense fallback={<span>FB_C</span>}>
          <HomeHole label="C" />
        </Suspense>
      </div>
    </section>
  );
}
`
  );

  write(
    "src/ops/[shop]/layout_functions.ts",
    `export const ppr = true;
export const revalidate = 3600;
export function getStaticPaths() {
  return ["retrolab-bcn"];
}
`
  );
  write(
    "src/ops/[shop]/layout.tsx",
    `import { Suspense, type ReactNode } from "react";

export default function OpsLayout({
  children,
  alerts,
  params,
}: {
  children: ReactNode;
  alerts?: ReactNode;
  params: { shop: string };
}) {
  return (
    <div id="ops-layout" data-shop={params.shop}>
      <section id="ops-main-col">{children}</section>
      <aside id="ops-alerts-aside">
        <Suspense fallback={<span>FB_ALERTS</span>}>{alerts}</Suspense>
      </aside>
    </div>
  );
}
`
  );
  write(
    "src/ops/[shop]/@alerts/page.tsx",
    `import { getContext } from "dinou";
import { DinouCacheSlot } from "dinou/server";

export default async function AlertsSlot({ params }: { params: { shop: string } }) {
  await new Promise((r) => setTimeout(r, 15));
  const ctx = getContext();
  const tier = ctx?.req?.cookies?.alert_tier || "default";
  return (
    <div data-testid="ops-alerts-resolved">
      <span>{\`ALERTS_LIVE:\${params.shop}:\${tier}\`}</span>
      <DinouCacheSlot id={\`browser-alerts-\${params.shop}\`} revalidate={3600}>
        {async () => <span data-testid="ops-alerts-slot">{\`ALERTS_CACHED:\${params.shop}\`}</span>}
      </DinouCacheSlot>
    </div>
  );
}
`
  );

  write(
    "src/ops/[shop]/page_functions.ts",
    `export const ppr = true;
export const revalidate = 3600;
export function getStaticPaths() {
  return ["retrolab-bcn"];
}
`
  );
  write(
    "src/ops/[shop]/page.tsx",
    `import { Suspense } from "react";
import { getContext } from "dinou";
import { DinouCacheSlot, noDynamic } from "dinou/server";
import { CounterAndReval } from "../../client-controls";

async function KpiStatic({ shop }: { shop: string }) {
  noDynamic();
  await new Promise((r) => setTimeout(r, 5));
  return <span data-testid="kpi-1-static">{\`KPI_1_CATALOG:\${shop}\`}</span>;
}

async function KpiDyn({
  shop,
  index,
  name,
}: {
  shop: string;
  index: number;
  name: string;
}) {
  await new Promise((r) => setTimeout(r, 10));
  const ctx = getContext();
  const k = ctx?.req?.query?.k || "all";
  return (
    <div data-testid={\`kpi-\${index}-resolved\`}>
      <span>{\`KPI_\${index}_\${name}:\${shop}:\${k}\`}</span>
      <DinouCacheSlot id={\`browser-kpi-\${shop}-\${index}\`} revalidate={3600}>
        {async () => <span>{\`KSLOT_\${index}\`}</span>}
      </DinouCacheSlot>
    </div>
  );
}

export default function OpsPage({ params }: { params: { shop: string } }) {
  const shop = params.shop;
  return (
    <div id="ops-kpi-grid">
      <CounterAndReval label="ops" />
      <div id="kpi-box-1">
        <Suspense fallback={<span>FB1</span>}>
          <KpiStatic shop={shop} />
        </Suspense>
      </div>
      <div id="kpi-box-2">
        <Suspense fallback={<span>FB2</span>}>
          <KpiDyn shop={shop} index={2} name="SALES" />
        </Suspense>
      </div>
      <div id="kpi-box-3">
        <Suspense fallback={<span>FB3</span>}>
          <KpiDyn shop={shop} index={3} name="ESCROW" />
        </Suspense>
      </div>
      <div id="kpi-box-4">
        <Suspense fallback={<span>FB4</span>}>
          <KpiDyn shop={shop} index={4} name="SHIPMENTS" />
        </Suspense>
      </div>
      <div id="kpi-box-5">
        <Suspense fallback={<span>FB5</span>}>
          <KpiDyn shop={shop} index={5} name="DISPUTES" />
        </Suspense>
      </div>
    </div>
  );
}
`
  );

  // Cold ISG static/ISR layout above dynamic page (NO getStaticPaths)
  write(
    "src/ops/[shop]/cube/x/layout_functions.ts",
    `export const revalidate = 300;
`
  );
  write(
    "src/ops/[shop]/cube/x/layout.tsx",
    `import type { ReactNode } from "react";
import { bumpCount } from "../../../../state";

export default async function CubeXLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { shop: string };
}) {
  const exec = bumpCount(\`cube-x-layout:\${params.shop}\`);
  return (
    <div
      id="cube-x-layout"
      data-testid="cube-x-layout"
      data-layout-exec={String(exec)}
    >
      <span data-testid="cube-x-layout-text">{\`CUBE_X_LAYOUT:\${params.shop}:\${exec}\`}</span>
      {children}
    </div>
  );
}
`
  );
  write(
    "src/ops/[shop]/cube/x/page_functions.ts",
    `export const revalidate = 0;
`
  );
  write(
    "src/ops/[shop]/cube/x/page.tsx",
    `import { getContext } from "dinou";
import { bumpCount } from "../../../../state";

export default async function CubeXPage({ params }: { params: { shop: string } }) {
  const ctx = getContext();
  const q = ctx?.req?.query?.q || "none";
  const exec = bumpCount(\`cube-x-page:\${params.shop}\`);
  return (
    <article
      id="cube-x-page"
      data-testid="cube-x-page"
      data-page-exec={String(exec)}
    >
      {\`CUBE_X_PAGE:\${params.shop}:\${exec}:\${q}\`}
    </article>
  );
}
`
  );

  return { appDir, stateFile };
}

test.describe("PPR Segment-Scoped Holes & Cold ISG Layout Browser Hydration E2E", () => {
  test("Post-{children} layout <Suspense> + @alerts + 5 KPIs, layout-only revalidateLayout() hole count change & Cold ISG layout hydrate with zero #418/#425 errors", async ({
    page,
    context,
  }) => {
    test.setTimeout(120000);
    const tmpDir = createTmpDir();
    let srv: ReturnType<typeof spawn> | null = null;
    try {
      const { appDir } = createFixtureApp(tmpDir);
      const nodePath = [
        path.join(appDir, "node_modules"),
        path.join(repoRoot, "node_modules"),
        path.join(dinouRoot, "node_modules"),
      ]
        .filter((p) => fs.existsSync(p))
        .join(path.delimiter);

      const buildRes = spawnSync(
        process.execPath,
        [cliPath, "build:node:esbuild"],
        {
          cwd: appDir,
          encoding: "utf8",
          env: { ...process.env, NODE_ENV: "production", NODE_PATH: nodePath },
          timeout: 90000,
        }
      );
      expect(
        buildRes.status,
        `build:node:esbuild failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
      ).toBe(0);

      const port = await getFreePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      let logs = "";
      srv = spawn(process.execPath, [cliPath, "start:node:esbuild"], {
        cwd: appDir,
        env: {
          ...process.env,
          NODE_ENV: "production",
          PORT: String(port),
          NODE_PATH: nodePath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      srv.stdout?.on("data", (d) => (logs += d.toString()));
      srv.stderr?.on("data", (d) => (logs += d.toString()));

      await waitForReady(port, srv, () => logs);

      const hydrationErrors: string[] = [];
      page.on("pageerror", (err) => hydrationErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error" || msg.type() === "warning") {
          const t = msg.text();
          if (
            /hydration|did not match|server-rendered HTML|#418|#425|minified react error/i.test(
              t
            )
          ) {
            hydrationErrors.push(t);
          }
        }
      });

      await context.addCookies([
        { name: "u", value: "Carlos", url: baseUrl },
        { name: "alert_tier", value: "critical", url: baseUrl },
      ]);

      // 1. Nested PPR layout with post-{children} @alerts + 5 KPIs + post-{children} Root Footer
      await page.goto(`${baseUrl}/ops/retrolab-bcn?k=b1`);
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 15000 });

      await expect(page.locator("#root-hdr-slot")).toContainText("HDR:Carlos");
      await expect(page.locator("#kpi-box-1")).toContainText("KPI_1_CATALOG:retrolab-bcn");
      await expect(page.locator("#kpi-box-2")).toContainText("KPI_2_SALES:retrolab-bcn:b1");
      await expect(page.locator("#kpi-box-3")).toContainText("KPI_3_ESCROW:retrolab-bcn:b1");
      await expect(page.locator("#kpi-box-4")).toContainText("KPI_4_SHIPMENTS:retrolab-bcn:b1");
      await expect(page.locator("#kpi-box-5")).toContainText("KPI_5_DISPUTES:retrolab-bcn:b1");
      await expect(page.locator("#kpi-box-5")).not.toContainText("ALERTS_LIVE");
      await expect(page.locator("#ops-alerts-aside")).toContainText(
        "ALERTS_LIVE:retrolab-bcn:critical"
      );
      await expect(page.locator("#ops-alerts-aside")).toContainText(
        "ALERTS_CACHED:retrolab-bcn"
      );
      await expect(page.locator("#root-ftr-slot")).toContainText("FTR:Carlos");

      // Interactive hydration works
      await page.getByTestId("inc-ops").click();
      await page.getByTestId("inc-ops").click();
      await expect(page.getByTestId("inc-ops")).toHaveText("count:2");

      // F5 reload preserves 1-to-1 alignment with zero hydration errors
      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 15000 });
      await expect(page.locator("#kpi-box-5")).toContainText("KPI_5_DISPUTES:retrolab-bcn:b1");
      await expect(page.locator("#ops-alerts-aside")).toContainText(
        "ALERTS_LIVE:retrolab-bcn:critical"
      );
      await expect(page.locator("#root-ftr-slot")).toContainText("FTR:Carlos");

      // 2. Soft navigation into Cold ISG static/ISR layout above dynamic page
      const coldDir = path.join(appDir, ".dinou/dist2/ops/browser-cold-shop/cube/x");
      expect(fs.existsSync(path.join(coldDir, "layout.metadata.json"))).toBe(false);

      await page.getByTestId("nav-cold-x").click();
      await expect(page.getByTestId("cube-x-page")).toContainText(
        "CUBE_X_PAGE:browser-cold-shop:1:soft1",
        { timeout: 15000 }
      );
      expect(fs.existsSync(path.join(coldDir, "layout.metadata.json"))).toBe(true);
      expect(fs.existsSync(path.join(coldDir, "shell.layout.own.json"))).toBe(true);
      const coldLayoutExec1 = await page
        .getByTestId("cube-x-layout")
        .getAttribute("data-layout-exec");
      const coldPageExec1 = await page
        .getByTestId("cube-x-page")
        .getAttribute("data-page-exec");

      // Hard reload on /ops/browser-cold-shop/cube/x?q=hard2 reuses frozen layout & increments dynamic page
      await page.goto(`${baseUrl}/ops/browser-cold-shop/cube/x?q=hard2`);
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 15000 });
      await expect(page.getByTestId("cube-x-layout")).toHaveAttribute(
        "data-layout-exec",
        coldLayoutExec1!
      );
      const coldPageExec2 = await page
        .getByTestId("cube-x-page")
        .getAttribute("data-page-exec");
      expect(Number(coldPageExec2)).toBeGreaterThan(Number(coldPageExec1));
      await expect(page.getByTestId("cube-x-page")).toContainText(
        `CUBE_X_PAGE:browser-cold-shop:${coldPageExec2}:hard2`
      );

      // 3. Layout-only revalidateLayout("/") changing <Suspense> count before {children}
      await page.goto(`${baseUrl}/?tag=before`);
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 15000 });
      const homeExecBefore = await page
        .getByTestId("home-shell")
        .getAttribute("data-page-exec");
      await expect(page.locator("#home-box-a")).toContainText("PAGE_A:Carlos:before");
      await expect(page.locator("#home-box-c")).toContainText("PAGE_C:Carlos:before");
      await expect(page.locator("#root-ftr-slot")).toContainText("FTR:Carlos");

      await page.getByTestId("toggle-extra-layout-reval").click();
      await expect(page.getByTestId("reval-status")).toHaveText("done", {
        timeout: 15000,
      });

      // Reload after layout-only revalidation: 3 layout holes + 3 unchanged cached page holes align with zero #418!
      await page.goto(`${baseUrl}/?tag=after`);
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 15000 });
      await expect(page.getByTestId("home-shell")).toHaveAttribute(
        "data-page-exec",
        homeExecBefore!
      );
      await expect(page.locator("#root-hdr-slot")).toContainText("HDR:Carlos");
      await expect(page.locator("#root-extra-slot")).toContainText("EXTRA:Carlos");
      await expect(page.locator("#home-box-a")).toContainText("PAGE_A:Carlos:after");
      await expect(page.locator("#home-box-b")).toContainText("PAGE_B:Carlos:after");
      await expect(page.locator("#home-box-c")).toContainText("PAGE_C:Carlos:after");
      await expect(page.locator("#root-ftr-slot")).toContainText("FTR:Carlos");

      // Post-revalidation interactive click still works cleanly
      await page.getByTestId("inc-home").click();
      await expect(page.getByTestId("inc-home")).toHaveText("count:1");

      expect(hydrationErrors, `Unexpected hydration/runtime errors:\n${hydrationErrors.join("\n")}`).toEqual([]);
    } finally {
      killProcessTree(srv);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
