# Changelog — Dinou `10.0.10`

All notable core fixes included in Dinou `10.0.10` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [10.0.10] - Unreleased

### Fixed

- **Fixed stale `"use server"` proxy cache poisoning in Esbuild Dev HMR (`dinou/esbuild/plugins-esbuild/server-functions-plugin.js`)**:
  - Previously, when `build.onEnd()` detected a modified `"use server"` file (`cached.mtimeMs !== stat.mtimeMs`), it re-parsed the updated exports for the manifest but wrote `proxyCode: cached?.proxyCode || ""` back into `sfCache` paired with the new `mtimeMs`. On POSIX systems (Linux/macOS), where `onLoad`'s `args.path` and `onEnd`'s normalized `filePath` share the exact same `sfCache` key, a subsequent `onLoad` could hit the cache and serve stale proxy code missing newly added or renamed Server Function exports until the file was edited again.
  - Extracted a shared `buildProxyCode(relativePath, exports)` helper so `build.onEnd()` always regenerates fresh proxy code alongside `exportsSet` whenever a `"use server"` module changes on disk.
  - Normalized all `sfCache` keys via `normalizeNormPath()` for cross-OS parity (Linux, macOS, and Windows) and validated cache hits against both `mtimeMs` and `size` to guard against same-tick file modifications.
  - Verified via TDD regression test (`tests/unit/server-functions-advanced.test.mjs` — Test 3, plus full 3/3 PASS), `scripts/verify-sf-fixes-ci.mjs` (PASS), and live browser Esbuild HMR (`tests/e2e/live-hmr.spec.ts`, 2/2 PASS).
