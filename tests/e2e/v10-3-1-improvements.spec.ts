// tests/e2e/v10-3-1-improvements.spec.ts
// Real-browser regression E2E suite for ww-improve-dinou.md items #1-#5:
//   #1. Zero React Dev `key` warning when layout.tsx renders {children} next to unkeyed siblings
//   #2. Transitive dinou.config.ts local imports hot-reload cleanly in `dinou dev` (including syntax-error recovery)
//   #3. Hard-navigation opt-out attributes (data-dinou-reload, data-no-spa, rel="external") bypass RSC soft-nav
//   #4. Hover prefetch on protected <Link> sharing the current layout does NOT trigger x-rsc-redirect;
//       clicking DOES redirect (both after prefetch completes AND when click races in-flight prefetch)
//   #5. SSR error page inside dynamic layout folder (src/[lang]/layout.tsx) hydrates without blanking
//       (concrete __DINOU_ACTIVE_LAYOUT__ = "/es" -> 200), plus non-OK non-Flight layout error fallback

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

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitForHttp(url: string, timeoutMs = 45000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function killProcessTree(proc: ReturnType<typeof spawn> | null) {
  if (!proc || proc.killed || proc.exitCode !== null) return;
  try {
    if (process.platform === "win32" && proc.pid) {
      spawnSync("taskkill", ["/pid", String(proc.pid), "/t", "/f"], {
        stdio: "ignore",
      });
    } else {
      proc.kill("SIGTERM");
    }
  } catch {}
  await new Promise((r) => setTimeout(r, 250));
}

function scaffoldImprovementsApp(tmpApp: string) {
  writeDinouShim(tmpApp);
  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "v1031-e2e-app", private: true, type: "module" }, null, 2)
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

  const write = (rel: string, content: string) => {
    const full = path.join(tmpApp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  };

  // Item #2: 2-level transitive local imports from dinou.config.ts
  write(
    "src/server/api-version.ts",
    `export const API_VERSION = "v1";\n`
  );
  write(
    "src/server/api-handler.ts",
    `import { API_VERSION } from "./api-version";

export function handleApiVersion() {
  return new Response(JSON.stringify({ version: API_VERSION }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}
`
  );

  // dinou.config.ts exercising Items #2, #3, and #4
  write(
    "dinou.config.ts",
    `import { handleApiVersion } from "./src/server/api-handler";

export default {
  plugins: [
    {
      name: "v1031-improvements-plugin",
      onRequest(request: Request, context: any) {
        const p = context.req.path;

        // Item #2: Transitive helper API route
        if (p === "/api/version") {
          return handleApiVersion();
        }

        // Item #3: Non-RSC same-origin OAuth start endpoint
        // Deliberately bypassed for RSC soft-nav requests (so soft-nav would 404,
        // while hard-nav opt-outs trigger the real 302 document redirect!)
        if (p === "/api/oauth/start" && !context.req.isRscRequest) {
          const provider = String(context.req.query?.provider || "unknown");
          return new Response(null, {
            status: 302,
            headers: {
              Location: "/es/oauth-done?provider=" + encodeURIComponent(provider),
              "Cache-Control": "no-store",
            },
          });
        }

        // Item #4: Protected /es/settings route sharing src/[lang]/layout.tsx with /es
        if (p === "/es/settings") {
          const cookie = request.headers.get("cookie") || "";
          if (!cookie.includes("demo_auth=ok")) {
            const buy = context.req.query?.buy
              ? "?from=" + encodeURIComponent(String(context.req.query.buy))
              : "";
            return new Response(null, {
              status: 302,
              headers: {
                Location: "/es/auth" + buy,
                "Cache-Control": "no-store",
              },
            });
          }
        }
      },
    },
  ],
};
`
  );

  // Minimal root layout & page
  write(
    "src/layout.tsx",
    `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>Root</title></head>
      <body>{children}</body>
    </html>
  );
}
`
  );
  write("src/page.tsx", `export default function RootPage() { return <main>ROOT</main>; }\n`);

  // Item #1 & #5: Dynamic [lang] layout with reset_layout, unkeyed siblings around {children}, and error.tsx
  write("src/[lang]/reset_layout", "");
  write("src/[lang]/layout_functions.ts", `export const revalidate = 0;\n`);
  write(
    "src/[lang]/toast-viewport.tsx",
    `"use client";
export function ToastViewport() {
  return <aside data-testid="toast-viewport">TOAST_VIEWPORT</aside>;
}
`
  );
  write(
    "src/[lang]/layout.tsx",
    `import type { ReactNode } from "react";
import { ToastViewport } from "./toast-viewport";

export default function LangLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { lang: string };
}) {
  return (
    <html lang={params.lang}>
      <head><meta charSet="UTF-8" /><title>Lang {params.lang}</title></head>
      <body>
        <header data-testid="lang-chrome">LANG_CHROME:{params.lang}</header>
        {children}
        <ToastViewport />
      </body>
    </html>
  );
}
`
  );

  write(
    "src/[lang]/error.tsx",
    `"use client";
import { Link } from "dinou";

export default function LangError({ error }: { error: Error }) {
  return (
    <div data-testid="lang-error-ui">
      <span data-testid="lang-error-msg">ERR_CAUGHT:{error?.message || "unknown"}</span>
      <Link href="/es" data-testid="err-recover-link">Recover Home</Link>
    </div>
  );
}
`
  );

  write("src/[lang]/page_functions.ts", `export const revalidate = 0;\n`);
  write(
    "src/[lang]/page.tsx",
    `import { Link } from "dinou";

export default function LangHomePage({ params }: { params: { lang: string } }) {
  return (
    <main data-testid="lang-home">
      <h1 data-testid="lang-home-title">HOME:{params.lang}</h1>
      <nav>
        <Link href="/es/sub" data-testid="link-sub">Go Sub</Link>
        <Link href="/es/settings?buy=pack_starter" data-testid="link-protected-prefetch">
          Choose Starter Pack
        </Link>
        <Link href="/es/settings?buy=pack_fast" data-testid="link-protected-fastclick">
          Fast Click Pack
        </Link>
        <a
          href="/api/oauth/start?provider=reload"
          data-dinou-reload
          data-testid="link-oauth-reload"
        >
          OAuth Reload
        </a>
        <a
          href="/api/oauth/start?provider=nospa"
          data-no-spa
          data-testid="link-oauth-nospa"
        >
          OAuth NoSPA
        </a>
        <a
          href="/api/oauth/start?provider=ext"
          rel="noopener external"
          data-testid="link-oauth-ext"
        >
          OAuth External
        </a>
      </nav>
    </main>
  );
}
`
  );

  write("src/[lang]/sub/page_functions.ts", `export const revalidate = 0;\n`);
  write(
    "src/[lang]/sub/page.tsx",
    `import { Link } from "dinou";
export default function SubPage({ params }: { params: { lang: string } }) {
  return (
    <main data-testid="lang-sub">
      SUB:{params.lang}
      <Link href="/es" data-testid="link-back-home">Back Home</Link>
    </main>
  );
}
`
  );

  write("src/[lang]/oauth-done/page_functions.ts", `export const revalidate = 0;\n`);
  write(
    "src/[lang]/oauth-done/page.tsx",
    `import { getContext } from "dinou";
export default function OAuthDonePage() {
  const ctx = getContext() as any;
  const provider = String(ctx?.req?.query?.provider || "missing");
  return <main data-testid="oauth-done">OAUTH_DONE:{provider}</main>;
}
`
  );

  write("src/[lang]/auth/page_functions.ts", `export const revalidate = 0;\n`);
  write(
    "src/[lang]/auth/page.tsx",
    `import { getContext } from "dinou";
export default function AuthPage() {
  const ctx = getContext() as any;
  const from = String(ctx?.req?.query?.from || "none");
  return <main data-testid="auth-page">AUTH_LOGIN:{from}</main>;
}
`
  );

  write("src/[lang]/settings/page_functions.ts", `export const revalidate = 0;\n`);
  write(
    "src/[lang]/settings/page.tsx",
    `export default function SettingsPage() {
  return <main data-testid="settings-page">SETTINGS_SECRET</main>;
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
}

// Shared assertions for Items #3, #4, and #5 (used in both dev and prod)
async function assertItems345(page: any, baseUrl: string, modeLabel: string) {
  // -------------------------------------------------------------------------
  // ITEM #3: Hard-navigation opt-out attributes bypass RSC soft-navigation
  // -------------------------------------------------------------------------
  for (const [testId, provider] of [
    ["link-oauth-reload", "reload"],
    ["link-oauth-nospa", "nospa"],
    ["link-oauth-ext", "ext"],
  ] as const) {
    await page.goto(`${baseUrl}/es`);
    await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
    await expect(page.getByTestId("lang-home-title")).toHaveText("HOME:es");

    const rscOauthRequests: string[] = [];
    const onReq = (req: any) => {
      if (req.url().includes("/____rsc_") && req.url().includes("/api/oauth/start")) {
        rscOauthRequests.push(req.url());
      }
    };
    page.on("request", onReq);

    await Promise.all([
      page.waitForURL((u: URL) => u.pathname === "/es/oauth-done", {
        timeout: 15000,
      }),
      page.getByTestId(testId).click(),
    ]);
    page.off("request", onReq);

    expect(
      rscOauthRequests,
      `[${modeLabel}] ${testId} must perform native hard navigation, never RSC fetch`
    ).toEqual([]);
    await expect(page.getByTestId("oauth-done")).toHaveText(`OAUTH_DONE:${provider}`);
  }

  // -------------------------------------------------------------------------
  // ITEM #4A: Hover prefetch on protected <Link> sharing /es layout MUST NOT redirect!
  //           Subsequent click MUST redirect cleanly.
  // -------------------------------------------------------------------------
  await page.goto(`${baseUrl}/es`);
  await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });

  const layoutPrefetchResPromise = page.waitForResponse(
    (r: any) =>
      r.url().includes("/____rsc_layout____/es") &&
      r.url().includes("buy=pack_starter"),
    { timeout: 15000 }
  );
  const pagePrefetchResPromise = page.waitForResponse(
    (r: any) =>
      r.url().includes("/____rsc_page____/es/settings") &&
      r.url().includes("buy=pack_starter"),
    { timeout: 15000 }
  );

  await page.getByTestId("link-protected-prefetch").hover();
  const [layoutPrefetchRes, pagePrefetchRes] = await Promise.all([
    layoutPrefetchResPromise,
    pagePrefetchResPromise,
  ]);
  expect(layoutPrefetchRes.headers()["x-rsc-redirect"]).toContain("/es/auth");
  expect(pagePrefetchRes.headers()["x-rsc-redirect"]).toContain("/es/auth");

  // Wait after prefetch completes — URL MUST still be /es (no hover-triggered redirect!)
  await page.waitForTimeout(450);
  expect(new URL(page.url()).pathname).toBe("/es");
  await expect(page.getByTestId("lang-home-title")).toHaveText("HOME:es");

  // Now actually CLICK the link -> MUST redirect to /es/auth?from=pack_starter
  await page.getByTestId("link-protected-prefetch").click();
  await expect(page.getByTestId("auth-page")).toHaveText("AUTH_LOGIN:pack_starter", {
    timeout: 15000,
  });
  expect(new URL(page.url()).pathname).toBe("/es/auth");

  // -------------------------------------------------------------------------
  // ITEM #4B: Fast hover+click while prefetch x-rsc-redirect is STILL in-flight
  //           MUST STILL redirect (never hang on new Promise(() => {}))!
  // -------------------------------------------------------------------------
  await page.goto(`${baseUrl}/es`);
  await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
  const delayHandler = async (route: any) => {
    await new Promise((r) => setTimeout(r, 150));
    try {
      await route.continue();
    } catch {}
  };
  await page.route("**/____rsc_*____/*buy=pack_fast*", delayHandler);
  try {
    await page.getByTestId("link-protected-fastclick").click();
    await expect(page.getByTestId("auth-page")).toHaveText("AUTH_LOGIN:pack_fast", {
      timeout: 10000,
    });
    expect(new URL(page.url()).pathname).toBe("/es/auth");
  } finally {
    await page.unroute("**/____rsc_*____/*buy=pack_fast*", delayHandler);
  }

  // -------------------------------------------------------------------------
  // ITEM #5A: SSR error inside dynamic layout src/[lang]/layout.tsx hydrates cleanly
  //           without flashing & going blank (concrete "/es" layout fetch -> 200, zero 403)
  // -------------------------------------------------------------------------
  const forbiddenLayoutFetches: string[] = [];
  const onBoomRes = (res: any) => {
    if (res.url().includes("/____rsc_layout____/") && res.status() === 403) {
      forbiddenLayoutFetches.push(`${res.status()} ${res.url()}`);
    }
  };
  page.on("response", onBoomRes);
  await page.goto(`${baseUrl}/es/boom`);
  await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
  await page.waitForTimeout(350);
  page.off("response", onBoomRes);

  expect(forbiddenLayoutFetches).toEqual([]);
  await expect(page.getByTestId("lang-chrome")).toHaveText("LANG_CHROME:es");
  await expect(page.getByTestId("lang-error-ui")).toBeVisible();
  await expect(page.getByTestId("toast-viewport")).toBeVisible();

  // Recovery link inside error.tsx navigates back to /es cleanly
  await page.getByTestId("err-recover-link").click();
  await expect(page.getByTestId("lang-home-title")).toHaveText("HOME:es", {
    timeout: 15000,
  });

  // -------------------------------------------------------------------------
  // ITEM #5B: Non-OK non-Flight (e.g. 403 text/plain) layout response triggers
  //           full-document recoverable Navigation Failed UI instead of blank page
  // -------------------------------------------------------------------------
  const forbidOnce = async (route: any) => {
    await route.fulfill({
      status: 403,
      contentType: "text/plain",
      body: "Forbidden",
    });
  };
  await page.route("**/____rsc_layout____/es?force_403=1*", forbidOnce);
  try {
    await page.goto(`${baseUrl}/es`);
    await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
    await page.evaluate(() => {
      (window as any).__DINOU_ROUTER_NAVIGATE__?.("/es/sub?force_403=1");
    });
    await expect(page.locator('[data-dinou-nav-error="true"]')).toBeVisible({
      timeout: 10000,
    });
    await expect(page.locator('[data-dinou-nav-retry="true"]')).toBeVisible();
  } finally {
    await page.unroute("**/____rsc_layout____/es?force_403=1*", forbidOnce);
  }
}

test.describe.serial("Dinou v10.3.1 Improvements E2E (ww-improve-dinou.md #1-#5)", () => {
  test("1. dinou dev:esbuild — Items #1 (zero React key warning), #2 (transitive dinou.config.ts reload + syntax recovery), #3, #4 & #5", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "Dev watcher & React dev-mode warning suite runs once on Chromium"
    );
    test.setTimeout(180000);

    const tmpApp = createFixtureDir("tmp-v1031-dev-");
    let proc: ReturnType<typeof spawn> | null = null;
    try {
      scaffoldImprovementsApp(tmpApp);
      const port = await getFreePort();
      const wsPort = await getFreePort();
      const baseUrl = `http://127.0.0.1:${port}`;

      proc = spawn(process.execPath, [CLI_PATH, "dev:esbuild"], {
        cwd: tmpApp,
        env: {
          ...process.env,
          PORT: String(port),
          HMR_PORT: String(wsPort),
          NODE_ENV: "development",
          DINOU_DEV_OVERLAY: "false",
          NODE_OPTIONS: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      await waitForHttp(`${baseUrl}/es`, 60000);

      // ---------------------------------------------------------------------
      // ITEM #1: Zero React Dev "Each child in a list should have a unique 'key' prop"
      //          warning when layout renders unkeyed siblings around {children}
      // ---------------------------------------------------------------------
      const consoleMsgs: string[] = [];
      page.on("console", (msg) => {
        if (msg.type() === "error" || msg.type() === "warning") {
          consoleMsgs.push(msg.text());
        }
      });

      await page.goto(`${baseUrl}/es`);
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      await expect(page.getByTestId("lang-home-title")).toHaveText("HOME:es");
      await expect(page.getByTestId("toast-viewport")).toBeVisible();

      // Soft-navigate to sibling page under same layout and back
      await page.getByTestId("link-sub").click();
      await expect(page.getByTestId("lang-sub")).toContainText("SUB:es", {
        timeout: 15000,
      });
      await page.getByTestId("link-back-home").click();
      await expect(page.getByTestId("lang-home-title")).toHaveText("HOME:es", {
        timeout: 15000,
      });

      const keyWarnings = consoleMsgs.filter((m) =>
        m.includes('Each child in a list should have a unique "key" prop')
      );
      expect(
        keyWarnings,
        `Expected zero React key warnings on sibling layout children, got:\n${keyWarnings.join("\n")}`
      ).toEqual([]);

      // ---------------------------------------------------------------------
      // ITEM #2: Transitive dinou.config.ts import hot-reload + syntax recovery
      // ---------------------------------------------------------------------
      const v1Res = await fetch(`${baseUrl}/api/version`);
      expect(v1Res.status).toBe(200);
      expect(await v1Res.json()).toEqual({ version: "v1" });

      const versionFile = path.join(tmpApp, "src", "server", "api-version.ts");
      fs.writeFileSync(versionFile, `export const API_VERSION = "v2-hot";\n`, "utf8");

      await expect
        .poll(
          async () => {
            try {
              const r = await fetch(`${baseUrl}/api/version`);
              if (r.status !== 200) return "";
              const j: any = await r.json();
              return j?.version || "";
            } catch {
              return "";
            }
          },
          { timeout: 15000, intervals: [200, 300, 500] }
        )
        .toBe("v2-hot");

      // Transient syntax error in transitive dep -> then fix ONLY api-version.ts (never touch dinou.config.ts)
      fs.writeFileSync(
        versionFile,
        `export const API_VERSION = {{{ BROKEN_SYNTAX;\n`,
        "utf8"
      );
      await new Promise((r) => setTimeout(r, 400));
      // Trigger a request during broken state (should not crash dev server)
      await fetch(`${baseUrl}/api/version`).catch(() => {});

      fs.writeFileSync(
        versionFile,
        `export const API_VERSION = "v3-recovered";\n`,
        "utf8"
      );
      await expect
        .poll(
          async () => {
            try {
              const r = await fetch(`${baseUrl}/api/version`);
              if (r.status !== 200) return "";
              const j: any = await r.json();
              return j?.version || "";
            } catch {
              return "";
            }
          },
          { timeout: 15000, intervals: [200, 300, 500] }
        )
        .toBe("v3-recovered");

      // Let triggerDinouConfigReload() finish its trailing HMR `{ type: "reload" }` broadcast
      // before starting Item #3-#5 navigations on the same browser tab.
      await page.waitForTimeout(600);

      // ---------------------------------------------------------------------
      // ITEMS #3, #4, #5 in dev:esbuild
      // ---------------------------------------------------------------------
      await assertItems345(page, baseUrl, "dev:esbuild");
    } finally {
      await killProcessTree(proc);
      removeDirSafe(tmpApp);
    }
  });

  test.describe("2. Production Node AOT (build:node:esbuild + start:node:esbuild) — Items #3, #4 & #5 across Chromium, Firefox & WebKit", () => {
    let tmpApp = "";
    let serverProc: ReturnType<typeof spawn> | null = null;
    let baseUrl = "";

    test.beforeAll(async () => {
      test.setTimeout(180000);
      tmpApp = createFixtureDir("tmp-v1031-prod-");
      scaffoldImprovementsApp(tmpApp);

      const buildRes = spawnSync(process.execPath, [CLI_PATH, "build:node:esbuild"], {
        cwd: tmpApp,
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
        timeout: 120000,
      });
      if (buildRes.status !== 0) {
        throw new Error(
          `build:node:esbuild failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
        );
      }

      const port = await getFreePort();
      baseUrl = `http://127.0.0.1:${port}`;
      serverProc = spawn(process.execPath, [CLI_PATH, "start:node:esbuild"], {
        cwd: tmpApp,
        env: {
          ...process.env,
          PORT: String(port),
          NODE_ENV: "production",
          NODE_OPTIONS: "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      await waitForHttp(`${baseUrl}/es`, 30000);
    });

    test.afterAll(async () => {
      await killProcessTree(serverProc);
      if (tmpApp) removeDirSafe(tmpApp);
    });

    test("Hard-nav opt-outs (#3), hover prefetch redirect guard & fast click (#4), and dynamic-layout error hydration (#5)", async ({
      page,
      browserName,
    }) => {
      test.setTimeout(120000);
      await assertItems345(page, baseUrl, `prod:${browserName}`);
    });
  });
});
