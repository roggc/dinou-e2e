// tests/unit/v10-3-1-improvements.test.mjs
// Regression test suite for ww-improve-dinou.md items #1-#5:
//   #1. Deterministic fallback keys on sibling layout children in replaceLayoutChildrenPlaceholder
//   #2. Stale transitive imports in dinou.config.ts dev cache (areTrackedDepsFresh + syntax-error recovery)
//   #3. Hard-navigation opt-out attributes (data-dinou-reload, data-no-spa, rel="external") parity
//   #4. Hover prefetch x-rsc-redirect guard (matchesTargetPath + matchesSearch + !isPrefetch) parity
//   #5. Concrete appliedLayoutKey for errors inside dynamic layout folders (src/[lang]/layout.tsx)
//       + non-OK non-Flight layout error handling parity

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function resolveDinouRoot() {
  const candidates = [
    path.resolve(REPO_ROOT, "dinou"),
    path.resolve(REPO_ROOT, "node_modules/dinou/dinou"),
    path.resolve(REPO_ROOT, "node_modules/dinou"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "cli.js"))) return c;
  }
  throw new Error("Could not locate dinou root directory");
}

const DINOU_ROOT = resolveDinouRoot();
const CLI_PATH = path.join(DINOU_ROOT, "cli.js");

function makeTempDir(prefix) {
  const base = path.join(REPO_ROOT, ".dinou");
  try {
    fs.mkdirSync(base, { recursive: true });
    return fs.mkdtempSync(path.join(base, prefix));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }
}

function removeDirSafe(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 6, retryDelay: 80 });
  } catch {}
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
        version: "10.3.1",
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

// ============================================================================
// #1. Sibling layout children deterministic fallback keys
// ============================================================================
test("1. [#1] replaceLayoutChildrenPlaceholder assigns deterministic fallback keys to replaced {children} and unkeyed static siblings while preserving explicit keys", async () => {
  const mod = await import(
    pathToFileURL(path.join(DINOU_ROOT, "core", "render-jsx-to-client-jsx.js")).href
  );
  const { replaceLayoutChildrenPlaceholder } = mod;
  assert.equal(typeof replaceLayoutChildrenPlaceholder, "function");

  const placeholder = React.createElement("dinou-layout-children-placeholder", {
    "data-dinou-children-placeholder": true,
  });
  const replacementUnkeyed = React.createElement("main", { id: "page-slot" }, "Page");
  const unkeyedToast = React.createElement("div", { id: "toast-viewport" }, "Toasts");
  const keyedFooter = React.createElement("footer", { key: "user-footer", id: "ft" }, "Footer");

  // Layout tree: <body>{placeholder}<ToastViewport /><footer key="user-footer" /></body>
  const layoutTree = React.createElement(
    "html",
    { lang: "en" },
    React.createElement("body", null, placeholder, unkeyedToast, keyedFooter)
  );

  const result = replaceLayoutChildrenPlaceholder(layoutTree, replacementUnkeyed, placeholder);
  const bodyEl = result.props.children;
  assert.equal(bodyEl.type, "body");
  assert.ok(Array.isArray(bodyEl.props.children), "Expected body children array");
  assert.equal(bodyEl.props.children.length, 3);

  const [child0, child1, child2] = bodyEl.props.children;
  assert.equal(child0.type, "main");
  assert.equal(child0.key, "__dinou_layout_children_0");
  assert.equal(child1.type, "div");
  assert.equal(child1.key, "__dinou_layout_sibling_1");
  assert.equal(child2.type, "footer");
  assert.equal(child2.key, "user-footer", "Explicit user key on sibling must be preserved");

  // Explicit key on replacement itself must also be preserved
  const replacementKeyed = React.createElement("main", { key: "explicit-slot" }, "Page");
  const resultKeyed = replaceLayoutChildrenPlaceholder(
    layoutTree,
    replacementKeyed,
    placeholder
  );
  const [kChild0, kChild1, kChild2] = resultKeyed.props.children.props.children;
  assert.equal(kChild0.key, "explicit-slot");
  assert.equal(kChild1.key, "__dinou_layout_sibling_1");
  assert.equal(kChild2.key, "user-footer");

  // Unrelated array NOT containing placeholder must remain untouched (no spurious keys)
  const unrelatedList = React.createElement(
    "ul",
    null,
    React.createElement("li", null, "A"),
    React.createElement("li", null, "B")
  );
  const unrelatedTree = React.createElement(
    "body",
    null,
    unrelatedList,
    React.createElement("section", null, placeholder)
  );
  const resUnrelated = replaceLayoutChildrenPlaceholder(
    unrelatedTree,
    replacementUnkeyed,
    placeholder
  );
  const [resUl, resSection] = resUnrelated.props.children;
  assert.equal(resUl.key, "__dinou_layout_sibling_0");
  assert.equal(resUl.props.children[0].key, null, "Unchanged nested array items must not be mutated");
  assert.equal(resSection.key, "__dinou_layout_children_1");
  assert.equal(resSection.props.children.type, "main");
});

