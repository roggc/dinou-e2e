# Changelog — Dinou `10.0.11`

All notable core fixes included in Dinou `10.0.11` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [10.0.11] - 2026-12-02

### Fixed

- **Fixed stale `<DinouCacheSlot>` persistence race when `refreshSlot()` overlaps with an in-flight background slot SWR pass (`dinou/core/cache-slot.js`, `dinou/core/cache-revalidate.js`, `dinou/core/handler.js`)**:
  - Previously, on routes hosting both a long-TTL `<DinouCacheSlot>` and a short-TTL `<DinouCacheSlot>` (e.g., `revalidate: 3600` alongside a 1s-TTL nested slot), two bugs compounded whenever a manual `refreshSlot()` overlapped with an already-running background slot SWR pass (especially noticeable on slower async storage backends such as Deno KV SQLite):
    1. **Stale in-flight pass coalescing**: After `getSlotJSX()` persisted the newly refreshed `slots/<id>/slot.json` (`generatedAt = T_slot`), its host sync called `revalidatePage(path, { onlyRefreshSlots: true })` / `revalidateLayout(path, { onlyRefreshSlots: true })` using the same `inflightPageRevalidations` / `inflightLayoutRevalidations` key (`<path>:slots:force`) as the earlier background SWR pass — causing the post-refresh sync to coalesce onto the stale in-flight pass instead of running a fresh splice with the new slot payload.
    2. **Post-render `pageSlotsGeneratedAt` watermark masking**: When that earlier stale pass finished rendering HTML and writing to storage, it stamped `currentMeta.pageSlotsGeneratedAt = commitGenTime` *after* async HTML/KV I/O (`commitGenTime = T_slot + 1 > T_slot`). On subsequent page reloads, `inspectSlotsFreshness()` evaluated `T_slot > pageSlotsGeneratedAt` as `false` and permanently served the stale spliced HTML until the next manual invalidation.
  - Added an explicit `forceNewPass: true` option to `revalidatePage()` and `revalidateLayout()` in `dinou/core/cache-revalidate.js` that bypasses `inflightPageRevalidations` / `inflightLayoutRevalidations` deduplication (while still serializing safely through `enqueueRevalidation` and preserving concurrent anti-stampede deduplication for normal calls), and passed `forceNewPass: true` from:
    - `getSlotJSX()` in `dinou/core/cache-slot.js` right after persisting `slots/<id>/slot.json`,
    - `revalidateTag()` in `dinou/core/cache-revalidate.js` when revalidating layouts/pages after invalidating slot artifacts, and
    - synchronous `hasNewer` slot-splice calls in `dinou/core/handler.js` so incoming requests observing a newer `slot.json` never coalesce onto an older passive SWR pass.
  - Captured monotonic pre-commit slot watermarks (`slotSnapshotGenTime` in `revalidatePage()` and `layoutSlotSnapshotGenTime` in `revalidateLayout()`) immediately after all slot reads/splicing finish and *before* `renderHtmlStream` and async storage writes, persisting them to `pageSlotsGeneratedAt` and `layoutSlotsGeneratedAt` (and reading `layoutSlotsGeneratedAt || generatedAt` in `inspectSlotsFreshness()` layout checks in `dinou/core/handler.js`), so any concurrent `slot.json` written during HTML/KV I/O always has `slotMeta.generatedAt > pageSlotsGeneratedAt` / `layoutSlotsGeneratedAt`.
  - Verified via `tests/unit/dev-config-and-slot-swr-race.test.mjs` (`5/5` PASS), `tests/unit/cache-3d-revalidation-matrix.test.mjs` (`6/6` PASS — Checks `#79–#84` including anti-stampede deduplication, `refreshSlot`, 1s TTL, and Redis/DenoKV/CloudflareKV adapters), and Playwright Deno production E2E (`Axis Y 3-Level Nested <DinouCacheSlot>` Check `#51` & `Axis Y Shared` Check `#52`, `--repeat-each=2` across Chromium, Firefox, and WebKit: `12/12` PASS).
