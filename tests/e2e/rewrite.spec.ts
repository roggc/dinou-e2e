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
    return fs.mkdtempSync(path.join(inRepoParent, "tmp-e2e-rewrite-"));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), "dinou-e2e-rewrite-"));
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

function httpGet(
  port: number,
  reqPath: string,
  extraHeaders: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        headers: { connection: "close", ...extraHeaders },
      },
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

async function waitForReady(
  port: number,
  child: ReturnType<typeof spawn>,
  getLogs: () => string
) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (${child.exitCode}):\n${getLogs()}`);
    }
    try {
      const res = await httpGet(port, "/");
      if (res.status === 200 && res.body.includes("ROOT_HOME_MARKER")) {
        return;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Server did not become ready:\n${getLogs()}`);
}

function createFixtureApp(baseDir: string): { appDir: string; stateFile: string } {
  const appDir = path.join(baseDir, "rewrite-e2e-app");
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
        version: "10.2.2",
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
    path.join(nmDinou, "index.js"),
    `export * from ${JSON.stringify(relTo("index.js"))};\nexport { default } from ${JSON.stringify(relTo("index.js"))};\n`
  );
  fs.writeFileSync(
    path.join(nmDinou, "server.js"),
    `export * from ${JSON.stringify(relTo("server.js"))};\n`
  );
  fs.writeFileSync(
    path.join(nmDinou, "config.js"),
    `export * from ${JSON.stringify(relTo("core/config.js"))};\nexport { default } from ${JSON.stringify(relTo("core/config.js"))};\n`
  );

  fs.writeFileSync(
    path.join(appDir, "package.json"),
    JSON.stringify(
      { name: "rewrite-e2e-app", private: true, type: "module" },
      null,
      2
    )
  );

  const stateFile = path.join(appDir, "state.json");
  fs.writeFileSync(
    stateFile,
    JSON.stringify({ storefrontShell: 100, storefrontKpis: 100 })
  );
  const stateFileLit = JSON.stringify(stateFile);

  const write = (rel: string, content: string) => {
    const full = path.join(appDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  };

  write(
    "dinou.config.mjs",
    `import { defineConfig, getEffectiveHost } from "dinou/config";

export default defineConfig({
  security: {
    exposeRewrittenPathHeader: true,
  },
  plugins: [
    {
      name: "e2e-rewrite-plugin",
      onRequest(request, context) {
        const p = context.req.path;
        if (p === "/____server_function____" && request.method === "POST") {
          return;
        }

        // 1. Rewritten no_layout route
        if (p === "/landing") {
          context.rewrite("/bare/landing");
          return;
        }

        // 2. Cookie A/B experiment on /shop
        if (p === "/shop") {
          const cookie = request.headers.get("cookie") || "";
          const variant = /(?:^|;\\s*)ab=beta(?:;|$)/.test(cookie) ? "beta" : "alpha";
          context.abVariant = variant;
          context.rewrite("/internal/shop/" + variant);
          return;
        }

        // 3. Multi-tenant subdomain routing (taller-norte.localhost)
        const host = getEffectiveHost(request, context);
        if (host === "taller-norte.localhost") {
          context.tenantHost = { shopSlug: "taller-norte", hostname: host };
          if (p === "/") {
            context.rewrite("/storefront/taller-norte");
          } else if (
            !p.startsWith("/storefront/") &&
            !p.startsWith("/item/") &&
            !p.startsWith("/hub") &&
            !p.startsWith("/bare/") &&
            !p.startsWith("/internal/")
          ) {
            context.rewrite("/storefront/taller-norte" + p);
          }
        }
      },
    },
  ],
});
`
  );

  write(
    "src/state.ts",
    `import fs from "node:fs";
const FILE = ${stateFileLit};
export function readS() {
  return JSON.parse(fs.readFileSync(FILE, "utf8"));
}
export function writeS(patch: Record<string, any>) {
  const next = { ...readS(), ...patch };
  fs.writeFileSync(FILE, JSON.stringify(next), "utf8");
  return next;
}
`
  );

  write(
    "src/actions.ts",
    `"use server";
import { redirect } from "dinou";
import { revalidatePath } from "dinou/server";
import { writeS } from "./state";

export async function bumpStorefrontAndReval(nextVal: number) {
  writeS({ storefrontShell: nextVal });
  await revalidatePath("./");
  return { ok: true, nextVal };
}

export async function bumpKpisOnly(nextKpi: number) {
  writeS({ storefrontKpis: nextKpi });
  return { ok: true, nextKpi };
}

export async function redirectToGracias() {
  redirect("./gracias");
}
`
  );

  write(
    "src/client-widgets.tsx",
    `"use client";
import { useState } from "react";
import { useRouter, usePathname, refreshSlot } from "dinou";
import {
  bumpStorefrontAndReval,
  bumpKpisOnly,
  redirectToGracias,
} from "./actions";

export function LayoutCounter({ id }: { id: string }) {
  const [n, setN] = useState(0);
  const pathname = usePathname();
  return (
    <div data-testid={\`layout-counter-\${id}\`}>
      <button
        type="button"
        data-testid={\`inc-\${id}\`}
        onClick={() => setN((v) => v + 1)}
      >
        {\`cnt:\${n}\`}
      </button>
      <span data-testid={\`pathname-\${id}\`}>{pathname}</span>
    </div>
  );
}

export function StorefrontActions() {
  const router = useRouter();
  const [status, setStatus] = useState("idle");

  return (
    <div data-testid="sf-actions">
      <button
        type="button"
        data-testid="btn-refresh-kpis"
        onClick={async () => {
          setStatus("kpis-pending");
          await bumpKpisOnly(250);
          await refreshSlot("shop-kpis", { fresh: true });
          setStatus("kpis-done");
        }}
      >
        Refresh KPIs Slot
      </button>
      <button
        type="button"
        data-testid="btn-reval-relative"
        onClick={async () => {
          setStatus("reval-pending");
          await bumpStorefrontAndReval(350);
          router.refresh();
          setStatus("reval-done");
        }}
      >
        Revalidate Relative
      </button>
      <button
        type="button"
        data-testid="btn-redirect-gracias"
        onClick={async () => {
          await redirectToGracias();
        }}
      >
        Redirect Gracias
      </button>
      <span data-testid="sf-action-status">{status}</span>
    </div>
  );
}

export function ShopRefreshButton() {
  const router = useRouter();
  const pathname = usePathname();
  return (
    <div>
      <button
        type="button"
        data-testid="btn-shop-refresh"
        onClick={() => router.refresh()}
      >
        Refresh Shop
      </button>
      <span data-testid="shop-client-pathname">{pathname}</span>
    </div>
  );
}
`
  );

  // Root Layout + Home + Hub + Shared Item
  write("src/layout_functions.ts", `export const revalidate = 3600;\n`);
  write(
    "src/layout.tsx",
    `import type { ReactNode } from "react";
import { Link } from "dinou";
import { LayoutCounter } from "./client-widgets";

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>RootApp</title></head>
      <body>
        <header id="root-layout" data-testid="root-layout">
          <span>ROOT_LAYOUT_CHROME</span>
          <LayoutCounter id="root" />
          <nav>
            <Link href="/" data-testid="root-link-home">Home</Link>
            <Link href="/item/itm-1" data-testid="root-link-item">Item 1</Link>
            <Link href="/landing" data-testid="root-link-landing">Landing</Link>
            <Link href="/shop" prefetch data-testid="root-link-shop-prefetch">Shop Prefetch</Link>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
`
  );
  write(
    "src/page.tsx",
    `export default function RootHome() {
  return <div data-testid="root-home">ROOT_HOME_MARKER</div>;
}
`
  );
  write(
    "src/hub/page.tsx",
    `export default function HubPage() {
  return <div data-testid="hub-page">HUB_PAGE_OK</div>;
}
`
  );
  write(
    "src/item/[id]/page_functions.ts",
    `export const revalidate = 3600;
export function getStaticPaths() { return ["itm-1"]; }
`
  );
  write(
    "src/item/[id]/page.tsx",
    `export default function ItemPage({ params }: { params: { id: string } }) {
  return <article data-testid="item-page">{\`ITEM_DETAIL:\${params.id}\`}</article>;
}
`
  );

  // Storefront [shop] (reset_layout + PPR + DinouCacheSlot + /about + /gracias + not_found)
  write("src/storefront/[shop]/reset_layout", "");
  write(
    "src/storefront/[shop]/layout_functions.ts",
    `export const ppr = true;
export const revalidate = 3600;
export function getStaticPaths() { return ["taller-norte"]; }
`
  );
  write(
    "src/storefront/[shop]/layout.tsx",
    `import type { ReactNode } from "react";
import { Link } from "dinou";
import { LayoutCounter } from "../../client-widgets";

export default function StorefrontLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { shop: string };
}) {
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>{\`Storefront \${params.shop}\`}</title></head>
      <body>
        <header id="storefront-layout" data-testid="storefront-layout">
          <span>{\`STOREFRONT_CHROME:\${params.shop}\`}</span>
          <LayoutCounter id="sf" />
          <nav>
            <Link href="/" data-testid="sf-link-home">SF Home</Link>
            <Link href="/about" data-testid="sf-link-about">SF About</Link>
            <Link href="/item/itm-1" data-testid="sf-link-item">Shared Item</Link>
            <Link href="/landing" data-testid="sf-link-landing">Bare Landing</Link>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
`
  );
  write(
    "src/storefront/[shop]/not_found.tsx",
    `export default function StorefrontNotFound({ params }: { params: { shop: string } }) {
  return <div data-testid="sf-not-found">{\`SF_BRANDED_404:\${params.shop}\`}</div>;
}
`
  );
  write(
    "src/storefront/[shop]/page_functions.ts",
    `export const ppr = true;
export const revalidate = 3600;
export function getStaticPaths() { return ["taller-norte"]; }
`
  );
  write(
    "src/storefront/[shop]/page.tsx",
    `import { Suspense } from "react";
import { getContext } from "dinou";
import { DinouCacheSlot } from "dinou/server";
import { readS } from "../../state";
import { StorefrontActions } from "../../client-widgets";

async function SfLiveHole() {
  await new Promise((r) => setTimeout(r, 8));
  const ctx = getContext() as any;
  return (
    <span data-testid="sf-hole-info">
      {\`PUB:\${ctx?.req?.publicPath}|INT:\${ctx?.req?.path}\`}
    </span>
  );
}

export default function StorefrontHome({ params }: { params: { shop: string } }) {
  const s = readS();
  return (
    <section data-testid="sf-home-page">
      <span data-testid="sf-shell-seq">{\`SHELL:\${s.storefrontShell}\`}</span>
      <DinouCacheSlot id="shop-kpis" tag="shop-kpis-tag" revalidate={3600}>
        {async () => {
          const live = readS();
          return <span data-testid="sf-kpis-val">{\`KPIS:\${live.storefrontKpis}\`}</span>;
        }}
      </DinouCacheSlot>
      <Suspense fallback={<span>FB_SF</span>}>
        <SfLiveHole />
      </Suspense>
      <StorefrontActions />
    </section>
  );
}
`
  );
  write(
    "src/storefront/[shop]/about/page_functions.ts",
    `export const revalidate = 3600;
export function getStaticPaths() { return ["taller-norte"]; }
`
  );
  write(
    "src/storefront/[shop]/about/page.tsx",
    `export default function StorefrontAbout({ params }: { params: { shop: string } }) {
  return <section data-testid="sf-about-page">{\`SF_ABOUT:\${params.shop}\`}</section>;
}
`
  );
  write(
    "src/storefront/[shop]/gracias/page_functions.ts",
    `export const revalidate = 3600;
export function getStaticPaths() { return ["taller-norte"]; }
`
  );
  write(
    "src/storefront/[shop]/gracias/page.tsx",
    `export default function StorefrontGracias({ params }: { params: { shop: string } }) {
  return <section data-testid="sf-gracias-page">{\`SF_GRACIAS:\${params.shop}\`}</section>;
}
`
  );

  // Rewritten no_layout route
  write("src/bare/landing/no_layout", "");
  write("src/bare/landing/page_functions.ts", `export const revalidate = 3600;\n`);
  write(
    "src/bare/landing/page.tsx",
    `import { Link } from "dinou";
export default function BareLanding() {
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>BareLanding</title></head>
      <body>
        <main data-testid="bare-landing-page">
          <span>BARE_NO_LAYOUT_OK</span>
          <Link href="/hub" data-testid="bare-link-hub">Back to Hub</Link>
        </main>
      </body>
    </html>
  );
}
`
  );

  // Cookie A/B Shop routes with distinct nested PPR layouts (alpha vs beta)
  for (const variant of ["alpha", "beta"]) {
    write(
      `src/internal/shop/${variant}/layout_functions.ts`,
      `export const ppr = true;\nexport const revalidate = 3600;\n`
    );
    write(
      `src/internal/shop/${variant}/layout.tsx`,
      `import type { ReactNode } from "react";
export default function VariantLayout({ children }: { children: ReactNode }) {
  return (
    <div data-testid="shop-layout-${variant}">
      <span>LAYOUT_${variant.toUpperCase()}</span>
      {children}
    </div>
  );
}
`
    );
    write(
      `src/internal/shop/${variant}/page_functions.ts`,
      `export const ppr = true;\nexport const revalidate = 3600;\n`
    );
    write(
      `src/internal/shop/${variant}/page.tsx`,
      `import { Suspense } from "react";
import { getContext } from "dinou";
import { ShopRefreshButton } from "../../../client-widgets";

async function VariantHole() {
  await new Promise((r) => setTimeout(r, 8));
  const ctx = getContext() as any;
  return <span data-testid="shop-hole-${variant}">{\`HOLE_${variant.toUpperCase()}:\${ctx?.req?.publicPath}\`}</span>;
}

export default function VariantPage() {
  return (
    <section data-testid="shop-page-${variant}">
      <span>PAGE_${variant.toUpperCase()}</span>
      <Suspense fallback={<span>FB_${variant}</span>}>
        <VariantHole />
      </Suspense>
      <ShopRefreshButton />
    </section>
  );
}
`
    );
  }

  return { appDir, stateFile };
}

