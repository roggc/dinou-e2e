# Changelog — Dinou `10.0.12`

All notable core fixes included in Dinou `10.0.12` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [10.0.12] - 2026-12-05

### Fixed

- **Fixed silent initial hydration hang when a cached SSG/ISG or `export-static` RSC response drops mid-body (`dinou/core/client.jsx`, `dinou/core/client-webpack.jsx`)**:
  - Previously, during initial hydration of cached static pages (`window.__DINOU_USE_STATIC__ === true` or `export-static`), `fetchWithInitialHydrationRetry()` only wrapped the initial `fetch()` header handshake across 3 short retries (`[60, 180, 450]` ms, ~690 ms total). Once HTTP `200` headers arrived, the response body stream was read outside the retry loop inside `wrapAbortSafeResponse()` (or `bufferStaticExportResponse()` in `export-static`). If a transient network interruption, mobile connection blip, or reverse-proxy keep-alive reset aborted the stream mid-body (e.g., `Error in input stream` / `Load failed`), `wrapAbortSafeResponse()` matched `isNavigationAbortError(err)` and returned a permanently pending `new Promise(() => {})` — leaving `hydrateRoot` suspended indefinitely (`body[data-hydrated="true"]` never set) until the user manually reloaded the page.
  - Updated `fetchWithInitialHydrationRetry(fetchOnce, isInitialHydration, shouldBufferStaticBody)` in both `dinou/core/client.jsx` and `dinou/core/client-webpack.jsx` to:
    - Read `res.arrayBuffer()` *inside* the retry loop strictly for pre-rendered static initial-hydration payloads (`isInitialHydration && !version && (staticExport || window.__DINOU_USE_STATIC__)`), so both header failures and mid-body stream drops retry automatically and reconstruct an in-memory `Response` preserving status, statusText, and all Dinou cache headers (`X-Dinou-Cache-Mode`, `X-Dinou-Revalidate`, `X-Dinou-Has-Error`, `Content-Type`, etc., while stripping stale `content-encoding` / `content-length`).
    - Short-circuit without buffering or retrying on `x-rsc-redirect` headers, null-body statuses (`204`, `205`, `304`), non-RSC `5xx` responses, `export-static` HTML/error fallbacks, and whenever the document begins unloading (`isStaticExportUnloading()`).
    - Keep dynamic SSR (`revalidate = 0` / implicit dynamic bailout), PPR streaming (`window.__DINOU_USE_STATIC__ === false`), and soft client navigations (`<Link>` / `router.push()`) 100% streaming and untouched.
    - Make `bufferStaticExportResponse(res)` idempotent (`if (res && res.__dinouBuffered) return res;`) to prevent double-buffering while preserving full compatibility with `export-static` verification contracts.
    - Widen `INITIAL_HYDRATION_RETRY_DELAYS` from `[60, 180, 450]` to `[60, 180, 450, 1000, 2000]` (~3.7 s across 5 attempts, still cancelling immediately on page unload).
  - Verified via behavioral + parity unit tests in `tests/unit/dev-config-and-slot-swr-race.test.mjs` (`7/7` PASS), `scripts/verify-public-static-assets-ci.mjs` (PASSED), `scripts/verify-api-reference-fixes-1-ci.mjs` (`6/6` PASSED), `tests/unit/router-ux-contracts.test.mjs` + `tests/unit/api-reference-navigation.test.mjs` (`14/14` PASS), and full GitHub Actions multi-OS / multi-runtime / multi-bundler / multi-browser E2E matrix (all green).
