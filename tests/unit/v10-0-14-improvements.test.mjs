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

const inlineRscMod = await import(dinouCoreUrl("inline-rsc.js"));
const importMapMod = await import(dinouCoreUrl("import-map.js"));
const discoverLayoutsMod = await import(dinouCoreUrl("discover-layouts.js"));
const httpAdapterMod = await import(dinouCoreUrl("http-adapter.js"));
const storageMod = await import(dinouCoreUrl("storage-adapter.js"));
const cspNonceMod = await import(dinouCoreUrl("csp-nonce.js"));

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
            rawHeaders: res.rawHeaders,
            rawBuf,
            byteLength: rawBuf.byteLength,
            body: rawBuf.toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(15000, () => {
      req.destroy(new Error(`Timeout on ${method} ${reqPath}`));
    });
    req.end();
  });
}

async function waitForHttp200(port, reqPath, child, getLogs, predicate = null, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) {
      throw new Error(
        `Server exited early (${child.exitCode}) waiting for ${reqPath}:\n${getLogs()}`
      );
    }
    try {
      const res = await httpRequest({ port, reqPath });
      if (res.status === 200 && (!predicate || predicate(res))) {
        return res;
      }
      lastErr = new Error(`Status ${res.status} on ${reqPath}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(
    `Timed out waiting for 200 on ${reqPath}: ${lastErr?.message}\nLogs:\n${getLogs()}`
  );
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
        version: "10.0.14",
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

// =========================================================================
// 1. Change 1 Unit Tests — dinou/core/inline-rsc.js
// =========================================================================
test("1. [Change 1] core/inline-rsc.js: XSS escaping, double-injection guard, replaceExisting & no_layout", () => {
  const baseHtml =
    '<!DOCTYPE html><html><head><title>T</title></head><body><main>Hi</main><script type="module" src="/main-ABC123.js" async=""></script></body></html>';
  const xssPayload = '0:"</script><!--\u2028\u2029alert(1)"\n';

  // With layout + cacheMeta
  const injected = inlineRscMod.injectInlineRscIntoHtmlString(
    baseHtml,
    '0:"LAYOUT_PAYLOAD"\n',
    xssPayload,
    true,
    {
      pageCacheMode: "static",
      layoutCacheMode: "static",
      pageRevalidate: 1,
      layoutRevalidate: 5,
    }
  );
  assert.ok(injected.includes("window.__DINOU_INLINE_RSC__=true;"));
  assert.ok(injected.includes('window.__DINOU_PAGE_CACHE_MODE__="static";'));
  assert.ok(injected.includes('window.__DINOU_LAYOUT_CACHE_MODE__="static";'));
  assert.ok(injected.includes("window.__DINOU_PAGE_REVALIDATE__=1;"));
  assert.ok(injected.includes("window.__DINOU_LAYOUT_REVALIDATE__=5;"));
  assert.ok(injected.includes("__DINOU_RSC_L__"));
  assert.ok(injected.includes("__DINOU_RSC_L_DONE__=true"));
  assert.ok(injected.includes("__DINOU_RSC_P__"));
  assert.ok(injected.includes("__DINOU_RSC_P_DONE__=true"));
  assert.equal(
    (injected.match(/LAYOUT_PAYLOAD/g) || []).length,
    1,
    "formatRscPushScript must serialize layout payload strictly ONCE (no duplication)"
  );
  assert.equal(
    (injected.match(/alert\(1\)/g) || []).length,
    1,
    "formatRscPushScript must serialize page payload strictly ONCE (no duplication)"
  );

  // Verify runtime execution of formatRscPushScript both BEFORE and AFTER consumer hook is attached
  const singlePushScript = inlineRscMod.formatRscPushScript("P", '0:"SINGLE_COPY_CHUNK"\n');
  assert.equal(
    (singlePushScript.match(/SINGLE_COPY_CHUNK/g) || []).length,
    1,
    "formatRscPushScript must contain payload strictly once"
  );
  const scriptBody = singlePushScript.replace(/^<script>/, "").replace(/<\/script>$/, "");
  const fakeSelfBefore = {};
  new Function("self", scriptBody)(fakeSelfBefore);
  assert.deepEqual(
    fakeSelfBefore.__DINOU_RSC_P__,
    ['0:"SINGLE_COPY_CHUNK"\n'],
    "Before consumer attaches, chunk must be queued into self.__DINOU_RSC_P__"
  );
  const streamedChunks = [];
  const fakeSelfAfter = {
    __DINOU_RSC_P__: [],
    __DINOU_RSC_P_PUSH__(c) {
      streamedChunks.push(c);
    },
  };
  new Function("self", scriptBody)(fakeSelfAfter);
  assert.deepEqual(
    streamedChunks,
    ['0:"SINGLE_COPY_CHUNK"\n'],
    "After consumer attaches, chunk must go straight to __DINOU_RSC_P_PUSH__"
  );
  assert.deepEqual(
    fakeSelfAfter.__DINOU_RSC_P__,
    [],
    "After consumer attaches, chunk must NOT also be duplicated into __DINOU_RSC_P__ array"
  );

  // Verify stripInlineRscFromHtmlString removes BOTH new IIFE format and legacy 10.0.14 push format
  const legacyHtml =
    '<!DOCTYPE html><html><body><script>window.__DINOU_INLINE_RSC__=true;window.__DINOU_RSC_P__=[];</script>' +
    '<script>(self.__DINOU_RSC_P__=self.__DINOU_RSC_P__||[]).push("LEGACY_CHUNK");if(self.__DINOU_RSC_P_PUSH__)self.__DINOU_RSC_P_PUSH__("LEGACY_CHUNK");</script>' +
    '<script>self.__DINOU_RSC_P_DONE__=true;if(self.__DINOU_RSC_P_CLOSE__)self.__DINOU_RSC_P_CLOSE__();</script>' +
    '<main>Keep</main></body></html>';
  const strippedLegacy = inlineRscMod.stripInlineRscFromHtmlString(legacyHtml);
  assert.equal(strippedLegacy, "<!DOCTYPE html><html><body><main>Keep</main></body></html>");
  assert.ok(
    !injected.includes("</script><!--"),
    "Raw </script><!-- must be escaped inside inline RSC script"
  );
  assert.ok(
    injected.indexOf("window.__DINOU_INLINE_RSC__=true") <
      injected.indexOf('src="/main-ABC123.js"'),
    "Inline RSC scripts must precede <script src=\"/main...\">"
  );

  // Double-injection guard (default: returns unchanged)
  const twice = inlineRscMod.injectInlineRscIntoHtmlString(
    injected,
    '0:"NEW_L"\n',
    '0:"NEW_P"\n',
    true
  );
  assert.equal(twice, injected, "Default double-injection must be a no-op");

  // replaceExisting: strips stale block and injects fresh RSC
  const replaced = inlineRscMod.injectInlineRscIntoHtmlString(
    injected,
    '0:"FRESH_L"\n',
    '0:"FRESH_P"\n',
    true,
    { pageCacheMode: "static", layoutCacheMode: "static", pageRevalidate: null, layoutRevalidate: null },
    { replaceExisting: true }
  );
  assert.ok(replaced.includes("FRESH_L") && replaced.includes("FRESH_P"));
  assert.ok(!replaced.includes("LAYOUT_PAYLOAD"));
  assert.equal(
    (replaced.match(/window\.__DINOU_INLINE_RSC__=true/g) || []).length,
    1,
    "replaceExisting must emit exactly one __DINOU_INLINE_RSC__ header"
  );

  // no_layout (hasLayout = false): emits ONLY P, never L push/done
  const noLayout = inlineRscMod.injectInlineRscIntoHtmlString(
    baseHtml,
    "",
    '0:"ONLY_PAGE"\n',
    false,
    { pageCacheMode: "static", layoutCacheMode: "static", pageRevalidate: null, layoutRevalidate: null }
  );
  assert.ok(noLayout.includes("ONLY_PAGE"));
  assert.ok(noLayout.includes("__DINOU_RSC_P_DONE__=true"));
  assert.ok(!noLayout.includes("__DINOU_RSC_L_DONE__=true"));
});

// =========================================================================
// 2. Change 2 Unit Tests — dinou/core/import-map.js & 5-file deduplication
// =========================================================================
test("2. [Change 2] core/import-map.js: prunes resolved chunk URLs to 0 bytes, deduplicates bare entries & unifies 5 targets", () => {
  // Resolved /chunk-HASH.js entries -> 0 bytes ("")
  const emptyForResolved = importMapMod.buildImportMapHtml({
    isWebpackBuild: false,
    parsedClientManifest: {
      "file:///app/src/counter.tsx": { id: "/counter-ABC123.js", chunks: "default", name: "default" },
      "file:///app/src/counter.tsx#default": { id: "/counter-ABC123.js", chunks: "default", name: "default" },
      "file:///app/dinou/core/link.jsx#Link": { id: "/dinouLink-XYZ999.js", chunks: "Link", name: "Link" },
    },
  });
  assert.equal(emptyForResolved, "", "All resolved /chunk.js IDs must emit empty importmap");

  // Webpack always emits ""
  assert.equal(
    importMapMod.buildImportMapHtml({
      isWebpackBuild: true,
      extraImports: { "bare-pkg": "/bare-pkg.js" },
    }),
    ""
  );

  // Genuine bare specifier emits at most 1 canonical entry (no 7.5x speculative aliases)
  const bareHtml = importMapMod.buildImportMapHtml({
    isWebpackBuild: false,
    parsedClientManifest: {
      "file:///app/src/foo.tsx#Foo": { id: "bare-widget", url: "/bare-widget-123.js" },
      "file:///app/src/foo.tsx#Bar": { id: "bare-widget", url: "/bare-widget-123.js" },
    },
  });
  assert.ok(bareHtml.startsWith('<script type="importmap">'));
  const parsed = JSON.parse(
    bareHtml.replace(/^<script type="importmap">/, "").replace(/<\/script>$/, "")
  );
  assert.deepEqual(parsed, { imports: { "bare-widget": "/bare-widget-123.js" } });

  // Verify all 5 build/dev entrypoints use core/import-map.js (zero duplicated inline loops)
  for (const rel of [
    "node/dev.js",
    "node/bundle-dual-engine.js",
    "bun/build.js",
    "cloudflare/build.js",
    "deno/build.js",
  ]) {
    const src = fs.readFileSync(path.join(DINOU_ROOT, rel), "utf8");
    assert.ok(
      src.includes("buildImportMapHtml") && src.includes("core/import-map.js"),
      `Expected ${rel} to import buildImportMapHtml from core/import-map.js`
    );
    assert.ok(
      !src.includes('imports["dinou/core/link.jsx"]'),
      `${rel} must not contain legacy duplicated importmap alias block`
    );
  }
});

// =========================================================================
// 3. Change 3 Unit Tests — syncGeneratedLayoutsModule change detection
// =========================================================================
test("3. [Change 3] syncGeneratedLayoutsModule writes only on structural layout/page changes (zero HMR churn)", () => {
  const tmpApp = createFixtureDir("tmp-v1014-layouts-");
  try {
    fs.mkdirSync(path.join(tmpApp, "src", "docs"), { recursive: true });
    fs.writeFileSync(path.join(tmpApp, "src", "layout.tsx"), "export default ({children}) => children;");
    fs.writeFileSync(path.join(tmpApp, "src", "page.tsx"), "export default () => null;");
    fs.writeFileSync(path.join(tmpApp, "src", "docs", "page.tsx"), "export default () => null;");

    const first = discoverLayoutsMod.syncGeneratedLayoutsModule(tmpApp);
    assert.equal(first.changed, true);
    assert.ok(fs.existsSync(first.filePath));
    assert.ok(first.filePath.replace(/\\/g, "/").endsWith(".dinou/routes/dinou-layouts.js"));

    // Editing page.tsx content does NOT change serialized DINOU_LAYOUTS
    fs.writeFileSync(path.join(tmpApp, "src", "page.tsx"), "export default () => 'edited';");
    const mtimeBefore = fs.statSync(first.filePath).mtimeMs;
    const second = discoverLayoutsMod.syncGeneratedLayoutsModule(tmpApp);
    assert.equal(second.changed, false, "Unchanged layout structure must NOT rewrite dinou-layouts.js");
    assert.equal(fs.statSync(first.filePath).mtimeMs, mtimeBefore);

    // Adding a nested layout.tsx triggers changed: true
    fs.writeFileSync(path.join(tmpApp, "src", "docs", "layout.tsx"), "export default ({children}) => children;");
    const third = discoverLayoutsMod.syncGeneratedLayoutsModule(tmpApp);
    assert.equal(third.changed, true);
    assert.ok(third.layouts.includes("docs"));

    // Adding no_layout triggers changed: true
    fs.mkdirSync(path.join(tmpApp, "src", "bare"), { recursive: true });
    fs.writeFileSync(path.join(tmpApp, "src", "bare", "no_layout"), "");
    fs.writeFileSync(path.join(tmpApp, "src", "bare", "page.tsx"), "export default () => null;");
    const fourth = discoverLayoutsMod.syncGeneratedLayoutsModule(tmpApp);
    assert.equal(fourth.changed, true);
    assert.ok(fourth.layouts.includes("!bare"));
  } finally {
    removeDirSafe(tmpApp);
  }
});

// =========================================================================
// 4. Change 4 Unit Tests — DINOU_RAW_BODY fast-path, compression, CSP & storage invalidation
// =========================================================================
test("4. [Change 4] sendWebResponseToNode fast-path skips getReader(), respects HEAD/compression/CSP, and storage evicts rawBuffer", async () => {
  const { DINOU_RAW_BODY, sendWebResponseToNode } = httpAdapterMod;
  const { MemoryStorage, FileSystemStorage, DINOU_RAW_BUFFER } = storageMod;

  // 4A. Fast-path writes raw Buffer directly with exact Content-Length & never touches getReader()
  const payload = "<!DOCTYPE html><html><body>Hola — 🚀</body></html>";
  const payloadBuf = Buffer.from(payload, "utf8");
  const fakeResObj = {
    status: 200,
    statusText: "OK",
    headers: new Headers({
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(payloadBuf.byteLength),
    }),
    [DINOU_RAW_BODY]: payloadBuf,
    get body() {
      throw new Error("Fast-path MUST NOT access webResponse.body / getReader()!");
    },
  };
  const sentHeaders = new Map();
  let endedWith = null;
  const mockNodeRes = {
    statusCode: 0,
    statusMessage: "",
    destroyed: false,
    writableEnded: false,
    req: { method: "GET", complete: true, headers: {} },
    setHeader(k, v) {
      sentHeaders.set(k.toLowerCase(), v);
    },
    getHeader(k) {
      return sentHeaders.get(k.toLowerCase());
    },
    end(buf) {
      this.writableEnded = true;
      endedWith = buf;
    },
  };
  await sendWebResponseToNode(fakeResObj, mockNodeRes);
  assert.equal(mockNodeRes.statusCode, 200);
  assert.equal(sentHeaders.get("content-length"), String(payloadBuf.byteLength));
  assert.ok(Buffer.isBuffer(endedWith) && endedWith.equals(payloadBuf));

  // 4B. HEAD skips body strictly (0 bytes) while keeping Content-Length
  const headHeaders = new Map();
  let headEndedWith = "NOT_CALLED";
  const mockHeadRes = {
    statusCode: 0,
    destroyed: false,
    writableEnded: false,
    req: { method: "HEAD", complete: true, headers: {} },
    setHeader(k, v) {
      headHeaders.set(k.toLowerCase(), v);
    },
    getHeader(k) {
      return headHeaders.get(k.toLowerCase());
    },
    end(buf) {
      this.writableEnded = true;
      headEndedWith = buf;
    },
  };
  await sendWebResponseToNode(fakeResObj, mockHeadRes);
  assert.equal(headEndedWith, undefined, "HEAD must call res.end() with 0 body bytes");
  assert.equal(headHeaders.get("content-length"), String(payloadBuf.byteLength));

  // 4C. Compression middleware active (Content-Encoding: gzip) MUST NOT emit uncompressed Content-Length
  const compHeaders = new Map([["content-encoding", "gzip"]]);
  let compEndedWith = null;
  const mockCompRes = {
    statusCode: 0,
    destroyed: false,
    writableEnded: false,
    req: { method: "GET", complete: true, headers: {} },
    setHeader(k, v) {
      compHeaders.set(k.toLowerCase(), v);
    },
    getHeader(k) {
      return compHeaders.get(k.toLowerCase());
    },
    end(buf) {
      this.writableEnded = true;
      compEndedWith = buf;
    },
  };
  await sendWebResponseToNode(fakeResObj, mockCompRes);
  assert.equal(compHeaders.get("content-length"), undefined, "Must NOT emit Content-Length when compression middleware is active");
  assert.ok(Buffer.isBuffer(compEndedWith) && compEndedWith.equals(payloadBuf));

  // 4D. applyCspNonceToHtmlResponse stamps all <script> tags, drops Content-Length & drops DINOU_RAW_BODY
  const htmlWithInlineRsc = inlineRscMod.injectInlineRscIntoHtmlString(
    '<!DOCTYPE html><html><head></head><body>Hi<script type="module" src="/main-X.js"></script></body></html>',
    '0:"L"\n',
    '0:"P"\n',
    true
  );
  const rawHtmlBuf = Buffer.from(htmlWithInlineRsc, "utf8");
  const origWebRes = new Response(rawHtmlBuf, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(rawHtmlBuf.byteLength),
    },
  });
  origWebRes[DINOU_RAW_BODY] = rawHtmlBuf;
  const stampedRes = cspNonceMod.applyCspNonceToHtmlResponse(origWebRes, "NONCE_V1014");
  assert.equal(stampedRes[DINOU_RAW_BODY], undefined, "CSP-stamped Response must not keep stale DINOU_RAW_BODY");
  assert.equal(stampedRes.headers.get("content-length"), null, "CSP-stamped Response must clear stale Content-Length");
  const stampedText = await stampedRes.text();
  const scriptOpenTags = stampedText.match(/<script\b[^>]*>/gi) || [];
  assert.ok(scriptOpenTags.length >= 6, `Expected >=6 <script> tags, got ${scriptOpenTags.length}`);
  for (const tag of scriptOpenTags) {
    assert.ok(tag.includes('nonce="NONCE_V1014"'), `Missing nonce on tag: ${tag}`);
  }

  // 4E. MemoryStorage & FileSystemStorage rawBuffer invalidation on set() / delete()
  const mem = new MemoryStorage();
  await mem.set("index.html", "<h1>V1</h1>", { status: 200 });
  const m1 = await mem.get("index.html");
  assert.equal(m1[DINOU_RAW_BUFFER].toString("utf8"), "<h1>V1</h1>");
  assert.deepEqual(Object.keys(m1), ["content", "metadata"], "DINOU_RAW_BUFFER must remain non-enumerable");
  await mem.set("index.html", "<h1>V2-UPDATED</h1>", { status: 200 });
  const m2 = await mem.get("index.html");
  assert.equal(m2[DINOU_RAW_BUFFER].toString("utf8"), "<h1>V2-UPDATED</h1>");
  await mem.delete("index.html");
  assert.equal(await mem.get("index.html"), null);

  const tmpFsDir = createFixtureDir("tmp-v1014-fsbuf-");
  try {
    const fsStore = new FileSystemStorage(tmpFsDir);
    await fsStore.set("index.html", "<h1>FS1</h1>", { status: 200 });
    const f1 = await fsStore.get("index.html");
    assert.equal(f1[DINOU_RAW_BUFFER].toString("utf8"), "<h1>FS1</h1>");
    await fsStore.set("index.html", "<h1>FS2</h1>", { status: 200 });
    const f2 = await fsStore.get("index.html");
    assert.equal(f2[DINOU_RAW_BUFFER].toString("utf8"), "<h1>FS2</h1>");
    await fsStore.delete("index.html");
    assert.equal(await fsStore.get("index.html"), null);
  } finally {
    removeDirSafe(tmpFsDir);
  }
});

// =========================================================================
// 5. Real Tri-Bundler Build + Runtime HTTP Integration (All 4 Changes!)
//    Verifies SSG, ISR (revalidate=1), no_layout, PPR, revalidatePage,
//    revalidateLayout (lazy HTML recomposition), Content-Length (no chunked),
//    HEAD, compression middleware, and CSP nonce across esbuild, rollup, webpack!
// =========================================================================
test("5. [Tri-Bundler Prod] esbuild, rollup & webpack: inline RSC SSG/ISR/reval/recompose, 0 importmap, 0 inline layouts, Content-Length + HEAD + gzip + CSP", async () => {
  const tmpApp = createFixtureDir("tmp-v1014-tri-prod-");
  try {
    fs.mkdirSync(path.join(tmpApp, "src", "isr-page"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src", "bare-page"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src", "ppr-page"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src", "reval-sec"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src", "api-reval"), { recursive: true });
    writeDinouShim(tmpApp);

    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "v1014-tri-prod", private: true, type: "module" }, null, 2)
    );
    fs.writeFileSync(
      path.join(tmpApp, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            jsx: "react-jsx",
          },
        },
        null,
        2
      )
    );

    // Plugin adding optional compression middleware (when header x-enable-gzip=1)
    // and optional strict CSP nonce (when header x-enable-csp=1)
    fs.writeFileSync(
      path.join(tmpApp, "dinou.config.mjs"),
      `import zlib from "node:zlib";

export default {
  plugins: [
    {
      name: "v1014-test-plugin",
      onRequest(request, context) {
        if (request.headers.get("x-enable-csp") === "1") {
          const nonce = "V1014NONCE";
          context.res.setHeader(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'nonce-" + nonce + "' 'strict-dynamic';"
          );
        }
      },
      configureServer({ use }) {
        use((req, res, next) => {
          if (req.headers["x-enable-gzip"] !== "1") return next();
          const enc = zlib.createGzip();
          res.setHeader("Content-Encoding", "gzip");
          res.setHeader("Vary", "Accept-Encoding");
          res.removeHeader("Content-Length");
          const origWrite = res.write.bind(res);
          const origEnd = res.end.bind(res);
          enc.on("data", (c) => origWrite(c));
          enc.on("end", () => origEnd());
          res.write = (c, e, cb) => {
            if (!res.headersSent) res.removeHeader("Content-Length");
            return enc.write(c, e, cb);
          };
          res.end = (c, e, cb) => {
            if (!res.headersSent) res.removeHeader("Content-Length");
            if (c !== undefined && c !== null && typeof c !== "function") {
              enc.write(c, e);
            }
            enc.end(typeof c === "function" ? c : cb);
            return res;
          };
          next();
        });
      },
    },
  ],
};
`
    );

    // State file for deterministic page/layout revalidation assertions
    const stateFile = path.join(tmpApp, "state.json");
    fs.writeFileSync(stateFile, JSON.stringify({ pageGen: 1, layoutGen: 1 }));

    fs.writeFileSync(
      path.join(tmpApp, "src", "counter.tsx"),
      `"use client";
import { useState } from "react";
export function Counter() {
  const [n, setN] = useState(0);
  return <button data-testid="btn" onClick={() => setN((v) => v + 1)}>Count:{n}</button>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src", "layout.tsx"),
      `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="UTF-8" />
        <title>Dinou 10.0.14 Test</title>
      </head>
      <body>{children}</body>
    </html>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src", "page.tsx"),
      `import { Counter } from "./counter";
export default function HomePage() {
  return <main><h1>HOME_SSG_10_0_14</h1><Counter /></main>;
}
`
    );

    // ISR route (revalidate = 1)
    fs.writeFileSync(
      path.join(tmpApp, "src", "isr-page", "page_functions.ts"),
      `export const revalidate = 1;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src", "isr-page", "page.tsx"),
      `export default function IsrPage() { return <main>ISR_PAGE_CONTENT</main>; }\n`
    );

    // no_layout route
    fs.writeFileSync(path.join(tmpApp, "src", "bare-page", "no_layout"), "");
    fs.writeFileSync(
      path.join(tmpApp, "src", "bare-page", "page.tsx"),
      `export default function BarePage() {
  return <html lang="en"><head><title>Bare</title></head><body><main>BARE_NO_LAYOUT_OK</main></body></html>;
}
`
    );

    // PPR route
    fs.writeFileSync(
      path.join(tmpApp, "src", "ppr-page", "page_functions.ts"),
      `export const ppr = true;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src", "ppr-page", "page.tsx"),
      `import { Suspense } from "react";
import { getContext } from "dinou";
async function DynamicHole() {
  const ctx = getContext();
  return <div data-testid="hole">HOLE:{ctx?.req?.query?.tag || "none"}</div>;
}
export default function PprPage() {
  return (
    <main>
      <h1>PPR_SHELL_STATIC</h1>
      <Suspense fallback={<div>LOADING_HOLE</div>}>
        <DynamicHole />
      </Suspense>
    </main>
  );
}
`
    );

    // Revalidation + Lazy Layout Recomposition section
    const stateFileLiteral = JSON.stringify(stateFile);
    fs.writeFileSync(
      path.join(tmpApp, "src", "reval-sec", "layout_functions.ts"),
      `export const revalidate = 60;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src", "reval-sec", "layout.tsx"),
      `import fs from "node:fs";
import type { ReactNode } from "react";
export default function RevalLayout({ children }: { children: ReactNode }) {
  const st = JSON.parse(fs.readFileSync(${stateFileLiteral}, "utf8"));
  return (
    <section data-layout-gen={st.layoutGen}>
      <header>LAYOUT_GEN_{st.layoutGen}</header>
      {children}
    </section>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src", "reval-sec", "page_functions.ts"),
      `export const revalidate = 30;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src", "reval-sec", "page.tsx"),
      `import fs from "node:fs";
export default function RevalPage() {
  const st = JSON.parse(fs.readFileSync(${stateFileLiteral}, "utf8"));
  return <article>PAGE_GEN_{st.pageGen}</article>;
}
`
    );

    // Dynamic API route that triggers revalidatePage / revalidateLayout on demand
    fs.writeFileSync(
      path.join(tmpApp, "src", "api-reval", "page_functions.ts"),
      `export const revalidate = 0;\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src", "api-reval", "page.tsx"),
      `import fs from "node:fs";
import { getContext } from "dinou";
import { revalidatePage, revalidateLayout } from "dinou/server";
export default async function ApiRevalPage() {
  const ctx = getContext();
  const mode = ctx?.req?.query?.mode;
  const st = JSON.parse(fs.readFileSync(${stateFileLiteral}, "utf8"));
  if (mode === "page") {
    st.pageGen += 1;
    fs.writeFileSync(${stateFileLiteral}, JSON.stringify(st));
    await revalidatePage("/reval-sec");
  } else if (mode === "layout") {
    st.layoutGen += 1;
    fs.writeFileSync(${stateFileLiteral}, JSON.stringify(st));
    await revalidateLayout("/reval-sec");
  }
  return <main>REVAL_DONE:{mode}:P{st.pageGen}:L{st.layoutGen}</main>;
}
`
    );

    const nodePath = getNodePathEnv(tmpApp);
    const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
    fs.mkdirSync(swcCacheDir, { recursive: true });

    for (const bundler of ["esbuild", "rollup", "webpack"]) {
      fs.writeFileSync(stateFile, JSON.stringify({ pageGen: 1, layoutGen: 1 }));
      const buildRes = spawnSync(
        process.execPath,
        [CLI_PATH, `build:node:${bundler}`],
        {
          cwd: tmpApp,
          encoding: "utf8",
          env: {
            ...process.env,
            NODE_ENV: "production",
            NODE_PATH: nodePath,
            SWC_NATIVE_BINDING_CACHE: swcCacheDir,
          },
          timeout: 180_000,
        }
      );
      assert.equal(
        buildRes.status,
        0,
        `[${bundler}] build failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
      );

      // Verify persisted dist2/index.html (Change 1, 2, 3)
      const homeDiskHtml = fs.readFileSync(
        path.join(tmpApp, ".dinou", "dist2", "index.html"),
        "utf8"
      );
      assert.ok(
        homeDiskHtml.includes("window.__DINOU_INLINE_RSC__=true;"),
        `[${bundler}] persisted dist2/index.html must contain inline RSC`
      );
      assert.ok(
        homeDiskHtml.includes("__DINOU_RSC_L_DONE__=true") &&
          homeDiskHtml.includes("__DINOU_RSC_P_DONE__=true"),
        `[${bundler}] persisted dist2/index.html must include both L and P inline RSC streams`
      );
      assert.ok(
        !homeDiskHtml.includes('<script type="importmap">'),
        `[${bundler}] persisted dist2/index.html must omit redundant importmap`
      );
      assert.ok(
        !homeDiskHtml.includes("window.__DINOU_LAYOUTS__"),
        `[${bundler}] persisted dist2/index.html must NOT inline window.__DINOU_LAYOUTS__`
      );

      // Verify ISR page persists pageRevalidate=1 in inline RSC cacheMeta
      const isrDiskHtml = fs.readFileSync(
        path.join(tmpApp, ".dinou", "dist2", "isr-page", "index.html"),
        "utf8"
      );
      assert.ok(
        isrDiskHtml.includes("window.__DINOU_PAGE_REVALIDATE__=1;"),
        `[${bundler}] ISR dist2/isr-page/index.html must embed pageRevalidate=1`
      );

      // Verify no_layout page persists ONLY P (never L)
      const bareDiskHtml = fs.readFileSync(
        path.join(tmpApp, ".dinou", "dist2", "bare-page", "index.html"),
        "utf8"
      );
      assert.ok(
        bareDiskHtml.includes("window.__DINOU_INLINE_RSC__=true;") &&
          bareDiskHtml.includes("__DINOU_RSC_P_DONE__=true") &&
          !bareDiskHtml.includes("__DINOU_RSC_L_DONE__=true"),
        `[${bundler}] no_layout dist2/bare-page/index.html must embed only P (no L)`
      );

      // Verify PPR shell.html does NOT persist inline RSC
      const pprShellHtml = fs.readFileSync(
        path.join(tmpApp, ".dinou", "dist2", "ppr-page", "shell.html"),
        "utf8"
      );
      assert.ok(
        !pprShellHtml.includes("window.__DINOU_INLINE_RSC__"),
        `[${bundler}] PPR shell.html MUST NOT persist inline RSC`
      );
      assert.ok(
        !pprShellHtml.includes("window.__DINOU_LAYOUTS__"),
        `[${bundler}] PPR shell.html MUST NOT inline window.__DINOU_LAYOUTS__`
      );

      // Verify client bundle contains bundled DINOU_LAYOUTS (Change 3)
      const manifestCandidates = [
        path.join(tmpApp, ".dinou", "dist1", "manifest.json"),
        path.join(tmpApp, ".dinou", "dist3", "manifest.json"),
      ];
      const manifestPath = manifestCandidates.find((p) => fs.existsSync(p));
      assert.ok(manifestPath, `[${bundler}] expected manifest.json in dist1 or dist3`);
      const assetManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const mainFile = String(assetManifest["main.js"] || "").replace(/^\/+/, "");
      const mainCode = fs.readFileSync(
        path.join(tmpApp, ".dinou", "dist3", mainFile),
        "utf8"
      );
      assert.ok(
        mainCode.includes("reval-sec") && mainCode.includes("!bare-page"),
        `[${bundler}] main bundle (${mainFile}) must include generated DINOU_LAYOUTS entries`
      );

      // Boot production server & verify HTTP protocol + revalidation + lazy re-composition
      const port = await getFreePort();
      const logs = [];
      const srv = spawn(
        process.execPath,
        [path.join(tmpApp, ".dinou", "node", "server.mjs")],
        {
          cwd: tmpApp,
          env: {
            ...process.env,
            NODE_ENV: "production",
            PORT: String(port),
            HOST: "127.0.0.1",
            NODE_PATH: nodePath,
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      srv.stdout.on("data", (d) => logs.push(d.toString("utf8")));
      srv.stderr.on("data", (d) => logs.push(d.toString("utf8")));
      const getLogs = () => logs.join("");

      try {
        // A. GET / -> Content-Length present, NO Transfer-Encoding: chunked, inline RSC present, 0 importmap, 0 layouts
        const homeRes = await waitForHttp200(port, "/", srv, getLogs, (r) =>
          r.body.includes("HOME_SSG_10_0_14")
        );
        assert.equal(
          Number(homeRes.headers["content-length"]),
          Buffer.byteLength(homeRes.body, "utf8"),
          `[${bundler}] GET / must emit exact Content-Length`
        );
        assert.equal(
          homeRes.headers["transfer-encoding"],
          undefined,
          `[${bundler}] GET / must NOT use Transfer-Encoding: chunked`
        );
        assert.ok(homeRes.body.includes("window.__DINOU_INLINE_RSC__=true;"));
        assert.ok(!homeRes.body.includes('<script type="importmap">'));
        assert.ok(!homeRes.body.includes("window.__DINOU_LAYOUTS__"));

        // B. HEAD / -> 200, exact Content-Length, strictly 0 body bytes
        const headRes = await httpRequest({ port, method: "HEAD", reqPath: "/" });
        assert.equal(headRes.status, 200);
        assert.equal(headRes.byteLength, 0, `[${bundler}] HEAD / must return 0 body bytes`);
        assert.equal(
          Number(headRes.headers["content-length"]),
          Buffer.byteLength(homeRes.body, "utf8"),
          `[${bundler}] HEAD / Content-Length must match GET /`
        );

        // C. Compression middleware on cached static HTML -> gzip body, NO mismatched Content-Length
        const gzRes = await httpRequest({
          port,
          reqPath: "/",
          headers: { "x-enable-gzip": "1", "accept-encoding": "gzip" },
        });
        assert.equal(gzRes.status, 200);
        assert.equal(gzRes.headers["content-encoding"], "gzip");
        assert.equal(
          gzRes.headers["content-length"],
          undefined,
          `[${bundler}] Compressed cached HTML must NOT emit uncompressed Content-Length`
        );
        const unzipped = zlib.gunzipSync(gzRes.rawBuf).toString("utf8");
        assert.ok(unzipped.includes("HOME_SSG_10_0_14"));

        // D. Per-request CSP nonce on cached SSG HTML -> 100% <script> tags stamped, no stale Content-Length
        const cspRes = await httpRequest({
          port,
          reqPath: "/",
          headers: { "x-enable-csp": "1" },
        });
        assert.equal(cspRes.status, 200);
        assert.equal(cspRes.headers["content-length"], undefined);
        const cspScripts = cspRes.body.match(/<script\b[^>]*>/gi) || [];
        assert.ok(cspScripts.length >= 5);
        for (const tag of cspScripts) {
          assert.ok(
            tag.includes('nonce="V1014NONCE"'),
            `[${bundler}] CSP nonce missing on script tag: ${tag}`
          );
        }

        // E. PPR runtime resume -> streams dynamic hole & inline RSC dynamically, 0 inline layouts
        const pprRes = await httpRequest({ port, reqPath: "/ppr-page?tag=live1014" });
        assert.equal(pprRes.status, 200);
        assert.ok(pprRes.body.includes("PPR_SHELL_STATIC"));
        assert.ok(pprRes.body.includes("HOLE:<!-- -->live1014") || pprRes.body.includes("HOLE:live1014"));
        assert.ok(pprRes.body.includes("window.__DINOU_INLINE_RSC__=true;"));
        assert.ok(!pprRes.body.includes("window.__DINOU_LAYOUTS__"));

        // F. Explicit revalidatePage("/reval-sec") -> persists updated inline RSC + accurate page/layout TTL
        const rInit = await httpRequest({ port, reqPath: "/reval-sec" });
        assert.ok(rInit.body.includes("LAYOUT_GEN_<!-- -->1") || rInit.body.includes("LAYOUT_GEN_1"));
        assert.ok(rInit.body.includes("PAGE_GEN_<!-- -->1") || rInit.body.includes("PAGE_GEN_1"));
        assert.ok(rInit.body.includes("window.__DINOU_PAGE_REVALIDATE__=30;"));
        assert.ok(rInit.body.includes("window.__DINOU_LAYOUT_REVALIDATE__=60;"));

        const trigPage = await httpRequest({ port, reqPath: "/api-reval?mode=page" });
        assert.equal(trigPage.status, 200);
        assert.ok(trigPage.body.includes("REVAL_DONE"));

        const rAfterPage = await httpRequest({ port, reqPath: "/reval-sec" });
        assert.equal(rAfterPage.status, 200);
        assert.equal(
          Number(rAfterPage.headers["content-length"]),
          Buffer.byteLength(rAfterPage.body, "utf8")
        );
        assert.ok(
          rAfterPage.body.includes("PAGE_GEN_<!-- -->2") || rAfterPage.body.includes("PAGE_GEN_2"),
          `[${bundler}] revalidatePage must update HTML`
        );
        assert.ok(
          rAfterPage.body.includes("window.__DINOU_INLINE_RSC__=true;") &&
            rAfterPage.body.includes("window.__DINOU_PAGE_REVALIDATE__=30;") &&
            rAfterPage.body.includes("window.__DINOU_LAYOUT_REVALIDATE__=60;"),
          `[${bundler}] revalidatePage must persist inline RSC & cache TTLs`
        );
        assert.ok(
          rAfterPage.body.includes('"PAGE_GEN_",2') || rAfterPage.body.includes('\\"PAGE_GEN_\\",2'),
          `[${bundler}] revalidatePage inline RSC payload must contain updated PAGE_GEN_2`
        );

        // G. revalidateLayout("/reval-sec") -> lazy HTML re-composition persists updated inline L + P RSC!
        const trigLayout = await httpRequest({ port, reqPath: "/api-reval?mode=layout" });
        assert.equal(trigLayout.status, 200);

        const rAfterLayout = await httpRequest({ port, reqPath: "/reval-sec" });
        assert.equal(rAfterLayout.status, 200);
        assert.ok(
          rAfterLayout.body.includes("LAYOUT_GEN_<!-- -->2") || rAfterLayout.body.includes("LAYOUT_GEN_2"),
          `[${bundler}] Lazy HTML re-composition after revalidateLayout must update HTML`
        );
        assert.ok(
          rAfterLayout.body.includes("window.__DINOU_INLINE_RSC__=true;") &&
            rAfterLayout.body.includes("__DINOU_RSC_L_DONE__=true") &&
            rAfterLayout.body.includes("__DINOU_RSC_P_DONE__=true"),
          `[${bundler}] Lazy HTML re-composition must persist inline L + P RSC`
        );
        assert.ok(
          rAfterLayout.body.includes('"LAYOUT_GEN_",2') || rAfterLayout.body.includes('\\"LAYOUT_GEN_\\",2'),
          `[${bundler}] Lazy HTML re-composition inline L payload must contain updated LAYOUT_GEN_2`
        );
        assert.ok(!rAfterLayout.body.includes("window.__DINOU_LAYOUTS__"));
      } finally {
        killProcessTree(srv);
      }
    }
  } finally {
    removeDirSafe(tmpApp);
  }
});

// =========================================================================
// 6. Live Dev Watcher Test across ALL 3 Bundlers (esbuild, rollup, webpack)
//    Verifies Change 2 (0 importmap in dev) & Change 3 (DINOU_LAYOUTS live-updated
//    in main.js when adding/removing layout.tsx without restarting dev!)
// =========================================================================
test("6. [Tri-Bundler Dev Watcher] Adding & removing layout.tsx live updates bundled DINOU_LAYOUTS in main.js across esbuild, rollup & webpack", async () => {
  for (const bundler of ["esbuild", "rollup", "webpack"]) {
    const tmpApp = createFixtureDir(`tmp-v1014-dev-${bundler}-`);
    let devProc = null;
    try {
      fs.mkdirSync(path.join(tmpApp, "src", "about"), { recursive: true });
      writeDinouShim(tmpApp);
      fs.writeFileSync(
        path.join(tmpApp, "package.json"),
        JSON.stringify({ name: `v1014-dev-${bundler}`, private: true, type: "module" }, null, 2)
      );
      fs.writeFileSync(
        path.join(tmpApp, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2022",
              module: "ESNext",
              moduleResolution: "bundler",
              jsx: "react-jsx",
            },
          },
          null,
          2
        )
      );
      fs.writeFileSync(
        path.join(tmpApp, "src", "layout.tsx"),
        `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><head><title>Dev 10.0.14</title></head><body>{children}</body></html>;
}
`
      );
      fs.writeFileSync(
        path.join(tmpApp, "src", "page.tsx"),
        `export default function HomePage() { return <main>DEV_HOME_OK</main>; }\n`
      );
      fs.writeFileSync(
        path.join(tmpApp, "src", "about", "page.tsx"),
        `export default function AboutPage() { return <main>DEV_ABOUT_OK</main>; }\n`
      );

      const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
      fs.mkdirSync(swcCacheDir, { recursive: true });
      const port = await getFreePort();
      let hmrPort = await getFreePort();
      while (hmrPort === port) hmrPort = await getFreePort();
      const logs = [];
      devProc = spawn(
        process.execPath,
        [CLI_PATH, `dev:${bundler}`],
        {
          cwd: tmpApp,
          detached: process.platform !== "win32",
          env: {
            ...process.env,
            PORT: String(port),
            HMR_PORT: String(hmrPort),
            NODE_PATH: getNodePathEnv(tmpApp),
            SWC_NATIVE_BINDING_CACHE: swcCacheDir,
          },
          stdio: ["ignore", "pipe", "pipe"],
        }
      );
      devProc.stdout.on("data", (d) => logs.push(d.toString("utf8")));
      devProc.stderr.on("data", (d) => logs.push(d.toString("utf8")));
      const getLogs = () => logs.join("");

      const initHtml = await waitForHttp200(
        port,
        "/",
        devProc,
        getLogs,
        (r) => r.body.includes("DEV_HOME_OK"),
        60000
      );
      assert.ok(
        !initHtml.body.includes("window.__DINOU_LAYOUTS__"),
        `[${bundler} dev] HTML must NOT inline window.__DINOU_LAYOUTS__`
      );
      assert.ok(
        !initHtml.body.includes('<script type="importmap">'),
        `[${bundler} dev] HTML must NOT emit redundant importmap`
      );

      const fetchMainJs = async () => {
        const res = await httpRequest({ port, reqPath: "/main.js" });
        assert.equal(res.status, 200, `[${bundler} dev] GET /main.js failed (${res.status})`);
        return res.body;
      };

      const mainBefore = await fetchMainJs();
      assert.ok(
        !mainBefore.includes("live-added-sec"),
        `[${bundler} dev] initial main.js should not yet contain live-added-sec`
      );

      // Dynamically add src/live-added-sec/layout.tsx + page.tsx WITHOUT restarting dev!
      const liveDir = path.join(tmpApp, "src", "live-added-sec");
      fs.mkdirSync(liveDir, { recursive: true });
      fs.writeFileSync(
        path.join(liveDir, "layout.tsx"),
        `import type { ReactNode } from "react";
export default function LiveLayout({ children }: { children: ReactNode }) {
  return <section className="live-sec">{children}</section>;
}
`
      );
      fs.writeFileSync(
        path.join(liveDir, "page.tsx"),
        `export default function LivePage() { return <main>LIVE_SEC_PAGE</main>; }\n`
      );

      const waitForMainCondition = async (pred, label, timeoutMs = 20000) => {
        const deadline = Date.now() + timeoutMs;
        let lastBody = "";
        while (Date.now() < deadline) {
          try {
            lastBody = await fetchMainJs();
            if (pred(lastBody)) return lastBody;
          } catch {}
          await new Promise((r) => setTimeout(r, 200));
        }
        throw new Error(
          `[${bundler} dev] Timed out waiting for /main.js condition (${label}).\n` +
            `Generated layouts file:\n${
              fs.existsSync(path.join(tmpApp, ".dinou/routes/dinou-layouts.js"))
                ? fs.readFileSync(path.join(tmpApp, ".dinou/routes/dinou-layouts.js"), "utf8")
                : "<missing>"
            }\nLogs:\n${getLogs()}`
        );
      };

      await waitForMainCondition(
        (code) => code.includes("live-added-sec"),
        "live-added-sec added to DINOU_LAYOUTS"
      );

      // Dynamically remove src/live-added-sec/layout.tsx WITHOUT restarting dev!
      fs.unlinkSync(path.join(liveDir, "layout.tsx"));

      await waitForMainCondition(
        (code) => !code.includes('"live-added-sec"') && !code.includes("'live-added-sec'"),
        "live-added-sec layout removed from DINOU_LAYOUTS"
      );
    } finally {
      killProcessTree(devProc);
      await new Promise((r) => setTimeout(r, 300));
      removeDirSafe(tmpApp);
    }
  }
});
