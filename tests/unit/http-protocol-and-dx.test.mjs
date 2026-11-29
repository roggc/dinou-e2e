// tests/unit/http-protocol-and-dx.test.mjs
// Series Z — Phase 3 — Stage 5 (Check #Z15):
// HTTP Protocol Completeness (ETag / If-None-Match -> 304 Not Modified, HEAD zero-body),
// port-selector.js dual-port [P, P+1] collision & non-TTY fail-fast,
// and live `dev:esbuild` survival + hot recovery on broken `dinou.config.mjs` syntax errors.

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
  : fs.existsSync(path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js"))
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");
const CLI_PATH = path.join(DINOU_ROOT, "cli.js");
const SWC_CACHE_DIR = path.join(REPO_ROOT, ".dinou", ".swc-cache");
fs.mkdirSync(SWC_CACHE_DIR, { recursive: true });

const portSelectorMod = await import(
  pathToFileURL(path.join(DINOU_ROOT, "node/port-selector.js")).href
);
const { isPortAvailable, arePortsAvailable, findAvailablePortPair } = portSelectorMod;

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

function bindPort(port) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(port, "127.0.0.1", () => resolve(srv));
  });
}

function closeServer(srv) {
  return new Promise((resolve) => {
    if (!srv) return resolve();
    try {
      srv.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function httpRequest({ port, method = "GET", reqPath, headers = {}, timeoutMs = 15000 }) {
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
            byteLength: Buffer.concat(chunks).byteLength,
          });
        });
        res.on("error", reject);
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`HTTP timeout after ${timeoutMs}ms for ${method} ${reqPath}`));
    });
    req.on("error", reject);
    req.end();
  });
}

