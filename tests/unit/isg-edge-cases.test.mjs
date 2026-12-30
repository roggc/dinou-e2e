// tests/unit/isg-edge-cases.test.mjs
// Comprehensive unit & compiled Node AOT verification suite covering the 4 subtle ISG edge cases:
//   1. True `inFlightGenerations` coalescing (N concurrent cold requests execute SC exactly ONCE),
//      plus cookie/query isolation from coalescing & implicit dynamic bailout cleanup
//   2. Global `defineConfig({ allowISG: false })` in `dinou.config.mjs` (blocking unlisted dynamic
//      pages & layouts by default) + local `export const allowISG = true` override
//   3. Cold ISG initiated via soft SPA (`/____rsc_layout____` + `/____rsc_page____`) vs HTML-first
//      coherence across storage artifacts (`layout.rsc`, `page.rsc`, `index.html`)
//   4. Cold ISG recovery after initial non-200 responses (transient 500 error, `notFound()` 404,
//      `res.status(410)`, and `res.redirect()` 302): never poisons storage or leaks `inFlightGenerations`,
//      and subsequent healthy 200 promotes cleanly to frozen ISG cache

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

function initBaseApp(tmpApp, name) {
  writeDinouShim(tmpApp);
  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name, private: true, type: "module" }, null, 2)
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
  return (rel, content) => {
    const p = path.join(tmpApp, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content, "utf8");
  };
}

