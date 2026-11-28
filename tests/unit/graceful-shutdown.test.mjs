// tests/unit/graceful-shutdown.test.mjs
// Series Z — Phase 2 — Stage 4 — Check #Z9 (Part A):
// Graceful Shutdown (SIGINT/SIGTERM), Connection Draining, Keep-Alive Closing
// & Bounded Force-Exit Parity across Node, Bun & Deno.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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
  fs.mkdirSync(path.join(nmDinou, "adapters"), { recursive: true });
  const rel = (sub, from = nmDinou) => {
    const r = path.relative(from, path.join(DINOU_ROOT, sub)).replace(/\\/g, "/");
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
          "./adapters/node": "./adapters/node.js",
          "./adapters/bun": "./adapters/bun.js",
          "./adapters/deno": "./adapters/deno.js",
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
  for (const adp of ["node", "bun", "deno"]) {
    const r = rel(`adapters/${adp}.js`, path.join(nmDinou, "adapters"));
    fs.writeFileSync(
      path.join(nmDinou, `adapters/${adp}.js`),
      `export * from ${JSON.stringify(r)};\nexport { default } from ${JSON.stringify(r)};\n`
    );
  }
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

function httpGetRaw(port, reqPath, { agent = false, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let firstChunkAt = 0;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        agent,
        headers,
      },
      (res) => {
        res.on("data", (chunk) => {
          if (!firstChunkAt) firstChunkAt = Date.now();
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
            firstChunkAt,
            endedAt: Date.now(),
          });
        });
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitForServerReady(port, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await httpGetRaw(port, "/health", { headers: { connection: "close" } });
      if (res.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Server on port ${port} did not become ready within ${timeoutMs}ms`);
}

function createGracefulFixtureApp() {
  const tmpApp = createTempDir("tmp-z9-shutdown-");
  fs.mkdirSync(path.join(tmpApp, "src/health"), { recursive: true });
  fs.mkdirSync(path.join(tmpApp, "src/slow-stream"), { recursive: true });
  fs.mkdirSync(path.join(tmpApp, "src/hang-stream"), { recursive: true });
  writeDinouShim(tmpApp);

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "z9-shutdown-app", type: "module" }, null, 2)
  );
  fs.writeFileSync(
    path.join(tmpApp, "dinou.config.mjs"),
    `export default {
  plugins: [
    {
      name: "z9-slow-write-api",
      async onRequest(req) {
        const url = new URL(req.url);
        if (req.method === "POST" && url.pathname === "/api/slow-write") {
          const body = await req.text();
          await new Promise((r) => setTimeout(r, 400));
          return Response.json({ ok: true, echoed: body });
        }
      },
    },
  ],
};
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/layout.tsx"),
    `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><title>Z9 Graceful Shutdown</title></head>
      <body>{children}</body>
    </html>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    `export default function HomePage() { return <main>Z9 Home</main>; }\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/health/page.tsx"),
    `export default function HealthPage() { return <main>Z9_HEALTH_OK</main>; }\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/health/page_functions.ts"),
    `export const revalidate = 0;\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/slow-stream/page.tsx"),
    `import { Suspense } from "react";

async function DelayedHole() {
  await new Promise((r) => setTimeout(r, 600));
  return <div data-z9-hole="done">Z9_HOLE_COMPLETE_OK</div>;
}

export default function SlowStreamPage() {
  return (
    <main>
      <div data-z9-shell="ready">Z9_SHELL_READY</div>
      <Suspense fallback={<div>Z9_LOADING_FALLBACK</div>}>
        <DelayedHole />
      </Suspense>
    </main>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/slow-stream/page_functions.ts"),
    `export const ppr = true;
export const revalidate = 3600;
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/hang-stream/page.tsx"),
    `import { Suspense } from "react";

async function StuckHole() {
  await new Promise((r) => setTimeout(r, 8000));
  return <div>Z9_NEVER_REACHED</div>;
}

export default function HangStreamPage() {
  return (
    <main>
      <div>Z9_HANG_SHELL</div>
      <Suspense fallback={<div>Z9_HANG_LOADING</div>}>
        <StuckHole />
      </Suspense>
    </main>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/hang-stream/page_functions.ts"),
    `export const revalidate = 0;\n`
  );

  return tmpApp;
}

function buildNodeApp(tmpApp) {
  const res = spawnSync(process.execPath, [CLI_PATH, "build:node:esbuild"], {
    cwd: tmpApp,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_ENV: "production",
      DINOU_DEV: "",
      NODE_OPTIONS: "",
      SWC_NATIVE_BINDING_CACHE: SWC_CACHE_DIR,
    },
    timeout: 120_000,
  });
  assert.equal(
    res.status,
    0,
    `build:node:esbuild failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
  );
}

/**
 * Spawns the compiled production Node server.
 * On POSIX, launches `.dinou/node/server.mjs` directly and sends real `SIGTERM`.
 * On Windows (where `child.kill("SIGTERM")` hard-terminates via TerminateProcess),
 * uses a thin IPC relay that imports `adapters/node.js` and invokes `process.emit("SIGTERM")`
 * on IPC command, exercising the exact real `process.on("SIGTERM")` listener registered by Dinou!
 */
function spawnNodeProdServer(tmpApp, port, extraEnv = {}) {
  const env = {
    ...process.env,
    NODE_ENV: "production",
    PORT: String(port),
    HOST: "127.0.0.1",
    DINOU_DEV: "",
    NODE_OPTIONS: "",
    ...extraEnv,
  };

  if (process.platform !== "win32") {
    const child = spawn(process.execPath, [path.join(tmpApp, ".dinou/node/server.mjs")], {
      cwd: tmpApp,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return {
      child,
      sendSigterm() {
        child.kill("SIGTERM");
      },
    };
  }

  const relayPath = path.join(tmpApp, "__z9_win_relay.mjs");
  fs.writeFileSync(
    relayPath,
    `process.on("message", (msg) => {
  if (msg && msg.type === "signal") {
    const listeners = process.listeners(msg.signal);
    if (listeners.length === 0) {
      // Simulate default OS termination when no graceful handler is registered!
      process.exit(143);
    }
    process.emit(msg.signal, msg.signal);
  }
});
await import(${JSON.stringify(
      "file:///" + path.join(DINOU_ROOT, "adapters/node.js").replace(/\\/g, "/")
    )});
`,
    "utf8"
  );
  const child = spawn(process.execPath, [relayPath], {
    cwd: tmpApp,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  return {
    child,
    sendSigterm() {
      if (child.connected) {
        child.send({ type: "signal", signal: "SIGTERM" });
      }
    },
  };
}

test("1. [#Z9-A] Compiled Node server drains in-flight PPR stream & POST write on SIGTERM, closes idle keep-alive sockets, rejects new requests & exits 0", async () => {
  const tmpApp = createGracefulFixtureApp();
  let child = null;
  const keepAliveAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 30000 });
  try {
    buildNodeApp(tmpApp);
    const port = await getFreePort();
    const spawned = spawnNodeProdServer(tmpApp, port, {
      DINOU_SHUTDOWN_TIMEOUT_MS: "5000",
    });
    child = spawned.child;
    let stderr = "";
    let stdout = "";
    child.stdout.on("data", (d) => (stdout += d.toString()));
    child.stderr.on("data", (d) => (stderr += d.toString()));

    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });

    await waitForServerReady(port);

    // 1. Warm up an idle HTTP/1.1 keep-alive connection that stays open during shutdown!
    const warmHealth = await httpGetRaw(port, "/health", {
      agent: keepAliveAgent,
      headers: { connection: "keep-alive" },
    });
    assert.equal(warmHealth.status, 200);
    assert.ok(warmHealth.body.includes("Z9_HEALTH_OK"));

    // 2. Launch in-flight slow PPR streaming request (600ms dynamic hole) + slow POST write (400ms)
    const inFlightStreamPromise = httpGetRaw(port, "/slow-stream", {
      headers: { connection: "close" },
    });
    const inFlightPostPromise = new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path: "/api/slow-write",
          method: "POST",
          headers: {
            "content-type": "text/plain",
            connection: "close",
          },
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () =>
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") })
          );
          res.on("error", reject);
        }
      );
      req.on("error", reject);
      req.end("z9-payload");
    });
    // Suppress unhandledRejection warnings if a later assertion fails before Promise.all
    inFlightStreamPromise.catch(() => {});
    inFlightPostPromise.catch(() => {});

    // 3. Deliver SIGTERM 150ms into the in-flight requests
    await new Promise((r) => setTimeout(r, 150));
    const sigtermAt = Date.now();
    spawned.sendSigterm();

    // 4. New connections arriving after SIGTERM must be rejected/closed or return 503
    await new Promise((r) => setTimeout(r, 80));
    let newConnRejected = false;
    try {
      const lateRes = await httpGetRaw(port, "/health", { headers: { connection: "close" } });
      if (lateRes.status === 503) {
        newConnRejected = true;
      }
    } catch {
      newConnRejected = true;
    }
    assert.equal(
      newConnRejected,
      true,
      "New connection arriving after SIGTERM must be rejected (ECONNREFUSED/ECONNRESET) or 503"
    );

    // 5. Both in-flight requests MUST drain cleanly to 200 OK with full bodies!
    const [streamRes, postRes, exitInfo] = await Promise.all([
      inFlightStreamPromise,
      inFlightPostPromise,
      exitPromise,
    ]);
    const shutdownElapsed = Date.now() - sigtermAt;

    assert.equal(streamRes.status, 200, `In-flight stream failed:\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`);
    assert.ok(streamRes.body.includes("Z9_SHELL_READY"), "Missing PPR shell in drained response");
    assert.ok(
      streamRes.body.includes("Z9_HOLE_COMPLETE_OK"),
      "In-flight PPR dynamic hole was truncated during SIGTERM drain!"
    );

    assert.equal(postRes.status, 200);
    assert.deepEqual(JSON.parse(postRes.body), { ok: true, echoed: "z9-payload" });

    assert.equal(
      exitInfo.code,
      0,
      `Expected graceful exit code 0, got code=${exitInfo.code} signal=${exitInfo.signal}\nSTDOUT:\n${stdout}\nSTDERR:\n${stderr}`
    );
    assert.ok(
      shutdownElapsed < 3500,
      `Graceful shutdown with idle keep-alive socket took too long (${shutdownElapsed}ms)`
    );
  } finally {
    keepAliveAgent.destroy();
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    removeDirSafe(tmpApp);
  }
});

