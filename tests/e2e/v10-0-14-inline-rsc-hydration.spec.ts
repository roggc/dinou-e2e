import { test, expect } from "@playwright/test";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

function resolveDinouRoot(): string {
  const candidates = [
    path.resolve(process.cwd(), "dinou"),
    path.resolve(process.cwd(), "node_modules/dinou/dinou"),
    path.resolve(process.cwd(), "node_modules/dinou"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "cli.js"))) return c;
  }
  throw new Error("Could not locate dinou/cli.js");
}

const dinouRoot = resolveDinouRoot();
const cliPath = path.join(dinouRoot, "cli.js");
const repoRoot = process.cwd();

function createTmpDir(): string {
  const inRepoParent = path.join(repoRoot, ".dinou");
  try {
    fs.mkdirSync(inRepoParent, { recursive: true });
    return fs.mkdtempSync(path.join(inRepoParent, "tmp-e2e-v1014-"));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), "dinou-e2e-v1014-"));
  }
}

function getFreePort(): Promise<number> {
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

function killProcessTree(child: ReturnType<typeof spawn> | null) {
  if (!child || child.exitCode !== null) return;
  try {
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
      });
    } else {
      child.kill("SIGTERM");
    }
  } catch {}
}

function httpGet(port: number, reqPath: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { hostname: "127.0.0.1", port, path: reqPath, headers: { connection: "close" } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );
    req.on("error", reject);
  });
}