// ============================================================================
// #2. Transitive dinou.config.ts dependency tracking & syntax-error recovery in dev
// ============================================================================
test("2. [#2] load-dinou-config.js tracks transitive local imports in dev, invalidates cache on nested edits, and recovers from syntax errors", async () => {
  const loadCfgMod = await import(
    pathToFileURL(path.join(DINOU_ROOT, "core", "load-dinou-config.js")).href
  );
  const {
    getDinouConfig,
    clearDinouConfigCache,
    isTrackedDinouConfigDependency,
    getDinouConfigTrackedDepsCount,
    isDinouConfigLoadFailed,
  } = loadCfgMod;

  const tmpDir = makeTempDir("tmp-v1031-cfg-deps-");
  const prevDev = process.env.DINOU_DEV;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevGlobalDev = globalThis.__DINOU_DEV__;
  const prevAotCfg = globalThis.__DINOU_AOT_CONFIG__;
  const prevCfg = globalThis.__DINOU_CONFIG__;

  try {
    process.env.DINOU_DEV = "true";
    process.env.NODE_ENV = "development";
    globalThis.__DINOU_DEV__ = true;
    delete globalThis.__DINOU_AOT_CONFIG__;
    delete globalThis.__DINOU_CONFIG__;

    fs.mkdirSync(path.join(tmpDir, "src", "server"), { recursive: true });
    const versionFile = path.join(tmpDir, "src", "server", "version.ts");
    const handlerFile = path.join(tmpDir, "src", "server", "api-handler.ts");
    const unrelatedFile = path.join(tmpDir, "src", "server", "unrelated.ts");
    const configFile = path.join(tmpDir, "dinou.config.ts");

    fs.writeFileSync(versionFile, `export const API_VERSION: string = "v1";\n`, "utf8");
    fs.writeFileSync(
      handlerFile,
      `import { API_VERSION } from "./version";\nexport function getPluginName(): string { return "cfg-" + API_VERSION; }\n`,
      "utf8"
    );
    fs.writeFileSync(unrelatedFile, `export const UNRELATED = 1;\n`, "utf8");
    fs.writeFileSync(
      configFile,
      `import { getPluginName } from "./src/server/api-handler";\nexport default { plugins: [{ name: getPluginName(), onRequest() {} }] };\n`,
      "utf8"
    );

    // Initial load: bundles dinou.config.ts + api-handler.ts + version.ts
    const cfg1 = await getDinouConfig(tmpDir);
    assert.equal(isDinouConfigLoadFailed(cfg1), false);
    assert.equal(cfg1.plugins[0].name, "cfg-v1");
    assert.ok(
      getDinouConfigTrackedDepsCount(tmpDir) >= 2,
      `Expected >= 2 tracked transitive deps, got ${getDinouConfigTrackedDepsCount(tmpDir)}`
    );
    assert.equal(isTrackedDinouConfigDependency(handlerFile, tmpDir), true);
    assert.equal(isTrackedDinouConfigDependency(versionFile, tmpDir), true);
    assert.equal(isTrackedDinouConfigDependency(unrelatedFile, tmpDir), false);

    // Second call with no file edits should serve cached instance cleanly
    const cfg1Cached = await getDinouConfig(tmpDir);
    assert.equal(cfg1Cached.plugins[0].name, "cfg-v1");

    // Edit ONLY the 2nd-level transitive import (version.ts) — NEVER touch dinou.config.ts!
    const bumpMtime = (filePath, content, offsetMs) => {
      fs.writeFileSync(filePath, content, "utf8");
      const future = new Date(Date.now() + offsetMs);
      fs.utimesSync(filePath, future, future);
    };
    bumpMtime(versionFile, `export const API_VERSION: string = "v2-updated";\n`, 2000);

    const cfg2 = await getDinouConfig(tmpDir);
    assert.equal(isDinouConfigLoadFailed(cfg2), false);
    assert.equal(
      cfg2.plugins[0].name,
      "cfg-v2-updated",
      "Expected dev config cache to auto-invalidate when a transitive import changes"
    );

    // Introduce a transient syntax error in version.ts -> reports load failure,
    // does NOT cache broken config, AND keeps previous tracked deps set so dev.js still watches version.ts
    bumpMtime(versionFile, `export const API_VERSION: string = {{{ BROKEN;\n`, 4000);
    const cfgBroken = await getDinouConfig(tmpDir);
    assert.equal(isDinouConfigLoadFailed(cfgBroken), true);
    assert.equal(
      isTrackedDinouConfigDependency(versionFile, tmpDir),
      true,
      "Tracked dep set must stay populated after syntax error so watcher recovers automatically"
    );

    // Fix ONLY version.ts -> auto-recovers to v3 without touching dinou.config.ts
    bumpMtime(versionFile, `export const API_VERSION: string = "v3-recovered";\n`, 6000);
    const cfg3 = await getDinouConfig(tmpDir);
    assert.equal(isDinouConfigLoadFailed(cfg3), false);
    assert.equal(cfg3.plugins[0].name, "cfg-v3-recovered");
  } finally {
    clearDinouConfigCache(tmpDir);
    if (prevDev === undefined) delete process.env.DINOU_DEV;
    else process.env.DINOU_DEV = prevDev;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevGlobalDev === undefined) delete globalThis.__DINOU_DEV__;
    else globalThis.__DINOU_DEV__ = prevGlobalDev;
    if (prevAotCfg !== undefined) globalThis.__DINOU_AOT_CONFIG__ = prevAotCfg;
    if (prevCfg !== undefined) globalThis.__DINOU_CONFIG__ = prevCfg;
    removeDirSafe(tmpDir);
  }
});

