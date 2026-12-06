// tests/unit/v10-0-10-hardening.test.mjs
// Dinou v10.0.10 Hardening & Regression Suite covering all 4 xx-*.md briefs:
//   1. [xx-concurrent.md / Check #70]: Concurrent cold SSR on asymmetric 3D route
//      (Static PPR L1 -> Dynamic L2 -> Static PPR Page) with onRequest plugin context
//      + cold implicit-bailout route (0 HTTP 500 ReadableStream is locked, 0 cross-request leaks)
//      + hasCustomContextProperties() unit checks + slot refresh + clean background revalidation.
//   2. [xx-keepalive-early-reject.md / Check #91]: HTTP/1.1 Keep-Alive connection tear-down
//      (RFC 9112 §9.6 `Connection: close`) on early 403 CSRF, 413 Content-Length & 413 chunked
//      streaming rejections with unconsumed request bodies, followed by 5 immediate pooled
//      undici fetch() GETs (<2000ms, 0 hangs, 0 ECONNRESET).
//   3. [xx-causal-layout-old.md / Check #81]: Causal `_old` layout snapshot
//      (`shell.layout.own._old.json`) under dynamic ancestors (PPR L3, non-PPR static L3,
//      ancestor L1 revalidation with unchanged L3, mid-ISR dynamic/redirect transition,
//      `dinou export-static` hygiene & distributed storage adapter classification parity).
//   4. [xx-dynamic-router-cache.md / Check #87]: Unified server cache-policy headers
//      (`X-Dinou-Cache-Mode`, `X-Dinou-Revalidate`), inline SSR bootstrap globals
//      (including static child under dynamic ancestor), and client.jsx / client-webpack.jsx parity.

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
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(
        path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js")
      )
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");
const CLI_PATH = path.join(DINOU_ROOT, "cli.js");
const SWC_CACHE_DIR = path.join(REPO_ROOT, ".dinou", ".swc-cache");
fs.mkdirSync(SWC_CACHE_DIR, { recursive: true });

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
  if (!dir) return;
  try {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 120,
    });
  } catch {}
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
        version: "10.0.10",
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