test("2. [#Z9-A] Compiled Node server enforces bounded DINOU_SHUTDOWN_TIMEOUT_MS force-exit when a rogue request hangs", async () => {
  const tmpApp = createGracefulFixtureApp();
  let child = null;
  try {
    buildNodeApp(tmpApp);
    const port = await getFreePort();
    const spawned = spawnNodeProdServer(tmpApp, port, {
      DINOU_SHUTDOWN_TIMEOUT_MS: "450",
    });
    child = spawned.child;
    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });

    await waitForServerReady(port);

    // Open an 8-second hanging streaming request (exceeds 450ms shutdown budget)
    const hangReq = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/hang-stream",
      method: "GET",
      headers: { connection: "close" },
    });
    hangReq.on("error", () => {});
    hangReq.end();

    await new Promise((r) => setTimeout(r, 150));
    const t0 = Date.now();
    spawned.sendSigterm();

    const exitInfo = await Promise.race([
      exitPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Server hung past bounded DINOU_SHUTDOWN_TIMEOUT_MS!")), 3000)
      ),
    ]);
    const elapsed = Date.now() - t0;
    hangReq.destroy();

    assert.equal(exitInfo.code, 0, `Expected clean bounded force-exit code 0, got ${JSON.stringify(exitInfo)}`);
    assert.ok(
      elapsed >= 350 && elapsed < 2500,
      `Expected bounded shutdown around 450ms, took ${elapsed}ms`
    );
  } finally {
    if (child && child.exitCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {}
    }
    removeDirSafe(tmpApp);
  }
});