// ============================================================================
// #3, #4, #5. Client parity contracts (client.jsx vs client-webpack.jsx)
// ============================================================================
test("3. [#3, #4, #5] client.jsx & client-webpack.jsx parity: hard-nav opt-outs, hover prefetch redirect guards & non-OK non-Flight layout error handling", () => {
  for (const rel of ["core/client.jsx", "core/client-webpack.jsx"]) {
    const src = fs.readFileSync(path.join(DINOU_ROOT, rel), "utf8");

    // Item #3: Hard-navigation opt-out attributes in onNavigate
    assert.match(
      src,
      /anchor\.hasAttribute\("data-dinou-reload"\)/,
      `${rel}: onNavigate must skip anchors with data-dinou-reload`
    );
    assert.match(
      src,
      /anchor\.hasAttribute\("data-no-spa"\)/,
      `${rel}: onNavigate must skip anchors with data-no-spa`
    );
    assert.match(
      src,
      /relTokens\.includes\("external"\)/,
      `${rel}: onNavigate must skip anchors with rel="external"`
    );

    // Item #4: Layout & page x-rsc-redirect guards prevent hover prefetch redirects
    // while still honoring clicks that promote an in-flight prefetch to the active navigation
    assert.match(
      src,
      /const matchesTargetPath\s*=\s*resolvedTargetPath\s*\?\s*currentPathname === normalizeCachePathname\(resolvedTargetPath\)\s*:\s*!isPrefetch;/,
      `${rel}: getLayoutPayload x-rsc-redirect must check matchesTargetPath (allowing promoted in-flight prefetches)`
    );
    assert.match(
      src,
      /const matchesSearch\s*=\s*staticExport\s*\|\|\s*currentSearch === searchPart;/,
      `${rel}: getLayoutPayload x-rsc-redirect must check matchesSearch`
    );
    assert.match(
      src,
      /cleanUrl === getCurrentRoute\(\)/,
      `${rel}: __DINOU_PREFETCH__ must skip prefetching the exact current route`
    );

    // Item #5 Part 2: Any non-OK non-Flight layout response (including 403/404) throws isDinouNavError,
    // AND use(layoutPromise) / use(pagePromise) executes inside <RouterContent> (descendant of <ErrorBoundary>)
    assert.match(
      src,
      /if\s*\(\s*!res\.ok\s*&&\s*!layoutContentType\.includes\("text\/x-component"\)\s*&&\s*res\.headers\.get\("x-dinou-has-error"\) !== "true"\s*\)/,
      `${rel}: getLayoutPayload must catch non-OK non-Flight responses (403/404/5xx) as isDinouNavError`
    );
    assert.match(
      src,
      /function RouterContent\(\{ navError, layoutPromise, pagePromise \}\)[\s\S]*?<ErrorBoundary[\s\S]*?<RouterContent/,
      `${rel}: use(layoutPromise) must run inside <RouterContent> under <ErrorBoundary> so layout navErrors do not blank the document`
    );
  }

  // Item #5 Part 1: get-error-jsx.js uses computeLayoutKeyFromFolder
  const getErrorSrc = fs.readFileSync(
    path.join(DINOU_ROOT, "core", "get-error-jsx.js"),
    "utf8"
  );
  assert.match(
    getErrorSrc,
    /computeLayoutKeyFromFolder\(\s*rawFolderSegs,\s*reqSegments,\s*dParams\s*\)/,
    "core/get-error-jsx.js must compute concrete appliedLayoutKey via computeLayoutKeyFromFolder"
  );
});

