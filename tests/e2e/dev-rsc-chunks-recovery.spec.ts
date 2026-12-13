// tests/e2e/dev-rsc-chunks-recovery.spec.ts
// Regression E2E suite for the missing RSC/SSR chunks (`ERR_MODULE_NOT_FOUND`) fix in `dinou/node/dev.js`
// documented in ww-fix-rsc-chunks.md:
// 0. Startup stale chunks pruning (`.dinou/node-dev/chunks`)
// 1. Transient syntax error in a `"use client"` component -> non-destructive chunks + live SF still works ->
//    fix ONLY the `"use client"` file -> RSC & SSR recover automatically with zero `ERR_MODULE_NOT_FOUND`
// 2. Transient syntax error in a `"use server"` file -> previous chunks preserved -> fix & save -> SF updates cleanly
// 3. Manual deletion of `.dinou/node-dev/rsc-engine.mjs` -> self-heals on a `"use client"` save
// 4. Symmetric SSR recovery (`ssrNeedsRecovery` & missing `ssr-engine.mjs`) -> recovers on a non-client shared/server save

import { test, expect } from "@playwright/test";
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

function removeDirSafe(dirPath: string) {
  try {
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 80,
    });
  } catch {}
}

function createFixtureDir(prefix: string) {
  const inRepoTmpBase = path.join(REPO_ROOT, ".dinou");
  try {
    fs.mkdirSync(inRepoTmpBase, { recursive: true });
    return fs.mkdtempSync(path.join(inRepoTmpBase, prefix));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }
}

function writeDinouShim(tmpApp: string) {
  const dinouShimDir = path.join(tmpApp, "node_modules", "dinou");
  fs.mkdirSync(dinouShimDir, { recursive: true });
  const relTo = (relPath: string) => {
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
        version: "10.1.3",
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
    new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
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

function killProcessTree(child: ReturnType<typeof spawn> | null) {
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

let writeSeq = 0;
function writeFileWithFreshMtime(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  const future = new Date(Date.now() + 200 + ++writeSeq * 120);
  try {
    fs.utimesSync(filePath, future, future);
  } catch {}
}

function listMjsFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".mjs"))
    .sort();
}

function makeClientPageSource(label: string) {
  return `"use client";

import { useState } from "react";
import { pingAction } from "./server-functions/actions";
import { SHARED_LABEL } from "./lib/shared";

export default function ClientHomePage() {
  const [reply, setReply] = useState("idle");
  return (
    <main data-testid="recovery-page">
      <h1 data-testid="client-label">${label}</h1>
      <span data-testid="shared-label">{SHARED_LABEL}</span>
      <button
        type="button"
        data-testid="btn-ping"
        onClick={async () => {
          const out = await pingAction("ok");
          setReply(out);
        }}
      >
        Ping SF
      </button>
      <span data-testid="sf-out">{reply}</span>
    </main>
  );
}
`;
}

function makeServerActionSource(version: string) {
  return `"use server";

let callSeq = 0;

export async function pingAction(input: string) {
  callSeq += 1;
  return \`${version}:\${input}#\${callSeq}\`;
}
`;
}

function createRscChunksRecoveryApp(tmpApp: string) {
  fs.mkdirSync(path.join(tmpApp, "src/server-functions"), { recursive: true });
  fs.mkdirSync(path.join(tmpApp, "src/lib"), { recursive: true });
  fs.mkdirSync(path.join(tmpApp, "src/server-only"), { recursive: true });
  writeDinouShim(tmpApp);

  // Pre-seed a stale hashed chunk to verify startup-only pruning
  const staleChunkDir = path.join(tmpApp, ".dinou/node-dev/chunks/rsc");
  fs.mkdirSync(staleChunkDir, { recursive: true });
  fs.writeFileSync(
    path.join(staleChunkDir, "stale-orphan-DEAD1234.mjs"),
    `export const stale = true;\n`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "dev-rsc-chunks-recovery-app", type: "module" }, null, 2)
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
      <head>
        <title>Dev RSC Chunks Recovery</title>
      </head>
      <body>{children}</body>
    </html>
  );
}
`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/lib/deep-shared.ts"),
    `export const DEEP_SUFFIX = "D1";\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/lib/shared.ts"),
    `import { DEEP_SUFFIX } from "./deep-shared";\nexport const SHARED_LABEL = \`SHARED_V1-\${DEEP_SUFFIX}\`;\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/lib/server-only-helper.ts"),
    `export const SERVER_HELPER = "SRV_HELPER_V1";\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/server-functions/actions.ts"),
    makeServerActionSource("SF_V1")
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    makeClientPageSource("CLIENT_PAGE_V1")
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/server-only/page.tsx"),
    `import { SERVER_HELPER } from "../lib/server-only-helper";

export default function ServerOnlyPage() {
  return (
    <main data-testid="server-only-val">
      SERVER_ONLY_V1:{SERVER_HELPER}
    </main>
  );
}
`
  );
}

