// tests/unit/dev-directive-and-structure-restart.test.mjs
// Verifies `needsClientBundlerRestart = true` -> `clientBundlerHandle.restart()` live dev workflows:
//   1. Live `"use client"` directive flip (Server Component -> `"use client"` -> back to Server Component)
//   2. Live `"use server"` directive flip (plain module -> `"use server"` -> back to plain module)
//   3. Live Client Component named export addition (`exportsChanged` -> bundler restart)
//   4. Live Client Component file creation (`add`) and deletion (`unlink`) without crashing
//   5. Live route creation (`src/live-added-route/page.tsx`) and deletion (`unlink` + `rmdir`)

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { spawn, spawnSync } from "node:child_process";

const REPO_ROOT = process.cwd();
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(
        path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js")
      )
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");

const CLI_PATH = path.join(DINOU_ROOT, "cli.js");

function removeDirSafe(dirPath) {
  try {
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 80,
    });
  } catch {}
}

function createFixtureDir(prefix) {
  const inRepoTmpBase = path.join(REPO_ROOT, ".dinou");
  try {
    fs.mkdirSync(inRepoTmpBase, { recursive: true });
    return fs.mkdtempSync(path.join(inRepoTmpBase, prefix));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }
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
        version: "10.0.13",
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

async function getFreePortPair() {
  const getPort = () =>
    new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => {
        const { port } = srv.address();
        srv.close((err) => (err ? reject(err) : resolve(port)));
      });
      srv.on("error", reject);
    });
  const port = await getPort();
  let hmrPort = await getPort();
  while (hmrPort === port) {
    hmrPort = await getPort();
  }
  return { port, hmrPort };
}

