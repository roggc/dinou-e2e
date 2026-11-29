# Changelog — Dinou `10.0.9` (Series Z — Phase 3: Multi-User Concurrency Isolation, Clean-Room Packaging, Ecosystem CSS/Deps Interop, Cross-OS Compiled Binaries & HTTP/DX Polish)

All notable core fixes uncovered and resolved during Series Z Phase 3 (`z-phase3-tests.md`, Checks `#Z11–#Z15`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [10.0.9] - Unreleased

### Fixed / Hardened

#### Multi-User Concurrency & `AsyncLocalStorage` Isolation (`Stage 1 / Check #Z11`)
- **Eliminated cross-request stale global context leakage and `globalThis` context retention when `AsyncLocalStorage` is active (`dinou/core/request-context.js`)**:
  - Previously, `setCurrentContext()` unconditionally stored every incoming request's private `context` (including `req.cookies`, `req.headers` / `Authorization`, and `WebResponseBridge`) onto `globalThis[Symbol.for("dinou.request.context.current")]`, and `getContext()` fell back to `getCurrentContext()` whenever `requestStorage.getStore()` returned `undefined`. Any code invoking `getContext()` outside `requestStorage.run()` (such as a `configureServer` middleware, background job, or detached async callback) could receive the previous authenticated user's private session cookies and `Authorization` headers, while also retaining the last request's context indefinitely in memory.
  - Tracked `hasRealAsyncLocalStorage` in `dinou/core/request-context.js` so that whenever real `AsyncLocalStorage` is available (Node.js, Bun, Deno, Cloudflare Workers with `nodejs_compat`), `setCurrentContext()` is a no-op, `getCurrentContext()` returns `undefined`, and `getContext()` reads strictly from `requestStorage.getStore()` (falling back to a clean empty server context outside request scopes).
  - Verified under 3 bursts of 80 truly concurrent HTTP requests (`tests/unit/concurrency-isolation.test.mjs`, 240 overlapping multi-user requests + 12 mid-storm `revalidateTag()` calls across Dynamic SSR, Pure PPR staggered `<Suspense>` holes, `<DinouCacheSlot>` + dynamic sibling, RSC Flight endpoints, Server Functions, and unauthenticated `configureServer` detached calls) with zero cross-user token leakage, pure on-disk PPR static shells, zero deadlocks, and zero regressions across plugin/security/SF/storage suites.
