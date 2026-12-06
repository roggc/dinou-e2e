# Changelog — Dinou `10.0.13`

All notable core fixes included in Dinou `10.0.13` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [10.0.13] - 2026-12-06

### Fixed

- **Fixed Esbuild dev HMR silently dropping Client Component updates when multiple files change in the same batch or while a rebuild is in flight (`dinou/esbuild/dev.js`, `dinou/node/dev.js`)**:
  - Previously, when multiple files changed within the same `chokidar` debounce batch (e.g., editing a `"use server"` module and a `"use client"` consumer together, or saving multiple client files simultaneously), `doRebuildBatch()` in `dinou/node/dev.js` invoked `clientBundlerHandle.notifyFileChanged(absFilePath)` concurrently inside its per-file loop without awaiting or batching.
  - Because `"use server"` modules skip `@swc/core` compilation in `transformToDisk()` (`dinou/esbuild/helpers-esbuild/swc-disk-cache.js`), their `notifyFileChanged()` call entered `currentCtx.rebuild()` immediately while the `"use client"` file was still transforming to `.dinou/swc/`. When the client file finished writing its updated `.dinou/swc/` mirror and called `currentCtx.rebuild()` while Rebuild #1 was still running, esbuild's `context.rebuild()` coalesced the second call onto the already in-flight build and returned Rebuild #1's stale output — permanently leaving `globalThis.__DINOU_MEM_FILES__` stuck on the previous client bundle while `ssr-engine.mjs` (reading `src/` directly) served the updated SSR HTML, causing a hydration mismatch that wiped the newly added client UI from the DOM until another edit occurred. Additionally, concurrent `changedIds.clear()` calls in `esm-hmr-plugin.js` could erase newly arriving file IDs from an incoming edit.
  - Updated `startEsbuildDev()` in `dinou/esbuild/dev.js` to:
    - Introduce a serialized context mutex (`withContextLock`) and batched rebuild queue (`drainRebuildQueue` + `notifyFilesChanged(filePaths)`), with `notifyFileChanged(filePath)` delegating to `notifyFilesChanged([filePath])`.
    - Coalesce synchronous same-tick notifications via a microtask yield, run `transformToDisk()` in parallel for *all* modified `.js`/`.jsx`/`.ts`/`.tsx` files in the batch *before* invoking `currentCtx.rebuild()`, populate `changedIds` strictly for that batch right before the rebuild, and automatically chain a follow-up pass for any files arriving while a rebuild is in flight — ensuring every caller's promise resolves only after a fresh rebuild that includes its transformed `.dinou/swc/` mirror completes.
    - Serialize `ensureActiveRoute()`, `restart()`, and `close()` through the same `withContextLock` so context disposal and on-demand rebuilds never race with an in-flight rebuild.
  - Updated `doRebuildBatch()` in `dinou/node/dev.js` to collect all client-relevant paths across `changesMap` and dispatch a single batched `clientBundlerHandle.notifyFilesChanged(clientFilesToNotify)` call (falling back to `notifyFileChanged()` for bundlers without batch support), and to skip redundant incremental notifications immediately before `clientBundlerHandle.restart()` on Esbuild/Rollup (`!isWebpackBuild`).
  - Verified via regression unit test `tests/unit/esbuild-dev-concurrent-rebuild.test.mjs` (staggered concurrent `notifyFileChanged`, single-pass batched `notifyFilesChanged`, and rapid consecutive same-file edits: `0` dropped updates), `tests/unit/live-hmr-tri-bundler.test.mjs` (`3/3` PASS across Esbuild, Rollup & Webpack), and Playwright browser E2E `tests/e2e/live-hmr.spec.ts` (`3/3` PASS across Esbuild, Rollup & Webpack).