async function waitForReady(port: number, child: ReturnType<typeof spawn>, getLogs: () => string) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await httpGet(port, "/");
      if (res.status === 200 && res.body.includes("V1014_SSG_HOME")) {
        return;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server did not become ready:\n${getLogs()}`);
}

function createFixtureApp(baseDir: string): { appDir: string; stateFile: string } {
  const appDir = path.join(baseDir, "v1014-e2e-app");
  const nmDinou = path.join(appDir, "node_modules", "dinou");
  fs.mkdirSync(nmDinou, { recursive: true });

  const relTo = (subpath: string): string => {
    const rel = path
      .relative(nmDinou, path.join(dinouRoot, subpath))
      .replace(/\\/g, "/");
    return rel.startsWith(".") ? rel : "./" + rel;
  };

  fs.writeFileSync(
    path.join(nmDinou, "package.json"),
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
  fs.writeFileSync(path.join(nmDinou, "index.js"), `export * from ${JSON.stringify(relTo("index.js"))};\n`);
  fs.writeFileSync(path.join(nmDinou, "server.js"), `export * from ${JSON.stringify(relTo("server.js"))};\n`);
  fs.writeFileSync(
    path.join(nmDinou, "config.js"),
    `export * from ${JSON.stringify(relTo("core/config.js"))};\nexport { default } from ${JSON.stringify(relTo("core/config.js"))};\n`
  );

  fs.writeFileSync(
    path.join(appDir, "package.json"),
    JSON.stringify({ name: "v1014-e2e-app", private: true, type: "module" }, null, 2)
  );
  fs.writeFileSync(
    path.join(appDir, "tsconfig.json"),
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

  const stateFile = path.join(appDir, "state.json");
  fs.writeFileSync(stateFile, JSON.stringify({ layoutGen: 1, pageGen: 1 }));
  const stateFileLit = JSON.stringify(stateFile);

  fs.mkdirSync(path.join(appDir, "src", "other"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "src", "isr-ttl"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "src", "bare"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "src", "reval"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "src", "trigger"), { recursive: true });

  fs.writeFileSync(
    path.join(appDir, "src", "counter.tsx"),
    `"use client";
import { useState } from "react";
export function Counter({ label }: { label: string }) {
  const [n, setN] = useState(0);
  return (
    <button data-testid={\`btn-\${label}\`} onClick={() => setN((v) => v + 1)}>
      {label}:{n}
    </button>
  );
}
`
  );

  fs.writeFileSync(
    path.join(appDir, "src", "layout.tsx"),
    `import type { ReactNode } from "react";
import { Link } from "dinou";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="UTF-8" />
        <title>Dinou 10.0.14 E2E</title>
      </head>
      <body>
        <nav>
          <Link href="/" data-testid="nav-home">Home</Link>
          <Link href="/other" data-testid="nav-other">Other</Link>
          <Link href="/isr-ttl" data-testid="nav-isr">ISR</Link>
        </nav>
        {children}
      </body>
    </html>
  );
}
`
  );

  fs.writeFileSync(
    path.join(appDir, "src", "page.tsx"),
    `import { Counter } from "./counter";
export default function HomePage() {
  return (
    <main>
      <h1 data-testid="heading">V1014_SSG_HOME</h1>
      <Counter key="home" label="home" />
    </main>
  );
}
`
  );

  fs.writeFileSync(
    path.join(appDir, "src", "other", "page.tsx"),
    `import { Counter } from "../counter";
export default function OtherPage() {
  return (
    <main>
      <h1 data-testid="heading">V1014_SSG_OTHER</h1>
      <Counter key="other" label="other" />
    </main>
  );
}
`
  );

  fs.writeFileSync(
    path.join(appDir, "src", "isr-ttl", "page_functions.ts"),
    `export const revalidate = 1;\n`
  );
  fs.writeFileSync(
    path.join(appDir, "src", "isr-ttl", "page.tsx"),
    `import { Counter } from "../counter";
export default function IsrTtlPage() {
  return (
    <main>
      <h1 data-testid="heading">V1014_ISR_TTL</h1>
      <Counter label="isr" />
    </main>
  );
}
`
  );

  fs.writeFileSync(path.join(appDir, "src", "bare", "no_layout"), "");
  fs.writeFileSync(
    path.join(appDir, "src", "bare", "page.tsx"),
    `import { Counter } from "../counter";
export default function BarePage() {
  return (
    <html lang="en">
      <head><title>Bare 10.0.14</title></head>
      <body>
        <main>
          <h1 data-testid="bare-heading">V1014_BARE_OK</h1>
          <Counter label="bare" />
        </main>
      </body>
    </html>
  );
}
`
  );

  fs.writeFileSync(
    path.join(appDir, "src", "reval", "layout.tsx"),
    `import fs from "node:fs";
import type { ReactNode } from "react";
export default function RevalLayout({ children }: { children: ReactNode }) {
  const st = JSON.parse(fs.readFileSync(${stateFileLit}, "utf8"));
  return (
    <section>
      <div data-testid="reval-layout">L:{st.layoutGen}</div>
      {children}
    </section>
  );
}
`
  );
  fs.writeFileSync(
    path.join(appDir, "src", "reval", "page.tsx"),
    `import fs from "node:fs";
import { Counter } from "../counter";
export default function RevalPage() {
  const st = JSON.parse(fs.readFileSync(${stateFileLit}, "utf8"));
  return (
    <main>
      <div data-testid="reval-page">P:{st.pageGen}</div>
      <Counter label="reval" />
    </main>
  );
}
`
  );

  fs.writeFileSync(
    path.join(appDir, "src", "trigger", "page_functions.ts"),
    `export const revalidate = 0;\n`
  );
  fs.writeFileSync(
    path.join(appDir, "src", "trigger", "page.tsx"),
    `import fs from "node:fs";
import { getContext } from "dinou";
import { revalidateLayout } from "dinou/server";
export default async function TriggerPage() {
  const ctx = getContext();
  if (ctx?.req?.query?.bump === "layout") {
    const st = JSON.parse(fs.readFileSync(${stateFileLit}, "utf8"));
    st.layoutGen += 1;
    fs.writeFileSync(${stateFileLit}, JSON.stringify(st));
    await revalidateLayout("/reval");
  }
  return <main>OK</main>;
}
`
  );

  return { appDir, stateFile };
}

test.describe("Dinou 10.0.14 Browser E2E — Zero Extra Hydration Fetches, Inline RSC & Bundled Layouts", () => {
  test("SSG initial hydration makes 0 /____rsc_*_static____ fetches, hydrates cleanly, preserves pageCache & lazy recomposition", async ({
    page,
  }) => {
    const tmpDir = createTmpDir();
    let srv: ReturnType<typeof spawn> | null = null;
    try {
      const { appDir } = createFixtureApp(tmpDir);
      const nodePath = [
        path.join(appDir, "node_modules"),
        path.join(repoRoot, "node_modules"),
        path.join(dinouRoot, "node_modules"),
      ]
        .filter((p) => fs.existsSync(p))
        .join(path.delimiter);

      const buildRes = spawnSync(process.execPath, [cliPath, "build:node:esbuild"], {
        cwd: appDir,
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: "production", NODE_PATH: nodePath },
        timeout: 180_000,
      });
      expect(buildRes.status, buildRes.stderr || buildRes.stdout).toBe(0);

      const port = await getFreePort();
      const logs: string[] = [];
      srv = spawn(process.execPath, [path.join(appDir, ".dinou/node/server.mjs")], {
        cwd: appDir,
        env: {
          ...process.env,
          NODE_ENV: "production",
          PORT: String(port),
          HOST: "127.0.0.1",
          NODE_PATH: nodePath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      srv.stdout?.on("data", (d) => logs.push(d.toString("utf8")));
      srv.stderr?.on("data", (d) => logs.push(d.toString("utf8")));
      const getLogs = () => logs.join("");

      await waitForReady(port, srv, getLogs);

      const baseUrl = `http://127.0.0.1:${port}`;
      const consoleErrors: string[] = [];
      const pageErrors: string[] = [];
      const rscRequests: string[] = [];

      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("request", (req) => {
        const u = req.url();
        if (u.includes("____rsc_")) {
          rscRequests.push(u);
        }
      });

      // 1. Pure SSG initial load -> MUST make 0 /____rsc_page_static____ & 0 /____rsc_layout_static____ fetches!
      const docResp = await page.goto(`${baseUrl}/`, { waitUntil: "networkidle" });
      expect(docResp?.status()).toBe(200);
      expect(docResp?.headers()["content-length"]).toBeTruthy();
      expect(docResp?.headers()["transfer-encoding"]).toBeUndefined();

      await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 15000 });
      expect(rscRequests, `Expected 0 hydration RSC fetches on /, got: ${JSON.stringify(rscRequests)}`).toEqual([]);

      // Interactive client state works cleanly
      await page.getByTestId("btn-home").click();
      await expect(page.getByTestId("btn-home")).toHaveText("home:1");

      // 2. Soft navigation to /other fetches /____rsc_page_static____/other (or /____rsc_page____/other),
      //    and navigating BACK to / hits pageCache with 0 extra fetches!
      await page.getByTestId("nav-other").click();
      await expect(page.getByTestId("heading")).toHaveText("V1014_SSG_OTHER");
      await page.getByTestId("btn-other").click();
      await expect(page.getByTestId("btn-other")).toHaveText("other:1");

      const countBeforeBack = rscRequests.length;
      await page.getByTestId("nav-home").click();
      await expect(page.getByTestId("heading")).toHaveText("V1014_SSG_HOME");
      expect(
        rscRequests.length,
        "Returning to / via <Link> must reuse client pageCache (0 extra RSC fetches)"
      ).toBe(countBeforeBack);

      // 3. no_layout route hydrates from inline P only with 0 RSC fetches!
      rscRequests.length = 0;
      await page.goto(`${baseUrl}/bare`, { waitUntil: "networkidle" });
      await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 15000 });
      await expect(page.getByTestId("bare-heading")).toHaveText("V1014_BARE_OK");
      await page.getByTestId("btn-bare").click();
      await expect(page.getByTestId("btn-bare")).toHaveText("bare:1");
      expect(rscRequests, "no_layout SSG page must make 0 RSC fetches on initial hydration").toEqual([]);

      // 4. revalidateLayout + lazy HTML recomposition hydrates with 0 RSC fetches & 0 hydration mismatches!
      await httpGet(port, "/trigger?bump=layout");
      rscRequests.length = 0;
      await page.goto(`${baseUrl}/reval`, { waitUntil: "networkidle" });
      await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 15000 });
      await expect(page.getByTestId("reval-layout")).toHaveText("L:2");
      await expect(page.getByTestId("reval-page")).toHaveText("P:1");
      await page.getByTestId("btn-reval").click();
      await expect(page.getByTestId("btn-reval")).toHaveText("reval:1");
      expect(
        rscRequests,
        "Lazy-recomposed SSG page after revalidateLayout must hydrate with 0 RSC fetches"
      ).toEqual([]);

      // 5. Finite ISR 1s client TTL preserved after inline RSC hydration!
      rscRequests.length = 0;
      await page.goto(`${baseUrl}/isr-ttl`, { waitUntil: "networkidle" });
      await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 15000 });
      expect(rscRequests).toEqual([]);
      await page.getByTestId("nav-home").click();
      await expect(page.getByTestId("heading")).toHaveText("V1014_SSG_HOME");
      await new Promise((r) => setTimeout(r, 1200));
      const beforeIsrReturn = rscRequests.length;
      await page.getByTestId("nav-isr").click();
      await expect(page.getByTestId("heading")).toHaveText("V1014_ISR_TTL");
      expect(
        rscRequests.length,
        "ISR revalidate=1 page must expire client pageCache after >1s even when initially hydrated via inline RSC"
      ).toBeGreaterThan(beforeIsrReturn);

      expect(consoleErrors, `Unexpected console errors: ${consoleErrors.join("\n")}`).toEqual([]);
      expect(pageErrors, `Unexpected page errors: ${pageErrors.join("\n")}`).toEqual([]);
    } finally {
      killProcessTree(srv);
      await new Promise((r) => setTimeout(r, 300));
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {}
    }
  });
});