test("3. [#Z9-A] Bun & Deno production adapters wire graceful server.stop() / server.shutdown() without immediate process.exit(0)", () => {
  const bunBuildSrc = fs.readFileSync(path.join(DINOU_ROOT, "bun/build.js"), "utf8");
  const bunAdapterSrc = fs.readFileSync(path.join(DINOU_ROOT, "adapters/bun.js"), "utf8");
  const denoBuildSrc = fs.readFileSync(path.join(DINOU_ROOT, "deno/build.js"), "utf8");
  const denoAdapterSrc = fs.readFileSync(path.join(DINOU_ROOT, "adapters/deno.js"), "utf8");

  // Bun MUST NOT hard-kill in-flight connections with immediate `process.on("SIGTERM", () => process.exit(0))`
  assert.doesNotMatch(
    bunBuildSrc,
    /process\.on\(["']SIGTERM["'],\s*\(\)\s*=>\s*process\.exit\(0\)\)/,
    "dinou/bun/build.js must not synchronously call process.exit(0) on SIGTERM"
  );
  assert.doesNotMatch(
    bunAdapterSrc,
    /process\.on\(["']SIGTERM["'],\s*\(\)\s*=>\s*process\.exit\(0\)\)/,
    "dinou/adapters/bun.js must not synchronously call process.exit(0) on SIGTERM"
  );
  assert.match(bunBuildSrc, /server\.stop\(/, "dinou/bun/build.js must drain active requests via server.stop()");
  assert.match(bunAdapterSrc, /server\.stop\(/, "dinou/adapters/bun.js must drain active requests via server.stop()");
  assert.match(bunBuildSrc, /DINOU_SHUTDOWN_TIMEOUT_MS/, "dinou/bun/build.js must support DINOU_SHUTDOWN_TIMEOUT_MS");
  assert.match(bunAdapterSrc, /DINOU_SHUTDOWN_TIMEOUT_MS/, "dinou/adapters/bun.js must support DINOU_SHUTDOWN_TIMEOUT_MS");

  // Deno MUST capture Deno.serve handle and invoke server.shutdown() on SIGTERM/SIGINT
  assert.match(denoBuildSrc, /server\.shutdown\(/, "dinou/deno/build.js must call server.shutdown() on signal");
  assert.match(denoAdapterSrc, /server\.shutdown\(/, "dinou/adapters/deno.js must call server.shutdown() on signal");
  assert.match(denoBuildSrc, /addSignalListener/, "dinou/deno/build.js must register Deno.addSignalListener");
  assert.match(denoAdapterSrc, /addSignalListener/, "dinou/adapters/deno.js must register Deno.addSignalListener");
  assert.match(denoBuildSrc, /DINOU_SHUTDOWN_TIMEOUT_MS/, "dinou/deno/build.js must support DINOU_SHUTDOWN_TIMEOUT_MS");
  assert.match(denoAdapterSrc, /DINOU_SHUTDOWN_TIMEOUT_MS/, "dinou/adapters/deno.js must support DINOU_SHUTDOWN_TIMEOUT_MS");
});

function hasBinary(bin) {
  const res = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 5000 });
  return !res.error && res.status === 0;
}

test("4. [#Z9-A] Live Bun & Deno AOT servers boot cleanly without double-bind and serve HTTP 200 (plus Bun stdin/signal graceful drain)", async (t) => {
  const bunOk = hasBinary("bun");
  const denoOk = hasBinary("deno");
  if (!bunOk && !denoOk) {
    t.skip("Neither bun nor deno binary available in PATH");
    return;
  }

  const tmpApp = createGracefulFixtureApp();
  const children = [];
  try {
    if (bunOk) {
      const bunBuild = spawnSync(process.execPath, [CLI_PATH, "build:bun:esbuild"], {
        cwd: tmpApp,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_ENV: "production",
          DINOU_DEV: "",
          NODE_OPTIONS: "",
          SWC_NATIVE_BINDING_CACHE: SWC_CACHE_DIR,
        },
        timeout: 120_000,
      });
      assert.equal(
        bunBuild.status,
        0,
        `build:bun:esbuild failed:\nSTDOUT:\n${bunBuild.stdout}\nSTDERR:\n${bunBuild.stderr}`
      );

      const bunPort = await getFreePort();
      let bunArgs = [path.join(DINOU_ROOT, "adapters/bun.js")];
      if (process.platform === "win32") {
        // On Windows, child.kill("SIGTERM") hard-kills via TerminateProcess.
        // Using `bun --preload` keeps adapters/bun.js as `import.meta.main === true`
        // while delivering a real `process.emit("SIGTERM")` when the test sends "SIGTERM\n" on stdin.
        const preloadPath = path.join(tmpApp, "__z9_bun_sig_preload.mjs");
        fs.writeFileSync(
          preloadPath,
          `process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (String(chunk).includes("SIGTERM")) {
    console.log("[PRELOAD] emitting SIGTERM, listeners=" + process.listeners("SIGTERM").length);
    process.emit("SIGTERM", "SIGTERM");
  }
});
`,
          "utf8"
        );
        bunArgs = ["--preload", preloadPath, path.join(DINOU_ROOT, "adapters/bun.js")];
      }
      const bunChild = spawn("bun", bunArgs, {
        cwd: tmpApp,
        env: {
          ...process.env,
          NODE_ENV: "production",
          PORT: String(bunPort),
          HOST: "127.0.0.1",
          DINOU_SHUTDOWN_TIMEOUT_MS: "5000",
          DINOU_DEV: "",
          NODE_OPTIONS: "",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      children.push(bunChild);
      let bunOut = "";
      let bunErr = "";
      bunChild.stdout.on("data", (d) => (bunOut += d.toString()));
      bunChild.stderr.on("data", (d) => (bunErr += d.toString()));
      const bunExitPromise = new Promise((resolve) => {
        bunChild.once("exit", (code, signal) => resolve({ code, signal }));
      });

      await waitForServerReady(bunPort);

      // Start an in-flight slow PPR streaming request (600ms hole), then trigger graceful SIGTERM once first chunk arrives!
      let shellSeen = false;
      const bunInFlight = new Promise((resolve, reject) => {
        const chunks = [];
        const req = http.request(
          {
            hostname: "127.0.0.1",
            port: bunPort,
            path: "/slow-stream",
            method: "GET",
            agent: false,
            headers: { connection: "close" },
          },
          (res) => {
            res.on("data", (c) => {
              chunks.push(c);
              if (!shellSeen) {
                shellSeen = true;
                setTimeout(() => {
                  if (process.platform === "win32") {
                    bunChild.stdin.write("SIGTERM\n");
                  } else {
                    bunChild.kill("SIGTERM");
                  }
                }, 50);
              }
            });
            res.on("end", () =>
              resolve({
                status: res.statusCode,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              })
            );
            res.on("error", reject);
          }
        );
        req.on("error", reject);
        req.end();
      });
      bunInFlight.catch(() => {});

      let bunStreamRes;
      let bunExit;
      try {
        [bunStreamRes, bunExit] = await Promise.all([
          bunInFlight,
          Promise.race([
            bunExitPromise,
            new Promise((_, reject) =>
              setTimeout(() => reject(new Error("Bun server did not exit cleanly after graceful shutdown")), 6000)
            ),
          ]),
        ]);
      } catch (err) {
        const exitNow = bunChild.exitCode !== null ? `exitCode=${bunChild.exitCode}` : "still-running";
        throw new Error(
          `Bun graceful drain failed (${err?.message || err}, ${exitNow})\nSTDOUT:\n${bunOut}\nSTDERR:\n${bunErr}`
        );
      }
      assert.equal(bunStreamRes.status, 200, `Bun in-flight stream failed:\n${bunOut}\n${bunErr}`);
      assert.ok(bunStreamRes.body.includes("Z9_SHELL_READY"), "Bun stream missing shell");
      assert.ok(
        bunStreamRes.body.includes("Z9_HOLE_COMPLETE_OK"),
        "Bun in-flight PPR dynamic hole was truncated instead of drained!"
      );
      assert.equal(bunExit.code, 0, `Expected Bun graceful exit 0, got ${JSON.stringify(bunExit)}\n${bunErr}`);
    }

    if (denoOk) {
      const denoBuild = spawnSync(process.execPath, [CLI_PATH, "build:deno:esbuild"], {
        cwd: tmpApp,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_ENV: "production",
          DINOU_DEV: "",
          NODE_OPTIONS: "",
          SWC_NATIVE_BINDING_CACHE: SWC_CACHE_DIR,
        },
        timeout: 120_000,
      });
      assert.equal(
        denoBuild.status,
        0,
        `build:deno:esbuild failed:\nSTDOUT:\n${denoBuild.stdout}\nSTDERR:\n${denoBuild.stderr}`
      );

      const denoPort = await getFreePort();
      const denoChild = spawn(
        "deno",
        [
          "run",
          "--unstable-kv",
          "--no-check",
          "--no-config",
          "--allow-net",
          "--allow-read",
          "--allow-write",
          "--allow-env",
          "--allow-sys",
          path.join(DINOU_ROOT, "adapters/deno.js"),
        ],
        {
          cwd: tmpApp,
          env: {
            ...process.env,
            NODE_ENV: "production",
            PORT: String(denoPort),
            HOST: "127.0.0.1",
            DINOU_SHUTDOWN_TIMEOUT_MS: "5000",
            DINOU_DEV: "",
            NODE_OPTIONS: "",
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      children.push(denoChild);
      let denoErr = "";
      denoChild.stderr.on("data", (d) => (denoErr += d.toString()));

      await waitForServerReady(denoPort);
      const denoHealth = await httpGetRaw(denoPort, "/health", {
        headers: { connection: "close" },
      });
      assert.equal(denoHealth.status, 200, `Deno /health failed:\n${denoErr}`);
      assert.ok(denoHealth.body.includes("Z9_HEALTH_OK"));

      if (process.platform !== "win32") {
        const denoExitPromise = new Promise((resolve) => {
          denoChild.once("exit", (code, signal) => resolve({ code, signal }));
        });
        const denoInFlight = httpGetRaw(denoPort, "/slow-stream", {
          headers: { connection: "close" },
        });
        denoInFlight.catch(() => {});
        await new Promise((r) => setTimeout(r, 150));
        denoChild.kill("SIGTERM");
        const [denoStreamRes, denoExit] = await Promise.all([denoInFlight, denoExitPromise]);
        assert.equal(denoStreamRes.status, 200);
        assert.ok(denoStreamRes.body.includes("Z9_HOLE_COMPLETE_OK"));
        assert.equal(denoExit.code, 0);
      } else {
        denoChild.kill("SIGKILL");
      }
    }
  } finally {
    for (const c of children) {
      if (c && c.exitCode === null) {
        try {
          c.kill("SIGKILL");
        } catch {}
      }
    }
    removeDirSafe(tmpApp);
  }
});
