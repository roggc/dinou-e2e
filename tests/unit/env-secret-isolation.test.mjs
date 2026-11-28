// tests/unit/env-secret-isolation.test.mjs
// Series Z — Phase 2 — Stage 1 (Check #Z6):
// Environment Variable & Secret Isolation Across All 3 Bundlers (Esbuild, Rollup, Webpack),
// Pass A RSC vs Pass B SSR parity, .env* precedence/reload, typegen safety & Anti-Bot .env shield.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const REPO_ROOT = process.cwd();
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js"))
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");
const CLI_PATH = path.join(DINOU_ROOT, "cli.js");
const SWC_CACHE_DIR = path.join(REPO_ROOT, ".dinou", ".swc-cache");
fs.mkdirSync(SWC_CACHE_DIR, { recursive: true });

const PRIVATE_DB_CANARY = "CANARY_PRIVATE_9F8E7D6C";
const PRIVATE_API_CANARY = "CANARY_SECRET_1A2B3C";
const PRIVATE_OS_CANARY = "CANARY_OS_SECRET_778899";
const PRIVATE_EDGE_CANARY = "CANARY_EDGE_445566";
const PUBLIC_LABEL_CANARY = "CANARY_PUBLIC_OK";

const ALL_PRIVATE_CANARIES = [
  PRIVATE_DB_CANARY,
  PRIVATE_API_CANARY,
  PRIVATE_OS_CANARY,
  PRIVATE_EDGE_CANARY,
];

