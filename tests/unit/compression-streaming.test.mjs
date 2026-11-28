// tests/unit/compression-streaming.test.mjs
// Series Z — Phase 2 — Stage 4 — Check #Z9 (Part B):
// HTTP Compression (gzip / brotli) + Streaming SSR (<Suspense>) & Pure PPR
// non-buffering verification via both configureServer middleware and reverse proxy.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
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

/**
 * Connects to `port`, requests `reqPath` with `acceptEncoding`, incrementally
 * decompresses incoming chunks via `zlib`, and timestamps when `shellMarker`
 * and `holeMarker` arrive over the wire.
 */
function probeStreamingCompressed(port, reqPath, acceptEncoding, shellMarker, holeMarker) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        headers: {
          "accept-encoding": acceptEncoding,
          connection: "close",
        },
      },
      (res) => {
        const encoding = String(res.headers["content-encoding"] || "").toLowerCase();
        let decoder = null;
        if (encoding === "gzip") {
          decoder = zlib.createGunzip();
        } else if (encoding === "br") {
          decoder = zlib.createBrotliDecompress();
        }

        let accumulated = "";
        let shellArrivedAt = 0;
        let holeArrivedAt = 0;

        const onDecodedChunk = (buf) => {
          accumulated += buf.toString("utf8");
          const now = Date.now();
          if (!shellArrivedAt && accumulated.includes(shellMarker)) {
            shellArrivedAt = now;
          }
          if (!holeArrivedAt && accumulated.includes(holeMarker)) {
            holeArrivedAt = now;
          }
        };

        const finish = () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: accumulated,
            shellArrivedAt,
            holeArrivedAt,
          });
        };

        if (decoder) {
          decoder.on("data", onDecodedChunk);
          decoder.on("end", finish);
          decoder.on("error", reject);
          res.pipe(decoder);
        } else {
          res.on("data", onDecodedChunk);
          res.on("end", finish);
        }
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });
}

