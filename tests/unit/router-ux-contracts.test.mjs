// tests/unit/router-ux-contracts.test.mjs
// Series Z — Phase 2 — Stage 2 (Check #Z7): Advanced Client Router UX contracts
// Verifies strict TypeScript contracts for `{ scroll?: boolean }` on `<Link>` & `useRouter()`,
// plus Esbuild/Rollup (`client.jsx`) <-> Webpack (`client-webpack.jsx`) parity for:
// 1. Monotonic `activeNavSeq` + per-navigation `AbortController` cancellation
// 2. History-entry-keyed bounded `scrollCache` & `{ scroll: false }` opt-out
// 3. MutationObserver-backed async `<Suspense>` `#hash` scrolling (>1s)
// 4. Mid-SPA offline / 5xx non-RSC error surfacing & clean recovery

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const REPO_ROOT = process.cwd();
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js"))
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");
const TSC_BIN = path.join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");

test("1. [#Z7] Client router UX parity across client.jsx, client-webpack.jsx, link.jsx & slot.js", () => {
  const linkSrc = fs.readFileSync(path.join(DINOU_ROOT, "core", "link.jsx"), "utf8");
  assert.match(
    linkSrc,
    /\bscroll\s*=\s*true\b/,
    "Expected core/link.jsx to accept scroll = true prop"
  );
  assert.match(
    linkSrc,
    /scroll\s*===\s*false\s*\?\s*\{\s*fresh\s*,\s*scroll:\s*false\s*\}\s*:\s*\{\s*fresh\s*\}/,
    "Expected core/link.jsx to forward { fresh, scroll: false } when scroll={false} while preserving { fresh } default shape"
  );

  for (const rel of ["core/client.jsx", "core/client-webpack.jsx"]) {
    const src = fs.readFileSync(path.join(DINOU_ROOT, rel), "utf8");
    assert.ok(
      src.includes("activeNavSeq") && src.includes("activeNavController"),
      `Expected ${rel} to implement monotonic activeNavSeq and per-navigation AbortController cancellation`
    );
    assert.ok(
      src.includes("activeNavCacheEntries"),
      `Expected ${rel} to synchronously evict aborted in-flight cache entries in beginClientNavigation`
    );
    assert.match(
      src,
      /getLayoutPayload\(lKey,\s*prefetchSearchPart,\s*0,\s*true(?:\s*,\s*cleanUrlPath)?\)/,
      `Expected ${rel} __DINOU_PREFETCH__ to isolate layout prefetches with isPrefetch=true`
    );
    assert.ok(
      src.includes("__dinouScrollKey"),
      `Expected ${rel} to key scrollCache per history entry via __dinouScrollKey`
    );
    assert.ok(
      src.includes("options.scroll === false") || src.includes("options.scroll !== false"),
      `Expected ${rel} to honor { scroll: false } opt-out`
    );
    assert.ok(
      src.includes("MutationObserver"),
      `Expected ${rel} to use MutationObserver for async <Suspense> #hash scrolling`
    );
    assert.ok(
      src.includes("isDinouNavError"),
      `Expected ${rel} to surface recoverable mid-SPA network/5xx errors instead of hanging forever`
    );
  }

  const handlerSrc = fs.readFileSync(path.join(DINOU_ROOT, "core", "handler.js"), "utf8");
  assert.match(
    handlerSrc,
    /bridge\.status\(500\);\s*bridge\.setHeader\("Content-Type",\s*"text\/x-component"\);\s*bridge\.setHeader\("x-dinou-has-error",\s*"true"\);/,
    "Expected core/handler.js RSC 500 error catch path to set Content-Type: text/x-component and x-dinou-has-error: true"
  );

  const slotSrc = fs.readFileSync(path.join(DINOU_ROOT, "core", "slot.js"), "utf8");
  assert.ok(
    slotSrc.includes("isDinouNavError"),
    "Expected core/slot.js to render clean recoverable error UI for mid-SPA offline/5xx navigation errors"
  );
});

test("2. [#Z7] Strict TypeScript definitions accept scroll={false} on <Link> and { scroll: false } on router.push/replace", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dinou-z7-types-"));
  try {
    const dinouIndexDts = path.join(DINOU_ROOT, "index.d.ts").replace(/\\/g, "/");
    const testTsx = path.join(tmpDir, "check-scroll-types.tsx");
    fs.writeFileSync(
      testTsx,
      `import React from "react";
import { Link, useRouter } from ${JSON.stringify(dinouIndexDts.replace(/\.d\.ts$/, ""))};

export function Z7TypeCheck() {
  const router = useRouter();
  router.push("/t-z-router-ux/tall-a?tab=2", { scroll: false });
  router.push("/t-z-router-ux/tall-a?tab=3", { fresh: true, scroll: false });
  router.replace("/t-z-router-ux/tall-a?tab=4", { scroll: false });
  router.replace("/t-z-router-ux/tall-a?tab=5", { scroll: true });
  return (
    <>
      <Link href="/t-z-router-ux/tall-a?tab=2" scroll={false}>No Scroll</Link>
      <Link href="/t-z-router-ux/tall-a?tab=3" fresh scroll={true}>Scroll</Link>
    </>
  );
}
`,
      "utf8"
    );
    fs.writeFileSync(
      path.join(tmpDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            strict: true,
            noEmit: true,
            jsx: "react-jsx",
            module: "ESNext",
            moduleResolution: "Bundler",
            skipLibCheck: true,
            target: "ES2022",
            typeRoots: [path.join(REPO_ROOT, "node_modules", "@types")],
          },
          include: ["check-scroll-types.tsx"],
        },
        null,
        2
      )
    );

    const res = spawnSync(process.execPath, [TSC_BIN, "-p", path.join(tmpDir, "tsconfig.json")], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30_000,
    });
    assert.equal(
      res.status,
      0,
      `Expected strict tsc --noEmit to accept scroll?: boolean on <Link> and useRouter():\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
    );
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
});