test.describe("🔥 Dev Non-Destructive RSC/SSR Chunks & Recovery Suite (ww-fix-rsc-chunks.md)", () => {
  test("dinou dev:esbuild preserves RSC/SSR chunks on syntax errors and auto-recovers across client, server, missing-file & symmetric SSR paths with zero ERR_MODULE_NOT_FOUND", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Standalone dev recovery suite runs in chromium to keep CI fast"
    );
    test.setTimeout(180000);

    const tmpApp = createFixtureDir("tmp-dev-rsc-chunks-rec-");
    const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
    fs.mkdirSync(swcCacheDir, { recursive: true });
    let devProc: ReturnType<typeof spawn> | null = null;
    let logs = "";

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    try {
      createRscChunksRecoveryApp(tmpApp);
      const { port, hmrPort } = await getFreePortPair();
      const baseUrl = `http://localhost:${port}`;

      const devDir = path.join(tmpApp, ".dinou/node-dev");
      const rscOutfile = path.join(devDir, "rsc-engine.mjs");
      const ssrOutfile = path.join(devDir, "ssr-engine.mjs");
      const rscChunksDir = path.join(devDir, "chunks/rsc");
      const staleChunkPath = path.join(rscChunksDir, "stale-orphan-DEAD1234.mjs");

      const pagePath = path.join(tmpApp, "src/page.tsx");
      const actionsPath = path.join(tmpApp, "src/server-functions/actions.ts");
      const sharedPath = path.join(tmpApp, "src/lib/shared.ts");
      const deepSharedPath = path.join(tmpApp, "src/lib/deep-shared.ts");
      const serverOnlyHelperPath = path.join(
        tmpApp,
        "src/lib/server-only-helper.ts"
      );
      const serverOnlyPath = path.join(tmpApp, "src/server-only/page.tsx");

      devProc = spawn(process.execPath, [CLI_PATH, "dev:esbuild"], {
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
      devProc.stdout?.on("data", (d) => (logs += d.toString()));
      devProc.stderr?.on("data", (d) => (logs += d.toString()));

      await expect
        .poll(
          async () => {
            if (devProc && devProc.exitCode !== null) {
              throw new Error(`dev:esbuild exited early:\n${logs}`);
            }
            try {
              const res = await fetch(`${baseUrl}/__DINOU_STATUS_PLAYWRIGHT__`);
              if (!res.ok) return false;
              const json: any = await res.json();
              return Boolean(json?.isReady);
            } catch {
              return false;
            }
          },
          { timeout: 60000, intervals: [300] }
        )
        .toBe(true);

      // =====================================================================
      // 0. Startup stale chunks pruning
      // =====================================================================
      expect(fs.existsSync(staleChunkPath)).toBe(false);
      expect(fs.existsSync(rscOutfile)).toBe(true);
      expect(fs.existsSync(ssrOutfile)).toBe(true);
      const initialRscChunks = listMjsFiles(rscChunksDir);
      expect(initialRscChunks.length).toBeGreaterThan(0);

      // Baseline SSR load + Server Function invocation
      const loadAndInvokeSf = async (
        expectedClientLabel: string,
        expectedSharedLabel: string,
        expectedSfPrefix: string
      ) => {
        await expect
          .poll(
            async () => {
              try {
                await page.goto(baseUrl);
                await page.waitForSelector('body[data-hydrated="true"]', {
                  state: "attached",
                  timeout: 10000,
                });
                const c = await page.getByTestId("client-label").textContent();
                const s = await page.getByTestId("shared-label").textContent();
                if (c !== expectedClientLabel || s !== expectedSharedLabel) {
                  return `label=${c}|shared=${s}`;
                }
                await page.getByTestId("btn-ping").click();
                await expect(page.getByTestId("sf-out")).toHaveText(
                  new RegExp(`^${expectedSfPrefix}#\\d+$`),
                  { timeout: 8000 }
                );
                return "OK";
              } catch (err) {
                return `ERR:${err instanceof Error ? err.message : String(err)}`;
              }
            },
            { timeout: 30000, intervals: [400, 700, 1000] }
          )
          .toBe("OK");
      };

      await loadAndInvokeSf("CLIENT_PAGE_V1", "SHARED_V1-D1", "SF_V1:ok");
      await page.waitForTimeout(300);

      // =====================================================================
      // 1. Primary Regression: Transient syntax error in `"use client"` page.tsx
      //    (breaks export parsing -> forces structure rebuild failure in ctxA/ctxB),
      //    then fix ONLY `"use client"` page.tsx without touching any server file!
      // =====================================================================
      const sfBeforeClientErr =
        (await page.getByTestId("sf-out").textContent())?.trim() || "";
      await page.evaluate(() => {
        (window as any).__NO_SPURIOUS_RELOAD__ = "s1-intact";
      });

      const cursor1Err = logs.length;
      writeFileWithFreshMtime(
        pagePath,
        `"use client";\nexport function BrokenExport( { return <div><<<BROKEN_CLIENT_SYNTAX; }\n`
      );

      await expect
        .poll(() => logs.slice(cursor1Err).includes("Rebuild error"), {
          timeout: 25000,
          intervals: [200, 400],
        })
        .toBe(true);
      await page.waitForTimeout(400);

      // Failed rebuild must NOT trigger a spurious browser reload onto broken output
      expect(
        await page.evaluate(() => (window as any).__NO_SPURIOUS_RELOAD__)
      ).toBe("s1-intact");

      // Safeguard 2: rsc-engine.mjs and previously emitted chunks/rsc/*.mjs MUST STILL EXIST on disk!
      expect(fs.existsSync(rscOutfile)).toBe(true);
      for (const chunkFile of initialRscChunks) {
        expect(
          fs.existsSync(path.join(rscChunksDir, chunkFile)),
          `Expected chunk ${chunkFile} to remain on disk during failed rebuild`
        ).toBe(true);
      }

      // If the v10.2.0 Dev Build Error Overlay modal opened on top of the page, minimize it via Escape
      // so clicking #btn-ping below exercises the underlying page cleanly without modal interception.
      if (await page.locator("#dinou-dev-build-error-overlay").count()) {
        await page.keyboard.press("Escape");
      }

      // Calling the Server Function while the client file is broken MUST execute a fresh RPC
      // (incrementing sequence) with ZERO ERR_MODULE_NOT_FOUND!
      await page.getByTestId("btn-ping").click();
      await expect(page.getByTestId("sf-out")).not.toHaveText(
        sfBeforeClientErr,
        { timeout: 8000 }
      );
      await expect(page.getByTestId("sf-out")).toHaveText(/^SF_V1:ok#\d+$/, {
        timeout: 8000,
      });
      expect(logs).not.toContain("ERR_MODULE_NOT_FOUND");

      // Now fix ONLY the `"use client"` file (do NOT touch actions.ts or any server file)
      const cursor1Fix = logs.length;
      writeFileWithFreshMtime(pagePath, makeClientPageSource("CLIENT_PAGE_V2"));

      await expect
        .poll(
          () => {
            const slice = logs.slice(cursor1Fix);
            return (
              slice.includes("Rebuilt in") || slice.includes("Recreated bundle")
            );
          },
          { timeout: 30000, intervals: [250, 500] }
        )
        .toBe(true);

      expect(fs.existsSync(rscOutfile)).toBe(true);
      expect(fs.existsSync(ssrOutfile)).toBe(true);
      await loadAndInvokeSf("CLIENT_PAGE_V2", "SHARED_V1-D1", "SF_V1:ok");
      expect(logs).not.toContain("ERR_MODULE_NOT_FOUND");

      // =====================================================================
      // 2. Transient syntax error in `"use server"` actions.ts -> chunks preserved &
      //    no spurious reload onto broken build -> fix & update SF to SF_V2
      // =====================================================================
      const chunksBeforeSfErr = listMjsFiles(rscChunksDir);
      expect(chunksBeforeSfErr.length).toBeGreaterThan(0);
      await page.evaluate(() => {
        (window as any).__NO_SPURIOUS_RELOAD__ = "s2-intact";
      });

      const cursor2Err = logs.length;
      writeFileWithFreshMtime(
        actionsPath,
        `"use server";\nexport async function pingAction( { return <<<BROKEN_SF_SYNTAX; }\n`
      );

      await expect
        .poll(() => logs.slice(cursor2Err).includes("Rebuild error"), {
          timeout: 25000,
          intervals: [200, 400],
        })
        .toBe(true);
      await page.waitForTimeout(400);

      // Failed "use server" rebuild must NOT wipe chunks OR spuriously reload the browser
      expect(
        await page.evaluate(() => (window as any).__NO_SPURIOUS_RELOAD__)
      ).toBe("s2-intact");
      expect(fs.existsSync(rscOutfile)).toBe(true);
      for (const chunkFile of chunksBeforeSfErr) {
        expect(
          fs.existsSync(path.join(rscChunksDir, chunkFile)),
          `Expected chunk ${chunkFile} to remain on disk during failed "use server" rebuild`
        ).toBe(true);
      }
      expect(logs).not.toContain("ERR_MODULE_NOT_FOUND");

      // Fix actions.ts with SF_V2
      const cursor2Fix = logs.length;
      writeFileWithFreshMtime(actionsPath, makeServerActionSource("SF_V2"));
      await expect
        .poll(
          () => {
            const slice = logs.slice(cursor2Fix);
            return (
              slice.includes("Rebuilt in") || slice.includes("Recreated bundle")
            );
          },
          { timeout: 30000, intervals: [250, 500] }
        )
        .toBe(true);

      await loadAndInvokeSf("CLIENT_PAGE_V2", "SHARED_V1-D1", "SF_V2:ok");
      expect(logs).not.toContain("ERR_MODULE_NOT_FOUND");

      // =====================================================================
      // 3. Manual deletion of rsc-engine.mjs -> self-heals on a `"use client"` save!
      // =====================================================================
      fs.unlinkSync(rscOutfile);
      expect(fs.existsSync(rscOutfile)).toBe(false);

      const cursor3 = logs.length;
      writeFileWithFreshMtime(pagePath, makeClientPageSource("CLIENT_PAGE_V3"));
      await expect
        .poll(
          () =>
            fs.existsSync(rscOutfile) &&
            logs.slice(cursor3).includes("Rebuilt in"),
          { timeout: 30000, intervals: [250, 500] }
        )
        .toBe(true);

      expect(listMjsFiles(rscChunksDir).length).toBeGreaterThan(0);
      await loadAndInvokeSf("CLIENT_PAGE_V3", "SHARED_V1-D1", "SF_V2:ok");
      expect(logs).not.toContain("ERR_MODULE_NOT_FOUND");

      // =====================================================================
      // 4A. Symmetric SSR recovery (`ssrNeedsRecovery`):
      //     Trigger a structure rebuild where `ctxB` fails (break shared module `src/lib/shared.ts`
      //     imported by `"use client"` page alongside an `add` structure event -> `needsStructureRebuild = true` ->
      //     `rebuildSsrEngine()` fails -> sets `ssrNeedsRecovery = true`), then fix ONLY `src/lib/shared.ts`
      //     (`hasClientChanges === false`!). `ssrNeedsRecovery` must force `ctxB` (`ssr-engine.mjs`) to
      //     rebuild & reload with SHARED_V2 so SSR HTML and client bundle match with ZERO hydration mismatch!
      // =====================================================================
      const cursor4Err = logs.length;
      const structMarkerPath = path.join(tmpApp, "src/lib/struct-marker.ts");
      writeFileWithFreshMtime(
        sharedPath,
        `export const SHARED_LABEL = <<<BROKEN_SHARED_SYNTAX;\n`
      );
      writeFileWithFreshMtime(structMarkerPath, `export const MARKER = 1;\n`);
      await expect
        .poll(() => logs.slice(cursor4Err).includes("Rebuild error"), {
          timeout: 25000,
          intervals: [200, 400],
        })
        .toBe(true);

      // ssr-engine.mjs & rsc-engine.mjs still preserved on disk
      expect(fs.existsSync(rscOutfile)).toBe(true);
      expect(fs.existsSync(ssrOutfile)).toBe(true);

      const cursor4Fix = logs.length;
      writeFileWithFreshMtime(
        sharedPath,
        `import { DEEP_SUFFIX } from "./deep-shared";\nexport const SHARED_LABEL = \`SHARED_V2-\${DEEP_SUFFIX}\`;\n`
      );
      await expect
        .poll(
          () => logs.slice(cursor4Fix).includes("Rebuilt in"),
          { timeout: 30000, intervals: [250, 500] }
        )
        .toBe(true);

      // Verify raw SSR HTML itself updated to SHARED_V2-D1 (proving ctxB / ssrModule actually rebuilt!)
      const ssrHtmlAfter4a = await (await fetch(`${baseUrl}/`)).text();
      expect(ssrHtmlAfter4a).toContain("SHARED_V2-D1");

      await loadAndInvokeSf("CLIENT_PAGE_V3", "SHARED_V2-D1", "SF_V2:ok");
      expect(logs).not.toContain("ERR_MODULE_NOT_FOUND");

      // =====================================================================
      // 4B. Manual deletion of ssr-engine.mjs -> self-heals on a server-only file edit!
      // =====================================================================
      fs.unlinkSync(ssrOutfile);
      expect(fs.existsSync(ssrOutfile)).toBe(false);

      const cursor4b = logs.length;
      writeFileWithFreshMtime(
        serverOnlyPath,
        `import { SERVER_HELPER } from "../lib/server-only-helper";

export default function ServerOnlyPage() {
  return (
    <main data-testid="server-only-val">
      SERVER_ONLY_V2:{SERVER_HELPER}
    </main>
  );
}
`
      );
      await expect
        .poll(
          () =>
            fs.existsSync(ssrOutfile) &&
            logs.slice(cursor4b).includes("Rebuilt in"),
          { timeout: 30000, intervals: [250, 500] }
        )
        .toBe(true);

      const serverOnlyRes = await fetch(`${baseUrl}/server-only`);
      expect(serverOnlyRes.status).toBe(200);
      expect(await serverOnlyRes.text()).toMatch(
        /SERVER_ONLY_V2:(?:<!--\s*-->)?SRV_HELPER_V1/
      );

      // =====================================================================
      // 5A. Clean incremental edit of shared non-"use client" modules (direct + 2-hop transitive)
      //     imported by a "use client" component -> ctxB syncs via metafile with ZERO hydration mismatch!
      // =====================================================================
      const cursor5aDirect = logs.length;
      writeFileWithFreshMtime(
        sharedPath,
        `import { DEEP_SUFFIX } from "./deep-shared";\nexport const SHARED_LABEL = \`SHARED_V3-\${DEEP_SUFFIX}\`;\n`
      );
      await expect
        .poll(
          () => logs.slice(cursor5aDirect).includes("Rebuilt in"),
          { timeout: 30000, intervals: [250, 500] }
        )
        .toBe(true);

      const ssrHtml5aDirect = await (await fetch(`${baseUrl}/`)).text();
      expect(ssrHtml5aDirect).toContain("SHARED_V3-D1");
      await loadAndInvokeSf("CLIENT_PAGE_V3", "SHARED_V3-D1", "SF_V2:ok");

      // 2-hop transitive dependency (`src/page.tsx` -> `src/lib/shared.ts` -> `src/lib/deep-shared.ts`)
      const cursor5aDeep = logs.length;
      writeFileWithFreshMtime(
        deepSharedPath,
        `export const DEEP_SUFFIX = "D2";\n`
      );
      await expect
        .poll(
          () => logs.slice(cursor5aDeep).includes("Rebuilt in"),
          { timeout: 30000, intervals: [250, 500] }
        )
        .toBe(true);

      const ssrHtml5aDeep = await (await fetch(`${baseUrl}/`)).text();
      expect(ssrHtml5aDeep).toContain("SHARED_V3-D2");
      await loadAndInvokeSf("CLIENT_PAGE_V3", "SHARED_V3-D2", "SF_V2:ok");

      // =====================================================================
      // 5B. Negative check: pure server-only helper (NOT in ctxB metafile) does NOT churn ssr-engine.mjs!
      // =====================================================================
      await page.waitForTimeout(150);
      const ssrMtimeBefore5b = fs.statSync(ssrOutfile).mtimeMs;

      const cursor5b = logs.length;
      writeFileWithFreshMtime(
        serverOnlyHelperPath,
        `export const SERVER_HELPER = "SRV_HELPER_V2";\n`
      );
      await expect
        .poll(
          () => logs.slice(cursor5b).includes("Rebuilt in"),
          { timeout: 30000, intervals: [250, 500] }
        )
        .toBe(true);

      const serverOnlyRes2 = await fetch(`${baseUrl}/server-only`);
      expect(serverOnlyRes2.status).toBe(200);
      expect(await serverOnlyRes2.text()).toMatch(
        /SERVER_ONLY_V2:(?:<!--\s*-->)?SRV_HELPER_V2/
      );
      expect(fs.statSync(ssrOutfile).mtimeMs).toBe(ssrMtimeBefore5b);

      // Final hygiene checks
      expect(devProc.exitCode).toBeNull();
      expect(logs).not.toContain("ERR_MODULE_NOT_FOUND");
      expect(pageErrors).toEqual([]);
    } finally {
      killProcessTree(devProc);
      await new Promise((r) => setTimeout(r, 400));
      removeDirSafe(tmpApp);
    }
  });
});
