// tests/e2e/dev-hot-reload-tdz.spec.ts
// Regression E2E suite for the Temporal Dead Zone (TDZ) crash fix in `dinou/node/dev.js`
// documented in ww-fix-tdz.md:
// 1. Server-only `.env` edit while `dinou dev` is running (primary crash regression)
// 2. No-op `.env` save (`!changed && !publicEnvChanged`)
// 3. `DINOU_PUBLIC_*` `.env` edit rebuilding client & SSR cleanly
// 4. Rapid consecutive `.env` edits (serialization & activeEnvReloadPromise cleanup)
// 5. Error-path resilience & recovery for `dinou.config.mjs` and `tsconfig.json` hot-reloads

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
        version: "10.1.1",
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
  const future = new Date(Date.now() + 200 + ++writeSeq * 100);
  try {
    fs.utimesSync(filePath, future, future);
  } catch {}
}

function createEnvHotReloadApp(tmpApp: string) {
  fs.mkdirSync(path.join(tmpApp, "src/lib"), { recursive: true });
  fs.mkdirSync(path.join(tmpApp, "src/lib2"), { recursive: true });
  writeDinouShim(tmpApp);

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "dev-tdz-hot-reload-app", type: "module" }, null, 2)
  );

  fs.writeFileSync(
    path.join(tmpApp, ".env"),
    `TEST_SECRET=initial\nRAPID_VAL=0\nDINOU_PUBLIC_FLAG=v1\n`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(tmpApp, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@lib/*": ["src/lib/*"],
          },
        },
      },
      null,
      2
    )
  );

  fs.writeFileSync(
    path.join(tmpApp, "dinou.config.mjs"),
    `export default {
  plugins: [
    {
      name: "cfg-probe",
      onRequest(request) {
        if (new URL(request.url).pathname === "/__cfg_probe") {
          return Response.json({ version: "cfg-v1" });
        }
      },
    },
  ],
};
`
  );

  fs.writeFileSync(
    path.join(tmpApp, "src/lib/greeting.ts"),
    `export const GREETING = "ALIAS_GREETING_V1";\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/lib2/greeting.ts"),
    `export const GREETING = "ALIAS_GREETING_V2";\n`
  );

  fs.writeFileSync(
    path.join(tmpApp, "src/layout.tsx"),
    `import type { ReactNode } from "react";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <title>Dev Hot-Reload TDZ Regression</title>
      </head>
      <body>{children}</body>
    </html>
  );
}
`
  );

  fs.writeFileSync(
    path.join(tmpApp, "src/client-env.tsx"),
    `"use client";

export default function ClientEnvBadge() {
  return (
    <span data-testid="public-client-flag">
      {process.env.DINOU_PUBLIC_FLAG || "missing"}
    </span>
  );
}
`
  );

  fs.writeFileSync(
    path.join(tmpApp, "src/page_functions.ts"),
    `export const dynamic = true;\n`
  );

  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    `import { GREETING } from "@lib/greeting";
import ClientEnvBadge from "./client-env";

export default function EnvHotReloadPage() {
  return (
    <main data-testid="env-page">
      <span data-testid="server-secret">{process.env.TEST_SECRET || "missing"}</span>
      <span data-testid="rapid-val">{process.env.RAPID_VAL || "missing"}</span>
      <span data-testid="public-server-flag">{process.env.DINOU_PUBLIC_FLAG || "missing"}</span>
      <span data-testid="alias-greeting">{GREETING}</span>
      <ClientEnvBadge />
    </main>
  );
}
`
  );
}

test.describe("🔥 Dev Hot-Reload Watchers TDZ Fix Regression Suite (.env, tsconfig.json, dinou.config.*)", () => {
  test("dinou dev:esbuild survives server-only .env edit, no-op .env save, DINOU_PUBLIC_* edit, rapid .env edits & broken dinou.config/tsconfig recovery with zero TDZ ReferenceError", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Standalone dev hot-reload watcher suite runs in chromium to keep CI fast"
    );
    test.setTimeout(180000);

    const tmpApp = createFixtureDir("tmp-dev-tdz-hot-reload-");
    const swcCacheDir = path.join(REPO_ROOT, ".dinou", ".swc-cache");
    fs.mkdirSync(swcCacheDir, { recursive: true });
    let devProc: ReturnType<typeof spawn> | null = null;
    let logs = "";

    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    const assertNoTdzCrash = (phase: string) => {
      expect(
        devProc?.exitCode,
        `Dev server crashed during "${phase}"!\nLogs:\n${logs}`
      ).toBeNull();
      expect(
        logs,
        `Detected TDZ ReferenceError during "${phase}"!\nLogs:\n${logs}`
      ).not.toContain("Cannot access 'runPromise' before initialization");
      expect(
        logs,
        `Detected TDZ ReferenceError (promise) during "${phase}"!\nLogs:\n${logs}`
      ).not.toContain("Cannot access 'promise' before initialization");
      expect(
        logs,
        `Detected UnhandledPromiseRejection during "${phase}"!\nLogs:\n${logs}`
      ).not.toContain("UnhandledPromiseRejection");
    };

    try {
      createEnvHotReloadApp(tmpApp);
      const { port, hmrPort } = await getFreePortPair();
      const baseUrl = `http://localhost:${port}`;

      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        PORT: String(port),
        HMR_PORT: String(hmrPort),
        SWC_NATIVE_BINDING_CACHE: swcCacheDir,
      };
      // Ensure parent shell never shadows fixture .env keys
      delete childEnv.TEST_SECRET;
      delete childEnv.RAPID_VAL;
      delete childEnv.DINOU_PUBLIC_FLAG;

      devProc = spawn(process.execPath, [CLI_PATH, "dev:esbuild"], {
        cwd: tmpApp,
        detached: process.platform !== "win32",
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      devProc.stdout?.on("data", (d) => (logs += d.toString()));
      devProc.stderr?.on("data", (d) => (logs += d.toString()));

      // Wait for dev server ready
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

      const envPath = path.join(tmpApp, ".env");
      const cfgPath = path.join(tmpApp, "dinou.config.mjs");
      const tsconfigPath = path.join(tmpApp, "tsconfig.json");

      // Baseline check
      await page.goto(baseUrl);
      await page.waitForSelector('body[data-hydrated="true"]', {
        state: "attached",
        timeout: 20000,
      });
      await expect(page.getByTestId("server-secret")).toHaveText("initial");
      await expect(page.getByTestId("rapid-val")).toHaveText("0");
      await expect(page.getByTestId("public-server-flag")).toHaveText("v1");
      await expect(page.getByTestId("public-client-flag")).toHaveText("v1");
      await expect(page.getByTestId("alias-greeting")).toHaveText(
        "ALIAS_GREETING_V1"
      );

      const cfgRes0 = await fetch(`${baseUrl}/__cfg_probe`);
      expect(cfgRes0.status).toBe(200);
      expect(await cfgRes0.json()).toEqual({ version: "cfg-v1" });

      // Give chokidar root watcher a brief moment to settle
      await page.waitForTimeout(400);

      // =====================================================================
      // Scenario 1: Server-only `.env` edit (primary TDZ crash regression)
      // =====================================================================
      const cursor1 = logs.length;
      writeFileWithFreshMtime(
        envPath,
        `TEST_SECRET=updated\nRAPID_VAL=0\nDINOU_PUBLIC_FLAG=v1\n`
      );

      await expect
        .poll(
          () => {
            assertNoTdzCrash("Scenario 1: server-only .env edit");
            return logs
              .slice(cursor1)
              .includes("Reloaded server environment from .env");
          },
          { timeout: 20000, intervals: [150, 300] }
        )
        .toBe(true);

      assertNoTdzCrash("Scenario 1 post-log");
      const s1Html = await (await fetch(`${baseUrl}/`)).text();
      expect(s1Html).toContain("updated");

      await page.goto(baseUrl);
      await expect(page.getByTestId("server-secret")).toHaveText("updated");
      await expect(page.getByTestId("public-client-flag")).toHaveText("v1");

      // =====================================================================
      // Scenario 2: No-op `.env` save (!changed && !publicEnvChanged)
      // =====================================================================
      writeFileWithFreshMtime(
        envPath,
        `TEST_SECRET=updated\nRAPID_VAL=0\nDINOU_PUBLIC_FLAG=v1\n`
      );
      await page.waitForTimeout(600);
      assertNoTdzCrash("Scenario 2: no-op .env save");

      // Verify server still responds cleanly AND subsequent server-only edit is NOT wedged
      const cursor2b = logs.length;
      writeFileWithFreshMtime(
        envPath,
        `TEST_SECRET=after-noop\nRAPID_VAL=0\nDINOU_PUBLIC_FLAG=v1\n`
      );
      await expect
        .poll(
          () => {
            assertNoTdzCrash("Scenario 2b: follow-up edit after no-op .env");
            return logs
              .slice(cursor2b)
              .includes("Reloaded server environment from .env");
          },
          { timeout: 20000, intervals: [150, 300] }
        )
        .toBe(true);
      const s2Html = await (await fetch(`${baseUrl}/`)).text();
      expect(s2Html).toContain("after-noop");

      // =====================================================================
      // Scenario 3: `DINOU_PUBLIC_*` `.env` edit (client & SSR rebuild)
      // =====================================================================
      const cursor3 = logs.length;
      writeFileWithFreshMtime(
        envPath,
        `TEST_SECRET=after-noop\nRAPID_VAL=0\nDINOU_PUBLIC_FLAG=v2\n`
      );

      await expect
        .poll(
          async () => {
            assertNoTdzCrash("Scenario 3: DINOU_PUBLIC_* edit");
            if (!logs.slice(cursor3).includes("DINOU_PUBLIC_* updated")) {
              return false;
            }
            try {
              const html = await (await fetch(`${baseUrl}/`)).text();
              return html.includes(
                '<span data-testid="public-client-flag">v2</span>'
              );
            } catch {
              return false;
            }
          },
          { timeout: 45000, intervals: [300, 500] }
        )
        .toBe(true);

      await page.goto(baseUrl);
      await page.waitForSelector('body[data-hydrated="true"]', {
        state: "attached",
        timeout: 20000,
      });
      await expect(page.getByTestId("public-server-flag")).toHaveText("v2");
      await expect(page.getByTestId("public-client-flag")).toHaveText("v2");
      assertNoTdzCrash("Scenario 3 post-hydration");

      // =====================================================================
      // Scenario 4: Rapid consecutive `.env` edits (serialization & cleanup)
      // =====================================================================
      writeFileWithFreshMtime(
        envPath,
        `TEST_SECRET=after-noop\nRAPID_VAL=1\nDINOU_PUBLIC_FLAG=v2\n`
      );
      await page.waitForTimeout(45);
      writeFileWithFreshMtime(
        envPath,
        `TEST_SECRET=after-noop\nRAPID_VAL=2\nDINOU_PUBLIC_FLAG=v2\n`
      );
      await page.waitForTimeout(45);
      writeFileWithFreshMtime(
        envPath,
        `TEST_SECRET=after-noop\nRAPID_VAL=3\nDINOU_PUBLIC_FLAG=v2\n`
      );

      await expect
        .poll(
          async () => {
            assertNoTdzCrash("Scenario 4: rapid consecutive .env edits");
            try {
              const html = await (await fetch(`${baseUrl}/`)).text();
              return html.includes('<span data-testid="rapid-val">3</span>');
            } catch {
              return false;
            }
          },
          { timeout: 25000, intervals: [200, 400] }
        )
        .toBe(true);
      assertNoTdzCrash("Scenario 4 settled");

      // =====================================================================
      // Scenario 5A: Broken `dinou.config.mjs` error resilience & recovery
      // =====================================================================
      writeFileWithFreshMtime(
        cfgPath,
        `export default { plugins: [ <<<BROKEN_SYNTAX `
      );
      await page.waitForTimeout(800);
      assertNoTdzCrash("Scenario 5A: broken dinou.config.mjs");

      const cursor5a = logs.length;
      writeFileWithFreshMtime(
        cfgPath,
        `export default {
  plugins: [
    {
      name: "cfg-probe",
      onRequest(request) {
        if (new URL(request.url).pathname === "/__cfg_probe") {
          return Response.json({ version: "cfg-v2" });
        }
      },
    },
  ],
};
`
      );
      await expect
        .poll(
          async () => {
            assertNoTdzCrash("Scenario 5A: recover dinou.config.mjs");
            if (
              !logs
                .slice(cursor5a)
                .includes("Reloaded configuration from dinou.config.mjs")
            ) {
              return false;
            }
            try {
              const res = await fetch(`${baseUrl}/__cfg_probe`);
              if (!res.ok) return false;
              const body: any = await res.json();
              return body?.version === "cfg-v2";
            } catch {
              return false;
            }
          },
          { timeout: 45000, intervals: [300, 500] }
        )
        .toBe(true);

      // =====================================================================
      // Scenario 5B: Broken `tsconfig.json` error resilience & recovery
      // =====================================================================
      writeFileWithFreshMtime(tsconfigPath, `{ "compilerOptions": BROKEN_JSON `);
      await page.waitForTimeout(800);
      assertNoTdzCrash("Scenario 5B: broken tsconfig.json");

      const cursor5b = logs.length;
      writeFileWithFreshMtime(
        tsconfigPath,
        JSON.stringify(
          {
            compilerOptions: {
              baseUrl: ".",
              paths: {
                "@lib/*": ["src/lib2/*"],
              },
            },
          },
          null,
          2
        )
      );
      await expect
        .poll(
          async () => {
            assertNoTdzCrash("Scenario 5B: recover tsconfig.json");
            if (
              !logs
                .slice(cursor5b)
                .includes("Reloaded path aliases from tsconfig.json")
            ) {
              return false;
            }
            try {
              const html = await (await fetch(`${baseUrl}/`)).text();
              return html.includes("ALIAS_GREETING_V2");
            } catch {
              return false;
            }
          },
          { timeout: 45000, intervals: [300, 500] }
        )
        .toBe(true);

      await page.goto(baseUrl);
      await page.waitForSelector('body[data-hydrated="true"]', {
        state: "attached",
        timeout: 20000,
      });
      await expect(page.getByTestId("alias-greeting")).toHaveText(
        "ALIAS_GREETING_V2"
      );
      await expect(page.getByTestId("rapid-val")).toHaveText("3");
      await expect(page.getByTestId("public-client-flag")).toHaveText("v2");

      assertNoTdzCrash("final");
      expect(pageErrors).toEqual([]);
    } finally {
      killProcessTree(devProc);
      await new Promise((r) => setTimeout(r, 400));
      removeDirSafe(tmpApp);
    }
  });
});
