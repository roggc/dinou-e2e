// tests/unit/postcss-and-third-party-deps.test.mjs
// Series Z — Phase 3 — Stage 3 (Check #Z13):
// PostCSS Ecosystem (@import hoisting with Tailwind v4 @source/@reference, nested @import + url()
// asset rewriting with tsconfig aliases & ?query#hash, CSS Modules) & Third-Party "use client"
// node_modules Interop (scoped .mjs, CJS .cjs, wildcard exports "./*": "./components/*.js",
// and lockfile-agnostic cache invalidation across npm/pnpm/yarn/bun) across Esbuild, Rollup & Webpack.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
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
fs.mkdirSync(SWC_CACHE_DIR, { recursive: true });
if (!process.env.SWC_NATIVE_BINDING_CACHE) {
  process.env.SWC_NATIVE_BINDING_CACHE = SWC_CACHE_DIR;
}

const scanMod = await import(
  pathToFileURL(path.join(DINOU_ROOT, "core/scan-dependency-components.js")).href
);
const {
  scanProjectDependenciesForClientComponents,
  scanProjectDependenciesForClientComponentsAsync,
} = scanMod;
const { useClientRegex } = await import(
  pathToFileURL(path.join(DINOU_ROOT, "constants.js")).href
);
const { getMirrorPath } = await import(
  pathToFileURL(path.join(DINOU_ROOT, "esbuild/helpers-esbuild/swc-disk-cache.js")).href
);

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

