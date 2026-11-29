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