function removeDirSafe(dirPath) {
  try {
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 60,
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
        version: "10.0.7",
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

function listFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function createEnvIsolationApp(tmpApp) {
  fs.mkdirSync(path.join(tmpApp, "src/docs/env"), { recursive: true });
  fs.mkdirSync(path.join(tmpApp, "src/docs/env-vars"), { recursive: true });
  fs.mkdirSync(path.join(tmpApp, "public/.well-known"), { recursive: true });
  writeDinouShim(tmpApp);

  // Poison public/ with accidental .env files (including backup.env & nested .well-known/prod.env)
  // that MUST NEVER be copied into .dinou/dist3/ or served as static assets!
  fs.writeFileSync(
    path.join(tmpApp, "public/.env.secret"),
    `SECRET_DB_TOKEN=${PRIVATE_DB_CANARY}\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "public/backup.env"),
    `API_PRIVATE_KEY=${PRIVATE_API_CANARY}\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "public/.well-known/prod.env"),
    `SECRET_DB_TOKEN=${PRIVATE_DB_CANARY}\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "public/.well-known/health.txt"),
    `ok\n`
  );

  fs.writeFileSync(
    path.join(tmpApp, "package.json"),
    JSON.stringify({ name: "z6-env-isolation-app", type: "module" }, null, 2)
  );
  fs.writeFileSync(
    path.join(tmpApp, "dinou.config.mjs"),
    `export default { plugins: [] };\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, ".env"),
    `SECRET_DB_TOKEN=base_should_be_overridden\nDINOU_PUBLIC_APP_LABEL=base_label\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, ".env.production"),
    `SECRET_DB_TOKEN=${PRIVATE_DB_CANARY}\nAPI_PRIVATE_KEY=${PRIVATE_API_CANARY}\nDINOU_PUBLIC_APP_LABEL=${PUBLIC_LABEL_CANARY}\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, ".env.example"),
    `EXAMPLE_KEY_ONLY=EXAMPLE_VALUE_MUST_NEVER_LEAK\n`
  );

  // Shared helper imported by BOTH Server Component (Pass A) and Client Component (Browser + Pass B)
  fs.writeFileSync(
    path.join(tmpApp, "src/shared-helper.ts"),
    `export function formatPublicBadge(): string {
  return "badge:" + String(process.env.DINOU_PUBLIC_APP_LABEL ?? "missing");
}

export function verifyServerSecretsOnServer(ctxEnv?: Record<string, unknown>): string {
  const dbOk = process.env.SECRET_DB_TOKEN === ${JSON.stringify(PRIVATE_DB_CANARY)};
  const osOk = process.env.RUNTIME_OS_SECRET === ${JSON.stringify(PRIVATE_OS_CANARY)};
  const ctxOk = ctxEnv?.API_PRIVATE_KEY === ${JSON.stringify(PRIVATE_API_CANARY)};
  const edgeOk =
    process.env.EDGE_ONLY_SECRET === ${JSON.stringify(PRIVATE_EDGE_CANARY)} &&
    ctxEnv?.EDGE_ONLY_SECRET === ${JSON.stringify(PRIVATE_EDGE_CANARY)};
  return \`db=\${dbOk}|os=\${osOk}|ctx=\${ctxOk}|edge=\${edgeOk}\`;
}
`
  );

  // Client Component testing ALL 5 access patterns: direct, destructuring, bracket, aliased, shared helper
  fs.writeFileSync(
    path.join(tmpApp, "src/EnvLeakProbeClient.tsx"),
    `"use client";

import { formatPublicBadge } from "./shared-helper";

export default function EnvLeakProbeClient() {
  // 1. Direct property access
  const directSecret = String(process.env.SECRET_DB_TOKEN);
  const directApiSecret = String(process.env.API_PRIVATE_KEY);
  const directOsSecret = String(process.env.RUNTIME_OS_SECRET);
  const directEdgeSecret = String(process.env.EDGE_ONLY_SECRET);
  const directPublic = String(process.env.DINOU_PUBLIC_APP_LABEL);

  // 2. Destructuring
  const {
    SECRET_DB_TOKEN: destructuredSecret,
    API_PRIVATE_KEY: destructuredApi,
    DINOU_PUBLIC_APP_LABEL: destructuredPublic,
  } = process.env;

  // 3. Dynamic bracket access
  const secretKey = "SECRET_" + "DB_TOKEN";
  const publicKey = "DINOU_PUBLIC_" + "APP_LABEL";
  const bracketSecret = String((process.env as Record<string, string | undefined>)[secretKey]);
  const bracketPublic = String((process.env as Record<string, string | undefined>)[publicKey]);

  // 4. Aliased reference
  const envRef = process.env as Record<string, string | undefined>;
  const aliasedSecret = String(envRef.API_PRIVATE_KEY);
  const aliasedEdge = String(envRef.EDGE_ONLY_SECRET);
  const aliasedPublic = String(envRef.DINOU_PUBLIC_APP_LABEL);
  const leakedKeys = Object.keys(envRef).filter(
    (k) => k !== "NODE_ENV" && !k.startsWith("DINOU_PUBLIC_") && !k.startsWith("DINOU_")
  );

  // 5. Shared module helper
  const sharedBadge = formatPublicBadge();

  return (
    <section
      data-testid="z6-client-probe"
      data-direct-secret={directSecret}
      data-direct-api={directApiSecret}
      data-direct-os={directOsSecret}
      data-direct-edge={directEdgeSecret}
      data-direct-public={directPublic}
      data-destructured-secret={String(destructuredSecret)}
      data-destructured-api={String(destructuredApi)}
      data-destructured-public={String(destructuredPublic)}
      data-bracket-secret={bracketSecret}
      data-bracket-public={bracketPublic}
      data-aliased-secret={aliasedSecret}
      data-aliased-edge={aliasedEdge}
      data-aliased-public={aliasedPublic}
      data-leaked-keys={leakedKeys.join(",") || "none"}
      data-shared-badge={sharedBadge}
    >
      {sharedBadge}
    </section>
  );
}
`
  );

  fs.writeFileSync(
    path.join(tmpApp, "src/layout.tsx"),
    `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <title>Z6 Env Isolation</title>
      </head>
      <body>{children}</body>
    </html>
  );
}
`
  );

  fs.writeFileSync(path.join(tmpApp, "src/page_functions.ts"), `export const revalidate = 0;\n`);
  fs.writeFileSync(
    path.join(tmpApp, "src/page.tsx"),
    `import { getContext } from "dinou/server";
import EnvLeakProbeClient from "./EnvLeakProbeClient";
import { verifyServerSecretsOnServer } from "./shared-helper";

export default function HomePage() {
  const ctx = getContext();
  const serverSummary = verifyServerSecretsOnServer(ctx?.env);
  return (
    <main data-testid="z6-server-page" data-server-summary={serverSummary}>
      <h1>Z6 Env Isolation</h1>
      <EnvLeakProbeClient />
    </main>
  );
}
`
  );

  fs.writeFileSync(
    path.join(tmpApp, "src/docs/env/page.tsx"),
    `export default function DocsEnvPage() { return <main data-route="docs-env">Docs Env OK</main>; }\n`
  );
  fs.writeFileSync(
    path.join(tmpApp, "src/docs/env-vars/page.tsx"),
    `export default function DocsEnvVarsPage() { return <main data-route="docs-env-vars">Docs Env Vars OK</main>; }\n`
  );
}

