// tests/unit/layout-static-paths-dynamic-page.test.mjs
// Regression suite for ww-improve-dinou-2.md:
//   Dynamic sibling `page_functions.ts` (`revalidate = 0`) must NOT block static
//   `layout_functions.ts` `getStaticPaths` expansion for the static layout and
//   static descendant routes across all 4 dynamic segment kinds:
//   `[param]`, `[[param]]`, `[...param]`, `[[...param]]`.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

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
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 80,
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

test("1. build-static-pages.js uses unified resolveDynamicSegmentExpansion across all 4 dynamic branches + deferred static-bridge branch", () => {
  const src = fs.readFileSync(
    path.join(DINOU_ROOT, "core", "build-static-pages.js"),
    "utf8"
  );
  assert.match(
    src,
    /async function resolveDynamicSegmentExpansion\(/,
    "build-static-pages.js must define resolveDynamicSegmentExpansion"
  );
  const callSites = src.match(/await resolveDynamicSegmentExpansion\(/g) || [];
  assert.equal(
    callSites.length,
    5,
    `Expected resolveDynamicSegmentExpansion in all 4 dynamic branches + deferred static-bridge branch, found ${callSites.length}`
  );
});

test("2. Compiled Node AOT: dynamic sibling page_functions (revalidate=0) never blocks static layout_functions.getStaticPaths across [param], [[param]], [...param], [[...param]], dynamic layout, static index, union & route groups", () => {
  const tmpApp = makeTempDir("tmp-layout-gsp-dyn-page-");
  try {
    writeDinouShim(tmpApp);
    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "layout-gsp-dyn-page", private: true, type: "module" }, null, 2)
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

    write(
      "src/layout.tsx",
      `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>Layout GSP Test</title></head>
      <body>{children}</body>
    </html>
  );
}
`
    );
    write("src/page.tsx", `export default function Home() { return <main>HOME</main>; }\n`);

    // -------------------------------------------------------------------------
    // Case 1A: Standard [lang] — static layout + dynamic index (revalidate=0) + static faq
    // -------------------------------------------------------------------------
    write(
      "src/std/[lang]/layout_functions.ts",
      `export const revalidate = false;
export const getStaticPaths = () => ["en", "es"];
`
    );
    write(
      "src/std/[lang]/layout.tsx",
      `import type { ReactNode } from "react";
const L_KEY = Symbol.for("dinou.test.std.layout.seq");
export default function StdLangLayout({ children, params }: { children: ReactNode; params: { lang: string } }) {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[L_KEY] = (g[L_KEY] || 0) + 1);
  return <section data-std-layout={params.lang} data-layout-seq={String(seq)}>{children}</section>;
}
`
    );
    write("src/std/[lang]/page_functions.ts", `export const revalidate = 0;\n`);
    write(
      "src/std/[lang]/page.tsx",
      `const P_KEY = Symbol.for("dinou.test.std.page.seq");
export default function StdLangIndex({ params }: { params: { lang: string } }) {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[P_KEY] = (g[P_KEY] || 0) + 1);
  return <main data-std-index={params.lang}>{\`STD_INDEX:\${params.lang}:seq:\${seq}\`}</main>;
}
`
    );
    write(
      "src/std/[lang]/faq/page.tsx",
      `const F_KEY = Symbol.for("dinou.test.std.faq.seq");
export default function StdLangFaq({ params }: { params: { lang: string } }) {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[F_KEY] = (g[F_KEY] || 0) + 1);
  return <main data-std-faq={params.lang}>{\`STD_FAQ:\${params.lang}:seq:\${seq}\`}</main>;
}
`
    );

    // -------------------------------------------------------------------------
    // Case 1B: Optional [[locale]] — static layout + dynamic index (revalidate = () => 0) + static faq
    // -------------------------------------------------------------------------
    write(
      "src/opt/[[locale]]/layout_functions.ts",
      `export const revalidate = false;
export const getStaticPaths = () => [undefined, "en", "es"];
`
    );
    write(
      "src/opt/[[locale]]/layout.tsx",
      `import type { ReactNode } from "react";
export default function OptLayout({ children, params }: { children: ReactNode; params: { locale?: string } }) {
  return <section data-opt-layout={params?.locale || "default"}>{children}</section>;
}
`
    );
    write("src/opt/[[locale]]/page_functions.ts", `export const revalidate = () => 0;\n`);
    write(
      "src/opt/[[locale]]/page.tsx",
      `export default function OptIndex({ params }: { params: { locale?: string } }) {
  return <main>{\`OPT_INDEX:\${params?.locale || "default"}\`}</main>;
}
`
    );
    write(
      "src/opt/[[locale]]/faq/page.tsx",
      `export default function OptFaq({ params }: { params: { locale?: string } }) {
  return <main>{\`OPT_FAQ:\${params?.locale || "default"}\`}</main>;
}
`
    );

    // -------------------------------------------------------------------------
    // Case 1C: Catch-all [...slug] — static layout + dynamic page (revalidate=0)
    //          Static layouts MUST pre-render to dist2 while dynamic pages do NOT!
    // -------------------------------------------------------------------------
    write(
      "src/catch/[...slug]/layout_functions.ts",
      `export const revalidate = false;
export const getStaticPaths = () => [["docs", "v1"], ["docs", "v2"]];
`
    );
    write(
      "src/catch/[...slug]/layout.tsx",
      `import type { ReactNode } from "react";
const L_KEY = Symbol.for("dinou.test.catch.layout.seq");
export default function CatchLayout({ children, params }: { children: ReactNode; params: { slug: string[] } }) {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[L_KEY] = (g[L_KEY] || 0) + 1);
  return <section data-catch-layout={(params?.slug || []).join("/")} data-catch-layout-seq={String(seq)}>{children}</section>;
}
`
    );
    write("src/catch/[...slug]/page_functions.ts", `export const revalidate = 0;\n`);
    write(
      "src/catch/[...slug]/page.tsx",
      `const P_KEY = Symbol.for("dinou.test.catch.page.seq");
export default function CatchIndex({ params }: { params: { slug: string[] } }) {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[P_KEY] = (g[P_KEY] || 0) + 1);
  return <main>{\`CATCH_INDEX:\${(params?.slug || []).join("/")}:seq:\${seq}\`}</main>;
}
`
    );

    // -------------------------------------------------------------------------
    // Case 1D: Optional catch-all [[...slug]] — static layout + dynamic page (revalidate=0)
    //          Static layouts MUST pre-render for [] and ["guides", "intro"] while dynamic pages do NOT!
    // -------------------------------------------------------------------------
    write(
      "src/optcatch/[[...slug]]/layout_functions.ts",
      `export const revalidate = false;
export const getStaticPaths = () => [[], ["guides", "intro"]];
`
    );
    write(
      "src/optcatch/[[...slug]]/layout.tsx",
      `import type { ReactNode } from "react";
const L_KEY = Symbol.for("dinou.test.optcatch.layout.seq");
export default function OptCatchLayout({ children, params }: { children: ReactNode; params: { slug?: string[] } }) {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[L_KEY] = (g[L_KEY] || 0) + 1);
  return <section data-optcatch-layout={(params?.slug || []).join("/") || "root"} data-optcatch-layout-seq={String(seq)}>{children}</section>;
}
`
    );
    write("src/optcatch/[[...slug]]/page_functions.ts", `export const revalidate = 0;\n`);
    write(
      "src/optcatch/[[...slug]]/page.tsx",
      `const P_KEY = Symbol.for("dinou.test.optcatch.page.seq");
export default function OptCatchIndex({ params }: { params: { slug?: string[] } }) {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[P_KEY] = (g[P_KEY] || 0) + 1);
  return <main>{\`OPTCATCH_INDEX:\${(params?.slug || []).join("/") || "root"}:seq:\${seq}\`}</main>;
}
`
    );

    // -------------------------------------------------------------------------
    // Case 2: Dynamic index + dynamic layout (layout_functions revalidate = 0)
    // -------------------------------------------------------------------------
    write(
      "src/dynlayout/[lang]/layout_functions.ts",
      `export const revalidate = 0;
export const getStaticPaths = () => ["en", "es"];
`
    );
    write(
      "src/dynlayout/[lang]/layout.tsx",
      `import type { ReactNode } from "react";
export default function DynLayout({ children }: { children: ReactNode }) {
  return <section data-dyn-layout="true">{children}</section>;
}
`
    );
    write("src/dynlayout/[lang]/page_functions.ts", `export const revalidate = 0;\n`);
    write(
      "src/dynlayout/[lang]/page.tsx",
      `export default function DynLayoutIndex({ params }: { params: { lang: string } }) {
  return <main>{\`DYN_IDX:\${params.lang}\`}</main>;
}
`
    );
    write(
      "src/dynlayout/[lang]/faq/page.tsx",
      `export default function DynLayoutFaq({ params }: { params: { lang: string } }) {
  return <main>{\`DYN_FAQ:\${params.lang}\`}</main>;
}
`
    );

    // -------------------------------------------------------------------------
    // Case 3: Static index WITHOUT page_functions.ts + static layout
    // -------------------------------------------------------------------------
    write(
      "src/staticidx/[lang]/layout_functions.ts",
      `export const revalidate = false;
export const getStaticPaths = () => ["en", "es"];
`
    );
    write(
      "src/staticidx/[lang]/layout.tsx",
      `import type { ReactNode } from "react";
export default function StaticIdxLayout({ children, params }: { children: ReactNode; params: { lang: string } }) {
  return <section data-staticidx-layout={params.lang}>{children}</section>;
}
`
    );
    write(
      "src/staticidx/[lang]/page.tsx",
      `export default function StaticIdxPage({ params }: { params: { lang: string } }) {
  return <main>{\`STATIC_IDX:\${params.lang}\`}</main>;
}
`
    );
    write(
      "src/staticidx/[lang]/faq/page.tsx",
      `export default function StaticIdxFaq({ params }: { params: { lang: string } }) {
  return <main>{\`STATIC_IDX_FAQ:\${params.lang}\`}</main>;
}
`
    );

    // -------------------------------------------------------------------------
    // Case 4 (Bonus union): static page_functions (["en", "fr"]) + static layout_functions (["en", "es"])
    // -------------------------------------------------------------------------
    write(
      "src/union/[lang]/layout_functions.ts",
      `export const revalidate = false;
export const getStaticPaths = () => ["en", "es"];
`
    );
    write(
      "src/union/[lang]/layout.tsx",
      `import type { ReactNode } from "react";
export default function UnionLayout({ children, params }: { children: ReactNode; params: { lang: string } }) {
  return <section data-union-layout={params.lang}>{children}</section>;
}
`
    );
    write(
      "src/union/[lang]/page_functions.ts",
      `export const revalidate = false;
export const getStaticPaths = () => ["en", "fr"];
`
    );
    write(
      "src/union/[lang]/page.tsx",
      `export default function UnionPage({ params }: { params: { lang: string } }) {
  return <main>{\`UNION_IDX:\${params.lang}\`}</main>;
}
`
    );
    write(
      "src/union/[lang]/faq/page.tsx",
      `export default function UnionFaq({ params }: { params: { lang: string } }) {
  return <main>{\`UNION_FAQ:\${params.lang}\`}</main>;
}
`
    );

    // -------------------------------------------------------------------------
    // Case 5: Route-group transparency inside [lang] with static layout
    // -------------------------------------------------------------------------
    write(
      "src/grp/[lang]/layout_functions.ts",
      `export const revalidate = false;
export const getStaticPaths = () => ["en", "es"];
`
    );
    write(
      "src/grp/[lang]/layout.tsx",
      `import type { ReactNode } from "react";
export default function GrpLayout({ children, params }: { children: ReactNode; params: { lang: string } }) {
  return <section data-grp-layout={params.lang}>{children}</section>;
}
`
    );
    write(
      "src/grp/[lang]/(marketing)/page.tsx",
      `export default function GrpHome({ params }: { params: { lang: string } }) {
  return <main>{\`GRP_HOME:\${params.lang}\`}</main>;
}
`
    );
    write(
      "src/grp/[lang]/(marketing)/faq/page.tsx",
      `export default function GrpFaq({ params }: { params: { lang: string } }) {
  return <main>{\`GRP_FAQ:\${params.lang}\`}</main>;
}
`
    );

    // -------------------------------------------------------------------------
    // Case 6A (Point 1A): Deferred static-bridge passthrough — intermediate static
    //   folder `dashboard/` has local `page.tsx` WITHOUT `getStaticPaths`, while child
    //   `dashboard/settings/page_functions.ts` DOES export `getStaticPaths`.
    // -------------------------------------------------------------------------
    write(
      "src/bridge-pass/[tenant]/dashboard/page.tsx",
      `export default function BridgePassDash({ params }: { params: { tenant: string } }) {
  return <main>{\`BRIDGE_PASS_DASH:\${params.tenant}\`}</main>;
}
`
    );
    write(
      "src/bridge-pass/[tenant]/dashboard/settings/page_functions.ts",
      `export const revalidate = false;
export const getStaticPaths = () => [{ tenant: "acme" }, { tenant: "globex" }];
`
    );
    write(
      "src/bridge-pass/[tenant]/dashboard/settings/page.tsx",
      `export default function BridgePassSettings({ params }: { params: { tenant: string } }) {
  return <main>{\`BRIDGE_PASS_SETTINGS:\${params.tenant}\`}</main>;
}
`
    );

    // -------------------------------------------------------------------------
    // Case 6B (Point 1B): Deferred static-bridge layout expansion — intermediate static
    //   folder `dashboard/` has static `layout_functions.ts` with `getStaticPaths` +
    //   dynamic `dashboard/page_functions.ts` (`revalidate = 0`) + static `settings/page.tsx`.
    // -------------------------------------------------------------------------
    write(
      "src/bridge-layout/[tenant]/dashboard/layout_functions.ts",
      `export const revalidate = false;
export const getStaticPaths = () => [{ tenant: "acme" }, { tenant: "beta" }];
`
    );
    write(
      "src/bridge-layout/[tenant]/dashboard/layout.tsx",
      `import type { ReactNode } from "react";
const L_KEY = Symbol.for("dinou.test.bridgelayout.seq");
export default function BridgeDashLayout({ children, params }: { children: ReactNode; params: { tenant: string } }) {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[L_KEY] = (g[L_KEY] || 0) + 1);
  return <section data-bridge-layout={params.tenant} data-bridge-layout-seq={String(seq)}>{children}</section>;
}
`
    );
    write("src/bridge-layout/[tenant]/dashboard/page_functions.ts", `export const revalidate = 0;\n`);
    write(
      "src/bridge-layout/[tenant]/dashboard/page.tsx",
      `const P_KEY = Symbol.for("dinou.test.bridgelayout.page.seq");
export default function BridgeDashIndex({ params }: { params: { tenant: string } }) {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[P_KEY] = (g[P_KEY] || 0) + 1);
  return <main>{\`BRIDGE_DASH_IDX:\${params.tenant}:seq:\${seq}\`}</main>;
}
`
    );
    write(
      "src/bridge-layout/[tenant]/dashboard/settings/page.tsx",
      `const S_KEY = Symbol.for("dinou.test.bridgelayout.settings.seq");
export default function BridgeDashSettings({ params }: { params: { tenant: string } }) {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[S_KEY] = (g[S_KEY] || 0) + 1);
  return <main>{\`BRIDGE_DASH_SETTINGS:\${params.tenant}:seq:\${seq}\`}</main>;
}
`
    );

    // -------------------------------------------------------------------------
    // Case 7 (Point 2): Asymmetric `revalidate(params)` in `layout_functions.ts`
    //   ("en" static, "es" dynamic = 0) + dynamic index (`revalidate = 0`) + static `faq/page.tsx`.
    //   Verifies all 4 quadrants:
    //     - /asym/en/faq: frozen layout + frozen faq (index.html + page.rsc + layout.rsc)
    //     - /asym/es/faq: dynamic layout + frozen isolated page.rsc (no index.html, no layout.rsc)
    //     - /asym/en:     frozen layout + dynamic index
    //     - /asym/es:     dynamic layout + dynamic index
    // -------------------------------------------------------------------------
    write(
      "src/asym/[lang]/layout_functions.ts",
      `export const getStaticPaths = () => ["en", "es"];
export function revalidate(params?: { lang?: string }) {
  return params?.lang === "es" ? 0 : false;
}
`
    );
    write(
      "src/asym/[lang]/layout.tsx",
      `import type { ReactNode } from "react";
const L_KEY = Symbol.for("dinou.test.asym.layout.seq");
export default function AsymLangLayout({ children, params }: { children: ReactNode; params: { lang: string } }) {
  const g = globalThis as Record<PropertyKey, Record<string, number>>;
  const map = (g[L_KEY] = g[L_KEY] || {});
  const seq = (map[params.lang] = (map[params.lang] || 0) + 1);
  return <section data-asym-layout={params.lang} data-asym-layout-seq={String(seq)}>{children}</section>;
}
`
    );
    write("src/asym/[lang]/page_functions.ts", `export const revalidate = 0;\n`);
    write(
      "src/asym/[lang]/page.tsx",
      `const P_KEY = Symbol.for("dinou.test.asym.index.seq");
export default function AsymIndex({ params }: { params: { lang: string } }) {
  const g = globalThis as Record<PropertyKey, Record<string, number>>;
  const map = (g[P_KEY] = g[P_KEY] || {});
  const seq = (map[params.lang] = (map[params.lang] || 0) + 1);
  return <main>{\`ASYM_IDX:\${params.lang}:seq:\${seq}\`}</main>;
}
`
    );
    write(
      "src/asym/[lang]/faq/page.tsx",
      `const F_KEY = Symbol.for("dinou.test.asym.faq.seq");
export default function AsymFaq({ params }: { params: { lang: string } }) {
  const g = globalThis as Record<PropertyKey, Record<string, number>>;
  const map = (g[F_KEY] = g[F_KEY] || {});
  const seq = (map[params.lang] = (map[params.lang] || 0) + 1);
  return <main>{\`ASYM_FAQ:\${params.lang}:seq:\${seq}\`}</main>;
}
`
    );

    // -------------------------------------------------------------------------
    // Case 8 (Point 3): SSG `res.redirect()` in getLayoutProps, @slot & getProps
    // -------------------------------------------------------------------------
    write(
      "src/redir-target/page.tsx",
      `export default function RedirTarget() { return <main data-redir-target="true">REDIR_TARGET_OK</main>; }\n`
    );

    // 8A: Cookie-gated redirect inside getLayoutProps wrapping a STATIC page
    write(
      "src/redir-layout/layout_functions.ts",
      `import { getContext } from "dinou";
export function getProps() {
  const ctx = getContext();
  if (ctx?.req?.cookies?.rl_auth !== "ok") {
    ctx?.res?.redirect("/redir-target");
    return {};
  }
  return { user: "authed-layout-user" };
}
`
    );
    write(
      "src/redir-layout/layout.tsx",
      `import type { ReactNode } from "react";
export default function RedirGuardLayout({ children, user }: { children: ReactNode; user?: string }) {
  return <section data-rl-user={user || "none"}>{children}</section>;
}
`
    );
    write(
      "src/redir-layout/page.tsx",
      `const P_KEY = Symbol.for("dinou.test.redirlayout.page.seq");
export default function RedirLayoutStaticPage() {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[P_KEY] = (g[P_KEY] || 0) + 1);
  return <main>{\`REDIR_LAYOUT_PAGE:seq:\${seq}\`}</main>;
}
`
    );

    // 8B: Cookie-gated redirect inside a @guard slot wrapping a STATIC page
    write(
      "src/redir-slot/layout.tsx",
      `import type { ReactNode } from "react";
export default function RedirSlotLayout({ children, guard }: { children: ReactNode; guard: ReactNode }) {
  return <section data-rs-layout="true">{guard}{children}</section>;
}
`
    );
    write(
      "src/redir-slot/@guard/page.tsx",
      `import { getContext } from "dinou";
export default function GuardSlot() {
  const ctx = getContext();
  if (ctx?.req?.cookies?.rs_auth !== "ok") {
    ctx?.res?.redirect("/redir-target");
    return null;
  }
  return <aside data-rs-guard="ok">GUARD_SLOT_OK</aside>;
}
`
    );
    write(
      "src/redir-slot/page.tsx",
      `const P_KEY = Symbol.for("dinou.test.redirslot.page.seq");
export default function RedirSlotStaticPage() {
  const g = globalThis as Record<PropertyKey, number>;
  const seq = (g[P_KEY] = (g[P_KEY] || 0) + 1);
  return <main>{\`REDIR_SLOT_PAGE:seq:\${seq}\`}</main>;
}
`
    );

    // 8C: Unconditional redirect inside page_functions.getProps (no dynamic cookie read)
    write(
      "src/redir-static/page_functions.ts",
      `import { getContext } from "dinou";
export function getProps() {
  getContext()?.res?.redirect("/redir-target");
  return {};
}
`
    );
    write(
      "src/redir-static/page.tsx",
      `export default function RedirStaticPage() { return <main>SHOULD_REDIRECT</main>; }\n`
    );

    const buildRes = spawnSync(process.execPath, [CLI_PATH, "build:node:esbuild"], {
      cwd: tmpApp,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
      timeout: 120_000,
    });
    assert.equal(
      buildRes.status,
      0,
      `build:node:esbuild failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
    );

    const dist2 = path.join(tmpApp, ".dinou", "dist2");
    const existsDist2 = (rel) => fs.existsSync(path.join(dist2, rel));

    // Case 1A ([lang]): faq & layouts pre-rendered; dynamic index NOT pre-rendered
    assert.equal(existsDist2("std/en/faq/index.html"), true, "Expected /std/en/faq pre-rendered");
    assert.equal(existsDist2("std/es/faq/index.html"), true, "Expected /std/es/faq pre-rendered");
    assert.equal(existsDist2("std/en/layout.rsc"), true, "Expected /std/en layout pre-rendered");
    assert.equal(existsDist2("std/es/layout.rsc"), true, "Expected /std/es layout pre-rendered");
    assert.equal(existsDist2("std/en/index.html"), false, "Dynamic /std/en index must NOT be pre-rendered");
    assert.equal(existsDist2("std/es/index.html"), false, "Dynamic /std/es index must NOT be pre-rendered");

    // Case 1B ([[locale]]): faq pre-rendered for undefined, en, es; dynamic index NOT pre-rendered
    assert.equal(existsDist2("opt/faq/index.html"), true, "Expected /opt/faq pre-rendered");
    assert.equal(existsDist2("opt/en/faq/index.html"), true, "Expected /opt/en/faq pre-rendered");
    assert.equal(existsDist2("opt/es/faq/index.html"), true, "Expected /opt/es/faq pre-rendered");
    assert.equal(existsDist2("opt/index.html"), false, "Dynamic /opt index must NOT be pre-rendered");
    assert.equal(existsDist2("opt/en/index.html"), false, "Dynamic /opt/en index must NOT be pre-rendered");
    assert.equal(existsDist2("opt/es/index.html"), false, "Dynamic /opt/es index must NOT be pre-rendered");

    // Case 1C ([...slug]): static layouts pre-rendered; dynamic pages NOT pre-rendered
    assert.equal(existsDist2("catch/docs/v1/layout.rsc"), true, "Expected /catch/docs/v1 layout pre-rendered");
    assert.equal(existsDist2("catch/docs/v2/layout.rsc"), true, "Expected /catch/docs/v2 layout pre-rendered");
    assert.equal(existsDist2("catch/docs/v1/index.html"), false, "Dynamic /catch/docs/v1 index must NOT be pre-rendered");
    assert.equal(existsDist2("catch/docs/v2/index.html"), false, "Dynamic /catch/docs/v2 index must NOT be pre-rendered");

    // Case 1D ([[...slug]]): static layouts pre-rendered for [] (keyed at [[...slug]]) and ["guides", "intro"]; dynamic pages NOT pre-rendered
    assert.equal(existsDist2("optcatch/[[...slug]]/layout.rsc"), true, "Expected /optcatch/[[...slug]] root layout pre-rendered");
    assert.equal(existsDist2("optcatch/guides/intro/layout.rsc"), true, "Expected /optcatch/guides/intro layout pre-rendered");
    assert.equal(existsDist2("optcatch/index.html"), false, "Dynamic /optcatch index must NOT be pre-rendered");
    assert.equal(existsDist2("optcatch/guides/intro/index.html"), false, "Dynamic /optcatch/guides/intro index must NOT be pre-rendered");

    // Case 2 (dynamic layout): NOTHING expanded
    assert.equal(existsDist2("dynlayout/en/index.html"), false, "Dynamic layout /dynlayout/en must NOT be pre-rendered");
    assert.equal(existsDist2("dynlayout/es/index.html"), false, "Dynamic layout /dynlayout/es must NOT be pre-rendered");
    assert.equal(existsDist2("dynlayout/en/faq/index.html"), false, "Dynamic layout /dynlayout/en/faq must NOT be pre-rendered");
    assert.equal(existsDist2("dynlayout/es/faq/index.html"), false, "Dynamic layout /dynlayout/es/faq must NOT be pre-rendered");
    assert.equal(existsDist2("dynlayout/en/layout.rsc"), false, "Dynamic layout /dynlayout/en/layout.rsc must NOT exist");

    // Case 3 (static index without page_functions.ts): everything pre-rendered
    assert.equal(existsDist2("staticidx/en/index.html"), true);
    assert.equal(existsDist2("staticidx/es/index.html"), true);
    assert.equal(existsDist2("staticidx/en/faq/index.html"), true);
    assert.equal(existsDist2("staticidx/es/faq/index.html"), true);
    assert.equal(existsDist2("staticidx/en/layout.rsc"), true);
    assert.equal(existsDist2("staticidx/es/layout.rsc"), true);

    // Case 4 (union): /union/en & /union/fr index built; /union/es layout & /union/es/faq built WITHOUT /union/es index
    assert.equal(existsDist2("union/en/index.html"), true);
    assert.equal(existsDist2("union/fr/index.html"), true);
    assert.equal(existsDist2("union/es/index.html"), false, "/union/es index must respect page_functions.getStaticPaths");
    assert.equal(existsDist2("union/en/faq/index.html"), true);
    assert.equal(existsDist2("union/fr/faq/index.html"), true);
    assert.equal(existsDist2("union/es/faq/index.html"), true, "/union/es/faq must expand from layout_functions.getStaticPaths");
    assert.equal(existsDist2("union/es/layout.rsc"), true);

    // Case 5 (route group transparency): /grp/en & /grp/es & faq all built
    assert.equal(existsDist2("grp/en/index.html"), true);
    assert.equal(existsDist2("grp/es/index.html"), true);
    assert.equal(existsDist2("grp/en/faq/index.html"), true);
    assert.equal(existsDist2("grp/es/faq/index.html"), true);

    // Case 6A (Point 1A - deferred static-bridge passthrough):
    // dashboard/page.tsx (no getStaticPaths) does NOT block dashboard/settings/page_functions.ts
    assert.equal(existsDist2("bridge-pass/acme/dashboard/settings/index.html"), true, "Expected /bridge-pass/acme/dashboard/settings pre-rendered");
    assert.equal(existsDist2("bridge-pass/globex/dashboard/settings/index.html"), true, "Expected /bridge-pass/globex/dashboard/settings pre-rendered");
    assert.equal(existsDist2("bridge-pass/acme/dashboard/index.html"), false, "Dashboard without getStaticPaths must NOT be pre-rendered");

    // Case 6B (Point 1B - deferred static-bridge layout_functions.getStaticPaths + dynamic dashboard index):
    assert.equal(existsDist2("bridge-layout/acme/dashboard/settings/index.html"), true, "Expected /bridge-layout/acme/dashboard/settings pre-rendered");
    assert.equal(existsDist2("bridge-layout/beta/dashboard/settings/index.html"), true, "Expected /bridge-layout/beta/dashboard/settings pre-rendered");
    assert.equal(existsDist2("bridge-layout/acme/dashboard/layout.rsc"), true, "Expected /bridge-layout/acme/dashboard layout pre-rendered");
    assert.equal(existsDist2("bridge-layout/beta/dashboard/layout.rsc"), true, "Expected /bridge-layout/beta/dashboard layout pre-rendered");
    assert.equal(existsDist2("bridge-layout/acme/dashboard/index.html"), false, "Dynamic /bridge-layout/acme/dashboard index must NOT be pre-rendered");
    assert.equal(existsDist2("bridge-layout/beta/dashboard/index.html"), false, "Dynamic /bridge-layout/beta/dashboard index must NOT be pre-rendered");

    // Case 7 (Point 2 - asymmetric revalidate(params) in layout_functions):
    assert.equal(existsDist2("asym/en/faq/index.html"), true, "Static layout en -> full /asym/en/faq/index.html pre-rendered");
    assert.equal(existsDist2("asym/en/faq/page.rsc"), true, "Static layout en -> /asym/en/faq/page.rsc pre-rendered");
    assert.equal(existsDist2("asym/en/layout.rsc"), true, "Static layout en -> /asym/en/layout.rsc pre-rendered");
    assert.equal(existsDist2("asym/en/index.html"), false, "Dynamic /asym/en index must NOT be pre-rendered");
    assert.equal(existsDist2("asym/es/layout.rsc"), false, "Dynamic layout es -> /asym/es/layout.rsc must NOT be pre-rendered");
    assert.equal(existsDist2("asym/es/faq/index.html"), false, "Dynamic layout es -> full /asym/es/faq/index.html must NOT be frozen");
    assert.equal(existsDist2("asym/es/faq/page.rsc"), true, "Dynamic layout es -> isolated /asym/es/faq/page.rsc MUST be pre-rendered via Phase A");
    assert.equal(existsDist2("asym/es/index.html"), false, "Dynamic /asym/es index must NOT be pre-rendered");

    // Case 8 (Point 3 - SSG redirects in getLayoutProps, @slot & getProps):
    assert.equal(existsDist2("redir-layout/index.html"), false, "Cookie-gated getLayoutProps redirect must NOT freeze index.html");
    assert.equal(existsDist2("redir-layout/page.rsc"), true, "Static page under cookie-gated layout MUST pre-render isolated page.rsc");
    assert.equal(existsDist2("redir-slot/index.html"), false, "Cookie-gated @guard slot redirect must NOT freeze index.html");
    assert.equal(existsDist2("redir-slot/page.rsc"), true, "Static page under cookie-gated @guard slot MUST pre-render isolated page.rsc");
    assert.equal(existsDist2("redir-static/index.html"), false, "Unconditional getProps redirect must NOT freeze 200 index.html");
    assert.equal(existsDist2("redir-static/page.rsc"), false, "Unconditional getProps redirect must NOT freeze page.rsc");

    // Runtime verification via compiled rsc-engine.mjs:
    // - /std/en/faq serves frozen static HTML across repeated requests
    // - /std/en renders dynamically fresh on every request while reusing static layout
    const verifyScript = path.join(tmpApp, "_verify_runtime.mjs");
    fs.writeFileSync(
      verifyScript,
      `import assert from "node:assert/strict";
import fs from "node:fs";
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

const fetchRes = async (p, headers = {}) => {
  return await rscMod.handleRequest(
    new Request("http://localhost:3000" + p, { headers: { host: "localhost:3000", ...headers } }),
    platformContext
  );
};
const fetchHtml = async (p, headers = {}) => {
  const res = await fetchRes(p, headers);
  assert.equal(res.status, 200, "Expected 200 for " + p + ", got " + res.status);
  return await res.text();
};

const faq1 = await fetchHtml("/std/en/faq");
const faq2 = await fetchHtml("/std/en/faq");
const faqTok1 = faq1.match(/STD_FAQ:en:seq:\\d+/)?.[0];
const faqTok2 = faq2.match(/STD_FAQ:en:seq:\\d+/)?.[0];
assert.ok(faqTok1, "Expected STD_FAQ marker in /std/en/faq HTML");
assert.equal(faqTok2, faqTok1, "Pre-rendered /std/en/faq must remain frozen across requests");

const idx1 = await fetchHtml("/std/en");
const idx2 = await fetchHtml("/std/en");
const idxTok1 = idx1.match(/STD_INDEX:en:seq:\\d+/)?.[0];
const idxTok2 = idx2.match(/STD_INDEX:en:seq:\\d+/)?.[0];
assert.ok(idxTok1 && idxTok2, "Expected STD_INDEX markers in /std/en HTML");
assert.notEqual(idxTok2, idxTok1, "Dynamic /std/en index must re-render fresh on every request");

const optFaqEn = await fetchHtml("/opt/en/faq");
assert.ok(optFaqEn.includes("OPT_FAQ:en"), "Expected OPT_FAQ:en in /opt/en/faq");
const optFaqEs = await fetchHtml("/opt/es/faq");
assert.ok(optFaqEs.includes("OPT_FAQ:es"), "Expected OPT_FAQ:es in /opt/es/faq");
const optIdxRoot = await fetchHtml("/opt");
assert.ok(optIdxRoot.includes("OPT_INDEX:default"), "Expected dynamic OPT_INDEX:default in /opt");

// Catch-all [...slug]: dynamic page re-renders fresh while reusing frozen pre-rendered static layout
const catch1 = await fetchHtml("/catch/docs/v1");
const catch2 = await fetchHtml("/catch/docs/v1");
const catchL1 = catch1.match(/data-catch-layout-seq="(\\d+)"/)?.[1];
const catchL2 = catch2.match(/data-catch-layout-seq="(\\d+)"/)?.[1];
const catchP1 = catch1.match(/CATCH_INDEX:docs\\/v1:seq:(\\d+)/)?.[1];
const catchP2 = catch2.match(/CATCH_INDEX:docs\\/v1:seq:(\\d+)/)?.[1];
assert.ok(catchL1 && catchL2, "Expected static layout seq on /catch/docs/v1");
assert.equal(catchL2, catchL1, "Catch-all static layout must stay frozen across requests");
assert.ok(catchP1 && catchP2 && catchP2 !== catchP1, "Catch-all dynamic page must re-render fresh");

// Optional catch-all [[...slug]]: dynamic page re-renders fresh while reusing frozen static layout (both root & nested)
const ocRoot1 = await fetchHtml("/optcatch");
const ocRoot2 = await fetchHtml("/optcatch");
const ocRootL1 = ocRoot1.match(/data-optcatch-layout-seq="(\\d+)"/)?.[1];
const ocRootL2 = ocRoot2.match(/data-optcatch-layout-seq="(\\d+)"/)?.[1];
const ocRootP1 = ocRoot1.match(/OPTCATCH_INDEX:root:seq:(\\d+)/)?.[1];
const ocRootP2 = ocRoot2.match(/OPTCATCH_INDEX:root:seq:(\\d+)/)?.[1];
assert.ok(ocRootL1 && ocRootL2, "Expected static root layout seq on /optcatch");
assert.equal(ocRootL2, ocRootL1, "Optional catch-all root static layout must stay frozen across requests");
assert.ok(ocRootP1 && ocRootP2 && ocRootP2 !== ocRootP1, "Optional catch-all root dynamic page must re-render fresh");

const oc1 = await fetchHtml("/optcatch/guides/intro");
const oc2 = await fetchHtml("/optcatch/guides/intro");
const ocL1 = oc1.match(/data-optcatch-layout-seq="(\\d+)"/)?.[1];
const ocL2 = oc2.match(/data-optcatch-layout-seq="(\\d+)"/)?.[1];
const ocP1 = oc1.match(/OPTCATCH_INDEX:guides\\/intro:seq:(\\d+)/)?.[1];
const ocP2 = oc2.match(/OPTCATCH_INDEX:guides\\/intro:seq:(\\d+)/)?.[1];
assert.ok(ocL1 && ocL2, "Expected static layout seq on /optcatch/guides/intro");
assert.equal(ocL2, ocL1, "Optional catch-all static layout must stay frozen across requests");
assert.ok(ocP1 && ocP2 && ocP2 !== ocP1, "Optional catch-all dynamic page must re-render fresh");

const unionEsFaq = await fetchHtml("/union/es/faq");
assert.ok(unionEsFaq.includes("UNION_FAQ:es"), "Expected UNION_FAQ:es in /union/es/faq");
const grpEsFaq = await fetchHtml("/grp/es/faq");
assert.ok(grpEsFaq.includes("GRP_FAQ:es"), "Expected GRP_FAQ:es in /grp/es/faq");

// Point 1A: deferred static-bridge passthrough
const bpSettings = await fetchHtml("/bridge-pass/acme/dashboard/settings");
assert.ok(bpSettings.includes("BRIDGE_PASS_SETTINGS:acme"));

// Point 1B: deferred static-bridge layout_functions.getStaticPaths + dynamic dashboard index
const blSet1 = await fetchHtml("/bridge-layout/acme/dashboard/settings");
const blSet2 = await fetchHtml("/bridge-layout/acme/dashboard/settings");
const blSetTok1 = blSet1.match(/BRIDGE_DASH_SETTINGS:acme:seq:(\\d+)/)?.[1];
const blSetTok2 = blSet2.match(/BRIDGE_DASH_SETTINGS:acme:seq:(\\d+)/)?.[1];
assert.ok(blSetTok1 && blSetTok2 && blSetTok2 === blSetTok1, "Deferred bridge static settings must stay frozen");
const blIdx1 = await fetchHtml("/bridge-layout/acme/dashboard");
const blIdx2 = await fetchHtml("/bridge-layout/acme/dashboard");
const blIdxTok1 = blIdx1.match(/BRIDGE_DASH_IDX:acme:seq:(\\d+)/)?.[1];
const blIdxTok2 = blIdx2.match(/BRIDGE_DASH_IDX:acme:seq:(\\d+)/)?.[1];
assert.ok(blIdxTok1 && blIdxTok2 && blIdxTok2 !== blIdxTok1, "Deferred bridge dynamic dashboard index must re-render fresh");

// Point 2: 2x2 matrix for asymmetric revalidate(params) in layout_functions
// Q1: /asym/en/faq -> frozen layout + frozen faq
const asymEnFaq1 = await fetchHtml("/asym/en/faq");
const asymEnFaq2 = await fetchHtml("/asym/en/faq");
assert.equal(
  asymEnFaq2.match(/data-asym-layout-seq="(\\d+)"/)?.[1],
  asymEnFaq1.match(/data-asym-layout-seq="(\\d+)"/)?.[1],
  "/asym/en/faq layout must stay frozen"
);
assert.equal(
  asymEnFaq2.match(/ASYM_FAQ:en:seq:(\\d+)/)?.[1],
  asymEnFaq1.match(/ASYM_FAQ:en:seq:(\\d+)/)?.[1],
  "/asym/en/faq page must stay frozen"
);

// Q2: /asym/es/faq -> dynamic layout + frozen isolated page.rsc
const asymEsFaq1 = await fetchHtml("/asym/es/faq");
const asymEsFaq2 = await fetchHtml("/asym/es/faq");
const asymEsL1 = asymEsFaq1.match(/data-asym-layout-seq="(\\d+)"/)?.[1];
const asymEsL2 = asymEsFaq2.match(/data-asym-layout-seq="(\\d+)"/)?.[1];
const asymEsP1 = asymEsFaq1.match(/ASYM_FAQ:es:seq:(\\d+)/)?.[1];
const asymEsP2 = asymEsFaq2.match(/ASYM_FAQ:es:seq:(\\d+)/)?.[1];
assert.ok(asymEsL1 && asymEsL2 && asymEsL2 !== asymEsL1, "/asym/es/faq dynamic layout must re-render fresh");
assert.ok(asymEsP1 && asymEsP2 && asymEsP2 === asymEsP1, "/asym/es/faq isolated static page must stay frozen");

// Q3: /asym/en -> frozen layout + dynamic index
const asymEnIdx1 = await fetchHtml("/asym/en");
const asymEnIdx2 = await fetchHtml("/asym/en");
assert.equal(
  asymEnIdx2.match(/data-asym-layout-seq="(\\d+)"/)?.[1],
  asymEnIdx1.match(/data-asym-layout-seq="(\\d+)"/)?.[1],
  "/asym/en static layout must stay frozen"
);
assert.notEqual(
  asymEnIdx2.match(/ASYM_IDX:en:seq:(\\d+)/)?.[1],
  asymEnIdx1.match(/ASYM_IDX:en:seq:(\\d+)/)?.[1],
  "/asym/en dynamic index must re-render fresh"
);

// Q4: /asym/es -> dynamic layout + dynamic index
const asymEsIdx1 = await fetchHtml("/asym/es");
const asymEsIdx2 = await fetchHtml("/asym/es");
assert.notEqual(
  asymEsIdx2.match(/data-asym-layout-seq="(\\d+)"/)?.[1],
  asymEsIdx1.match(/data-asym-layout-seq="(\\d+)"/)?.[1],
  "/asym/es dynamic layout must re-render fresh"
);
assert.notEqual(
  asymEsIdx2.match(/ASYM_IDX:es:seq:(\\d+)/)?.[1],
  asymEsIdx1.match(/ASYM_IDX:es:seq:(\\d+)/)?.[1],
  "/asym/es dynamic index must re-render fresh"
);

// Point 3A: cookie-gated redirect in getLayoutProps over static page
const rlUnauth = await fetchRes("/redir-layout");
assert.equal(rlUnauth.status, 302, "Unauthenticated /redir-layout must redirect 302");
assert.equal(rlUnauth.headers.get("location"), "/redir-target");
const rlRscUnauth = await fetchRes("/____rsc_layout____/redir-layout");
assert.equal(rlRscUnauth.status, 200);
assert.equal(rlRscUnauth.headers.get("x-rsc-redirect"), "/redir-target");
const rlAuth1 = await fetchHtml("/redir-layout", { cookie: "rl_auth=ok" });
const rlAuth2 = await fetchHtml("/redir-layout", { cookie: "rl_auth=ok" });
assert.ok(rlAuth1.includes('data-rl-user="authed-layout-user"'));
assert.equal(
  rlAuth2.match(/REDIR_LAYOUT_PAGE:seq:(\\d+)/)?.[1],
  rlAuth1.match(/REDIR_LAYOUT_PAGE:seq:(\\d+)/)?.[1],
  "Authenticated /redir-layout must reuse frozen isolated page.rsc"
);

// Point 3B: cookie-gated redirect in @guard slot over static page
const rsUnauth = await fetchRes("/redir-slot");
assert.equal(rsUnauth.status, 302, "Unauthenticated /redir-slot must redirect 302");
assert.equal(rsUnauth.headers.get("location"), "/redir-target");
const rsAuth1 = await fetchHtml("/redir-slot", { cookie: "rs_auth=ok" });
const rsAuth2 = await fetchHtml("/redir-slot", { cookie: "rs_auth=ok" });
assert.ok(rsAuth1.includes("GUARD_SLOT_OK"));
assert.equal(
  rsAuth2.match(/REDIR_SLOT_PAGE:seq:(\\d+)/)?.[1],
  rsAuth1.match(/REDIR_SLOT_PAGE:seq:(\\d+)/)?.[1],
  "Authenticated /redir-slot must reuse frozen isolated page.rsc"
);

// Point 3C: unconditional getProps redirect
const rStaticSsr = await fetchRes("/redir-static");
assert.equal(rStaticSsr.status, 302);
assert.equal(rStaticSsr.headers.get("location"), "/redir-target");
const rStaticRsc = await fetchRes("/____rsc_page____/redir-static");
assert.equal(rStaticRsc.status, 200);
assert.equal(rStaticRsc.headers.get("x-rsc-redirect"), "/redir-target");

console.log("LAYOUT_GSP_RUNTIME_OK");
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
      `Runtime verification failed:\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`
    );
    assert.ok(runRes.stdout.includes("LAYOUT_GSP_RUNTIME_OK"));
  } finally {
    removeDirSafe(tmpApp);
  }
});
