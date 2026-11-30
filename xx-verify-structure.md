# `scripts/verify.mjs` — Complete 100-Check Verification Architecture (`#1–#100`)

This document is the authoritative structural map of the **100 end-to-end verification checks** in [`scripts/verify.mjs`](file:///c:/Users/roggc/Downloads/dinou-benchmark%20(1)/scripts/verify.mjs), comparing **Dinou (`10.0.10-rc`)** and **Next.js (`16.4.6`, `cacheComponents: true`)** in production mode (`build` + `start` + Playwright Chromium + targeted subprocess contract harnesses).

- **Implemented & Verified (`#1–#100`):** Baseline Core + Complete 3D Caching Cube + Series Y Phases 1–8 + Selective Series Z Tandas Z-A, Z-B & Z-C (**100 / 100 checks complete**).
- **Companion Documents:**
  - Next.js `16.4.6` failure root-cause log: [`xx-reasons-nextjs-fails.md`](file:///c:/Users/roggc/Downloads/dinou-benchmark%20(1)/xx-reasons-nextjs-fails.md)
  - Dinou `10.0.10` release-candidate core changelog: [`xx-changelog-10.0.10.md`](file:///c:/Users/roggc/Downloads/dinou-benchmark%20(1)/xx-changelog-10.0.10.md)

---

## Summary by Block

| Block | Checks | Count | Status | Scope Split | Focus |
|---|---|---:|---|---|---|
| **1. Core Baseline** | `#1–#13` | 13 | Implemented | 13 `1:1 Parity` | Fundamental SSG, ISR, 404 guards, Dynamic SSR streaming, PPR shell/hole streaming, and basic Server Function mutation |
| **2. 3D Caching Cube — Foundation** | `#14–#35` | 22 | Implemented | 22 `1:1 Parity` | Hierarchical Segmentation (HS), `<DinouCacheSlot>` / `'use cache'`, Per-Segment PPR, pairwise & triple interactions, client `pageCache`, `router.refresh()`, `error.tsx`, 1s clock TTLs, stampede, LWW races, unmounted slots, shadow guard, cascades |
| **3. 3D Caching Cube — Deep Axes & Combinations** | `#36–#62` | 27 | Implemented | 27 `1:1 Parity` | Lazy HTML re-composition & zero-hydration-error F5, asymmetric `S→D→S→D` chains, implicit dynamic bailout, 3-level nested slots, shared cross-route slots, error preservation, PPR stampede & hole errors, all pairwise & 3D triple-asymmetric matrices, on-demand `[id]` ISG |
| **4. Series Y — Operational, Edge & Protocol Hardening (Phases 1–8)** | `#63–#90` | 28 | Implemented | 24 `1:1 Parity`, 4 `Dinou-Core` | Distributed storage (CF KV, Redis, Deno KV), parallel `@slots`, `no_layout`/`reset_layout`, route groups & `[[...slug]]`, Server Functions inside Cube, plugin/proxy context, query transitions, staggered PPR aborts, classic Node unbundled runtime, `export-static`, perimeter guards, `useId()`, error cube, compiled Node/Bun/Deno binaries, exhaustive `revalidatePath`/`revalidateTag`/`revalidateLayout`/`revalidatePage`/`refreshSlot`/TTL/surface matrices, mid-ISR `404`/`410`/`302`, React 19 `<head>` hoisting & CSS Modules, client router coherence, Unicode/encoded params, RFC 9110 `HEAD` & headers, CF Workers concurrent races & `React.cache()` |
| **5. Series Z — Selective Production Hardening** | `#91–#100` | 10 | Implemented | 9 `1:1 Parity`, 1 `Dinou-Core` | HTTP security (CSRF, prod error redaction, Open Redirect, traversal, `Range`), React 19 Server Functions (no-JS, `useOptimistic`, binary `File`, rich types, concurrent cookies), multi-user `AsyncLocalStorage` concurrency, env/secret isolation, advanced client router UX (race abort, scroll, `scroll={false}`, async `#hash`, offline/503), React Compiler interop, memory/LRU soak, remote storage fault tolerance, graceful `SIGTERM` + streaming `gzip`/`br`, and `ETag`/`304` + `OPTIONS` + `error.tsx` `<title>` |
| **Total** | **`#1–#100`** | **100** | **100 / 100 Done** | **95 `1:1 Parity` / 5 `Dinou-Core`** | End-to-end production correctness, 3D caching, security, concurrency & runtime resilience |

### Running Checks via CLI

```powershell
# Run full suite on both frameworks (includes build):
node scripts/verify.mjs

# Run a targeted range without rebuilding:
node scripts/verify.mjs --skip-build --checks=85-90

# Run specific checks on Dinou only:
node scripts/verify.mjs --only=dinou --skip-build --checks=23,31,87
```

> **Scope Legend:**
> - **`1:1 Parity`**: Both Dinou and Next.js implement identical routes/behaviors and are asserted against the exact same contract.
> - **`Dinou-Core`**: Tests a built-in Dinou runtime capability that has no built-in equivalent in Next.js core (built-in distributed KV/Redis storage adapters `#63`/`#68`/`#98`, 3D Cube static export `#74`, or standalone Node/Bun/Deno compiled executables `#78`).

---

## Block 1: Core Baseline (`#1–#13`)

| # | Check ID | Scope | Routes / Subsystems | What It Verifies |
|---:|---|---|---|---|
| 1 | `ssg: / responds 200` | `1:1 Parity` | `/` | Root SSG page responds HTTP `200`. |
| 2 | `ssg: / 50 items listing` | `1:1 Parity` | `/` | Root SSG HTML renders all 50 seeded items deterministically. |
| 3 | `ssg: stable HTML across requests` | `1:1 Parity` | `/` | Repeated fetches return byte-stable prerendered HTML (no per-request re-render). |
| 4 | `isr: /items/1 responds 200` | `1:1 Parity` | `/items/1` | Dynamic parameterized ISR route responds HTTP `200`. |
| 5 | `isr: cached and stable HTML` | `1:1 Parity` | `/items/1` | Repeated fetches return cached HTML within the ISR TTL window. |
| 6 | `isr: prerendered route /items/42` | `1:1 Parity` | `/items/42` | Build-time prerendered parameterized route serves cached HTML directly. |
| 7 | `404: nonexistent & validateParams/allowISG routes` | `1:1 Parity` | `/does-not-exist`, invalid `/items/*` | Missing routes and rejected param guards return HTTP `404`. |
| 8 | `dashboard: responds 200` | `1:1 Parity` | `/dashboard` | Dynamic SSR route responds HTTP `200`. |
| 9 | `dashboard: is dynamic (two requests differ)` | `1:1 Parity` | `/dashboard` | Consecutive requests execute dynamically and emit distinct timestamps/tokens. |
| 10 | `dashboard: streams 3 holes after fallback` | `1:1 Parity` | `/dashboard` | Streaming SSR emits Suspense fallbacks first and resolves all 3 async holes in stream. |
| 11 | `ppr: static shell in first chunk` | `1:1 Parity` | `/ppr` | Pure PPR sends the prerendered static shell in the first HTTP chunk before holes resolve. |
| 12 | `ppr: hole arrives later (streaming)` | `1:1 Parity` | `/ppr` | Dynamic `<Suspense>` hole streams into the initial static shell after an intentional server delay. |
| 13 | `mutation: Server Function visible in browser` | `1:1 Parity` | `/rigorous/hs` | Baseline `"use server"` mutation executes from browser and updates rendered state. |

---

## Block 2: 3D Caching Cube — Foundation (`#14–#35`)

| # | Check ID | Scope | Routes / Subsystems | What It Verifies |
|---:|---|---|---|---|
| 14 | `rigorous-hs: sibling soft nav preserves layout client state & mountId` | `1:1 Parity` | `/rigorous/hs`, `/rigorous/hs/sibling-a` | Soft navigation between sibling routes keeps L1 layout mounted (preserves client counter & `mountId`). |
| 15 | `rigorous-hs: nested L2 layout, @badge slot, dynamic [deptId], locked [code] & escape hatches` | `1:1 Parity` | `/rigorous/hs/nested`, `reset-branch`, `no-layout-page` | Nested L2 layout, parallel `@badge` slot, dynamic `[deptId]`, locked `[code]`, `reset_layout`, and `no_layout` escape hatches. |
| 16 | `rigorous-hs: surgical revalidatePage vs revalidateLayout & lazy HTML re-composition` | `1:1 Parity` | `/rigorous/hs`, `/rigorous/hs/sibling-b` | `revalidatePage()` leaves L1 untouched; `revalidateLayout()` updates L1 and lazily re-composes child HTML. |
| 17 | `rigorous-cache-slot: dynamic bypass, surgical slot refresh, shared tag, nested slots & server action prop` | `1:1 Parity` | `/rigorous/cache-slot` | Cached slot inside dynamic host, surgical `refreshSlot()`, shared tag invalidation, nested slots, and Server Action prop binding. |
| 18 | `rigorous-ppr: static shell, collapsed static Suspense, concurrent holes, inherited/opt-out & XSS guard` | `1:1 Parity` | `/rigorous/ppr`, `inherited`, `opt-out` | Static PPR shell, collapsed static Suspense, parallel holes, inherited PPR & opt-out, and `</script>` XSS escaping in hole injection. |
| 19 | `rigorous-ppr-cache-slot: shell slots vs dynamic hole slots & nested hole slot isolation` | `1:1 Parity` | `/rigorous/ppr-cache-slot` | CacheSlots inside static PPR shell vs inside dynamic PPR holes remain independently cacheable and refreshable. |
| 20 | `rigorous-hs-cache-slot: cross-axis shared tag, round-trip A->B->A slot persistence & LWW race` | `1:1 Parity` | `/rigorous/hs-cache-slot` | Cross-axis shared tag between layout and slot, `A→B→A` soft-nav slot persistence, and last-write-wins slot refresh. |
| 21 | `rigorous-hs-ppr: L1 PPR layout + @sidebar hole + PPR pages + surgical revalidateLayout/Page` | `1:1 Parity` | `/rigorous/hs-ppr` | L1 PPR layout with `@sidebar` dynamic hole plus PPR child pages under surgical `revalidateLayout`/`revalidatePage`. |
| 22 | `rigorous-triple: 3D matrix surgical isolation (HS + Cache-Slot + PPR + 1s clock TTL)` | `1:1 Parity` | `/rigorous/triple` | Full 3D combination (Hierarchical Segmentation + CacheSlot + PPR + 1s TTL) maintaining strict axis isolation. |
| 23 | `rigorous-hs: client pageCache deduplication vs <Link fresh> bypass` | `1:1 Parity` | `/rigorous/hs`, `/rigorous/hs/sibling-a` | Client router deduplicates static revisit requests (`0` RSC fetches) while `<Link fresh>` forces a server round-trip. |
| 24 | `rigorous-hs: router.refresh() page-only vs router.refresh({ layout: true }) & ?buildId/?v guard` | `1:1 Parity` | `/rigorous/hs/refresh-lab` | Page-only `router.refresh()` preserves layout vs `{ layout: true }` refreshes layout; user query params `?buildId`/`?v` preserved safely. |
| 25 | `rigorous-hs: page error.tsx containment inside outlet & soft-nav recovery` | `1:1 Parity` | `/rigorous/hs/error-isolation/*` | Page error contained inside layout outlet (preserving L1 state) and recovers cleanly on soft-nav back to healthy sibling. |
| 26 | `rigorous-hs-ttl: clock-based 1s Layout TTL vs 1s Page TTL surgical expiration` | `1:1 Parity` | `/rigorous/hs/ttl-layout`, `/rigorous/hs/ttl-page` | Clock-driven 1s layout TTL expires layout without stale page desync; 1s page TTL expires page while keeping long-TTL layout frozen. |
| 27 | `rigorous-cache-slot-advanced: wildcard refreshSlot('*', { fresh: true }) & static-host 1s slot TTL` | `1:1 Parity` | `/rigorous/cache-slot`, `static-host` | Wildcard `refreshSlot("*", { fresh: true })` refreshes all mounted slots; 1s TTL slot inside 3600s static host expires independently. |
| 28 | `rigorous-cache-slot-stampede: 6 concurrent cold-miss requests coalesce into 1 slot execution` | `1:1 Parity` | `/rigorous/cache-slot` | Single-flight deduplication coalesces 6 concurrent cold slot misses into a single server execution. |
| 29 | `rigorous-hs-cache-slot-lww: out-of-order concurrency race (250ms slow vs 10ms fast slot refresh)` | `1:1 Parity` | `/rigorous/hs-cache-slot` | Slow in-flight `refreshSlot` (250ms) cannot overwrite a newer fast `refreshSlot` (10ms) completing earlier. |
| 30 | `rigorous-hs-ppr-ttl & triple-shell-slot: 1s PPR clock TTLs + surgical static-shell slot revalidateTag` | `1:1 Parity` | `/rigorous/hs-ppr/ttl-ppr`, `/rigorous/triple` | 1s PPR layout/page shell TTLs expire surgically; `revalidateTag` refreshes static-shell CacheSlot without clobbering unrelated segments. |
| 31 | `rigorous-hs-cache-slot-unmounted: refreshSlot for static Page B while unmounted on Page A + soft-nav back` | `1:1 Parity` | `/rigorous/hs-cache-slot/page-b` | Calling `refreshSlot` for an unmounted slot on static Page B while visiting Page A preserves `slotOverrideCache` and requires `0` page RSC fetches on revisit. |
| 32 | `rigorous-hs-cache-slot-shadow-guard: slotOverrideCache yields to newer server children on router.refresh()` | `1:1 Parity` | `/rigorous/hs-cache-slot` | `slotOverrideCache` never shadows fresher server-rendered children delivered by `router.refresh()`. |
| 33 | `rigorous-cache-slot-tagonly: tag-only slot (no id prop) live refreshSlot & revalidateTag` | `1:1 Parity` | `/rigorous/cache-slot` | Tag-only `<DinouCacheSlot tags={[...]}>` (without explicit `id`) supports live `refreshSlot` and server `revalidateTag`. |
| 34 | `rigorous-triple-cascade: ancestor L1 revalidateLayout cascades through L2 to nested PPR & static children` | `1:1 Parity` | `/rigorous/triple/nested/*` | Invalidating ancestor L1 cascades through L2 to nested PPR and static descendant routes cleanly. |
| 35 | `rigorous-hs-concurrent-reval: simultaneous revalidateLayout + revalidatePage serialization & F5 hydration` | `1:1 Parity` | `/rigorous/hs`, `/rigorous/hs/sibling-b` | Concurrent `revalidateLayout` + `revalidatePage` serialize cleanly with zero corruption or React `#418` errors on hard F5 reload. |

---

## Block 3: 3D Caching Cube — Deep Axes & Combinations (`#36–#62`)

| # | Check ID | Scope | Routes / Subsystems | What It Verifies |
|---:|---|---|---|---|
| 36 | `rigorous-hs-lazy-html-hydration` | `1:1 Parity` | `/rigorous/hs/*` | `revalidateLayout` lazy `index.html` re-composition produces zero hydration errors on co-located and deep child pages on hard nav. |
| 37 | `rigorous-hs-asymmetric` | `1:1 Parity` | `/rigorous/hs/dyn-layout-static-page` | Dynamic layout (`revalidate = 0`) hosting a static page (`3600s`) keeps page cached while layout runs per request. |
| 38 | `rigorous-cache-slot-bidirectional` | `1:1 Parity` | `/rigorous/cache-slot` | Outer slot invalidation preserves cached Inner slot; dynamic-host 1s slot TTL expires independently. |
| 39 | `rigorous-ppr-deep` | `1:1 Parity` | `/rigorous/ppr`, `ttl-shell` | `noDynamic()` collapsed Suspense stays frozen in shell while cookie/query/widget dynamic holes stream live; 1s shell TTL works. |
| 40 | `rigorous-ppr-mixed-segments` | `1:1 Parity` | `/rigorous/ppr/mixed/*` | Per-segment PPR chains (`false→true→false` and `false→true→true`) with surgical L1 revalidation. |
| 41 | `rigorous-ppr-cache-slot-deep` | `1:1 Parity` | `/rigorous/ppr-cache-slot` | Shell slots, static-Suspense slots, 1s shell & hole TTLs, live `refreshSlot` inside PPR hole, and clean F5 hydration. |
| 42 | `rigorous-hs-cache-slot-deep` | `1:1 Parity` | `/rigorous/hs-cache-slot/nested` | `@sidebar`, L1 nested, and L2 layout/page slots refresh live while preserving L1/L2 client state and F5 parity. |
| 43 | `rigorous-hs-ppr-deep` | `1:1 Parity` | `/rigorous/hs-ppr`, `nested` | Soft-nav across PPR A → B → static opt-out → nested L2 PPR with L1/`@sidebar` dynamic holes and zero hydration errors. |
| 44 | `rigorous-triple-live-slots` | `1:1 Parity` | `/rigorous/triple` | Live `refreshSlot` across L1 shell, page shell, and dynamic hole alongside real L1 cookie PPR hole + F5 hydration. |
| 45 | `rigorous-triple-wildcard-nav` | `1:1 Parity` | `/rigorous/triple` | Wildcard `refreshSlot("*")` across all 3D layers + `PPR A → B → Static A → PPR A` round-trip integrity. |
| 46 | `rigorous-triple-l2-reval` | `1:1 Parity` | `/rigorous/triple/nested/*` | Surgical L2 `revalidateLayout` with real L2 PPR hole and nested PPR/static children (zero hydration errors). |
| 47 | `rigorous-cube-47-hs-alt` | `1:1 Parity` | `/rigorous/cube/hs-alt/dyn-l2/static-l3/*` | Alternating `S→D→S→S` and `S→D→S→D` chains, surgical L3/L1 revalidation, soft-nav, and RSC wire checks. |
| 48 | `rigorous-cube-48-hs-sdp` | `1:1 Parity` | `/rigorous/cube/hs-static-dyn-page/l2/*` | `S→S→D` explicit (`revalidate = 0`) vs implicit cookie-bailout dynamic pages + soft-nav + L2 revalidation. |
| 49 | `rigorous-cube-49-hs-implicit-dyn` | `1:1 Parity` | `/rigorous/cube/hs-implicit-dyn/cookie-l2` | Implicit cookie-bailout dynamic L2 between cached L1 and static page + surgical `revalidatePage`. |
| 50 | `rigorous-cube-50-hs-ttl` | `1:1 Parity` | `/rigorous/cube/hs-ttl/*` | Per-level layout ISR TTLs (`L1 1s → L2 3600s` and `L1 3600s → L2 1s`) expire independently. |
| 51 | `rigorous-cube-51-cs-deep` | `1:1 Parity` | `/rigorous/cube/cs-deep` | 3-level nested slots (Outer → Middle → Inner): Middle-only tag & live `refreshSlot` preserves Inner; deep 1s TTL works. |
| 52 | `rigorous-cube-52-cs-shared` | `1:1 Parity` | `/rigorous/cube/cs-shared/route-a`, `route-b` | Shared slot identity propagates coherently across distinct routes via live `refreshSlot` and server `revalidateTag`. |
| 53 | `rigorous-cube-53-cs-error` | `1:1 Parity` | `/rigorous/cube/cs-error` | Fragile slot throwing during refresh preserves last-known-good cache and healthy sibling slot, then recovers cleanly. |
| 54 | `rigorous-cube-54-ppr-stampede` | `1:1 Parity` | `/rigorous/cube/ppr-stampede` | 12 concurrent fetches + browser navigation during 1s PPR shell TTL expiry coalesce (`<=1` regen) with causal consistency. |
| 55 | `rigorous-cube-55-ppr-hole-edge` | `1:1 Parity` | `/rigorous/cube/ppr-hole-edge` | Throwing PPR dynamic hole is isolated by its ErrorBoundary (sibling Hole A remains healthy), recovers, and handles `redirect()`. |
| 56 | `rigorous-cube-56-pair-xy-asym` | `1:1 Parity` | `/rigorous/cube/pair-xy-asym/dyn-l2` | Cached slot inside dynamic L2 (`revalidate = 0`) with static L1/Page + live `refreshSlot` and tag invalidation. |
| 57 | `rigorous-cube-57-pair-xz-asym` | `1:1 Parity` | `/rigorous/cube/pair-xz-asym/dyn-l2` | `PPR L1 (+hole) → Dynamic L2 → PPR Page (noDynamic + hole)` with surgical `revalidatePage`. |
| 58 | `rigorous-cube-58-pair-xz-ttl` | `1:1 Parity` | `/rigorous/cube/pair-xz-ttl/l2` | PPR layout chain with 1s L1 TTL (`L1 1s → L2 3600s → Page 3600s`) and 3 live dynamic holes. |
| 59 | `rigorous-cube-59-pair-yz-nested-hole` | `1:1 Parity` | `/rigorous/cube/pair-yz-nested-hole` | Nested `Outer → Inner` + 1s `InnerTtl` CacheSlots hosted inside a PPR dynamic hole. |
| 60 | `rigorous-cube-60-triple-asym` | `1:1 Parity` | `/rigorous/cube/triple-asym/dyn-l2/l3` | Full 4-level asymmetric 3D topology (`L1 PPR+Slot+Hole → Dyn L2+Slot → L3 PPR+Slot+Hole → Page PPR+ShellSlot+Hole+HoleSlot`). |
| 61 | `rigorous-cube-61-triple-shared-tag` | `1:1 Parity` | `/rigorous/cube/triple-shared-tag/*` | Single `revalidateTag("cube-shared-all")` atomically refreshes L1 PPR + Slot + Page PPR while freezing unrelated sibling. |
| 62 | `rigorous-cube-62-isg-param` | `1:1 Parity` | `/rigorous/cube/isg-param/[id]` | On-demand ISG for dynamic `[id]` (`alpha`, `beta`) under 3D Triple Synergy with per-instance revalidation & soft-nav. |

---

## Block 4: Series Y — Operational, Edge & Protocol Hardening (`#63–#90`)

| # | Check ID | Scope | Routes / Subsystems | What It Verifies |
|---:|---|---|---|---|
| 63 | `rigorous-cube-63-distributed-storage` | `Dinou-Core` | `CloudflareKVStorage`, `RedisStorage` | Per-request Cloudflare KV `IoContext` binding isolation (`>1024B` metadata companion) & multi-pod Redis 3D cache/tombstone consistency. |
| 64 | `rigorous-cube-64-parallel-asym` | `1:1 Parity` | `/rigorous/cube/parallel-asym/dyn-l2` | Parallel `@sidebar` (PPR+Slot) and `@panel` slots across an `S→D→S` asymmetric chain + soft-nav. |
| 65 | `rigorous-cube-65-client-lifecycle` | `1:1 Parity` | `/rigorous/cube/lifecycle/*` | `refreshSlot` → `no_layout` / `reset_layout` transitions → wildcard isolation → browser `Back`/`Forward` history. |
| 66 | `rigorous-cube-66-ppr-not-found` | `1:1 Parity` | `/rigorous/cube/ppr-not-found/*` | `not_found.tsx` under cached PPR L1 + missing/`res.status(404)` and `res.cookie()` inside a PPR dynamic hole. |
| 67 | `rigorous-cube-67-groups-catchall` | `1:1 Parity` | `/rigorous/cube/group-collision/*`, `catchall-isg` | Sibling route groups `(alpha)`/`(beta)` and `[[...slug]]` optional catch-all cold ISG under 3D Triple Synergy. |
| 68 | `rigorous-cube-68-deno-kv-storage` | `Dinou-Core` | `DenoKVStorage` | Cross-isolate tombstones, tag sync, and `>16 KB` chunked payload lifecycle on built-in `DenoKVStorage`. |
| 69 | `rigorous-cube-69-sf-in-cube` | `1:1 Parity` | `/rigorous/cube/sf-in-cube` | Server Functions, bound inline closures, `useActionState`, and PPR-hole `redirect()` inside CacheSlots and PPR. |
| 70 | `rigorous-cube-70-plugin-ctx` | `1:1 Parity` | `/rigorous/cube/plugin-ctx/*` | Custom `onRequest` plugin / proxy context propagation across SSR, soft-nav, live `refreshSlot`, and background revalidation. |
| 71 | `rigorous-cube-71-query-ppr` | `1:1 Parity` | `/rigorous/cube/query-ppr` | Same-pathname query transitions (`?tab=a ↔ ?tab=b → Back`) and surgical `router.refresh()` vs `{ layout: true }`. |
| 72 | `rigorous-cube-72-staggered-ppr` | `1:1 Parity` | `/rigorous/cube/staggered-ppr/*` | Staggered fast/slow PPR holes, mid-stream HTTP & soft-nav cancellation/abort, and concurrent `refreshSlot`. |
| 73 | `rigorous-cube-73-classic-node-reval` | `1:1 Parity` | Classic Node runtime (`isEdgeRuntime=false`) | Unbundled classic Node runtime and `revalidating.js` 3D PPR/HS parity (1s L1 TTL preserving L2/Page shells). |
| 74 | `rigorous-cube-74-static-export` | `Dinou-Core` | `dinou export-static` (`/rigorous/cube/static-export/*`) | Static export supporting `(group)`, `[[...slug]]`, CacheSlots, zero-hole PPR, `reset_layout`, and `no_layout` with zero runtime server. |
| 75 | `rigorous-cube-75-perimeter-guards` | `1:1 Parity` | `/rigorous/cube/guards/*` | `validateParams`, `allowISG = false`, `getProps` `redirect()`, and 404 isolation under cached PPR L1. |
| 76 | `rigorous-cube-76-use-id` | `1:1 Parity` | `/rigorous/cube/use-id-cube/dyn-l2` | React 19 `useId()` uniqueness, zero duplicate DOM IDs, and accessible `label → input` focus across 9 3D Cube regions. |
| 77 | `rigorous-cube-77-error-cube` | `1:1 Parity` | `/rigorous/cube/error-cube/*` | `error.tsx` & ErrorBoundary fault isolation, `reset()`, soft-nav recovery, and zero `dist2` cache poisoning. |
| 78 | `rigorous-cube-78-compiled-binaries` | `Dinou-Core` | `Node` / `Bun` / `Deno` compile executables | Standalone single-file compiled executables running from an empty `cwd`, serving embedded 3D Cube topologies via VFS. |
| 79 | `rigorous-cube-79-reval-path` | `1:1 Parity` | `/rigorous/cube/group-collision/*`, `catchall-isg` | `revalidatePath()` across `(alpha)`/`(beta)`, `[[...slug]]` 0/2 segments, dynamic L2 ancestor, query/hash stripping, relative paths & monotonic updates. |
| 80 | `rigorous-cube-80-reval-tag` | `1:1 Parity` | `/rigorous/cube/reval-tag-matrix/dyn-l2/l3` | 5-slot shared fan-out, raw slot ID vs tag distinction, ancestor-first cascade, and partial-failure `slotBackups` rollback. |
| 81 | `rigorous-cube-81-reval-layout-page` | `1:1 Parity` | `/rigorous/cube/triple-asym/dyn-l2/l3` | Surgical L3 revalidation under dynamic L2, no-op guards, concurrent stampede, and causal `_old` hydration snapshot. |
| 82 | `rigorous-cube-82-refresh-slot` | `1:1 Parity` | `/rigorous/cube/refresh-slot-matrix/*` | `{ fresh: false \| true }`, `<500ms` rapid sequential calls, shared tag, nested Outer/Inner, `refreshSlot("*")`, and cross-route propagation. |
| 83 | `rigorous-cube-83-ttl-matrix` | `1:1 Parity` | `/rigorous/cube/ttl-matrix/*` | Simultaneous `L1(1s)+L2(1s)` cascade, all-3-axes 1s slots, per-param `revalidate(params)` function, and mid-ISR dynamic bailout. |
| 84 | `rigorous-cube-84-reval-surfaces` | `1:1 Parity` | `/api/cube-webhook`, standalone worker, multi-pod KV | Revalidation triggered from Server Function, API/Plugin webhook, standalone worker, and multi-pod/Edge KV (`Redis`, `Deno KV`, `CF KV + waitUntil`). |
| 85 | `rigorous-cube-85-mid-isr-status` | `1:1 Parity` | `/rigorous/cube/mid-isr-status/*` | Mid-ISR status transitions from cached `200` static/PPR → `notFound()` (`404`), `res.status(410)`, `redirect`/`res.redirect`/`ClientRedirect`, causal `_old`, and Edge/Multi-Pod tombstones. |
| 86 | `rigorous-cube-86-meta-css-ppr` | `1:1 Parity` | `/rigorous/cube/meta-css-ppr/dyn-l2/*` | React 19 `<title>`/`<meta>`/`<link>` hoisting & 5-layer CSS Module RGB parity across SSR, soft-nav `Back`/`Forward`, `refreshSlot`, and `revalidatePage`. |
| 87 | `rigorous-cube-87-router-coherence` | `1:1 Parity` | `/rigorous/cube/router-coherence/*`, `/rigorous/hs/ttl-page` | Client `pageCache`/`layoutCache` coherence after SF `revalidate*`, `<Link prefetch>`, `redirect()`, `PPR`/`dynamic` `A→B→A` re-visits, and finite static ISR client TTL (`X-Dinou-Revalidate`). |
| 88 | `rigorous-cube-88-encoded-params` | `1:1 Parity` | `/rigorous/cube/encoded-params/[cat]/[slug]` | Percent-encoded Unicode/space/`+` dynamic params (`café`, `hello world`, `c++ guide`, `東京`) across SSR/ISG, trailing slash, CacheSlot, and `revalidate*()`. |
| 89 | `rigorous-cube-89-http-head-headers` | `1:1 Parity` | `/rigorous/cube/http-head-headers/*` | RFC 9110 `HEAD` (strictly empty body, exact status, zero spurious PPR hole execution) and custom `Cache-Control`/`Vary`/`X-*` header preservation. |
| 90 | `rigorous-cube-90-edge-races-slots-cache` | `1:1 Parity` | `/rigorous/cube/edge-races/*` | CF Workers concurrent revalidation races, multi-slot shared-tag TTL, `revalidate = false / 0.5 / -1`, `not_found`/`error` slots, and per-request `React.cache()` isolation. |

---

## Block 5: Series Z — Selective Production Hardening (`#91–#100`)

Selected from [`z-phase1-tests.md`](file:///c:/Users/roggc/Downloads/dinou-benchmark%20(1)/z-phase1-tests.md), [`z-phase2-tests.md`](file:///c:/Users/roggc/Downloads/dinou-benchmark%20(1)/z-phase2-tests.md), and [`z-phase3-tests.md`](file:///c:/Users/roggc/Downloads/dinou-benchmark%20(1)/z-phase3-tests.md) to maximize production 1:1 parity and `10.0.10-rc` hardening without duplicating `#74`/`#78`/`#86`/`#89` or `dinou-e2e`-only multi-bundler/packaging tests.

| # | Check ID (Source) | Tanda | Status | Scope | Routes / Subsystems | What It Verifies |
|---:|---|---|---|---|---|---|
| 91 | `rigorous-z-91-http-security` (`#Z2`) | Z-A | **Implemented** | `1:1 Parity` | `/rigorous/z/security/*`, `/.well-known/security.txt`, `/z-range-sample.txt` | Production CSRF (`Origin` substring, spoofed `X-Forwarded-Host`, `Sec-Fetch-Site: cross-site` with/without `Origin`, body limit `413` + keep-alive safety), 6-surface production error redaction (SF, raw SSR, `error.tsx`, soft-nav RSC, PPR hole, CacheSlot), Open Redirect/XSS blocking (`//evil.invalid`, `/\evil.invalid`, `javascript:`), raw TCP path traversal (`..`, `%2e%2e`, `%252e%252e`, `%5c`, `\0`, `/.env`, `/.git/config`), and HTTP `Range` (`206`/`416`). |
| 92 | `rigorous-z-92-server-functions-r19` (`#Z3`) | Z-A | **Implemented** | `1:1 Parity` | `/rigorous/z/server-actions` | No-JS progressive `<form action>` PRG (`javaScriptEnabled: false`) + multipart cross-origin CSRF rejection, `useOptimistic` + `useActionState` + `useFormStatus` pending & validation-error rollback, binary `File`/`Blob` `FormData` upload (UTF-8 filename `café-🚀.bin`, `0x00..0xFF` SHA-256, mixed `[prevState, formData]`, non-mutated caller `FormData`), rich JS round-trip (`Date`, `Map`, `Set`, `BigInt`, `Uint8Array`, `undefined` tuple), and concurrent cookie set/clear + immediate `router.refresh()`. |
| 93 | `rigorous-z-93-concurrency-isolation` (`#Z11`) | Z-A | **Implemented** | `1:1 Parity` | `/rigorous/z/concurrency/*` (`user-profile`, `ppr-dashboard`, `slot-mix`) | 128 parallel multi-user HTTP requests (2 × 64 bursts with unique `Cookie`, `x-z93-tenant`, `nonce`, and varied jitter) across Dynamic SSR, Pure PPR staggered 2-hole dashboard, shared `<DinouCacheSlot>` + dynamic sibling, concurrent Server Functions with per-user `Set-Cookie`, and mid-storm `revalidateTag("z93-catalog")` — proving `0%` cross-user `AsyncLocalStorage` leakage, pure cached PPR shell, and zero deadlocks. |
| 94 | `rigorous-z-94-env-secret-isolation` (`#Z6`) | Z-B | **Implemented** | `1:1 Parity` | `/rigorous/z/env-isolation`, `/rigorous/z/docs/env`, `.dinou/dist3/` vs `.next/static/` | Production client-bundle, typegen, Pass A/B SSR HTML & hydration audit with private vs public (`DINOU_PUBLIC_*` / `NEXT_PUBLIC_*`) canaries across direct, destructured, dynamic bracket, aliased, and shared-helper reads (0 secret leaks, 0 `#418`) + 8 raw anti-bot `.env` HTTP probes vs legitimate `/docs/env`. |
| 95 | `rigorous-z-95-router-ux-resilience` (`#Z7`) | Z-B | **Implemented** | `1:1 Parity` | `/rigorous/z/router-ux/*` (`tall-a`, `tall-b`, `slow-redirect`, `fast-target`, `flaky`) | Rapid soft-nav cancellation (1.2s slow redirect MUST NOT hijack fast target), `<Link scroll={false}>` & `router.push(..., { scroll: false })`, `Back`/`Forward` scroll restoration, async 350ms `<Suspense>` `#hash` anchor scrolling, same-page `#hash` with `0` RSC refetches, and mid-SPA `503` recovery without full browser reload. |
| 96 | `rigorous-z-96-react-compiler` (`#Z10`) | Z-B | **Implemented** | `1:1 Parity` | `/rigorous/z/react-compiler` (`reactCompiler: true` on both) | Production bundle `compiler-runtime` verification + empirical proof of active React Compiler memoization (`CompilerMemoChild` stays `renders === 1` across 3 parent state updates without `React.memo`), `"use no memo"` opt-out (`renders === 4`), and interop with `useOptimistic`, `useActionState`, `useTransition`, `useSearchParams`, and live `<DinouCacheSlot>` + `refreshSlot()`. |
| 97 | `rigorous-z-97-memory-lru-soak` (`#Z1` bounded) | Z-C | **Implemented** | `1:1 Parity` | `/rigorous/z/soak/[id]` | Bounded server soak (300 unique `[id]` SSR + 100 unique 404 probes + server `slotRegistry <= 1000` LRU verification) and 75-route single-tab SPA soak verifying bounded client LRU caches (`pageCache <= 50`, `layoutCache <= 50`, `scrollCache <= 100`, `knownClientSlots <= 50`, `slotOverrideCache <= 50`), `Back`, and clean re-fetch of evicted routes. |
| 98 | `rigorous-z-98-storage-fault-tolerance` (`#Z8`) | Z-C | **Implemented** | `Dinou-Core` | `RedisStorage`, `CloudflareKVStorage`, `DenoKVStorage` | Fault-injected `5000ms` stalled sockets vs `120ms` timeout guards, intermittent `ECONNREFUSED` flap recovery without `_deletedKeys`/tag poisoning, and live Dinou SSR/PPR `200 OK` degradation under `ECONNREFUSED` with zero `unhandledRejection`. |
| 99 | `rigorous-z-99-ops-sigterm-compression` (`#Z9` partial) | Z-C | **Implemented** | `1:1 Parity` | `/rigorous/z/ops-stream` | Graceful `SIGTERM` draining (in-flight 500ms PPR stream completes `200 OK` with shell+hole before clean exit `0`/`143`, post-`SIGTERM` requests rejected) and `gzip`/`br` streaming parity (TTFC flushes PPR shell `>= 250ms` before slow dynamic hole, valid decompression, `Vary: Accept-Encoding`, no mismatched `Content-Length`). |
| 100 | `rigorous-z-100-http-etag-options-errtitle` (`#Z15` partial) | Z-C | **Implemented** | `1:1 Parity` | `/z-range-sample.txt`, `/rigorous/z/err-title/*` | Static asset `ETag` / `If-None-Match` → `304 Not Modified` (strictly `0` bytes) vs mismatched `200 OK`, `OPTIONS` method hygiene (non-5xx), and React 19 `<title>` hoisting inside `error.tsx` + single-`<title>` recovery on `Back`. |

> **Intentionally excluded from `dinou-benchmark` (covered in `dinou-e2e` or already verified):** `#Z4` (dev HMR × 3 bundlers & strict `typegen`), `#Z5` (Netlify Functions v2 & `configureServer`), `#Z12` (clean-room `dinou.tgz` tarball install), `#Z13` (Tailwind v4 + synthetic `node_modules` `"use client"` × 3 bundlers), and `#Z14` (compiled Windows `.exe` binaries — already covered by Check `#78`).
