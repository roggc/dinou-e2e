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
