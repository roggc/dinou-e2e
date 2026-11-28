// tests/unit/cli-lifecycle.test.mjs
// Series Z — Phase 2 — Stage 4 — Check #Z9 (Part C):
// CLI Lifecycle Matrix: full eject <-> uneject round-trip (lockfile PM detection,
// rollback on install failure, --keep-dinou, custom script preservation) &
// export-static full topology served from a pure zero-Dinou static HTTP server.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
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

function walkFiles(dir, prefix = "") {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkFiles(path.join(dir, entry.name), rel));
    } else {
      out.push(rel);
    }
  }
  return out;
}

function httpGet(port, reqPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: "127.0.0.1", port, path: reqPath, method: "GET", headers: { connection: "close" } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") })
        );
      }
    );
    req.on("error", reject);
    req.end();
  });
}

test("1. [#Z9-C] Full eject <-> uneject lifecycle: lockfile PM matrix, custom scripts, rollback on failed install, --keep-dinou & clean restore", async () => {
  const {
    detectPackageManager,
    runEject,
    uneject,
  } = await import(pathToFileURL(path.join(DINOU_ROOT, "core/uneject.js")).href);

  // 1a. Lockfile PM detection across all 4 package managers
  const prevUa = process.env.npm_config_user_agent;
  delete process.env.npm_config_user_agent;
  const pmDirs = [];
  try {
    for (const [lockfile, expected] of [
      ["package-lock.json", "npm"],
      ["pnpm-lock.yaml", "pnpm"],
      ["yarn.lock", "yarn"],
      ["bun.lockb", "bun"],
      ["bun.lock", "bun"],
    ]) {
      const d = createTempDir("tmp-z9-pm-");
      pmDirs.push(d);
      fs.writeFileSync(path.join(d, lockfile), "# lock\n", "utf8");
      assert.equal(detectPackageManager(d), expected, `Expected ${expected} for ${lockfile}`);
    }
  } finally {
    if (prevUa !== undefined) process.env.npm_config_user_agent = prevUa;
    for (const d of pmDirs) removeDirSafe(d);
  }

  // 1b. Full round-trip: runEject -> local edit -> failed-install rollback -> --keep-dinou -> full uneject
  const tmpProj = createTempDir("tmp-z9-eject-");
  try {
    const pkgPath = path.join(tmpProj, "package.json");
    const originalPkg = {
      name: "z9-eject-lifecycle",
      version: "1.0.0",
      type: "module",
      scripts: {
        dev: "dinou dev",
        build: "dinou build",
        start: "dinou start",
        "export-static": "dinou export-static",
        eject: "dinou eject",
        test: "node --test",
        lint: "eslint src",
      },
      dependencies: {
        dinou: "^10.0.8",
        react: "^19.3.1",
      },
    };
    fs.writeFileSync(pkgPath, JSON.stringify(originalPkg, null, 2) + "\n", "utf8");

    const ej = runEject({
      projectRoot: tmpProj,
      sourceDinouDir: DINOU_ROOT,
      skipInstall: true,
    });
    assert.equal(ej.skipped, false);
    const ejectedDinou = path.join(tmpProj, "dinou");
    assert.ok(fs.existsSync(path.join(ejectedDinou, "cli.js")));

    // Custom edit inside ./dinou
    const customPatch = path.join(ejectedDinou, "LOCAL_CUSTOM_PATCH.txt");
    fs.writeFileSync(customPatch, "KEEP_ME_ON_ROLLBACK", "utf8");

    const ejectedPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    assert.equal(ejectedPkg.dependencies.dinou, "file:./dinou");
    assert.equal(ejectedPkg.scripts.build, "node dinou/cli.js build");
    assert.equal(ejectedPkg.scripts["export-static"], "node dinou/cli.js export-static");
    assert.equal(ejectedPkg.scripts.test, "node --test");
    assert.equal(ejectedPkg.scripts.lint, "eslint src");
    assert.equal(ejectedPkg.scripts.uneject, "node dinou/cli.js uneject");
    assert.equal("eject" in ejectedPkg.scripts, false);

    // Transactional rollback on install failure preserves package.json + ./dinou + custom patch
    const ejectedPkgRaw = fs.readFileSync(pkgPath, "utf8");
    const prevNpmCache = process.env.npm_config_cache;
    process.env.npm_config_cache = path.join(tmpProj, ".npm-cache-tmp");
    try {
      await assert.rejects(
        () =>
          uneject({
            projectRoot: tmpProj,
            spec: "file:./missing-tarball-z9.tgz",
            yes: true,
            skipInstall: false,
            throwOnError: true,
          }),
        /Package installation failed/
      );
    } finally {
      if (prevNpmCache === undefined) delete process.env.npm_config_cache;
      else process.env.npm_config_cache = prevNpmCache;
    }
    assert.equal(fs.readFileSync(pkgPath, "utf8"), ejectedPkgRaw);
    assert.equal(fs.readFileSync(customPatch, "utf8"), "KEEP_ME_ON_ROLLBACK");

    // --keep-dinou restores package.json while preserving ./dinou
    await uneject({
      projectRoot: tmpProj,
      spec: "^10.0.8",
      yes: true,
      skipInstall: true,
      keepDinouDir: true,
    });
    assert.ok(fs.existsSync(customPatch), "--keep-dinou must preserve ./dinou");
    const restoredAfterKeep = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    assert.deepEqual(restoredAfterKeep.scripts, originalPkg.scripts);
    assert.equal(restoredAfterKeep.dependencies.dinou, "^10.0.8");

    // Re-eject with force=false skips since ./dinou still exists, then clean uneject removes ./dinou
    const skippedRes = runEject({
      projectRoot: tmpProj,
      sourceDinouDir: DINOU_ROOT,
      skipInstall: true,
    });
    assert.equal(skippedRes.skipped, true);

    await uneject({
      projectRoot: tmpProj,
      spec: "^10.0.8",
      yes: true,
      skipInstall: true,
    });
    assert.equal(fs.existsSync(ejectedDinou), false, "Clean uneject must delete ./dinou");
    const finalPkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    assert.deepEqual(finalPkg.scripts, originalPkg.scripts);
  } finally {
    removeDirSafe(tmpProj);
  }
});

