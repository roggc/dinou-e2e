# Changelog — Dinou `10.1.0`

All notable features, HTTP caching enhancements, and configuration additions included in Dinou `10.1.0` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [10.1.0] - 2026-12-08

### Added

- **Precomputed weak `ETag` headers and conditional `If-None-Match` → `304 Not Modified` responses for cached SSG/ISR HTML documents with zero per-request hashing (`dinou/core/static-assets.js`, `dinou/core/storage-adapter.js`, `dinou/core/handler.js`, `dinou/core/cache-revalidate.js`, `dinou/core/generate-static.js`)**:
  - Added `computeHtmlEtag(input)` in `dinou/core/static-assets.js`, producing a deterministic, zero-dependency, Web-Standards RFC 9110 weak entity tag (`W/"<byteLenHex>-<hash16Hex>"`) via a dual-lane 64-bit byte hash with Murmur3 `fmix32` finalization. Produces identical ETags across Node.js, Bun, Deno, and Cloudflare Workers without requiring `node:crypto`, and uses weak semantics (`W/"..."`) so transparent `gzip` / `brotli` compression middleware and proxies remain 100% RFC 9110 compliant.
  - Exported `DINOU_ETAG = Symbol.for("dinou.storageEtag")` in `dinou/core/storage-adapter.js` alongside `DINOU_RAW_BUFFER`, propagating and memoizing precomputed `metadata.etag` values across `FileSystemStorage` and `MemoryStorage` with atomic replacement/eviction on `set()` and `delete()`.
  - Persisted `etag` inside `metadata.json` across every static/ISR HTML persistence path so request-time delivery is strictly `O(1)` (zero per-request hashing) across local disk and distributed/Edge storage adapters (`FileSystemStorage`, `MemoryStorage`, `CloudflareKVStorage`, `DenoKVStorage`, `RedisStorage`):
    - Build-time SSG and on-demand ISG writes in `dinou/core/handler.js` (also emitting `ETag` and `Cache-Control: no-cache` on the very first cold ISG response).
    - Lazy HTML re-composition after `revalidateLayout()` in `dinou/core/handler.js` (replacing any stale `etag` from the prior layout so clients never receive a stale `304`).
    - Background Edge ISR regeneration in `dinou/core/handler.js`.
    - On-demand `revalidatePage()` / `revalidatePath()` / `revalidateTag()` in `dinou/core/cache-revalidate.js` (finalizing inline-RSC HTML and computing its new `etag` *before* committing `metadata.json`, preserving causal commit order).
    - Stripped `etag` explicitly whenever a route is PPR or falls back to dynamic layout composition (`dinou/core/generate-static.js`, `dinou/core/cache-revalidate.js`).
  - Added `WebResponseBridge.prototype.removeHeader(name)`, `getOrComputeCachedHtmlEtag()`, and `applyHtmlEtagAndConditionalResponse()` in `dinou/core/handler.js`:
    - Evaluates `If-None-Match` via the existing RFC 9110 §13.1.2 `isIfNoneMatchFresh()` helper on both `GET` and `HEAD`, returning a `0`-byte `304 Not Modified` (without `Content-Length`, preserving `ETag`, `Cache-Control`, and `Vary`).
    - Preserves `10.0.14`/`10.0.15`'s pre-encoded `DINOU_RAW_BUFFER` + exact `Content-Length` fast-path on `200 OK` cache hits.
    - Enforces strict automatic opt-outs: `ETag` and `304` are never applied in development mode, during build-time SSG, on PPR or dynamic SSR routes, on non-`200` statuses (e.g. `404`, `410`, `418`, `500`), when response cookies (`Set-Cookie`) are set, when any per-request CSP `nonce` is active (across all 4 `resolveCspNonce()` sources: `rootContext.cspNonce`, `Content-Security-Policy`, `Content-Security-Policy-Report-Only`, and incoming `x-nonce`), or when a route/plugin sets `Cache-Control` containing `no-store`.
- **`htmlEtag?: boolean` configuration option in `DinouConfig` (`dinou/index.d.ts`, `dinou/core/handler.js`)**:
  - Defaults to `true`. Setting `htmlEtag: false` in `dinou.config.*` cleanly disables HTML `ETag` emission and `304` short-circuiting and restores legacy `Cache-Control: no-store, no-cache, must-revalidate` headers on cached SSG/ISR HTML responses.

### Changed

- **Default `Cache-Control` header on eligible public cached SSG/ISR HTML responses (`dinou/core/handler.js`)**:
  - When a cached SSG/ISR HTML response is eligible for `ETag` and no explicit `Cache-Control` header was set by a route or plugin, Dinou now emits `Cache-Control: no-cache` instead of `Cache-Control: no-store, no-cache, must-revalidate`.
  - Under RFC 9111, `no-cache` keeps instant revalidation freshness after `revalidatePage()` / `revalidateLayout()` / `revalidateTag()` / `revalidatePath()`, enables `0`-byte `304 Not Modified` conditional reloads (`F5` / CDN origin revalidation), and restores browser `bfcache` eligibility on public static/ISR pages.
  - Custom `Cache-Control` headers set by plugins/routes (e.g. `public, max-age=60, stale-while-revalidate=300`) continue to be preserved untouched while also receiving the precomputed `ETag` (unless the custom header includes `no-store`). All non-eligible routes (dynamic SSR, PPR, CSP nonce, `Set-Cookie`, non-`200`, dev mode, or `htmlEtag: false`) keep `Cache-Control: no-store, no-cache, must-revalidate`.

### Fixed

- **Stale client router `pageCache` / `layoutCache` on cross-route Dev HMR `rsc-update` (`dinou/esbuild/react-refresh/esm-hmr/client.js`, `dinou/rollup/react-refresh/esm-hmr/client.js`, `dinou/core/client-webpack.jsx`)**:
  - In `dinou dev` (Esbuild, Rollup, and Webpack), editing a Server Component on a previously visited or hover-prefetched route while viewing another route no longer leaves stale Flight payloads cached in `pageCache`: all three HMR clients now invoke `window.__DINOU_INVALIDATE_CLIENT_CACHE__({ allPages: true, allLayouts: refreshLayout })` right before `window.__DINOU_ROUTER_REFRESH__({ layout: refreshLayout })`, ensuring subsequent `<Link>` navigations immediately fetch the newly compiled Server Component without requiring a hard reload (`F5`) while preserving active layout client state on page edits.
  - Broadened dev HMR `refreshLayout` path detection across all three bundlers to also match `layout_functions.{ts,tsx,js,jsx}` and parallel slot files under `@slot/*` directories (`/[\\/]@[^\\/]+[\\/]/i`), so both live and cross-layout-branch edits invalidate `layoutCache` and update without a full reload.