test.describe("Dinou Native Request URL Rewrite Browser E2E (ww-dinou-rewrite.md)", () => {
  test("Multi-tenant subdomain SPA navigation (sibling & cross-layout), popstate, no_layout, Cookie A/B atomic layout swap, prefetch volatility, slot refresh, relative revalidatePath/redirect & branded 404", async ({
    page,
    context,
    browserName,
  }) => {
    test.setTimeout(150000);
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

      const buildRes = spawnSync(
        process.execPath,
        [cliPath, "build:node:esbuild"],
        {
          cwd: appDir,
          encoding: "utf8",
          env: { ...process.env, NODE_ENV: "production", NODE_PATH: nodePath },
          timeout: 90000,
        }
      );
      expect(
        buildRes.status,
        `build:node:esbuild failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
      ).toBe(0);

      const port = await getFreePort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const tenantUrl = `http://taller-norte.localhost:${port}`;
      let logs = "";
      srv = spawn(process.execPath, [cliPath, "start:node:esbuild"], {
        cwd: appDir,
        env: {
          ...process.env,
          NODE_ENV: "production",
          PORT: String(port),
          NODE_PATH: nodePath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      srv.stdout?.on("data", (d) => (logs += d.toString()));
      srv.stderr?.on("data", (d) => (logs += d.toString()));

      await waitForReady(port, srv, () => logs);

      const hydrationErrors: string[] = [];
      page.on("pageerror", (err) => hydrationErrors.push(err.message));
      page.on("console", (msg) => {
        if (msg.type() === "error" || msg.type() === "warning") {
          const t = msg.text();
          if (
            /hydration|did not match|server-rendered HTML|#418|#425|minified react error/i.test(
              t
            )
          ) {
            hydrationErrors.push(t);
          }
        }
      });

      // ------------------------------------------------------------------
      // PART A: Cookie A/B Switch + router.refresh() Atomic Layout Swap
      //         + <Link prefetch> Volatility + Rewritten no_layout (all browsers)
      // ------------------------------------------------------------------
      await context.addCookies([{ name: "ab", value: "alpha", url: baseUrl }]);
      await page.goto(`${baseUrl}/shop`);
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 15000 });

      await expect(page.getByTestId("shop-layout-alpha")).toBeVisible();
      await expect(page.getByTestId("shop-page-alpha")).toBeVisible();
      await expect(page.getByTestId("shop-hole-alpha")).toHaveText("HOLE_ALPHA:/shop");
      await expect(page.getByTestId("shop-client-pathname")).toHaveText("/shop");
      expect(new URL(page.url()).pathname).toBe("/shop");

      // Flip cookie alpha -> beta and trigger router.refresh() -> atomic layout swap while URL stays /shop
      await context.addCookies([{ name: "ab", value: "beta", url: baseUrl }]);
      await page.getByTestId("btn-shop-refresh").click();
      await expect(page.getByTestId("shop-layout-beta")).toBeVisible({ timeout: 15000 });
      await expect(page.getByTestId("shop-page-beta")).toBeVisible();
      await expect(page.getByTestId("shop-hole-beta")).toHaveText("HOLE_BETA:/shop");
      expect(new URL(page.url()).pathname).toBe("/shop");

      // <Link prefetch> volatility: hover while ab=alpha, flip to beta, click -> MUST render beta!
      await context.addCookies([{ name: "ab", value: "alpha", url: baseUrl }]);
      await page.goto(`${baseUrl}/hub`);
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 15000 });
      const prefetchDone = page
        .waitForResponse(
          (r) => r.url().includes("/____rsc_page____/shop") && r.status() === 200,
          { timeout: 10000 }
        )
        .catch(() => null);
      await page.getByTestId("root-link-shop-prefetch").hover();
      await prefetchDone;

      await context.addCookies([{ name: "ab", value: "beta", url: baseUrl }]);
      await page.getByTestId("root-link-shop-prefetch").click();
      await expect(page.getByTestId("shop-layout-beta")).toBeVisible({ timeout: 15000 });
      await expect(page.getByTestId("shop-page-beta")).toBeVisible();
      expect(new URL(page.url()).pathname).toBe("/shop");

      // Rewritten no_layout target: soft <Link href="/landing"> + direct SSR
      await page.getByTestId("root-link-landing").click();
      await expect(page.getByTestId("bare-landing-page")).toBeVisible({ timeout: 15000 });
      await expect(page.getByTestId("root-layout")).toHaveCount(0);
      expect(new URL(page.url()).pathname).toBe("/landing");

      await page.goto(`${baseUrl}/landing`);
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 15000 });
      await expect(page.getByTestId("bare-landing-page")).toBeVisible();
      const landingLayoutGlobal = await page.evaluate(
        () => (window as any).__DINOU_REWRITTEN_LAYOUT_KEY__
      );
      expect(landingLayoutGlobal).toBeNull();

      // ------------------------------------------------------------------
      // PART B: Multi-tenant subdomain http://taller-norte.localhost:<port>/
      //         (RFC 6761 resolves *.localhost -> 127.0.0.1 natively in Chromium & Firefox)
      // ------------------------------------------------------------------
      let tenantReachable = true;
      try {
        await page.goto(`${tenantUrl}/`, { timeout: 10000 });
      } catch {
        // Some WebKit environments lack RFC 6761 *.localhost DNS resolution
        if (browserName === "webkit") {
          tenantReachable = false;
        } else {
          throw new Error(`Expected ${tenantUrl}/ to resolve via RFC 6761 on ${browserName}`);
        }
      }

      if (tenantReachable) {
        await page.waitForSelector('body[data-hydrated="true"]', { timeout: 15000 });
        await expect(page.getByTestId("storefront-layout")).toContainText(
          "STOREFRONT_CHROME:taller-norte"
        );
        await expect(page.getByTestId("sf-home-page")).toBeVisible();
        await expect(page.getByTestId("sf-shell-seq")).toHaveText("SHELL:100");
        await expect(page.getByTestId("sf-kpis-val")).toHaveText("KPIS:100");
        await expect(page.getByTestId("sf-hole-info")).toHaveText(
          "PUB:/|INT:/storefront/taller-norte"
        );
        await expect(page.getByTestId("pathname-sf")).toHaveText("/");
        expect(new URL(page.url()).pathname).toBe("/");

        // Increment StorefrontLayout state before sibling navigation
        await page.getByTestId("inc-sf").click();
        await expect(page.getByTestId("inc-sf")).toHaveText("cnt:1");

        // Sibling rewritten SPA nav: / -> /about (StorefrontLayout MUST stay mounted!)
        await page.getByTestId("sf-link-about").click();
        await expect(page.getByTestId("sf-about-page")).toHaveText(
          "SF_ABOUT:taller-norte",
          { timeout: 15000 }
        );
        expect(new URL(page.url()).pathname).toBe("/about");
        await expect(page.getByTestId("inc-sf")).toHaveText("cnt:1");

        // Navigating back & forth between known sibling rewritten routes (/about -> / -> /about)
        // MUST keep StorefrontLayout mounted AND issue 0 /____rsc_layout____ fetches!
        const layoutFetches: string[] = [];
        const onReq = (r: { url: () => string }) => {
          if (r.url().includes("/____rsc_layout")) {
            layoutFetches.push(r.url());
          }
        };
        page.on("request", onReq);
        await page.getByTestId("sf-link-home").click();
        await expect(page.getByTestId("sf-home-page")).toBeVisible({ timeout: 15000 });
        await page.getByTestId("sf-link-about").click();
        await expect(page.getByTestId("sf-about-page")).toHaveText(
          "SF_ABOUT:taller-norte",
          { timeout: 15000 }
        );
        expect(new URL(page.url()).pathname).toBe("/about");
        await expect(page.getByTestId("inc-sf")).toHaveText("cnt:1");
        expect(layoutFetches).toEqual([]);
        page.off("request", onReq);

        // Cross-layout SPA nav Direction A: /about (StorefrontLayout) -> /item/itm-1 (RootLayout "/")
        await page.getByTestId("sf-link-item").click();
        await expect(page.getByTestId("root-layout")).toBeVisible({ timeout: 15000 });
        await expect(page.getByTestId("storefront-layout")).toHaveCount(0);
        await expect(page.getByTestId("item-page")).toHaveText("ITEM_DETAIL:itm-1");
        expect(new URL(page.url()).pathname).toBe("/item/itm-1");

        // Cross-layout SPA nav Direction B: /item/itm-1 (RootLayout "/") -> / (StorefrontLayout)
        // Must NOT collide on layoutCache.get("/")!
        await page.getByTestId("root-link-home").click();
        await expect(page.getByTestId("storefront-layout")).toBeVisible({ timeout: 15000 });
        await expect(page.getByTestId("root-layout")).toHaveCount(0);
        await expect(page.getByTestId("sf-home-page")).toBeVisible();
        expect(new URL(page.url()).pathname).toBe("/");

        // popstate Back -> /item/itm-1 (RootLayout) -> Forward -> / (StorefrontLayout)
        await page.goBack();
        await expect(page.getByTestId("root-layout")).toBeVisible({ timeout: 15000 });
        await expect(page.getByTestId("item-page")).toHaveText("ITEM_DETAIL:itm-1");
        await page.goForward();
        await expect(page.getByTestId("storefront-layout")).toBeVisible({ timeout: 15000 });
        await expect(page.getByTestId("sf-home-page")).toBeVisible();

        // Granular <DinouCacheSlot> refreshSlot("shop-kpis", { fresh: true }) from rewritten "/"
        await page.getByTestId("btn-refresh-kpis").click();
        await expect(page.getByTestId("sf-action-status")).toHaveText("kpis-done", {
          timeout: 15000,
        });
        await expect(page.getByTestId("sf-kpis-val")).toHaveText("KPIS:250");

        // Server Function relative revalidatePath("./") + client pageCache eviction
        await page.getByTestId("btn-reval-relative").click();
        await expect(page.getByTestId("sf-shell-seq")).toHaveText("SHELL:350", {
          timeout: 15000,
        });

        // Server Function relative redirect("./gracias") MUST navigate to /gracias (NEVER /storefront/taller-norte/gracias!)
        await page.getByTestId("btn-redirect-gracias").click();
        await expect(page.getByTestId("sf-gracias-page")).toHaveText(
          "SF_GRACIAS:taller-norte",
          { timeout: 15000 }
        );
        expect(new URL(page.url()).pathname).toBe("/gracias");

        // Branded 404 on tenant host
        const nfRes = await page.goto(`${tenantUrl}/does-not-exist`);
        expect(nfRes?.status()).toBe(404);
        await expect(page.getByTestId("sf-not-found")).toHaveText(
          "SF_BRANDED_404:taller-norte"
        );
      }

      expect(
        hydrationErrors,
        `Unexpected hydration/runtime errors:\n${hydrationErrors.join("\n")}`
      ).toEqual([]);
    } finally {
      killProcessTree(srv);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