test("2. [#Z9-C] export-static full topology (dynamic Unicode [id], catch-all [...slug], nested layout, <DinouCacheSlot>, 404.html & public assets) resolves cleanly from pure static HTTP server", async () => {
  const tmpApp = createTempDir("tmp-z9-export-");
  let staticServer = null;
  try {
    fs.mkdirSync(path.join(tmpApp, "src/items/[id]"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/docs/[...slug]"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "public/.well-known"), { recursive: true });
    writeDinouShim(tmpApp);

    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "z9-export-static-app", type: "module" }, null, 2)
    );
    fs.writeFileSync(path.join(tmpApp, "dinou.config.mjs"), `export default { plugins: [] };\n`);
    fs.writeFileSync(path.join(tmpApp, "public/robots.txt"), "User-agent: *\nAllow: /\n", "utf8");
    fs.writeFileSync(path.join(tmpApp, "public/.nojekyll"), "", "utf8");
    fs.writeFileSync(path.join(tmpApp, "public/.well-known/security.txt"), "Contact: security@example.com\n", "utf8");
    fs.writeFileSync(path.join(tmpApp, "public/secret.env"), "PRIVATE_CANARY=NEVER_EXPORT_ME\n", "utf8");

    fs.writeFileSync(
      path.join(tmpApp, "src/layout.tsx"),
      `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><title>Z9 Static Export</title></head>
      <body data-z9-root-layout="1">{children}</body>
    </html>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `export default function HomePage() {
  return <main data-z9-home="1">Z9_EXPORT_HOME_OK</main>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/not_found.tsx"),
      `export default function NotFoundPage() {
  return <main data-z9-404="1">Z9_CUSTOM_404_STATIC_OK</main>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/items/[id]/page.tsx"),
      `export default function ItemPage({ params }: { params: { id: string } }) {
  return <main data-z9-item={params.id}>{\`Z9_ITEM:\${params.id}\`}</main>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/items/[id]/page_functions.ts"),
      `export function getStaticPaths() {
  return ["alpha", "café", "日本語"];
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/docs/layout.tsx"),
      `import type { ReactNode } from "react";
import { DinouCacheSlot } from "dinou/server";

export default function DocsLayout({ children }: { children: ReactNode }) {
  return (
    <div data-z9-docs-layout="1">
      <aside>
        <DinouCacheSlot id="z9-docs-nav" revalidate={3600}>
          {async () => <span>Z9_DOCS_SLOT_BAKED</span>}
        </DinouCacheSlot>
      </aside>
      {children}
    </div>
  );
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/docs/[...slug]/page.tsx"),
      `export default function DocsCatchAllPage({ params }: { params: { slug: string[] } }) {
  const joined = Array.isArray(params.slug) ? params.slug.join("/") : String(params.slug || "");
  return <article data-z9-doc={joined}>{\`Z9_DOC:\${joined}\`}</article>;
}
`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/docs/[...slug]/page_functions.ts"),
      `export function getStaticPaths() {
  return [
    ["guide", "intro"],
    ["api", "v2", "cache"],
  ];
}
`
    );

    const expRes = spawnSync(process.execPath, [CLI_PATH, "export-static:esbuild"], {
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
      expRes.status,
      0,
      `export-static:esbuild failed:\nSTDOUT:\n${expRes.stdout}\nSTDERR:\n${expRes.stderr}`
    );

    const outDir = path.join(tmpApp, "out");
    const exportedFiles = walkFiles(outDir);

    // Must NOT leak internal artifacts or .env files
    assert.equal(exportedFiles.some((f) => /(?:^|\/)secret\.env$/i.test(f)), false, "secret.env leaked into out/");
    assert.equal(exportedFiles.some((f) => f.endsWith("metadata.json")), false, "metadata.json leaked into out/");
    assert.equal(exportedFiles.some((f) => f.startsWith("slots/")), false, "slots/ leaked into out/");
    assert.equal(exportedFiles.some((f) => f.includes("shell.")), false, "shell.* leaked into out/");
    assert.equal(exportedFiles.some((f) => f.endsWith("status-manifest.json")), false, "status-manifest.json leaked into out/");

    // Public dotfiles & static files MUST be present
    assert.ok(fs.existsSync(path.join(outDir, "robots.txt")));
    assert.ok(fs.existsSync(path.join(outDir, ".nojekyll")));
    assert.ok(fs.existsSync(path.join(outDir, ".well-known/security.txt")));

    // 404.html MUST be pre-rendered from src/not_found.tsx for static hosts!
    assert.ok(
      fs.existsSync(path.join(outDir, "404.html")),
      `Expected out/404.html to be generated from src/not_found.tsx; exported files: ${exportedFiles.join(", ")}`
    );

    // Serve out/ with a pure zero-Dinou static HTTP server
    const port = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, "127.0.0.1", () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
      s.on("error", reject);
    });
    staticServer = http.createServer((req, res) => {
      const urlPath = decodeURIComponent(new URL(req.url, "http://127.0.0.1").pathname);
      const rel = urlPath.replace(/^\/+/, "");
      const candidates = rel
        ? [path.join(outDir, rel), path.join(outDir, rel, "index.html")]
        : [path.join(outDir, "index.html")];
      for (const c of candidates) {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) {
          res.writeHead(200);
          res.end(fs.readFileSync(c));
          return;
        }
      }
      const nf = path.join(outDir, "404.html");
      if (fs.existsSync(nf)) {
        res.writeHead(404);
        res.end(fs.readFileSync(nf));
        return;
      }
      res.writeHead(404);
      res.end("Not Found");
    });
    await new Promise((resolve) => staticServer.listen(port, "127.0.0.1", resolve));

    // Verify every route (ASCII, Unicode, catch-all + nested layout + slot) + companion page.rsc/layout.rsc
    const pageChecks = [
      { url: "/", rsc: "/page.rsc", markers: ["Z9_EXPORT_HOME_OK", "__DINOU_STATIC_EXPORT__"] },
      { url: "/items/alpha/", rsc: "/items/alpha/page.rsc", markers: ["Z9_ITEM:alpha", "__DINOU_STATIC_EXPORT__"] },
      { url: `/items/${encodeURIComponent("café")}/`, rsc: `/items/${encodeURIComponent("café")}/page.rsc`, markers: ["Z9_ITEM:café", "__DINOU_STATIC_EXPORT__"] },
      { url: `/items/${encodeURIComponent("日本語")}/`, rsc: `/items/${encodeURIComponent("日本語")}/page.rsc`, markers: ["Z9_ITEM:日本語", "__DINOU_STATIC_EXPORT__"] },
      { url: "/docs/guide/intro/", rsc: "/docs/guide/intro/page.rsc", markers: ["Z9_DOC:guide/intro", "Z9_DOCS_SLOT_BAKED", "__DINOU_STATIC_EXPORT__"] },
      { url: "/docs/api/v2/cache/", rsc: "/docs/api/v2/cache/page.rsc", markers: ["Z9_DOC:api/v2/cache", "Z9_DOCS_SLOT_BAKED", "__DINOU_STATIC_EXPORT__"] },
    ];

    for (const chk of pageChecks) {
      const htmlRes = await httpGet(port, chk.url);
      assert.equal(htmlRes.status, 200, `Expected 200 for ${chk.url}`);
      for (const m of chk.markers) {
        assert.ok(htmlRes.body.includes(m), `Missing "${m}" in ${chk.url}`);
      }
      const rscRes = await httpGet(port, chk.rsc);
      assert.equal(rscRes.status, 200, `Expected 200 for companion RSC ${chk.rsc}`);
      assert.ok(rscRes.body.length > 0 && !rscRes.body.trimStart().startsWith("<"));
    }

    // Companion layout.rsc for root & /docs
    const rootLayoutRsc = await httpGet(port, "/layout.rsc");
    assert.equal(rootLayoutRsc.status, 200);
    const docsLayoutRsc = await httpGet(port, "/docs/layout.rsc");
    assert.equal(docsLayoutRsc.status, 200);

    // 404.html served on missing route
    const nfRes = await httpGet(port, "/does-not-exist-z9");
    assert.equal(nfRes.status, 404);
    assert.ok(nfRes.body.includes("Z9_CUSTOM_404_STATIC_OK"));
    assert.ok(nfRes.body.includes("__DINOU_STATIC_EXPORT__"));

    // Every <script src="/..."> referenced in out/index.html MUST resolve 200 from out/
    const homeHtml = (await httpGet(port, "/")).body;
    const scriptSrcs = [...homeHtml.matchAll(/<script[^>]+src="(\/[^"]+)"/g)].map((m) => m[1]);
    assert.ok(scriptSrcs.length > 0, "Expected at least one hashed client script in out/index.html");
    for (const src of scriptSrcs) {
      const assetRes = await httpGet(port, src);
      assert.equal(assetRes.status, 200, `Referenced client asset ${src} missing from out/`);
    }
  } finally {
    if (staticServer) {
      staticServer.close();
      staticServer.closeAllConnections?.();
    }
    removeDirSafe(tmpApp);
  }
});