test("1. [#Z9-B] configureServer gzip/br compression middleware & reverse proxy flush <Suspense> and Pure PPR shells immediately without buffering dynamic holes", async () => {
  const tmpApp = createTempDir("tmp-z9-compress-");
  try {
    fs.mkdirSync(path.join(tmpApp, "src/stream-suspense"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/stream-ppr"), { recursive: true });
    writeDinouShim(tmpApp);

    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "z9-compress-app", type: "module" }, null, 2)
    );
    // Express `compression()`-compatible streaming middleware mounted via configureServer:
    // wraps res.write/res.end with zlib gzip/br, buffers internally until res.flush() or res.end(),
    // sets Content-Encoding + Vary: Accept-Encoding, and strips Content-Length.
    fs.writeFileSync(
      path.join(tmpApp, "dinou.config.mjs"),
      `import zlib from "node:zlib";

export default {
  plugins: [
    {
      name: "z9-compression-mw",
      configureServer({ use }) {
        use((req, res, next) => {
          const ae = String(req.headers["accept-encoding"] || "").toLowerCase();
          if (req.headers["x-skip-mw-compress"] === "1") return next();
          const algo = ae.includes("br") ? "br" : ae.includes("gzip") ? "gzip" : null;
          if (!algo) return next();

          const encoder =
            algo === "br"
              ? zlib.createBrotliCompress()
              : zlib.createGzip();

          res.setHeader("Content-Encoding", algo);
          res.setHeader("Vary", "Accept-Encoding");
          res.removeHeader("Content-Length");

          const origWrite = res.write.bind(res);
          const origEnd = res.end.bind(res);

          encoder.on("data", (chunk) => {
            origWrite(chunk);
          });
          encoder.on("end", () => {
            origEnd();
          });

          res.write = (chunk, encoding, cb) => {
            if (!res.headersSent) res.removeHeader("Content-Length");
            return encoder.write(chunk, encoding, cb);
          };
          res.end = (chunk, encoding, cb) => {
            if (!res.headersSent) res.removeHeader("Content-Length");
            if (chunk !== undefined && chunk !== null && typeof chunk !== "function") {
              encoder.write(chunk, encoding);
            }
            encoder.end(typeof chunk === "function" ? chunk : cb);
            return res;
          };
          // Standard Express compression() flush hook — ONLY flushes buffered zlib bytes when called!
          res.flush = () => {
            if (algo === "br") {
              encoder.flush(zlib.constants.BROTLI_OPERATION_FLUSH);
            } else {
              encoder.flush(zlib.constants.Z_SYNC_FLUSH);
            }
          };

          next();
        });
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
      <head><title>Z9 Compression Streaming</title></head>
      <body>{children}</body>
    </html>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `export default function HomePage() { return <main>Z9 Compress Home</main>; }\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/stream-suspense/page.tsx"),
      `import { Suspense } from "react";

async function SlowSuspenseHole() {
  await new Promise((r) => setTimeout(r, 550));
  return <section data-z9="suspense-hole">Z9_SUSPENSE_HOLE_DONE</section>;
}

export default function StreamSuspensePage() {
  return (
    <main>
      <header data-z9="suspense-shell">Z9_SUSPENSE_SHELL_FIRST</header>
      <Suspense fallback={<div>Z9_SUSPENSE_FALLBACK</div>}>
        <SlowSuspenseHole />
      </Suspense>
    </main>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/stream-suspense/page_functions.ts"),
      `export const revalidate = 0;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/stream-ppr/page.tsx"),
      `import { Suspense } from "react";

async function SlowPprHole() {
  await new Promise((r) => setTimeout(r, 550));
  return <section data-z9="ppr-hole">Z9_PPR_HOLE_DONE</section>;
}

export default function StreamPprPage() {
  return (
    <main>
      <header data-z9="ppr-shell">Z9_PPR_SHELL_FIRST</header>
      <Suspense fallback={<div>Z9_PPR_FALLBACK</div>}>
        <SlowPprHole />
      </Suspense>
    </main>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/stream-ppr/page_functions.ts"),
      `export const ppr = true;
export const revalidate = 3600;
`
    );

    const buildRes = spawnSync(process.execPath, [CLI_PATH, "build:node:esbuild"], {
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
      buildRes.status,
      0,
      `build:node:esbuild failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
    );

    // Run server + reverse proxy inside an isolated child process with cwd=tmpApp
    const probePath = path.join(tmpApp, "__z9_compress_probe.mjs");
    fs.writeFileSync(
      probePath,
      `import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import { pathToFileURL } from "node:url";

const serverMod = await import(pathToFileURL(${JSON.stringify(
        path.join(tmpApp, ".dinou/node/server.mjs")
      )}).href);

const getFreePort = () =>
  new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });

const probe = (port, reqPath, acceptEncoding, shellMarker, holeMarker) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        headers: {
          "accept-encoding": acceptEncoding,
          connection: "close",
        },
      },
      (res) => {
        const enc = String(res.headers["content-encoding"] || "").toLowerCase();
        const dec =
          enc === "gzip"
            ? zlib.createGunzip()
            : enc === "br"
            ? zlib.createBrotliDecompress()
            : null;
        let text = "";
        let shellAt = 0;
        let holeAt = 0;
        const onBuf = (buf) => {
          text += buf.toString("utf8");
          const now = Date.now();
          if (!shellAt && text.includes(shellMarker)) shellAt = now;
          if (!holeAt && text.includes(holeMarker)) holeAt = now;
        };
        const done = () =>
          resolve({ status: res.statusCode, headers: res.headers, body: text, shellAt, holeAt });
        if (dec) {
          dec.on("data", onBuf);
          dec.on("end", done);
          dec.on("error", reject);
          res.pipe(dec);
        } else {
          res.on("data", onBuf);
          res.on("end", done);
        }
        res.on("error", reject);
      }
    );
    req.on("error", reject);
    req.end();
  });

const appPort = await getFreePort();
const appServer = await serverMod.startServer(appPort, "127.0.0.1", { handleSignals: false });

// Also create a real streaming gzip/br reverse proxy pointing at appServer (bypassing MW via header)
const proxyPort = await getFreePort();
const proxyServer = http.createServer((clientReq, clientRes) => {
  const ae = String(clientReq.headers["accept-encoding"] || "").toLowerCase();
  const algo = ae.includes("br") ? "br" : ae.includes("gzip") ? "gzip" : null;
  const upReq = http.request(
    {
      hostname: "127.0.0.1",
      port: appPort,
      path: clientReq.url,
      method: clientReq.method,
      headers: {
        ...clientReq.headers,
        "accept-encoding": "identity",
        "x-skip-mw-compress": "1",
        connection: "close",
      },
    },
    (upRes) => {
      const outHeaders = { ...upRes.headers };
      delete outHeaders["content-length"];
      if (algo) {
        outHeaders["content-encoding"] = algo;
        outHeaders["vary"] = outHeaders["vary"]
          ? outHeaders["vary"] + ", Accept-Encoding"
          : "Accept-Encoding";
      }
      clientRes.writeHead(upRes.statusCode || 200, outHeaders);
      if (!algo) {
        upRes.pipe(clientRes);
        return;
      }
      const enc =
        algo === "br" ? zlib.createBrotliCompress() : zlib.createGzip();
      enc.pipe(clientRes);
      upRes.on("data", (chunk) => {
        enc.write(chunk);
        enc.flush(
          algo === "br"
            ? zlib.constants.BROTLI_OPERATION_FLUSH
            : zlib.constants.Z_SYNC_FLUSH
        );
      });
      upRes.on("end", () => enc.end());
      upRes.on("error", (e) => enc.destroy(e));
    }
  );
  upReq.on("error", (e) => {
    if (!clientRes.headersSent) clientRes.writeHead(502);
    clientRes.end(String(e));
  });
  upReq.end();
});
await new Promise((resolve) => proxyServer.listen(proxyPort, "127.0.0.1", resolve));

try {
  // 0. Baseline identity (uncompressed) preserves Content-Encoding: identity, X-Accel-Buffering: no, Cache-Control: ... no-transform
  const rawIdentity = await probe(
    appPort,
    "/stream-ppr",
    "identity",
    "Z9_PPR_SHELL_FIRST",
    "Z9_PPR_HOLE_DONE"
  );
  assert.equal(rawIdentity.status, 200);
  assert.equal(rawIdentity.headers["content-encoding"], "identity");
  assert.equal(rawIdentity.headers["x-accel-buffering"], "no");
  assert.match(String(rawIdentity.headers["cache-control"] || ""), /no-transform/i);
  assert.equal(rawIdentity.headers["content-length"], undefined);
  assert.ok(
    rawIdentity.holeAt - rawIdentity.shellAt >= 280,
    "Baseline identity PPR shell must stream before hole: delta=" + (rawIdentity.holeAt - rawIdentity.shellAt) + "ms"
  );

  // 1. configureServer compression middleware (gzip & br) across BOTH <Suspense> and warm Pure PPR!
  const routes = [
    { path: "/stream-suspense", shell: "Z9_SUSPENSE_SHELL_FIRST", hole: "Z9_SUSPENSE_HOLE_DONE" },
    { path: "/stream-ppr", shell: "Z9_PPR_SHELL_FIRST", hole: "Z9_PPR_HOLE_DONE" },
  ];
  for (const algo of ["gzip", "br"]) {
    for (const r of routes) {
      const res = await probe(appPort, r.path, algo, r.shell, r.hole);
      assert.equal(res.status, 200, "[MW " + algo + " " + r.path + "] status");
      assert.equal(
        String(res.headers["content-encoding"] || "").toLowerCase(),
        algo,
        "[MW " + algo + " " + r.path + "] Content-Encoding must not be overwritten with identity!"
      );
      assert.match(
        String(res.headers["vary"] || ""),
        /accept-encoding/i,
        "[MW " + algo + " " + r.path + "] Vary must include Accept-Encoding"
      );
      assert.equal(
        res.headers["content-length"],
        undefined,
        "[MW " + algo + " " + r.path + "] Streaming compressed response must not emit Content-Length"
      );
      assert.ok(res.shellAt > 0 && res.holeAt > 0, "[MW " + algo + " " + r.path + "] Both markers must arrive");
      const delta = res.holeAt - res.shellAt;
      assert.ok(
        delta >= 280,
        "[MW " + algo + " " + r.path + "] Shell was buffered by compressor! shell->hole delta=" + delta + "ms (expected >=280ms)"
      );
      assert.ok(res.body.includes("</html>"), "[MW " + algo + " " + r.path + "] Decompressed HTML truncated");
    }
  }

  // 2. Streaming gzip & br reverse proxy in front of Dinou across BOTH <Suspense> and Pure PPR!
  for (const algo of ["gzip", "br"]) {
    for (const r of routes) {
      const res = await probe(proxyPort, r.path, algo, r.shell, r.hole);
      assert.equal(res.status, 200, "[Proxy " + algo + " " + r.path + "] status");
      assert.equal(String(res.headers["content-encoding"] || "").toLowerCase(), algo);
      assert.match(String(res.headers["vary"] || ""), /accept-encoding/i);
      assert.equal(res.headers["content-length"], undefined);
      const delta = res.holeAt - res.shellAt;
      assert.ok(
        delta >= 280,
        "[Proxy " + algo + " " + r.path + "] Shell was buffered through proxy! delta=" + delta + "ms"
      );
      assert.ok(res.body.includes("</html>"));
    }
  }

  console.log("Z9_COMPRESSION_STREAMING_OK");
} finally {
  proxyServer.close();
  proxyServer.closeAllConnections?.();
  appServer.close();
  appServer.closeAllConnections?.();
}
`,
      "utf8"
    );

    const probeRes = spawnSync(process.execPath, [probePath], {
      cwd: tmpApp,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_ENV: "production",
        DINOU_DEV: "",
        NODE_OPTIONS: "",
      },
      timeout: 60_000,
    });
    assert.equal(
      probeRes.status,
      0,
      `#Z9-B compression streaming probe failed:\nSTDOUT:\n${probeRes.stdout}\nSTDERR:\n${probeRes.stderr}`
    );
    assert.ok(probeRes.stdout.includes("Z9_COMPRESSION_STREAMING_OK"));
  } finally {
    removeDirSafe(tmpApp);
  }
});
