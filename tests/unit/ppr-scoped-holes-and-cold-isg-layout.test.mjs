import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const REPO_ROOT = process.cwd();
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(
        path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js")
      )
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");

const CLI_PATH = path.join(DINOU_ROOT, "cli.js");

function removeDirSafe(dirPath) {
  try {
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
    });
  } catch {}
}

function createFixtureDir(prefix) {
  const inRepoTmpBase = path.join(REPO_ROOT, ".dinou");
  try {
    fs.mkdirSync(inRepoTmpBase, { recursive: true });
    return fs.mkdtempSync(path.join(inRepoTmpBase, prefix));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }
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

test("Segment-scoped PPR hole IDs (post-{children} layout <Suspense>, @slot error boundary & layout-only revalidation) + Cold ISG layout warmup above dynamic pages (Esbuild, Rollup, Webpack)", async () => {
  const bundlers = ["esbuild", "rollup", "webpack"];

  for (const bundler of bundlers) {
    const tmpApp = createFixtureDir(`ppr-isg-reg-${bundler}-`);
    try {
      writeDinouShim(tmpApp);
      fs.writeFileSync(
        path.join(tmpApp, "package.json"),
        JSON.stringify(
          { name: `ppr-isg-reg-${bundler}`, private: true, type: "module" },
          null,
          2
        )
      );
      fs.writeFileSync(
        path.join(tmpApp, "fixture-state.json"),
        JSON.stringify({
          rootHeaderExtraSuspense: false,
          counts: {},
        })
      );

      const write = (rel, content) => {
        const full = path.join(tmpApp, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf8");
      };

      write(
        "src/state.ts",
        `import fs from "node:fs";
import path from "node:path";

const FILE = path.resolve(process.cwd(), "fixture-state.json");

export function readState() {
  return JSON.parse(fs.readFileSync(FILE, "utf8"));
}

export function setFlag(key: string, value: any) {
  const s = readState();
  s[key] = value;
  fs.writeFileSync(FILE, JSON.stringify(s), "utf8");
  return s;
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
import { revalidateLayout, revalidateTag } from "dinou/server";
import { setFlag } from "./state";

export async function toggleRootExtraAndRevalidate(enabled: boolean) {
  setFlag("rootHeaderExtraSuspense", Boolean(enabled));
  await revalidateLayout("/");
  return { ok: true, enabled: Boolean(enabled) };
}

export async function dropZeroHoleLayoutAndRefreshSlot() {
  setFlag("zhdLayoutHasHole", false);
  setFlag("zhdSlotVer", 2);
  await revalidateLayout("/zero-hole-drop");
  await revalidateTag("zhd-leaf-tag");
  return { ok: true };
}
`
      );

      // Root PPR Layout: <Suspense> BEFORE {children} AND <Suspense> AFTER {children}
      // Plus optional extra <Suspense> toggled via revalidateLayout("/") without revalidating child pages.
      write(
        "src/layout_functions.ts",
        `export const ppr = true;
export const revalidate = 3600;
`
      );
      write(
        "src/layout.tsx",
        `import { Suspense, type ReactNode } from "react";
import { getContext } from "dinou";
import { bumpCount, readState } from "./state";

async function RootHeaderHole() {
  await new Promise((r) => setTimeout(r, 5));
  const ctx = getContext();
  const user = ctx?.req?.cookies?.u || "anon";
  const probe = ctx?.req?.headers?.["x-probe"] || "none";
  return (
    <span id="root-hdr-resolved" data-user={user} data-probe={probe}>
      {\`HDR:\${user}:\${probe}\`}
    </span>
  );
}

async function RootExtraHole() {
  await new Promise((r) => setTimeout(r, 5));
  const ctx = getContext();
  const user = ctx?.req?.cookies?.u || "anon";
  return <span id="root-extra-resolved">{\`EXTRA:\${user}\`}</span>;
}

async function RootFooterHole() {
  await new Promise((r) => setTimeout(r, 5));
  const ctx = getContext();
  const user = ctx?.req?.cookies?.u || "anon";
  return <span id="root-ftr-resolved">{\`FTR:\${user}\`}</span>;
}

export default function RootLayout({ children }: { children: ReactNode }) {
  const state = readState();
  const shellExec = bumpCount("root-layout-shell");
  return (
    <html lang="en">
      <head>
        <meta charSet="UTF-8" />
        <title>PPR Scoped Holes + Cold ISG Regression</title>
      </head>
      <body>
        <header id="root-hdr" data-layout-exec={String(shellExec)}>
          <div id="root-hdr-slot">
            <Suspense fallback={<span id="fb-root-hdr">FB_HDR</span>}>
              <RootHeaderHole />
            </Suspense>
          </div>
          {state.rootHeaderExtraSuspense ? (
            <div id="root-extra-slot">
              <Suspense fallback={<span id="fb-root-extra">FB_EXTRA</span>}>
                <RootExtraHole />
              </Suspense>
            </div>
          ) : null}
        </header>
        <main id="root-main">{children}</main>
        <footer id="root-ftr">
          <div id="root-ftr-slot">
            <Suspense fallback={<span id="fb-root-ftr">FB_FTR</span>}>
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
        "src/reval-trigger.tsx",
        `"use client";
import { toggleRootExtraAndRevalidate, dropZeroHoleLayoutAndRefreshSlot } from "./actions";

export function RevalTrigger() {
  return (
    <>
      <button
        id="reval-root-btn"
        type="button"
        onClick={() => {
          void toggleRootExtraAndRevalidate(true);
        }}
      >
        Revalidate Root Layout
      </button>
      <button
        id="reval-zhd-btn"
        type="button"
        onClick={() => {
          void dropZeroHoleLayoutAndRefreshSlot();
        }}
      >
        Drop Zero Hole Layout
      </button>
    </>
  );
}
`
      );

      // Home Page (ppr = true): 3 dynamic <Suspense> holes (HoleA, HoleB, HoleC)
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
import { RevalTrigger } from "./reval-trigger";

async function HomeHole({ label }: { label: string }) {
  await new Promise((r) => setTimeout(r, 5));
  const ctx = getContext();
  const user = ctx?.req?.cookies?.u || "anon";
  const tag = ctx?.req?.query?.tag || "notag";
  return (
    <span id={\`home-hole-\${label}-resolved\`}>
      {\`PAGE_\${label}:\${user}:\${tag}\`}
    </span>
  );
}

export default function HomePage() {
  const pageExec = bumpCount("home-page-shell");
  return (
    <section id="home-shell" data-page-exec={String(pageExec)}>
      <RevalTrigger />
      <div id="home-box-a">
        <Suspense fallback={<span id="fb-home-a">FB_A</span>}>
          <HomeHole label="A" />
        </Suspense>
      </div>
      <div id="home-box-b">
        <Suspense fallback={<span id="fb-home-b">FB_B</span>}>
          <HomeHole label="B" />
        </Suspense>
      </div>
      <div id="home-box-c">
        <Suspense fallback={<span id="fb-home-c">FB_C</span>}>
          <HomeHole label="C" />
        </Suspense>
      </div>
    </section>
  );
}
`
      );

      // Nested PPR Layout with {children} BEFORE <Suspense>{alerts}</Suspense> (exact Tiendly repro)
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
import { bumpCount } from "../../state";

export default function OpsShopLayout({
  children,
  alerts,
  params,
}: {
  children: ReactNode;
  alerts?: ReactNode;
  params: { shop: string };
}) {
  const exec = bumpCount(\`ops-layout:\${params.shop}\`);
  return (
    <div id="ops-layout-shell" data-shop={params.shop} data-layout-exec={String(exec)}>
      <section id="ops-main-col">{children}</section>
      <aside id="ops-alerts-aside">
        <Suspense fallback={<span id="fb-ops-alerts">FB_ALERTS</span>}>
          {alerts}
        </Suspense>
      </aside>
    </div>
  );
}
`
      );

      // @alerts parallel slot: reads cookies + uses <DinouCacheSlot> inside layout <Suspense>
      write(
        "src/ops/[shop]/@alerts/page.tsx",
        `import { getContext } from "dinou";
import { DinouCacheSlot } from "dinou/server";
import { bumpCount } from "../../../state";

export default async function AlertsSlot({
  params,
}: {
  params: { shop: string };
}) {
  await new Promise((r) => setTimeout(r, 5));
  const ctx = getContext();
  const tier = ctx?.req?.cookies?.alert_tier || "default-tier";
  const slotExecLive = bumpCount(\`alerts-live:\${params.shop}\`);
  return (
    <div id="ops-alerts-resolved" data-tier={tier} data-live-exec={String(slotExecLive)}>
      <span>{\`ALERTS_LIVE:\${params.shop}:\${tier}\`}</span>
      <DinouCacheSlot id={\`ops-alerts-slot-\${params.shop}\`} revalidate={3600}>
        {async () => {
          const cachedExec = bumpCount(\`alerts-cached-slot:\${params.shop}\`);
          return (
            <span id="ops-alerts-cached-slot" data-slot-exec={String(cachedExec)}>
              {\`ALERTS_SLOT:\${params.shop}:\${cachedExec}\`}
            </span>
          );
        }}
      </DinouCacheSlot>
    </div>
  );
}
`
      );

      // Ops Shop Page (ppr = true): 5 KPI cards (KPI #1 static noDynamic(), KPIs #2..#5 dynamic <Suspense><DinouCacheSlot>)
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
import { bumpCount } from "../../state";

async function KpiStaticCard({ shop }: { shop: string }) {
  noDynamic();
  await new Promise((r) => setTimeout(r, 5));
  const exec = bumpCount(\`kpi1-static:\${shop}\`);
  return (
    <span id="kpi-1-static" data-exec={String(exec)}>
      {\`KPI_1_CATALOG:\${shop}\`}
    </span>
  );
}

async function KpiDynamicCard({
  shop,
  index,
  name,
}: {
  shop: string;
  index: number;
  name: string;
}) {
  await new Promise((r) => setTimeout(r, 5));
  const ctx = getContext();
  const filter = ctx?.req?.query?.k || "all";
  return (
    <div id={\`kpi-\${index}-resolved\`}>
      <span>{\`KPI_\${index}_\${name}:\${shop}:\${filter}\`}</span>
      <DinouCacheSlot id={\`ops-kpi-\${shop}-\${index}\`} revalidate={3600}>
        {async () => {
          const c = bumpCount(\`kpi-slot:\${shop}:\${index}\`);
          return <span id={\`kpi-\${index}-slot\`} data-slot-exec={String(c)}>{\`SLOT_\${index}:\${c}\`}</span>;
        }}
      </DinouCacheSlot>
    </div>
  );
}

export default function OpsShopPage({ params }: { params: { shop: string } }) {
  const shop = params.shop;
  return (
    <div id="ops-kpi-grid" data-shop={shop}>
      <div id="kpi-box-1">
        <Suspense fallback={<span id="fb-kpi-1">FB_KPI_1</span>}>
          <KpiStaticCard shop={shop} />
        </Suspense>
      </div>
      <div id="kpi-box-2">
        <Suspense fallback={<span id="fb-kpi-2">FB_KPI_2</span>}>
          <KpiDynamicCard shop={shop} index={2} name="SALES" />
        </Suspense>
      </div>
      <div id="kpi-box-3">
        <Suspense fallback={<span id="fb-kpi-3">FB_KPI_3</span>}>
          <KpiDynamicCard shop={shop} index={3} name="ESCROW" />
        </Suspense>
      </div>
      <div id="kpi-box-4">
        <Suspense fallback={<span id="fb-kpi-4">FB_KPI_4</span>}>
          <KpiDynamicCard shop={shop} index={4} name="SHIPMENTS" />
        </Suspense>
      </div>
      <div id="kpi-box-5">
        <Suspense fallback={<span id="fb-kpi-5">FB_KPI_5</span>}>
          <KpiDynamicCard shop={shop} index={5} name="DISPUTES" />
        </Suspense>
      </div>
    </div>
  );
}
`
      );

      // DinouSlotErrorBoundary test route: PPR layout with throwing @faulty slot + @faulty/error.tsx
      write(
        "src/slot-err/layout_functions.ts",
        `export const ppr = true;
export const revalidate = 3600;
`
      );
      write(
        "src/slot-err/layout.tsx",
        `import type { ReactNode } from "react";
export default function SlotErrLayout({
  children,
  faulty,
}: {
  children: ReactNode;
  faulty?: ReactNode;
}) {
  return (
    <div id="slot-err-layout">
      <aside id="slot-err-faulty-wrap">{faulty}</aside>
      <div id="slot-err-body">{children}</div>
    </div>
  );
}
`
      );
      write(
        "src/slot-err/@faulty/page.tsx",
        `export default function FaultySlot() {
  throw new Error("SIMULATED_PPR_SLOT_CRASH");
}
`
      );
      write(
        "src/slot-err/@faulty/error.tsx",
        `export default function FaultySlotError() {
  return <div id="faulty-slot-error-fallback">FAULTY_SLOT_ISOLATED_OK</div>;
}
`
      );
      write(
        "src/slot-err/page_functions.ts",
        `export const ppr = true;
export const revalidate = 3600;
`
      );
      write(
        "src/slot-err/page.tsx",
        `import { Suspense } from "react";
import { getContext } from "dinou";

async function SlotErrLiveHole() {
  await new Promise((r) => setTimeout(r, 5));
  const ctx = getContext();
  return <span id="slot-err-hole-ok">{\`SE_HOLE:\${ctx?.req?.query?.v || "ok"}\`}</span>;
}

export default function SlotErrPage() {
  return (
    <div id="slot-err-page-ok">
      <span>SIBLING_PAGE_SURVIVED</span>
      <Suspense fallback={<span>FB_SE</span>}>
        <SlotErrLiveHole />
      </Suspense>
    </div>
  );
}
`
      );

      // Cold ISG Static/ISR Layout (revalidate = 300, NO getStaticPaths) above Dynamic Page (revalidate = 0)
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
  await new Promise((r) => setTimeout(r, 15));
  const exec = bumpCount(\`cube-x-layout:\${params.shop}\`);
  return (
    <div
      id="cube-x-layout"
      data-shop={params.shop}
      data-cube-x-layout-exec={String(exec)}
    >
      <span id="cube-x-layout-marker">{\`CUBE_X_LAYOUT:\${params.shop}:\${exec}\`}</span>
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

export default async function CubeXPage({
  params,
}: {
  params: { shop: string };
}) {
  const ctx = getContext();
  const q = ctx?.req?.query?.q || "none";
  const exec = bumpCount(\`cube-x-page:\${params.shop}\`);
  return (
    <article
      id="cube-x-page"
      data-shop={params.shop}
      data-cube-x-page-exec={String(exec)}
      data-q={q}
    >
      {\`CUBE_X_PAGE:\${params.shop}:\${exec}:\${q}\`}
    </article>
  );
}
`
      );

      // Negative guard: allowISG = false static layout above dynamic page must NOT persist cold ISG artifacts
      write(
        "src/ops/[shop]/cube/no-isg/layout_functions.ts",
        `export const revalidate = 300;
export const allowISG = false;
`
      );
      write(
        "src/ops/[shop]/cube/no-isg/layout.tsx",
        `import type { ReactNode } from "react";
import { bumpCount } from "../../../../state";

export default function CubeNoIsgLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { shop: string };
}) {
  const exec = bumpCount(\`cube-noisg-layout:\${params.shop}\`);
  return (
    <div id="cube-noisg-layout" data-exec={String(exec)}>
      {children}
    </div>
  );
}
`
      );
      write(
        "src/ops/[shop]/cube/no-isg/page_functions.ts",
        `export const revalidate = 0;
`
      );
      write(
        "src/ops/[shop]/cube/no-isg/page.tsx",
        `export default function CubeNoIsgPage({ params }: { params: { shop: string } }) {
  return <div id="cube-noisg-page">NO_ISG:{params.shop}</div>;
}
`
      );

      // Part 6 (yy-ppr.md): PPR layout removes its LAST dynamic hole via revalidateLayout()
      // on a 0-page-hole route, then revalidateTag() triggers revalidatePage(..., { onlyRefreshSlots: true })
      // before any GET -> metadata.json.holes must transition cleanly to []!
      write("src/zero-hole-drop/reset_layout", "");
      write(
        "src/zero-hole-drop/layout_functions.ts",
        `export const ppr = true;
export const revalidate = 3600;
`
      );
      write(
        "src/zero-hole-drop/layout.tsx",
        `import { Suspense, type ReactNode } from "react";
import { getContext } from "dinou";
import { readState } from "../state";

async function ZhdLayoutHole() {
  await new Promise((r) => setTimeout(r, 5));
  const ctx = getContext();
  return <span id="zhd-layout-hole">{\`ZHD_HOLE:\${ctx?.req?.cookies?.u || "anon"}\`}</span>;
}

export default function ZeroHoleDropLayout({ children }: { children: ReactNode }) {
  const state = readState();
  const hasHole = state.zhdLayoutHasHole !== false;
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>Zero Hole Drop</title></head>
      <body>
        <header id="zhd-hdr">
          {hasHole ? (
            <Suspense fallback={<span id="fb-zhd">FB_ZHD</span>}>
              <ZhdLayoutHole />
            </Suspense>
          ) : (
            <span id="zhd-no-hole-marker">ZHD_LAYOUT_NO_HOLE</span>
          )}
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
`
      );
      write(
        "src/zero-hole-drop/page_functions.ts",
        `export const ppr = false;
export const revalidate = 3600;
`
      );
      write(
        "src/zero-hole-drop/page.tsx",
        `import { DinouCacheSlot } from "dinou/server";
import { readState } from "../state";

export default function ZeroHoleDropPage() {
  return (
    <section id="zhd-page">
      <DinouCacheSlot id="zhd-leaf-slot" tag="zhd-leaf-tag" revalidate={3600}>
        {async () => {
          const state = readState();
          return <span id="zhd-slot-val">{\`ZHD_SLOT:\${state.zhdSlotVer || 1}\`}</span>;
        }}
      </DinouCacheSlot>
    </section>
  );
}
`
      );

      const buildRes = spawnSync(
        process.execPath,
        [CLI_PATH, `build:node:${bundler}`],
        {
          cwd: tmpApp,
          encoding: "utf8",
          env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
          timeout: 120_000,
        }
      );
      assert.equal(
        buildRes.status,
        0,
        `[${bundler}] build:node:${bundler} failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
      );

      const verifyScript = path.join(tmpApp, "_verify_ppr_isg.mjs");
      fs.writeFileSync(
        verifyScript,
        `import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BUNDLER = ${JSON.stringify(bundler)};
const DINOU_ROOT = ${JSON.stringify(DINOU_ROOT)};
const DIST2 = path.resolve(process.cwd(), ".dinou/dist2");

const { FileSystemStorage, setStorageAdapter } = await import(
  pathToFileURL(path.join(DINOU_ROOT, "core", "storage-adapter.js")).href
);
setStorageAdapter(new FileSystemStorage(DIST2));
globalThis.__DINOU_RUNTIME__ = "node-bundle";

const rscMod = await import(pathToFileURL(path.resolve(process.cwd(), ".dinou/node/rsc-engine.mjs")).href);
const ssrMod = await import(pathToFileURL(path.resolve(process.cwd(), ".dinou/node/ssr-engine.mjs")).href);
globalThis.__DINOU_RENDER_HTML_STREAM__ = ssrMod.renderHtml;
const platformContext = { runtime: "node-bundle", renderHtmlStream: ssrMod.renderHtml };

const sfManifestPath = path.resolve(process.cwd(), ".dinou/dist1/server-functions-manifest.json");
const sfManifest = JSON.parse(fs.readFileSync(sfManifestPath, "utf8"));
const actionFileKey = Object.keys(sfManifest).find((k) =>
  k.replace(/\\\\/g, "/").endsWith("src/actions.ts")
);
assert.ok(actionFileKey, \`[\${BUNDLER}] src/actions.ts must exist in server-functions-manifest.json\`);

async function callSf(exportName, args, currentPath = "/") {
  const res = await rscMod.handleRequest(
    new Request("http://localhost:3000/____server_function____", {
      method: "POST",
      headers: {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        "content-type": "application/json",
        "x-server-function-call": "1",
        "x-dinou-current-path": currentPath,
      },
      body: JSON.stringify({
        id: \`file:///\${actionFileKey.replace(/\\\\/g, "/").replace(/^\\/+/, "")}#\${exportName}\`,
        args,
      }),
    }),
    platformContext
  );
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function getReq(urlPath, headers = {}) {
  const res = await rscMod.handleRequest(
    new Request(\`http://localhost:3000\${urlPath}\`, { headers }),
    platformContext
  );
  return { status: res.status, headers: res.headers, text: await res.text() };
}

function splitWire(html) {
  const idx = html.indexOf('<template id="ppr-content-');
  if (idx === -1) return { shell: html, stream: "" };
  return { shell: html.slice(0, idx), stream: html.slice(idx) };
}

function stripComments(s) {
  return String(s || "").replace(/<!--\\s*-->/g, "");
}

function extractTemplates(streamHtml) {
  const map = new Map();
  const re = /<template id="ppr-content-(ppr-hole-[a-zA-Z0-9_-]+)">([\\s\\S]*?)<\\/template>/g;
  let m;
  while ((m = re.exec(streamHtml)) !== null) {
    map.set(m[1], stripComments(m[2]));
  }
  return map;
}

function extractShellHoles(shellHtml) {
  return [...shellHtml.matchAll(/data-ppr-hole="(ppr-hole-[a-zA-Z0-9_-]+)"/g)].map((m) => m[1]);
}

function extractHoleInsideContainer(shellHtml, containerId) {
  const reOpen = new RegExp(\`<([a-zA-Z0-9-]+)[^>]*id="\${containerId}"[^>]*>\`);
  const openMatch = reOpen.exec(shellHtml);
  assert.ok(openMatch, \`[\${BUNDLER}] Missing container #\${containerId} in shell\`);
  const tagName = openMatch[1];
  const openRe = new RegExp(\`<\${tagName}(?:\\\\s|>)\`, "gi");
  const closeRe = new RegExp(\`</\${tagName}>\`, "gi");
  let depth = 1;
  let cursor = openMatch.index + openMatch[0].length;
  while (depth > 0 && cursor < shellHtml.length) {
    openRe.lastIndex = cursor;
    closeRe.lastIndex = cursor;
    const nextOpen = openRe.exec(shellHtml);
    const nextClose = closeRe.exec(shellHtml);
    if (!nextClose) break;
    if (nextOpen && nextOpen.index < nextClose.index) {
      depth++;
      cursor = nextOpen.index + nextOpen[0].length;
    } else {
      depth--;
      cursor = nextClose.index + nextClose[0].length;
    }
  }
  const inner = shellHtml.slice(openMatch.index + openMatch[0].length, cursor);
  const m = inner.match(/data-ppr-hole="(ppr-hole-[a-zA-Z0-9_-]+)"/);
  return m ? m[1] : null;
}

function readFixtureState() {
  return JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "fixture-state.json"), "utf8"));
}

const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(\`  PASS [\${BUNDLER}] \${name}\`);
  } catch (err) {
    console.error(\`  FAIL [\${BUNDLER}] \${name}: \${err?.message || err}\`);
    failures.push({ name, err });
  }
}

// ============================================================================
// PART 1 (ww-dinou-ppr.md #1): Layout <Suspense> BEFORE and AFTER {children}
// ============================================================================
await check("Part 1: Layout <Suspense> before & after {children}", async () => {
  const rootLayoutMeta = JSON.parse(fs.readFileSync(path.join(DIST2, "layout.metadata.json"), "utf8"));
  assert.equal(rootLayoutMeta.ppr, true, \`[\${BUNDLER}] root layout.metadata.json ppr must be true\`);
  assert.deepEqual(
    rootLayoutMeta.ownHoles,
    ["ppr-hole-l-root-1", "ppr-hole-l-root-2"],
    \`[\${BUNDLER}] root ownHoles must scope header & post-children footer as l-root-1..2\`
  );

  const homeMeta = JSON.parse(fs.readFileSync(path.join(DIST2, "metadata.json"), "utf8"));
  assert.equal(homeMeta.ppr, true);
  assert.deepEqual(
    homeMeta.holes,
    ["ppr-hole-l-root-1", "ppr-hole-l-root-2", "ppr-hole-p-1", "ppr-hole-p-2", "ppr-hole-p-3"],
    \`[\${BUNDLER}] home metadata.json holes must contain scoped layout & page hole IDs\`
  );

  const resHome = await getReq("/?tag=t1", {
    cookie: "u=Alice",
    "x-probe": "P1",
  });
  assert.equal(resHome.status, 200);
  const { shell, stream } = splitWire(resHome.text);
  const shellHoles = extractShellHoles(shell);
  const templates = extractTemplates(stream);

  // Exact 1-to-1 placeholder <-> template set match
  assert.deepEqual([...shellHoles].sort(), [...templates.keys()].sort());

  // Exact DOM container placement (header before children, A/B/C in main, footer AFTER children)
  assert.equal(extractHoleInsideContainer(shell, "root-hdr-slot"), "ppr-hole-l-root-1");
  assert.equal(extractHoleInsideContainer(shell, "home-box-a"), "ppr-hole-p-1");
  assert.equal(extractHoleInsideContainer(shell, "home-box-b"), "ppr-hole-p-2");
  assert.equal(extractHoleInsideContainer(shell, "home-box-c"), "ppr-hole-p-3");
  assert.equal(extractHoleInsideContainer(shell, "root-ftr-slot"), "ppr-hole-l-root-2");

  // Exact content in each streamed <template> (zero shifting or clobbering!)
  assert.ok(templates.get("ppr-hole-l-root-1").includes("HDR:Alice:P1"));
  assert.ok(templates.get("ppr-hole-p-1").includes("PAGE_A:Alice:t1"));
  assert.ok(templates.get("ppr-hole-p-2").includes("PAGE_B:Alice:t1"));
  assert.ok(templates.get("ppr-hole-p-3").includes("PAGE_C:Alice:t1"));
  assert.ok(templates.get("ppr-hole-l-root-2").includes("FTR:Alice"));

  // Soft-nav RSC endpoints must splice 100% of dynamic holes with zero leftover placeholders
  const rscLayout = await getReq("/____rsc_layout____/", { cookie: "u=SoftNavUser", "x-probe": "SN1" });
  assert.equal(rscLayout.status, 200);
  assert.ok(!rscLayout.text.includes("data-ppr-hole"), \`[\${BUNDLER}] /____rsc_layout____/ must splice all holes\`);
  assert.ok(rscLayout.text.includes("HDR:SoftNavUser:SN1"));
  assert.ok(rscLayout.text.includes("FTR:SoftNavUser"));

  const rscPage = await getReq("/____rsc_page____/?tag=sntag", { cookie: "u=SoftNavUser" });
  assert.equal(rscPage.status, 200);
  assert.ok(!rscPage.text.includes("data-ppr-hole"), \`[\${BUNDLER}] /____rsc_page____/ must splice all holes\`);
  assert.ok(rscPage.text.includes("PAGE_A:SoftNavUser:sntag"));
  assert.ok(rscPage.text.includes("PAGE_B:SoftNavUser:sntag"));
  assert.ok(rscPage.text.includes("PAGE_C:SoftNavUser:sntag"));
});

// ============================================================================
// PART 2 (ww-dinou-ppr.md #2 & #4): Nested PPR Layout + post-{children} @alerts
// slot (cookies + <DinouCacheSlot>) + 5 KPI Page (1 noDynamic + 4 dynamic)
// ============================================================================
await check("Part 2: Nested PPR Layout + post-{children} @alerts + 5 KPIs", async () => {
  const opsLayoutMeta = JSON.parse(
    fs.readFileSync(path.join(DIST2, "ops/retrolab-bcn/layout.metadata.json"), "utf8")
  );
  assert.equal(opsLayoutMeta.ppr, true, \`[\${BUNDLER}] ops layout must remain PPR static shell\`);
  assert.ok(!opsLayoutMeta.dynamic, \`[\${BUNDLER}] @alerts reading cookies inside <Suspense> must NOT cause dynamic bailout\`);
  assert.deepEqual(opsLayoutMeta.ownHoles, ["ppr-hole-l-ops_retrolab-bcn-1"]);
  assert.deepEqual(opsLayoutMeta.holes, [
    "ppr-hole-l-root-1",
    "ppr-hole-l-root-2",
    "ppr-hole-l-ops_retrolab-bcn-1",
  ]);

  const opsPageMeta = JSON.parse(
    fs.readFileSync(path.join(DIST2, "ops/retrolab-bcn/metadata.json"), "utf8")
  );
  assert.equal(opsPageMeta.ppr, true);
  assert.deepEqual(opsPageMeta.holes, [
    "ppr-hole-l-root-1",
    "ppr-hole-l-root-2",
    "ppr-hole-l-ops_retrolab-bcn-1",
    "ppr-hole-p-2",
    "ppr-hole-p-3",
    "ppr-hole-p-4",
    "ppr-hole-p-5",
  ]);

  const resOps1 = await getReq("/ops/retrolab-bcn?k=q1", {
    cookie: "u=Carlos; alert_tier=critical",
    "x-probe": "OPS1",
  });
  assert.equal(resOps1.status, 200);
  const { shell, stream } = splitWire(resOps1.text);
  const shellHoles = extractShellHoles(shell);
  const templates = extractTemplates(stream);

  assert.deepEqual([...shellHoles].sort(), [...templates.keys()].sort());
  assert.equal(templates.size, 7, \`[\${BUNDLER}] Expected all 7 holes streamed (2 root + 1 ops @alerts + 4 KPIs)\`);

  // KPI #1 (noDynamic) is baked directly into static shell, NOT postponed as a hole
  assert.ok(shell.includes("KPI_1_CATALOG:retrolab-bcn"));
  assert.equal(extractHoleInsideContainer(shell, "kpi-box-1"), null);

  // KPIs #2..#5 map 1-to-1 to ppr-hole-p-2..5 (zero shift!)
  assert.equal(extractHoleInsideContainer(shell, "kpi-box-2"), "ppr-hole-p-2");
  assert.equal(extractHoleInsideContainer(shell, "kpi-box-3"), "ppr-hole-p-3");
  assert.equal(extractHoleInsideContainer(shell, "kpi-box-4"), "ppr-hole-p-4");
  assert.equal(extractHoleInsideContainer(shell, "kpi-box-5"), "ppr-hole-p-5");

  // @alerts maps into <aside id="ops-alerts-aside"> as ppr-hole-l-ops_retrolab-bcn-1 (NOT KPI #5!)
  assert.equal(
    extractHoleInsideContainer(shell, "ops-alerts-aside"),
    "ppr-hole-l-ops_retrolab-bcn-1"
  );

  // Verify exact streamed template payloads
  assert.ok(templates.get("ppr-hole-l-root-1").includes("HDR:Carlos:OPS1"));
  assert.ok(templates.get("ppr-hole-l-root-2").includes("FTR:Carlos"));
  assert.ok(templates.get("ppr-hole-p-2").includes("KPI_2_SALES:retrolab-bcn:q1"));
  assert.ok(templates.get("ppr-hole-p-3").includes("KPI_3_ESCROW:retrolab-bcn:q1"));
  assert.ok(templates.get("ppr-hole-p-4").includes("KPI_4_SHIPMENTS:retrolab-bcn:q1"));
  assert.ok(templates.get("ppr-hole-p-5").includes("KPI_5_DISPUTES:retrolab-bcn:q1"));
  assert.ok(
    !templates.get("ppr-hole-p-5").includes("ALERTS_LIVE"),
    \`[\${BUNDLER}] @alerts must NEVER clobber KPI #5\`
  );
  assert.ok(
    templates.get("ppr-hole-l-ops_retrolab-bcn-1").includes("ALERTS_LIVE:retrolab-bcn:critical")
  );
  assert.ok(
    templates.get("ppr-hole-l-ops_retrolab-bcn-1").includes("ALERTS_SLOT:retrolab-bcn:1")
  );

  // Second request with a different cookie: live @alerts updates, cached <DinouCacheSlot> stays frozen at :1
  const resOps2 = await getReq("/ops/retrolab-bcn?k=q2", {
    cookie: "u=Elena; alert_tier=low",
    "x-probe": "OPS2",
  });
  assert.equal(resOps2.status, 200);
  const templates2 = extractTemplates(splitWire(resOps2.text).stream);
  assert.ok(
    templates2.get("ppr-hole-l-ops_retrolab-bcn-1").includes("ALERTS_LIVE:retrolab-bcn:low")
  );
  assert.ok(
    templates2.get("ppr-hole-l-ops_retrolab-bcn-1").includes("ALERTS_SLOT:retrolab-bcn:1")
  );
  assert.ok(templates2.get("ppr-hole-p-2").includes("KPI_2_SALES:retrolab-bcn:q2"));

  // Soft-navigation RSC endpoints for /ops/retrolab-bcn splice cleanly
  const rscOpsLayout = await getReq("/____rsc_layout____/ops/retrolab-bcn", {
    cookie: "u=SoftOps; alert_tier=warn",
    "x-probe": "SN_OPS",
  });
  assert.equal(rscOpsLayout.status, 200);
  assert.ok(!rscOpsLayout.text.includes("data-ppr-hole"));
  assert.ok(rscOpsLayout.text.includes("ALERTS_LIVE:retrolab-bcn:warn"));
  assert.ok(rscOpsLayout.text.includes("HDR:SoftOps:SN_OPS"));
  assert.ok(rscOpsLayout.text.includes("FTR:SoftOps"));

  const rscOpsPage = await getReq("/____rsc_page____/ops/retrolab-bcn?k=snk", {
    cookie: "u=SoftOps",
  });
  assert.equal(rscOpsPage.status, 200);
  assert.ok(!rscOpsPage.text.includes("data-ppr-hole"));
  assert.ok(rscOpsPage.text.includes("KPI_2_SALES:retrolab-bcn:snk"));
  assert.ok(rscOpsPage.text.includes("KPI_5_DISPUTES:retrolab-bcn:snk"));
});

// ============================================================================
// PART 3 (ww-dinou-ppr.md #3): Layout-only revalidation changing <Suspense>
// count BEFORE {children} without revalidating cached child page
// ============================================================================
await check("Part 3: Layout-only revalidation changing <Suspense> count", async () => {
  try {
  const beforeHomeShell = fs.readFileSync(path.join(DIST2, "shell.html"), "utf8");
  const beforePageExecMatch = beforeHomeShell.match(/data-page-exec="(\\d+)"/);
  assert.ok(beforePageExecMatch);
  const pageExecBefore = beforePageExecMatch[1];

  // Add an extra <Suspense> boundary before {children} in RootLayout and revalidate ONLY RootLayout
  const sfRes = await callSf("toggleRootExtraAndRevalidate", [true], "/");
  assert.equal(sfRes.status, 200);

  const updatedRootMeta = JSON.parse(fs.readFileSync(path.join(DIST2, "layout.metadata.json"), "utf8"));
  assert.deepEqual(
    updatedRootMeta.ownHoles,
    ["ppr-hole-l-root-1", "ppr-hole-l-root-2", "ppr-hole-l-root-3"],
    \`[\${BUNDLER}] Revalidated root layout must now register 3 scoped holes\`
  );

  const resAfter = await getReq("/?tag=postreval", {
    cookie: "u=Bob",
    "x-probe": "P2",
  });
  assert.equal(resAfter.status, 200);
  const { shell, stream } = splitWire(resAfter.text);

  // Cached child page shell was NOT re-executed!
  const afterPageExecMatch = shell.match(/data-page-exec="(\\d+)"/);
  assert.ok(afterPageExecMatch);
  assert.equal(
    afterPageExecMatch[1],
    pageExecBefore,
    \`[\${BUNDLER}] Child page shell must remain cached (not re-executed) after layout-only revalidation\`
  );

  // All 6 holes (3 layout + 3 cached page) align 1-to-1 with zero shift!
  const shellHoles = extractShellHoles(shell);
  const templates = extractTemplates(stream);
  assert.deepEqual([...shellHoles].sort(), [...templates.keys()].sort());
  assert.equal(templates.size, 6);

  assert.equal(extractHoleInsideContainer(shell, "root-hdr-slot"), "ppr-hole-l-root-1");
  assert.equal(extractHoleInsideContainer(shell, "root-extra-slot"), "ppr-hole-l-root-2");
  assert.equal(extractHoleInsideContainer(shell, "home-box-a"), "ppr-hole-p-1");
  assert.equal(extractHoleInsideContainer(shell, "home-box-b"), "ppr-hole-p-2");
  assert.equal(extractHoleInsideContainer(shell, "home-box-c"), "ppr-hole-p-3");
  assert.equal(extractHoleInsideContainer(shell, "root-ftr-slot"), "ppr-hole-l-root-3");

  // Verify metadata.json on disk also persisted the 6 recomposed holes (no stale 5-hole metadata)
  const homeMetaAfterAdd = JSON.parse(fs.readFileSync(path.join(DIST2, "metadata.json"), "utf8"));
  assert.deepEqual(
    [...homeMetaAfterAdd.holes].sort(),
    [
      "ppr-hole-l-root-1",
      "ppr-hole-l-root-2",
      "ppr-hole-l-root-3",
      "ppr-hole-p-1",
      "ppr-hole-p-2",
      "ppr-hole-p-3",
    ].sort()
  );

  assert.ok(templates.get("ppr-hole-l-root-1").includes("HDR:Bob:P2"));
  assert.ok(templates.get("ppr-hole-l-root-2").includes("EXTRA:Bob"));
  assert.ok(templates.get("ppr-hole-p-1").includes("PAGE_A:Bob:postreval"));
  assert.ok(templates.get("ppr-hole-p-2").includes("PAGE_B:Bob:postreval"));
  assert.ok(templates.get("ppr-hole-p-3").includes("PAGE_C:Bob:postreval"));
  assert.ok(templates.get("ppr-hole-l-root-3").includes("FTR:Bob"));
  } finally {
    // Restore root layout back to 2 holes and verify shrinking hole count also stays 100% aligned
    const sfRestore = await callSf("toggleRootExtraAndRevalidate", [false], "/");
    assert.equal(sfRestore.status, 200);
  }
  const resRestored = await getReq("/?tag=restored", { cookie: "u=Cara", "x-probe": "P3" });
  assert.equal(resRestored.status, 200);
  const restoredWire = splitWire(resRestored.text);
  const restoredTemplates = extractTemplates(restoredWire.stream);
  assert.deepEqual(
    [...extractShellHoles(restoredWire.shell)].sort(),
    [...restoredTemplates.keys()].sort()
  );
  assert.equal(restoredTemplates.size, 5);
  assert.ok(restoredTemplates.get("ppr-hole-l-root-2").includes("FTR:Cara"));
  assert.ok(restoredTemplates.get("ppr-hole-p-3").includes("PAGE_C:Cara:restored"));
});

// ============================================================================
// PART 4 (DinouSlotErrorBoundary): Throwing @slot inside PPR layout isolates
// cleanly into @slot/error.tsx without crashing sibling page or PPR holes
// ============================================================================
await check("Part 4: DinouSlotErrorBoundary isolates throwing @slot in PPR layout", async () => {
  const resSlotErr = await getReq("/slot-err?v=alive", { cookie: "u=Grace", "x-probe": "SE" });
  assert.equal(resSlotErr.status, 200);
  assert.ok(resSlotErr.text.includes("FAULTY_SLOT_ISOLATED_OK"));
  assert.ok(resSlotErr.text.includes("SIBLING_PAGE_SURVIVED"));
  assert.ok(resSlotErr.text.includes("SE_HOLE:alive"));
});

// ============================================================================
// PART 5 (ww-dinou-isg-layout.md): Cold ISG Static/ISR Layout above Dynamic
// Page persists layout artifacts on first visit (HTML SSR + /____rsc_layout____)
// & deduplicates concurrent stampedes without re-executing layout on Request #2
// ============================================================================
await check("Part 5: Cold ISG Static/ISR Layout above Dynamic Page", async () => {
  // 5A. HTML SSR Cold ISG on /ops/cold-html-shop/cube/x (NOT in parent getStaticPaths!)
  const xDirHtml = path.join(DIST2, "ops/cold-html-shop/cube/x");
  assert.equal(
    fs.existsSync(path.join(xDirHtml, "layout.metadata.json")),
    false,
    \`[\${BUNDLER}] Cold ISG layout.metadata.json must NOT exist before Request 1\`
  );

  const resX1 = await getReq("/ops/cold-html-shop/cube/x?q=first");
  assert.equal(resX1.status, 200);
  assert.equal(
    fs.existsSync(path.join(xDirHtml, "layout.metadata.json")),
    true,
    \`[\${BUNDLER}] HTML SSR Request 1 must persist cold ISG layout.metadata.json\`
  );
  assert.equal(
    fs.existsSync(path.join(xDirHtml, "shell.layout.own.json")),
    true,
    \`[\${BUNDLER}] HTML SSR Request 1 must persist cold ISG shell.layout.own.json\`
  );
  assert.equal(
    fs.existsSync(path.join(xDirHtml, "layout.rsc")),
    true,
    \`[\${BUNDLER}] HTML SSR Request 1 must persist cold ISG layout.rsc\`
  );
  assert.ok(
    !resX1.headers.get("x-dinou-revalidated"),
    \`[\${BUNDLER}] Cold ISG warmup must NOT emit spurious X-Dinou-Revalidated hint\`
  );

  const layoutExec1 = resX1.text.match(/data-cube-x-layout-exec="(\\d+)"/)?.[1];
  const pageExec1 = resX1.text.match(/data-cube-x-page-exec="(\\d+)"/)?.[1];
  assert.ok(layoutExec1 && pageExec1);

  const resX2 = await getReq("/ops/cold-html-shop/cube/x?q=second");
  assert.equal(resX2.status, 200);
  const layoutExec2 = resX2.text.match(/data-cube-x-layout-exec="(\\d+)"/)?.[1];
  const pageExec2 = resX2.text.match(/data-cube-x-page-exec="(\\d+)"/)?.[1];

  assert.equal(
    layoutExec2,
    layoutExec1,
    \`[\${BUNDLER}] HTML SSR Request 2 must reuse cached ISG layout (got \${layoutExec2} vs \${layoutExec1})\`
  );
  assert.ok(
    Number(pageExec2) > Number(pageExec1),
    \`[\${BUNDLER}] Dynamic page must still re-execute on Request 2 (\${pageExec2} > \${pageExec1})\`
  );
  assert.ok(resX2.text.includes("CUBE_X_PAGE:cold-html-shop:" + pageExec2 + ":second"));

  // 5B. Soft-navigation /____rsc_layout____ Cold ISG on /ops/taller-norte/cube/x
  const xDirSoft = path.join(DIST2, "ops/taller-norte/cube/x");
  assert.equal(fs.existsSync(path.join(xDirSoft, "layout.metadata.json")), false);

  const rscSoft1 = await getReq("/____rsc_layout____/ops/taller-norte/cube/x");
  assert.equal(rscSoft1.status, 200);
  assert.equal(
    fs.existsSync(path.join(xDirSoft, "layout.metadata.json")),
    true,
    \`[\${BUNDLER}] /____rsc_layout____ Request 1 must persist cold ISG layout.metadata.json\`
  );
  assert.equal(
    fs.existsSync(path.join(xDirSoft, "shell.layout.own.json")),
    true,
    \`[\${BUNDLER}] /____rsc_layout____ Request 1 must persist cold ISG shell.layout.own.json\`
  );
  const softMatch1 = rscSoft1.text.match(/CUBE_X_LAYOUT:taller-norte:(\\d+)/) ||
    rscSoft1.text.match(/data-cube-x-layout-exec\\":\\"(\\d+)/);
  const softStateAfter1 = readFixtureState().counts["cube-x-layout:taller-norte"];
  assert.equal(softStateAfter1, 1, \`[\${BUNDLER}] taller-norte cold layout should execute once on soft-nav\`);

  const rscSoft2 = await getReq("/____rsc_layout____/ops/taller-norte/cube/x");
  assert.equal(rscSoft2.status, 200);
  assert.equal(
    readFixtureState().counts["cube-x-layout:taller-norte"],
    1,
    \`[\${BUNDLER}] /____rsc_layout____ Request 2 must hit cached ISG layout (0 re-executions)\`
  );

  // Follow-up HTML SSR visit on taller-norte hits the exact layout warmed by soft-nav!
  const htmlAfterSoft = await getReq("/ops/taller-norte/cube/x?q=after-soft");
  assert.equal(htmlAfterSoft.status, 200);
  assert.equal(
    readFixtureState().counts["cube-x-layout:taller-norte"],
    1,
    \`[\${BUNDLER}] HTML SSR visit after soft-nav warmup must reuse cached ISG layout\`
  );
  assert.ok(htmlAfterSoft.text.includes("CUBE_X_PAGE:taller-norte:1:after-soft"));

  // 5C. Concurrent cold ISG stampede dedup (:isg lock) on /ops/stampede-shop/cube/x
  const xDirStampede = path.join(DIST2, "ops/stampede-shop/cube/x");
  assert.equal(fs.existsSync(path.join(xDirStampede, "layout.metadata.json")), false);

  const [st1, st2, st3] = await Promise.all([
    getReq("/ops/stampede-shop/cube/x?q=s1"),
    getReq("/ops/stampede-shop/cube/x?q=s2"),
    getReq("/ops/stampede-shop/cube/x?q=s3"),
  ]);
  assert.equal(st1.status, 200);
  assert.equal(st2.status, 200);
  assert.equal(st3.status, 200);
  assert.equal(fs.existsSync(path.join(xDirStampede, "layout.metadata.json")), true);
  assert.equal(
    readFixtureState().counts["cube-x-layout:stampede-shop"],
    1,
    \`[\${BUNDLER}] Concurrent cold ISG requests must deduplicate layout render via :isg lock (expected 1 exec)\`
  );

  // 5D. Negative guard: allowISG = false must return 404 and NOT persist cold ISG layout artifacts
  const noIsgDir = path.join(DIST2, "ops/blocked-shop/cube/no-isg");
  assert.equal(fs.existsSync(path.join(noIsgDir, "layout.metadata.json")), false);
  const resNoIsg = await getReq("/ops/blocked-shop/cube/no-isg");
  assert.equal(
    resNoIsg.status,
    404,
    \`[\${BUNDLER}] Layout with allowISG = false must reject unbuilt cold path with 404\`
  );
  assert.equal(
    fs.existsSync(path.join(noIsgDir, "layout.metadata.json")),
    false,
    \`[\${BUNDLER}] Layout with allowISG = false must NOT persist cold ISG artifacts\`
  );
});

// ============================================================================
// PART 6 (yy-ppr.md): Dropping the last layout PPR hole + immediate
// onlyRefreshSlots page splice syncs metadata.json.holes down to []
// ============================================================================
await check("Part 6 (yy-ppr.md): Dropping last layout hole + onlyRefreshSlots syncs metadata.holes to []", async () => {
  const zhdDir = path.join(DIST2, "zero-hole-drop");
  const initialMeta = JSON.parse(
    fs.readFileSync(path.join(zhdDir, "metadata.json"), "utf8")
  );
  assert.ok(
    Array.isArray(initialMeta.holes) &&
      initialMeta.holes.length === 1 &&
      initialMeta.holes[0].startsWith("ppr-hole-l-"),
    \`[\${BUNDLER}] Expected 1 initial layout PPR hole on /zero-hole-drop, got \${JSON.stringify(initialMeta.holes)}\`
  );

  // Trigger layout-only revalidation dropping the last hole + immediate slot tag refresh BEFORE any GET!
  const sfDrop = await callSf("dropZeroHoleLayoutAndRefreshSlot", [], "/zero-hole-drop");
  assert.equal(sfDrop.status, 200);

  const updatedMeta = JSON.parse(
    fs.readFileSync(path.join(zhdDir, "metadata.json"), "utf8")
  );
  assert.deepEqual(
    updatedMeta.holes,
    [],
    \`[\${BUNDLER}] Expected metadata.json.holes to drop cleanly to [] after last layout hole removed + onlyRefreshSlots\`
  );
  const updatedShellHtml = fs.readFileSync(path.join(zhdDir, "shell.html"), "utf8");
  assert.ok(updatedShellHtml.includes("ZHD_SLOT:2"));
  assert.ok(updatedShellHtml.includes("ZHD_LAYOUT_NO_HOLE"));
  assert.ok(!updatedShellHtml.includes("data-ppr-hole="));

  // Subsequent GET takes the 0-hole fast path cleanly
  const resZhd = await getReq("/zero-hole-drop");
  assert.equal(resZhd.status, 200);
  assert.ok(resZhd.text.includes("ZHD_SLOT:2"));
  assert.ok(resZhd.text.includes("ZHD_LAYOUT_NO_HOLE"));
  assert.ok(!resZhd.text.includes("data-ppr-hole="));
});

if (failures.length > 0) {
  throw new Error(
    \`[\${BUNDLER}] \${failures.length} check(s) failed:\\n\` +
      failures.map((f) => \`- \${f.name}: \${f.err?.message || f.err}\`).join("\\n")
  );
}

console.log(\`PPR_SCOPED_HOLES_AND_COLD_ISG_\${BUNDLER.toUpperCase()}_OK\`);
`,
        "utf8"
      );

      const runRes = spawnSync(process.execPath, [verifyScript], {
        cwd: tmpApp,
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
        timeout: 90_000,
      });
      assert.equal(
        runRes.status,
        0,
        `[${bundler}] Verification failed:\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`
      );
      assert.ok(
        runRes.stdout.includes(
          `PPR_SCOPED_HOLES_AND_COLD_ISG_${bundler.toUpperCase()}_OK`
        )
      );
    } finally {
      removeDirSafe(tmpApp);
    }
  }
});
