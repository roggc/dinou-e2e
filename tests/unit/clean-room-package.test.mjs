// tests/unit/clean-room-package.test.mjs
// Series Z — Phase 3 — Stage 2 (Check #Z12):
// Clean-Room Tarball Packaging & Distribution Audit (Zero-Hoisting Install in os.tmpdir()).
// Verifies:
// 1. Real `npm pack` tarball integrity: every path declared in `main`, `types`, `bin`, `exports`,
//    and `dinou/package.json#imports` exists inside the tarball; zero junk files (.git, .dinou,
//    .env*, test-results, node_modules); `dinou/cli.js` has `#!/usr/bin/env node` with LF endings.
// 2. Static bare-import audit across `dinou/` ensuring no runtime/CLI module accidentally depends
//    on undeclared host-repo devDependencies.
// 3. True zero-hoisting clean-room workspace in `os.tmpdir()` (strictly outside `dinou-e2e` so
//    Node CANNOT walk up to `dinou-e2e/node_modules`): installs the unpacked tarball + strictly
//    `react`, `react-dom`, and Dinou's declared non-vendored dependencies, verifies all `"exports"`
//    subpaths (`dinou`, `dinou/server`, `dinou/config`, `dinou/adapters/*`), executes `dinou typegen`
//    and `dinou build:node:esbuild` through the `.bin/dinou` CLI shim, and serves live SSR,
//    CSS Modules, dynamic routes, and `POST /____server_function____` (`200 OK`).
// 4. Direct tarball integrity audit on `./dinou.tgz` when present at workspace root.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { builtinModules } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");
const IS_WIN = process.platform === "win32";
const NPM_BIN = IS_WIN ? "npm.cmd" : "npm";
const SWC_CACHE_DIR = path.join(REPO_ROOT, ".dinou", ".swc-cache");

const EJECTED_DINOU_DIR = path.resolve(REPO_ROOT, "dinou");
const INSTALLED_PKG_DIR = path.resolve(REPO_ROOT, "node_modules", "dinou");
const IS_EJECTED = fs.existsSync(path.join(EJECTED_DINOU_DIR, "cli.js"));
const DINOU_ROOT = IS_EJECTED
  ? EJECTED_DINOU_DIR
  : fs.existsSync(path.join(INSTALLED_PKG_DIR, "dinou", "cli.js"))
    ? path.join(INSTALLED_PKG_DIR, "dinou")
    : INSTALLED_PKG_DIR;

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith("node:") ? m.slice(5) : `node:${m}`)),
]);

function spawnBinSync(binPath, args, opts = {}) {
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(binPath)) {
    return spawnSync(process.env.ComSpec || "cmd.exe", ["/d", "/c", binPath, ...args], opts);
  }
  return spawnSync(binPath, args, opts);
}

function spawnBin(binPath, args, opts = {}) {
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(binPath)) {
    return spawn(process.env.ComSpec || "cmd.exe", ["/d", "/c", binPath, ...args], opts);
  }
  return spawn(binPath, args, opts);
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

function httpRequest({ port, method = "GET", reqPath, headers = {}, body = null, timeoutMs = 10000 }) {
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
    if (body !== null) req.write(body);
    req.end();
  });
}