// ============================================================================
// 1. Clean-app AOT suite (ZERO global plugins mutating `context`, so `canUseInFlight === true`):
//    - True `inFlightGenerations` coalescing (6 concurrent cold requests -> 1 SC render)
//    - Cookie & query isolation from `inFlightGenerations` and ISG cache
//    - Implicit dynamic bailout cleanup under concurrent cold load
//    - Cold SPA (`/____rsc_layout____` + `/____rsc_page____`) vs HTML-first ISG coherence
//    - Recovery after initial 500, 404 (`notFound()`), 410 (`res.status(410)`), and 302 (`res.redirect()`)
// ============================================================================
test("1. Compiled Node AOT (no global plugins): true inFlightGenerations coalescing, cookie/query isolation, bailout cleanup, cold SPA vs HTML coherence & non-200 recovery", () => {
  const tmpApp = makeTempDir("tmp-isg-edge-core-");
  try {
    const write = initBaseApp(tmpApp, "isg-edge-core");

    write(
      "src/layout.tsx",
      `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>ISG Edge Core</title></head>
      <body>{children}</body>
    </html>
  );
}
`
    );
    write("src/page.tsx", `export default function Home() { return <main>HOME</main>; }\n`);
    write("src/isg-target/page.tsx", `export default function Target() { return <main>ISG_TARGET_OK</main>; }\n`);

    // 1A: Slow cold ISG page for coalescing proof (120ms async delay + render counter)
    write(
      "src/slow/[slug]/page.tsx",
      `const KEY = Symbol.for("dinou.isg.test.slow.counts");
export default async function SlowIsgPage({ params }: { params: { slug: string } }) {
  const g = globalThis as Record<PropertyKey, Record<string, number>>;
  const counts = (g[KEY] = g[KEY] || {});
  const n = (counts[params.slug] = (counts[params.slug] || 0) + 1);
  await new Promise((r) => setTimeout(r, 120));
  return <main data-slow-slug={params.slug}>{\`SLOW_RENDER:\${params.slug}:count:\${n}\`}</main>;
}
`
    );

    // 1B: Mixed cookie/query isolation route (never calls cookies unless query/header requests it,
    //     so clean anonymous request stays static while cookie/query requests bypass coalescing)
    write(
      "src/mixed/[slug]/page.tsx",
      `const KEY = Symbol.for("dinou.isg.test.mixed.counts");
export default async function MixedIsgPage({ params }: { params: { slug: string } }) {
  const g = globalThis as Record<PropertyKey, Record<string, number>>;
  const counts = (g[KEY] = g[KEY] || {});
  const n = (counts[params.slug] = (counts[params.slug] || 0) + 1);
  await new Promise((r) => setTimeout(r, 100));
  return <main>{\`MIXED_RENDER:\${params.slug}:count:\${n}\`}</main>;
}
`
    );

    // 1C: Implicit dynamic bailout route under concurrent cold load
    write(
      "src/bailout/[slug]/page.tsx",
      `import { getContext } from "dinou";
const KEY = Symbol.for("dinou.isg.test.bailout.counts");
export default async function BailoutIsgPage({ params }: { params: { slug: string } }) {
  const g = globalThis as Record<PropertyKey, Record<string, number>>;
  const counts = (g[KEY] = g[KEY] || {});
  const n = (counts[params.slug] = (counts[params.slug] || 0) + 1);
  await new Promise((r) => setTimeout(r, 60));
  const probe = getContext()?.req?.headers?.["x-probe"] || "none";
  return <main>{\`BAILOUT:\${params.slug}:probe:\${probe}:count:\${n}\`}</main>;
}
`
    );

    // 3: Cold SPA vs HTML coherence route (both layout & page static/ISG, no getStaticPaths)
    write("src/spa-cold/[slug]/layout_functions.ts", `export const revalidate = 3600;\n`);
    write(
      "src/spa-cold/[slug]/layout.tsx",
      `import type { ReactNode } from "react";
const L_KEY = Symbol.for("dinou.isg.test.spacold.layout.seq");
export default function SpaColdLayout({ children, params }: { children: ReactNode; params: { slug: string } }) {
  const g = globalThis as Record<PropertyKey, Record<string, number>>;
  const map = (g[L_KEY] = g[L_KEY] || {});
  const seq = (map[params.slug] = (map[params.slug] || 0) + 1);
  return <section data-spacold-layout={params.slug} data-spacold-lseq={String(seq)}>{children}</section>;
}
`
    );
    write("src/spa-cold/[slug]/page_functions.ts", `export const revalidate = 3600;\n`);
    write(
      "src/spa-cold/[slug]/page.tsx",
      `const P_KEY = Symbol.for("dinou.isg.test.spacold.page.seq");
export default function SpaColdPage({ params }: { params: { slug: string } }) {
  const g = globalThis as Record<PropertyKey, Record<string, number>>;
  const map = (g[P_KEY] = g[P_KEY] || {});
  const seq = (map[params.slug] = (map[params.slug] || 0) + 1);
  return <main data-spacold-pseq={String(seq)}>{\`SPACOLD_PAGE:\${params.slug}:seq:\${seq}\`}</main>;
}
`
    );

    // 4: Non-200 recovery routes controlled via globalThis state flags
    write(
      "src/recover/[mode]/[slug]/page_functions.ts",
      `const FLAGS_KEY = Symbol.for("dinou.isg.test.recover.flags");
export function validateParams({ mode, slug }: { mode: string; slug: string }) {
  const g = globalThis as Record<PropertyKey, Record<string, any>>;
  const flags = (g[FLAGS_KEY] = g[FLAGS_KEY] || {});
  return flags[\`\${mode}:\${slug}\`] !== "fail-404-validate";
}
`
    );
    write(
      "src/recover/[mode]/[slug]/page.tsx",
      `import { getContext } from "dinou";

const FLAGS_KEY = Symbol.for("dinou.isg.test.recover.flags");
const SEQ_KEY = Symbol.for("dinou.isg.test.recover.seq");

export default function RecoverIsgPage({
  params,
}: {
  params: { mode: string; slug: string };
}) {
  const g = globalThis as Record<PropertyKey, Record<string, any>>;
  const flags = (g[FLAGS_KEY] = g[FLAGS_KEY] || {});
  const key = \`\${params.mode}:\${params.slug}\`;
  const modeState = flags[key];

  if (modeState === "fail-500") {
    throw new Error("TRANSIENT_ISG_500_" + params.slug);
  }
  if (modeState === "fail-404") {
    getContext()?.res?.status(404);
    return <main>{\`NOT_FOUND_404:\${params.slug}\`}</main>;
  }
  if (modeState === "fail-410") {
    getContext()?.res?.status(410);
    return <main>{\`GONE_410:\${params.slug}\`}</main>;
  }
  if (modeState === "fail-302") {
    getContext()?.res?.redirect("/isg-target");
    return null;
  }

  const seqs = (g[SEQ_KEY] = g[SEQ_KEY] || {});
  const seq = (seqs[key] = (seqs[key] || 0) + 1);
  return <main>{\`RECOVER_OK:\${params.mode}:\${params.slug}:seq:\${seq}\`}</main>;
}
`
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

    const verifyScript = path.join(tmpApp, "_verify_isg_core.mjs");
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

const req = (urlPath, headers = {}) =>
  rscMod.handleRequest(
    new Request("http://localhost:3000" + urlPath, {
      headers: { host: "localhost:3000", ...headers },
    }),
    platformContext
  );

const dist2 = path.join(cwd, ".dinou/dist2");
const inFlightMap = globalThis[Symbol.for("dinou.inflight.generations")];
assert.ok(inFlightMap instanceof Map, "Expected globalThis[Symbol.for('dinou.inflight.generations')] Map");

// ---------------------------------------------------------------------------
// 1A. True inFlightGenerations coalescing: 6 concurrent cold requests -> 1 SC render!
// ---------------------------------------------------------------------------
const slowWavePromises = Array.from({ length: 6 }, () => req("/slow/coalesce-1"));
await new Promise((r) => setTimeout(r, 30));
assert.ok(
  inFlightMap.size >= 1,
  "inFlightGenerations must contain the active coalescing entry mid-flight, got size=" + inFlightMap.size
);
const slowResponses = await Promise.all(slowWavePromises);
const slowBodies = await Promise.all(slowResponses.map((r) => r.text()));
for (let i = 0; i < 6; i++) {
  assert.equal(slowResponses[i].status, 200);
  assert.ok(
    slowBodies[i].includes("SLOW_RENDER:coalesce-1:count:1"),
    "All 6 coalesced responses must share render #1, got: " + slowBodies[i].slice(0, 300)
  );
}
const slowCounts = globalThis[Symbol.for("dinou.isg.test.slow.counts")] || {};
assert.equal(
  slowCounts["coalesce-1"],
  1,
  "Server Component must execute strictly ONCE across 6 concurrent cold ISG requests, got " +
    slowCounts["coalesce-1"]
);
assert.equal(inFlightMap.size, 0, "inFlightGenerations must be empty after coalesced wave");
assert.equal(
  fs.existsSync(path.join(dist2, "slow/coalesce-1/index.html")),
  true,
  "Coalesced cold route must be persisted to .dinou/dist2"
);

// 7th request hits frozen storage cache with zero additional SC execution
const slowCachedRes = await req("/slow/coalesce-1");
assert.equal(slowCachedRes.status, 200);
const slowCachedHtml = await slowCachedRes.text();
assert.ok(slowCachedHtml.includes("SLOW_RENDER:coalesce-1:count:1"));
assert.equal(slowCounts["coalesce-1"], 1, "Follow-up request must serve cached HTML without re-rendering");

// ---------------------------------------------------------------------------
// 1B. Cookie & Query requests bypass inFlightGenerations and never poison ISG cache
// ---------------------------------------------------------------------------
const [anon1, anon2, cookieRes, queryRes] = await Promise.all([
  req("/mixed/iso-1"),
  req("/mixed/iso-1"),
  req("/mixed/iso-1", { cookie: "session=alice" }),
  req("/mixed/iso-1?preview=1"),
]);
assert.equal(anon1.status, 200);
assert.equal(anon2.status, 200);
assert.equal(cookieRes.status, 200);
assert.equal(queryRes.status, 200);
const [anon1Html, anon2Html, cookieHtml, queryHtml] = await Promise.all([
  anon1.text(),
  anon2.text(),
  cookieRes.text(),
  queryRes.text(),
]);
const anonTok1 = anon1Html.match(/MIXED_RENDER:iso-1:count:(\\d+)/)?.[1];
const anonTok2 = anon2Html.match(/MIXED_RENDER:iso-1:count:(\\d+)/)?.[1];
const cookieTok = cookieHtml.match(/MIXED_RENDER:iso-1:count:(\\d+)/)?.[1];
const queryTok = queryHtml.match(/MIXED_RENDER:iso-1:count:(\\d+)/)?.[1];
assert.ok(anonTok1 && anonTok2 && cookieTok && queryTok);
// Anonymous requests coalesce together
assert.equal(anonTok1, anonTok2, "Concurrent anonymous requests must coalesce");
// Cookie & query requests MUST NOT join the anonymous in-flight promise
assert.notEqual(cookieTok, anonTok1, "Cookie request must NOT coalesce with anonymous inFlightGenerations");
assert.notEqual(queryTok, anonTok1, "Query request must NOT coalesce with anonymous inFlightGenerations");
assert.equal(inFlightMap.size, 0);

// Follow-up clean anonymous request hits cached static HTML (NEVER the ?preview=1 query render)
// and stays frozen without re-rendering the Server Component
const mixedCountAfterWave = globalThis[Symbol.for("dinou.isg.test.mixed.counts")]["iso-1"];
const cleanFollowUp1 = await (await req("/mixed/iso-1")).text();
const cleanFollowUp2 = await (await req("/mixed/iso-1")).text();
const cleanTok1 = cleanFollowUp1.match(/MIXED_RENDER:iso-1:count:(\\d+)/)?.[1];
const cleanTok2 = cleanFollowUp2.match(/MIXED_RENDER:iso-1:count:(\\d+)/)?.[1];
assert.ok(cleanTok1 && cleanTok1 === cleanTok2, "Clean follow-ups must serve frozen cached HTML");
assert.notEqual(cleanTok1, queryTok, "Query-string render (?preview=1) must NEVER poison ISG cache");
assert.equal(
  globalThis[Symbol.for("dinou.isg.test.mixed.counts")]["iso-1"],
  mixedCountAfterWave,
  "Clean follow-ups must not execute the Server Component again"
);

// Query-string request alone on a brand-new slug must NEVER create ISG cache on disk
const qOnlyRes = await req("/mixed/query-only?preview=1");
assert.equal(qOnlyRes.status, 200);
const qOnlyHtml = await qOnlyRes.text();
const qOnlyTok = qOnlyHtml.match(/MIXED_RENDER:query-only:count:(\\d+)/)?.[1];
assert.equal(
  fs.existsSync(path.join(dist2, "mixed/query-only/index.html")),
  false,
  "Query-string request must NEVER write .dinou/dist2/.../index.html"
);
const cleanAfterQRes = await req("/mixed/query-only");
assert.equal(cleanAfterQRes.status, 200);
const cleanAfterQHtml = await cleanAfterQRes.text();
const cleanAfterQTok = cleanAfterQHtml.match(/MIXED_RENDER:query-only:count:(\\d+)/)?.[1];
assert.notEqual(cleanAfterQTok, qOnlyTok, "First clean request after query must render fresh");
assert.equal(
  fs.existsSync(path.join(dist2, "mixed/query-only/index.html")),
  true,
  "First clean request after query must promote to ISG cache"
);

// ---------------------------------------------------------------------------
// 1C. Concurrent cold requests with implicit dynamic bailout clean up inFlightGenerations & skip cache
// ---------------------------------------------------------------------------
const bailRes = await Promise.all([
  req("/bailout/dyn-1", { "x-probe": "p1" }),
  req("/bailout/dyn-1", { "x-probe": "p2" }),
  req("/bailout/dyn-1", { "x-probe": "p3" }),
]);
const bailHtmls = await Promise.all(bailRes.map((r) => r.text()));
for (let i = 0; i < bailRes.length; i++) {
  assert.equal(bailRes[i].status, 200);
  assert.ok(
    bailHtmls[i].includes("window.__DINOU_USE_STATIC__ = false;"),
    "Implicit dynamic bailout must flip __DINOU_USE_STATIC__ to false"
  );
}
assert.equal(inFlightMap.size, 0, "inFlightGenerations must be cleaned up after dynamic bailout");
assert.equal(
  fs.existsSync(path.join(dist2, "bailout/dyn-1/index.html")),
  false,
  "Implicit dynamic bailout route must NOT be persisted to .dinou/dist2"
);
const bailCountBefore = globalThis[Symbol.for("dinou.isg.test.bailout.counts")]["dyn-1"];
const bailAfter = await (await req("/bailout/dyn-1", { "x-probe": "p4" })).text();
assert.ok(bailAfter.includes("probe:p4"));
assert.equal(
  globalThis[Symbol.for("dinou.isg.test.bailout.counts")]["dyn-1"],
  bailCountBefore + 1,
  "Dynamic bailout route must re-render fresh on follow-up request"
);

// ---------------------------------------------------------------------------
// 3A. Cold ISG initiated via soft SPA (/____rsc_layout____ + /____rsc_page____) -> HTML coherence
// ---------------------------------------------------------------------------
const [spaLayout1Res, spaPage1Res] = await Promise.all([
  req("/____rsc_layout____/spa-cold/first-spa"),
  req("/____rsc_page____/spa-cold/first-spa"),
]);
assert.equal(spaLayout1Res.status, 200);
assert.equal(spaPage1Res.status, 200);
const spaLayout1Text = await spaLayout1Res.text();
const spaPage1Text = await spaPage1Res.text();
const spaLayoutSeq1 = spaLayout1Text.match(/"data-spacold-lseq":"(\\d+)"/)?.[1];
assert.ok(spaLayoutSeq1, "Expected data-spacold-lseq in cold /____rsc_layout____ payload");
assert.ok(spaPage1Text.includes("SPACOLD_PAGE:first-spa:seq:"));
assert.equal(
  fs.existsSync(path.join(dist2, "spa-cold/first-spa/layout.rsc")),
  true,
  "Cold /____rsc_layout____ must persist layout.rsc via ISG"
);

// Follow-up HTML SSR must reuse the EXACT SAME layout seq warmed by /____rsc_layout____
// and promote index.html + page.rsc to storage
const spaHtml1 = await (await req("/spa-cold/first-spa")).text();
const spaHtml2 = await (await req("/spa-cold/first-spa")).text();
assert.equal(
  spaHtml1.match(/data-spacold-lseq="(\\d+)"/)?.[1],
  spaLayoutSeq1,
  "Follow-up HTML SSR must reuse layout warmed by cold /____rsc_layout____"
);
const spaHtmlPageSeq1 = spaHtml1.match(/data-spacold-pseq="(\\d+)"/)?.[1];
const spaHtmlPageSeq2 = spaHtml2.match(/data-spacold-pseq="(\\d+)"/)?.[1];
assert.ok(spaHtmlPageSeq1 && spaHtmlPageSeq2 === spaHtmlPageSeq1, "Promoted HTML must stay frozen");

// Subsequent /____rsc_page____ must match the promoted page.rsc seq
const spaPageAfterHtml = await (await req("/____rsc_page____/spa-cold/first-spa")).text();
assert.equal(
  spaPageAfterHtml.match(/"data-spacold-pseq":"(\\d+)"/)?.[1],
  spaHtmlPageSeq1,
  "Subsequent /____rsc_page____ must serve the promoted frozen page.rsc"
);

// ---------------------------------------------------------------------------
// 3B. HTML-first cold ISG -> subsequent HTML, /____rsc_page____ & /____rsc_layout____ all match!
// ---------------------------------------------------------------------------
const htmlFirst1 = await (await req("/spa-cold/first-html")).text();
const htmlFirstLSeq = htmlFirst1.match(/data-spacold-lseq="(\\d+)"/)?.[1];
const htmlFirstPSeq = htmlFirst1.match(/data-spacold-pseq="(\\d+)"/)?.[1];
assert.ok(htmlFirstLSeq && htmlFirstPSeq);
assert.equal(fs.existsSync(path.join(dist2, "spa-cold/first-html/index.html")), true);
assert.equal(fs.existsSync(path.join(dist2, "spa-cold/first-html/page.rsc")), true);
assert.equal(fs.existsSync(path.join(dist2, "spa-cold/first-html/layout.rsc")), true);

const htmlFirst2 = await (await req("/spa-cold/first-html")).text();
assert.equal(htmlFirst2.match(/data-spacold-pseq="(\\d+)"/)?.[1], htmlFirstPSeq);
const rscPageAfterHtmlFirst = await (await req("/____rsc_page____/spa-cold/first-html")).text();
assert.equal(
  rscPageAfterHtmlFirst.match(/"data-spacold-pseq":"(\\d+)"/)?.[1],
  htmlFirstPSeq,
  "RSC page after HTML-first ISG must match frozen page seq"
);

// ---------------------------------------------------------------------------
// 4. Cold ISG recovery after non-200 initial responses (500, 404, 410, 302)
// ---------------------------------------------------------------------------
const flags = (globalThis[Symbol.for("dinou.isg.test.recover.flags")] = {});
for (const [mode, slug, failFlag, expectedStatus] of [
  ["m500", "s1", "fail-500", 500],
  ["m404s", "s2", "fail-404", 404],
  ["m404v", "s2v", "fail-404-validate", 404],
  ["m410", "s3", "fail-410", 410],
  ["m302", "s4", "fail-302", 302],
]) {
  const fKey = mode + ":" + slug;
  const route = "/recover/" + mode + "/" + slug;
  const htmlFile = path.join(dist2, "recover", mode, slug, "index.html");

  // Step 1: First cold access returns non-200
  flags[fKey] = failFlag;
  const badRes = await req(route);
  assert.equal(badRes.status, expectedStatus, route + " initial failed status mismatch");
  if (expectedStatus === 302) {
    assert.equal(badRes.headers.get("location"), "/isg-target");
  }
  await badRes.text();
  assert.equal(inFlightMap.size, 0, route + " must clean up inFlightGenerations after " + expectedStatus);
  assert.equal(fs.existsSync(htmlFile), false, route + " must NOT cache index.html after " + expectedStatus);

  // Step 2: Recover to healthy 200 -> promotes to ISG cache
  flags[fKey] = "ok";
  const good1Res = await req(route);
  assert.equal(good1Res.status, 200, route + " must recover to 200");
  const good1Html = await good1Res.text();
  const seq1 = good1Html.match(new RegExp("RECOVER_OK:" + mode + ":" + slug + ":seq:(\\\\d+)"))?.[1];
  assert.ok(seq1, route + " must render RECOVER_OK marker");
  assert.equal(fs.existsSync(htmlFile), true, route + " must promote to ISG cache on healthy 200");

  // Step 3: Subsequent request serves frozen cached HTML (even if flag flips back!)
  const good2Html = await (await req(route)).text();
  const seq2 = good2Html.match(new RegExp("RECOVER_OK:" + mode + ":" + slug + ":seq:(\\\\d+)"))?.[1];
  assert.equal(seq2, seq1, route + " must remain frozen in ISG cache after recovery");
}

console.log("ISG_EDGE_CORE_OK");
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
      `ISG edge core verification failed:\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`
    );
    assert.ok(runRes.stdout.includes("ISG_EDGE_CORE_OK"));
  } finally {
    removeDirSafe(tmpApp);
  }
});