function stageSyntheticThirdPartyClientPackages(tmpApp) {
  const nm = path.join(tmpApp, "node_modules");

  // 1. @acme/ui-esm: scoped ESM package with .mjs exports (root + subpath)
  const acmeDir = path.join(nm, "@acme", "ui-esm");
  fs.mkdirSync(path.join(acmeDir, "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(acmeDir, "package.json"),
    JSON.stringify(
      {
        name: "@acme/ui-esm",
        version: "1.0.0",
        type: "module",
        peerDependencies: { react: "^19.0.0" },
        exports: {
          ".": { import: "./dist/index.mjs", default: "./dist/index.mjs" },
          "./button": { import: "./dist/button.mjs", default: "./dist/button.mjs" },
        },
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(acmeDir, "dist", "index.mjs"),
    `"use client";
import React, { useState } from "react";

export function AcmeBanner({ label }) {
  const [clicks, setClicks] = useState(0);
  return React.createElement(
    "div",
    { "data-z13-acme-banner": "ok", onClick: () => setClicks((c) => c + 1) },
    \`ACME_BANNER_OK:\${label}:\${clicks}\`
  );
}
`
  );
  fs.writeFileSync(
    path.join(acmeDir, "dist", "button.mjs"),
    `"use client";
import React, { useState } from "react";

export function AcmeButton({ text }) {
  const [count, setCount] = useState(1);
  return React.createElement(
    "button",
    { "data-z13-acme-btn": "ok", onClick: () => setCount((c) => c + 1) },
    \`ACME_BUTTON_OK:\${text}:\${count}\`
  );
}
`
  );

  // 2. legacy-cjs-widget: CommonJS package with .cjs main
  const cjsDir = path.join(nm, "legacy-cjs-widget");
  fs.mkdirSync(cjsDir, { recursive: true });
  fs.writeFileSync(
    path.join(cjsDir, "package.json"),
    JSON.stringify(
      {
        name: "legacy-cjs-widget",
        version: "1.0.0",
        main: "./index.cjs",
        peerDependencies: { react: "^19.0.0" },
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(cjsDir, "index.cjs"),
    `"use client";
const React = require("react");

function LegacyWidget(props) {
  const [val, setVal] = React.useState(props.initial || "cjs");
  return React.createElement(
    "span",
    { "data-z13-cjs-widget": "ok", onClick: () => setVal("clicked") },
    "LEGACY_CJS_WIDGET_OK:" + val
  );
}

module.exports = LegacyWidget;
module.exports.default = LegacyWidget;
`
  );

  // 3. wildcard-ui: package with wildcard exports ("./*": "./components/*.js")
  const wcDir = path.join(nm, "wildcard-ui");
  fs.mkdirSync(path.join(wcDir, "components"), { recursive: true });
  fs.writeFileSync(
    path.join(wcDir, "package.json"),
    JSON.stringify(
      {
        name: "wildcard-ui",
        version: "1.0.0",
        type: "module",
        peerDependencies: { react: "^19.0.0" },
        exports: {
          "./*": "./components/*.js",
        },
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(wcDir, "components", "badge.js"),
    `"use client";
import React, { useState } from "react";

export function WildcardBadge({ tag }) {
  const [active, setActive] = useState(true);
  return React.createElement(
    "em",
    { "data-z13-wildcard-badge": "ok", onClick: () => setActive((a) => !a) },
    \`WILDCARD_BADGE_OK:\${tag}:\${active ? "on" : "off"}\`
  );
}
`
  );
  fs.writeFileSync(
    path.join(wcDir, "components", "server-only.js"),
    `export const SERVER_ONLY_HELPER = "NOT_A_CLIENT_COMPONENT";\n`
  );

  // 4. wildcard-sub-mjs: nested conditional wildcard exports ("./*": { "import": "./esm/*.mjs" })
  const wcMjsDir = path.join(nm, "wildcard-sub-mjs");
  fs.mkdirSync(path.join(wcMjsDir, "esm"), { recursive: true });
  fs.writeFileSync(
    path.join(wcMjsDir, "package.json"),
    JSON.stringify(
      {
        name: "wildcard-sub-mjs",
        version: "1.0.0",
        type: "module",
        peerDependencies: { react: "^19.0.0" },
        exports: {
          "./*": {
            import: "./esm/*.mjs",
          },
        },
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(wcMjsDir, "esm", "pill.mjs"),
    `"use client";
import React, { useState } from "react";

export function WildcardMjsPill({ name }) {
  const [n] = useState(7);
  return React.createElement("strong", { "data-z13-wc-mjs": "ok" }, \`WILDCARD_MJS_OK:\${name}:\${n}\`);
}
`
  );
}

test("1. [#Z13] scan-dependency-components discovers scoped .mjs, .cjs, wildcard exports & invalidates cache on pnpm/yarn/bun lockfiles", async () => {
  const tmpApp = createTempDir("tmp-z13-scan-");
  try {
    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify(
        {
          name: "z13-scan-test",
          type: "module",
          dependencies: {
            "@acme/ui-esm": "1.0.0",
            "legacy-cjs-widget": "1.0.0",
            "wildcard-ui": "1.0.0",
            "wildcard-sub-mjs": "1.0.0",
          },
        },
        null,
        2
      )
    );
    stageSyntheticThirdPartyClientPackages(tmpApp);

    const expectedClientFiles = [
      path.resolve(tmpApp, "node_modules/@acme/ui-esm/dist/index.mjs"),
      path.resolve(tmpApp, "node_modules/@acme/ui-esm/dist/button.mjs"),
      path.resolve(tmpApp, "node_modules/legacy-cjs-widget/index.cjs"),
      path.resolve(tmpApp, "node_modules/wildcard-ui/components/badge.js"),
      path.resolve(tmpApp, "node_modules/wildcard-sub-mjs/esm/pill.mjs"),
    ];
    const forbiddenServerOnly = path.resolve(
      tmpApp,
      "node_modules/wildcard-ui/components/server-only.js"
    );

    // Sync scanner
    const syncFound = new Set();
    scanProjectDependenciesForClientComponents(tmpApp, syncFound, useClientRegex);
    for (const f of expectedClientFiles) {
      assert.ok(
        syncFound.has(f),
        `Sync scanner MUST discover "${path.relative(tmpApp, f)}"; found: ${JSON.stringify(
          Array.from(syncFound).map((x) => path.relative(tmpApp, x))
        )}`
      );
    }
    assert.equal(
      syncFound.has(forbiddenServerOnly),
      false,
      "Sync scanner must NOT include non-'use client' wildcard-ui/components/server-only.js"
    );

    // Async scanner (after removing cache to test fresh async walk)
    removeDirSafe(path.join(tmpApp, ".dinou"));
    const asyncFound = new Set();
    await scanProjectDependenciesForClientComponentsAsync(tmpApp, asyncFound, useClientRegex);
    for (const f of expectedClientFiles) {
      assert.ok(
        asyncFound.has(f),
        `Async scanner MUST discover "${path.relative(tmpApp, f)}"`
      );
    }
    assert.equal(asyncFound.has(forbiddenServerOnly), false);

    // Lockfile-agnostic cache invalidation across pnpm-lock.yaml, yarn.lock & bun.lock
    for (const lockName of ["pnpm-lock.yaml", "yarn.lock", "bun.lock"]) {
      removeDirSafe(path.join(tmpApp, ".dinou"));
      const lockFile = path.join(tmpApp, lockName);
      // Clean other lockfiles
      for (const other of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock"]) {
        try {
          fs.rmSync(path.join(tmpApp, other), { force: true });
        } catch {}
      }
      const chipFile = path.resolve(tmpApp, "node_modules/wildcard-ui/components/chip.js");
      try {
        fs.rmSync(chipFile, { force: true });
      } catch {}

      fs.writeFileSync(lockFile, `# initial ${lockName} v1\n`, "utf8");
      const firstRun = new Set();
      scanProjectDependenciesForClientComponents(tmpApp, firstRun, useClientRegex);
      assert.equal(firstRun.has(chipFile), false, `[${lockName}] chip.js does not exist yet`);

      // Simulate `pnpm update` / `yarn upgrade` / `bun update`:
      // package.json stays untouched, ONLY lockfile changes & new client file appears in node_modules!
      fs.writeFileSync(
        chipFile,
        `"use client";\nexport function Chip() { return null; }\n`,
        "utf8"
      );
      fs.writeFileSync(
        lockFile,
        `# updated ${lockName} v2 with wildcard-ui@1.1.0 + chip.js\n`,
        "utf8"
      );
      const futureTime = new Date(Date.now() + 5000);
      fs.utimesSync(lockFile, futureTime, futureTime);

      const secondSync = new Set();
      scanProjectDependenciesForClientComponents(tmpApp, secondSync, useClientRegex);
      assert.ok(
        secondSync.has(chipFile),
        `[${lockName}] Sync scanner MUST invalidate deps-client-cache.json when ${lockName} changes!`
      );

      // Also verify async scanner invalidates on lockfile update
      const chipFile2 = path.resolve(tmpApp, "node_modules/wildcard-ui/components/chip2.js");
      fs.writeFileSync(
        chipFile2,
        `"use client";\nexport function Chip2() { return null; }\n`,
        "utf8"
      );
      fs.writeFileSync(
        lockFile,
        `# updated ${lockName} v3 with wildcard-ui@1.2.0 + chip2.js\n`,
        "utf8"
      );
      const futureTime2 = new Date(Date.now() + 10000);
      fs.utimesSync(lockFile, futureTime2, futureTime2);

      const secondAsync = new Set();
      await scanProjectDependenciesForClientComponentsAsync(tmpApp, secondAsync, useClientRegex);
      assert.ok(
        secondAsync.has(chipFile2),
        `[${lockName}] Async scanner MUST invalidate deps-client-cache.json when ${lockName} changes!`
      );

      try {
        fs.rmSync(chipFile, { force: true });
        fs.rmSync(chipFile2, { force: true });
      } catch {}
    }
  } finally {
    removeDirSafe(tmpApp);
  }
});

test("2. [#Z13] Tri-bundler (Esbuild, Rollup & Webpack) parity: Tailwind v4 @source + @import hoisting, nested url(?v=1#iefix) + alias asset rewriting, CSS Modules & third-party 'use client' packages (.mjs, .cjs, wildcard)", async () => {
  for (const bundler of ["esbuild", "rollup", "webpack"]) {
    const tmpApp = createTempDir(`tmp-z13-${bundler}-`);
    try {
      writeDinouShim(tmpApp);
      stageSyntheticThirdPartyClientPackages(tmpApp);

      fs.mkdirSync(path.join(tmpApp, "src/assets"), { recursive: true });
      fs.mkdirSync(path.join(tmpApp, "src/styles/sub"), { recursive: true });

      fs.writeFileSync(
        path.join(tmpApp, "package.json"),
        JSON.stringify(
          {
            name: `z13-${bundler}-app`,
            type: "module",
            dependencies: {
              dinou: "10.0.8",
              react: "^19.3.0",
              "react-dom": "^19.3.0",
              "@acme/ui-esm": "1.0.0",
              "legacy-cjs-widget": "1.0.0",
              "wildcard-ui": "1.0.0",
              "wildcard-sub-mjs": "1.0.0",
            },
          },
          null,
          2
        )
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
              baseUrl: ".",
              paths: {
                "@/*": ["./src/*"],
              },
            },
          },
          null,
          2
        )
      );

      const bgSvgContent = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><circle cx="4" cy="4" r="3" fill="#0ea5e9"/></svg>`;
      const iconSvgContent = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#f97316"/></svg>`;
      fs.writeFileSync(path.join(tmpApp, "src/assets/bg-dot.svg"), bgSvgContent, "utf8");
      fs.writeFileSync(path.join(tmpApp, "src/styles/sub/icon-dot.svg"), iconSvgContent, "utf8");

      // Nested CSS @import chain with relative url(?v=1#iefix) AND tsconfig alias url("@/assets/bg-dot.svg")
      fs.writeFileSync(
        path.join(tmpApp, "src/styles/sub/fonts.css"),
        `.z13-nested-icon {
  background-image: url("./icon-dot.svg?v=1#iefix");
}
.z13-alias-bg {
  background-image: url("@/assets/bg-dot.svg");
}
`
      );
      fs.writeFileSync(
        path.join(tmpApp, "src/styles/tokens.css"),
        `@import "./sub/fonts.css";
:root {
  --z13-accent: #10b981;
}
`
      );

      // Tailwind v4 @source BEFORE @import (must be hoisted cleanly by createHoistCssImportsPlugin!)
      fs.writeFileSync(
        path.join(tmpApp, "src/styles.css"),
        `@source "../src";
@import "tailwindcss";
@import "./styles/tokens.css";

.z13-banner-custom {
  color: var(--z13-accent);
}
`
      );

      // CSS Module referencing local asset
      fs.writeFileSync(
        path.join(tmpApp, "src/card.module.css"),
        `.panel {
  border: 2px solid var(--z13-accent, #10b981);
  background-image: url("./assets/bg-dot.svg");
}
`
      );

      fs.writeFileSync(
        path.join(tmpApp, "src/layout.tsx"),
        `import type { ReactNode } from "react";
import "./styles.css";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><title>Z13 Interop</title></head>
      <body className="p-4 text-slate-900">{children}</body>
    </html>
  );
}
`
      );

      fs.writeFileSync(
        path.join(tmpApp, "src/page.tsx"),
        `import { AcmeBanner } from "@acme/ui-esm";
import { AcmeButton } from "@acme/ui-esm/button";
import LegacyWidget from "legacy-cjs-widget";
import { WildcardBadge } from "wildcard-ui/badge";
import { WildcardMjsPill } from "wildcard-sub-mjs/pill";
import cardStyles from "./card.module.css";

export default function HomePage() {
  return (
    <main className={\`\${cardStyles.panel} z13-nested-icon z13-alias-bg z13-banner-custom p-6\`}>
      <AcmeBanner label="scoped-mjs" />
      <AcmeButton text="subpath-mjs" />
      <LegacyWidget initial="cjs-ok" />
      <WildcardBadge tag="wc-js" />
      <WildcardMjsPill name="wc-mjs" />
    </main>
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
        `[${bundler}] build:node:${bundler} failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
      );

      // 1. Verify react-client-manifest.json registered ALL third-party "use client" modules
      //    AND their emitted client chunks exist physically in .dinou/dist3!
      const manifestPath = path.join(tmpApp, ".dinou/dist1/react-client-manifest.json");
      assert.ok(fs.existsSync(manifestPath), `[${bundler}] Missing react-client-manifest.json`);
      const manifestRaw = fs.readFileSync(manifestPath, "utf8");
      const parsedManifest = JSON.parse(manifestRaw);
      const manifestKeys = Object.keys(parsedManifest);
      const dist3Dir = path.join(tmpApp, ".dinou/dist3");

      for (const [expectedFragment, expectedExport] of [
        ["@acme/ui-esm/dist/index.mjs", "AcmeBanner"],
        ["@acme/ui-esm/dist/button.mjs", "AcmeButton"],
        ["legacy-cjs-widget/index.cjs", "default"],
        ["wildcard-ui/components/badge.js", "WildcardBadge"],
        ["wildcard-sub-mjs/esm/pill.mjs", "WildcardMjsPill"],
      ]) {
        const matchedKey = manifestKeys.find((k) => {
          const normK = k.replace(/\\/g, "/");
          return (
            normK.includes(expectedFragment) &&
            (expectedExport === "default"
              ? normK.endsWith("#default") || !normK.includes("#")
              : normK.endsWith(`#${expectedExport}`) || !normK.includes("#"))
          );
        });
        assert.ok(
          matchedKey,
          `[${bundler}] react-client-manifest.json MUST contain third-party client module "${expectedFragment}" (export "${expectedExport}")`
        );
        const entry = parsedManifest[matchedKey];
        if (bundler !== "webpack") {
          // Esbuild & Rollup emit direct chunk URLs like "/index-xxxx.js" in entry.id
          const chunkId = typeof entry?.id === "string" ? entry.id.replace(/^\/+/, "") : "";
          assert.ok(
            chunkId && fs.existsSync(path.join(dist3Dir, chunkId)),
            `[${bundler}] Emitted client chunk "${entry?.id}" for ${expectedFragment} missing in .dinou/dist3!`
          );
          const chunkSrc = fs.readFileSync(path.join(dist3Dir, chunkId), "utf8");
          assert.ok(
            chunkSrc.includes("export"),
            `[${bundler}] Emitted client chunk "${chunkId}" for ${expectedFragment} is not valid ESM!`
          );
        } else {
          // Webpack emits chunk filenames in entry.chunks ([chunkId, chunkFile, ...])
          const chunksArr = Array.isArray(entry?.chunks) ? entry.chunks : [];
          const jsChunkFile = chunksArr.find((c) => typeof c === "string" && c.endsWith(".js"));
          assert.ok(
            jsChunkFile && fs.existsSync(path.join(dist3Dir, jsChunkFile)),
            `[webpack] Emitted client chunk "${jsChunkFile}" for ${expectedFragment} missing in .dinou/dist3!`
          );
        }
      }

      // 2. Verify compiled CSS in .dinou/dist3 has rewritten hashed SVG URLs (including #iefix) & emitted SVGs
      const dist3Files = [];
      const walkDist3 = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walkDist3(full);
          else dist3Files.push(path.relative(dist3Dir, full).replace(/\\/g, "/"));
        }
      };
      walkDist3(dist3Dir);

      const cssFiles = dist3Files.filter((f) => f.endsWith(".css"));
      assert.ok(cssFiles.length > 0, `[${bundler}] Expected compiled CSS files in .dinou/dist3`);
      const combinedCss = cssFiles
        .map((f) => fs.readFileSync(path.join(dist3Dir, f), "utf8"))
        .join("\n");

      // Verify custom rules + Tailwind v4 utility + nested @import rules survived cleanly
      assert.ok(
        combinedCss.includes("--z13-accent"),
        `[${bundler}] Compiled CSS missing nested @import tokens.css rule`
      );
      assert.ok(
        combinedCss.includes("z13-nested-icon") && combinedCss.includes("z13-alias-bg"),
        `[${bundler}] Compiled CSS missing deeply nested fonts.css rules`
      );
      // Verify #iefix preserved and relative ./icon-dot.svg?v=1#iefix rewritten to hashed /...svg#iefix
      const iconUrlMatch = combinedCss.match(/url\(["']?(\/[^)"'\s]+\.svg)#iefix["']?\)/);
      assert.ok(
        iconUrlMatch,
        `[${bundler}] Expected rewritten hashed SVG URL preserving #iefix in compiled CSS`
      );
      const emittedIconRel = iconUrlMatch[1].replace(/^\/+/, "");
      assert.ok(
        fs.existsSync(path.join(dist3Dir, emittedIconRel)),
        `[${bundler}] Emitted nested CSS asset ${emittedIconRel} missing from .dinou/dist3!`
      );

      // Verify alias url("@/assets/bg-dot.svg") rewritten & emitted to .dinou/dist3
      assert.ok(
        !combinedCss.includes("@/assets/bg-dot.svg"),
        `[${bundler}] Unrewritten tsconfig alias '@/assets/bg-dot.svg' leaked into compiled CSS!`
      );
      const emittedSvgs = dist3Files.filter((f) => f.endsWith(".svg"));
      assert.ok(
        emittedSvgs.length >= 2,
        `[${bundler}] Expected at least 2 emitted SVG assets in .dinou/dist3, found: ${JSON.stringify(emittedSvgs)}`
      );

      // 3. Probe compiled Node AOT server in-process (SSR HTML + RSC Flight + emitted SVG asset)
      const probePath = path.join(tmpApp, "_z13_probe.mjs");
      fs.writeFileSync(
        probePath,
        `import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const serverMod = await import(pathToFileURL(path.resolve(".dinou/node/server.mjs")).href);
const appFetch = serverMod.fetch;

const htmlRes = await appFetch(new Request("http://localhost:3000/"));
assert.equal(htmlRes.status, 200, "SSR / must return 200");
const html = await htmlRes.text();
for (const expectedText of [
  "ACME_BANNER_OK:scoped-mjs:0",
  "ACME_BUTTON_OK:subpath-mjs:1",
  "LEGACY_CJS_WIDGET_OK:cjs-ok",
  "WILDCARD_BADGE_OK:wc-js:on",
  "WILDCARD_MJS_OK:wc-mjs:7",
]) {
  assert.ok(html.includes(expectedText), "SSR HTML missing third-party client render: " + expectedText);
}

const rscRes = await appFetch(new Request("http://localhost:3000/____rsc_page____/"));
assert.equal(rscRes.status, 200, "RSC /____rsc_page____/ must return 200");
const rscBody = await rscRes.text();
assert.ok(rscBody.includes("scoped-mjs") && rscBody.includes("wc-js"), "RSC Flight payload missing client component props");

console.log("Z13_PROBE_OK");
`
      );
      const probeRes = spawnSync(process.execPath, [probePath], {
        cwd: tmpApp,
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: "production" },
        timeout: 60_000,
      });
      assert.equal(
        probeRes.status,
        0,
        `[${bundler}] Runtime SSR/RSC probe failed:\nSTDOUT:\n${probeRes.stdout}\nSTDERR:\n${probeRes.stderr}`
      );
      assert.ok(probeRes.stdout.includes("Z13_PROBE_OK"));
    } finally {
      removeDirSafe(tmpApp);
    }
  }
});

test("3. [#Z13] Unvendorized (-u) PostCSS + Tailwind v4 hoisting + nested url() + third-party 'use client' parity", () => {
  const tmpApp = createTempDir("tmp-z13-unvendorized-");
  try {
    writeDinouShim(tmpApp);
    stageSyntheticThirdPartyClientPackages(tmpApp);

    fs.mkdirSync(path.join(tmpApp, "src/assets"), { recursive: true });
    fs.mkdirSync(path.join(tmpApp, "src/styles/sub"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify(
        {
          name: "z13-unvendorized-app",
          type: "module",
          dependencies: {
            dinou: "10.0.8",
            react: "^19.3.0",
            "react-dom": "^19.3.0",
            "@acme/ui-esm": "1.0.0",
            "wildcard-ui": "1.0.0",
          },
        },
        null,
        2
      )
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/styles/sub/icon.svg"),
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="4" height="4" fill="#22c55e"/></svg>`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/styles/sub/nested.css"),
      `.z13-u-icon { background-image: url("./icon.svg?v=2#iefix"); }\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/styles.css"),
      `@source "../src";\n@import "tailwindcss";\n@import "./styles/sub/nested.css";\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/layout.tsx"),
      `import type { ReactNode } from "react";\nimport "./styles.css";\nexport default function Layout({ children }: { children: ReactNode }) {\n  return <html><body>{children}</body></html>;\n}\n`
    );
    fs.writeFileSync(
      path.join(tmpApp, "src/page.tsx"),
      `import { AcmeBanner } from "@acme/ui-esm";\nimport { WildcardBadge } from "wildcard-ui/badge";\nexport default function Page() {\n  return <main className="z13-u-icon p-4"><AcmeBanner label="u-mode" /><WildcardBadge tag="u-wc" /></main>;\n}\n`
    );

    const buildRes = spawnSync(
      process.execPath,
      [CLI_PATH, "build:node:esbuild", "-u"],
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
      `[-u] build:node:esbuild -u failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
    );

    const dist3Dir = path.join(tmpApp, ".dinou/dist3");
    const cssFiles = fs.readdirSync(dist3Dir).filter((f) => f.endsWith(".css"));
    assert.ok(cssFiles.length > 0, "[-u] Expected compiled CSS file in .dinou/dist3");
    const css = cssFiles.map((f) => fs.readFileSync(path.join(dist3Dir, f), "utf8")).join("\n");
    const iconMatch = css.match(/url\(["']?(\/[^)"'\s]+\.svg)#iefix["']?\)/);
    assert.ok(iconMatch, "[-u] Expected rewritten hashed SVG URL preserving #iefix");
    assert.ok(
      fs.existsSync(path.join(dist3Dir, iconMatch[1].replace(/^\/+/, ""))),
      `[-u] Emitted SVG asset ${iconMatch[1]} missing in .dinou/dist3`
    );

    const manifestRaw = fs
      .readFileSync(path.join(tmpApp, ".dinou/dist1/react-client-manifest.json"), "utf8")
      .replace(/\\/g, "/");
    assert.ok(manifestRaw.includes("@acme/ui-esm/dist/index.mjs"));
    assert.ok(manifestRaw.includes("wildcard-ui/components/badge.js"));
  } finally {
    removeDirSafe(tmpApp);
  }
});

test("4. [#Z13] Pre-populated clientFiles never poison deps-client-cache.json with node_modules/dinou/* and getMirrorPath never redirects node_modules/ into .dinou/swc/", async () => {
  const tmpApp = createTempDir("tmp-z13-dev-cache-");
  try {
    stageSyntheticThirdPartyClientPackages(tmpApp);
    // Simulate ejected/linked node_modules/dinou/core/{slot.js,link.jsx,client-redirect.jsx}
    const dinouCoreDir = path.join(tmpApp, "node_modules/dinou/core");
    fs.mkdirSync(dinouCoreDir, { recursive: true });
    const fakeSlot = path.join(dinouCoreDir, "slot.js");
    const fakeLink = path.join(dinouCoreDir, "link.jsx");
    const fakeRedirect = path.join(dinouCoreDir, "client-redirect.jsx");
    fs.writeFileSync(fakeSlot, `"use client";\nexport function Slot() { return null; }\n`);
    fs.writeFileSync(fakeLink, `"use client";\nexport function Link() { return null; }\n`);
    fs.writeFileSync(fakeRedirect, `"use client";\nexport function ClientRedirect() { return null; }\n`);

    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify(
        {
          name: "z13-dev-cache-app",
          type: "module",
          dependencies: {
            dinou: "file:./dinou",
            react: "^19.3.0",
            "react-dom": "^19.3.0",
            "@acme/ui-esm": "1.0.0",
          },
        },
        null,
        2
      )
    );

    // 1. Mimic dinou/node/dev.js: caller pre-populates clientFiles with dinou's core files before calling scanner
    const prePopulated = new Set([
      path.resolve(fakeSlot),
      path.resolve(fakeLink),
      path.resolve(fakeRedirect),
    ]);
    await scanProjectDependenciesForClientComponentsAsync(tmpApp, prePopulated, useClientRegex);

    const cacheFile = path.join(tmpApp, ".dinou/deps-client-cache.json");
    assert.ok(fs.existsSync(cacheFile), "Expected .dinou/deps-client-cache.json to be created");
    const cacheData = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    const cachedNorm = (cacheData.clientFiles || []).map((p) => p.replace(/\\/g, "/"));
    assert.ok(
      cachedNorm.some((p) => p.endsWith("node_modules/@acme/ui-esm/dist/index.mjs")),
      `Expected third-party @acme/ui-esm in cache, got: ${cachedNorm.join(", ")}`
    );
    assert.equal(
      cachedNorm.some((p) => p.includes("/node_modules/dinou/")),
      false,
      `Cache MUST NOT be poisoned with node_modules/dinou/* entries, got: ${cachedNorm.join(", ")}`
    );

    // 2. Subsequent caller (like getEsbuildEntries) reading cache must NOT receive node_modules/dinou/*
    const secondCallerSet = new Set();
    await scanProjectDependenciesForClientComponentsAsync(tmpApp, secondCallerSet, useClientRegex);
    const secondNorm = Array.from(secondCallerSet).map((p) => p.replace(/\\/g, "/"));
    assert.equal(
      secondNorm.some((p) => p.includes("/node_modules/dinou/")),
      false,
      `Subsequent scanner call leaked node_modules/dinou/*: ${secondNorm.join(", ")}`
    );

    // 3. Same guarantee for sync scanner
    fs.rmSync(cacheFile, { force: true });
    const syncPrePopulated = new Set([
      path.resolve(fakeSlot),
      path.resolve(fakeLink),
      path.resolve(fakeRedirect),
    ]);
    scanProjectDependenciesForClientComponents(tmpApp, syncPrePopulated, useClientRegex);
    const syncCacheData = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    const syncCachedNorm = (syncCacheData.clientFiles || []).map((p) => p.replace(/\\/g, "/"));
    assert.equal(
      syncCachedNorm.some((p) => p.includes("/node_modules/dinou/")),
      false,
      `Sync scanner poisoned cache with node_modules/dinou/*: ${syncCachedNorm.join(", ")}`
    );

    // 4. getMirrorPath() MUST mirror src/ files to .dinou/swc/src/..., but NEVER redirect node_modules/ or .dinou/
    const srcComponent = path.join(tmpApp, "src/Counter.tsx");
    const srcMirror = getMirrorPath(srcComponent, tmpApp).replace(/\\/g, "/");
    assert.ok(
      srcMirror.endsWith("/.dinou/swc/src/Counter.js"),
      `Expected src/Counter.tsx to mirror into .dinou/swc/src/Counter.js, got: ${srcMirror}`
    );

    const depEsm = path.join(tmpApp, "node_modules/@acme/ui-esm/dist/index.mjs");
    const depEsmMirror = getMirrorPath(depEsm, tmpApp).replace(/\\/g, "/");
    assert.equal(
      depEsmMirror.includes("/.dinou/swc/"),
      false,
      `node_modules/ third-party component MUST NOT be redirected to .dinou/swc/, got: ${depEsmMirror}`
    );
    assert.equal(path.resolve(depEsmMirror), path.resolve(depEsm));

    const linkMirror = getMirrorPath(fakeLink, tmpApp).replace(/\\/g, "/");
    assert.equal(
      linkMirror.includes("/.dinou/swc/"),
      false,
      `node_modules/dinou/core/link.jsx MUST NOT be redirected to .dinou/swc/, got: ${linkMirror}`
    );

    const internalOut = path.join(tmpApp, ".dinou/public/main.js");
    const internalMirror = getMirrorPath(internalOut, tmpApp).replace(/\\/g, "/");
    assert.equal(
      internalMirror.includes("/.dinou/swc/"),
      false,
      `.dinou/ output path MUST NOT be redirected to .dinou/swc/, got: ${internalMirror}`
    );
  } finally {
    removeDirSafe(tmpApp);
  }
});