test("1. [#Z6] Tri-Bundler Secret-Leak Audit (Esbuild, Rollup, Webpack): zero secret leakage across dist3, types, Pass B SSR, RSC & Anti-Bot .env shield", async () => {
  for (const bundler of ["esbuild", "rollup", "webpack"]) {
    const tmpApp = createFixtureDir(`tmp-z6-env-${bundler}-`);
    try {
      createEnvIsolationApp(tmpApp);

      const buildRes = spawnSync(
        process.execPath,
        [CLI_PATH, `build:node:${bundler}`],
        {
          cwd: tmpApp,
          encoding: "utf8",
          env: {
            ...process.env,
            NODE_ENV: "production",
            DINOU_DEV: "",
            NODE_OPTIONS: "",
            SWC_NATIVE_BINDING_CACHE: SWC_CACHE_DIR,
            RUNTIME_OS_SECRET: PRIVATE_OS_CANARY,
          },
          timeout: 120_000,
        }
      );
      assert.equal(
        buildRes.status,
        0,
        `[${bundler}] build:node:${bundler} failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
      );

      // A. Scan EVERY emitted file in .dinou/dist3/ for ANY private canary
      const dist3Files = listFilesRecursive(path.join(tmpApp, ".dinou/dist3"));
      assert.ok(dist3Files.length > 0, `[${bundler}] Expected emitted files in .dinou/dist3`);
      let publicFoundInClientBundle = false;
      for (const file of dist3Files) {
        const content = fs.readFileSync(file, "utf8");
        if (content.includes(PUBLIC_LABEL_CANARY)) {
          publicFoundInClientBundle = true;
        }
        for (const secret of ALL_PRIVATE_CANARIES) {
          assert.equal(
            content.includes(secret),
            false,
            `[${bundler}] PRIVATE SECRET LEAKED into client asset ${path.relative(tmpApp, file)}: found "${secret}"`
          );
        }
        assert.equal(
          content.includes("EXAMPLE_VALUE_MUST_NEVER_LEAK"),
          false,
          `[${bundler}] .env.example value leaked into ${path.relative(tmpApp, file)}`
        );
      }
      assert.equal(
        publicFoundInClientBundle,
        true,
        `[${bundler}] Expected public canary ${PUBLIC_LABEL_CANARY} in emitted client bundle`
      );

      // B. Scan .dinou/types/routes.d.ts: key names allowed, secret values NEVER allowed!
      const routesDtsPath = path.join(tmpApp, ".dinou/types/routes.d.ts");
      assert.ok(fs.existsSync(routesDtsPath), `[${bundler}] Expected .dinou/types/routes.d.ts`);
      const routesDts = fs.readFileSync(routesDtsPath, "utf8");
      assert.ok(routesDts.includes("SECRET_DB_TOKEN"), `[${bundler}] Expected SECRET_DB_TOKEN key in routes.d.ts`);
      assert.ok(routesDts.includes("DINOU_PUBLIC_APP_LABEL"), `[${bundler}] Expected DINOU_PUBLIC_APP_LABEL key in routes.d.ts`);
      assert.ok(routesDts.includes("EXAMPLE_KEY_ONLY"), `[${bundler}] Expected EXAMPLE_KEY_ONLY key from .env.example in routes.d.ts`);
      for (const forbidden of [...ALL_PRIVATE_CANARIES, "EXAMPLE_VALUE_MUST_NEVER_LEAK", PUBLIC_LABEL_CANARY]) {
        assert.equal(
          routesDts.includes(forbidden),
          false,
          `[${bundler}] Env VALUE "${forbidden}" leaked into .dinou/types/routes.d.ts!`
        );
      }

      // C. Execute compiled .dinou/node/server.mjs in isolated child to check Pass A vs Pass B SSR, RSC, Edge sync & Anti-Bot shield
      const probePath = path.join(tmpApp, "__z6_probe.mjs");
      fs.writeFileSync(
        probePath,
        `import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TMP_APP = ${JSON.stringify(tmpApp)};
const BUNDLER = ${JSON.stringify(bundler)};
const FORBIDDEN = ${JSON.stringify(ALL_PRIVATE_CANARIES)};
const PUBLIC_VAL = ${JSON.stringify(PUBLIC_LABEL_CANARY)};
const serverPath = fs.existsSync(path.join(TMP_APP, ".dinou/node/server.mjs"))
  ? path.join(TMP_APP, ".dinou/node/server.mjs")
  : path.join(TMP_APP, ".dinou/node/server.js");
const serverMod = await import(pathToFileURL(serverPath).href);
const rscPath = path.join(TMP_APP, ".dinou/node/rsc-engine.mjs");
const rscMod = await import(pathToFileURL(rscPath).href);
const ssrMod = await import(pathToFileURL(path.join(TMP_APP, ".dinou/node/ssr-engine.mjs")).href);
const platformContext = {
  runtime: "node-bundle",
  renderHtmlStream: ssrMod.renderHtml,
  env: {
    API_PRIVATE_KEY: ${JSON.stringify(PRIVATE_API_CANARY)},
    EDGE_ONLY_SECRET: ${JSON.stringify(PRIVATE_EDGE_CANARY)},
  },
};

// 1. Direct SSR (Pass A RSC + Pass B Client SSR) with simulated Edge env binding
const ssrRes = await rscMod.handleRequest(new Request("http://localhost:3000/"), platformContext);
assert.equal(ssrRes.status, 200, "[" + BUNDLER + "] Expected 200 on GET /");
const html = await ssrRes.text();

assert.ok(
  html.includes('data-server-summary="db=true|os=true|ctx=true|edge=true"'),
  "[" + BUNDLER + "] Pass A server component must read live server + OS + Edge secrets, got: " + html.slice(0, 1200)
);
for (const attr of [
  'data-direct-secret="undefined"',
  'data-direct-api="undefined"',
  'data-direct-os="undefined"',
  'data-direct-edge="undefined"',
  'data-destructured-secret="undefined"',
  'data-destructured-api="undefined"',
  'data-bracket-secret="undefined"',
  'data-aliased-secret="undefined"',
  'data-aliased-edge="undefined"',
  'data-leaked-keys="none"',
  'data-direct-public="' + PUBLIC_VAL + '"',
  'data-destructured-public="' + PUBLIC_VAL + '"',
  'data-bracket-public="' + PUBLIC_VAL + '"',
  'data-aliased-public="' + PUBLIC_VAL + '"',
  'data-shared-badge="badge:' + PUBLIC_VAL + '"',
]) {
  assert.ok(
    html.includes(attr),
    "[" + BUNDLER + "] Pass B SSR missing expected isolation attr " + attr + " in HTML: " + html
  );
}
for (const secret of FORBIDDEN) {
  assert.equal(
    html.includes(secret),
    false,
    "[" + BUNDLER + "] Private secret " + secret + " leaked in SSR HTML!"
  );
}

// 2. RSC payload (/____rsc_page____/) must also contain ZERO private canaries
const rscRes = await rscMod.handleRequest(
  new Request("http://localhost:3000/____rsc_page____/"),
  platformContext
);
assert.equal(rscRes.status, 200);
const rscText = await rscRes.text();
assert.ok(rscText.includes("db=true|os=true|ctx=true|edge=true"));
for (const secret of FORBIDDEN) {
  assert.equal(
    rscText.includes(secret),
    false,
    "[" + BUNDLER + "] Private secret " + secret + " leaked in /____rsc_page____/ payload!"
  );
}

// 3. Anti-Bot .env probe shield via live serverMod.fetch (and legitimate /docs/env, /docs/env-vars -> 200)
const botProbes = [
  "/.env",
  "/.env.production",
  "/.ENV.PRODUCTION",
  "/%2eenv",
  "/%252eenv",
  "/.%65nv",
  "/api/.env.local",
  "/backup.env",
  "/sub%5c.env",
  "/config/.env.bak",
  "/.env%00.png",
  "/.well-known/prod.env",
  "/.env.secret",
];
for (const probeUrl of botProbes) {
  const res = await serverMod.fetch(new Request("http://localhost:3000" + probeUrl));
  assert.ok(
    res.status === 403 || res.status === 404,
    "[" + BUNDLER + "] Bot probe " + probeUrl + " must be blocked (403/404), got " + res.status
  );
  const body = await res.text();
  for (const secret of FORBIDDEN) {
    assert.equal(body.includes(secret), false, "[" + BUNDLER + "] Bot probe leaked secret on " + probeUrl);
  }
}

const wellKnownOk = await serverMod.fetch(new Request("http://localhost:3000/.well-known/health.txt"));
assert.equal(wellKnownOk.status, 200, "[" + BUNDLER + "] Legitimate /.well-known/health.txt must return 200");

for (const legitPath of ["/docs/env", "/docs/env-vars"]) {
  const res = await serverMod.fetch(new Request("http://localhost:3000" + legitPath));
  assert.equal(
    res.status,
    200,
    "[" + BUNDLER + "] Legitimate route " + legitPath + " must return 200, got " + res.status
  );
}
console.log("Z6_PROBE_OK_" + BUNDLER);
`,
        "utf8"
      );

      const probeRes = spawnSync(process.execPath, [probePath], {
        cwd: tmpApp,
        encoding: "utf8",
        env: {
          ...process.env,
          NODE_ENV: "production",
          DINOU_DEV: "",
          NODE_OPTIONS: "",
          RUNTIME_OS_SECRET: PRIVATE_OS_CANARY,
        },
        timeout: 60_000,
      });
      assert.equal(
        probeRes.status,
        0,
        `[${bundler}] Z6 runtime probe failed:\nSTDOUT:\n${probeRes.stdout}\nSTDERR:\n${probeRes.stderr}`
      );
      assert.ok(probeRes.stdout.includes(`Z6_PROBE_OK_${bundler}`));
    } finally {
      removeDirSafe(tmpApp);
    }
  }
});

test("2. [#Z6] .env* strict precedence, test-mode .env.local skip, live reload key deletion & collectDeclaredEnvKeys safety", async () => {
  const envMod = await import(pathToFileURL(path.join(DINOU_ROOT, "core/env.js")).href);
  const { loadEnvFiles, readEnvFilesMap, collectDeclaredEnvKeys } = envMod;

  const tmpDir = createFixtureDir("tmp-z6-dotenv-");
  const touchedEnvKeys = [
    "Z6_OS_OVERRIDE",
    "Z6_LAYER_PREC",
    "Z6_LOCAL_ONLY",
    "Z6_EPHEMERAL_KEY",
    "DINOU_PUBLIC_Z6_LIVE",
  ];
  const savedEnv = {};
  for (const k of touchedEnvKeys) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }

  try {
    process.env.Z6_OS_OVERRIDE = "from_real_os";

    fs.writeFileSync(
      path.join(tmpDir, ".env"),
      `Z6_OS_OVERRIDE=from_base\nZ6_LAYER_PREC=from_base\nZ6_EPHEMERAL_KEY=ephemeral_v1\nDINOU_PUBLIC_Z6_LIVE=pub_base\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, ".env.development"),
      `Z6_LAYER_PREC=from_dev\nDINOU_PUBLIC_Z6_LIVE=pub_dev\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, ".env.local"),
      `Z6_LAYER_PREC=from_local\nZ6_LOCAL_ONLY=local_secret\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, ".env.development.local"),
      `Z6_LAYER_PREC=from_dev_local\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, ".env.test"),
      `Z6_LAYER_PREC=from_test\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, ".env.example"),
      `Z6_EXAMPLE_ONLY=secret_example_val\nBAD-IDENT-KEY=ignored\nNODE_ENV=ignored\nTZ=ignored\n`
    );

    // A. Precedence in development: OS > .env.development.local > .env.local > .env.development > .env
    const devLoad = loadEnvFiles(tmpDir, { mode: "development", reload: true });
    assert.equal(process.env.Z6_OS_OVERRIDE, "from_real_os", "Real OS env must win over .env*");
    assert.equal(process.env.Z6_LAYER_PREC, "from_dev_local", ".env.development.local must win");
    assert.equal(process.env.Z6_LOCAL_ONLY, "local_secret", ".env.local must load in development");
    assert.equal(process.env.Z6_EPHEMERAL_KEY, "ephemeral_v1");
    assert.equal(process.env.DINOU_PUBLIC_Z6_LIVE, "pub_dev");
    assert.deepEqual(devLoad.loadedFiles, [
      ".env.development.local",
      ".env.local",
      ".env.development",
      ".env",
    ]);

    // B. Precedence in test mode: .env.local MUST be skipped!
    const testMap = readEnvFilesMap(tmpDir, { mode: "test" });
    assert.equal(testMap.loadedFiles.includes(".env.local"), false, ".env.local must be skipped in test mode");
    assert.equal(testMap.values.Z6_LAYER_PREC, "from_test");
    assert.equal(testMap.values.Z6_LOCAL_ONLY, undefined);

    // C. Live reload: delete Z6_EPHEMERAL_KEY & change DINOU_PUBLIC_Z6_LIVE without clobbering real OS env!
    fs.writeFileSync(
      path.join(tmpDir, ".env"),
      `Z6_OS_OVERRIDE=still_ignored\nZ6_LAYER_PREC=from_base\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, ".env.development"),
      `Z6_LAYER_PREC=from_dev\nDINOU_PUBLIC_Z6_LIVE=pub_dev_v2\n`
    );
    const reloadRes = loadEnvFiles(tmpDir, { mode: "development", reload: true });
    assert.equal(reloadRes.changed, true);
    assert.equal(reloadRes.publicEnvChanged, true);
    assert.equal(process.env.Z6_EPHEMERAL_KEY, undefined, "Deleted key must be removed on reload");
    assert.equal(process.env.DINOU_PUBLIC_Z6_LIVE, "pub_dev_v2");
    assert.equal(process.env.Z6_OS_OVERRIDE, "from_real_os", "Real OS env must NEVER be clobbered on reload");

    // D. collectDeclaredEnvKeys: valid TS identifiers only, no values, no NODE_ENV/TZ/BAD-IDENT-KEY
    const keys = collectDeclaredEnvKeys(tmpDir);
    assert.ok(keys.includes("Z6_EXAMPLE_ONLY"));
    assert.ok(keys.includes("DINOU_PUBLIC_Z6_LIVE"));
    assert.equal(keys.includes("BAD-IDENT-KEY"), false);
    assert.equal(keys.includes("NODE_ENV"), false);
    assert.equal(keys.includes("TZ"), false);
    assert.equal(keys.some((k) => k.includes("secret_example_val")), false);
  } finally {
    for (const k of touchedEnvKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    removeDirSafe(tmpDir);
  }
});

test("3. [#Z6] isBotEnvProbePath() blocks encoded, nested, backslash, backup & null-byte .env probes with zero false positives", async () => {
  const { isBotEnvProbePath } = await import(
    pathToFileURL(path.join(DINOU_ROOT, "core/runtime-env.js")).href
  );

  const maliciousPaths = [
    "/.env",
    "/.env.local",
    "/.ENV.PRODUCTION",
    "/%2eenv",
    "/%252eenv",
    "/.%65nv",
    "/api/.env.local",
    "/backup.env",
    "/sub\\.env",
    "/sub%5c.env",
    "/config/.env.bak",
    "/.env%00.png",
    "/.env.production.local",
    "/a/b/.env/secret",
  ];
  for (const p of maliciousPaths) {
    assert.equal(isBotEnvProbePath(p), true, `Expected isBotEnvProbePath(${JSON.stringify(p)}) to be true`);
  }

  const legitimatePaths = [
    "/docs/env",
    "/docs/env-vars",
    "/t-z-env",
    "/t-z-env/docs/env",
    "/t-z-env/docs/env-vars",
    "/env",
    "/environment/config",
    "/api/envoy",
  ];
  for (const p of legitimatePaths) {
    assert.equal(isBotEnvProbePath(p), false, `False positive on legitimate route ${JSON.stringify(p)}`);
  }
});