// ============================================================================
// 2. Global `defineConfig({ allowISG: false })` in `dinou.config.mjs` + local `allowISG = true` overrides
// ============================================================================
test("2. Compiled Node AOT: global defineConfig({ allowISG: false }) blocks unlisted dynamic pages & layouts by default while local allowISG = true overrides cleanly", () => {
  const tmpApp = makeTempDir("tmp-isg-global-false-");
  try {
    const write = initBaseApp(tmpApp, "isg-global-false");

    write(
      "dinou.config.mjs",
      `import { defineConfig } from "dinou/config";
export default defineConfig({
  allowISG: false,
});
`
    );

    write(
      "src/layout.tsx",
      `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>Global allowISG=false</title></head>
      <body>{children}</body>
    </html>
  );
}
`
    );
    write("src/page.tsx", `export default function Home() { return <main>HOME</main>; }\n`);

    // 2A: Page inheriting global allowISG: false
    write(
      "src/default-blocked/[slug]/page_functions.ts",
      `export const getStaticPaths = () => ["listed"];\n`
    );
    write(
      "src/default-blocked/[slug]/page.tsx",
      `export default function DefaultBlocked({ params }: { params: { slug: string } }) {
  return <main>{\`DEFAULT_BLOCKED:\${params.slug}\`}</main>;
}
`
    );

    // 2B: Page overriding global allowISG: false with local allowISG = true
    write(
      "src/override-page/[slug]/page_functions.ts",
      `export const allowISG = true;
export const getStaticPaths = () => ["pre"];
`
    );
    write(
      "src/override-page/[slug]/page.tsx",
      `const KEY = Symbol.for("dinou.isg.global.override.page.seq");
export default function OverridePage({ params }: { params: { slug: string } }) {
  const g = globalThis as Record<PropertyKey, Record<string, number>>;
  const map = (g[KEY] = g[KEY] || {});
  const seq = (map[params.slug] = (map[params.slug] || 0) + 1);
  return <main>{\`OVERRIDE_PAGE:\${params.slug}:seq:\${seq}\`}</main>;
}
`
    );

    // 2C: Layout inheriting global allowISG: false
    write(
      "src/layout-default-blocked/[tenant]/layout_functions.ts",
      `export const getStaticPaths = () => ["acme"];\n`
    );
    write(
      "src/layout-default-blocked/[tenant]/layout.tsx",
      `import type { ReactNode } from "react";
export default function LayoutDefBlocked({ children, params }: { children: ReactNode; params: { tenant: string } }) {
  return <section data-ldb={params.tenant}>{children}</section>;
}
`
    );
    write(
      "src/layout-default-blocked/[tenant]/info/page.tsx",
      `export default function LdbInfo({ params }: { params: { tenant: string } }) {
  return <main>{\`LDB_INFO:\${params.tenant}\`}</main>;
}
`
    );

    // 2D: Layout + child page overriding global allowISG: false with local allowISG = true
    write(
      "src/layout-override-allowed/[tenant]/layout_functions.ts",
      `export const allowISG = true;
export const getStaticPaths = () => ["acme"];
`
    );
    write(
      "src/layout-override-allowed/[tenant]/layout.tsx",
      `import type { ReactNode } from "react";
const L_KEY = Symbol.for("dinou.isg.global.override.layout.seq");
export default function LayoutOverrideAllowed({ children, params }: { children: ReactNode; params: { tenant: string } }) {
  const g = globalThis as Record<PropertyKey, Record<string, number>>;
  const map = (g[L_KEY] = g[L_KEY] || {});
  const seq = (map[params.tenant] = (map[params.tenant] || 0) + 1);
  return <section data-loa={params.tenant} data-loa-lseq={String(seq)}>{children}</section>;
}
`
    );
    write(
      "src/layout-override-allowed/[tenant]/info/page_functions.ts",
      `export const allowISG = true;\n`
    );
    write(
      "src/layout-override-allowed/[tenant]/info/page.tsx",
      `const P_KEY = Symbol.for("dinou.isg.global.override.linfo.seq");
export default function LoaInfo({ params }: { params: { tenant: string } }) {
  const g = globalThis as Record<PropertyKey, Record<string, number>>;
  const map = (g[P_KEY] = g[P_KEY] || {});
  const seq = (map[params.tenant] = (map[params.tenant] || 0) + 1);
  return <main>{\`LOA_INFO:\${params.tenant}:seq:\${seq}\`}</main>;
}
`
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

    const verifyScript = path.join(tmpApp, "_verify_global_allow_isg.mjs");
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
const dist2 = path.join(cwd, ".dinou/dist2");

const req = (urlPath) =>
  rscMod.handleRequest(
    new Request("http://localhost:3000" + urlPath, { headers: { host: "localhost:3000" } }),
    platformContext
  );

// 2A: Default inherits global allowISG: false
const dbListed = await req("/default-blocked/listed");
assert.equal(dbListed.status, 200);
assert.ok((await dbListed.text()).includes("DEFAULT_BLOCKED:listed"));

const dbUnlistedSsr = await req("/default-blocked/unlisted");
assert.equal(dbUnlistedSsr.status, 404, "Unlisted slug must 404 under global allowISG: false");
const dbUnlistedRsc = await req("/____rsc_page____/default-blocked/unlisted");
assert.equal(dbUnlistedRsc.status, 404, "Unlisted RSC page must 404 under global allowISG: false");

// 2B: Page override allowISG = true promotes cold slug to ISG cache
const ovPre = await req("/override-page/pre");
assert.equal(ovPre.status, 200);

const ovCold1Res = await req("/override-page/on-demand-1");
assert.equal(ovCold1Res.status, 200, "Local allowISG = true must override global allowISG: false");
const ovCold1Html = await ovCold1Res.text();
const ovSeq1 = ovCold1Html.match(/OVERRIDE_PAGE:on-demand-1:seq:(\\d+)/)?.[1];
assert.ok(ovSeq1);
assert.equal(fs.existsSync(path.join(dist2, "override-page/on-demand-1/index.html")), true);

const ovCold2Html = await (await req("/override-page/on-demand-1")).text();
assert.equal(
  ovCold2Html.match(/OVERRIDE_PAGE:on-demand-1:seq:(\\d+)/)?.[1],
  ovSeq1,
  "Override ISG route must stay frozen across requests"
);

// 2C: Layout inherits global allowISG: false
const ldbListed = await req("/layout-default-blocked/acme/info");
assert.equal(ldbListed.status, 200);
assert.ok((await ldbListed.text()).includes("LDB_INFO:acme"));

const ldbUnlistedSsr = await req("/layout-default-blocked/other/info");
assert.equal(ldbUnlistedSsr.status, 404, "Unlisted layout tenant must 404 under global allowISG: false");
const ldbUnlistedRsc = await req("/____rsc_layout____/layout-default-blocked/other");
assert.equal(ldbUnlistedRsc.status, 404, "Unlisted RSC layout must 404 under global allowISG: false");

// 2D: Layout + page override allowISG = true promotes cold tenant to ISG cache
const loaCold1Res = await req("/layout-override-allowed/cold-co/info");
assert.equal(loaCold1Res.status, 200, "Local layout+page allowISG = true must override global false");
const loaCold1Html = await loaCold1Res.text();
const loaSeq1 = loaCold1Html.match(/LOA_INFO:cold-co:seq:(\\d+)/)?.[1];
const loaLSeq1 = loaCold1Html.match(/data-loa-lseq="(\\d+)"/)?.[1];
assert.ok(loaSeq1 && loaLSeq1);
assert.equal(fs.existsSync(path.join(dist2, "layout-override-allowed/cold-co/info/index.html")), true);

const loaCold2Html = await (await req("/layout-override-allowed/cold-co/info")).text();
assert.equal(loaCold2Html.match(/LOA_INFO:cold-co:seq:(\\d+)/)?.[1], loaSeq1);
assert.equal(loaCold2Html.match(/data-loa-lseq="(\\d+)"/)?.[1], loaLSeq1);

console.log("ISG_GLOBAL_ALLOW_FALSE_OK");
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
      `Global allowISG:false verification failed:\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`
    );
    assert.ok(runRes.stdout.includes("ISG_GLOBAL_ALLOW_FALSE_OK"));
  } finally {
    removeDirSafe(tmpApp);
  }
});
