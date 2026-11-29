# Changelog — Dinou `10.0.9` (Series Z — Phase 3: Multi-User Concurrency Isolation, Clean-Room Packaging, Ecosystem CSS/Deps Interop, Cross-OS Compiled Binaries & HTTP/DX Polish)

All notable core fixes uncovered and resolved during Series Z Phase 3 (`z-phase3-tests.md`, Checks `#Z11–#Z15`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [10.0.9] - Unreleased

### Verified (No Core Regression Found)

#### Clean-Room Tarball Packaging & Distribution Audit (`Stage 2 / Check #Z12`)
- Verified via `tests/unit/clean-room-package.test.mjs` (3/3 PASS) with zero core regressions found:
  - Live `npm pack` tarball (and `./dinou.tgz` when present) contains 100% of declared `main`, `types`, `bin`, `exports` subpaths (`.`, `./env`, `./server`, `./config`, `./adapters/node`, `./adapters/bun`, `./adapters/deno`, `./adapters/cloudflare`, `./adapters/netlify`), and `dinou/package.json#imports` vendored targets, with Unix LF shebang on `dinou/cli.js` and zero junk files (`.git`, `.dinou`, `.env*`, `test-results`, `node_modules`).
  - Static bare-import audit across `dinou/` confirmed zero undeclared host-repo dependencies.
  - Zero-hoisting clean-room workspace in `os.tmpdir()` (strictly outside `dinou-e2e`, with zero `typescript`, `@playwright/test`, `wrangler`, `@types/react`, or host app deps) cleanly resolved every `"exports"` subpath, ran `dinou typegen` and `dinou build:node:esbuild` through `.bin/dinou`, booted `dinou start:node:esbuild`, and served `200 OK` SSR HTML (`/` with `<Link>` and hashed CSS Modules, dynamic `/items/42`) and `POST /____server_function____`.

### Fixed / Hardened

#### HTTP Protocol Completeness, React 19 `<head>` Hoisting Parity & Dev DX Edge Cases (`Stage 5 / Check #Z15`)
- **Added deterministic RFC 9110 weak `ETag` & conditional `If-None-Match` (`304 Not Modified`) revalidation for static assets (`dinou/core/static-assets.js`, `dinou/node/build.js`, `dinou/bun/build.js`, `dinou/deno/build.js`)**:
  - Added `computeStaticEtag(stat)` (`W/"<sizeHex>-<mtimeHex>"`, zero file-content hashing overhead) and `isIfNoneMatchFresh(ifNoneMatchHeader, etag)` (RFC 9110 Section 13.1.2 weak comparison supporting `*`, single entity-tags with zero intermediate allocations on exact matches, weak/strong equivalence, and comma-separated tag lists) to `dinou/core/static-assets.js`.
  - Wired `If-None-Match` -> `304 Not Modified` (empty body with matching `etag` and `cache-control` headers, evaluated before `Range` per RFC 9110 Section 13.2.2) and attached `etag` on `206` and `200`/`HEAD` static responses across Node (`dinou/node/build.js`), Bun (`dinou/bun/build.js`), and Deno (`dinou/deno/build.js`) production servers, while preserving `public, max-age=31536000, immutable` on hashed bundles and `public, max-age=0, must-revalidate` on mutable `public/` assets.
- **Verified `HEAD`, `port-selector.js`, Dev Config Survival & Cross-Browser React 19 `<head>` Hoisting (Zero Regressions)**:
  - Verified via `tests/unit/http-protocol-and-dx.test.mjs` (3/3 PASS): live `ETag` + `304 Not Modified` (single & comma-separated lists, mismatch -> `200`), zero-body `HEAD` on static assets and SSR HTML pages, immutable chunk `Cache-Control` + `ETag`/`304`, Node/Bun/Deno template parity, `port-selector.js` dual-port `[P, P+1]` collision detection & non-TTY CI fail-fast, and live `dev:esbuild` survival + hot recovery on broken `dinou.config.mjs` syntax errors.
  - Verified React 19 `<head>` hoisting (`<title>` and `<meta name="description">`) across SSR, soft SPA navigation (`A -> B -> error.tsx -> Back`), zero duplicate tags, and intact `<script type="importmap">` in Chromium, Firefox, and WebKit (`src/t-z-head-hoist/*`, `e2e/example.spec.ts` `Check #Z15`, 3/3 PASS).
  - Verified zero regressions across `tests/unit/optimizations-hot-path.test.mjs` (8/8 PASS) and `scripts/verify-public-static-assets-ci.mjs` (7/7 sections PASS).

#### Cross-OS Compiled Binaries, Embedded VFS Integrity & Deno KV Large-Payload Seeding (`Stage 4 / Check #Z14`)
- **Fixed nested `/src/` lookup disambiguation in embedded VFS (`dinou/core/vfs.js`)**:
  - Updated `lookupVfs()` to resolve paths under `getRuntimeSrcRootNorm()` relative to the exact runtime `src/` root before falling back to generic `/src` / `lastIndexOf("/src")` matching. Previously, when a compiled binary ran from a working directory whose own path contained `/src/`, a nonexistent nested path like `<cwd>/src/missing/src/page.tsx` could falsely match root `src/page.tsx`.
- **Prevented Deno KV 800 KiB `atomic()` transaction limit crashes on large pages & slots (`dinou/deno/seed-kv.js`, `dinou/core/storage-adapter.js`)**:
  - Updated `setKvCache()` in `dinou/deno/seed-kv.js` and `DenoKVStorage.set()` in `dinou/core/storage-adapter.js` to stage chunked writes (`> 12` chunks, `KV_ATOMIC_CHUNK_BATCH = 12`, safely under Deno KV's official 819,200-byte atomic transaction cap even for multi-byte UTF-8 payloads) in bounded `atomic()` batches before committing the manifest pointer `["dinou_cache", key]`, and batched trailing old-chunk deletions (`KV_ATOMIC_DELETE_BATCH = 500`).
  - Verified via `tests/unit/compiled-vfs-and-deno-kv.test.mjs` (3/3 PASS): cross-OS VFS lookups, strict 800 KiB mock harness + live `deno --unstable-kv` 950 KB HTML / 900 KB slot / Unicode `café/東京` round-trip, and live Windows `.exe` compiled binaries (**Node**, **Bun**, and **Deno**) running from isolated directories with zero `src/`, `node_modules/`, `dinou/`, `public/`, `.dinou/dist1`, or `.dinou/dist2` (SSR, nested layouts, Pure PPR, `<DinouCacheSlot>`, `/____rsc_slot____`, static assets, and `POST /____server_function____`).

#### PostCSS Ecosystem & Third-Party `"use client"` `node_modules` Interop Across Esbuild, Rollup & Webpack (`Stage 3 / Check #Z13`)
- **Expanded third-party `"use client"` package discovery & lockfile-agnostic caching (`dinou/core/scan-dependency-components.js`)**:
  - Extended supported module extensions from `/\.[jt]sx?$/` to `/\.[cm]?[jt]sx?$/` (excluding `.d.[cm]?ts`), enabling discovery of modern `.mjs` and `.cjs` client component libraries (e.g. scoped ESM packages like `@scope/ui` and legacy CommonJS widgets).
  - Added bounded, directory-confined wildcard `exports` expansion (`addWildcardExportCandidates()`, supporting patterns such as `"./*": "./components/*.js"` and `"./*": { "import": "./esm/*.mjs" }` up to depth 3 / 500 files per pattern).
  - Replaced `package-lock.json`-only cache signatures with `computeDepsCacheSignature()` (`v2`), tracking `package.json` plus `package-lock.json`, `pnpm-lock.yaml`, `yarn.lock`, `bun.lock`, and `bun.lockb` across both sync and async scanners.
- **Added CommonJS export extraction for third-party `"use client"` modules (`dinou/core/parse-exports.js`)**:
  - Extended `parseExports()` with `extractCommonJsExports()` (`module.exports = ...`, `module.exports = { ... }`, `exports.Foo = ...`, `module.exports.Foo = ...`, and `Object.defineProperty(exports, "Foo", ...)`) so CommonJS `.cjs`/`.js` `"use client"` packages register their exports cleanly in `react-client-manifest.json` and Pass A client proxies.
- **Wired third-party `"use client"` discovery into Esbuild, Rollup & all 5 Dual-Engine RSC passes (`dinou/esbuild/helpers-esbuild/get-esbuild-entries.js`, `dinou/rollup/rollup-plugins/rollup-plugin-react-client-manifest.js`, `dinou/node/bundle-dual-engine.js`, `dinou/node/dev.js`, `dinou/bun/build.js`, `dinou/deno/build.js`, `dinou/cloudflare/build.js`)**:
  - Wired `scanProjectDependenciesForClientComponentsAsync()` into Esbuild's `getEsbuildEntries()` and Rollup's `reactClientManifestPlugin` (and removed the `node_modules` exclusion in Rollup's `generateBundle` where `clientModules.has(normPath)` already guards registered client modules, plus `.mjs`/`.cjs` chunk name stripping).
  - Expanded Pass A `clientReferencesPlugin` `onLoad` filter from `/\.[jt]sx?$/` to `/\.[cm]?[jt]sx?$/` across Node AOT, Node Dev, Bun, Deno, and Cloudflare Workers so `.mjs`/`.cjs` `"use client"` modules are properly transformed into React client references on the RSC pass.
  - Verified full PostCSS ecosystem parity (Tailwind v4 `@source` + `@import` hoisting, nested `@import` chains with relative `url("./icon.svg?v=1#iefix")` and `tsconfig` alias `url("@/assets/bg.svg")` asset rewriting, CSS Modules) and third-party `"use client"` bundling across Esbuild, Rollup, Webpack, and `-u` unvendorized mode (`tests/unit/postcss-and-third-party-deps.test.mjs` 3/3 PASS + `verify-styles-css-ci.mjs`, `verify-assets-ci.mjs`, `verify-aliases-ci.mjs`).

#### Multi-User Concurrency & `AsyncLocalStorage` Isolation (`Stage 1 / Check #Z11`)
- **Eliminated cross-request stale global context leakage and `globalThis` context retention when `AsyncLocalStorage` is active (`dinou/core/request-context.js`)**:
  - Previously, `setCurrentContext()` unconditionally stored every incoming request's private `context` (including `req.cookies`, `req.headers` / `Authorization`, and `WebResponseBridge`) onto `globalThis[Symbol.for("dinou.request.context.current")]`, and `getContext()` fell back to `getCurrentContext()` whenever `requestStorage.getStore()` returned `undefined`. Any code invoking `getContext()` outside `requestStorage.run()` (such as a `configureServer` middleware, background job, or detached async callback) could receive the previous authenticated user's private session cookies and `Authorization` headers, while also retaining the last request's context indefinitely in memory.
  - Tracked `hasRealAsyncLocalStorage` in `dinou/core/request-context.js` so that whenever real `AsyncLocalStorage` is available (Node.js, Bun, Deno, Cloudflare Workers with `nodejs_compat`), `setCurrentContext()` is a no-op, `getCurrentContext()` returns `undefined`, and `getContext()` reads strictly from `requestStorage.getStore()` (falling back to a clean empty server context outside request scopes).
  - Verified under 3 bursts of 80 truly concurrent HTTP requests (`tests/unit/concurrency-isolation.test.mjs`, 240 overlapping multi-user requests + 12 mid-storm `revalidateTag()` calls across Dynamic SSR, Pure PPR staggered `<Suspense>` holes, `<DinouCacheSlot>` + dynamic sibling, RSC Flight endpoints, Server Functions, and unauthenticated `configureServer` detached calls) with zero cross-user token leakage, pure on-disk PPR static shells, zero deadlocks, and zero regressions across plugin/security/SF/storage suites.