function buildNodeApp(tmpApp, label) {
  const res = spawnSync(process.execPath, [CLI_PATH, "build:node:esbuild"], {
    cwd: tmpApp,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_ENV: "production",
      SWC_NATIVE_BINDING_CACHE: SWC_CACHE_DIR,
    },
    timeout: 180_000,
  });
  assert.equal(
    res.status,
    0,
    `[${label}] build:node:esbuild failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
  );
}

async function startNodeServer(tmpApp, readyPath = "/") {
  const port = await getFreePort();
  const logs = [];
  const serverEntry = fs.existsSync(path.join(tmpApp, ".dinou/node/server.mjs"))
    ? path.join(tmpApp, ".dinou/node/server.mjs")
    : path.join(tmpApp, ".dinou/node/server.js");
  const child = spawn(process.execPath, [serverEntry], {
    cwd: tmpApp,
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
  const baseUrl = `http://127.0.0.1:${port}`;

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (code=${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await fetch(`${baseUrl}${readyPath}`, {
        signal: AbortSignal.timeout(3000),
      });
      if (res.status === 200) {
        await res.text();
        return { port, baseUrl, child, getLogs };
      }
      await res.text();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  killProcessTree(child);
  throw new Error(`Timed out waiting for ${baseUrl}${readyPath}:\n${getLogs()}`);
}

// ============================================================================
// TEST 1: [xx-concurrent.md / Check #70]
// Concurrent cold SSR on asymmetric 3D route + plugin context + cold implicit bailout
// ============================================================================
test("1. [v10.0.10 / Check #70] Concurrent cold SSR on asymmetric PPR+Dyn route with onRequest plugin context & cold implicit-bailout route returns 200 OK with zero ReadableStream-locked 500s and zero cross-request leakage", async () => {
  const { hasCustomContextProperties } = await import(
    pathToFileURL(path.join(DINOU_ROOT, "core/request-context.js")).href
  );
  assert.equal(typeof hasCustomContextProperties, "function");
  assert.equal(
    hasCustomContextProperties({ req: { url: "/", headers: {}, cookies: {}, query: {} }, res: {} }),
    false
  );
  assert.equal(
    hasCustomContextProperties({
      req: { url: "/", headers: {}, cookies: {}, query: {} },
      res: {},
      cubePluginTenant: "tenant-alpha",
    }),
    true
  );
  assert.equal(
    hasCustomContextProperties({
      req: { url: "/", headers: {}, cookies: {}, query: {}, cubeTraceId: "trace-a" },
      res: {},
    }),
    true
  );

  const tmpApp = createTempDir("tmp-v1010-concurrent-");
  let server = null;
  try {
    writeDinouShim(tmpApp);
    fs.mkdirSync(path.join(tmpApp, "src/plugin-ctx/dyn-l2"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/cold-implicit-bailout/[slug]"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/ctl"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "v1010-concurrent-app", type: "module" }, null, 2)
    );

    fs.writeFileSync(
      path.join(tmpApp, "dinou.config.mjs"),
      `export default {
  plugins: [
    {
      name: "cube-tenant-ctx",
      onRequest(request, rootContext) {
        const pathname = new URL(request.url).pathname;
        if (
          !pathname.includes("/plugin-ctx") &&
          !pathname.startsWith("/____rsc_slot____")
        ) {
          return;
        }
        const headerTenant = request.headers.get("x-cube-tenant");
        let cookieTenant = "";
        const rawCookie = request.headers.get("cookie") || "";
        if (rawCookie) {
          const m = rawCookie.match(/(?:^|;\\s*)cube_tenant=([^;]+)/);
          if (m) cookieTenant = decodeURIComponent(m[1]);
        }
        const tenant = headerTenant || cookieTenant || "";
        if (tenant) {
          rootContext.cubePluginTenant = tenant;
          if (rootContext.req) {
            rootContext.req.cubeTraceId = \`trace-\${tenant}\`;
          }
        }
      },
    },
  ],
};
`
    );

    fs.writeFileSync(
      path.join(tmpApp, "src/_state.ts"),
      `const g = globalThis as any;
if (!g.__V1010_CONC_STATE__) {
  g.__V1010_CONC_STATE__ = { l1ShellSeq: 100, pageShellSeq: 100 };
}
export function getState() {
  return g.__V1010_CONC_STATE__;
}
export function setState(patch: Record<string, any>) {
  Object.assign(g.__V1010_CONC_STATE__, patch);
}
`
    );

    fs.writeFileSync(
      path.join(tmpApp, "src/layout.tsx"),
      `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><head><title>v10.0.10 Concurrent</title></head><body>{children}</body></html>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `export default function Home() { return <main>HOME_READY</main>; }\n`
    );

    // Asymmetric 3D route: Static PPR L1 -> Dynamic L2 (revalidate=0) -> Static PPR Page
    fs.writeFileSync(
      path.join(tmpApp, "src/plugin-ctx/layout_functions.ts"),
      `export const ppr = true;
export const revalidate = 3600;
export function getCacheTags() { return ["cube-plug-l1"]; }
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/plugin-ctx/layout.tsx"),
      `import type { ReactNode } from "react";
import { Suspense } from "react";
import { DinouCacheSlot, getContext } from "dinou/server";
import { getState } from "../_state";

async function L1Hole() {
  const ctx: any = getContext();
  void ctx?.req?.headers;
  await new Promise((r) => setTimeout(r, 25));
  return <div id="l1-hole">{\`L1_HOLE:\${ctx?.cubePluginTenant || "none"}|\${ctx?.req?.cubeTraceId || "none"}\`}</div>;
}

async function L1DynSlot() {
  const ctx: any = getContext();
  void ctx?.req?.headers;
  return <div id="l1-dyn-slot">{\`L1_SLOT:\${ctx?.cubePluginTenant || "none"}|\${ctx?.req?.cubeTraceId || "none"}\`}</div>;
}

export default function PluginCtxL1({ children }: { children: ReactNode }) {
  const ctx: any = getContext();
  const st = getState();
  const shellTenant = ctx?.cubePluginTenant ?? "none";
  return (
    <section data-l1="ok">
      <div id="l1-shell-seq">{\`L1_SHELL_SEQ:\${st.l1ShellSeq}\`}</div>
      <div id="l1-shell-tenant">{\`L1_SHELL_TENANT:\${shellTenant}\`}</div>
      <Suspense fallback={<div>loading-l1-slot</div>}>
        <DinouCacheSlot id="plug-l1-dyn-slot" tags={["plug-l1-dyn-slot-tag"]} revalidate={0}>
          <L1DynSlot />
        </DinouCacheSlot>
      </Suspense>
      <Suspense fallback={<div>loading-l1-hole</div>}>
        <L1Hole />
      </Suspense>
      {children}
    </section>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/plugin-ctx/page_functions.ts"),
      `export const revalidate = 3600;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/plugin-ctx/page.tsx"),
      `export default function Hub() { return <div>HUB_OK</div>; }\n`
    );

    fs.writeFileSync(
      path.join(tmpApp, "src/plugin-ctx/dyn-l2/layout_functions.ts"),
      `export const revalidate = 0;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/plugin-ctx/dyn-l2/layout.tsx"),
      `import type { ReactNode } from "react";
import { DinouCacheSlot, getContext } from "dinou/server";

async function L2DynSlot() {
  const ctx: any = getContext();
  return <div id="l2-dyn-slot">{\`L2_SLOT:\${ctx?.cubePluginTenant || "none"}|\${ctx?.req?.cubeTraceId || "none"}\`}</div>;
}

export default async function DynL2Layout({ children }: { children: ReactNode }) {
  const ctx: any = getContext();
  await new Promise((r) => setTimeout(r, 25));
  return (
    <div data-l2="ok">
      <div id="l2-host">{\`L2_HOST:\${ctx?.cubePluginTenant || "none"}|\${ctx?.req?.cubeTraceId || "none"}\`}</div>
      <DinouCacheSlot id="plug-l2-dyn-slot" tags={["plug-l2-dyn-slot-tag"]} revalidate={0}>
        <L2DynSlot />
      </DinouCacheSlot>
      {children}
    </div>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/plugin-ctx/dyn-l2/page_functions.ts"),
      `export const ppr = true;
export const revalidate = 3600;
export function getCacheTags() { return ["cube-plug-page"]; }
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/plugin-ctx/dyn-l2/page.tsx"),
      `import { Suspense } from "react";
import { getContext } from "dinou/server";
import { getState } from "../../_state";

async function PageHole() {
  const ctx: any = getContext();
  void ctx?.req?.headers;
  await new Promise((r) => setTimeout(r, 25));
  return <div id="page-hole">{\`PAGE_HOLE:\${ctx?.cubePluginTenant || "none"}|\${ctx?.req?.cubeTraceId || "none"}\`}</div>;
}

export default function DynL2Page() {
  const ctx: any = getContext();
  const st = getState();
  const shellTenant = ctx?.cubePluginTenant ?? "none";
  return (
    <article>
      <div id="page-shell-seq">{\`PAGE_SHELL_SEQ:\${st.pageShellSeq}\`}</div>
      <div id="page-shell-tenant">{\`PAGE_SHELL_TENANT:\${shellTenant}\`}</div>
      <Suspense fallback={<div>loading-page-hole</div>}>
        <PageHole />
      </Suspense>
    </article>
  );
}
`
    );

    // Cold implicit-bailout route (static config, non-PPR, non-plugin, reads req.headers mid-render)
    fs.writeFileSync(
      path.join(tmpApp, "src/cold-implicit-bailout/[slug]/page_functions.ts"),
      `export const revalidate = 3600;
export const allowISG = true;
export function getStaticPaths() { return []; }
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/cold-implicit-bailout/[slug]/page.tsx"),
      `import { getContext } from "dinou/server";
export default async function ColdImplicitBailoutPage({ params }: { params: { slug: string } }) {
  const ctx = getContext();
  await new Promise((r) => setTimeout(r, 30));
  const probe = String(ctx?.req?.headers?.["x-probe"] || "missing");
  return <main>{\`IMPLICIT_BAILOUT:\${params.slug}:\${probe}\`}</main>;
}
`
    );

    // Control route to mutate state & revalidate shells cleanly
    fs.writeFileSync(
      path.join(tmpApp, "src/ctl/page_functions.ts"),
      `export const revalidate = 0;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/ctl/page.tsx"),
      `import { getContext, revalidateLayout, revalidatePage } from "dinou/server";
import { setState } from "../_state";

export default async function CtlPage() {
  const ctx = getContext();
  const l1 = Number(ctx?.req?.query?.l1 || 0);
  const pg = Number(ctx?.req?.query?.pg || 0);
  if (l1 > 0 || pg > 0) {
    setState({ ...(l1 > 0 ? { l1ShellSeq: l1 } : {}), ...(pg > 0 ? { pageShellSeq: pg } : {}) });
    await revalidateLayout("/plugin-ctx");
    await revalidatePage("/plugin-ctx/dyn-l2");
  }
  return <div>CTL_OK</div>;
}
`
    );

    buildNodeApp(tmpApp, "Check #70");
    // Only probe "/" so neither /plugin-ctx/dyn-l2 nor /cold-implicit-bailout/item-1 is warmed!
    server = await startNodeServer(tmpApp, "/");

    // 1A. Concurrent header-only GET requests (NO cookies, NO query string) to COLD /plugin-ctx/dyn-l2
    const [resA, resB] = await Promise.all([
      fetch(`${server.baseUrl}/plugin-ctx/dyn-l2`, {
        headers: { "x-cube-tenant": "tenant-alpha" },
      }),
      fetch(`${server.baseUrl}/plugin-ctx/dyn-l2`, {
        headers: { "x-cube-tenant": "tenant-beta" },
      }),
    ]);
    const [htmlA, htmlB] = await Promise.all([resA.text(), resB.text()]);
    assert.equal(resA.status, 200, `Expected 200 for tenant-alpha, got ${resA.status}\nLogs:\n${server.getLogs()}`);
    assert.equal(resB.status, 200, `Expected 200 for tenant-beta (no ReadableStream is locked 500!), got ${resB.status}\nLogs:\n${server.getLogs()}`);
    assert.ok(!server.getLogs().includes("ReadableStream is locked"), `Server logged ReadableStream is locked:\n${server.getLogs()}`);

    for (const [label, html, mine, other] of [
      ["A", htmlA, "tenant-alpha", "tenant-beta"],
      ["B", htmlB, "tenant-beta", "tenant-alpha"],
    ]) {
      assert.ok(html.includes(`L1_SHELL_TENANT:none`), `[${label}] L1 shell must stay pure (none)`);
      assert.ok(html.includes(`PAGE_SHELL_TENANT:none`), `[${label}] Page shell must stay pure (none)`);
      assert.ok(html.includes(`L1_HOLE:${mine}|trace-${mine}`), `[${label}] L1 hole missing ${mine}`);
      assert.ok(html.includes(`L1_SLOT:${mine}|trace-${mine}`), `[${label}] L1 slot missing ${mine}`);
      assert.ok(html.includes(`L2_HOST:${mine}|trace-${mine}`), `[${label}] L2 host missing ${mine}`);
      assert.ok(html.includes(`L2_SLOT:${mine}|trace-${mine}`), `[${label}] L2 slot missing ${mine}`);
      assert.ok(html.includes(`PAGE_HOLE:${mine}|trace-${mine}`), `[${label}] Page hole missing ${mine}`);
      assert.ok(!html.includes(other), `[${label}] Cross-request leak detected: found ${other} in ${mine} response!`);
    }

    // 1B. Concurrent header-only GET requests to COLD implicit-bailout route (non-PPR, non-plugin)
    const [impA, impB] = await Promise.all([
      fetch(`${server.baseUrl}/cold-implicit-bailout/item-1`, {
        headers: { "x-probe": "probe-1" },
      }),
      fetch(`${server.baseUrl}/cold-implicit-bailout/item-1`, {
        headers: { "x-probe": "probe-2" },
      }),
    ]);
    const [impHtmlA, impHtmlB] = await Promise.all([impA.text(), impB.text()]);
    assert.equal(impA.status, 200, `Cold implicit bailout A expected 200, got ${impA.status}`);
    assert.equal(impB.status, 200, `Cold implicit bailout B expected 200, got ${impB.status}`);
    assert.ok(impHtmlA.includes("IMPLICIT_BAILOUT:item-1:probe-1") && !impHtmlA.includes("probe-2"));
    assert.ok(impHtmlB.includes("IMPLICIT_BAILOUT:item-1:probe-2") && !impHtmlB.includes("probe-1"));

    // 1C. Live /____rsc_slot____ refresh with switched cookie tenant
    const slotL2Res = await fetch(`${server.baseUrl}/____rsc_slot____/plug-l2-dyn-slot`, {
      headers: {
        cookie: "cube_tenant=tenant-slot",
        "x-dinou-current-path": "/plugin-ctx/dyn-l2",
      },
    });
    assert.equal(slotL2Res.status, 200);
    const slotL2Body = await slotL2Res.text();
    assert.ok(slotL2Body.includes("tenant-slot") && slotL2Body.includes("trace-tenant-slot"));

    // 1D. Background revalidateLayout + revalidatePage preserves clean shell-tenant:none
    const ctlRes = await fetch(`${server.baseUrl}/ctl?l1=797&pg=798`);
    assert.equal(ctlRes.status, 200);
    await ctlRes.text();
    const afterRes = await fetch(`${server.baseUrl}/plugin-ctx/dyn-l2`, {
      headers: { cookie: "cube_tenant=tenant-after" },
    });
    assert.equal(afterRes.status, 200);
    const afterHtml = await afterRes.text();
    assert.ok(afterHtml.includes("L1_SHELL_SEQ:797") && afterHtml.includes("L1_SHELL_TENANT:none"));
    assert.ok(afterHtml.includes("PAGE_SHELL_SEQ:798") && afterHtml.includes("PAGE_SHELL_TENANT:none"));
    assert.ok(afterHtml.includes("PAGE_HOLE:tenant-after|trace-tenant-after"));
  } finally {
    killProcessTree(server?.child);
    removeDirSafe(tmpApp);
  }
});

// ============================================================================
// TEST 2: [xx-keepalive-early-reject.md / Check #91]
// HTTP/1.1 Keep-Alive connection teardown on early 403 / 413 with unconsumed body
// ============================================================================
test("2. [v10.0.10 / Check #91] Early 403 CSRF & 413 Payload Too Large (Content-Length & chunked streaming) send Connection: close so pooled undici keep-alive GETs never hang 65s or throw ECONNRESET", async () => {
  const tmpApp = createTempDir("tmp-v1010-keepalive-");
  let server = null;
  try {
    writeDinouShim(tmpApp);
    fs.mkdirSync(path.join(tmpApp, "src/boom"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "v1010-keepalive-app", type: "module" }, null, 2)
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/actions.ts"),
      `"use server";
export async function pingAction(val: string) {
  return { ok: true, val };
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/PingBtn.tsx"),
      `"use client";
import { pingAction } from "./actions";
export default function PingBtn() {
  return <button onClick={() => pingAction("ok")}>Ping</button>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/layout.tsx"),
      `import type { ReactNode } from "react";
export default function Layout({ children }: { children: ReactNode }) {
  return <html><head><title>KeepAlive</title></head><body>{children}</body></html>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `import PingBtn from "./PingBtn";
export default function Home() { return <main>KEEPALIVE_HOME_OK<PingBtn /></main>; }
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/boom/page_functions.ts"),
      `export const revalidate = 0;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/boom/page.tsx"),
      `export default function BoomPage() { throw new Error("DELIBERATE_500"); }\n`
    );

    buildNodeApp(tmpApp, "Check #91");
    server = await startNodeServer(tmpApp, "/");

    // 2A. Early 403 CSRF rejection with unconsumed JSON body
    const res403 = await fetch(`${server.baseUrl}/____server_function____`, {
      method: "POST",
      headers: {
        origin: "https://evil.invalid",
        "x-server-function-call": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ id: "file:///src/actions.ts#pingAction", args: ["evil"] }),
      signal: AbortSignal.timeout(3000),
    });
    assert.equal(res403.status, 403);
    assert.equal(
      String(res403.headers.get("connection") || "").toLowerCase(),
      "close",
      "Early 403 with unconsumed POST body MUST emit Connection: close"
    );
    await res403.text();

    // Helper: On Windows (Winsock2), closing a server socket while >1MB of client POST body
    // remains unread in the kernel receive buffer triggers TCP RST (RFC 9112 §9.6), which can
    // race undici's read of the 413 response and surface as `read ECONNRESET` on the oversized
    // upload itself. Verify 413 + Connection: close deterministically via header-first probe too.
    const isOversizedUploadReset = (err) => {
      const code = err?.cause?.code || err?.code || "";
      return code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET";
    };
    const headerOnly413 = await new Promise((resolve, reject) => {
      const req = http.request(
        `${server.baseUrl}/____server_function____`,
        {
          method: "POST",
          headers: {
            origin: server.baseUrl,
            "x-server-function-call": "1",
            "content-type": "application/json",
            "content-length": String(1280 * 1024),
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              connection: String(res.headers.connection || "").toLowerCase(),
              body: Buffer.concat(chunks).toString("utf8"),
            })
          );
          res.on("error", reject);
        }
      );
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(new Error("header-only 413 probe timed out")));
      req.flushHeaders();
    });
    assert.equal(headerOnly413.status, 413, "Header-only oversized Content-Length MUST return 413");
    assert.equal(
      headerOnly413.connection,
      "close",
      "Header-only 413 MUST emit Connection: close"
    );

    // 2B. Early 413 Payload Too Large with explicit Content-Length (1.25 MB > 1 MB cap)
    const hugeJson = JSON.stringify({
      id: "file:///src/actions.ts#pingAction",
      args: ["X".repeat(1280 * 1024)],
    });
    try {
      const res413Len = await fetch(`${server.baseUrl}/____server_function____`, {
        method: "POST",
        headers: {
          origin: server.baseUrl,
          "x-server-function-call": "1",
          "content-type": "application/json",
        },
        body: hugeJson,
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(res413Len.status, 413);
      assert.equal(
        String(res413Len.headers.get("connection") || "").toLowerCase(),
        "close",
        "413 with Content-Length MUST emit Connection: close"
      );
      await res413Len.text();
    } catch (err) {
      if (!(IS_WIN && isOversizedUploadReset(err))) {
        throw err;
      }
    }

    // 2C. Streaming/chunked 413 (NO Content-Length, hits readRequestBodyWithLimit streaming loop)
    const chunkBytes = new TextEncoder().encode("Y".repeat(256 * 1024));
    let sentChunks = 0;
    const hugeStream = new ReadableStream({
      pull(controller) {
        if (sentChunks < 6) {
          sentChunks++;
          controller.enqueue(chunkBytes);
        } else {
          controller.close();
        }
      },
    });
    try {
      const res413Stream = await fetch(`${server.baseUrl}/____server_function____`, {
        method: "POST",
        duplex: "half",
        headers: {
          origin: server.baseUrl,
          "x-server-function-call": "1",
          "content-type": "application/json",
        },
        body: hugeStream,
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(res413Stream.status, 413);
      assert.equal(
        String(res413Stream.headers.get("connection") || "").toLowerCase(),
        "close",
        "Streaming chunked 413 MUST emit Connection: close"
      );
      await res413Stream.text();
    } catch (err) {
      if (!(IS_WIN && isOversizedUploadReset(err))) {
        throw err;
      }
    }

    // 2D. Immediately fire 5 consecutive GET requests using the SAME default keep-alive pool
    const t0 = Date.now();
    for (let i = 0; i < 5; i++) {
      const target = i === 1 ? "/boom" : "/";
      const expectedStatus = i === 1 ? 500 : 200;
      const gRes = await fetch(`${server.baseUrl}${target}`, {
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(
        gRes.status,
        expectedStatus,
        `Follow-up GET #${i + 1} (${target}) expected ${expectedStatus}, got ${gRes.status}`
      );
      const body = await gRes.text();
      if (expectedStatus === 200) {
        assert.ok(body.includes("KEEPALIVE_HOME_OK"));
      }
    }
    const elapsedMs = Date.now() - t0;
    assert.ok(
      elapsedMs < 3000,
      `5 follow-up keep-alive GETs took ${elapsedMs}ms (possible keep-alive stall!)`
    );
    assert.equal(server.child.exitCode, null, "Server process MUST remain alive after streaming 413");
  } finally {
    killProcessTree(server?.child);
    removeDirSafe(tmpApp);
  }
});

// ============================================================================
// TEST 3: [xx-causal-layout-old.md / Check #81]
// Causal `_old` layout snapshot (`shell.layout.own._old.json`) under dynamic ancestors
// ============================================================================
test("3. [v10.0.10 / Check #81] Causal _old layout snapshot (shell.layout.own._old.json) under dynamic ancestors: PPR L3, non-PPR L3, ancestor L1 revalidation, mid-ISR redirect transition, export-static hygiene & storage adapters", async () => {
  const {
    FileSystemStorage,
    CloudflareKVStorage,
    DenoKVStorage,
    RedisStorage,
    readDist2Fallback,
  } = await import(
    pathToFileURL(path.join(DINOU_ROOT, "core/storage-adapter.js")).href
  );
  const { shouldExportDist2File } = await import(
    pathToFileURL(path.join(DINOU_ROOT, "core/static-assets.js")).href
  );

  // 3F-unit: Storage adapter key classification + export-static filter
  assert.equal(shouldExportDist2File("triple-asym/dyn-l2/l3/shell.layout.own._old.json"), false);
  assert.equal(shouldExportDist2File("triple-asym/dyn-l2/l3/shell.layout._old.json"), false);

  const cfMockStore = new Map();
  const cfStorage = new CloudflareKVStorage({
    async get(k) { return cfMockStore.get(k) ?? null; },
    async getWithMetadata(k) { return { value: cfMockStore.get(k) ?? null, metadata: null }; },
    async put(k, v) { cfMockStore.set(k, v); },
    async delete(k) { cfMockStore.delete(k); },
    async list() { return { keys: [], list_complete: true }; },
  });
  assert.equal(
    cfStorage._companionMetaKey("triple-asym/dyn-l2/l3/shell.layout.own._old.json"),
    "triple-asym/dyn-l2/l3/layout.metadata.json"
  );
  assert.equal(
    cfStorage._companionMetaKey("shell.layout.own._old.json"),
    "layout.metadata.json"
  );
  // Ensure RedisStorage & DenoKVStorage can round-trip shell.layout.own._old.json
  const redisMap = new Map();
  const redisStorage = new RedisStorage({
    async get(k) { return redisMap.get(k) ?? null; },
    async set(k, v) { redisMap.set(k, v); },
    async del(...ks) { ks.forEach((k) => redisMap.delete(k)); },
    async keys() { return Array.from(redisMap.keys()); },
  });
  await redisStorage.set("a/b/shell.layout.own._old.json", '{"v":1}');
  assert.equal((await redisStorage.get("a/b/shell.layout.own._old.json"))?.content, '{"v":1}');

  const denoMap = new Map();
  const denoStorage = new DenoKVStorage({
    async get(k) { return { value: denoMap.get(JSON.stringify(k)) ?? null }; },
    async set(k, v) { denoMap.set(JSON.stringify(k), v); },
    async delete(k) { denoMap.delete(JSON.stringify(k)); },
    atomic() {
      const ops = [];
      return {
        set(k, v) { ops.push(["set", k, v]); return this; },
        delete(k) { ops.push(["del", k]); return this; },
        async commit() {
          for (const [op, k, v] of ops) {
            if (op === "set") denoMap.set(JSON.stringify(k), v);
            else denoMap.delete(JSON.stringify(k));
          }
          return { ok: true };
        },
      };
    },
    async *list() {},
  });
  await denoStorage.set("a/b/shell.layout.own._old.json", '{"v":1}');
  assert.equal((await denoStorage.get("a/b/shell.layout.own._old.json"))?.content, '{"v":1}');

  const tmpApp = createTempDir("tmp-v1010-causal-");
  let server = null;
  try {
    writeDinouShim(tmpApp);
    fs.mkdirSync(path.join(tmpApp, "src/triple-asym/dyn-l2/l3"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/nonppr-asym/dyn-l2/l3"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/mid-dyn-asym/dyn-l2/l3"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/redirected-target"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/ctl"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "v1010-causal-app", type: "module" }, null, 2)
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/_state.ts"),
      `const g = globalThis as any;
if (!g.__V1010_CAUSAL__) {
  g.__V1010_CAUSAL__ = {
    l1Seq: 501,
    l3Seq: 800,
    pageSeq: 801,
    nonPprL3Seq: 700,
    midDynL3Seq: 601,
    midDynRedirect: false,
  };
}
export function getState() { return g.__V1010_CAUSAL__; }
export function setState(patch: Record<string, any>) { Object.assign(g.__V1010_CAUSAL__, patch); }
`
    );

    fs.writeFileSync(
      path.join(tmpApp, "src/layout.tsx"),
      `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return <html><head><title>Causal</title></head><body>{children}</body></html>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `export default function Home() { return <main>CAUSAL_HOME</main>; }\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/redirected-target/page.tsx"),
      `export default function Redirected() { return <main>REDIRECTED_TARGET</main>; }\n`
    );

    // Route 1: PPR L1 -> Dynamic L2 -> PPR L3 -> PPR Page
    fs.writeFileSync(
      path.join(tmpApp, "src/triple-asym/layout_functions.ts"),
      `export const ppr = true; export const revalidate = 3600;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/triple-asym/layout.tsx"),
      `import type { ReactNode } from "react";
import { Suspense } from "react";
import { getContext } from "dinou/server";
import { getState } from "../_state";
async function L1Hole() { void getContext()?.req?.headers; return <span>L1_HOLE</span>; }
export default function TripleL1({ children }: { children: ReactNode }) {
  return <section><div>TA_L1_SEQ:{getState().l1Seq}</div><Suspense fallback={<span>...</span>}><L1Hole /></Suspense>{children}</section>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/triple-asym/dyn-l2/layout_functions.ts"),
      `export const revalidate = 0;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/triple-asym/dyn-l2/layout.tsx"),
      `import type { ReactNode } from "react";
export default function TripleDynL2({ children }: { children: ReactNode }) {
  return <div><span>TA_DYN_L2</span>{children}</div>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/triple-asym/dyn-l2/l3/layout_functions.ts"),
      `export const ppr = true; export const revalidate = 3600;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/triple-asym/dyn-l2/l3/layout.tsx"),
      `import type { ReactNode } from "react";
import { Suspense } from "react";
import { getContext } from "dinou/server";
import { getState } from "../../../_state";
async function L3Hole() { void getContext()?.req?.headers?.["user-agent"]; return <span>L3_HOLE</span>; }
export default function TripleL3({ children }: { children: ReactNode }) {
  return <div><span>TA_L3_SEQ:{getState().l3Seq}</span><Suspense fallback={<span>...</span>}><L3Hole /></Suspense>{children}</div>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/triple-asym/dyn-l2/l3/page_functions.ts"),
      `export const ppr = true; export const revalidate = 3600;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/triple-asym/dyn-l2/l3/page.tsx"),
      `import { Suspense } from "react";
import { getContext } from "dinou/server";
import { getState } from "../../../_state";
async function PageHole() { void getContext()?.req?.headers; return <span>P_HOLE</span>; }
export default function TriplePage() {
  return <main><span>TA_PAGE_SEQ:{getState().pageSeq}</span><Suspense fallback={<span>...</span>}><PageHole /></Suspense></main>;
}
`
    );

    // Route 2: Non-PPR static L1 -> Dynamic L2 -> Non-PPR static L3 -> static Page
    fs.writeFileSync(
      path.join(tmpApp, "src/nonppr-asym/layout_functions.ts"),
      `export const revalidate = 3600;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/nonppr-asym/layout.tsx"),
      `import type { ReactNode } from "react";
export default function NonPprL1({ children }: { children: ReactNode }) {
  return <section><span>NP_L1</span>{children}</section>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/nonppr-asym/dyn-l2/layout_functions.ts"),
      `export const revalidate = 0;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/nonppr-asym/dyn-l2/layout.tsx"),
      `import type { ReactNode } from "react";
export default function NonPprDynL2({ children }: { children: ReactNode }) {
  return <div><span>NP_DYN_L2</span>{children}</div>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/nonppr-asym/dyn-l2/l3/layout_functions.ts"),
      `export const revalidate = 3600;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/nonppr-asym/dyn-l2/l3/layout.tsx"),
      `import type { ReactNode } from "react";
import { getState } from "../../../_state";
export default function NonPprL3({ children }: { children: ReactNode }) {
  return <div><span>NP_L3_SEQ:{getState().nonPprL3Seq}</span>{children}</div>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/nonppr-asym/dyn-l2/l3/page_functions.ts"),
      `export const revalidate = 3600;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/nonppr-asym/dyn-l2/l3/page.tsx"),
      `export default function NonPprPage() { return <main>NP_PAGE</main>; }\n`
    );

    // Route 3: Mid-ISR dynamic/redirect transition on L3 under Dynamic L2
    fs.writeFileSync(
      path.join(tmpApp, "src/mid-dyn-asym/layout_functions.ts"),
      `export const revalidate = 3600;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/mid-dyn-asym/layout.tsx"),
      `import type { ReactNode } from "react";
export default function MidL1({ children }: { children: ReactNode }) {
  return <section><span>MID_L1</span>{children}</section>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/mid-dyn-asym/dyn-l2/layout_functions.ts"),
      `export const revalidate = 0;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/mid-dyn-asym/dyn-l2/layout.tsx"),
      `import type { ReactNode } from "react";
export default function MidDynL2({ children }: { children: ReactNode }) {
  return <div><span>MID_DYN_L2</span>{children}</div>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/mid-dyn-asym/dyn-l2/l3/layout_functions.ts"),
      `export const revalidate = 3600;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/mid-dyn-asym/dyn-l2/l3/layout.tsx"),
      `import type { ReactNode } from "react";
import { redirect } from "dinou";
import { getState } from "../../../_state";
export default function MidL3({ children }: { children: ReactNode }) {
  const st = getState();
  if (st.midDynRedirect) {
    redirect("/redirected-target");
  }
  return <div><span>MID_L3_SEQ:{st.midDynL3Seq}</span>{children}</div>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/mid-dyn-asym/dyn-l2/l3/page_functions.ts"),
      `export const revalidate = 3600;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/mid-dyn-asym/dyn-l2/l3/page.tsx"),
      `export default function MidPage() { return <main>MID_PAGE</main>; }\n`
    );

    // Control endpoint for mutations + revalidateLayout / revalidatePage
    fs.writeFileSync(
      path.join(tmpApp, "src/ctl/page_functions.ts"),
      `export const revalidate = 0;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/ctl/page.tsx"),
      `import { getContext, revalidateLayout, revalidatePage } from "dinou/server";
import { setState } from "../_state";

export default async function Ctl() {
  const q = getContext()?.req?.query || {};
  const patch: Record<string, any> = {};
  if (q.l1Seq) patch.l1Seq = Number(q.l1Seq);
  if (q.l3Seq) patch.l3Seq = Number(q.l3Seq);
  if (q.pageSeq) patch.pageSeq = Number(q.pageSeq);
  if (q.nonPprL3Seq) patch.nonPprL3Seq = Number(q.nonPprL3Seq);
  if (q.midDynL3Seq) patch.midDynL3Seq = Number(q.midDynL3Seq);
  if (q.midDynRedirect !== undefined) patch.midDynRedirect = q.midDynRedirect === "1";
  if (Object.keys(patch).length > 0) setState(patch);

  if (q.revalLayout) await revalidateLayout(String(q.revalLayout));
  if (q.revalPage) await revalidatePage(String(q.revalPage));
  return <div>CTL_DONE</div>;
}
`
    );

    buildNodeApp(tmpApp, "Check #81");
    server = await startNodeServer(tmpApp, "/");

    // 3A. Main Check #81: PPR L3 under Dynamic L2 (V1=853/854 -> V2=860/861)
    await (
      await fetch(
        `${server.baseUrl}/ctl?l3Seq=853&pageSeq=854&revalLayout=/triple-asym/dyn-l2/l3&revalPage=/triple-asym/dyn-l2/l3`
      )
    ).text();

    const l3MetaPath = path.join(tmpApp, ".dinou/dist2/triple-asym/dyn-l2/l3/layout.metadata.json");
    const pgMetaPath = path.join(tmpApp, ".dinou/dist2/triple-asym/dyn-l2/l3/metadata.json");
    const v1LayoutBuildId = String(JSON.parse(fs.readFileSync(l3MetaPath, "utf8")).generatedAt);
    const v1PageBuildId = String(JSON.parse(fs.readFileSync(pgMetaPath, "utf8")).generatedAt);

    // Ensure T2 > T1 cleanly
    await new Promise((r) => setTimeout(r, 25));
    await (
      await fetch(
        `${server.baseUrl}/ctl?l3Seq=860&pageSeq=861&revalLayout=/triple-asym/dyn-l2/l3&revalPage=/triple-asym/dyn-l2/l3`
      )
    ).text();

    const ownOldPath = path.join(tmpApp, ".dinou/dist2/triple-asym/dyn-l2/l3/shell.layout.own._old.json");
    assert.ok(fs.existsSync(ownOldPath), "Expected shell.layout.own._old.json to be persisted on disk");

    // Also verify FileSystemStorage & readDist2Fallback classify shell.layout.own._old.json cleanly
    const fsStore = new FileSystemStorage(path.join(tmpApp, ".dinou/dist2"));
    const ownOldItem = await fsStore.get("triple-asym/dyn-l2/l3/shell.layout.own._old.json");
    assert.ok(ownOldItem?.content?.includes("853"), "FileSystemStorage must read shell.layout.own._old.json");
    const prevCwd = process.cwd();
    try {
      process.chdir(tmpApp);
      const fallbackItem = await readDist2Fallback(
        redisStorage,
        "triple-asym/dyn-l2/l3/shell.layout.own._old.json"
      );
      assert.ok(fallbackItem?.content?.includes("853"), "readDist2Fallback must hydrate shell.layout.own._old.json");
    } finally {
      process.chdir(prevCwd);
    }

    const oldPage = await (
      await fetch(`${server.baseUrl}/____rsc_page____/triple-asym/dyn-l2/l3?____build_id____=${v1PageBuildId}`)
    ).text();
    const freshPage = await (
      await fetch(`${server.baseUrl}/____rsc_page____/triple-asym/dyn-l2/l3`)
    ).text();
    const oldLayout = await (
      await fetch(`${server.baseUrl}/____rsc_layout____/triple-asym/dyn-l2/l3?____build_id____=${v1LayoutBuildId}`)
    ).text();
    const freshLayout = await (
      await fetch(`${server.baseUrl}/____rsc_layout____/triple-asym/dyn-l2/l3`)
    ).text();

    assert.ok(oldPage.includes("854") && !oldPage.includes("861"), `oldPage expected 854, got: ${oldPage.slice(0, 300)}`);
    assert.ok(freshPage.includes("861"), `freshPage expected 861`);
    assert.ok(oldLayout.includes("853") && !oldLayout.includes("860"), `oldLayout expected causal 853 (not 860!), got: ${oldLayout.slice(0, 400)}`);
    assert.ok(freshLayout.includes("860"), `freshLayout expected 860`);

    // 3B. Non-PPR static L3 under Dynamic L2
    await (
      await fetch(`${server.baseUrl}/ctl?nonPprL3Seq=711&revalLayout=/nonppr-asym/dyn-l2/l3`)
    ).text();
    const npMetaV1 = String(
      JSON.parse(
        fs.readFileSync(path.join(tmpApp, ".dinou/dist2/nonppr-asym/dyn-l2/l3/layout.metadata.json"), "utf8")
      ).generatedAt
    );
    await new Promise((r) => setTimeout(r, 25));
    await (
      await fetch(`${server.baseUrl}/ctl?nonPprL3Seq=722&revalLayout=/nonppr-asym/dyn-l2/l3`)
    ).text();
    const npOld = await (
      await fetch(`${server.baseUrl}/____rsc_layout____/nonppr-asym/dyn-l2/l3?____build_id____=${npMetaV1}`)
    ).text();
    const npFresh = await (
      await fetch(`${server.baseUrl}/____rsc_layout____/nonppr-asym/dyn-l2/l3`)
    ).text();
    assert.ok(npOld.includes("711") && !npOld.includes("722"), `Non-PPR oldLayout expected 711, got: ${npOld.slice(0, 300)}`);
    assert.ok(npFresh.includes("722"), `Non-PPR freshLayout expected 722`);

    // 3C. Ancestor L1 revalidates (501 -> 502) while leaf L3 stays unchanged (T1 === L3.generatedAt)
    const t1LeafUnchanged = String(JSON.parse(fs.readFileSync(l3MetaPath, "utf8")).generatedAt);
    await new Promise((r) => setTimeout(r, 25));
    await (
      await fetch(`${server.baseUrl}/ctl?l1Seq=502&revalLayout=/triple-asym`)
    ).text();
    const ancOld = await (
      await fetch(`${server.baseUrl}/____rsc_layout____/triple-asym/dyn-l2/l3?____build_id____=${t1LeafUnchanged}`)
    ).text();
    const ancFresh = await (
      await fetch(`${server.baseUrl}/____rsc_layout____/triple-asym/dyn-l2/l3`)
    ).text();
    assert.ok(ancOld.includes("501") && !ancOld.includes("502"), `Ancestor L1 causal _old expected 501, got: ${ancOld.slice(0, 400)}`);
    assert.ok(ancFresh.includes("502"), `Ancestor L1 fresh expected 502`);

    // 3D. Mid-ISR dynamic/redirect transition of L3 under Dynamic L2
    await (
      await fetch(`${server.baseUrl}/ctl?midDynL3Seq=601&midDynRedirect=0&revalLayout=/mid-dyn-asym/dyn-l2/l3`)
    ).text();
    const midMetaV1 = String(
      JSON.parse(
        fs.readFileSync(path.join(tmpApp, ".dinou/dist2/mid-dyn-asym/dyn-l2/l3/layout.metadata.json"), "utf8")
      ).generatedAt
    );
    await new Promise((r) => setTimeout(r, 25));
    await (
      await fetch(`${server.baseUrl}/ctl?midDynRedirect=1&revalLayout=/mid-dyn-asym/dyn-l2/l3`)
    ).text();
    const midOldRes = await fetch(
      `${server.baseUrl}/____rsc_layout____/mid-dyn-asym/dyn-l2/l3?____build_id____=${midMetaV1}`
    );
    const midOldBody = await midOldRes.text();
    assert.equal(midOldRes.status, 200);
    assert.equal(midOldRes.headers.get("x-rsc-redirect"), null, "Causal _old MUST NOT emit x-rsc-redirect");
    assert.ok(midOldBody.includes("601"), `Mid-ISR dynamic causal _old expected 601, got: ${midOldBody.slice(0, 400)}`);

    const midFreshRes = await fetch(`${server.baseUrl}/____rsc_layout____/mid-dyn-asym/dyn-l2/l3`);
    await midFreshRes.text();
    assert.equal(midFreshRes.headers.get("x-rsc-redirect"), "/redirected-target");

    // Stop server before running export-static hygiene check
    killProcessTree(server.child);
    server = null;

    // 3E. Static export hygiene: zero shell.layout.own._old.json / shell.layout._old.json in out/
    const expRes = spawnSync(process.execPath, [CLI_PATH, "export-static"], {
      cwd: tmpApp,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "production",
        SWC_NATIVE_BINDING_CACHE: SWC_CACHE_DIR,
      },
      timeout: 180_000,
    });
    assert.equal(expRes.status, 0, `export-static failed:\n${expRes.stdout}\n${expRes.stderr}`);
    const walkOut = (dir, acc = []) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walkOut(full, acc);
        else acc.push(full.replace(/\\/g, "/"));
      }
      return acc;
    };
    const outFiles = walkOut(path.join(tmpApp, "out"));
    const leakedOld = outFiles.filter((f) => /shell\.layout(?:\.own)?\._old\.json$/i.test(f));
    assert.deepEqual(leakedOld, [], `export-static leaked internal _old shell JSON(s): ${leakedOld.join(", ")}`);
  } finally {
    killProcessTree(server?.child);
    removeDirSafe(tmpApp);
  }
});

// ============================================================================
// TEST 4: [xx-dynamic-router-cache.md / Check #87]
// Server X-Dinou-Cache-Mode / X-Dinou-Revalidate headers, inline SSR bootstrap & client parity
// ============================================================================
test("4. [v10.0.10 / Check #87] Server emits unified X-Dinou-Cache-Mode / X-Dinou-Revalidate headers & inline SSR bootstrap globals (isolating static child under dynamic ancestor), with client.jsx & client-webpack.jsx parity", async () => {
  // 4A. Client parity contract between client.jsx and client-webpack.jsx
  for (const rel of ["core/client.jsx", "core/client-webpack.jsx"]) {
    const src = fs.readFileSync(path.join(DINOU_ROOT, rel), "utf8");
    for (const symbol of [
      "pageCacheExpiresAt",
      "layoutCacheExpiresAt",
      "applyPageCachePolicy",
      "applyLayoutCachePolicy",
      "x-dinou-cache-mode",
      "x-dinou-revalidate",
      "__DINOU_PAGE_CACHE_MODE__",
      "__DINOU_LAYOUT_CACHE_MODE__",
      "__DINOU_PAGE_REVALIDATE__",
      "__DINOU_LAYOUT_REVALIDATE__",
    ]) {
      assert.ok(src.includes(symbol), `${rel} missing unified router cache symbol: ${symbol}`);
    }
  }

  const tmpApp = createTempDir("tmp-v1010-rc-headers-");
  let server = null;
  try {
    writeDinouShim(tmpApp);
    fs.mkdirSync(path.join(tmpApp, "src/static-isr"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/static-perm"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/ttl-1s"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/dyn-explicit"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/dyn-implicit"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/ppr-route"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/cold-isg-ttl/[id]"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/dyn-parent/static-child"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "v1010-rc-headers-app", type: "module" }, null, 2)
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/layout.tsx"),
      `import type { ReactNode } from "react";
export default function Layout({ children }: { children: ReactNode }) {
  return <html><head><title>RC Headers</title></head><body>{children}</body></html>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `export default function Home() { return <main>RC_HOME</main>; }\n`
    );

    fs.writeFileSync(path.join(tmpApp, "src/static-isr/page_functions.ts"), `export const revalidate = 3600;\n`);
    fs.writeFileSync(path.join(tmpApp, "src/static-isr/page.tsx"), `export default function P() { return <div>STATIC_ISR</div>; }\n`);

    fs.writeFileSync(path.join(tmpApp, "src/static-perm/page_functions.ts"), `export const revalidate = false;\n`);
    fs.writeFileSync(path.join(tmpApp, "src/static-perm/page.tsx"), `export default function P() { return <div>STATIC_PERM</div>; }\n`);

    fs.writeFileSync(path.join(tmpApp, "src/ttl-1s/page_functions.ts"), `export const revalidate = 1;\n`);
    fs.writeFileSync(path.join(tmpApp, "src/ttl-1s/page.tsx"), `export default function P() { return <div>TTL_1S</div>; }\n`);

    fs.writeFileSync(path.join(tmpApp, "src/dyn-explicit/page_functions.ts"), `export const revalidate = 0;\n`);
    fs.writeFileSync(path.join(tmpApp, "src/dyn-explicit/page.tsx"), `export default function P() { return <div>DYN_EXP</div>; }\n`);

    fs.writeFileSync(
      path.join(tmpApp, "src/dyn-implicit/page.tsx"),
      `import { getContext } from "dinou/server";
export default function P() {
  const ua = getContext()?.req?.headers?.["user-agent"] || "none";
  return <div>DYN_IMP:{ua}</div>;
}
`
    );

    fs.writeFileSync(path.join(tmpApp, "src/ppr-route/page_functions.ts"), `export const ppr = true; export const revalidate = 3600;\n`);
    fs.writeFileSync(
      path.join(tmpApp, "src/ppr-route/page.tsx"),
      `import { Suspense } from "react";
import { getContext } from "dinou/server";
async function H() { void getContext()?.req?.headers; return <span>PPR_H</span>; }
export default function P() { return <div>PPR_S<Suspense fallback={<span>...</span>}><H /></Suspense></div>; }
`
    );

    // Cold ISG static route with revalidate = 1 (exercises injectInlineRscIntoHtmlString on first hit)
    fs.writeFileSync(
      path.join(tmpApp, "src/cold-isg-ttl/[id]/page_functions.ts"),
      `export const revalidate = 1;\nexport const allowISG = true;\nexport function getStaticPaths() { return []; }\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/cold-isg-ttl/[id]/page.tsx"),
      `export default function ColdIsg({ params }: { params: { id: string } }) { return <div>{\`COLD_ISG:\${params.id}\`}</div>; }\n`
    );

    // Dynamic ancestor layout with static child page (revalidate=3600)
    fs.writeFileSync(path.join(tmpApp, "src/dyn-parent/layout_functions.ts"), `export const revalidate = 0;\n`);
    fs.writeFileSync(
      path.join(tmpApp, "src/dyn-parent/layout.tsx"),
      `import type { ReactNode } from "react";
export default function DynParent({ children }: { children: ReactNode }) { return <section>DYN_PARENT{children}</section>; }
`
    );
    fs.writeFileSync(path.join(tmpApp, "src/dyn-parent/static-child/page_functions.ts"), `export const revalidate = 3600;\n`);
    fs.writeFileSync(path.join(tmpApp, "src/dyn-parent/static-child/page.tsx"), `export default function Child() { return <div>STATIC_CHILD</div>; }\n`);

    buildNodeApp(tmpApp, "Check #87 Headers");
    server = await startNodeServer(tmpApp, "/");

    // Verify RSC page endpoints
    const checkRscHeaders = async (urlPath, expMode, expReval) => {
      const res = await fetch(`${server.baseUrl}/____rsc_page____${urlPath}`);
      await res.text();
      assert.equal(res.status, 200, `${urlPath} expected 200`);
      assert.equal(res.headers.get("x-dinou-cache-mode"), expMode, `${urlPath} X-Dinou-Cache-Mode`);
      assert.equal(res.headers.get("x-dinou-revalidate"), expReval, `${urlPath} X-Dinou-Revalidate`);
    };

    await checkRscHeaders("/static-isr", "static", "3600");
    await checkRscHeaders("/static-perm", "static", null);
    await checkRscHeaders("/ttl-1s", "static", "1");
    await checkRscHeaders("/dyn-explicit", "dynamic", null);
    await checkRscHeaders("/dyn-implicit", "dynamic", null);
    await checkRscHeaders("/ppr-route", "ppr", null);

    // Verify layout RSC header on dynamic parent
    const dynLayoutRes = await fetch(`${server.baseUrl}/____rsc_layout____/dyn-parent/static-child`);
    await dynLayoutRes.text();
    assert.equal(dynLayoutRes.status, 200);
    assert.equal(dynLayoutRes.headers.get("x-dinou-cache-mode"), "dynamic");
    assert.equal(dynLayoutRes.headers.get("x-dinou-revalidate"), null);

    // Verify inline SSR bootstrap globals on live SSR & cold ISG HTML
    const ssrColdIsg = await (await fetch(`${server.baseUrl}/cold-isg-ttl/first`)).text();
    assert.ok(
      ssrColdIsg.includes('window.__DINOU_PAGE_CACHE_MODE__="static"'),
      "Cold ISG inline SSR must emit __DINOU_PAGE_CACHE_MODE__=\"static\""
    );
    assert.ok(
      ssrColdIsg.includes("window.__DINOU_PAGE_REVALIDATE__=1"),
      "Cold ISG inline SSR must emit __DINOU_PAGE_REVALIDATE__=1"
    );

    const ssrDynExp = await (await fetch(`${server.baseUrl}/dyn-explicit`)).text();
    assert.ok(ssrDynExp.includes('window.__DINOU_PAGE_CACHE_MODE__="dynamic"'));

    const ssrDynImp = await (await fetch(`${server.baseUrl}/dyn-implicit`)).text();
    assert.ok(
      ssrDynImp.includes('window.__DINOU_PAGE_CACHE_MODE__="dynamic"'),
      "Cold implicit-bailout inline SSR must emit __DINOU_PAGE_CACHE_MODE__=\"dynamic\""
    );

    // Crucial: static child underneath dynamic ancestor layout MUST classify page as "static" (3600) and layout as "dynamic"!
    const ssrAsym = await (await fetch(`${server.baseUrl}/dyn-parent/static-child`)).text();
    assert.ok(
      ssrAsym.includes('window.__DINOU_PAGE_CACHE_MODE__="static"'),
      "Static child under dynamic ancestor layout MUST keep __DINOU_PAGE_CACHE_MODE__=\"static\""
    );
    assert.ok(
      ssrAsym.includes("window.__DINOU_PAGE_REVALIDATE__=3600"),
      "Static child under dynamic ancestor layout MUST keep __DINOU_PAGE_REVALIDATE__=3600"
    );
    assert.ok(
      ssrAsym.includes('window.__DINOU_LAYOUT_CACHE_MODE__="dynamic"'),
      "Dynamic ancestor layout MUST emit __DINOU_LAYOUT_CACHE_MODE__=\"dynamic\""
    );
  } finally {
    killProcessTree(server?.child);
    removeDirSafe(tmpApp);
  }
});
