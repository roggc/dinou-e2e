// tests/unit/concurrency-isolation.test.mjs
// Series Z — Phase 3 — Stage 1 (Check #Z11):
// Multi-User Concurrency & AsyncLocalStorage Isolation Under Real Parallel HTTP Load.
// Verifies across a compiled production Node AOT server under 3 bursts of 80 truly concurrent
// HTTP requests (240+ overlapping multi-user requests + mid-storm revalidateTag("catalog")):
// 1. Zero cross-user AsyncLocalStorage (requestStorage) leakage across Dynamic SSR, Pure PPR
//    staggered <Suspense> holes, <DinouCacheSlot> + dynamic sibling, RSC Flight endpoints,
//    and POST /____server_function____ (cookies, headers, Authorization, query nonce & return payload).
// 2. Pure PPR shared static shell on disk (.dinou/dist2/ppr-dashboard/shell.html) stays 100% pure
//    with zero private user tokens before and after all concurrent bursts.
// 3. Zero deadlocks, orphaned in-flight locks, 500s, or truncated streams under concurrent
//    revalidateTag("catalog") bursts mid-storm.
// 4. Zero unhandledRejection / uncaughtException and clean server shutdown.

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js"))
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");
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

function createConcurrencyFixture(tmpApp) {
  writeDinouShim(tmpApp);

  fs.mkdirSync(path.join(tmpApp, "src/user-profile"), { recursive: true });
  fs.mkdirSync(path.join(tmpApp, "src/ppr-dashboard"), { recursive: true });
  fs.mkdirSync(path.join(tmpApp, "src/slot-mix"), { recursive: true });

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "z11-concurrency-app", type: "module" }, null, 2)
  );

  // Configure a Node middleware route (runs outside handleRequest's requestStorage.run)
  // that calls getContext() to verify previous authenticated users' cookies/Authorization
  // NEVER bleed out via globalThis fallback after their requests finish.
  fs.writeFileSync(
    path.join(tmpApp, "dinou.config.mjs"),
    `import { getContext } from "dinou/server";

export default {
  plugins: [
    {
      name: "z11-detached-context-audit",
      configureServer(app) {
        app.use((req, res, next) => {
          if (req.url === "/api/detached-bg-context") {
            const ctx = getContext();
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(
              JSON.stringify({
                cookieSid: String(ctx?.req?.cookies?.session_id || ""),
                tenant: String(ctx?.req?.headers?.["x-tenant"] || ""),
                auth: String(ctx?.req?.headers?.["authorization"] || ""),
              })
            );
            return;
          }
          next();
        });
      },
    },
  ],
};
`
  );

  // Server Actions (read cookies/headers/Authorization across randomized async jitter + revalidateTag)
  fs.writeFileSync(
    path.join(tmpApp, "src/actions.ts"),
    `"use server";
import { getContext, revalidateTag } from "dinou/server";

export async function echoSessionAction(callerArg: string) {
  const ctxBefore = getContext();
  const sidBefore = String(ctxBefore.req.cookies?.session_id || "");
  const tenantBefore = String(ctxBefore.req.headers?.["x-tenant"] || "");
  const authBefore = String(ctxBefore.req.headers?.["authorization"] || "");

  const jitterMs = 5 + Math.floor(Math.random() * 26);
  await new Promise((r) => setTimeout(r, jitterMs));

  const ctxAfter = getContext();
  const sidAfter = String(ctxAfter.req.cookies?.session_id || "");
  const tenantAfter = String(ctxAfter.req.headers?.["x-tenant"] || "");
  const authAfter = String(ctxAfter.req.headers?.["authorization"] || "");

  ctxAfter.res.cookie("sf_echo_session", sidAfter, { path: "/" });
  ctxAfter.res.setHeader("x-sf-echo-tenant", tenantAfter);

  const consistent =
    sidBefore === sidAfter &&
    tenantBefore === tenantAfter &&
    authBefore === authAfter;

  return {
    sessionId: sidAfter,
    tenant: tenantAfter,
    auth: authAfter,
    arg: callerArg,
    consistent,
  };
}

export async function triggerCatalogRevalAction() {
  const g = globalThis as any;
  g.__Z11_CATALOG_VERSION__ = (g.__Z11_CATALOG_VERSION__ || 1) + 1;
  await revalidateTag("catalog");
  return { catalogVersion: g.__Z11_CATALOG_VERSION__ };
}
`
  );

  fs.writeFileSync(
    path.join(tmpApp, "src/ActionClient.tsx"),
    `"use client";
import { echoSessionAction, triggerCatalogRevalAction } from "./actions";

export default function ActionClient() {
  return (
    <div data-z11-actions="wired">
      <button onClick={() => echoSessionAction("click")}>Echo</button>
      <button onClick={() => triggerCatalogRevalAction()}>Revalidate</button>
    </div>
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
      <head><title>Z11 Concurrency Isolation</title></head>
      <body>{children}</body>
    </html>
  );
}
`
  );

  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    `import ActionClient from "./ActionClient";
export default function HomePage() {
  return (
    <main>
      <div>Z11_HOME_READY</div>
      <ActionClient />
    </main>
  );
}
`
  );

  // 1. Dynamic SSR Route (/user-profile)
  fs.writeFileSync(
    path.join(tmpApp, "src/user-profile/page_functions.ts"),
    `export function dynamic() {
  return true;
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/user-profile/page.tsx"),
    `import { getContext } from "dinou/server";

export default async function UserProfilePage() {
  const ctx1 = getContext();
  const sid1 = String(ctx1.req.cookies?.session_id || "");
  const tenant1 = String(ctx1.req.headers?.["x-tenant"] || "");
  const auth1 = String(ctx1.req.headers?.["authorization"] || "");
  const nonce1 = String(ctx1.req.query?.nonce || "");

  const jitterMs = 5 + Math.floor(Math.random() * 36);
  await new Promise((r) => setTimeout(r, jitterMs));

  const ctx2 = getContext();
  const sid2 = String(ctx2.req.cookies?.session_id || "");
  const tenant2 = String(ctx2.req.headers?.["x-tenant"] || "");
  const auth2 = String(ctx2.req.headers?.["authorization"] || "");
  const nonce2 = String(ctx2.req.query?.nonce || "");

  ctx2.res.cookie("echo_session", sid2, { path: "/" });
  ctx2.res.setHeader("x-echo-tenant", tenant2);

  const consistent =
    sid1 === sid2 && tenant1 === tenant2 && auth1 === auth2 && nonce1 === nonce2;

  return (
    <main data-route="user-profile">
      <div>{\`USER_PROFILE_SESSION=\${sid2}\`}</div>
      <div>{\`USER_PROFILE_TENANT=\${tenant2}\`}</div>
      <div>{\`USER_PROFILE_AUTH=\${auth2}\`}</div>
      <div>{\`USER_PROFILE_NONCE=\${nonce2}\`}</div>
      <div>{\`USER_PROFILE_CONSISTENT=\${String(consistent)}\`}</div>
    </main>
  );
}
`
  );

  // 2. Pure PPR Route (/ppr-dashboard) with TWO staggered dynamic <Suspense> holes
  fs.writeFileSync(
    path.join(tmpApp, "src/ppr-dashboard/page_functions.ts"),
    `export function ppr() {
  return true;
}
export const revalidate = 3600;
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/ppr-dashboard/page.tsx"),
    `import { Suspense } from "react";
import { getContext } from "dinou/server";

async function FastPprHole() {
  const ctx1 = getContext();
  const sid1 = String(ctx1.req.cookies?.session_id || "");
  const tenant1 = String(ctx1.req.headers?.["x-tenant"] || "");
  const auth1 = String(ctx1.req.headers?.["authorization"] || "");
  const nonce1 = String(ctx1.req.query?.nonce || "");

  await new Promise((r) => setTimeout(r, 8 + Math.floor(Math.random() * 12)));

  const ctx2 = getContext();
  const sid2 = String(ctx2.req.cookies?.session_id || "");
  const tenant2 = String(ctx2.req.headers?.["x-tenant"] || "");
  const auth2 = String(ctx2.req.headers?.["authorization"] || "");
  const nonce2 = String(ctx2.req.query?.nonce || "");
  const consistent =
    sid1 === sid2 && tenant1 === tenant2 && auth1 === auth2 && nonce1 === nonce2;

  return (
    <section data-hole="fast">
      {\`PPR_HOLE1_SESSION=\${sid2}|TENANT=\${tenant2}|AUTH=\${auth2}|NONCE=\${nonce2}|CONSISTENT=\${String(consistent)}\`}
    </section>
  );
}

async function SlowPprHole() {
  const ctx1 = getContext();
  const sid1 = String(ctx1.req.cookies?.session_id || "");
  const tenant1 = String(ctx1.req.headers?.["x-tenant"] || "");
  const auth1 = String(ctx1.req.headers?.["authorization"] || "");
  const nonce1 = String(ctx1.req.query?.nonce || "");

  await new Promise((r) => setTimeout(r, 25 + Math.floor(Math.random() * 25)));

  const ctx2 = getContext();
  const sid2 = String(ctx2.req.cookies?.session_id || "");
  const tenant2 = String(ctx2.req.headers?.["x-tenant"] || "");
  const auth2 = String(ctx2.req.headers?.["authorization"] || "");
  const nonce2 = String(ctx2.req.query?.nonce || "");
  const consistent =
    sid1 === sid2 && tenant1 === tenant2 && auth1 === auth2 && nonce1 === nonce2;

  return (
    <section data-hole="slow">
      {\`PPR_HOLE2_SESSION=\${sid2}|TENANT=\${tenant2}|AUTH=\${auth2}|NONCE=\${nonce2}|CONSISTENT=\${String(consistent)}\`}
    </section>
  );
}

export default function PprDashboardPage() {
  return (
    <main data-route="ppr-dashboard">
      <header>PPR_SHARED_SHELL_STATIC_MARKER</header>
      <Suspense fallback={<div>PPR_FAST_FALLBACK</div>}>
        <FastPprHole />
      </Suspense>
      <Suspense fallback={<div>PPR_SLOW_FALLBACK</div>}>
        <SlowPprHole />
      </Suspense>
    </main>
  );
}
`
  );

  // 3. 3D <DinouCacheSlot> + Dynamic Sibling Route (/slot-mix)
  fs.writeFileSync(
    path.join(tmpApp, "src/slot-mix/page_functions.ts"),
    `export function dynamic() {
  return true;
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/slot-mix/page.tsx"),
    `import { DinouCacheSlot, getContext } from "dinou/server";

async function SharedCatalogContent() {
  await new Promise((r) => setTimeout(r, 12));
  const ver = (globalThis as any).__Z11_CATALOG_VERSION__ || 1;
  return <div data-slot="shared-catalog">{\`SHARED_CATALOG_VER=\${ver}\`}</div>;
}

async function DynamicUserGreeting() {
  const ctx1 = getContext();
  const sid1 = String(ctx1.req.cookies?.session_id || "");
  const tenant1 = String(ctx1.req.headers?.["x-tenant"] || "");
  const auth1 = String(ctx1.req.headers?.["authorization"] || "");
  const nonce1 = String(ctx1.req.query?.nonce || "");

  await new Promise((r) => setTimeout(r, 5 + Math.floor(Math.random() * 31)));

  const ctx2 = getContext();
  const sid2 = String(ctx2.req.cookies?.session_id || "");
  const tenant2 = String(ctx2.req.headers?.["x-tenant"] || "");
  const auth2 = String(ctx2.req.headers?.["authorization"] || "");
  const nonce2 = String(ctx2.req.query?.nonce || "");
  const consistent =
    sid1 === sid2 && tenant1 === tenant2 && auth1 === auth2 && nonce1 === nonce2;

  ctx2.res.cookie("slot_mix_session", sid2, { path: "/" });
  ctx2.res.setHeader("x-echo-tenant", tenant2);

  return (
    <section data-sibling="dynamic">
      {\`SLOT_MIX_SESSION=\${sid2}|TENANT=\${tenant2}|AUTH=\${auth2}|NONCE=\${nonce2}|CONSISTENT=\${String(consistent)}\`}
    </section>
  );
}

export default function SlotMixPage() {
  return (
    <main data-route="slot-mix">
      <DinouCacheSlot id="shared-catalog" tags={["catalog"]} revalidate={3600}>
        <SharedCatalogContent />
      </DinouCacheSlot>
      <DynamicUserGreeting />
    </main>
  );
}
`
  );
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
    if (body !== null) {
      req.write(body);
    }
    req.end();
  });
}

async function waitForServerReady(port, child, getLogs, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited prematurely (code=${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await httpRequest({ port, reqPath: "/", timeoutMs: 2000 });
      if (res.status === 200 && res.body.includes("Z11_HOME_READY")) {
        return;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for server on port ${port}:\n${getLogs()}`);
}

const TOKEN_SCAN_REGEX = /Z11_(?:SID|TENANT|AUTH|NONCE)_[A-Za-z0-9_]+/g;

function assertZeroCrossUserTokens(surface, text, allowedTokens) {
  const matches = text.match(TOKEN_SCAN_REGEX) || [];
  for (const found of matches) {
    assert.ok(
      allowedTokens.has(found),
      `[${surface}] CROSS-USER CONTEXT LEAK DETECTED! Foreign token "${found}" appeared inside response belonging strictly to ${JSON.stringify(
        Array.from(allowedTokens)
      )}`
    );
  }
}

test("1. [#Z11] Multi-User Concurrency & AsyncLocalStorage Isolation under 3 bursts x 80 parallel HTTP requests (Dynamic SSR, Pure PPR, <DinouCacheSlot>, RSC Flight, Server Functions & concurrent revalidateTag)", async () => {
  const tmpApp = createTempDir("tmp-z11-concurrency-");
  let serverChild = null;
  try {
    createConcurrencyFixture(tmpApp);

    // Build real compiled Node AOT production app
    const buildRes = spawnSync(
      process.execPath,
      [CLI_PATH, "build:node:esbuild"],
      {
        cwd: tmpApp,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_ENV: "production",
          SWC_NATIVE_BINDING_CACHE: SWC_CACHE_DIR,
        },
        timeout: 180_000,
      }
    );
    assert.equal(
      buildRes.status,
      0,
      `build:node:esbuild failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
    );

    // Verify Pure PPR shell on disk BEFORE concurrent traffic
    const pprShellPath = path.join(tmpApp, ".dinou/dist2/ppr-dashboard/shell.html");
    assert.ok(
      fs.existsSync(pprShellPath),
      `Expected Pure PPR static shell to be pre-rendered at ${pprShellPath}`
    );
    const initialShellHtml = fs.readFileSync(pprShellPath, "utf8");
    assert.ok(
      initialShellHtml.includes("PPR_SHARED_SHELL_STATIC_MARKER"),
      "Pre-rendered Pure PPR shell missing static marker"
    );
    assert.equal(
      (initialShellHtml.match(TOKEN_SCAN_REGEX) || []).length,
      0,
      "Pre-rendered Pure PPR shell must contain zero user tokens"
    );

    // Preload monitor to catch any unhandledRejection / uncaughtException inside server process
    const preloadPath = path.join(tmpApp, "_z11_fatal_monitor.mjs");
    fs.writeFileSync(
      preloadPath,
      `process.on("unhandledRejection", (reason) => {
  console.error("Z11_UNHANDLED_FATAL:unhandledRejection:", reason && reason.stack ? reason.stack : String(reason));
});
process.on("uncaughtException", (err) => {
  console.error("Z11_UNHANDLED_FATAL:uncaughtException:", err && err.stack ? err.stack : String(err));
});
`
    );

    const port = await getFreePort();
    const serverLogs = [];
    serverChild = spawn(
      process.execPath,
      ["--import", pathToFileURL(preloadPath).href, path.join(tmpApp, ".dinou/node/server.mjs")],
      {
        cwd: tmpApp,
        env: {
          ...process.env,
          NODE_ENV: "production",
          PORT: String(port),
          HOST: "127.0.0.1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    serverChild.stdout.on("data", (d) => serverLogs.push(d.toString("utf8")));
    serverChild.stderr.on("data", (d) => serverLogs.push(d.toString("utf8")));
    const getLogs = () => serverLogs.join("");

    await waitForServerReady(port, serverChild, getLogs);

    const BURSTS = 3;
    const USERS_PER_BURST = 80;
    let totalVerifiedRequests = 0;

    for (let burst = 0; burst < BURSTS; burst++) {
      const origin = `http://127.0.0.1:${port}`;
      const tasks = [];

      for (let i = 0; i < USERS_PER_BURST; i++) {
        const rand = crypto.randomBytes(6).toString("hex");
        const sid = `Z11_SID_B${burst}_U${i}_${rand}`;
        const tenant = `Z11_TENANT_B${burst}_U${i}_${rand}`;
        const authToken = `Z11_AUTH_B${burst}_U${i}_${rand}`;
        const authHeader = `Bearer ${authToken}`;
        const nonce = `Z11_NONCE_B${burst}_U${i}_${rand}`;
        const allowedTokens = new Set([sid, tenant, authToken, nonce]);

        const baseHeaders = {
          cookie: `session_id=${sid}`,
          "x-tenant": tenant,
          authorization: authHeader,
          origin,
        };

        // Distribute 80 parallel users across all 5 surfaces:
        // 0..19: Dynamic SSR (/user-profile)
        // 20..35: Pure PPR (/ppr-dashboard, 2 staggered Suspense holes)
        // 36..51: <DinouCacheSlot> + Dynamic Sibling (/slot-mix)
        // 52..67: Server Function (POST /____server_function____)
        // 68..79: RSC Flight (/____rsc_page____/user-profile & /____rsc_page____/ppr-dashboard)
        if (i < 20) {
          tasks.push(
            (async () => {
              const res = await httpRequest({
                port,
                reqPath: `/user-profile?nonce=${nonce}`,
                headers: baseHeaders,
              });
              assert.equal(res.status, 200, `[Dynamic SSR] expected 200, got ${res.status}`);
              assert.ok(
                res.body.includes(`USER_PROFILE_SESSION=${sid}`),
                `[Dynamic SSR] missing own session token ${sid}`
              );
              assert.ok(
                res.body.includes(`USER_PROFILE_TENANT=${tenant}`),
                `[Dynamic SSR] missing own tenant token ${tenant}`
              );
              assert.ok(
                res.body.includes(`USER_PROFILE_AUTH=${authHeader}`),
                `[Dynamic SSR] missing own auth token ${authHeader}`
              );
              assert.ok(
                res.body.includes(`USER_PROFILE_NONCE=${nonce}`),
                `[Dynamic SSR] missing own nonce ${nonce}`
              );
              assert.ok(
                res.body.includes("USER_PROFILE_CONSISTENT=true"),
                `[Dynamic SSR] AsyncLocalStorage context drifted across await jitter!`
              );
              assert.equal(
                res.headers["x-echo-tenant"],
                tenant,
                `[Dynamic SSR] x-echo-tenant header leaked or mismatched`
              );
              const setCookies = Array.isArray(res.headers["set-cookie"])
                ? res.headers["set-cookie"].join("; ")
                : String(res.headers["set-cookie"] || "");
              assert.ok(
                setCookies.includes(`echo_session=${sid}`),
                `[Dynamic SSR] Set-Cookie missing own echo_session=${sid}; got: ${setCookies}`
              );
              assertZeroCrossUserTokens("Dynamic SSR body", res.body, allowedTokens);
              assertZeroCrossUserTokens(
                "Dynamic SSR headers",
                JSON.stringify(res.headers),
                allowedTokens
              );
            })()
          );
        } else if (i < 36) {
          tasks.push(
            (async () => {
              const res = await httpRequest({
                port,
                reqPath: `/ppr-dashboard?nonce=${nonce}`,
                headers: baseHeaders,
              });
              assert.equal(res.status, 200, `[Pure PPR] expected 200, got ${res.status}`);
              assert.ok(
                res.body.includes("PPR_SHARED_SHELL_STATIC_MARKER"),
                `[Pure PPR] missing static shared shell marker`
              );
              assert.ok(
                res.body.includes(
                  `PPR_HOLE1_SESSION=${sid}|TENANT=${tenant}|AUTH=${authHeader}|NONCE=${nonce}|CONSISTENT=true`
                ),
                `[Pure PPR] fast hole missing exact caller tokens for ${sid}`
              );
              assert.ok(
                res.body.includes(
                  `PPR_HOLE2_SESSION=${sid}|TENANT=${tenant}|AUTH=${authHeader}|NONCE=${nonce}|CONSISTENT=true`
                ),
                `[Pure PPR] slow hole missing exact caller tokens for ${sid}`
              );
              assertZeroCrossUserTokens("Pure PPR body", res.body, allowedTokens);
              assertZeroCrossUserTokens(
                "Pure PPR headers",
                JSON.stringify(res.headers),
                allowedTokens
              );
            })()
          );
        } else if (i < 52) {
          tasks.push(
            (async () => {
              const res = await httpRequest({
                port,
                reqPath: `/slot-mix?nonce=${nonce}`,
                headers: baseHeaders,
              });
              assert.equal(res.status, 200, `[Slot Mix] expected 200, got ${res.status}`);
              assert.match(
                res.body,
                /SHARED_CATALOG_VER=\d+/,
                `[Slot Mix] missing shared <DinouCacheSlot> output`
              );
              assert.ok(
                res.body.includes(
                  `SLOT_MIX_SESSION=${sid}|TENANT=${tenant}|AUTH=${authHeader}|NONCE=${nonce}|CONSISTENT=true`
                ),
                `[Slot Mix] dynamic sibling missing exact caller tokens for ${sid}`
              );
              assert.equal(
                res.headers["x-echo-tenant"],
                tenant,
                `[Slot Mix] x-echo-tenant header mismatched`
              );
              const setCookies = Array.isArray(res.headers["set-cookie"])
                ? res.headers["set-cookie"].join("; ")
                : String(res.headers["set-cookie"] || "");
              assert.ok(
                setCookies.includes(`slot_mix_session=${sid}`),
                `[Slot Mix] Set-Cookie missing own slot_mix_session=${sid}; got: ${setCookies}`
              );
              assertZeroCrossUserTokens("Slot Mix body", res.body, allowedTokens);
              assertZeroCrossUserTokens(
                "Slot Mix headers",
                JSON.stringify(res.headers),
                allowedTokens
              );
            })()
          );
        } else if (i < 68) {
          tasks.push(
            (async () => {
              const payload = JSON.stringify({
                id: "file:///src/actions.ts#echoSessionAction",
                args: [nonce],
              });
              const res = await httpRequest({
                port,
                method: "POST",
                reqPath: "/____server_function____",
                headers: {
                  ...baseHeaders,
                  "content-type": "application/json",
                  "x-server-function-call": "1",
                  "content-length": String(Buffer.byteLength(payload)),
                },
                body: payload,
              });
              assert.equal(
                res.status,
                200,
                `[Server Function] expected 200, got ${res.status}; body=${res.body.slice(0, 300)}`
              );
              assert.ok(
                res.body.includes(sid) &&
                  res.body.includes(tenant) &&
                  res.body.includes(authHeader) &&
                  res.body.includes(nonce) &&
                  res.body.includes('"consistent":true'),
                `[Server Function] Flight body missing caller tokens or consistent:true for ${sid}; got=${res.body.slice(0, 400)}`
              );
              assert.equal(
                res.headers["x-sf-echo-tenant"],
                tenant,
                `[Server Function] x-sf-echo-tenant header leaked or mismatched`
              );
              const setCookies = Array.isArray(res.headers["set-cookie"])
                ? res.headers["set-cookie"].join("; ")
                : String(res.headers["set-cookie"] || "");
              assert.ok(
                setCookies.includes(`sf_echo_session=${sid}`),
                `[Server Function] Set-Cookie missing sf_echo_session=${sid}; got: ${setCookies}`
              );
              assertZeroCrossUserTokens("Server Function body", res.body, allowedTokens);
              assertZeroCrossUserTokens(
                "Server Function headers",
                JSON.stringify(res.headers),
                allowedTokens
              );
            })()
          );
        } else {
          const isPprRsc = i % 2 === 0;
          const rscPath = isPprRsc
            ? `/____rsc_page____/ppr-dashboard?nonce=${nonce}`
            : `/____rsc_page____/user-profile?nonce=${nonce}`;
          tasks.push(
            (async () => {
              const res = await httpRequest({
                port,
                reqPath: rscPath,
                headers: baseHeaders,
              });
              assert.equal(res.status, 200, `[RSC ${rscPath}] expected 200, got ${res.status}`);
              if (isPprRsc) {
                assert.ok(
                  res.body.includes(
                    `PPR_HOLE1_SESSION=${sid}|TENANT=${tenant}|AUTH=${authHeader}|NONCE=${nonce}|CONSISTENT=true`
                  ),
                  `[RSC PPR] fast hole missing caller tokens for ${sid}`
                );
                assert.ok(
                  res.body.includes(
                    `PPR_HOLE2_SESSION=${sid}|TENANT=${tenant}|AUTH=${authHeader}|NONCE=${nonce}|CONSISTENT=true`
                  ),
                  `[RSC PPR] slow hole missing caller tokens for ${sid}`
                );
              } else {
                assert.ok(
                  res.body.includes(`USER_PROFILE_SESSION=${sid}`) &&
                    res.body.includes(`USER_PROFILE_TENANT=${tenant}`) &&
                    res.body.includes(`USER_PROFILE_NONCE=${nonce}`) &&
                    res.body.includes("USER_PROFILE_CONSISTENT=true"),
                  `[RSC Dynamic] missing caller tokens for ${sid}`
                );
                assert.equal(res.headers["x-echo-tenant"], tenant);
              }
              assertZeroCrossUserTokens(`RSC ${rscPath} body`, res.body, allowedTokens);
              assertZeroCrossUserTokens(
                `RSC ${rscPath} headers`,
                JSON.stringify(res.headers),
                allowedTokens
              );
            })()
          );
        }
      }

      // Interleave 4 mid-storm revalidateTag("catalog") Server Function calls while all 80 users are in flight!
      for (let r = 0; r < 4; r++) {
        tasks.push(
          (async () => {
            await new Promise((res) => setTimeout(res, r * 10));
            const payload = JSON.stringify({
              id: "file:///src/actions.ts#triggerCatalogRevalAction",
              args: [],
            });
            const res = await httpRequest({
              port,
              method: "POST",
              reqPath: "/____server_function____",
              headers: {
                origin,
                "content-type": "application/json",
                "x-server-function-call": "1",
                "content-length": String(Buffer.byteLength(payload)),
              },
              body: payload,
            });
            assert.equal(
              res.status,
              200,
              `[Mid-storm revalidateTag] expected 200, got ${res.status}; body=${res.body.slice(0, 300)}`
            );
            assertZeroCrossUserTokens("Mid-storm revalidateTag body", res.body, new Set());
            assertZeroCrossUserTokens(
              "Mid-storm revalidateTag headers",
              JSON.stringify(res.headers),
              new Set()
            );
          })()
        );
      }

      await Promise.all(tasks);
      totalVerifiedRequests += USERS_PER_BURST;
    }

    assert.equal(totalVerifiedRequests, BURSTS * USERS_PER_BURST);

    // Verify Pure PPR shared shell on disk is STILL 100% pure after all 3 concurrent bursts
    const finalShellHtml = fs.readFileSync(pprShellPath, "utf8");
    assert.ok(
      finalShellHtml.includes("PPR_SHARED_SHELL_STATIC_MARKER"),
      "Pure PPR shell lost static marker after concurrent load"
    );
    assert.equal(
      (finalShellHtml.match(TOKEN_SCAN_REGEX) || []).length,
      0,
      "Pure PPR shared static shell on disk was polluted with private user tokens!"
    );

    // Post-storm check: catalog version advanced and /slot-mix still renders cleanly (zero deadlocked locks)
    const postStormSid = `Z11_SID_POST_${crypto.randomBytes(6).toString("hex")}`;
    const postStormTenant = `Z11_TENANT_POST_${crypto.randomBytes(6).toString("hex")}`;
    const postRes = await httpRequest({
      port,
      reqPath: `/slot-mix?nonce=Z11_NONCE_POST_OK`,
      headers: {
        cookie: `session_id=${postStormSid}`,
        "x-tenant": postStormTenant,
        authorization: "Bearer Z11_AUTH_POST_OK",
      },
    });
    assert.equal(postRes.status, 200);
    const verMatch = postRes.body.match(/SHARED_CATALOG_VER=(\d+)/);
    assert.ok(verMatch && Number(verMatch[1]) > 1, `Expected SHARED_CATALOG_VER > 1 after mid-storm revalidations, got: ${verMatch?.[0]}`);
    assertZeroCrossUserTokens(
      "Post-storm /slot-mix",
      postRes.body,
      new Set([postStormSid, postStormTenant, "Z11_AUTH_POST_OK", "Z11_NONCE_POST_OK"])
    );

    // Post-storm detached context check: an unauthenticated Node middleware / background
    // caller invoking getContext() outside requestStorage.run() MUST receive an empty
    // fallback context — NEVER the last authenticated user's cookies/Authorization!
    const detachedRes = await httpRequest({
      port,
      reqPath: "/api/detached-bg-context",
    });
    assert.equal(detachedRes.status, 200);
    const detachedData = JSON.parse(detachedRes.body);
    assert.equal(
      detachedData.cookieSid,
      "",
      `STALE GLOBAL CONTEXT LEAK! Detached getContext() leaked previous user's session_id cookie: ${detachedData.cookieSid}`
    );
    assert.equal(
      detachedData.tenant,
      "",
      `STALE GLOBAL CONTEXT LEAK! Detached getContext() leaked previous user's x-tenant header: ${detachedData.tenant}`
    );
    assert.equal(
      detachedData.auth,
      "",
      `STALE GLOBAL CONTEXT LEAK! Detached getContext() leaked previous user's Authorization header: ${detachedData.auth}`
    );
    assertZeroCrossUserTokens("Detached /api/detached-bg-context", detachedRes.body, new Set());

    // Verify zero unhandledRejection / uncaughtException across all 252 concurrent HTTP requests
    const logs = getLogs();
    assert.ok(
      !logs.includes("Z11_UNHANDLED_FATAL"),
      `Server emitted unhandledRejection/uncaughtException under concurrent load:\n${logs}`
    );

    // Verify clean server shutdown
    const exitPromise = new Promise((resolve) => {
      if (serverChild.exitCode !== null) return resolve(serverChild.exitCode);
      serverChild.once("exit", (code) => resolve(code));
    });
    serverChild.kill("SIGTERM");
    const exitCode = await Promise.race([
      exitPromise,
      new Promise((resolve) => setTimeout(() => resolve("TIMEOUT"), 8000)),
    ]);
    assert.notEqual(exitCode, "TIMEOUT", `Server hung on SIGTERM after concurrent storm:\n${getLogs()}`);
    serverChild = null;
  } finally {
    if (serverChild && serverChild.exitCode === null) {
      try {
        serverChild.kill("SIGKILL");
      } catch {}
    }
    removeDirSafe(tmpApp);
  }
});
