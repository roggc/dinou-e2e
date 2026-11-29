# Changelog — Dinou `10.0.8` (Series Z — Phase 2: Env Isolation, Advanced Client Router UX, Storage Fault Tolerance, Production Ops / CLI Lifecycle & React Compiler Parity)

All notable core fixes uncovered and resolved during Series Z Phase 2 (`z-phase2-tests.md`, Checks `#Z6–#Z10`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [10.0.8] - Unreleased

### Verified (No Core Regression Found)

#### React Compiler Deep Interoperability Across Esbuild, Rollup & Webpack (`Stage 5 / Check #Z10`)
- Verified across **Esbuild, Rollup, and Webpack** (`tests/unit/react-compiler-parity.test.mjs`, `scripts/verify-react-compiler-ci.mjs`, and Playwright E2E `/t-z-react-compiler` across Chromium, Firefox & WebKit — 9/9 PASS):
  - Default production builds (`reactCompiler !== false`) actively emit `react/compiler-runtime` (`react.memo_cache_sentinel`) and keep `<MemoizedLeaf>` strictly at `renders === 1` across repeated parent state updates without manual `React.memo`/`useMemo`/`useCallback`.
  - `"use no memo"` selectively disables memoization per component (`renders === 4`), and `reactCompiler: false` cleanly disables compiler transforms across all 3 bundlers.
  - Full zero-`#418` interoperability with React 19 `useActionState`, `useOptimistic`, `useTransition`, `"use server"` actions (zero server canary leak into `.dinou/dist3`), `useSearchParams()`, and `<DinouCacheSlot>` + `router.refreshSlot()`.

### Added / Hardened

#### Production Operations, Graceful Shutdown, Streaming Compression & CLI Lifecycle (`Stage 4 / Check #Z9`)
- **Added graceful `SIGINT`/`SIGTERM` shutdown & active connection draining across Node, Bun & Deno (`dinou/node/build.js`, `dinou/adapters/node.js`, `dinou/bun/build.js`, `dinou/adapters/bun.js`, `dinou/deno/build.js`, `dinou/adapters/deno.js`)**:
  - Wired idempotent `gracefulShutdown(signal)` on `SIGTERM`/`SIGINT` inside Node's `startServer()` (enabled with `exitOnShutdown: true` for standalone `.dinou/node/server.mjs` and `adapters/node.js`): rejects new requests on existing sockets with `503` + `Connection: close`, calls `server.close()` + `server.closeIdleConnections()` immediately (and re-triggers `closeIdleConnections()` when in-flight streams finish), drains active streaming SSR/PPR and POST/Server Function requests to `200 OK`, and enforces a bounded force-exit timeout via `DINOU_SHUTDOWN_TIMEOUT_MS` (default `10000` ms) with `server.closeAllConnections()`.
  - Replaced synchronous `process.exit(0)` on `SIGTERM`/`SIGINT` in Bun (`dinou/bun/build.js`, `dinou/adapters/bun.js`) with explicit `Bun.serve()` ownership in main mode + graceful `await server.stop(false)` draining and bounded `DINOU_SHUTDOWN_TIMEOUT_MS` force-stop (`server.stop(true)`).
  - Captured the `Deno.serve(...)` handle in `dinou/deno/build.js` and `dinou/adapters/deno.js` and registered platform-safe `Deno.addSignalListener("SIGINT" | "SIGTERM")` calling `await server.shutdown()` with bounded `DINOU_SHUTDOWN_TIMEOUT_MS`.
- **Fixed streaming SSR & Pure PPR compatibility with `gzip` / `brotli` compression middlewares (`dinou/core/http-adapter.js`)**:
  - Preserved middleware-set `Content-Encoding` (`gzip` / `br`) without clobbering it with Dinou's default `"identity"`, avoided copying uncompressed `Content-Length` onto compressed responses, and merged `Vary` header tokens (preserving `Vary: Accept-Encoding`).
  - Replaced `nodeStream.pipe(res)` in `sendWebResponseToNode()` with a backpressure-aware `ReadableStream` reader loop that invokes `res.flush()` after every streamed chunk, ensuring Express `compression()` and `zlib` middlewares flush the initial `<Suspense>` and Pure PPR static shells immediately without buffering until dynamic holes resolve.
- **Added automatic `404.html` pre-rendering for static exports (`dinou/core/generate-static.js`, `dinou/core/static-assets.js`, `dinou/core/export-static.js`)**:
  - Pre-rendered root `src/not_found.{tsx,jsx,ts,js}` to `.dinou/dist2/404.html` during SSG and allowlisted root `404.html` in `shouldExportDist2File()` / `export-static.js` (injecting `window.__DINOU_STATIC_EXPORT__=true` without overwriting a user-provided `public/404.html`).

#### Remote Storage Outage, Timeout & Fault-Tolerance Resilience (`Stage 3 / Check #Z8`)
- **Added bounded per-operation I/O timeouts across all remote storage adapters (`dinou/core/storage-adapter.js`, `dinou/server.d.ts`)**:
  - Added `timeoutMs` option (`default: 5000`, overrideable via `DINOU_STORAGE_TIMEOUT_MS`, `0` to disable), `withStorageTimeout()` (with `clearTimeout` cleanup in `finally`, late-rejection suppression `.catch(() => {})`, and `err.code = "DINOU_STORAGE_TIMEOUT"`), and request-scoped timeout short-circuiting (`runWithRequestScopedTimeout` via `requestStorage` `_dinouTimedOutStorages` in `storage-adapter.js`, `handler.js`, `request-context.js`) to `RedisStorage`, `CloudflareKVStorage`, and `DenoKVStorage`, eliminating cascading multi-timeout amplification (`N × timeoutMs`) per request during remote storage stalls while probing fresh on the very next request after recovery.
  - Exported `CloudflareKVStorageOptions` and `DenoKVStorageOptions` and added `timeoutMs?: number` to `RedisStorageOptions` in `dinou/server.d.ts`.
- **Prevented `_deletedKeys`, `_mutationEpoch`, and `InvertedTagIndex` state poisoning on failed writes/deletes (`dinou/core/storage-adapter.js`)**:
  - Moved `_unmarkDeleted(key)`, `_markDeleted(key)`, and tag-index mutations strictly AFTER the underlying I/O succeeds across `FileSystemStorage`, `CloudflareKVStorage`, `RedisStorage`, and `DenoKVStorage`, so failed `set()` / `delete()` calls during an outage never leave stale tombstones or corrupted inverted tag indices behind on recovery.
  - Guarded `FileSystemStorage.keys()` directory traversal against `EACCES`/`EPERM` read failures.
- **Hardened SSR, RSC, PPR, `<DinouCacheSlot>`, SWR & `revalidateTag()` against remote storage outages (`dinou/core/handler.js`, `dinou/core/ppr-runtime.js`, `dinou/core/cache-slot.js`, `dinou/core/cache-revalidate.js`)**:
  - Wrapped previously unguarded `storage.get()`, `storage.isKeyDeleted()`, `storage.getTagInvalidatedAtAsync()`, `storage.markTagInvalidatedAsync()`, `storage.keys()`, `storage.findTargetsByTag()`, `storage.listKeysWithMetadata()`, `storage.delete()`, and `env.ASSETS` hydration `storage.set()` calls across SSR (`handler.js`), PPR (`ppr-runtime.js`), slot rendering/freshness (`cache-slot.js`), and tag/page revalidation (`cache-revalidate.js`) so hard outages (`ECONNREFUSED`) and hung sockets degrade cleanly to live `200` SSR/RSC/Slot rendering without `500`s, unhandled promise rejections, or leaked SWR locks (`regenerating`, `inFlightGenerations`, `inflightPageRevalidations`).

#### Advanced Client Router UX — Navigation Cancellation, History-Accurate Scroll, `{ scroll: false }`, Async `#hash` & Offline/5xx Recovery (`Stage 2 / Check #Z7`)
- **Added monotonic `activeNavSeq` + per-navigation `AbortController` race cancellation (`dinou/core/client.jsx`, `dinou/core/client-webpack.jsx`)**:
  - Wired `beginClientNavigation()` into `navigate()`, `onPopState()`, and `refresh()` and plumbed the active navigation `AbortSignal` through `abortAwareFetch()` into `getPagePayload()` and `getLayoutPayload()`.
  - When a faster click supersedes an in-flight slow route (including slow `x-rsc-redirect` responses), the superseded HTTP request is aborted cleanly over the wire, its unread response body is cancelled, its pending `pageCache`/`layoutCache` entry is evicted (preventing dead-promise cache poisoning on revisit), and stale `x-rsc-redirect` headers are ignored (`!isSuperseded()`).
- **Added `{ scroll: false }` opt-out & history-entry-accurate bounded scroll restoration (`dinou/core/link.jsx`, `dinou/core/client.jsx`, `dinou/core/client-webpack.jsx`, `dinou/index.d.ts`)**:
  - Added `scroll = true` prop to `<Link>` (forwarding `{ fresh, scroll }` to `router.push()` without leaking `scroll` to `<a>`) and `scroll?: boolean` to `NavigationOptions`, `LinkProps`, and `ScopedLinkProps` in `dinou/index.d.ts`.
  - Keyed bounded `scrollCache` (`MAX_CLIENT_SCROLL_CACHE_ENTRIES = 100`) per history entry via `window.history.state.__dinouScrollKey` (persisting scroll on passive `scroll`, forward navigation, and outgoing `popstate`), preserving distinct scroll positions across `Back`, `Forward`, and duplicate visits to the same URL in one history stack, while honoring `{ scroll: false }` without jumping to top.
- **Replaced 1s `#hash` polling cap with `MutationObserver`-backed `scheduleHashScroll()` (`dinou/core/client.jsx`, `dinou/core/client-webpack.jsx`)**:
  - Observes `document.body` mutations for up to `10s` (disconnecting immediately on target match, next navigation, or manual user `wheel`/`touchstart`) so `#anchor` elements streamed inside slow `<Suspense>` boundaries (`>1s`) scroll into view immediately upon commit while same-page `#hash` links still skip RSC refetches.
- **Fixed mid-SPA offline & proxy `5xx` outage hangs with clean recoverable error UI (`dinou/core/client.jsx`, `dinou/core/client-webpack.jsx`, `dinou/core/slot.js`)**:
  - Distinguished genuine mid-SPA network aborts and non-RSC `5xx` gateway errors (`502`/`503`/`504`) from document-unload / superseded navigation aborts: failed entries are evicted from `pageCache`/`layoutCache` and surfaced as recoverable `isDinouNavError` errors (preventing `useNavigationLoading()` from hanging forever and avoiding recursive `POST /____rsc_payload_error____` loops while offline).
  - Rendered a clean recoverable fallback (`[data-dinou-nav-error="true"]` + `[data-dinou-nav-retry="true"]`) inside `SlotErrorBoundary` (keeping shared layouts mounted) and `ErrorBoundary`, with full recovery via Retry or re-clicking the route link once connectivity returns.

### Fixed / Hardened

#### Environment Variable & Secret Isolation Across All 3 Bundlers (`Stage 1 / Check #Z6`)
- **Hardened Anti-Bot `.env` probe detection against null-byte, path-parameter, backup-tilde, whitespace, and malformed multi-layer percent-encoding bypasses (`dinou/core/runtime-env.js`)**:
  - Added `isSensitiveEnvFileName()` covering `.env`, `.env.*`, `.env~`, `*.env`, and `*.env~` while stripping null-byte (`\0`) and `;` path-parameter suffixes.
  - Updated `safeDecodePathnameCandidates()` to decode up to 3 layers and fall back to partial ASCII `%XX` decoding when a probe mixes valid percent-encoded `.env` bytes with invalid UTF-8 sequences (e.g. `/.env%00%FF`), ensuring `isBotEnvProbePath()` blocks `/.env%00.png`, `/.env;foo=1`, `/.env~`, `/sub%5c.env`, and `/%252eenv` (`404 Not Found`) with zero false positives on legitimate routes (`/docs/env`, `/docs/env-vars`, `/.well-known/*`, `/.nojekyll`, `/.envrc`).
- **Prevented accidental `public/*.env` (e.g. `public/backup.env`, `public/.well-known/prod.env`, or uppercase `.ENV` on Linux) leakage into `.dinou/dist3/`, static exports, and static asset HTTP delivery across all 3 bundlers (`dinou/core/copy-static-dirs.js`, `dinou/core/static-assets.js`, `dinou/webpack/webpack.config.js`)**:
  - Updated `shouldCopyStaticEntry()`, `isInternalDinouAssetPath()`, and `shouldExportDist3Entry()` to exclude all `isSensitiveEnvFileName()` files (not only leading-dot `.env*` files), added a case-insensitive `isSensitiveEnvFileName()` `filter` + expanded `globOptions.ignore` to Webpack's `CopyWebpackPlugin`, and rejected `isBotEnvProbePath(pathname)` directly inside `normalizePublicRequestPath()` so static file handlers (`node/build.js`, `node/dev.js`, `bun/build.js`, `deno/build.js`, Cloudflare) can never serve `backup.env` or `.well-known/prod.env` ahead of `handleRequest()`.

#### Streaming PPR & WebKit Mid-Flight Navigation Abort Hardening (`Check #72` Follow-Up)
- **Eliminated pre-`main.js` click-during-streaming-PPR race & Webpack chunk-abort spurious `POST /____rsc_payload_error____` fetches (`dinou/core/handler.js`, `dinou/core/ppr-runtime.js`, `dinou/core/client.jsx`, `dinou/core/client-webpack.jsx`, `dinou/core/slot.js`)**:
  - Injected a tiny idempotent inline unload/pre-hydration click guard (`window.__DINOU_UNLOAD_GUARD__`) directly into the existing bootstrap `<script>` in `handler.js` and `ppr-runtime.js` `shellPrelude` (zero extra DOM nodes, bfcache `pageshow`-aware, ignoring same-page `#hash` links) so native `<a href>` clicks occurring before `main.js` loads immediately set `window.__DINOU_STATIC_EXPORT_UNLOADING__ = true` and prevent late `hydrateRoot()` calls on an already-unloading document.
  - Extended `isNavigationAbortError()` (`client.jsx`, `client-webpack.jsx`) and `isSlotNavigationAbortError()` (`slot.js`) to recognize aborted dynamic chunk/module loads (`ChunkLoadError`, `Loading (CSS) chunk ... failed`, `Importing a module script failed`, `error loading dynamically imported module`, `Failed to fetch dynamically imported module`) and guarded `SlotErrorBoundary` (`componentDidCatch` + `render`) and `SlotErrorRenderer` so mid-navigation chunk aborts never trigger spurious `POST /____rsc_payload_error____` requests or flash error UI.
  - Updated the pre-hydration click listener in `client.jsx`/`client-webpack.jsx` to invoke `markDocumentUnloading()` (immediately aborting `activeClientFetchControllers`), wrapped `getErrorRSCPayload()` and `fetchSlotRSC()` responses with `wrapAbortSafeResponse()`, and guarded `consumeInlineRscResponse()`'s truncated-stream `setTimeout` close against `isStaticExportUnloading()`.
