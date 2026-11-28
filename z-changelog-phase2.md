# Changelog — Dinou `10.0.8` (Series Z — Phase 2: Env Isolation, Advanced Client Router UX, Storage Fault Tolerance, Production Ops / CLI Lifecycle & React Compiler Parity)

All notable core fixes uncovered and resolved during Series Z Phase 2 (`z-phase2-tests.md`, Checks `#Z6–#Z10`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [10.0.8] - Unreleased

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
