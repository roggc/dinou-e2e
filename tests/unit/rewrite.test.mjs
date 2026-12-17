import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const REPO_ROOT = process.cwd();
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(
        path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js")
      )
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");

const CLI_PATH = path.join(DINOU_ROOT, "cli.js");

const rewriteMod = await import(
  pathToFileURL(path.join(DINOU_ROOT, "core", "rewrite.js")).href
);
const {
  MAX_REWRITES,
  REWRITE_NONE_LAYOUT_TOKEN,
  validateRewriteTarget,
  getEffectiveHost,
  mergeRewriteQuery,
  appendVaryHeader,
  buildRewriteBootstrapScript,
  createHeadCloseInjector,
  applyRewriteToResponse,
} = rewriteMod;

function removeDirSafe(dirPath) {
  try {
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 50,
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
// 1. PURE UNIT TESTS: dinou/core/rewrite.js utilities & security invariants
// ============================================================================
test("1. rewrite.js pure unit tests: target validation, getEffectiveHost, query merge, Vary, chunk-safe head injector & applyRewriteToResponse", async () => {
  // 1A. validateRewriteTarget — valid paths
  assert.equal(MAX_REWRITES, 4);
  assert.equal(REWRITE_NONE_LAYOUT_TOKEN, "__NONE__");

  const okRoot = validateRewriteTarget("/");
  assert.equal(okRoot.ok, true);
  assert.equal(okRoot.pathname, "/");

  const okSub = validateRewriteTarget("/storefront/taller-norte/?sort=desc&tag=a&tag=b#frag");
  assert.equal(okSub.ok, true);
  assert.equal(okSub.pathname, "/storefront/taller-norte");
  assert.equal(okSub.searchParams.get("sort"), "desc");
  assert.deepEqual(okSub.searchParams.getAll("tag"), ["a", "b"]);

  // 1B. validateRewriteTarget — security rejections
  const invalidTargets = [
    "",
    "   ",
    null,
    123,
    "https://evil.invalid/storefront",
    "http://evil.invalid/x",
    "//evil.invalid/x",
    "/\\evil.invalid/x",
    "/a\\b",
    "/a\x00b",
    "/a\nb",
    "/../etc/passwd",
    "/storefront/../secret",
    "/storefront/./foo",
    "/storefront/%2e%2e/secret",
    "/storefront/%2f/foo",
    "/storefront/%ZZ",
    "/____rsc_page____/x",
    "/____rsc_layout____/x",
    "/____rsc_slot____/x",
    "/____server_function____",
    "/__DINOU_STATUS_PLAYWRIGHT__",
    "/.dinou/dist2/index.html",
    "/.dinou",
    "/__dinou_dist2/storefront/index.html",
  ];
  for (const bad of invalidTargets) {
    const res = validateRewriteTarget(bad);
    assert.equal(res.ok, false, `Expected validateRewriteTarget(${JSON.stringify(bad)}) to reject`);
  }

  // 1C. getEffectiveHost — trustProxy off vs on, includePort, IPv6
  const reqSpoofed = new Request("http://127.0.0.1:3000/", {
    headers: {
      host: "Taller-Norte.Localhost:3000",
      "x-forwarded-host": "evil.attacker.com:8443",
    },
  });
  assert.equal(
    getEffectiveHost(reqSpoofed, null, { config: { security: { trustProxy: false } } }),
    "taller-norte.localhost"
  );
  assert.equal(
    getEffectiveHost(reqSpoofed, null, {
      includePort: true,
      config: { security: { trustProxy: false } },
    }),
    "taller-norte.localhost:3000"
  );
  assert.equal(
    getEffectiveHost(reqSpoofed, null, { config: { security: { trustProxy: true } } }),
    "evil.attacker.com"
  );
  assert.equal(
    getEffectiveHost(
      new Request("http://[::1]:3000/", { headers: { host: "[::1]:3000" } }),
      null,
      { config: { security: { trustProxy: false } } }
    ),
    "[::1]"
  );

  // 1D. mergeRewriteQuery — merge, replace, preserve & proto guard
  {
    const q = { sort: "asc", page: "2" };
    const sp = new URLSearchParams("source=sub&sort=desc&__proto__=polluted");
    const search = mergeRewriteQuery(q, sp, "merge");
    assert.deepEqual(q, { sort: "desc", page: "2", source: "sub" });
    assert.equal(Object.prototype.hasOwnProperty.call(q, "__proto__"), false);
    assert.ok(search.includes("sort=desc") && search.includes("page=2") && search.includes("source=sub"));
  }
  {
    const q = { sort: "asc", page: "2" };
    const sp = new URLSearchParams("source=sub&sort=desc");
    mergeRewriteQuery(q, sp, "replace");
    assert.deepEqual(q, { source: "sub", sort: "desc" });
  }
  {
    const q = { sort: "asc", page: "2" };
    const sp = new URLSearchParams("source=sub&sort=desc");
    mergeRewriteQuery(q, sp, "preserve");
    assert.deepEqual(q, { sort: "asc", page: "2" });
  }

  // 1E. appendVaryHeader
  {
    const h = new Headers({ Vary: "Accept-Encoding" });
    appendVaryHeader(h, ["Host", "accept-encoding", "X-Forwarded-Host"]);
    assert.equal(h.get("vary"), "Accept-Encoding, Host, X-Forwarded-Host");
  }
  {
    const hStar = new Headers({ Vary: "*" });
    appendVaryHeader(hStar, ["Host"]);
    assert.equal(hStar.get("vary"), "*");
  }

  // 1F. createHeadCloseInjector — straddling </head> across chunks + fallback
  {
    const inj = createHeadCloseInjector("<script>window.__DINOU_REWRITTEN__=true;</script>");
    const out =
      inj.write("<html><head><title>X</title></he") +
      inj.write("ad><body>ok</body></html>") +
      inj.end();
    assert.equal(
      out,
      "<html><head><title>X</title><script>window.__DINOU_REWRITTEN__=true;</script></head><body>ok</body></html>"
    );
  }
  {
    const injNoHead = createHeadCloseInjector("<script>X</script>");
    const out = injNoHead.write("<div>fragment</div>") + injNoHead.end();
    assert.equal(out, "<div>fragment</div><script>X</script>");
  }

  // 1G. buildRewriteBootstrapScript & applyRewriteToResponse
  {
    const scriptNull = buildRewriteBootstrapScript({
      activeLayoutKey: null,
      targetPath: "/bare/landing",
      clientCache: "dynamic",
      exposeRewrittenPath: false,
    });
    assert.ok(scriptNull.includes("window.__DINOU_REWRITTEN__=true;"));
    assert.ok(scriptNull.includes("window.__DINOU_REWRITTEN_LAYOUT_KEY__=null;"));
    assert.ok(!scriptNull.includes("__DINOU_REWRITTEN_TARGET_PATH__"));
  }
  {
    const htmlRes = new Response("<html><head></head><body>hi</body></html>", {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        ETag: '"abc"',
        "Content-Length": "40",
      },
    });
    const outRes = applyRewriteToResponse(
      htmlRes,
      {
        isRewritten: true,
        activeLayoutKey: "/storefront/taller-norte",
        targetPath: "/storefront/taller-norte",
        status: 410,
        varyOnHost: true,
        clientCache: "dynamic",
      },
      { trustProxy: true, exposeRewrittenPath: true }
    );
    assert.equal(outRes.status, 410);
    assert.equal(outRes.headers.get("etag"), null);
    assert.equal(outRes.headers.get("content-length"), null);
    assert.equal(outRes.headers.get("vary"), "Host, X-Forwarded-Host");
    const body = await outRes.text();
    assert.ok(body.includes('window.__DINOU_REWRITTEN_LAYOUT_KEY__="/storefront/taller-norte";'));
  }
  {
    const rscRes = new Response("0:{}", {
      status: 200,
      headers: {
        "Content-Type": "text/x-component",
        "X-Dinou-Cache-Mode": "static",
        "X-Dinou-Revalidate": "3600",
      },
    });
    const outRsc = applyRewriteToResponse(
      rscRes,
      {
        isRewritten: true,
        activeLayoutKey: null,
        targetPath: "/bare/landing",
        varyOnHost: true,
        clientCache: "dynamic",
      },
      { isRscWireRequest: true, isRscPageRequest: true, exposeRewrittenPath: true }
    );
    assert.equal(outRsc.headers.get("x-dinou-rewritten"), "1");
    assert.equal(outRsc.headers.get("x-dinou-layout-key"), "__NONE__");
    assert.equal(outRsc.headers.get("x-dinou-rewritten-path"), "/bare/landing");
    assert.equal(outRsc.headers.get("x-dinou-cache-mode"), "dynamic");
    assert.equal(outRsc.headers.get("x-dinou-revalidate"), null);
    assert.equal(outRsc.headers.get("vary"), "Host");
  }
  // 1H. Non-Latin-1 Unicode/CJK/Emoji ByteString safety on X-Dinou-Layout-Key & X-Dinou-Rewritten-Path
  {
    const nonRewrittenUnicode = applyRewriteToResponse(
      new Response("0:{}", { status: 200, headers: { "Content-Type": "text/x-component" } }),
      {
        isRewritten: false,
        activeLayoutKey: "/t-3d-cube/encoded-params/東京",
      },
      { isRscWireRequest: true, isRscPageRequest: true }
    );
    assert.equal(
      nonRewrittenUnicode.headers.get("x-dinou-layout-key"),
      "/t-3d-cube/encoded-params/%E6%9D%B1%E4%BA%AC"
    );

    const rewrittenUnicodeRaw = applyRewriteToResponse(
      new Response("0:{}", { status: 200, headers: { "Content-Type": "text/x-component" } }),
      {
        isRewritten: true,
        activeLayoutKey: "/storefront/東京-🚀",
        targetPath: "/storefront/東京-🚀/ramen bowl",
        varyOnHost: true,
        clientCache: "dynamic",
      },
      { isRscWireRequest: true, isRscPageRequest: true, exposeRewrittenPath: true }
    );
    assert.equal(
      rewrittenUnicodeRaw.headers.get("x-dinou-layout-key"),
      "/storefront/%E6%9D%B1%E4%BA%AC-%F0%9F%9A%80"
    );
    assert.equal(
      rewrittenUnicodeRaw.headers.get("x-dinou-rewritten-path"),
      "/storefront/%E6%9D%B1%E4%BA%AC-%F0%9F%9A%80/ramen%20bowl"
    );

    // Already percent-encoded targetPath from validateRewriteTarget() must NOT be double-encoded
    const rewrittenAlreadyEncoded = applyRewriteToResponse(
      new Response("0:{}", { status: 200, headers: { "Content-Type": "text/x-component" } }),
      {
        isRewritten: true,
        activeLayoutKey: "/storefront/café",
        targetPath: "/storefront/caf%C3%A9/cr%C3%A8me%20br%C3%BBl%C3%A9e",
        varyOnHost: true,
        clientCache: "dynamic",
      },
      { isRscWireRequest: true, isRscPageRequest: true, exposeRewrittenPath: true }
    );
    assert.equal(
      rewrittenAlreadyEncoded.headers.get("x-dinou-layout-key"),
      "/storefront/caf%C3%A9"
    );
    assert.equal(
      rewrittenAlreadyEncoded.headers.get("x-dinou-rewritten-path"),
      "/storefront/caf%C3%A9/cr%C3%A8me%20br%C3%BBl%C3%A9e"
    );
  }
});

// ============================================================================
// 2. FULL COMPILED NODE AOT INTEGRATION ACROSS ESBUILD, ROLLUP & WEBPACK
//    Covers all server/3D-cache/security/export-static scenarios from ww-dinou-rewrite.md §9
// ============================================================================
test("2. Native context.rewrite() end-to-end integration: 3D cache isolation, PPR + CSP nonce, no_layout, query policies, status override, plugin chaining vs sentinel, slots, Server Functions, branded 404, Vary: Host, 403 anti-forging & security rejections (Esbuild, Rollup, Webpack)", async () => {
  const bundlers = ["esbuild", "rollup", "webpack"];

  for (const bundler of bundlers) {
    const tmpApp = createFixtureDir(`rewrite-reg-${bundler}-`);
    try {
      writeDinouShim(tmpApp);
      fs.writeFileSync(
        path.join(tmpApp, "package.json"),
        JSON.stringify(
          { name: `rewrite-reg-${bundler}`, private: true, type: "module" },
          null,
          2
        )
      );
      fs.writeFileSync(
        path.join(tmpApp, "rw-state.json"),
        JSON.stringify({
          storefrontShell: 100,
          storefrontKpis: 100,
          opsProtected: 100,
        })
      );

      const write = (rel, content) => {
        const full = path.join(tmpApp, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, "utf8");
      };

      // dinou.config.mjs exercising multi-tenant host rewrite, query policies,
      // status override, no_layout, chaining vs sentinel, CSP nonce, security probes & loop guard
      write(
        "dinou.config.mjs",
        `import { defineConfig, getEffectiveHost } from "dinou/config";

export default defineConfig({
  security: {
    trustProxy: false,
    exposeRewrittenPathHeader: true,
  },
  plugins: [
    {
      name: "rw-router-plugin",
      onRequest(request, context) {
        const p = context.req.path;

        // Probe: calling context.rewrite() directly on POST /____server_function____ must throw!
        if (p === "/____server_function____") {
          if (request.headers.get("x-test-illegal-sf-rewrite") === "1") {
            let blocked = false;
            try {
              context.rewrite("/storefront/taller-norte");
            } catch (e) {
              blocked = true;
            }
            return Response.json({ blocked });
          }
          return;
        }

        // Security validation probe endpoint
        if (p === "/_probe/security") {
          const results = {};
          const badTargets = [
            "https://evil.invalid",
            "//evil.invalid/x",
            "/\\\\evil.invalid",
            "/../etc/passwd",
            "/____rsc_page____/x",
            "/____server_function____",
            "/.dinou/dist2",
            "/__dinou_dist2/x",
          ];
          for (const bad of badTargets) {
            try {
              context.rewrite(bad);
              results[bad] = "ALLOWED";
            } catch (e) {
              results[bad] = "REJECTED";
            }
          }
          // Loop guard (> MAX_REWRITES = 4)
          try {
            for (let i = 1; i <= 5; i++) {
              context.rewrite("/loop-hop-" + i);
            }
            results.loopGuard = "ALLOWED";
          } catch (e) {
            results.loopGuard = "REJECTED";
          }
          return Response.json(results);
        }

        // Sentinel short-circuit vs chained plugin test
        if (p === "/sentinel-entry") {
          return context.rewrite("/sentinel-target");
        }
        if (p === "/chained-ops") {
          context.rewrite("/ops/taller-norte");
          return;
        }

        // Query policy tests
        if (p === "/q-merge") {
          context.rewrite("/qtest?source=sub&sort=desc", { query: "merge" });
          return;
        }
        if (p === "/q-replace") {
          context.rewrite("/qtest?source=sub&sort=desc", { query: "replace" });
          return;
        }
        if (p === "/q-preserve") {
          context.rewrite("/qtest?source=sub&sort=desc", { query: "preserve" });
          return;
        }

        // Status override + preserve clientCache test
        if (p === "/gone-vanity") {
          context.rewrite("/status-target", { status: 410, clientCache: "preserve" });
          return;
        }

        // Rewritten no_layout test
        if (p === "/landing") {
          context.rewrite("/bare/landing");
          return;
        }

        // Multi-tenant subdomain host rewrite (taller-norte.localhost & tienda-sur.localhost)
        const host = getEffectiveHost(request, context);
        const tenantSlug =
          host === "taller-norte.localhost"
            ? "taller-norte"
            : host === "tienda-sur.localhost"
              ? "tienda-sur"
              : null;
        if (tenantSlug) {
          // Leave /catalog free of custom plugin context properties and under non-PPR /tenants/
          // so handler.js exercises full inFlightGenerations stampede coalescing under multi-tenant concurrency!
          if (p === "/catalog") {
            context.rewrite("/tenants/" + tenantSlug + "/catalog");
          } else {
            context.tenantHost = { shopSlug: tenantSlug, hostname: host };
            if (p === "/") {
              context.rewrite("/storefront/" + tenantSlug);
            } else if (
              !p.startsWith("/storefront/") &&
              !p.startsWith("/tenants/") &&
              !p.startsWith("/item/") &&
              !p.startsWith("/ops/")
            ) {
              context.rewrite("/storefront/" + tenantSlug + p);
            }
          }
        }
      },
    },
    {
      name: "rw-downstream-rbac-and-csp-plugin",
      onRequest(request, context) {
        const p = context.req.path;
        context.res.setHeader("X-Downstream-Plugin-Ran", "1");

        // RBAC guard on /ops/ (must run when Plugin 1 calls context.rewrite without return!)
        if (p.startsWith("/ops/")) {
          const cookie = request.headers.get("cookie") || "";
          if (!cookie.includes("ops_auth=ok")) {
            return new Response("", {
              status: 302,
              headers: { Location: "/login?from=ops" },
            });
          }
        }

        // Stamp CSP nonce on rewritten storefront requests when header x-enable-csp=1 is present
        if (request.headers.get("x-enable-csp") === "1") {
          const nonce = "RW_CSP_NONCE_12345";
          context.res.setHeader(
            "Content-Security-Policy",
            "default-src 'self'; script-src 'self' 'nonce-" + nonce + "'"
          );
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
import path from "node:path";
const FILE = path.resolve(process.cwd(), "rw-state.json");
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
import { getContext, redirect } from "dinou";
import { revalidatePath } from "dinou/server";
import { writeS } from "./state";

export async function updateStorefrontAndRevalidateRelative(nextVal: number) {
  writeS({ storefrontShell: nextVal });
  await revalidatePath("./");
  return { ok: true, nextVal };
}

export async function redirectRelativeGracias() {
  redirect("./gracias");
}

export async function attemptRewriteInsideServerFunction() {
  const ctx = getContext() as any;
  if (typeof ctx?.rewrite === "function") {
    ctx.rewrite("/storefront/taller-norte");
    return { blocked: false };
  }
  return { blocked: true, reason: "no-rewrite-fn" };
}
`
      );

      write(
        "src/sf-client.tsx",
        `"use client";
import {
  updateStorefrontAndRevalidateRelative,
  redirectRelativeGracias,
  attemptRewriteInsideServerFunction,
} from "./actions";

export function SfWireClient() {
  return (
    <button
      type="button"
      onClick={() => {
        void updateStorefrontAndRevalidateRelative(999);
        void redirectRelativeGracias();
        void attemptRewriteInsideServerFunction();
      }}
    >
      Trigger
    </button>
  );
}
`
      );

      // Root Layout
      write("src/layout_functions.ts", `export const revalidate = 3600;\n`);
      write(
        "src/layout.tsx",
        `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>RootApp</title></head>
      <body>
        <div id="root-layout-marker">ROOT_LAYOUT_CHROME</div>
        {children}
      </body>
    </html>
  );
}
`
      );
      write(
        "src/page.tsx",
        `import { SfWireClient } from "./sf-client";
export default function RootHome() {
  return <main id="root-home">ROOT_HOME<SfWireClient /></main>;
}
`
      );
      write("src/login/page.tsx", `export default function Login() { return <main>LOGIN_PAGE</main>; }\n`);

      // Non-rewritten item route (shares RootLayout "/")
      write(
        "src/item/[id]/page_functions.ts",
        `export const revalidate = 3600;
export function getStaticPaths() { return ["itm-1"]; }
`
      );
      write(
        "src/item/[id]/page.tsx",
        `export default function ItemPage({ params }: { params: { id: string } }) {
  return <main id="item-page">{\`ITEM:\${params.id}\`}</main>;
}
`
      );

      // Storefront [shop] with reset_layout, PPR + DinouCacheSlot + branded not_found.tsx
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
        <div id="storefront-layout-marker">{\`STOREFRONT_LAYOUT:\${params.shop}\`}</div>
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
  return <div id="storefront-404">{\`BRANDED_404:\${params.shop}\`}</div>;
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

async function LivePathHole() {
  await new Promise((r) => setTimeout(r, 5));
  const ctx = getContext() as any;
  return (
    <span id="sf-live-hole">
      {\`HOLE:path=\${ctx?.req?.path}|pub=\${ctx?.req?.publicPath}|rw=\${String(ctx?.req?.rewritten)}|tenant=\${ctx?.tenantHost?.shopSlug || "direct"}\`}
    </span>
  );
}

export default function StorefrontPage({ params }: { params: { shop: string } }) {
  const s = readS();
  return (
    <section id="storefront-page">
      <span id="sf-shell-seq">{\`SF_SHELL:\${params.shop}:\${s.storefrontShell}\`}</span>
      <DinouCacheSlot id="shop-kpis" tag="shop-kpis-tag" revalidate={3600}>
        {async () => {
          const live = readS();
          return <span id="shop-kpis-val">{\`KPIS:\${params.shop}:\${live.storefrontKpis}\`}</span>;
        }}
      </DinouCacheSlot>
      <Suspense fallback={<span id="sf-hole-fb">FB_HOLE</span>}>
        <LivePathHole />
      </Suspense>
    </section>
  );
}
`
      );

      // Storefront [shop]/products — cold on-demand PPR + DinouCacheSlot + private per-request hole
      // Used to stress 2-tenant concurrent isolation on the exact same public path `/products`
      write(
        "src/storefront/[shop]/products/page_functions.ts",
        `export const ppr = true;
export const revalidate = 3600;
export function getStaticPaths() { return []; }
`
      );
      write(
        "src/storefront/[shop]/products/page.tsx",
        `import { Suspense } from "react";
import { getContext } from "dinou";
import { DinouCacheSlot } from "dinou/server";

const TENANT_SECRETS: Record<string, string> = {
  "taller-norte": "PRIV_NORTH_441",
  "tienda-sur": "PRIV_SOUTH_882",
};

async function ProductsPrivateHole({ shop }: { shop: string }) {
  await new Promise((r) => setTimeout(r, 15));
  const ctx = getContext() as any;
  const reqSecret = ctx?.req?.headers?.["x-tenant-secret"] || "none";
  return (
    <span id="prod-private-hole">
      {\`PROD_HOLE:\${shop}|ctx=\${ctx?.tenantHost?.shopSlug || "none"}|hdr=\${reqSecret}|pub=\${ctx?.req?.publicPath}|int=\${ctx?.req?.path}\`}
    </span>
  );
}

export default async function StorefrontProductsPage({ params }: { params: { shop: string } }) {
  await new Promise((r) => setTimeout(r, 15));
  const secret = TENANT_SECRETS[params.shop] || "UNKNOWN";
  return (
    <section id="storefront-products">
      <span id="prod-shell">{\`PROD_SHELL:\${params.shop}:\${secret}\`}</span>
      <DinouCacheSlot id={\`tenant-products-\${params.shop}\`} revalidate={3600}>
        {async () => {
          await new Promise((r) => setTimeout(r, 10));
          return <span id="prod-slot">{\`PROD_SLOT:\${params.shop}:\${secret}\`}</span>;
        }}
      </DinouCacheSlot>
      <Suspense fallback={<span>FB_PROD</span>}>
        <ProductsPrivateHole shop={params.shop} />
      </Suspense>
    </section>
  );
}
`
      );

      // Pure non-PPR ISG tenant route (/tenants/[shop]/catalog) with no custom plugin context
      // Exercises handler.js inFlightGenerations stampede coalescing across 2 concurrent tenants!
      write("src/tenants/[shop]/reset_layout", "");
      write(
        "src/tenants/[shop]/layout_functions.ts",
        `export const revalidate = 3600;
export function getStaticPaths() { return []; }
`
      );
      write(
        "src/tenants/[shop]/layout.tsx",
        `import type { ReactNode } from "react";
export default function TenantCatalogLayout({ children, params }: { children: ReactNode; params: { shop: string } }) {
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>{\`Catalog \${params.shop}\`}</title></head>
      <body>
        <div id="tenant-catalog-layout">{\`TENANT_LAYOUT:\${params.shop}\`}</div>
        <main>{children}</main>
      </body>
    </html>
  );
}
`
      );
      write(
        "src/tenants/[shop]/catalog/page_functions.ts",
        `export const revalidate = 3600;
export function getStaticPaths() { return []; }
`
      );
      write(
        "src/tenants/[shop]/catalog/page.tsx",
        `const CATALOG_SECRETS: Record<string, string> = {
  "taller-norte": "NORTH_KEY_991",
  "tienda-sur": "SOUTH_KEY_772",
};

export default async function TenantCatalogPage({ params }: { params: { shop: string } }) {
  await new Promise((r) => setTimeout(r, 25));
  const secret = CATALOG_SECRETS[params.shop] || "UNKNOWN";
  return <main id="catalog-page">{\`CATALOG_SECRET:\${params.shop}:\${secret}\`}</main>;
}
`
      );

      // Ops protected route for chaining RBAC + 403 anti-forging
      write(
        "src/ops/[shop]/layout_functions.ts",
        `export const revalidate = 3600;
export function getStaticPaths() { return ["taller-norte"]; }
`
      );
      write(
        "src/ops/[shop]/layout.tsx",
        `import type { ReactNode } from "react";
export default function OpsLayout({ children, params }: { children: ReactNode; params: { shop: string } }) {
  return <div id="ops-layout">{\`OPS_LAYOUT:\${params.shop}\`}{children}</div>;
}
`
      );
      write(
        "src/ops/[shop]/page_functions.ts",
        `export const revalidate = 0;
`
      );
      write(
        "src/ops/[shop]/page.tsx",
        `export default function OpsPage({ params }: { params: { shop: string } }) {
  return <div id="ops-page">{\`OPS_SECRET:\${params.shop}\`}</div>;
}
`
      );

      // Sentinel target
      write("src/sentinel-target/page_functions.ts", `export const revalidate = 0;\n`);
      write(
        "src/sentinel-target/page.tsx",
        `export default function SentinelTarget() {
  return <div id="sentinel-target">SENTINEL_TARGET_OK</div>;
}
`
      );

      // Query policy test page
      write("src/qtest/page_functions.ts", `export const revalidate = 0;\n`);
      write(
        "src/qtest/page.tsx",
        `import { getContext } from "dinou";
export default function QTestPage() {
  const ctx = getContext() as any;
  return (
    <pre id="qtest-json">
      {JSON.stringify({
        path: ctx?.req?.path,
        publicPath: ctx?.req?.publicPath,
        rewritten: ctx?.req?.rewritten,
        query: ctx?.req?.query,
      })}
    </pre>
  );
}
`
      );

      // Status override target (static SSG page)
      write("src/status-target/page_functions.ts", `export const revalidate = 3600;\n`);
      write(
        "src/status-target/page.tsx",
        `export default function StatusTarget() {
  return <main id="status-target">STATUS_TARGET_BODY</main>;
}
`
      );

      // Rewritten no_layout target
      write("src/bare/landing/no_layout", "");
      write("src/bare/landing/page_functions.ts", `export const revalidate = 3600;\n`);
      write(
        "src/bare/landing/page.tsx",
        `export default function BareLanding() {
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>BareLanding</title></head>
      <body><main id="bare-landing">BARE_NO_LAYOUT_OK</main></body>
    </html>
  );
}
`
      );

      // Server Component calling getContext().rewrite() must throw!
      write("src/illegal-sc-rewrite/page_functions.ts", `export const revalidate = 0;\n`);
      write(
        "src/illegal-sc-rewrite/page.tsx",
        `import { getContext } from "dinou";
export default function IllegalScRewrite() {
  const ctx = getContext() as any;
  let result = "NOT_THROWN";
  try {
    ctx.rewrite("/storefront/taller-norte");
  } catch (e: any) {
    result = "THROWN:" + (e?.message || "err");
  }
  return <div id="illegal-sc-result">{result}</div>;
}
`
      );

      const buildRes = spawnSync(
        process.execPath,
        [CLI_PATH, `build:node:${bundler}`],
        {
          cwd: tmpApp,
          encoding: "utf8",
          env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
          timeout: 120_000,
        }
      );
      assert.equal(
        buildRes.status,
        0,
        `[${bundler}] build:node:${bundler} failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
      );

      const verifyScript = path.join(tmpApp, "_verify_rewrite.mjs");
      fs.writeFileSync(
        verifyScript,
        `import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const BUNDLER = ${JSON.stringify(bundler)};
const DINOU_ROOT = ${JSON.stringify(DINOU_ROOT)};
const DIST2 = path.resolve(process.cwd(), ".dinou/dist2");

const { FileSystemStorage, setStorageAdapter } = await import(
  pathToFileURL(path.join(DINOU_ROOT, "core", "storage-adapter.js")).href
);
setStorageAdapter(new FileSystemStorage(DIST2));
globalThis.__DINOU_RUNTIME__ = "node-bundle";

const rscMod = await import(pathToFileURL(path.resolve(process.cwd(), ".dinou/node/rsc-engine.mjs")).href);
const ssrMod = await import(pathToFileURL(path.resolve(process.cwd(), ".dinou/node/ssr-engine.mjs")).href);
globalThis.__DINOU_RENDER_HTML_STREAM__ = ssrMod.renderHtml;
const platformContext = { runtime: "node-bundle", renderHtmlStream: ssrMod.renderHtml };

const sfManifestPath = path.resolve(process.cwd(), ".dinou/dist1/server-functions-manifest.json");
const sfManifest = JSON.parse(fs.readFileSync(sfManifestPath, "utf8"));
const actionFileKey = Object.keys(sfManifest).find((k) =>
  k.replace(/\\\\/g, "/").endsWith("src/actions.ts")
);
assert.ok(actionFileKey, \`[\${BUNDLER}] src/actions.ts must exist in server-functions-manifest.json\`);

async function getReq(urlPath, headers = {}) {
  const host = headers.host || headers.Host || "localhost:3000";
  const res = await rscMod.handleRequest(
    new Request(\`http://\${host}\${urlPath}\`, { headers: { host, ...headers } }),
    platformContext
  );
  return { status: res.status, headers: res.headers, text: await res.text() };
}

async function callSf(exportName, args, { host = "localhost:3000", currentPath = "/" } = {}) {
  const res = await rscMod.handleRequest(
    new Request(\`http://\${host}/____server_function____\`, {
      method: "POST",
      headers: {
        host,
        origin: \`http://\${host}\`,
        "content-type": "application/json",
        "x-server-function-call": "1",
        "x-dinou-current-path": currentPath,
      },
      body: JSON.stringify({
        id: \`file:///\${actionFileKey.replace(/\\\\/g, "/").replace(/^\\/+/, "")}#\${exportName}\`,
        args,
      }),
    }),
    platformContext
  );
  return { status: res.status, headers: res.headers, text: await res.text() };
}

function writeState(patch) {
  const p = path.resolve(process.cwd(), "rw-state.json");
  const next = { ...JSON.parse(fs.readFileSync(p, "utf8")), ...patch };
  fs.writeFileSync(p, JSON.stringify(next), "utf8");
}

const failures = [];
async function check(name, fn) {
  try {
    await fn();
    console.log(\`  PASS [\${BUNDLER}] \${name}\`);
  } catch (err) {
    console.error(\`  FAIL [\${BUNDLER}] \${name}: \${err?.message || err}\`);
    failures.push({ name, err });
  }
}

// 1 & 2. Basic Document Rewrite (PPR + reset_layout) + 3D Storage Isolation + CSP Nonce Stamping
await check("1 & 2: Basic Document Rewrite + 3D Storage Isolation + CSP Nonce", async () => {
  const diskShell = fs.readFileSync(path.join(DIST2, "storefront/taller-norte/shell.html"), "utf8");
  assert.ok(!diskShell.includes("__DINOU_REWRITTEN__"), \`[\${BUNDLER}] dist2 shell.html must stay rewrite-free\`);

  // Direct non-rewritten access has NO rewrite bootstrap & NO Vary: Host
  const directRes = await getReq("/storefront/taller-norte");
  assert.equal(directRes.status, 200);
  assert.ok(!directRes.text.includes("__DINOU_REWRITTEN__"));
  assert.ok(!(directRes.headers.get("vary") || "").toLowerCase().includes("host"));
  assert.ok(directRes.text.includes("HOLE:path=/storefront/taller-norte|pub=/storefront/taller-norte|rw=false|tenant=direct"));

  // Rewritten tenant host access gets bootstrap script, Vary: Host, no ETag, and CSP nonce on injected script!
  const rwRes = await getReq("/", {
    host: "taller-norte.localhost:3000",
    "x-enable-csp": "1",
  });
  assert.equal(rwRes.status, 200);
  assert.equal(rwRes.headers.get("etag"), null);
  assert.ok((rwRes.headers.get("vary") || "").toLowerCase().includes("host"));
  assert.ok(rwRes.text.includes("STOREFRONT_LAYOUT:taller-norte"));
  assert.ok(rwRes.text.includes("SF_SHELL:taller-norte:100"));
  assert.ok(rwRes.text.includes("HOLE:path=/storefront/taller-norte|pub=/|rw=true|tenant=taller-norte"));
  assert.ok(
    rwRes.text.includes('<script nonce="RW_CSP_NONCE_12345">window.__DINOU_REWRITTEN__=true;'),
    \`[\${BUNDLER}] Injected rewrite bootstrap script must automatically receive CSP nonce\`
  );
  assert.ok(rwRes.text.includes('window.__DINOU_REWRITTEN_LAYOUT_KEY__="/storefront/taller-norte";'));

  // Disk artifact STILL has zero __DINOU_REWRITTEN__ poisoning after rewritten request
  const diskShellAfter = fs.readFileSync(path.join(DIST2, "storefront/taller-norte/shell.html"), "utf8");
  assert.ok(!diskShellAfter.includes("__DINOU_REWRITTEN__"));
});

// 3. Rewritten no_layout target (/landing -> /bare/landing)
await check("3: Rewritten no_layout target", async () => {
  const docRes = await getReq("/landing");
  assert.equal(docRes.status, 200);
  assert.ok(docRes.text.includes("BARE_NO_LAYOUT_OK"));
  assert.ok(docRes.text.includes("window.__DINOU_REWRITTEN_LAYOUT_KEY__=null;"));

  const rscPage = await getReq("/____rsc_page____/landing");
  assert.equal(rscPage.status, 200);
  assert.equal(rscPage.headers.get("x-dinou-rewritten"), "1");
  assert.equal(rscPage.headers.get("x-dinou-layout-key"), "__NONE__");
  assert.equal(rscPage.headers.get("x-dinou-cache-mode"), "dynamic");

  const rscLayout = await getReq("/____rsc_layout____/landing", {
    "x-dinou-target-path": "/landing",
  });
  assert.equal(rscLayout.status, 204);
  assert.equal(rscLayout.headers.get("x-dinou-layout-key"), "__NONE__");
});

// 4. Query parameter policies (merge, replace, preserve)
await check("4: Query parameter policies", async () => {
  const parseQ = (html) => {
    const m = html.match(/<pre id="qtest-json">([\\s\\S]*?)<\\/pre>/);
    assert.ok(m, "Missing #qtest-json");
    return JSON.parse(m[1].replace(/&quot;/g, '"'));
  };
  const m = parseQ((await getReq("/q-merge?sort=asc&page=2")).text);
  assert.deepEqual(m.query, { sort: "desc", page: "2", source: "sub" });
  assert.equal(m.path, "/qtest");
  assert.equal(m.publicPath, "/q-merge");
  assert.equal(m.rewritten, true);

  const r = parseQ((await getReq("/q-replace?sort=asc&page=2")).text);
  assert.deepEqual(r.query, { source: "sub", sort: "desc" });

  const p = parseQ((await getReq("/q-preserve?sort=asc&page=2")).text);
  assert.deepEqual(p.query, { sort: "asc", page: "2" });
});

// 5. Status override (410 on Document HTML, 200 on RSC page wire + clientCache: "preserve")
await check("5: Status override + clientCache preserve", async () => {
  const goneDoc = await getReq("/gone-vanity");
  assert.equal(goneDoc.status, 410);
  assert.ok(goneDoc.text.includes("STATUS_TARGET_BODY"));
  assert.ok(goneDoc.text.includes('window.__DINOU_REWRITE_CLIENT_CACHE__="preserve";'));

  const goneRsc = await getReq("/____rsc_page____/gone-vanity");
  assert.equal(goneRsc.status, 200);
  assert.equal(goneRsc.headers.get("x-dinou-rewritten"), "1");
  assert.equal(goneRsc.headers.get("x-dinou-cache-mode"), "static");
});

// 6. Multi-plugin chaining vs sentinel short-circuit
await check("6: Multi-plugin chaining vs sentinel short-circuit", async () => {
  // Chained rewrite without return -> Plugin 2 RBAC redirects unauthenticated request!
  const unauthOps = await getReq("/chained-ops");
  assert.equal(unauthOps.status, 302);
  assert.equal(unauthOps.headers.get("location"), "/login?from=ops");

  const authOps = await getReq("/chained-ops", { cookie: "ops_auth=ok" });
  assert.equal(authOps.status, 200);
  assert.ok(authOps.text.includes("OPS_SECRET:taller-norte"));
  assert.equal(authOps.headers.get("x-downstream-plugin-ran"), "1");

  // Sentinel return context.rewrite(...) -> Plugin 2 MUST NOT run!
  const sentinelRes = await getReq("/sentinel-entry");
  assert.equal(sentinelRes.status, 200);
  assert.ok(sentinelRes.text.includes("SENTINEL_TARGET_OK"));
  assert.equal(sentinelRes.headers.get("x-downstream-plugin-ran"), null);
});

// 7. Granular <DinouCacheSlot> refresh via rewritten x-dinou-current-path
await check("7: Granular <DinouCacheSlot> refresh via rewritten currentPath", async () => {
  writeState({ storefrontKpis: 222 });
  const slotRes = await getReq("/____rsc_slot____/shop-kpis?fresh=1", {
    host: "taller-norte.localhost:3000",
    "x-dinou-current-path": "/",
  });
  assert.equal(slotRes.status, 200);
  assert.ok(slotRes.text.includes("KPIS:taller-norte:222"), \`[\${BUNDLER}] Slot refresh must resolve rewritten storefront path\`);
});

// 8. Server Function relative revalidatePath("./") vs relative redirect("./gracias") + CSRF
await check("8: Server Function relative revalidatePath vs redirect + CSRF", async () => {
  const sfReval = await callSf("updateStorefrontAndRevalidateRelative", [333], {
    host: "taller-norte.localhost:3000",
    currentPath: "/",
  });
  assert.equal(sfReval.status, 200);
  const revalHint = JSON.parse(sfReval.headers.get("x-dinou-revalidated") || "{}");
  assert.ok(
    Array.isArray(revalHint.pages) && revalHint.pages.includes("/storefront/taller-norte"),
    \`[\${BUNDLER}] Relative revalidatePath("./") must target /storefront/taller-norte, got: \${sfReval.headers.get("x-dinou-revalidated")}\`
  );

  // Verify real storage artifact was revalidated!
  const afterReval = await getReq("/", { host: "taller-norte.localhost:3000" });
  assert.equal(afterReval.status, 200);
  assert.ok(afterReval.text.includes("SF_SHELL:taller-norte:333"));

  // Relative redirect("./gracias") must stay on public URL "/gracias" (NEVER leak /storefront/taller-norte/gracias!)
  const sfRedir = await callSf("redirectRelativeGracias", [], {
    host: "taller-norte.localhost:3000",
    currentPath: "/",
  });
  assert.equal(sfRedir.status, 200);
  assert.equal(sfRedir.headers.get("x-dinou-redirect"), "/gracias");
});

// 9. Branded 404 (storefront/[shop]/not_found.tsx)
await check("9: Branded 404", async () => {
  const nfRes = await getReq("/does-not-exist", { host: "taller-norte.localhost:3000" });
  assert.equal(nfRes.status, 404);
  assert.ok(nfRes.text.includes("BRANDED_404:taller-norte"));
  assert.ok((nfRes.headers.get("vary") || "").toLowerCase().includes("host"));
});

// 10. Anti-forging X-Dinou-Target-Path (403) & zero root-layout collision on tenant host
await check("10: Anti-forging X-Dinou-Target-Path (403) & root-layout on tenant host", async () => {
  const forged = await getReq("/____rsc_layout____/ops/taller-norte", {
    "x-dinou-target-path": "/item/itm-1",
  });
  assert.equal(forged.status, 403, \`[\${BUNDLER}] Forged X-Dinou-Target-Path must return 403 Forbidden\`);

  // Non-rewritten /item/itm-1 on tenant host fetches RootLayout (NOT StorefrontLayout!)
  const rootLayoutOnTenant = await getReq("/____rsc_layout____/", {
    host: "taller-norte.localhost:3000",
    "x-dinou-target-path": "/item/itm-1",
  });
  assert.equal(rootLayoutOnTenant.status, 200);
  assert.ok(rootLayoutOnTenant.text.includes("ROOT_LAYOUT_CHROME"));
  assert.ok(!rootLayoutOnTenant.text.includes("STOREFRONT_LAYOUT"));
});

// 11. Security rejections in plugin, Server Component, and Server Function
await check("11: Security rejections in plugin, Server Component & Server Function", async () => {
  const secRes = await getReq("/_probe/security");
  assert.equal(secRes.status, 200);
  const secJson = JSON.parse(secRes.text);
  for (const [k, v] of Object.entries(secJson)) {
    assert.equal(v, "REJECTED", \`[\${BUNDLER}] Security target \${k} must be REJECTED, got \${v}\`);
  }

  const scIllegal = await getReq("/illegal-sc-rewrite");
  assert.equal(scIllegal.status, 200);
  assert.ok(
    scIllegal.text.includes("THROWN:"),
    \`[\${BUNDLER}] Calling getContext().rewrite() inside Server Component must throw\`
  );

  const sfIllegal = await callSf("attemptRewriteInsideServerFunction", [], {
    host: "localhost:3000",
    currentPath: "/",
  });
  assert.equal(sfIllegal.status, 200);
  assert.ok(
    sfIllegal.text.includes('"blocked":true') || sfIllegal.text.includes("only valid"),
    \`[\${BUNDLER}] Calling getContext().rewrite() inside Server Function must be blocked: \${sfIllegal.text}\`
  );

  // Calling context.rewrite() inside onRequest on POST /____server_function____ must throw!
  const sfDirectIllegal = await rscMod.handleRequest(
    new Request("http://localhost:3000/____server_function____", {
      method: "POST",
      headers: {
        host: "localhost:3000",
        origin: "http://localhost:3000",
        "x-test-illegal-sf-rewrite": "1",
      },
    }),
    platformContext
  );
  assert.equal(sfDirectIllegal.status, 200);
  assert.deepEqual(await sfDirectIllegal.json(), { blocked: true });
});

// 12. Two-Tenant Concurrent Stampede & Cross-Tenant Isolation on Identical Public Paths (/catalog & /products)
await check("12: Two-tenant concurrent stampede & cross-tenant isolation on /catalog and /products", async () => {
  // 12A. Cold + warm concurrent stampede on pure ISG /catalog (inFlightGenerations active!)
  const catalogBatch = await Promise.all(
    Array.from({ length: 12 }, (_, i) => {
      const isNorth = i % 2 === 0;
      const host = isNorth ? "taller-norte.localhost:3000" : "tienda-sur.localhost:3000";
      return getReq("/catalog", { host }).then((res) => ({ isNorth, res }));
    })
  );
  for (const { isNorth, res } of catalogBatch) {
    assert.equal(res.status, 200);
    if (isNorth) {
      assert.ok(res.text.includes("CATALOG_SECRET:taller-norte:NORTH_KEY_991"));
      assert.ok(res.text.includes("TENANT_LAYOUT:taller-norte"));
      assert.ok(!res.text.includes("tienda-sur") && !res.text.includes("SOUTH_KEY_772"));
    } else {
      assert.ok(res.text.includes("CATALOG_SECRET:tienda-sur:SOUTH_KEY_772"));
      assert.ok(res.text.includes("TENANT_LAYOUT:tienda-sur"));
      assert.ok(!res.text.includes("taller-norte") && !res.text.includes("NORTH_KEY_991"));
    }
  }
  const northCatalogDisk = fs.readFileSync(
    path.join(DIST2, "tenants/taller-norte/catalog/index.html"),
    "utf8"
  );
  const southCatalogDisk = fs.readFileSync(
    path.join(DIST2, "tenants/tienda-sur/catalog/index.html"),
    "utf8"
  );
  assert.ok(northCatalogDisk.includes("NORTH_KEY_991") && !northCatalogDisk.includes("SOUTH_KEY_772"));
  assert.ok(southCatalogDisk.includes("SOUTH_KEY_772") && !southCatalogDisk.includes("NORTH_KEY_991"));
  assert.ok(!northCatalogDisk.includes("__DINOU_REWRITTEN__") && !southCatalogDisk.includes("__DINOU_REWRITTEN__"));

  // 12B. Concurrent PPR HTML + Flight page + Flight layout + <DinouCacheSlot> on identical public /products
  const productsBatch = await Promise.all(
    Array.from({ length: 12 }, (_, i) => {
      const isNorth = i % 2 === 0;
      const slug = isNorth ? "taller-norte" : "tienda-sur";
      const host = isNorth ? "taller-norte.localhost:3000" : "tienda-sur.localhost:3000";
      const secret = isNorth ? "SECRET_NORTH_A" : "SECRET_SOUTH_B";
      return Promise.all([
        getReq("/products", { host, "x-tenant-secret": secret }),
        getReq("/____rsc_page____/products", { host, "x-tenant-secret": secret }),
        getReq("/____rsc_layout____/", { host, "x-dinou-target-path": "/products" }),
        getReq(\`/____rsc_slot____/tenant-products-\${slug}?fresh=1\`, {
          host,
          "x-dinou-current-path": "/products",
        }),
      ]).then(([docRes, rscPageRes, rscLayoutRes, slotRes]) => ({
        isNorth,
        docRes,
        rscPageRes,
        rscLayoutRes,
        slotRes,
      }));
    })
  );
  for (const { isNorth, docRes, rscPageRes, rscLayoutRes, slotRes } of productsBatch) {
    const ownSlug = isNorth ? "taller-norte" : "tienda-sur";
    const otherSlug = isNorth ? "tienda-sur" : "taller-norte";
    const ownShellSecret = isNorth ? "PRIV_NORTH_441" : "PRIV_SOUTH_882";
    const otherShellSecret = isNorth ? "PRIV_SOUTH_882" : "PRIV_NORTH_441";
    const ownHdr = isNorth ? "SECRET_NORTH_A" : "SECRET_SOUTH_B";
    const otherHdr = isNorth ? "SECRET_SOUTH_B" : "SECRET_NORTH_A";

    assert.equal(docRes.status, 200);
    assert.ok(docRes.text.includes(\`PROD_SHELL:\${ownSlug}:\${ownShellSecret}\`));
    assert.ok(docRes.text.includes(\`PROD_SLOT:\${ownSlug}:\${ownShellSecret}\`));
    assert.ok(
      docRes.text.includes(\`PROD_HOLE:\${ownSlug}|ctx=\${ownSlug}|hdr=\${ownHdr}|pub=/products|int=/storefront/\${ownSlug}/products\`)
    );
    assert.ok(!docRes.text.includes(otherSlug) && !docRes.text.includes(otherShellSecret) && !docRes.text.includes(otherHdr));

    assert.equal(rscPageRes.status, 200);
    assert.equal(rscPageRes.headers.get("x-dinou-layout-key"), \`/storefront/\${ownSlug}\`);
    assert.ok(rscPageRes.text.includes(ownShellSecret) && rscPageRes.text.includes(ownHdr));
    assert.ok(!rscPageRes.text.includes(otherSlug) && !rscPageRes.text.includes(otherHdr));

    assert.equal(rscLayoutRes.status, 200);
    assert.ok(rscLayoutRes.text.includes(\`STOREFRONT_LAYOUT:\${ownSlug}\`));
    assert.ok(!rscLayoutRes.text.includes(\`STOREFRONT_LAYOUT:\${otherSlug}\`));

    assert.equal(slotRes.status, 200);
    assert.ok(slotRes.text.includes(\`PROD_SLOT:\${ownSlug}:\${ownShellSecret}\`));
    assert.ok(!slotRes.text.includes(otherSlug) && !slotRes.text.includes(otherShellSecret));
  }

  // 12C. Cross-tenant header spoofing & forged layout isolation
  // Spoofed X-Forwarded-Host must be ignored when trustProxy: false -> renders taller-norte, never tienda-sur
  const spoofedHostRes = await getReq("/products", {
    host: "taller-norte.localhost:3000",
    "x-forwarded-host": "tienda-sur.localhost:3000",
    "x-tenant-secret": "SECRET_NORTH_A",
  });
  assert.equal(spoofedHostRes.status, 200);
  assert.ok(spoofedHostRes.text.includes("PRIV_NORTH_441"));
  assert.ok(!spoofedHostRes.text.includes("tienda-sur") && !spoofedHostRes.text.includes("PRIV_SOUTH_882"));

  // Tenant A requesting Tenant B's layout with forged non-rewritten target -> 403 Forbidden
  const crossLayoutForged = await getReq("/____rsc_layout____/storefront/tienda-sur", {
    host: "taller-norte.localhost:3000",
    "x-dinou-target-path": "/item/itm-1",
  });
  assert.equal(crossLayoutForged.status, 403);

  // Tenant A requesting Tenant B's layout path with rewritten /products target -> resolves ONLY Tenant A's layout!
  const crossLayoutRewritten = await getReq("/____rsc_layout____/storefront/tienda-sur", {
    host: "taller-norte.localhost:3000",
    "x-dinou-target-path": "/products",
  });
  assert.equal(crossLayoutRewritten.status, 200);
  assert.ok(crossLayoutRewritten.text.includes("STOREFRONT_LAYOUT:taller-norte"));
  assert.ok(!crossLayoutRewritten.text.includes("STOREFRONT_LAYOUT:tienda-sur"));
});

if (failures.length > 0) {
  throw new Error(
    \`[\${BUNDLER}] \${failures.length} check(s) failed:\\n\` +
      failures.map((f) => \`- \${f.name}: \${f.err?.message || f.err}\`).join("\\n")
  );
}

console.log(\`REWRITE_SUITE_\${BUNDLER.toUpperCase()}_OK\`);
`,
        "utf8"
      );

      const runRes = spawnSync(process.execPath, [verifyScript], {
        cwd: tmpApp,
        encoding: "utf8",
        env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
        timeout: 90_000,
      });
      assert.equal(
        runRes.status,
        0,
        `[${bundler}] Rewrite integration verification failed:\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`
      );
      assert.ok(runRes.stdout.includes(`REWRITE_SUITE_${bundler.toUpperCase()}_OK`));

      // 12. Verify dinou export-static succeeds cleanly without breaking on rewrite plugins (esbuild)
      if (bundler === "esbuild") {
        const exportRes = spawnSync(
          process.execPath,
          [CLI_PATH, "export-static"],
          {
            cwd: tmpApp,
            encoding: "utf8",
            env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
            timeout: 120_000,
          }
        );
        assert.equal(
          exportRes.status,
          0,
          `[export-static] failed with rewrite plugin config:\nSTDOUT:\n${exportRes.stdout}\nSTDERR:\n${exportRes.stderr}`
        );
      }
    } finally {
      removeDirSafe(tmpApp);
    }
  }
});