function killProcessTree(child) {
  if (!child) return;
  if (child.exitCode === null && child.pid) {
    try {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(child.pid), "/f", "/t"], {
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

async function waitForCondition(fn, timeoutMs = 45000, intervalMs = 200, label = "condition") {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fn();
      if (res) return res;
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timeout (${timeoutMs}ms) waiting for ${label}${lastErr ? ` (last error: ${lastErr.message})` : ""}`
  );
}

function writeFileWithFreshMtime(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  const future = new Date(Date.now() + 100);
  try {
    fs.utimesSync(filePath, future, future);
  } catch {}
}

/**
 * Extracts client chunk URLs referenced by Flight `I[...]` lines in an RSC payload,
 * including React 19 outlined string rows (e.g. `4:"/flip-widget-9c81a6f6.js"` + `5:I["$4",...]`)
 * as well as Webpack chunk arrays (`1:I["./src/foo.tsx",["client1","client1.js"],"default"]`).
 */
function extractClientChunkUrlsFromRsc(rscText) {
  const stringRows = new Map();
  const lines = rscText.split(/\r?\n/);
  for (const line of lines) {
    const strMatch = line.match(/^([0-9a-f]+):("(?:[^"\\]|\\.)*")$/i);
    if (strMatch) {
      try {
        stringRows.set(`$${strMatch[1]}`, JSON.parse(strMatch[2]));
      } catch {}
    }
  }
  const urls = new Set();
  const addIfJs = (val) => {
    if (
      typeof val === "string" &&
      /\.js(?:\?.*)?$/i.test(val) &&
      !val.startsWith("file://")
    ) {
      urls.add(val.startsWith("/") ? val : "/" + val);
    }
  };
  for (const line of lines) {
    const modMatch = line.match(/^[0-9a-f]+:I(\[.*\])$/i);
    if (!modMatch) continue;
    try {
      const parsed = JSON.parse(modMatch[1]);
      const visit = (item) => {
        if (Array.isArray(item)) {
          for (const sub of item) visit(sub);
        } else if (typeof item === "string") {
          const resolved = stringRows.get(item) ?? item;
          addIfJs(resolved);
        }
      };
      visit(parsed);
    } catch {}
  }
  return Array.from(urls);
}

function createRestartFixtureApp(tmpApp) {
  fs.mkdirSync(path.join(tmpApp, "src"), { recursive: true });
  writeDinouShim(tmpApp);

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "dev-restart-matrix-app", type: "module" }, null, 2)
  );
  fs.writeFileSync(
    path.join(tmpApp, "dinou.config.mjs"),
    `export default { plugins: [] };\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/layout.tsx"),
    `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><title>Dev Restart Matrix</title></head>
      <body>{children}</body>
    </html>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/flip-widget.tsx"),
    `export default function FlipWidget() {
  return <div data-testid="flip-widget">FLIP_SERVER_V1</div>;
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/flip-actions.ts"),
    `export function plainHelper() {
  return "plain-v1";
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/existing-client.tsx"),
    `"use client";
import { useState } from "react";
export default function ExistingClient() {
  const [n] = useState(1);
  return <span data-testid="existing-client">EXISTING_CLIENT_{n}</span>;
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    `import FlipWidget from "./flip-widget";
import ExistingClient from "./existing-client";

export default function HomePage() {
  return (
    <main>
      <h1>RESTART_MATRIX_V1</h1>
      <FlipWidget />
      <ExistingClient />
    </main>
  );
}
`
  );
}

async function runDirectiveAndStructureSuite(bundler) {
  const tmpApp = createFixtureDir(`tmp-dev-restart-${bundler}-`);
  const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
  fs.mkdirSync(swcCacheDir, { recursive: true });

  let devProc = null;
  let logs = "";
  let lastDiag = "";

  try {
    createRestartFixtureApp(tmpApp);
    const { port, hmrPort } = await getFreePortPair();
    const baseUrl = `http://localhost:${port}`;

    devProc = spawn(process.execPath, [CLI_PATH, `dev:${bundler}`], {
      cwd: tmpApp,
      detached: process.platform !== "win32",
      env: {
        ...process.env,
        PORT: String(port),
        HMR_PORT: String(hmrPort),
        SWC_NATIVE_BINDING_CACHE: swcCacheDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    devProc.stdout.on("data", (d) => (logs += d.toString()));
    devProc.stderr.on("data", (d) => (logs += d.toString()));

    const assertAlive = () => {
      if (devProc && devProc.exitCode !== null) {
        throw new Error(
          `dev:${bundler} exited prematurely (code=${devProc.exitCode}):\n${logs.slice(-2500)}`
        );
      }
    };

    // Wait for initial readiness
    await waitForCondition(
      async () => {
        assertAlive();
        const res = await fetch(`${baseUrl}/__DINOU_STATUS_PLAYWRIGHT__`);
        if (!res.ok) return false;
        const json = await res.json();
        return Boolean(json?.isReady);
      },
      45000,
      300,
      `initial dev:${bundler} readiness`
    );

    // Let chokidar finish settling
    await new Promise((r) => setTimeout(r, 400));

    const pagePath = path.join(tmpApp, "src/page.tsx");
    const flipWidgetPath = path.join(tmpApp, "src/flip-widget.tsx");
    const flipActionsPath = path.join(tmpApp, "src/flip-actions.ts");
    const existingClientPath = path.join(tmpApp, "src/existing-client.tsx");
    const addedClientPath = path.join(tmpApp, "src/added-client.tsx");
    const addedRouteDir = path.join(tmpApp, "src/live-added-route");
    const addedRoutePath = path.join(addedRouteDir, "page.tsx");

    const fetchAnyChunkContaining = async (rscText, marker) => {
      const urls = extractClientChunkUrlsFromRsc(rscText);
      const chunksDiag = [];
      for (const u of urls) {
        const res = await fetch(`${baseUrl}${u}`);
        const js = res.ok ? await res.text() : `HTTP_${res.status}`;
        if (res.ok && js.includes(marker)) return true;
        chunksDiag.push(`${u} (status=${res.status}, len=${js.length})`);
      }
      lastDiag = `marker=${marker} | urls=${JSON.stringify(urls)} | chunks=${chunksDiag.join(", ")} | rsc=${rscText.slice(0, 400)}`;
      return false;
    };

    // ------------------------------------------------------------------
    // 1. Live `"use client"` directive flip:
    //    Server Component -> `"use client"` -> back to Server Component
    // ------------------------------------------------------------------
    const initHtml = await (await fetch(`${baseUrl}/`)).text();
    const initRsc = await (await fetch(`${baseUrl}/____rsc_page____/`)).text();
    assert.ok(initHtml.includes("FLIP_SERVER_V1"), `${bundler}: expected initial FLIP_SERVER_V1 in SSR`);
    assert.ok(initRsc.includes("FLIP_SERVER_V1"), `${bundler}: expected initial FLIP_SERVER_V1 inline in RSC`);

    // 1A: Add `"use client"` directive -> triggers clientBundlerHandle.restart()
    writeFileWithFreshMtime(
      flipWidgetPath,
      `"use client";
import { useState } from "react";
export default function FlipWidget() {
  const [label] = useState("FLIP_CLIENT_V2");
  return <div data-testid="flip-widget">{label}</div>;
}
`
    );
    await waitForCondition(
      async () => {
        assertAlive();
        const [htmlRes, rscRes] = await Promise.all([
          fetch(`${baseUrl}/`),
          fetch(`${baseUrl}/____rsc_page____/`),
        ]);
        if (!htmlRes.ok || !rscRes.ok) return false;
        const html = await htmlRes.text();
        const rsc = await rscRes.text();
        if (!html.includes("FLIP_CLIENT_V2")) {
          lastDiag = `html missing FLIP_CLIENT_V2: ${html.slice(0, 400)}`;
          return false;
        }
        // Now it must be a client reference whose emitted JS chunk contains FLIP_CLIENT_V2
        if (rsc.includes("FLIP_CLIENT_V2")) {
          lastDiag = `rsc still inline FLIP_CLIENT_V2: ${rsc.slice(0, 400)}`;
          return false;
        }
        return await fetchAnyChunkContaining(rsc, "FLIP_CLIENT_V2");
      },
      30000,
      300,
      `${bundler} live Server -> "use client" directive flip`
    );

    // 1B: Remove `"use client"` directive -> back to pure Server Component
    writeFileWithFreshMtime(
      flipWidgetPath,
      `export default function FlipWidget() {
  return <div data-testid="flip-widget">FLIP_SERVER_BACK_V3</div>;
}
`
    );
    await waitForCondition(
      async () => {
        assertAlive();
        const [htmlRes, rscRes] = await Promise.all([
          fetch(`${baseUrl}/`),
          fetch(`${baseUrl}/____rsc_page____/`),
        ]);
        if (!htmlRes.ok || !rscRes.ok) return false;
        const html = await htmlRes.text();
        const rsc = await rscRes.text();
        return html.includes("FLIP_SERVER_BACK_V3") && rsc.includes("FLIP_SERVER_BACK_V3");
      },
      30000,
      300,
      `${bundler} live "use client" -> Server Component directive flip`
    );

    // ------------------------------------------------------------------
    // 2. Live `"use server"` directive flip:
    //    plain module -> `"use server"` -> back to plain module
    // ------------------------------------------------------------------
    const callFlipAction = async () => {
      const res = await fetch(`${baseUrl}/____server_function____`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-server-function-call": "1",
        },
        body: JSON.stringify({
          id: "file:///src/flip-actions.ts#flipAction",
          args: [],
        }),
      });
      return { status: res.status, text: await res.text() };
    };

    // 2A: Add `"use server"` directive -> action becomes invocable
    writeFileWithFreshMtime(
      flipActionsPath,
      `"use server";
export async function flipAction() {
  return "sf-flipped-v2";
}
`
    );
    await waitForCondition(
      async () => {
        assertAlive();
        const res = await callFlipAction();
        return res.status === 200 && res.text.includes("sf-flipped-v2");
      },
      30000,
      300,
      `${bundler} live plain -> "use server" directive flip`
    );

    // 2B: Remove `"use server"` directive -> action is revoked
    writeFileWithFreshMtime(
      flipActionsPath,
      `export function plainHelper() {
  return "plain-v3";
}
`
    );
    await waitForCondition(
      async () => {
        assertAlive();
        const res = await callFlipAction();
        return res.status !== 200;
      },
      30000,
      300,
      `${bundler} live "use server" -> plain directive removal`
    );

    // ------------------------------------------------------------------
    // 3. Live `"use client"` export addition (`exportsChanged` -> restart)
    // ------------------------------------------------------------------
    writeFileWithFreshMtime(
      existingClientPath,
      `"use client";
import { useState } from "react";
export default function ExistingClient() {
  const [n] = useState(1);
  return <span data-testid="existing-client">EXISTING_CLIENT_{n}</span>;
}
export function SecondaryClientBadge() {
  return <span data-testid="secondary-badge">NAMED_EXPORT_BADGE_V2</span>;
}
`
    );
    writeFileWithFreshMtime(
      pagePath,
      `import FlipWidget from "./flip-widget";
import ExistingClient, { SecondaryClientBadge } from "./existing-client";

export default function HomePage() {
  return (
    <main>
      <h1>RESTART_MATRIX_V2</h1>
      <FlipWidget />
      <ExistingClient />
      <SecondaryClientBadge />
    </main>
  );
}
`
    );
    await waitForCondition(
      async () => {
        assertAlive();
        const [htmlRes, rscRes] = await Promise.all([
          fetch(`${baseUrl}/`),
          fetch(`${baseUrl}/____rsc_page____/`),
        ]);
        if (!htmlRes.ok || !rscRes.ok) return false;
        const html = await htmlRes.text();
        const rsc = await rscRes.text();
        if (!html.includes("NAMED_EXPORT_BADGE_V2")) {
          lastDiag = `html missing NAMED_EXPORT_BADGE_V2: ${html.slice(0, 400)}`;
          return false;
        }
        return await fetchAnyChunkContaining(rsc, "NAMED_EXPORT_BADGE_V2");
      },
      30000,
      300,
      `${bundler} live client component named export addition`
    );

    // ------------------------------------------------------------------
    // 4. Live Client Component file creation (`add`) and deletion (`unlink`)
    // ------------------------------------------------------------------
    writeFileWithFreshMtime(
      addedClientPath,
      `"use client";
import { useState } from "react";
export default function AddedClient() {
  const [tag] = useState("NEWLY_CREATED_CLIENT_FILE");
  return <div data-testid="added-client">{tag}</div>;
}
`
    );
    writeFileWithFreshMtime(
      pagePath,
      `import FlipWidget from "./flip-widget";
import ExistingClient, { SecondaryClientBadge } from "./existing-client";
import AddedClient from "./added-client";

export default function HomePage() {
  return (
    <main>
      <h1>RESTART_MATRIX_V3</h1>
      <FlipWidget />
      <ExistingClient />
      <SecondaryClientBadge />
      <AddedClient />
    </main>
  );
}
`
    );
    await waitForCondition(
      async () => {
        assertAlive();
        const [htmlRes, rscRes] = await Promise.all([
          fetch(`${baseUrl}/`),
          fetch(`${baseUrl}/____rsc_page____/`),
        ]);
        if (!htmlRes.ok || !rscRes.ok) return false;
        const html = await htmlRes.text();
        const rsc = await rscRes.text();
        if (!html.includes("NEWLY_CREATED_CLIENT_FILE")) return false;
        return await fetchAnyChunkContaining(rsc, "NEWLY_CREATED_CLIENT_FILE");
      },
      30000,
      300,
      `${bundler} live client component file creation (add)`
    );

    // Now remove import from page.tsx AND unlink added-client.tsx together!
    writeFileWithFreshMtime(
      pagePath,
      `import FlipWidget from "./flip-widget";
import ExistingClient, { SecondaryClientBadge } from "./existing-client";

export default function HomePage() {
  return (
    <main>
      <h1>AFTER_CLIENT_UNLINK_V4</h1>
      <FlipWidget />
      <ExistingClient />
      <SecondaryClientBadge />
    </main>
  );
}
`
    );
    fs.unlinkSync(addedClientPath);

    await waitForCondition(
      async () => {
        assertAlive();
        const htmlRes = await fetch(`${baseUrl}/`);
        if (!htmlRes.ok) return false;
        const html = await htmlRes.text();
        return (
          html.includes("AFTER_CLIENT_UNLINK_V4") &&
          !html.includes("NEWLY_CREATED_CLIENT_FILE")
        );
      },
      30000,
      300,
      `${bundler} live client component file deletion (unlink)`
    );

    // ------------------------------------------------------------------
    // 5. Live route creation (`add`) and deletion (`unlink` + `rmdir`)
    // ------------------------------------------------------------------
    writeFileWithFreshMtime(
      addedRoutePath,
      `export default function LiveAddedRoutePage() {
  return <main data-testid="added-route">LIVE_ADDED_ROUTE_OK</main>;
}
`
    );
    await waitForCondition(
      async () => {
        assertAlive();
        const res = await fetch(`${baseUrl}/live-added-route`);
        if (!res.ok) return false;
        return (await res.text()).includes("LIVE_ADDED_ROUTE_OK");
      },
      30000,
      300,
      `${bundler} live route file creation`
    );

    fs.unlinkSync(addedRoutePath);
    try {
      fs.rmdirSync(addedRouteDir);
    } catch {}

    await waitForCondition(
      async () => {
        assertAlive();
        const [removedRes, homeRes] = await Promise.all([
          fetch(`${baseUrl}/live-added-route`),
          fetch(`${baseUrl}/`),
        ]);
        return removedRes.status === 404 && homeRes.status === 200;
      },
      30000,
      300,
      `${bundler} live route file deletion (404 on deleted route, 200 on home)`
    );
  } catch (err) {
    const cleanLogs = logs
      .split(/\r?\n/)
      .filter((l) => !l.includes("[Edge ISG] Processing page"))
      .join("\n");
    throw new Error(
      `${err.message}\n--- LAST DIAG ---\n${lastDiag}\n--- DEV LOGS (${bundler}) ---\n${cleanLogs.slice(-3000)}`
    );
  } finally {
    killProcessTree(devProc);
    await new Promise((r) => setTimeout(r, 400));
    removeDirSafe(tmpApp);
  }
}

for (const bundler of ["esbuild", "rollup", "webpack"]) {
  test(`Live dev directive flips, client export changes & file/route add+unlink (${bundler})`, async () => {
    await runDirectiveAndStructureSuite(bundler);
  });
}