// ============================================================================
// #5. Compiled Node AOT Integration: error.tsx inside src/[lang]/layout.tsx
//     emits concrete __DINOU_ACTIVE_LAYOUT__ = "/es" (not "/[lang]") -> 200 (not 403)
// ============================================================================
test("4. [#5] Compiled Node AOT SSR error inside dynamic layout src/[lang]/layout.tsx emits concrete window.__DINOU_ACTIVE_LAYOUT__ = '/es' and layout fetch returns 200", () => {
  const tmpApp = makeTempDir("tmp-v1031-dyn-err-");
  try {
    writeDinouShim(tmpApp);
    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "v1031-dyn-err", private: true, type: "module" }, null, 2)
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
            strict: false,
            skipLibCheck: true,
          },
          include: ["src/**/*"],
        },
        null,
        2
      )
    );

    const write = (rel, content) => {
      const p = path.join(tmpApp, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content, "utf8");
    };

    write("src/layout.tsx", `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return <html lang="en"><body>{children}</body></html>;
}
`);
    write("src/page.tsx", `export default function Home() { return <main>HOME</main>; }\n`);

    // Dynamic [lang] layout with reset_layout + sibling client element + error.tsx + throwing page
    write("src/[lang]/reset_layout", "");
    write("src/[lang]/layout_functions.ts", `export const revalidate = 0;\n`);
    write(
      "src/[lang]/layout.tsx",
      `import type { ReactNode } from "react";
export default function LangLayout({ children, params }: { children: ReactNode; params: { lang: string } }) {
  return (
    <html lang={params.lang}>
      <head><meta charSet="UTF-8" /><title>Lang {params.lang}</title></head>
      <body>
        <header id="lang-chrome">{\`LANG_CHROME:\${params.lang}\`}</header>
        {children}
      </body>
    </html>
  );
}
`
    );
    write(
      "src/[lang]/error.tsx",
      `"use client";
export default function LangError({ error }: { error: Error }) {
  return <div id="lang-error-ui">LANG_ERROR_CAUGHT:{error?.message || "err"}</div>;
}
`
    );
    write("src/[lang]/boom/page_functions.ts", `export const revalidate = 0;\n`);
    write(
      "src/[lang]/boom/page.tsx",
      `export default function BoomPage({ params }: { params: { lang: string } }) {
  throw new Error("BOOM_" + params.lang);
}
`
    );

    const buildRes = spawnSync(process.execPath, [CLI_PATH, "build:node:esbuild"], {
      cwd: tmpApp,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
      timeout: 90_000,
    });
    assert.equal(
      buildRes.status,
      0,
      `build:node:esbuild failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
    );

    const verifyScript = path.join(tmpApp, "_verify_item5.mjs");
    fs.writeFileSync(
      verifyScript,
      `import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const cwd = process.cwd();
const rscMod = await import(pathToFileURL(path.join(cwd, ".dinou/node/rsc-engine.mjs")).href);
const ssrMod = await import(pathToFileURL(path.join(cwd, ".dinou/node/ssr-engine.mjs")).href);
globalThis.__DINOU_RUNTIME__ = "node-bundle";
globalThis.__DINOU_RENDER_HTML_STREAM__ = ssrMod.renderHtml;
const platformContext = {
  runtime: "node-bundle",
  renderHtmlStream: ssrMod.renderHtml,
};

// 1. Direct SSR on /es/boom must render error.tsx inside LangLayout with concrete __DINOU_ACTIVE_LAYOUT__ = "/es"
const ssrRes = await rscMod.handleRequest(
  new Request("http://localhost:3000/es/boom", { headers: { host: "localhost:3000" } }),
  platformContext
);
const html = await ssrRes.text();
assert.ok(html.includes("LANG_CHROME:es"), "Expected LangLayout chrome in SSR error HTML (status=" + ssrRes.status + "):\\n" + html.slice(0, 1500));
assert.ok(html.includes("LANG_ERROR_CAUGHT"), "Expected error.tsx UI in SSR error HTML");
assert.ok(
  html.includes('window.__DINOU_ACTIVE_LAYOUT__="/es"'),
  "Expected concrete window.__DINOU_ACTIVE_LAYOUT__=\\"/es\\", got:\\n" + html.slice(-1200)
);
assert.ok(
  !html.includes('window.__DINOU_ACTIVE_LAYOUT__="/[lang]"'),
  "Must NOT inject raw dynamic folder pattern /[lang] into __DINOU_ACTIVE_LAYOUT__"
);

// 2. Client hydration layout fetch with concrete "/es" must succeed with 200
const okLayoutRes = await rscMod.handleRequest(
  new Request("http://localhost:3000/____rsc_layout____/es", {
    headers: {
      host: "localhost:3000",
      "x-dinou-target-path": "/es/boom",
    },
  }),
  platformContext
);
assert.equal(okLayoutRes.status, 200);
const layoutPayload = await okLayoutRes.text();
assert.ok(layoutPayload.includes("LANG_CHROME"));

// 3. Raw pattern "/[lang]" layout fetch is still rejected with 403 Forbidden by anti-forging guard
const badLayoutRes = await rscMod.handleRequest(
  new Request("http://localhost:3000/____rsc_layout____/%5Blang%5D", {
    headers: {
      host: "localhost:3000",
      "x-dinou-target-path": "/es/boom",
    },
  }),
  platformContext
);
assert.equal(badLayoutRes.status, 403);

console.log("ITEM5_AOT_VERIFY_OK");
`,
      "utf8"
    );

    const runRes = spawnSync(process.execPath, [verifyScript], {
      cwd: tmpApp,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
      timeout: 60_000,
    });
    assert.equal(
      runRes.status,
      0,
      `Item #5 verification failed:\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`
    );
    assert.ok(runRes.stdout.includes("ITEM5_AOT_VERIFY_OK"));
  } finally {
    removeDirSafe(tmpApp);
  }
});