async function waitForServerReady(port, child, getLogs, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Clean-room server exited early (code=${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await httpRequest({ port, reqPath: "/", timeoutMs: 2000 });
      if (res.status === 200) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for clean-room server on port ${port}:\n${getLogs()}`);
}

function prefixExportsWithDinou(exportsObj) {
  const out = {};
  for (const [k, v] of Object.entries(exportsObj || {})) {
    if (typeof v === "string") {
      out[k] = "./dinou/" + v.replace(/^\.\//, "");
    } else if (v && typeof v === "object") {
      const nested = {};
      for (const [cond, target] of Object.entries(v)) {
        nested[cond] =
          typeof target === "string"
            ? "./dinou/" + target.replace(/^\.\//, "")
            : target;
      }
      out[k] = nested;
    }
  }
  return out;
}

function listTarballEntries(tgzPath) {
  const res = spawnSync("tar", ["-tzf", tgzPath], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(
    res.status,
    0,
    `tar -tzf failed for ${tgzPath}:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
  );
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function readTarballFile(tgzPath, entryPath) {
  const res = spawnSync("tar", ["-xOf", tgzPath, entryPath], {
    encoding: "utf8",
    timeout: 60_000,
  });
  assert.equal(
    res.status,
    0,
    `tar -xOf ${entryPath} failed for ${tgzPath}:\nSTDERR:\n${res.stderr}`
  );
  return res.stdout;
}

function verifyTarballStructure(tgzPath, label) {
  const entries = listTarballEntries(tgzPath);
  const entrySet = new Set(entries);
  assert.ok(entries.length > 50, `[${label}] Tarball unexpectedly small (${entries.length} entries)`);
  assert.ok(entrySet.has("package/package.json"), `[${label}] Missing package/package.json`);

  const rootPkg = JSON.parse(readTarballFile(tgzPath, "package/package.json"));
  assert.equal(rootPkg.name, "dinou", `[${label}] Published package name must be "dinou"`);
  assert.equal(rootPkg.type, "module", `[${label}] Published package type must be "module"`);

  // Every declared main, types, bin & exports entry must exist inside tarball
  const declaredTargets = [];
  if (rootPkg.main) declaredTargets.push(["main", rootPkg.main]);
  if (rootPkg.types) declaredTargets.push(["types", rootPkg.types]);
  for (const [binName, binTarget] of Object.entries(rootPkg.bin || {})) {
    declaredTargets.push([`bin.${binName}`, binTarget]);
  }
  for (const [subpath, target] of Object.entries(rootPkg.exports || {})) {
    if (typeof target === "string") {
      declaredTargets.push([`exports[${subpath}]`, target]);
    } else if (target && typeof target === "object") {
      for (const [cond, condTarget] of Object.entries(target)) {
        if (typeof condTarget === "string") {
          declaredTargets.push([`exports[${subpath}].${cond}`, condTarget]);
        }
      }
    }
  }

  for (const [field, relTarget] of declaredTargets) {
    const tarEntry = "package/" + relTarget.replace(/^\.\//, "");
    assert.ok(
      entrySet.has(tarEntry),
      `[${label}] Declared ${field} -> "${relTarget}" is MISSING from tarball (${tarEntry})!`
    );
  }

  // Required public subpaths must be exported
  for (const requiredSubpath of [
    ".",
    "./env",
    "./server",
    "./config",
    "./adapters/node",
    "./adapters/bun",
    "./adapters/deno",
    "./adapters/cloudflare",
    "./adapters/netlify",
  ]) {
    assert.ok(
      Object.prototype.hasOwnProperty.call(rootPkg.exports || {}, requiredSubpath),
      `[${label}] Missing required exports subpath "${requiredSubpath}"`
    );
  }

  // Verify inner dinou/package.json #imports vendored defaults exist in tarball
  if (entrySet.has("package/dinou/package.json")) {
    const innerPkg = JSON.parse(readTarballFile(tgzPath, "package/dinou/package.json"));
    for (const [impKey, impVal] of Object.entries(innerPkg.imports || {})) {
      const defTarget = typeof impVal === "string" ? impVal : impVal?.default;
      if (typeof defTarget === "string" && defTarget.startsWith("./")) {
        const tarEntry = "package/dinou/" + defTarget.replace(/^\.\//, "");
        assert.ok(
          entrySet.has(tarEntry),
          `[${label}] Declared dinou/package.json imports["${impKey}"].default -> "${defTarget}" is MISSING from tarball (${tarEntry})!`
        );
      }
    }
  }

  // Verify CLI bin shebang and LF line endings (CRLF breaks POSIX /usr/bin/env node!)
  const cliEntry = "package/" + String(rootPkg.bin?.dinou || "./dinou/cli.js").replace(/^\.\//, "");
  const cliSrc = readTarballFile(tgzPath, cliEntry);
  assert.ok(
    cliSrc.startsWith("#!/usr/bin/env node\n"),
    `[${label}] ${cliEntry} MUST start with Unix LF shebang "#!/usr/bin/env node\\n" (CRLF breaks Linux/macOS npx dinou!)`
  );
  assert.ok(
    !cliSrc.includes("\r\n"),
    `[${label}] ${cliEntry} contains Windows CRLF line endings; prepack must normalize to LF`
  );

  // Zero junk files inside tarball
  const junk = entries.filter((e) =>
    /(^|\/)(\.git|\.dinou|test-results|playwright-report|node_modules|\.env(\.[^/]+)?|\.DS_Store)$/.test(
      e
    ) ||
    /(^|\/)(\.git|\.dinou|test-results|playwright-report|node_modules)\//.test(e)
  );
  assert.deepEqual(
    junk,
    [],
    `[${label}] Tarball contains unintended junk files: ${junk.slice(0, 10).join(", ")}`
  );

  return { rootPkg, entries };
}

function packDinouIntoTempTarball(packWorkDir) {
  let pkgSourceDir;
  if (!IS_EJECTED && fs.existsSync(path.join(INSTALLED_PKG_DIR, "package.json"))) {
    const installedPkg = JSON.parse(
      fs.readFileSync(path.join(INSTALLED_PKG_DIR, "package.json"), "utf8")
    );
    if (installedPkg.name === "dinou") {
      pkgSourceDir = path.join(packWorkDir, "pkg-src");
      fs.cpSync(INSTALLED_PKG_DIR, pkgSourceDir, {
        recursive: true,
        filter: (src) => {
          const base = path.basename(src);
          return base !== "node_modules" && base !== ".git" && base !== ".dinou";
        },
      });
    }
  }

  if (!pkgSourceDir) {
    // Ejected mode: stage a faithful published-layout `dinou` package from live `./dinou`
    pkgSourceDir = path.join(packWorkDir, "pkg-src");
    const innerDinouDir = path.join(pkgSourceDir, "dinou");
    fs.mkdirSync(innerDinouDir, { recursive: true });
    fs.cpSync(DINOU_ROOT, innerDinouDir, {
      recursive: true,
      filter: (src) => {
        const base = path.basename(src);
        return base !== "node_modules" && base !== ".git" && base !== ".dinou";
      },
    });
    // Normalize dinou/cli.js to LF exactly as published `prepack` script does
    const stagedCliPath = path.join(innerDinouDir, "cli.js");
    const rawCli = fs.readFileSync(stagedCliPath, "utf8");
    if (rawCli.includes("\r")) {
      fs.writeFileSync(stagedCliPath, rawCli.replace(/\r\n?/g, "\n"), "utf8");
    }

    const innerPkg = JSON.parse(fs.readFileSync(path.join(DINOU_ROOT, "package.json"), "utf8"));
    const rootPkg = {
      name: "dinou",
      version: innerPkg.version,
      type: "module",
      main: "./dinou/index.js",
      bin: { dinou: "./dinou/cli.js" },
      exports: prefixExportsWithDinou(innerPkg.exports),
      types: "./dinou/index.d.ts",
      dependencies: innerPkg.dependencies || {},
      peerDependencies: innerPkg.peerDependencies || {},
    };
    fs.writeFileSync(
      path.join(pkgSourceDir, "package.json"),
      JSON.stringify(rootPkg, null, 2)
    );
  }

  const packDest = path.join(packWorkDir, "packed");
  const npmCacheDir = path.join(packWorkDir, "npm-cache");
  fs.mkdirSync(packDest, { recursive: true });
  fs.mkdirSync(npmCacheDir, { recursive: true });
  const packRes = spawnBinSync(
    NPM_BIN,
    ["pack", "--pack-destination", packDest],
    {
      cwd: pkgSourceDir,
      encoding: "utf8",
      env: {
        ...process.env,
        npm_config_cache: npmCacheDir,
      },
      timeout: 120_000,
    }
  );
  assert.equal(
    packRes.status,
    0,
    `npm pack failed:\nSTDOUT:\n${packRes.stdout}\nSTDERR:\n${packRes.stderr}`
  );
  const tgzFiles = fs.readdirSync(packDest).filter((f) => f.endsWith(".tgz"));
  assert.equal(tgzFiles.length, 1, `Expected 1 .tgz from npm pack, found: ${tgzFiles.join(", ")}`);
  return path.join(packDest, tgzFiles[0]);
}

function copyPackageClosure(sourceNodeModules, targetNodeModules, rootPackageNames) {
  const visited = new Set();
  const queue = [...rootPackageNames];

  while (queue.length > 0) {
    const pkgName = queue.shift();
    if (!pkgName || visited.has(pkgName)) continue;
    const srcPkgDir = path.join(sourceNodeModules, ...pkgName.split("/"));
    if (!fs.existsSync(srcPkgDir)) continue;
    visited.add(pkgName);

    const dstPkgDir = path.join(targetNodeModules, ...pkgName.split("/"));
    fs.mkdirSync(path.dirname(dstPkgDir), { recursive: true });
    fs.cpSync(srcPkgDir, dstPkgDir, {
      recursive: true,
      dereference: true,
      filter: (s) => path.basename(s) !== ".bin",
    });

    const pkgJsonPath = path.join(srcPkgDir, "package.json");
    if (fs.existsSync(pkgJsonPath)) {
      try {
        const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
        const nextDeps = [
          ...Object.keys(pkg.dependencies || {}),
          ...Object.keys(pkg.optionalDependencies || {}),
        ];
        for (const dep of nextDeps) {
          if (!visited.has(dep)) queue.push(dep);
        }
      } catch {}
    }
  }

  return visited;
}

function createBinShims(cleanRoomDir) {
  const binDir = path.join(cleanRoomDir, "node_modules", ".bin");
  fs.mkdirSync(binDir, { recursive: true });
  const posixShim = path.join(binDir, "dinou");
  fs.writeFileSync(
    posixShim,
    `#!/bin/sh\nexec node "$(dirname "$0")/../dinou/dinou/cli.js" "$@"\n`,
    { encoding: "utf8", mode: 0o755 }
  );
  if (IS_WIN) {
    const cmdShim = path.join(binDir, "dinou.cmd");
    fs.writeFileSync(
      cmdShim,
      `@ECHO off\r\nnode "%~dp0\\..\\dinou\\dinou\\cli.js" %*\r\n`,
      "utf8"
    );
    return cmdShim;
  }
  return posixShim;
}

function collectJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (
        entry.name === "compiled" ||
        entry.name === "scripts" ||
        entry.name === "node_modules" ||
        entry.name === "shims"
      ) {
        continue;
      }
      collectJsFiles(full, out);
    } else if (/\.(?:m?js|jsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

test("1. [#Z12] Tarball packaging integrity (npm pack, exports/bin/types/imports, LF cli shebang, zero junk) & bare-import dependency audit", () => {
  const packWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), "dinou-z12-pack-"));
  try {
    const tgzPath = packDinouIntoTempTarball(packWorkDir);
    const { rootPkg } = verifyTarballStructure(tgzPath, "live npm pack");

    // Static bare-import audit across dinou/ runtime & CLI source files
    const innerPkg = JSON.parse(fs.readFileSync(path.join(DINOU_ROOT, "package.json"), "utf8"));
    const allowedBare = new Set([
      ...Object.keys(rootPkg.dependencies || {}),
      ...Object.keys(rootPkg.peerDependencies || {}),
      ...Object.keys(innerPkg.dependencies || {}),
      ...Object.keys(innerPkg.peerDependencies || {}),
      ...Object.keys(innerPkg.imports || {}),
      "dinou",
      // Optional runtime/adapter packages loaded lazily only in specific targets or optional modes
      "bun",
      "wrangler",
      "typescript",
      "@netlify/functions",
      "cloudflare:workers",
      "postject",
    ]);

    const jsFiles = collectJsFiles(DINOU_ROOT);
    const undeclared = [];
    // Match static ESM imports (import ... from "pkg") at line start so string templates/generated code aren't false positives
    const staticImportRe = /^\s*import\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/gm;

    for (const file of jsFiles) {
      const src = fs.readFileSync(file, "utf8");
      let m;
      while ((m = staticImportRe.exec(src)) !== null) {
        const spec = m[1];
        if (
          spec.startsWith(".") ||
          spec.startsWith("/") ||
          spec.startsWith("node:") ||
          spec.startsWith("http:") ||
          spec.startsWith("https:") ||
          spec.startsWith("data:") ||
          spec.startsWith("file:") ||
          spec.includes("${")
        ) {
          continue;
        }
        if (spec.startsWith("#")) {
          if (!Object.prototype.hasOwnProperty.call(innerPkg.imports || {}, spec)) {
            undeclared.push(`${path.relative(DINOU_ROOT, file)} -> ${spec} (missing in imports)`);
          }
          continue;
        }
        const pkgName = spec.startsWith("@")
          ? spec.split("/").slice(0, 2).join("/")
          : spec.split("/")[0];
        if (NODE_BUILTINS.has(pkgName) || allowedBare.has(pkgName) || allowedBare.has(spec)) {
          continue;
        }
        undeclared.push(`${path.relative(DINOU_ROOT, file)} -> ${spec}`);
      }
    }

    assert.deepEqual(
      undeclared,
      [],
      `Found static bare imports in dinou/ NOT declared in dependencies/peerDependencies/imports:\n${undeclared.join("\n")}`
    );
  } finally {
    removeDirSafe(packWorkDir);
  }
});

test("2. [#Z12] Zero-hoisting clean-room install in os.tmpdir() (only react, react-dom & dinou): exports subpaths, bin CLI typegen, build:node:esbuild, SSR, CSS Modules & Server Function", async () => {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dinou-z12-cleanroom-"));
  const cleanRoomDir = path.join(workRoot, "virgin-app");
  let serverChild = null;
  try {
    // Prove cleanRoomDir is strictly OUTSIDE dinou-e2e so Node cannot walk up to dinou-e2e/node_modules
    const relFromRepo = path.relative(REPO_ROOT, cleanRoomDir);
    assert.ok(
      relFromRepo.startsWith("..") || path.isAbsolute(relFromRepo),
      `cleanRoomDir (${cleanRoomDir}) must live outside REPO_ROOT (${REPO_ROOT})`
    );

    const tgzPath = packDinouIntoTempTarball(path.join(workRoot, "pack"));
    const cleanNodeModules = path.join(cleanRoomDir, "node_modules");
    const dinouTargetDir = path.join(cleanNodeModules, "dinou");
    fs.mkdirSync(dinouTargetDir, { recursive: true });

    // Extract real packed tarball into cleanRoomDir/node_modules/dinou
    const extractRes = spawnSync(
      "tar",
      ["-xzf", tgzPath, "-C", dinouTargetDir, "--strip-components=1"],
      { encoding: "utf8", timeout: 60_000 }
    );
    assert.equal(
      extractRes.status,
      0,
      `Failed extracting tarball:\nSTDOUT:\n${extractRes.stdout}\nSTDERR:\n${extractRes.stderr}`
    );

    // Populate ONLY react, react-dom, and Dinou's own declared `dependencies` closure
    // (faithfully matching `npm install dinou react react-dom` while strictly excluding
    // all host-repo devDependencies like typescript, wrangler, @playwright/test, express, etc.).
    const rootPkg = JSON.parse(
      fs.readFileSync(path.join(dinouTargetDir, "package.json"), "utf8")
    );
    const declaredDinouDeps = Object.keys(rootPkg.dependencies || {});

    const copied = copyPackageClosure(
      path.join(REPO_ROOT, "node_modules"),
      cleanNodeModules,
      ["react", "react-dom", ...declaredDinouDeps]
    );

    // Explicitly assert zero leakage of host-only packages into cleanRoomDir/node_modules
    // (Note: express, compression & @types/node are real transitive deps of dinou's webpack-dev-server)
    for (const forbiddenHostPkg of [
      "typescript",
      "@playwright/test",
      "wrangler",
      "@types/react",
      "@types/react-dom",
      "jotai-wrapper",
      "react-enhanced-suspense",
    ]) {
      assert.equal(
        fs.existsSync(path.join(cleanNodeModules, ...forbiddenHostPkg.split("/"))),
        false,
        `Host devDependency "${forbiddenHostPkg}" must NOT exist in clean-room node_modules (copied=${copied.size})`
      );
    }

    const binPath = createBinShims(cleanRoomDir);

    // Create minimal virgin Dinou app (zero ./dinou directory!)
    fs.writeFileSync(
      path.join(cleanRoomDir, "package.json"),
      JSON.stringify(
        {
          name: "z12-virgin-app",
          private: true,
          type: "module",
          dependencies: {
            dinou: rootPkg.version,
            react: "~19.3.1",
            "react-dom": "~19.3.1",
          },
        },
        null,
        2
      )
    );

    fs.mkdirSync(path.join(cleanRoomDir, "src", "items", "[id]"), { recursive: true });
    fs.writeFileSync(
      path.join(cleanRoomDir, "src", "card.module.css"),
      `.card {\n  padding: 12px;\n  border: 1px solid #333;\n}\n`
    );
    fs.writeFileSync(
      path.join(cleanRoomDir, "src", "actions.ts"),
      `"use server";\nexport async function pingCleanRoom(input: string) {\n  return { ok: true, echoed: \`CLEAN_ROOM_SF:\${input}\` };\n}\n`
    );
    fs.writeFileSync(
      path.join(cleanRoomDir, "src", "ActionTrigger.tsx"),
      `"use client";\nimport { pingCleanRoom } from "./actions";\nexport default function ActionTrigger() {\n  return <button onClick={() => pingCleanRoom("hi")}>Ping</button>;\n}\n`
    );
    fs.writeFileSync(
      path.join(cleanRoomDir, "src", "layout.tsx"),
      `import type { ReactNode } from "react";\nexport default function Layout({ children }: { children: ReactNode }) {\n  return (\n    <html lang="en">\n      <head><title>Z12 Clean Room</title></head>\n      <body>{children}</body>\n    </html>\n  );\n}\n`
    );
    fs.writeFileSync(
      path.join(cleanRoomDir, "src", "page.tsx"),
      `import { Link } from "dinou";\nimport styles from "./card.module.css";\nimport ActionTrigger from "./ActionTrigger";\nexport default function Home() {\n  return (\n    <main className={styles.card}>\n      <div>Z12_CLEAN_ROOM_HOME_OK</div>\n      <Link href="/items/42">Item 42</Link>\n      <ActionTrigger />\n    </main>\n  );\n}\n`
    );
    fs.writeFileSync(
      path.join(cleanRoomDir, "src", "items", "[id]", "page_functions.ts"),
      `export function dynamic() { return true; }\n`
    );
    fs.writeFileSync(
      path.join(cleanRoomDir, "src", "items", "[id]", "page.tsx"),
      `export default function ItemPage({ params }: { params: { id: string } }) {\n  return <main>{\`Z12_ITEM_ID=\${params.id}\`}</main>;\n}\n`
    );

    // 2A. Verify EVERY declared `exports` subpath resolves & imports cleanly from virgin workspace
    const exportsProbePath = path.join(cleanRoomDir, "_probe_exports.mjs");
    fs.writeFileSync(
      exportsProbePath,
      `import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

// "dinou" re-exports JSX client components (Link, ClientRedirect) bundled by Dinou, so verify exports resolution + file existence
const resolvedDinouMain = fileURLToPath(import.meta.resolve("dinou"));
assert.ok(fs.existsSync(resolvedDinouMain), "dinou main export must resolve to existing file");
assert.ok(
  resolvedDinouMain.replace(/\\\\/g, "/").includes("/node_modules/dinou/dinou/index.js"),
  "dinou resolved to unexpected path: " + resolvedDinouMain
);

const dinouServer = await import("dinou/server");
assert.equal(typeof dinouServer.getContext, "function", "dinou/server must export getContext");
assert.equal(typeof dinouServer.revalidateTag, "function", "dinou/server must export revalidateTag");
assert.equal(typeof dinouServer.DinouCacheSlot, "function", "dinou/server must export DinouCacheSlot");
assert.equal(typeof dinouServer.RedisStorage, "function", "dinou/server must export RedisStorage");

const dinouConfig = await import("dinou/config");
assert.equal(typeof dinouConfig.defineConfig, "function", "dinou/config must export defineConfig");

const bunAdapter = await import("dinou/adapters/bun");
assert.equal(typeof bunAdapter.fetch, "function", "dinou/adapters/bun must export fetch");

const denoAdapter = await import("dinou/adapters/deno");
assert.equal(typeof denoAdapter.fetch, "function", "dinou/adapters/deno must export fetch");

const cfAdapter = await import("dinou/adapters/cloudflare");
assert.equal(typeof cfAdapter.default?.fetch, "function", "dinou/adapters/cloudflare must export default.fetch");

const netlifyAdapter = await import("dinou/adapters/netlify");
assert.equal(typeof netlifyAdapter.default, "function", "dinou/adapters/netlify must export default handler");

// dinou/adapters/node auto-starts a server on import, so verify exports resolution + file existence
const resolvedNodeAdapter = fileURLToPath(import.meta.resolve("dinou/adapters/node"));
assert.ok(fs.existsSync(resolvedNodeAdapter), "dinou/adapters/node must resolve to existing file");
assert.ok(
  resolvedNodeAdapter.replace(/\\\\/g, "/").includes("/node_modules/dinou/dinou/adapters/node.js"),
  "dinou/adapters/node resolved to unexpected path: " + resolvedNodeAdapter
);

console.log("Z12_EXPORTS_OK");
`
    );
    const exportsRes = spawnSync(process.execPath, [exportsProbePath], {
      cwd: cleanRoomDir,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(
      exportsRes.status,
      0,
      `Clean-room exports probe failed:\nSTDOUT:\n${exportsRes.stdout}\nSTDERR:\n${exportsRes.stderr}`
    );
    assert.ok(exportsRes.stdout.includes("Z12_EXPORTS_OK"));

    // 2B. Execute `dinou typegen` through the `.bin/dinou` CLI shim
    const typegenRes = spawnBinSync(binPath, ["typegen"], {
      cwd: cleanRoomDir,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(
      typegenRes.status,
      0,
      `Clean-room bin 'dinou typegen' failed:\nSTDOUT:\n${typegenRes.stdout}\nSTDERR:\n${typegenRes.stderr}`
    );
    const routesDtsPath = path.join(cleanRoomDir, ".dinou", "types", "routes.d.ts");
    assert.ok(fs.existsSync(routesDtsPath), "Expected .dinou/types/routes.d.ts from dinou typegen");
    const routesDts = fs.readFileSync(routesDtsPath, "utf8");
    assert.ok(
      routesDts.includes("/items/[id]"),
      `Expected generated routes.d.ts to include "/items/[id]"\n${routesDts}`
    );

    // 2C. Execute `dinou build:node:esbuild` through `.bin/dinou` in the virgin app
    const buildRes = spawnBinSync(binPath, ["build:node:esbuild"], {
      cwd: cleanRoomDir,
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
      `Clean-room bin 'dinou build:node:esbuild' failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
    );
    assert.ok(
      fs.existsSync(path.join(cleanRoomDir, ".dinou", "node", "server.mjs")),
      "Expected compiled .dinou/node/server.mjs in clean-room workspace"
    );

    // 2D. Boot live server via `.bin/dinou start:node:esbuild` (exercises bin + dinou/adapters/node!)
    const port = await getFreePort();
    const serverLogs = [];
    serverChild = spawnBin(binPath, ["start:node:esbuild"], {
      cwd: cleanRoomDir,
      env: {
        ...process.env,
        NODE_ENV: "production",
        PORT: String(port),
        HOST: "127.0.0.1",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    serverChild.stdout.on("data", (d) => serverLogs.push(d.toString("utf8")));
    serverChild.stderr.on("data", (d) => serverLogs.push(d.toString("utf8")));
    const getLogs = () => serverLogs.join("");

    await waitForServerReady(port, serverChild, getLogs);

    const homeRes = await httpRequest({ port, reqPath: "/" });
    assert.equal(homeRes.status, 200);
    assert.ok(homeRes.body.includes("Z12_CLEAN_ROOM_HOME_OK"), "Home SSR missing expected text");
    assert.ok(homeRes.body.includes('href="/items/42"'), "Home SSR missing <Link> anchor from dinou");
    const classMatch = homeRes.body.match(/<main class="([^"]+)">/);
    assert.ok(
      classMatch && classMatch[1].length > 0 && classMatch[1] !== "card",
      `Home SSR missing hashed scoped CSS Module class; got: ${classMatch?.[0]}`
    );

    const itemRes = await httpRequest({ port, reqPath: "/items/42" });
    assert.equal(itemRes.status, 200);
    assert.ok(itemRes.body.includes("Z12_ITEM_ID=42"), "Dynamic route /items/42 missing param");

    const sfBody = JSON.stringify({
      id: "file:///src/actions.ts#pingCleanRoom",
      args: ["virgin-pkg"],
    });
    const sfRes = await httpRequest({
      port,
      method: "POST",
      reqPath: "/____server_function____",
      headers: {
        origin: `http://127.0.0.1:${port}`,
        "content-type": "application/json",
        "x-server-function-call": "1",
        "content-length": String(Buffer.byteLength(sfBody)),
      },
      body: sfBody,
    });
    assert.equal(
      sfRes.status,
      200,
      `Clean-room Server Function failed (${sfRes.status}): ${sfRes.body}`
    );
    assert.ok(
      sfRes.body.includes("CLEAN_ROOM_SF:virgin-pkg"),
      `Clean-room Server Function body missing payload: ${sfRes.body}`
    );
  } finally {
    killProcessTree(serverChild);
    removeDirSafe(workRoot);
  }
});

test("3. [#Z12] Local ./dinou.tgz tarball audit (when present in workspace root)", (t) => {
  const localTgz = path.join(REPO_ROOT, "dinou.tgz");
  if (!fs.existsSync(localTgz)) {
    t.skip("No ./dinou.tgz present in workspace root");
    return;
  }
  verifyTarballStructure(localTgz, "./dinou.tgz");
});