async function waitForHttp200(port, reqPath, child, getLogs, predicate = null, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(`Server exited early (code=${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await httpRequest({ port, reqPath, timeoutMs: 3000 });
      if (res.status === 200 && (!predicate || predicate(res))) {
        return res;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${reqPath} on port ${port}:\n${getLogs()}`);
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

test("1. [#Z15] HTTP Conditional Static Caching (ETag / If-None-Match -> 304 Not Modified), immutable Cache-Control preservation & spec-compliant HEAD (0 body bytes)", async () => {
  const tmpApp = createTempDir("tmp-z15-http-");
  let serverChild = null;
  try {
    writeDinouShim(tmpApp);
    fs.mkdirSync(path.join(tmpApp, "public"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src"), { recursive: true });

    const robotsBody = "User-agent: *\nDisallow: /admin\n";
    fs.writeFileSync(path.join(tmpApp, "public/robots.txt"), robotsBody, "utf8");
    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "z15-http-app", type: "module" }, null, 2)
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/layout.tsx"),
      `import type { ReactNode } from "react";
export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en"><head><title>Z15 HTTP</title></head><body>{children}</body></html>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `export default function Home() { return <main>Z15_HTTP_HOME_OK</main>; }\n`
    );

    const buildRes = spawnSync(process.execPath, [CLI_PATH, "build:node:esbuild"], {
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
      buildRes.status,
      0,
      `build:node:esbuild failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
    );

    // Find a content-hashed JS chunk in .dinou/dist3
    const dist3Files = fs.readdirSync(path.join(tmpApp, ".dinou/dist3"));
    const hashedMain = dist3Files.find((f) => /^main-[A-Za-z0-9_-]+\.js$/.test(f));
    assert.ok(hashedMain, `Expected hashed main-*.js in .dinou/dist3, got: ${dist3Files.join(", ")}`);

    const port = await getFreePort();
    const logs = [];
    serverChild = spawn(process.execPath, [path.join(tmpApp, ".dinou/node/server.mjs")], {
      cwd: tmpApp,
      env: { ...process.env, NODE_ENV: "production", PORT: String(port), HOST: "127.0.0.1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverChild.stdout.on("data", (d) => logs.push(d.toString("utf8")));
    serverChild.stderr.on("data", (d) => logs.push(d.toString("utf8")));
    const getLogs = () => logs.join("");

    await waitForHttp200(port, "/", serverChild, getLogs, (r) => r.body.includes("Z15_HTTP_HOME_OK"));

    // 1A. Mutable public/ asset: GET returns 200 + ETag + must-revalidate Cache-Control
    const robotsGet = await httpRequest({ port, reqPath: "/robots.txt" });
    assert.equal(robotsGet.status, 200);
    assert.equal(robotsGet.body, robotsBody);
    const etag = robotsGet.headers["etag"];
    assert.ok(
      typeof etag === "string" && etag.length >= 4,
      `Expected non-empty ETag header on /robots.txt, got: ${JSON.stringify(etag)}`
    );
    assert.equal(
      robotsGet.headers["cache-control"],
      "public, max-age=0, must-revalidate"
    );

    // 1B. Conditional GET with matching If-None-Match -> 304 Not Modified + 0 body bytes
    const robots304 = await httpRequest({
      port,
      reqPath: "/robots.txt",
      headers: { "if-none-match": etag },
    });
    assert.equal(robots304.status, 304, `Expected 304 Not Modified on matching If-None-Match`);
    assert.equal(robots304.byteLength, 0, "304 Not Modified MUST have empty body");
    assert.equal(robots304.headers["etag"], etag);

    // 1C. Comma-separated If-None-Match list containing matching ETag -> 304 Not Modified
    const robotsList304 = await httpRequest({
      port,
      reqPath: "/robots.txt",
      headers: { "if-none-match": `"other-tag", ${etag}, W/"stale"` },
    });
    assert.equal(robotsList304.status, 304);
    assert.equal(robotsList304.byteLength, 0);

    // 1D. Mismatched If-None-Match -> 200 OK with full body
    const robotsMismatch = await httpRequest({
      port,
      reqPath: "/robots.txt",
      headers: { "if-none-match": 'W/"definitely-mismatched-etag"' },
    });
    assert.equal(robotsMismatch.status, 200);
    assert.equal(robotsMismatch.body, robotsBody);

    // 1E. HEAD on static asset -> 200 OK, exact Content-Length & ETag, strictly 0 body bytes
    const robotsHead = await httpRequest({ port, method: "HEAD", reqPath: "/robots.txt" });
    assert.equal(robotsHead.status, 200);
    assert.equal(robotsHead.byteLength, 0, "HEAD /robots.txt MUST return 0 body bytes");
    assert.equal(Number(robotsHead.headers["content-length"]), Buffer.byteLength(robotsBody));
    assert.equal(robotsHead.headers["etag"], etag);

    // 1F. HEAD on SSR page -> 200 OK, HTML Content-Type, strictly 0 body bytes
    const homeHead = await httpRequest({ port, method: "HEAD", reqPath: "/" });
    assert.equal(homeHead.status, 200);
    assert.equal(homeHead.byteLength, 0, "HEAD / MUST return 0 body bytes");
    assert.match(String(homeHead.headers["content-type"] || ""), /text\/html/i);

    // 1G. Hashed immutable chunk preserves `immutable` Cache-Control AND supports ETag/304
    const chunkGet = await httpRequest({ port, reqPath: `/${hashedMain}` });
    assert.equal(chunkGet.status, 200);
    assert.equal(chunkGet.headers["cache-control"], "public, max-age=31536000, immutable");
    const chunkEtag = chunkGet.headers["etag"];
    assert.ok(typeof chunkEtag === "string" && chunkEtag.length >= 4);
    const chunk304 = await httpRequest({
      port,
      reqPath: `/${hashedMain}`,
      headers: { "if-none-match": chunkEtag },
    });
    assert.equal(chunk304.status, 304);
    assert.equal(chunk304.byteLength, 0);

    // 1H. Static parity check: Bun & Deno build templates also wire computeStaticEtag + isIfNoneMatchFresh
    for (const rel of ["node/build.js", "bun/build.js", "deno/build.js"]) {
      const src = fs.readFileSync(path.join(DINOU_ROOT, rel), "utf8");
      assert.ok(
        src.includes("computeStaticEtag") && src.includes("isIfNoneMatchFresh"),
        `Expected ${rel} to wire computeStaticEtag + isIfNoneMatchFresh for 304 Not Modified parity`
      );
    }
  } finally {
    killProcessTree(serverChild);
    removeDirSafe(tmpApp);
  }
});

test("2. [#Z15] port-selector.js detects HTTP & companion HMR [P, P+1] port collisions and fails fast in non-TTY CI without hanging", async () => {
  // Find a genuinely free consecutive pair [basePort, basePort + 1]
  const startCandidate = 42000 + Math.floor(Math.random() * 5000) * 2;
  const basePort = await findAvailablePortPair(startCandidate);
  assert.equal(basePort % 2, 0, "findAvailablePortPair should keep even parity");
  assert.equal(await isPortAvailable(basePort), true);
  assert.equal(await arePortsAvailable(basePort, basePort + 1), true);

  // Case A: Occupy HTTP port P
  let blockerA = null;
  try {
    blockerA = await bindPort(basePort);
    assert.equal(await isPortAvailable(basePort), false);
    assert.equal(await arePortsAvailable(basePort, basePort + 1), false);

    const nextPairA = await findAvailablePortPair(basePort);
    assert.ok(nextPairA >= basePort + 2, `Expected fallback >= ${basePort + 2}, got ${nextPairA}`);
    assert.equal(nextPairA % 2, 0, "Fallback port should maintain even parity");

    // Non-TTY resolveDevPorts() must exit 1 quickly instead of hanging on readline!
    const resolveRes = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { resolveDevPorts } from ${JSON.stringify(
          pathToFileURL(path.join(DINOU_ROOT, "node/port-selector.js")).href
        )}; await resolveDevPorts();`,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, CI: "1", PORT: String(basePort) },
        timeout: 10_000,
      }
    );
    assert.equal(resolveRes.status, 1, "Non-TTY resolveDevPorts() must exit 1 on port collision");
    assert.ok(
      (resolveRes.stderr || "").includes(`Port ${basePort} is already in use`),
      `Expected clear fatal port error message; stderr=${resolveRes.stderr}`
    );
  } finally {
    await closeServer(blockerA);
  }

  // Case B: Occupy ONLY companion HMR port P + 1
  let blockerB = null;
  try {
    blockerB = await bindPort(basePort + 1);
    assert.equal(await isPortAvailable(basePort), true);
    assert.equal(await isPortAvailable(basePort + 1), false);
    assert.equal(await arePortsAvailable(basePort, basePort + 1), false);

    const nextPairB = await findAvailablePortPair(basePort);
    assert.ok(
      nextPairB >= basePort + 2,
      `Expected fallback >= ${basePort + 2} when HMR port P+1 is busy, got ${nextPairB}`
    );
  } finally {
    await closeServer(blockerB);
  }
});

test("3. [#Z15] Live dev:esbuild survives broken dinou.config.mjs syntax error without crashing and hot-reloads cleanly upon syntax recovery", async () => {
  const tmpApp = createTempDir("tmp-z15-dev-cfg-");
  let devChild = null;
  try {
    writeDinouShim(tmpApp);
    fs.mkdirSync(path.join(tmpApp, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "z15-dev-cfg-app", type: "module" }, null, 2)
    );
    const configPath = path.join(tmpApp, "dinou.config.mjs");
    fs.writeFileSync(
      configPath,
      `export default {
  plugins: [
    {
      name: "z15-cfg-header",
      onRequest(req, ctx) {
        ctx.res.setHeader("x-z15-cfg", "v1-initial");
      },
    },
  ],
};
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/layout.tsx"),
      `import type { ReactNode } from "react";
export default function Layout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `export default function Home() { return <main>Z15_DEV_OK</main>; }\n`
    );

    const devPort = await findAvailablePortPair(44000 + Math.floor(Math.random() * 4000) * 2);
    const logs = [];
    devChild = spawn(process.execPath, [CLI_PATH, "dev:esbuild"], {
      cwd: tmpApp,
      env: {
        ...process.env,
        NODE_ENV: "development",
        CI: "1",
        PORT: String(devPort),
        HMR_PORT: String(devPort + 1),
        SWC_NATIVE_BINDING_CACHE: SWC_CACHE_DIR,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    devChild.stdout.on("data", (d) => logs.push(d.toString("utf8")));
    devChild.stderr.on("data", (d) => logs.push(d.toString("utf8")));
    const getLogs = () => logs.join("");

    // 1. Verify initial valid config applies header `x-z15-cfg: v1-initial`
    const initRes = await waitForHttp200(
      devPort,
      "/",
      devChild,
      getLogs,
      (r) => r.body.includes("Z15_DEV_OK") && r.headers["x-z15-cfg"] === "v1-initial",
      45_000
    );
    assert.equal(initRes.headers["x-z15-cfg"], "v1-initial");

    // 2. Break dinou.config.mjs with a deliberate SyntaxError!
    fs.writeFileSync(
      configPath,
      `export default { plugins: [ {{{ DELIBERATE_BROKEN_SYNTAX_ERROR\n`,
      "utf8"
    );
    await new Promise((r) => setTimeout(r, 900));

    // Dev server MUST remain alive and continue serving requests without crashing!
    assert.equal(
      devChild.exitCode,
      null,
      `dev:esbuild crashed on broken dinou.config.mjs!\nLogs:\n${getLogs()}`
    );
    const duringBrokenRes = await httpRequest({ port: devPort, reqPath: "/" });
    assert.equal(
      duringBrokenRes.status,
      200,
      `Dev server should keep serving 200 while dinou.config.mjs has a syntax error (got ${duringBrokenRes.status})`
    );
    assert.equal(devChild.exitCode, null);

    // 3. Restore valid dinou.config.mjs with updated header `v2-recovered` -> must hot-reload automatically!
    fs.writeFileSync(
      configPath,
      `export default {
  plugins: [
    {
      name: "z15-cfg-header",
      onRequest(req, ctx) {
        ctx.res.setHeader("x-z15-cfg", "v2-recovered");
      },
    },
  ],
};
`,
      "utf8"
    );

    const recoveredRes = await waitForHttp200(
      devPort,
      "/",
      devChild,
      getLogs,
      (r) => r.headers["x-z15-cfg"] === "v2-recovered",
      25_000
    );
    assert.equal(recoveredRes.headers["x-z15-cfg"], "v2-recovered");
    assert.equal(devChild.exitCode, null);
  } finally {
    killProcessTree(devChild);
    removeDirSafe(tmpApp);
  }
});
