import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const REPO_ROOT = process.cwd();
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(
        path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js")
      )
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");
const CLI_PATH = path.join(DINOU_ROOT, "cli.js");

const dinouCoreUrl = (rel) =>
  pathToFileURL(path.join(DINOU_ROOT, "core", rel)).href;

const staticAssetsMod = await import(dinouCoreUrl("static-assets.js"));
const storageMod = await import(dinouCoreUrl("storage-adapter.js"));

function createFixtureDir(prefix) {
  const inRepoTmpBase = path.join(REPO_ROOT, ".dinou");
  try {
    fs.mkdirSync(inRepoTmpBase, { recursive: true });
    return fs.mkdtempSync(path.join(inRepoTmpBase, prefix));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }
}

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

function killProcessTree(child) {
  if (!child) return;
  if (child.exitCode === null && child.pid) {
    try {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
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

function httpRequest({ port, method = "GET", reqPath = "/", headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: { connection: "close", ...headers },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const rawBuf = Buffer.concat(chunks);
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            rawBuf,
            byteLength: rawBuf.byteLength,
            body: rawBuf.toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

async function waitForServerReady(port, child, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited prematurely with code ${child.exitCode}`);
    }
    try {
      const res = await httpRequest({ port, reqPath: "/__DINOU_STATUS_PLAYWRIGHT__" });
      if (res.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server on port ${port} did not become ready within ${timeoutMs}ms`);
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
        version: "10.0.16",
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
    `export * from ${JSON.stringify(relTo("index.js"))};\n`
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

function getNodePathEnv(tmpApp) {
  return [
    path.join(tmpApp, "node_modules"),
    path.join(REPO_ROOT, "node_modules"),
    path.join(DINOU_ROOT, "node_modules"),
  ]
    .filter((p) => fs.existsSync(p))
    .join(path.delimiter);
}

function runDinouBuild(cwd) {
  const res = spawnSync(process.execPath, [CLI_PATH, "build:node:esbuild"], {
    cwd,
    env: { ...process.env, NODE_ENV: "production", NODE_PATH: getNodePathEnv(cwd) },
    encoding: "utf8",
    timeout: 180000,
  });
  if (res.status !== 0) {
    throw new Error(
      `dinou build:node:esbuild failed (code ${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
    );
  }
}

test("1. computeHtmlEtag & isIfNoneMatchFresh: deterministic weak RFC 9110 ETags across string/Buffer/Uint8Array", () => {
  const { computeHtmlEtag, isIfNoneMatchFresh } = staticAssetsMod;

  assert.equal(computeHtmlEtag(null), null);
  assert.equal(computeHtmlEtag(undefined), null);

  const emptyTag = computeHtmlEtag("");
  assert.match(emptyTag, /^W\/"0-[0-9a-f]{16}"$/);

  const sample = "<!DOCTYPE html><html><body>Hola 🌍 — España 10.0.16</body></html>";
  const buf = Buffer.from(sample, "utf8");
  const u8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

  const tagStr = computeHtmlEtag(sample);
  const tagBuf = computeHtmlEtag(buf);
  const tagU8 = computeHtmlEtag(u8);

  assert.match(tagStr, /^W\/"[0-9a-f]+-[0-9a-f]{16}"$/);
  assert.equal(tagStr, tagBuf, "Buffer and string inputs must produce identical ETag");
  assert.equal(tagStr, tagU8, "Uint8Array and string inputs must produce identical ETag");
  assert.ok(
    tagStr.startsWith(`W/"${buf.byteLength.toString(16)}-`),
    "ETag length prefix must equal exact UTF-8 byte length in hex"
  );

  // Single-character mutation & byte-transposition sensitivity
  assert.notEqual(computeHtmlEtag("ab"), computeHtmlEtag("ba"));
  assert.notEqual(
    computeHtmlEtag(sample),
    computeHtmlEtag(sample.replace("10.0.16", "10.0.17"))
  );

  // RFC 9110 §13.1.2 weak comparison semantics
  assert.equal(isIfNoneMatchFresh(tagStr, tagStr), true);
  assert.equal(isIfNoneMatchFresh(tagStr.slice(2), tagStr), true);
  assert.equal(isIfNoneMatchFresh(`W/"other", ${tagStr}, "another"`, tagStr), true);
  assert.equal(isIfNoneMatchFresh("*", tagStr), true);
  assert.equal(isIfNoneMatchFresh('W/"0-0000000000000000"', tagStr), false);
});

test("2. Storage adapters (FileSystemStorage & MemoryStorage) persist and memoize DINOU_ETAG atomically", async () => {
  const { FileSystemStorage, MemoryStorage, DINOU_ETAG, DINOU_RAW_BUFFER } = storageMod;
  const { computeHtmlEtag } = staticAssetsMod;

  const tmpDir = createFixtureDir("tmp-v1016-storage-");
  try {
    const fsStorage = new FileSystemStorage(tmpDir);
    const html1 = "<!DOCTYPE html><html><body>v1</body></html>";
    const etag1 = computeHtmlEtag(html1);
    await fsStorage.set("index.html", html1, { status: 200, generatedAt: 1000, etag: etag1 });

    const got1 = await fsStorage.get("index.html");
    assert.equal(got1.metadata.etag, etag1);
    assert.equal(got1[DINOU_ETAG], etag1);
    assert.ok(Buffer.isBuffer(got1[DINOU_RAW_BUFFER]));

    const html2 = "<!DOCTYPE html><html><body>v2-updated</body></html>";
    const etag2 = computeHtmlEtag(html2);
    await fsStorage.set("index.html", html2, { status: 200, generatedAt: 2000, etag: etag2 });

    const got2 = await fsStorage.get("index.html");
    assert.equal(got2.metadata.etag, etag2);
    assert.equal(got2[DINOU_ETAG], etag2);
    assert.notEqual(got2[DINOU_ETAG], etag1);

    const memStorage = new MemoryStorage();
    await memStorage.set("index.html", html1, { status: 200, generatedAt: 1000, etag: etag1 });
    const mGot1 = await memStorage.get("index.html");
    assert.equal(mGot1[DINOU_ETAG], etag1);
    assert.ok(Buffer.isBuffer(mGot1[DINOU_RAW_BUFFER]));

    await memStorage.set("index.html", html2, { status: 200, generatedAt: 2000, etag: etag2 });
    const mGot2 = await memStorage.get("index.html");
    assert.equal(mGot2[DINOU_ETAG], etag2);
    assert.notEqual(mGot2[DINOU_ETAG], etag1);

    await memStorage.delete("index.html");
    assert.equal(await memStorage.get("index.html"), null);
  } finally {
    removeDirSafe(tmpDir);
  }
});

test(
  "3. Production SSG/ISR HTML ETag, 304 Not Modified, revalidation, lazy layout re-composition, exclusions & gzip interop",
  { timeout: 180000 },
  async () => {
    const tmpDir = createFixtureDir("tmp-v1016-etag-prod-");
    let serverChild = null;
    try {
      fs.mkdirSync(path.join(tmpDir, "src", "layout-branch"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "src", "isg", "[id]"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "src", "dynamic"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "src", "ppr"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "src", "csp-nonce"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "src", "csp-report-only"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "src", "set-cookie"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "src", "custom-cc"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "src", "custom-no-store"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "src", "teapot"), { recursive: true });

      writeDinouShim(tmpDir);

      const statePath = path.join(tmpDir, "etag-state.json");
      fs.writeFileSync(
        statePath,
        JSON.stringify({ homeVersion: 1, layoutVersion: 1 }),
        "utf8"
      );

      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify(
          {
            name: "v1016-html-etag-fixture",
            version: "1.0.0",
            private: true,
            dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
          },
          null,
          2
        ),
        "utf8"
      );

      fs.writeFileSync(
        path.join(tmpDir, "src", "state.js"),
        `import fs from "node:fs";
import path from "node:path";
const STATE_PATH = path.resolve(process.cwd(), "etag-state.json");
export function readState() {
  return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
}
export function writeState(patch) {
  const next = { ...readState(), ...patch };
  fs.writeFileSync(STATE_PATH, JSON.stringify(next), "utf8");
  return next;
}
`,
        "utf8"
      );

      fs.writeFileSync(
        path.join(tmpDir, "src", "layout.jsx"),
        `export default function RootLayout({ children }) {
  return (
    <html lang="en">
      <head><title>ETag Fixture</title></head>
      <body>{children}</body>
    </html>
  );
}
`,
        "utf8"
      );

      // 1. Static SSG home page (mutable via revalidatePage)
      fs.writeFileSync(
        path.join(tmpDir, "src", "page.jsx"),
        `import { readState } from "./state";
export default function HomePage() {
  const st = readState();
  return <main id="home-main">{\`HOME_V_\${st.homeVersion}\`}</main>;
}
`,
        "utf8"
      );

      // 2. Segmented layout branch (mutable via revalidateLayout -> lazy HTML re-composition!)
      fs.writeFileSync(
        path.join(tmpDir, "src", "layout-branch", "layout.jsx"),
        `import { readState } from "../state";
export default function BranchLayout({ children }) {
  const st = readState();
  return (
    <section id="branch-layout">
      <header>{\`LAYOUT_V_\${st.layoutVersion}\`}</header>
      {children}
    </section>
  );
}
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpDir, "src", "layout-branch", "page.jsx"),
        `export default function BranchPage() {
  return <div id="branch-page">BRANCH_STATIC_CHILD</div>;
}
`,
        "utf8"
      );

      // 3. On-demand ISG route
      fs.writeFileSync(
        path.join(tmpDir, "src", "isg", "[id]", "page_functions.js"),
        `export const allowISG = true;
export function getStaticPaths() { return []; }
export function getProps({ id }) { return { itemId: id }; }
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpDir, "src", "isg", "[id]", "page.jsx"),
        `export default function IsgItem({ itemId }) {
  return <div id="isg-item">{\`ISG_ITEM_\${itemId}\`}</div>;
}
`,
        "utf8"
      );

      // 4. Dynamic SSR route (explicit revalidate = 0)
      fs.writeFileSync(
        path.join(tmpDir, "src", "dynamic", "page_functions.js"),
        `export const revalidate = 0;
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpDir, "src", "dynamic", "page.jsx"),
        `export default function DynamicPage() {
  return <div id="dyn-page">{\`DYN_\${Date.now()}\`}</div>;
}
`,
        "utf8"
      );

      // 5. PPR route
      fs.writeFileSync(
        path.join(tmpDir, "src", "ppr", "page_functions.js"),
        `export const ppr = true;
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpDir, "src", "ppr", "page.jsx"),
        `import { Suspense } from "react";
async function Hole() {
  await new Promise((r) => setTimeout(r, 10));
  return <span id="ppr-hole">PPR_LIVE_HOLE</span>;
}
export default function PprPage() {
  return (
    <div id="ppr-shell">
      PPR_STATIC_SHELL
      <Suspense fallback={<span>loading</span>}>
        <Hole />
      </Suspense>
    </div>
  );
}
`,
        "utf8"
      );

      // 6. Static pages exercised by plugin rules
      for (const routeName of [
        "csp-nonce",
        "csp-report-only",
        "set-cookie",
        "custom-cc",
        "custom-no-store",
        "teapot",
      ]) {
        fs.writeFileSync(
          path.join(tmpDir, "src", routeName, "page.jsx"),
          `export default function Page() {
  return <div id="route-${routeName}">STATIC_${routeName}</div>;
}
`,
          "utf8"
        );
      }

      fs.writeFileSync(
        path.join(tmpDir, "dinou.config.mjs"),
        `import zlib from "node:zlib";
import { revalidatePage, revalidateLayout } from "dinou/server";

let nonceSeq = 0;

export default {
  reactCompiler: false,
  plugins: [
    {
      name: "etag-test-plugin",
      configureServer({ use }) {
        // Minimal gzip middleware that mirrors production Express compression behavior
        use((req, res, next) => {
          const ae = String(req.headers["accept-encoding"] || "");
          if (!/\\bgzip\\b/i.test(ae) || req.method === "HEAD") {
            return next();
          }
          const origEnd = res.end.bind(res);
          const origWrite = res.write.bind(res);
          const chunks = [];
          res.write = (chunk, encoding, cb) => {
            if (chunk) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
            }
            if (typeof cb === "function") cb();
            return true;
          };
          res.end = (chunk, encoding, cb) => {
            if (chunk && typeof chunk !== "function") {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding));
            }
            if (res.statusCode === 304 || res.statusCode === 204 || chunks.length === 0) {
              return origEnd(typeof chunk === "function" ? chunk : undefined, encoding, cb);
            }
            const compressed = zlib.gzipSync(Buffer.concat(chunks));
            res.setHeader("Content-Encoding", "gzip");
            res.setHeader("Vary", "Accept-Encoding");
            res.setHeader("Content-Length", String(compressed.byteLength));
            return origEnd(compressed, undefined, typeof chunk === "function" ? chunk : cb);
          };
          next();
        });
      },
      async onRequest(request, context) {
        const url = new URL(request.url);
        if (url.pathname === "/__reval") {
          const kind = url.searchParams.get("kind");
          if (kind === "home") {
            await revalidatePage("/");
            return Response.json({ ok: true, kind });
          }
          if (kind === "layout") {
            await revalidateLayout("/layout-branch");
            return Response.json({ ok: true, kind });
          }
        }
        if (url.pathname === "/csp-nonce") {
          const n = "nonceVal" + (++nonceSeq);
          context.res.setHeader("Content-Security-Policy", "script-src 'nonce-" + n + "'");
        } else if (url.pathname === "/csp-report-only") {
          const n = "roNonce" + (++nonceSeq);
          context.res.setHeader("Content-Security-Policy-Report-Only", "script-src 'nonce-" + n + "'");
        } else if (url.pathname === "/set-cookie") {
          context.res.cookie("sid", "session-abc");
        } else if (url.pathname === "/custom-cc") {
          context.res.setHeader("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
        } else if (url.pathname === "/custom-no-store") {
          context.res.setHeader("Cache-Control", "private, no-store");
        } else if (url.pathname === "/teapot") {
          context.res.status(418);
        }
      },
    },
  ],
};
`,
        "utf8"
      );

      runDinouBuild(tmpDir);

      // Verify metadata.json persisted precomputed weak ETag at SSG build time (and NOT on PPR!)
      const homeMeta = JSON.parse(
        fs.readFileSync(path.join(tmpDir, ".dinou", "dist2", "metadata.json"), "utf8")
      );
      assert.match(
        homeMeta.etag,
        /^W\/"[0-9a-f]+-[0-9a-f]{16}"$/,
        "SSG metadata.json must persist precomputed weak ETag"
      );
      const pprMeta = JSON.parse(
        fs.readFileSync(path.join(tmpDir, ".dinou", "dist2", "ppr", "metadata.json"), "utf8")
      );
      assert.equal(pprMeta.etag, undefined, "PPR metadata.json must NOT persist an ETag");

      const port = await getFreePort();
      serverChild = spawn(process.execPath, [CLI_PATH, "start:node:esbuild"], {
        cwd: tmpDir,
        env: { ...process.env, NODE_ENV: "production", PORT: String(port), NODE_PATH: getNodePathEnv(tmpDir) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      await waitForServerReady(port, serverChild);

      // A. SSG GET / -> 200 OK, Cache-Control: no-cache, precomputed weak ETag, exact Content-Length
      const home1 = await httpRequest({
        port,
        reqPath: "/",
        headers: { "accept-encoding": "identity" },
      });
      assert.equal(home1.status, 200);
      assert.equal(home1.headers["cache-control"], "no-cache");
      assert.equal(home1.headers["etag"], homeMeta.etag);
      assert.equal(Number(home1.headers["content-length"]), home1.byteLength);
      assert.ok(home1.body.includes("HOME_V_1"));

      // B. Conditional GET / with matching If-None-Match -> 304 Not Modified, 0 bytes, ETag + Cache-Control preserved
      const home304 = await httpRequest({
        port,
        reqPath: "/",
        headers: { "if-none-match": homeMeta.etag, "accept-encoding": "identity" },
      });
      assert.equal(home304.status, 304);
      assert.equal(home304.byteLength, 0);
      assert.equal(home304.headers["etag"], homeMeta.etag);
      assert.equal(home304.headers["cache-control"], "no-cache");
      assert.equal(home304.headers["content-length"], undefined);

      // C. Conditional GET / with comma-separated If-None-Match -> 304
      const homeList304 = await httpRequest({
        port,
        reqPath: "/",
        headers: { "if-none-match": `"old", ${homeMeta.etag}, W/"other"` },
      });
      assert.equal(homeList304.status, 304);
      assert.equal(homeList304.byteLength, 0);

      // D. Mismatched If-None-Match -> 200 OK with full body
      const homeMiss = await httpRequest({
        port,
        reqPath: "/",
        headers: { "if-none-match": 'W/"deadbeef-0123456789abcdef"', "accept-encoding": "identity" },
      });
      assert.equal(homeMiss.status, 200);
      assert.equal(homeMiss.byteLength, home1.byteLength);

      // E. HEAD / parity: 200 with ETag + Content-Length + 0 bytes; HEAD with If-None-Match -> 304 + 0 bytes
      const head200 = await httpRequest({
        port,
        method: "HEAD",
        reqPath: "/",
        headers: { "accept-encoding": "identity" },
      });
      assert.equal(head200.status, 200);
      assert.equal(head200.byteLength, 0);
      assert.equal(head200.headers["etag"], homeMeta.etag);
      assert.equal(head200.headers["cache-control"], "no-cache");
      assert.equal(Number(head200.headers["content-length"]), home1.byteLength);

      const head304 = await httpRequest({
        port,
        method: "HEAD",
        reqPath: "/",
        headers: { "if-none-match": homeMeta.etag, "accept-encoding": "identity" },
      });
      assert.equal(head304.status, 304);
      assert.equal(head304.byteLength, 0);
      assert.equal(head304.headers["etag"], homeMeta.etag);
      assert.equal(head304.headers["content-length"], undefined);

      // F. Gzip compression interop with weak ETag: GET gzip 200 -> GET gzip + If-None-Match -> 304 (0 bytes)
      const homeGzip = await httpRequest({
        port,
        reqPath: "/",
        headers: { "accept-encoding": "gzip" },
      });
      assert.equal(homeGzip.status, 200);
      assert.equal(homeGzip.headers["content-encoding"], "gzip");
      assert.equal(homeGzip.headers["etag"], homeMeta.etag);
      assert.ok(zlib.gunzipSync(homeGzip.rawBuf).toString("utf8").includes("HOME_V_1"));

      const homeGzip304 = await httpRequest({
        port,
        reqPath: "/",
        headers: { "accept-encoding": "gzip", "if-none-match": homeMeta.etag },
      });
      assert.equal(homeGzip304.status, 304);
      assert.equal(homeGzip304.byteLength, 0);
      assert.equal(homeGzip304.headers["etag"], homeMeta.etag);
      assert.equal(homeGzip304.headers["content-length"], undefined);

      // G. Revalidation (revalidatePage) updates ETag; old If-None-Match gets fresh 200 + new ETag!
      fs.writeFileSync(
        statePath,
        JSON.stringify({ homeVersion: 2, layoutVersion: 1 }),
        "utf8"
      );
      const revalHomeRes = await httpRequest({ port, reqPath: "/__reval?kind=home" });
      assert.equal(revalHomeRes.status, 200);

      const homeAfterReval = await httpRequest({
        port,
        reqPath: "/",
        headers: { "if-none-match": homeMeta.etag, "accept-encoding": "identity" },
      });
      assert.equal(homeAfterReval.status, 200, "Stale ETag after revalidatePage must return 200");
      assert.ok(homeAfterReval.body.includes("HOME_V_2"));
      const newHomeEtag = homeAfterReval.headers["etag"];
      assert.match(newHomeEtag, /^W\/"[0-9a-f]+-[0-9a-f]{16}"$/);
      assert.notEqual(newHomeEtag, homeMeta.etag);

      const homeAfterReval304 = await httpRequest({
        port,
        reqPath: "/",
        headers: { "if-none-match": newHomeEtag, "accept-encoding": "identity" },
      });
      assert.equal(homeAfterReval304.status, 304);
      assert.equal(homeAfterReval304.byteLength, 0);

      // H. Lazy HTML re-composition after revalidateLayout updates ETag atomically!
      const branch1 = await httpRequest({
        port,
        reqPath: "/layout-branch",
        headers: { "accept-encoding": "identity" },
      });
      assert.equal(branch1.status, 200);
      assert.ok(branch1.body.includes("LAYOUT_V_1"));
      const branchEtag1 = branch1.headers["etag"];
      assert.match(branchEtag1, /^W\/"[0-9a-f]+-[0-9a-f]{16}"$/);

      fs.writeFileSync(
        statePath,
        JSON.stringify({ homeVersion: 2, layoutVersion: 2 }),
        "utf8"
      );
      const revalLayoutRes = await httpRequest({ port, reqPath: "/__reval?kind=layout" });
      assert.equal(revalLayoutRes.status, 200);

      const branch2 = await httpRequest({
        port,
        reqPath: "/layout-branch",
        headers: { "if-none-match": branchEtag1, "accept-encoding": "identity" },
      });
      assert.equal(branch2.status, 200, "Stale ETag after revalidateLayout lazy re-composition must return 200");
      assert.ok(branch2.body.includes("LAYOUT_V_2"));
      const branchEtag2 = branch2.headers["etag"];
      assert.match(branchEtag2, /^W\/"[0-9a-f]+-[0-9a-f]{16}"$/);
      assert.notEqual(branchEtag2, branchEtag1);

      const branch2_304 = await httpRequest({
        port,
        reqPath: "/layout-branch",
        headers: { "if-none-match": branchEtag2, "accept-encoding": "identity" },
      });
      assert.equal(branch2_304.status, 304);
      assert.equal(branch2_304.byteLength, 0);

      // I. On-demand cold ISG emits ETag on first response and returns 304 on warm conditional repeat
      const isgCold = await httpRequest({
        port,
        reqPath: "/isg/42",
        headers: { "accept-encoding": "identity" },
      });
      assert.equal(isgCold.status, 200);
      assert.ok(isgCold.body.includes("ISG_ITEM_42"));
      assert.equal(isgCold.headers["cache-control"], "no-cache");
      const isgEtag = isgCold.headers["etag"];
      assert.match(isgEtag, /^W\/"[0-9a-f]+-[0-9a-f]{16}"$/);

      const isgWarm304 = await httpRequest({
        port,
        reqPath: "/isg/42",
        headers: { "if-none-match": isgEtag, "accept-encoding": "identity" },
      });
      assert.equal(isgWarm304.status, 304);
      assert.equal(isgWarm304.byteLength, 0);

      // J. Exclusions: CSP nonce, CSP Report-Only nonce, x-nonce, Set-Cookie, custom no-store, non-200, dynamic SSR, PPR
      const cspRes = await httpRequest({
        port,
        reqPath: "/csp-nonce",
        headers: { "if-none-match": "*", "accept-encoding": "identity" },
      });
      assert.equal(cspRes.status, 200);
      assert.equal(cspRes.headers["etag"], undefined);
      assert.equal(cspRes.headers["cache-control"], "no-store, no-cache, must-revalidate");
      assert.match(cspRes.body, /<script[^>]+nonce="nonceVal\d+"/);

      const cspRoRes = await httpRequest({
        port,
        reqPath: "/csp-report-only",
        headers: { "if-none-match": "*", "accept-encoding": "identity" },
      });
      assert.equal(cspRoRes.status, 200);
      assert.equal(cspRoRes.headers["etag"], undefined);
      assert.equal(cspRoRes.headers["cache-control"], "no-store, no-cache, must-revalidate");

      const xNonceRes = await httpRequest({
        port,
        reqPath: "/",
        headers: { "x-nonce": "upstreamNonce99", "if-none-match": newHomeEtag, "accept-encoding": "identity" },
      });
      assert.equal(xNonceRes.status, 200);
      assert.equal(xNonceRes.headers["etag"], undefined);
      assert.equal(xNonceRes.headers["cache-control"], "no-store, no-cache, must-revalidate");
      assert.ok(xNonceRes.body.includes('nonce="upstreamNonce99"'));

      const cookieRes = await httpRequest({
        port,
        reqPath: "/set-cookie",
        headers: { "if-none-match": "*", "accept-encoding": "identity" },
      });
      assert.equal(cookieRes.status, 200);
      assert.equal(cookieRes.headers["etag"], undefined);
      assert.equal(cookieRes.headers["cache-control"], "no-store, no-cache, must-revalidate");

      const customNoStore = await httpRequest({
        port,
        reqPath: "/custom-no-store",
        headers: { "if-none-match": "*", "accept-encoding": "identity" },
      });
      assert.equal(customNoStore.status, 200);
      assert.equal(customNoStore.headers["etag"], undefined);
      assert.equal(customNoStore.headers["cache-control"], "private, no-store");

      const teapotRes = await httpRequest({
        port,
        reqPath: "/teapot",
        headers: { "if-none-match": "*", "accept-encoding": "identity" },
      });
      assert.equal(teapotRes.status, 418);
      assert.equal(teapotRes.headers["etag"], undefined);

      const dynRes = await httpRequest({
        port,
        reqPath: "/dynamic",
        headers: { "if-none-match": "*", "accept-encoding": "identity" },
      });
      assert.equal(dynRes.status, 200);
      assert.equal(dynRes.headers["etag"], undefined);
      assert.match(String(dynRes.headers["cache-control"] || ""), /no-store/);

      const pprRes = await httpRequest({
        port,
        reqPath: "/ppr",
        headers: { "if-none-match": "*", "accept-encoding": "identity" },
      });
      assert.equal(pprRes.status, 200);
      assert.equal(pprRes.headers["etag"], undefined);
      assert.match(String(pprRes.headers["cache-control"] || ""), /no-store/);

      // K. Custom Cache-Control WITHOUT no-store is preserved AND receives ETag + 304 support
      const customCc1 = await httpRequest({
        port,
        reqPath: "/custom-cc",
        headers: { "accept-encoding": "identity" },
      });
      assert.equal(customCc1.status, 200);
      assert.equal(
        customCc1.headers["cache-control"],
        "public, max-age=60, stale-while-revalidate=300"
      );
      const customCcEtag = customCc1.headers["etag"];
      assert.match(customCcEtag, /^W\/"[0-9a-f]+-[0-9a-f]{16}"$/);

      const customCc304 = await httpRequest({
        port,
        reqPath: "/custom-cc",
        headers: { "if-none-match": customCcEtag, "accept-encoding": "identity" },
      });
      assert.equal(customCc304.status, 304);
      assert.equal(customCc304.byteLength, 0);
      assert.equal(
        customCc304.headers["cache-control"],
        "public, max-age=60, stale-while-revalidate=300"
      );
      assert.equal(customCc304.headers["etag"], customCcEtag);
    } finally {
      killProcessTree(serverChild);
      removeDirSafe(tmpDir);
    }
  }
);

test(
  "4. dinou.config htmlEtag: false cleanly disables HTML ETag and restores legacy no-store Cache-Control",
  { timeout: 180000 },
  async () => {
    const tmpDir = createFixtureDir("tmp-v1016-etag-optout-");
    let serverChild = null;
    try {
      fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
      writeDinouShim(tmpDir);

      fs.writeFileSync(
        path.join(tmpDir, "package.json"),
        JSON.stringify(
          {
            name: "v1016-html-etag-optout",
            version: "1.0.0",
            private: true,
            dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
          },
          null,
          2
        ),
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpDir, "src", "layout.jsx"),
        `export default function RootLayout({ children }) {
  return <html lang="en"><body>{children}</body></html>;
}
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpDir, "src", "page.jsx"),
        `export default function HomePage() {
  return <main>OPT_OUT_HOME</main>;
}
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(tmpDir, "dinou.config.mjs"),
        `export default { reactCompiler: false, htmlEtag: false };\n`,
        "utf8"
      );

      runDinouBuild(tmpDir);

      const port = await getFreePort();
      serverChild = spawn(process.execPath, [CLI_PATH, "start:node:esbuild"], {
        cwd: tmpDir,
        env: { ...process.env, NODE_ENV: "production", PORT: String(port), NODE_PATH: getNodePathEnv(tmpDir) },
        stdio: ["ignore", "pipe", "pipe"],
      });
      await waitForServerReady(port, serverChild);

      const res = await httpRequest({
        port,
        reqPath: "/",
        headers: { "if-none-match": "*", "accept-encoding": "identity" },
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers["etag"], undefined);
      assert.equal(res.headers["cache-control"], "no-store, no-cache, must-revalidate");
      assert.ok(res.body.includes("OPT_OUT_HOME"));
    } finally {
      killProcessTree(serverChild);
      removeDirSafe(tmpDir);
    }
  }
);
