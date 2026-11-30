# Next.js 16.4.6 (`cacheComponents: true`, `reactCompiler: true`) — Complete Benchmark Failure Analysis (`#1–#100`)

This technical report documents the concrete, code-verified root causes behind every check that fails on **Next.js `16.4.6`** (`cacheComponents: true`, `reactCompiler: true`) across the complete **100-check (`#1–#100`)** Dinou vs. Next.js 3D Caching Cube & Series Z verification suite ([`scripts/verify.mjs`](scripts/verify.mjs)).

---

## Executive Scorecard (`#1–#100`)

| Metric | Dinou `10.0.10-rc` | Next.js `16.4.6` |
|---|---|---|
| **Full Suite (`#1–#100`)** | **100 / 100 PASS** | **66 / 100 deterministic PASS · 34 / 100 deterministic FAIL** |
| **`1:1 Parity` Checks (`95` total)** | **95 / 95 PASS** | **66 / 95 PASS · 29 / 95 FAIL** |
| **`Dinou-Core` Scope Checks (`5` total: `#63, #68, #74, #78, #98`)** | **5 / 5 PASS** | **0 / 5 PASS · 5 / 5 FAIL** *(out-of-core capabilities)* |
| **Unique Singular Root Causes Explaining All `34` Failures** | `0` | **`15` unique root causes** (`12` `1:1 Parity` + `3` `Dinou-Core`) |

> **Methodology & Transient Timing Note (`Check #11`):**
> During the uninterrupted 100-check run (`node scripts/verify.mjs --only=next --skip-build --checks=1-100`), Next.js `16.4.6` recorded `65/100 PASS` because `#11` (`ppr: static shell in first chunk`) experienced a one-off cold-JIT first-hit spike of `185.3 ms` against the `150 ms` threshold (immediately followed by `#12` streaming the same shell in `4.54 ms`). A targeted re-run (`--checks=11,12`) confirmed `#11` passes cleanly in **`36.91 ms`** (`#12` shell in `3.93 ms`). Accordingly, `#11` is classified as a **PASS** (transient cold-JIT jitter) and excluded from the `34` deterministic failures analyzed below.
>
> **Scope Fairness Note (`Dinou-Core` Checks):**
> Five checks (`#63`, `#68`, `#74`, `#78`, `#98`) explicitly verify built-in core infrastructure capabilities that ship out of the box in Dinou but are intentionally outside Next.js core (built-in Cloudflare KV / Deno KV / Redis adapters with timeout guards, hybrid static export alongside PPR/Actions, and standalone compiled Node/Bun/Deno single-file binaries). These are clearly tagged as `Dinou-Core` throughout this document and separated from the `29` strict `1:1 Parity` failures.

---

## Complete Summary Table (All `34` Deterministic Failures, `#1 → #100`)

| Check | Suite / Test Name | Scope | Root Cause ID(s) | Primary Failure Mechanism |
|---|---|---|---|---|
| `#24` | `rigorous-hs: router.refresh() page-only vs layout` | `1:1 Parity` | `RC-01` | `router.refresh()` has no page-only mode; unconditionally re-executes enclosing dynamic layout (`100 → 270`) |
| `#27` | `rigorous-cache-slot-advanced` | `1:1 Parity` | `RC-01` | Wildcard `refreshSlot('*', true)` triggers full-route `router.refresh()`, re-executing dynamic layout & page hosts (`999`) |
| `#29` | `rigorous-hs-cache-slot-lww` | `1:1 Parity` | `RC-02` | No per-slot LWW generation/abort guard; slow `250 ms` refresh (`401/stale-slow`) overwrites fast `10 ms` refresh (`402/fresh-fast`) |
| `#31` | `rigorous-hs-cache-slot-unmounted` | `1:1 Parity` | `RC-02` | No client `slotOverrideCache`; refreshing an unmounted slot via `updateTag + router.refresh()` purges Router Cache and forces `2` route `_rsc` fetches on return |
| `#33` | `rigorous-cache-slot-tagonly` | `1:1 Parity` | `RC-01` | Tag-only `refreshSlot` triggers full-route `router.refresh()`, re-executing enclosing dynamic host page (`100 → 999`) |
| `#41` | `rigorous-ppr-cache-slot-deep` | `1:1 Parity` | `RC-01` | Live `refreshSlot` inside PPR dynamic hole triggers `router.refresh()`, re-executing enclosing hole host (`100 → 999`) |
| `#44` | `rigorous-triple-live-slots` | `1:1 Parity` | `RC-01` | Live `refreshSlot` across 3D matrix triggers `router.refresh()`, re-executing dynamic hole host (`100 → 999`) |
| `#45` | `rigorous-triple-wildcard-nav` | `1:1 Parity` | `RC-01` | Wildcard `refreshSlot('*')` in 3D Triple Synergy triggers `router.refresh()`, re-executing dynamic hole host (`999`) |
| `#53` | `rigorous-cube-53-cs-error` | `1:1 Parity` | `RC-03` | Throwing slot during `refreshSlot` discards cached entry instead of preserving last-known-good value `100` |
| `#56` | `rigorous-cube-56-pair-xy-asym` | `1:1 Parity` | `RC-01` | Live `refreshSlot` inside dynamic L2 (`revalidate=0`) triggers `router.refresh()`, re-executing dynamic L2 host (`611 → 999`) |
| `#59` | `rigorous-cube-59-pair-yz-nested-hole` | `1:1 Parity` | `RC-01` | Live `refreshSlot(outer)` inside PPR dynamic hole triggers `router.refresh()`, re-executing enclosing hole host (`100 → 999`) |
| `#60` | `rigorous-cube-60-triple-asym` | `1:1 Parity` | `RC-01` | Live `refreshSlot` across 4-level asymmetric chain triggers `router.refresh()`, re-executing dynamic L2 & PPR hole hosts (`999`) |
| `#63` | `rigorous-cube-63-distributed-storage` | `Dinou-Core` | `RC-13` | Built-in `CloudflareKVStorage` (per-request IoContext) & multi-pod `RedisStorage` adapters not included in Next.js core |
| `#64` | `rigorous-cube-64-parallel-asym` | `1:1 Parity` | `RC-01` | Live `refreshSlot` on `@sidebar` inside `S→D→S` triggers `router.refresh()`, re-executing dynamic L2 (`722 → 999`) |
| `#65` | `rigorous-cube-65-client-lifecycle` | `1:1 Parity` | `RC-02` | No client mounted-slot registry; wildcard `updateTag("slot:*")` on `no_layout` globally invalidates unmounted L1/Page slots (`Back` renders `999`) |
| `#66` | `rigorous-cube-66-ppr-not-found` | `1:1 Parity` | `RC-06` | `cookies().set()` is forbidden inside Server Components / PPR dynamic holes (`document.cookie === ""`) |
| `#68` | `rigorous-cube-68-deno-kv-storage` | `Dinou-Core` | `RC-13` | Built-in `DenoKVStorage` adapter (cross-isolate tombstones & `>16 KB` chunking) not included in Next.js core |
| `#70` | `rigorous-cube-70-plugin-ctx` | `1:1 Parity` | `RC-01` | Live `refreshSlot` triggers `router.refresh()`, re-executing poisoned enclosing dynamic L2 host (`791 → 999`) |
| `#71` | `rigorous-cube-71-query-ppr` | `1:1 Parity` | `RC-01` | Page-only `router.refresh()` does not exist; re-executes ancestor L1 PPR dynamic hole (`100 → 815`) |
| `#74` | `rigorous-cube-74-static-export` | `Dinou-Core` | `RC-14` | `output: "export"` is mutually exclusive with `cacheComponents`/PPR, `proxy.ts`, and Server Actions |
| `#78` | `rigorous-cube-78-compiled-binaries` | `Dinou-Core` | `RC-15` | Single-file standalone executable compilation (`Node`/`Bun`/`Deno` compile with embedded 3D Cube assets) not in Next.js core |
| `#79` | `rigorous-cube-79-reval-path` | `1:1 Parity` | `RC-04` | URL-path invalidation collides outer layout with 0-segment `[[...slug]]` layout (`100 → 999`) + no relative `revalidatePath("../settings")` |
| `#80` | `rigorous-cube-80-reval-tag` | `1:1 Parity` | `RC-03` | No atomic `slotBackups` rollback on partial failure during `revalidateTag`; throwing Slot B unmounts instead of retaining `100` |
| `#83` | `rigorous-cube-83-ttl-matrix` | `1:1 Parity` | `RC-05` | Calling `headers()` inside `"use cache"` throws instead of bailing out mid-ISR to live dynamic SSR (`hasAlpha=false, hasStatic=false`) |
| `#84` | `rigorous-cube-84-reval-surfaces` | `1:1 Parity` | `RC-04`, `RC-13` | Native `revalidatePath(leaf)` in Route Handler webhook blasts ancestor L1 layout (`100 → 999`) + no standalone worker / built-in KV adapters |
| `#85` | `rigorous-cube-85-mid-isr-status` | `1:1 Parity` | `RC-05`, `RC-06` | Short-TTL (`expire < 300`) `<Suspense>` commits HTTP `200 OK` before `notFound()` runs + no Server Component `410 Gone` status API |
| `#88` | `rigorous-cube-88-encoded-params` | `1:1 Parity` | `RC-07`, `RC-04` | Runtime `params` stay percent-encoded (`caf%C3%A9`) causing content & cache-tag drift + no relative `revalidatePath("./")` |
| `#89` | `rigorous-cube-89-http-head-headers` | `1:1 Parity` | `RC-10`, `RC-06` | Next.js unconditionally overwrites `Vary: Accept-Language` from `proxy.ts` + no page-level `res.setHeader()` / `410` status API |
| `#90` | `rigorous-cube-90-edge-races-slots-cache` | `1:1 Parity` | `RC-08` | Nested `not-found.tsx` ignored on unmatched URLs (uses global `/_not-found`) + Client-only `error.tsx` cannot host server cache slots |
| `#91` | `rigorous-z-91-http-security` | `1:1 Parity` | `RC-09`, `RC-10` | `X-Forwarded-Host` spoof & missing-`Origin` `Sec-Fetch-Site: cross-site` CSRF bypasses (`200 OK`) + Open Redirects (`//`, `/\`) + `500` on `>1 MB` & `Range: 416` |
| `#94` | `rigorous-z-94-env-secret-isolation` | `1:1 Parity` | `RC-11` | Client Component SSR executes against live Node `process.env`, leaking private secrets into SSR HTML + React `#418` hydration mismatch |
| `#95` | `rigorous-z-95-router-ux-resilience` | `1:1 Parity` | `RC-12` | No deferred `#hash` scroll observer for async `<Suspense>` (`scrollY = 0`) + mid-SPA `503` triggers hard MPA reload wiping SPA state |
| `#98` | `rigorous-z-98-storage-fault-tolerance` | `Dinou-Core` | `RC-13` | Built-in distributed storage adapters with per-operation timeout guards not included in Next.js core |
| `#100` | `rigorous-z-100-http-etag-options-errtitle` | `1:1 Parity` | `RC-10`, `RC-08` | `OPTIONS` on `public/` static file returns HTTP `500` + Client-only `error.tsx` leaves duplicate root metadata `<title>` so `document.title` never updates |

---

## Detailed Per-Check Failure Analyses (`#24 → #100`)

### Check `#24` — `rigorous-hs: router.refresh() page-only vs router.refresh({ layout: true }) & ?buildId/?v guard`

- **Observed Failure Output:**
  `router.refresh() (page-only) must NOT re-execute layout (expected 100, got 270)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/hs/(with-l1)/refresh-lab/layout.tsx`
  - `apps/next/src/app/rigorous/hs/(with-l1)/refresh-lab/page.tsx`
  - `apps/next/src/app/rigorous/rigorous-controls.tsx` (`refreshPage` / `refreshLayout`)
  - `scripts/verify.mjs` (Check `#24`)
- **Analysis:**
  1. `/rigorous/hs/refresh-lab` nests a dynamic layout (`revalidate = 0`, baseline `100`) around a dynamic page (`100`). After mutating both server counters to `270`, clicking `#btn-refresh-page` invokes `router.refresh()`.
  2. Next.js `useRouter().refresh()` has no page-only refresh scope — it always requests a fresh Flight tree from the root segment downward, re-executing every dynamic layout along the active route (`#hs-refresh-layout-seq` jumps from `100 → 270`).
  3. **Contrast with Dinou:** Dinou exposes `router.refresh()` (fetches only `/____rsc_page____`, keeping the dynamic layout untouched at `100`) and `router.refresh({ layout: true })` (explicitly refreshes the layout chain to `270`), preserving `?buildId` and `?v` user query parameters and client state in both modes.

---

### Check `#27` — `rigorous-cache-slot-advanced: wildcard refreshSlot('*', { fresh: true }) & static-host 1s slot TTL`

- **Observed Failure Output:**
  `wildcard refreshSlot('*', { fresh: true }) must NOT re-execute host layout or host page (got layout=999, page=999)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cache-slot/layout.tsx`
  - `apps/next/src/app/rigorous/cache-slot/page.tsx`
  - `apps/next/src/app/rigorous/rigorous-controls.tsx` (`rigorousNextRefreshSlot("*") + router.refresh()`)
  - `scripts/verify.mjs` (Check `#27`)
- **Analysis:**
  1. `/rigorous/cache-slot` hosts cached banner/alpha/beta slots inside dynamic layout and dynamic page hosts (`100`). After poisoning both dynamic hosts to `999` and bumping the three slots to `301/302/303`, `#btn-refresh-all-slots` runs `updateTag("slot:*")` followed by `router.refresh()`.
  2. Because Next.js cannot fetch and patch slots independently of the active route, `router.refresh()` re-executes both the dynamic host layout and dynamic host page, overwriting both with the poisoned `999`.
  3. **Contrast with Dinou:** Dinou's `refreshSlot("*", { fresh: true })` queries `/____rsc_slot____/<id>?fresh=true` exclusively for mounted slots, updating `301/302/303` in place while leaving dynamic host layout and page completely untouched (`100`).

---

### Check `#29` — `rigorous-hs-cache-slot-lww: out-of-order concurrency race (250ms slow vs 10ms fast slot refresh)`

- **Observed Failure Output:**
  `LWW race failed in DOM: late slow request (401/stale-slow) overwrote fast request (402/fresh-fast); got seq=401 label=stale-slow`
- **Root Cause ID:** `RC-02`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/hs-cache-slot/page.tsx`
  - `apps/next/src/app/rigorous/next-cached-segments.ts` (`getHscsPageASlotState`)
  - `apps/next/src/app/rigorous/rigorous-controls.tsx`
  - `scripts/verify.mjs` (Check `#29`)
- **Analysis:**
  1. Request `#1` sets `hscsPageASlotSeq = 401`, `label = "stale-slow"`, `delay = 250ms` and triggers `refreshSlot("hscs-page-a-slot", true)` without awaiting completion. `50 ms` later, Request `#2` sets `402 / "fresh-fast" / 10ms` and triggers a second `refreshSlot`.
  2. Because Next.js implements `refreshSlot` as an uncoordinated `updateTag` Server Action + `router.refresh()` with neither a client-side per-slot monotonic generation counter / `AbortController` nor a server-side per-slot LWW write guard, Request `#1`'s slow `250 ms` render finishes **after** Request `#2`'s fast `10 ms` render and overwrites both the DOM and server cache with stale `401 / stale-slow`.
  3. **Contrast with Dinou:** Dinou assigns monotonic client generation tokens (aborting superseded `/____rsc_slot____` fetches and dropping stale responses) and enforces server-side LWW ordering so Request `#2` (`402 / fresh-fast`) wins deterministically in both DOM and disk/distributed cache.

---

### Check `#31` — `rigorous-hs-cache-slot-unmounted: refreshSlot for static Page B while unmounted on Page A + soft-nav back`

- **Observed Failure Output:**
  `expected static Page B to be served from client pageCache with 0 page RSC fetches (host=100) + slotOverride=410, got host=100 pageRscReqs=2`
- **Root Cause ID:** `RC-02`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/hs-cache-slot/page.tsx`
  - `apps/next/src/app/rigorous/hs-cache-slot/page-b/page.tsx`
  - `apps/next/src/app/rigorous/rigorous-controls.tsx`
  - `scripts/verify.mjs` (Check `#31`)
- **Analysis:**
  1. After warming static Page B (`revalidate = 3600`) in the client router cache and navigating to Page A, the test triggers `refreshSlot("hscs-tag-page-b-slot", true)` while Page B is unmounted, then soft-navigates back to Page B.
  2. Next.js has no client-side `slotOverrideCache` capable of patching an unmounted slot payload over a cached static page. Executing `updateTag("hscs-tag-page-b-slot") + router.refresh()` invalidates the client Router Cache globally, forcing Next.js to issue **`2` fresh `_rsc=` route network requests** upon returning to Page B instead of reusing the cached static page with `0` page RSC fetches.
  3. **Contrast with Dinou:** Dinou stores the refreshed slot Flight tree in client `slotOverrideCache` (`410`) without invalidating static Page B's `pageCache` entry, so navigating back to Page B incurs **`0` page RSC fetches** while immediately displaying the patched slot (`410`) and frozen host (`100`).

---

### Check `#33` — `rigorous-cache-slot-tagonly: tag-only slot (no id prop) live refreshSlot & revalidateTag`

- **Observed Failure Output:**
  `tag-only refreshSlot must NOT re-execute dynamic host page (expected 100, got 999)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cache-slot/page.tsx`
  - `apps/next/src/app/rigorous/rigorous-controls.tsx`
  - `scripts/verify.mjs` (Check `#33`)
- **Analysis:**
  1. Triggering `refreshSlot("cs-tag-only", true)` on a tag-only cached slot hosted inside a dynamic page (`csDynamicHostSeq` poisoned to `999`) invokes `updateTag("cs-tag-only") + router.refresh()`.
  2. Full-route `router.refresh()` re-renders the enclosing dynamic page host, leaking `999` instead of keeping the dynamic host at `100`.
  3. **Contrast with Dinou:** Dinou resolves tag-only `<DinouCacheSlot tags={["cs-tag-only"]}>` instances directly through its client slot registry and `/____rsc_slot____`, updating the slot to `430` while leaving the dynamic host untouched (`100`).

---

### Check `#41` — `rigorous-ppr-cache-slot-deep: shell/static-susp slots, 1s shell & hole TTLs, live refreshSlot in PPR hole + F5 hydration`

- **Observed Failure Output:**
  `live refreshSlot inside PPR dynamic hole must NOT re-execute enclosing hole host (expected 100, got 999)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/ppr-cache-slot/page.tsx`
  - `apps/next/src/app/rigorous/rigorous-controls.tsx`
  - `scripts/verify.mjs` (Check `#41`)
- **Analysis:**
  1. Parts A (shell & static-Suspense `revalidateTag`) and B (1 s shell/hole TTLs) pass on Next.js.
  2. In Part C, triggering `refreshSlot("syn-client-slot", true)` on a cached slot nested inside PPR dynamic hole `#3` (whose enclosing hole host is poisoned to `999`) invokes `router.refresh()`, which unconditionally re-executes PPR dynamic hole `#3` and overwrites `#syn-hole3-host-seq` from `100 → 999`.
  3. **Contrast with Dinou:** Dinou refreshes `"syn-client-slot"` directly via `/____rsc_slot____/syn-client-slot?fresh=true`, updating the slot to `555` without re-executing the enclosing PPR dynamic hole (`100`).

---

### Check `#44` — `rigorous-triple-live-slots: real L1 PPR hole (cookie) + live refreshSlot across L1/Page shells & hole + F5 hydration`

- **Observed Failure Output:**
  `live refreshSlot across 3D matrix must NOT re-execute dynamic hole host (expected 100, got 999)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/triple/layout.tsx`
  - `apps/next/src/app/rigorous/triple/page.tsx`
  - `apps/next/src/app/rigorous/rigorous-controls.tsx`
  - `scripts/verify.mjs` (Check `#44`)
- **Analysis:**
  1. On `/rigorous/triple`, three slots span L1 PPR static shell, Page A PPR static shell, and Page A's PPR dynamic hole. When all three slots are refreshed live (`581/582/583`) while `tsPprAHoleHostSeq` is poisoned to `999`, Next.js's `router.refresh()` re-executes the dynamic PPR hole host (`100 → 999`).
  2. **Contrast with Dinou:** Dinou updates all three slots surgically across all 3D layers while keeping the enclosing dynamic hole host frozen (`100`) and all 5 client widgets mounted.

---

### Check `#45` — `rigorous-triple-wildcard-nav: wildcard refreshSlot('*') across 3D layers + PPR A->B->Static A->PPR A round-trip`

- **Observed Failure Output:**
  `wildcard refreshSlot('*') in Triple Synergy must NOT re-execute dynamic hole host (got 999)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/triple/layout.tsx`
  - `apps/next/src/app/rigorous/triple/page.tsx`
  - `apps/next/src/app/rigorous/rigorous-controls.tsx`
  - `scripts/verify.mjs` (Check `#45`)
- **Analysis:**
  1. Clicking `#btn-refresh-all-slots` (`updateTag("slot:*") + router.refresh()`) on `/rigorous/triple` refreshes the four mounted slots (`590–593`) but simultaneously re-executes Page A's enclosing PPR dynamic hole host (`100 → 999`).
  2. **Contrast with Dinou:** Wildcard `refreshSlot("*", { fresh: true })` targets only mounted `<DinouCacheSlot>` nodes, keeping the dynamic hole host untouched (`100`) before seamlessly completing the PPR ↔ Static soft-nav round-trip.

---

### Check `#53` — `rigorous-cube-53-cs-error: fragile slot throws during refresh -> preserves last-known-good cache & healthy sibling, then recovers`

- **Observed Failure Output:**
  `fragile slot did NOT fall back to last-known-good cached value 100 on throw during refreshSlot`
- **Root Cause ID:** `RC-03`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/cs-error/page.tsx`
  - `apps/next/src/app/rigorous/next-cached-segments.ts` (`getCubeCsErrFragileSlotState`)
  - `scripts/verify.mjs` (Check `#53`)
- **Analysis:**
  1. `getCubeCsErrFragileSlotState()` is warmed at `100`. When `cubeCsErrFragileShouldThrow` flips to `true` and `refreshSlot("cube-cs-fragile", true)` calls `updateTag("slot:cube-cs-fragile") + router.refresh()`, Next.js evicts the valid cached entry and re-executes the function, which throws `Simulated fragile CacheSlot failure`.
  2. Next.js has no built-in atomic last-known-good cache rollback on regeneration throw; the exception propagates into `<RigorousHoleErrorBoundary>`, unmounting `#cube-cs-err-fragile-seq` on both live refresh and subsequent `F5` reload instead of serving the last-known-good `100`.
  3. **Contrast with Dinou:** Dinou snapshots the existing valid slot payload before regeneration and atomically rolls back to the last-known-good `100` (both live and on disk across `F5`), keeping healthy siblings and host untouched until the fault clears (`562`).

---

### Check `#56` — `rigorous-cube-56-pair-xy-asym: cached slot inside dynamic L2 (revalidate=0) + static L1/Page + live refreshSlot & tags`

- **Observed Failure Output:**
  `live refreshSlot inside dynamic L2 must NOT re-execute dynamic L2 host (expected 611, got 999)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/pair-xy-asym/dyn-l2/layout.tsx`
  - `apps/next/src/app/rigorous/cube/pair-xy-asym/dyn-l2/page.tsx`
  - `scripts/verify.mjs` (Check `#56`)
- **Analysis:**
  1. Step 1 (direct SSR isolation of a `"use cache"` slot inside dynamic L2) passes on Next.js.
  2. In Step 2, refreshing `"cube-xy-dyn-l2-slot"` live (`613`) while dynamic L2's host is poisoned to `999` triggers `router.refresh()`, re-executing dynamic L2 and leaking `999` instead of preserving `611`.
  3. **Contrast with Dinou:** Dinou's `/____rsc_slot____` refreshes the slot inside dynamic L2 without re-executing dynamic L2 itself (`611`).

---

### Check `#59` — `rigorous-cube-59-pair-yz-nested-hole: nested Outer->Inner + 1s InnerTtl CacheSlots inside a PPR dynamic hole`

- **Observed Failure Output:**
  `live refreshSlot(outer) inside PPR hole must NOT re-execute enclosing hole host (expected 100, got 999)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/pair-yz-nested-hole/page.tsx`
  - `apps/next/src/app/rigorous/next-cached-segments.ts` (`getCubeYzHoleOuterState`, `getCubeYzHoleInnerState`)
  - `scripts/verify.mjs` (Check `#59`)
- **Analysis:**
  1. Refreshing the outer nested cached slot (`"cube-yz-hole-outer"`, `642`) inside a PPR dynamic hole via `updateTag + router.refresh()` preserves the inner cached slot (`100`) and static shell (`100`), but `router.refresh()` re-executes the enclosing PPR dynamic hole host (`100 → 999`).
  2. **Contrast with Dinou:** Dinou surgically updates `"cube-yz-hole-outer"` via `/____rsc_slot____` while keeping both the nested inner slot (`100`) and the enclosing PPR hole host (`100`) untouched.

---

### Check `#60` — `rigorous-cube-60-triple-asym: L1 PPR+Slot+Hole -> Dyn L2+Slot -> L3 PPR+Slot+Hole -> Page PPR+ShellSlot+Hole+HoleSlot`

- **Observed Failure Output:**
  `live refreshSlot across 4-level asymmetric triple synergy must NOT re-execute dynamic L2 or PPR hole hosts (got dynL2=999, pageHole=999)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/triple-asym/layout.tsx`
  - `apps/next/src/app/rigorous/cube/triple-asym/dyn-l2/layout.tsx`
  - `apps/next/src/app/rigorous/cube/triple-asym/dyn-l2/l3/layout.tsx`
  - `apps/next/src/app/rigorous/cube/triple-asym/dyn-l2/l3/page.tsx`
  - `scripts/verify.mjs` (Check `#60`)
- **Analysis:**
  1. Step 1 (4-level asymmetric SSR isolation with 3 static shells, 5 cached slots, 1 dynamic L2, and 3 live PPR holes) passes cleanly on Next.js.
  2. In Step 2, live-refreshing all 5 cached slots (`661–665`) via `updateTag + router.refresh()` re-executes both dynamic L2 (`dynL2=999`) and the dynamic PPR holes (`pageHole=999`).
  3. **Contrast with Dinou:** Dinou updates all 5 slots across all 4 levels via `/____rsc_slot____` without touching dynamic L2 (`652`) or any of the 3 PPR hole hosts (`651/653/654`).

---

### Check `#63` — `rigorous-cube-63-distributed-storage` (`Dinou-Core`)

- **Observed Failure Output:**
  `built-in distributed storage adapters (CloudflareKVStorage per-request bindings / multi-pod RedisStorage) not included in Next.js core — requires custom cacheHandlers / external adapters`
- **Root Cause ID:** `RC-13` (`Dinou-Core` Scope)
- **Relevant Verification Code:** `scripts/verify.mjs` (Check `#63`)
- **Analysis:**
  1. Validates first-party `CloudflareKVStorage` (per-request `AsyncLocalStorage` `env.DINOU_CACHE` binding isolation with zero cross-request IoContext leaks, `>1024 B` companion metadata fallback, root `""` key) and multi-pod `RedisStorage` (cross-pod tombstones and distributed tag invalidation timestamps).
  2. Next.js core ships only a local memory/filesystem cache handler; multi-pod Redis and Cloudflare Workers KV require custom userland/third-party `cacheHandlers`.

---

### Check `#64` — `rigorous-cube-64-parallel-asym: parallel @sidebar (PPR+Slot) & @panel across S->D->S asymmetric chain + soft-nav`

- **Observed Failure Output:**
  `live refreshSlot on @sidebar must NOT re-execute dynamic L2 (expected 722, got 999)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/parallel-asym/@sidebar/default.tsx`
  - `apps/next/src/app/rigorous/cube/parallel-asym/dyn-l2/layout.tsx`
  - `scripts/verify.mjs` (Check `#64`)
- **Analysis:**
  1. Step 1 (direct SSR isolation of `@sidebar` PPR + slot and `@panel` across `S → D → S`) passes on Next.js.
  2. In Step 2, refreshing the cached slot inside `@sidebar` (`"cube-pa-sidebar-slot"`, `725`) calls `router.refresh()`, which re-executes sibling/child dynamic L2 (`722 → 999`).
  3. **Contrast with Dinou:** Dinou refreshes `@sidebar`'s slot via `/____rsc_slot____` without re-executing dynamic L2 (`722`).

---

### Check `#65` — `rigorous-cube-65-client-lifecycle: refreshSlot -> no_layout / reset_layout -> wildcard isolation -> Back/Forward history`

- **Observed Failure Output:**
  `waitForText(#cube-lc-l1-slot-seq === "731") timed out (actual="999")`
- **Root Cause ID:** `RC-02`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/lifecycle/(with-lc)/layout.tsx`
  - `apps/next/src/app/rigorous/cube/lifecycle/(with-lc)/page.tsx`
  - `apps/next/src/app/rigorous/cube/lifecycle/no-layout-dest/page.tsx`
  - `apps/next/src/app/rigorous/rigorous-controls.tsx`
  - `scripts/verify.mjs` (Check `#65`)
- **Analysis:**
  1. On `/rigorous/cube/lifecycle`, the L1 and Page slots are refreshed to `731 / 732`. The user then navigates to `/no-layout-dest` (which unmounts the previous layout and its slots), poisons `cubeLcL1SlotSeq = 999` and `cubeLcPageSlotSeq = 999`, and runs wildcard `refreshSlot("*", true)`.
  2. Because Next.js lacks a client-side mounted-slot registry, wildcard refresh calls `updateTag("slot:*")`, which **globally invalidates every `"use cache"` slot across the entire application** — including the unmounted L1 and Page slots on the previous route. When the user presses Browser `Back`, Next.js re-executes the invalidated slots and displays poisoned **`999`** instead of preserving the previously refreshed `731 / 732`.
  3. **Contrast with Dinou:** Dinou tracks mounted `<DinouCacheSlot>` instances on the client; `refreshSlot("*", { fresh: true })` on `no_layout` / `reset_layout` only fetches the slot(s) currently mounted (`733`), fires `0` requests for unmounted slots, and Browser `Back`/`Forward` cleanly restore `731 / 732`.

---

### Check `#66` — `rigorous-cube-66-ppr-not-found: 404 not_found.tsx under cached PPR L1 + missing/res.status(404) & res.cookie() inside PPR dynamic hole`

- **Observed Failure Output:**
  `cookie set inside PPR dynamic hole did not flush to document.cookie (got: "")`
- **Root Cause ID:** `RC-06`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/ppr-not-found/page.tsx` (`NfHoleB`, lines 26–33)
  - `scripts/verify.mjs` (Check `#66`)
- **Analysis:**
  1. Steps 1–3 (`404` under cached PPR L1 using a catch-all `[...missing]` bridge, `?missing=1` inside a PPR hole, and recovery) pass on Next.js.
  2. In Step 4 (`?setCookie=1`), `NfHoleB` attempts `(await cookies()).set("ppr_hole_ck", "from-ppr-hole", { path: "/" })`. Next.js strictly forbids mutating cookies inside Server Components and PPR dynamic holes (throwing an error — only Server Actions and Route Handlers may call `cookies().set()`), so `document.cookie` remains `""`.
  3. **Contrast with Dinou:** `getContext().res.cookie("ppr_hole_ck", "from-ppr-hole", { path: "/" })` works inside both synchronous Server Components (via `Set-Cookie` header) and streamed PPR dynamic holes after shell flush (via inline `document.cookie` flush for non-HttpOnly cookies).

---

### Check `#68` — `rigorous-cube-68-deno-kv-storage` (`Dinou-Core`)

- **Observed Failure Output:**
  `built-in distributed DenoKVStorage adapter not included in Next.js core — requires custom cacheHandlers / external adapters`
- **Root Cause ID:** `RC-13` (`Dinou-Core` Scope)
- **Relevant Verification Code:** `scripts/verify.mjs` (Check `#68`)
- **Analysis:**
  1. Validates first-party `DenoKVStorage` cross-isolate tombstones, distributed tag invalidation timestamps, and automatic `>16 KB` chunk splitting/reassembly/shrink/delete orphan cleanup.
  2. Not included in Next.js core; requires custom `cacheHandlers`.

---

### Check `#70` — `rigorous-cube-70-plugin-ctx: custom plugin/proxy context propagation across SSR, soft-nav, live refreshSlot & background reval`

- **Observed Failure Output:**
  `live refreshSlot must NOT re-execute poisoned enclosing dynamic L2 host (expected 791, got 999)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/proxy.ts`
  - `apps/next/src/app/rigorous/cube/plugin-ctx/dyn-l2/layout.tsx`
  - `apps/next/src/app/rigorous/cube/plugin-ctx/dyn-l2/page.tsx`
  - `scripts/verify.mjs` (Check `#70`)
- **Analysis:**
  1. Steps 1–2 (concurrent multi-tenant SSR isolation with zero cross-request leakage and soft-nav `proxy.ts` context propagation) pass on Next.js.
  2. In Step 3, after switching the tenant cookie to `tenant-slot` and poisoning `cubePlugDynL2HostSeq = 999`, calling `refreshSlot("cube-plug-l2-dyn-slot", true)` triggers `router.refresh()`, which re-executes the enclosing dynamic L2 host (`791 → 999`).
  3. **Contrast with Dinou:** Dinou runs `plugin.onRequest` cleanly on `/____rsc_slot____` requests, propagating the new tenant context (`tenant-slot`) into the refreshed slots without re-executing the enclosing dynamic L2 host (`791`).

---

### Check `#71` — `rigorous-cube-71-query-ppr: same-pathname query transitions (?tab=a<->?tab=b->Back) & surgical router.refresh() vs { layout: true }`

- **Observed Failure Output:**
  `router.refresh() (page-only) must NOT re-execute L1 PPR hole (expected 100, got 815)`
- **Root Cause ID:** `RC-01`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/query-ppr/layout.tsx`
  - `apps/next/src/app/rigorous/cube/query-ppr/page.tsx`
  - `apps/next/src/app/rigorous/rigorous-controls.tsx`
  - `scripts/verify.mjs` (Check `#71`)
- **Analysis:**
  1. Step 1 (same-pathname query transitions `?tab=overview&sort=asc ↔ ?tab=metrics&sort=desc → Back` preserving L1 client state) passes on Next.js.
  2. In Step 2, clicking `#btn-refresh-page` (`router.refresh()`) re-executes the entire route tree including L1's PPR dynamic hole (`100 → 815`), because Next.js has no page-only `router.refresh()` scope distinct from layout-inclusive refresh.
  3. **Contrast with Dinou:** Dinou's `router.refresh()` updates only the Page PPR hole (`816`) while leaving L1's PPR hole untouched (`100`), and `router.refresh({ layout: true })` then explicitly refreshes L1's hole (`815`).

---

### Check `#74` — `rigorous-cube-74-static-export` (`Dinou-Core`)

- **Observed Failure Output:**
  `Next.js output:'export' is mutually exclusive with cacheComponents/PPR, Proxy, and Server Actions — cannot export static 3D Cube topologies alongside dynamic/PPR app routes`
- **Root Cause ID:** `RC-14` (`Dinou-Core` Scope)
- **Relevant Verification Code:** `scripts/verify.mjs` (Check `#74`)
- **Analysis:**
  1. Validates `dinou export-static` exporting static 3D Cube topologies (route groups `(alpha)`/`(beta)`, optional catch-all `[[...slug]]` 0/1/2 segments, baked `<DinouCacheSlot>`, `reset_layout`, `no_layout`) with zero leaked server metadata to a dumb zero-logic static file server.
  2. Next.js `output: "export"` is a global build flag that cannot coexist with `cacheComponents: true` (PPR), `proxy.ts`, or Server Actions in the same application.

---

### Check `#78` — `rigorous-cube-78-compiled-binaries` (`Dinou-Core`)

- **Observed Failure Output:**
  `single-file standalone binary compilation (Node/Bun/Deno compile with embedded 3D Cube assets) is not built into Next.js core`
- **Root Cause ID:** `RC-15` (`Dinou-Core` Scope)
- **Relevant Verification Code:** `scripts/verify.mjs` (Check `#78`)
- **Analysis:**
  1. Compiles and boots 3 standalone single-file executables (`Node`, `Bun`, `Deno`) from an empty working directory, serving embedded 3D Cube SSR, layout/page/slot RSC, route groups, and catch-all ISG routes directly from binary memory.
  2. Next.js `output: "standalone"` emits a multi-file `node_modules` directory tree rather than a self-contained single-file compiled binary across Node/Bun/Deno.

---

### Check `#79` — `rigorous-cube-79-reval-path: revalidatePath() across (alpha)/(beta), [[...slug]] 0/2 segs, dynamic L2 ancestor, query/hash strip, relative path & monotonic updates`

- **Observed Failure Output:**
  `waitForText(#cube-ca-outer-shell-seq === "100") timed out (actual="999")`
- **Root Cause ID:** `RC-04`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/catchall-isg/layout.tsx`
  - `apps/next/src/app/rigorous/cube/catchall-isg/[[...slug]]/layout.tsx`
  - `apps/next/src/app/rigorous/next-cached-segments.ts` (`getCubeCaOuterShellState`, `getCubeCaL2ShellState`)
  - `apps/next/src/app/rigorous/rigorous-actions.ts` (`rigorousRevalidatePath`)
  - `scripts/verify.mjs` (Check `#79`)
- **Analysis:**
  1. **Primary Failure (Optional Catch-All Layout Collision):** Both the outer layout (`catchall-isg/layout.tsx`) and the 0-segment optional catch-all layout (`catchall-isg/[[...slug]]/layout.tsx` when `slug === undefined`) resolve to the exact same URL path `/rigorous/cube/catchall-isg`. Calling `revalidatePath("/rigorous/cube/catchall-isg")` cannot distinguish the outer parent layout from the co-located 0-segment `[[...slug]]` layout (and native Next.js `revalidatePath` purges all ancestor layouts regardless), turning poisoned `#cube-ca-outer-shell-seq` from `100 → 999`.
  2. **Secondary Failure (No Query/Hash Normalization or Relative Path Support):** Later in Step 4 of Check `#79`, `revalidatePath("/rigorous/cube/group-collision/promo/?foo=bar#hash")` and relative `revalidatePath("../settings")` are tested; Next.js `revalidatePath()` does not resolve relative segments (`./`, `../`) against the active request URL.
  3. **Contrast with Dinou:** Dinou tracks segment-level layout identities separately from parent layouts and implements `normalizeRevalidatePath()` with query/hash/trailing-slash stripping and relative `"./"` / `"../"` resolution from `requestStorage`.

---

### Check `#80` — `rigorous-cube-80-reval-tag: 5-slot shared fan-out, raw slot ID vs tag, ancestor-first cascade & partial-failure slotBackups rollback`

- **Observed Failure Output:**
  `waitForText(#cube-tm-partial-b-seq === "100") timed out (actual="<missing>")`
- **Root Cause ID:** `RC-03`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/reval-tag-matrix/dyn-l2/l3/page.tsx` (`TmPartialA`, `TmPartialB`)
  - `apps/next/src/app/rigorous/next-cached-segments.ts` (`getCubeTmPartialAState`, `getCubeTmPartialBState`)
  - `scripts/verify.mjs` (Check `#80`)
- **Analysis:**
  1. Steps 1–3 (5-slot shared tag fan-out across all 3D placements while shells stay `100`, raw slot ID vs. declared tag, and ancestor-first `L1 → L3 → Page` cascade) all pass cleanly on Next.js.
  2. In Step 4, `"cube-tm-partial-fail"` invalidates both Slot A (`841`) and Slot B (`cubeTmPartialBThrow = true`, throws `TM_PARTIAL_B_BOOM`). Next.js commits Slot A (`841`) but discards Slot B's valid cached entry (`100`) without atomic rollback, so on reload Slot B throws into `<RigorousHoleErrorBoundary>` and `#cube-tm-partial-b-seq` is `<missing>`.
  3. **Contrast with Dinou:** Dinou snapshots `slotBackups` prior to regeneration; when Slot B throws during `revalidateTag`, Slot A commits (`841`) while Slot B atomically restores its last-known-good `100`, then cleanly advances to `842` once the fault is cleared.

---

### Check `#83` — `rigorous-cube-83-ttl-matrix: simultaneous L1(1s)+L2(1s) cascade, all-3-axes 1s slots, per-param revalidate(params) & mid-ISR dynamic bailout`

- **Observed Failure Output:**
  `Mid-ISR dynamic bailout failed for live-alpha (status=200, hasAlpha=false, hasStatic=false)`
- **Root Cause ID:** `RC-05`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/ttl-matrix/mid-isr-bailout/page.tsx`
  - `apps/next/src/app/rigorous/next-cached-segments.ts` (`getCubeTtlBailoutCachedState`, lines 1616–1628)
  - `scripts/verify.mjs` (Check `#83`)
- **Analysis:**
  1. Steps 1–3 (simultaneous `L1(1s) + L2(1s)` cascade, all-4 1 s slots under asymmetric PPR, and per-param `fast(1s)/slow(3600s)/live(0s)`) all pass on Next.js.
  2. In Step 4, `/rigorous/cube/ttl-matrix/mid-isr-bailout` starts as a cached 1 s ISR page (`probe = "static"`). When `cubeTtlTriggerBailout` flips to `true` after TTL expiration, `getCubeTtlBailoutCachedState()` dynamically invokes `await headers()` to read `x-ttl-probe`.
  3. Under Next.js 16 `cacheComponents: true`, invoking dynamic request APIs (`headers()`, `cookies()`, `connection()`) inside a `"use cache"` scope throws a runtime error (caught by `<RigorousHoleErrorBoundary>`, rendering neither `live-alpha` nor `static`). A previously cached `"use cache"` route cannot dynamically bail out mid-ISR to live request-time rendering.
  4. **Contrast with Dinou:** Dinou detects dynamic context access (`getContext().req.headers`) during ISR regeneration, automatically bails out of static caching into live dynamic SSR (`live-alpha` / `live-beta`), and serves fresh per-request headers without crashing.

---

### Check `#84` — `rigorous-cube-84-reval-surfaces: Server Function, API/Plugin Webhook, Standalone Worker & Multi-Pod/Edge KV`

- **Observed Failure Output:**
  `waitForText(#cube-tm-l1-shell-seq === "100") timed out (actual="999")`
- **Root Cause IDs:** `RC-04` *(Primary — Surface B live failure)*, `RC-13` *(Secondary — Surfaces C & D)*
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/api/cube-webhook/route.ts` (line 23: `revalidatePath(target)`)
  - `apps/next/src/app/rigorous/cube/reval-tag-matrix/layout.tsx`
  - `scripts/verify.mjs` (Check `#84`)
- **Analysis:**
  1. **Primary Failure (Surface B — Coarse Native `revalidatePath` Blasts Ancestor L1):** Surface A (Server Action) and Surface B webhook calls for `op: "tag"`, `op: "layout"`, and `op: "page"` all pass on Next.js. On the 4th webhook call (`op: "path"`, `target: "/rigorous/cube/reval-tag-matrix/dyn-l2/l3"`), `apps/next/src/app/api/cube-webhook/route.ts` invokes Next.js's native `revalidatePath(target)`. Because Next.js's native `revalidatePath(leafPath)` invalidates the entire route tree including ancestor layouts, it purges the poisoned `L1` layout two levels above (`L1 → dyn-l2 → L3 → Page`), turning `#cube-tm-l1-shell-seq` from `100 → 999`.
  2. **Secondary Failure (Surfaces C & D — Out-of-Band Worker & Built-In Distributed Adapters):** Even if Surface B preserved L1, Next.js `revalidateTag`/`revalidatePath` require an active Next.js HTTP request ALS store (cannot be imported and invoked from a standalone out-of-band Node worker process, Surface C) and Next.js core does not bundle distributed `CloudflareKVStorage + waitUntil`, `DenoKVStorage`, or `RedisStorage` adapters (Surface D).
  3. **Contrast with Dinou:** Dinou's `revalidatePath(leaf)` is strictly leaf-scoped (preserving ancestor L1 at `100`), works identically across Server Functions, API/Plugin webhooks, and standalone worker scripts outside ALS, and propagates tombstones/tags across built-in Cloudflare KV, Deno KV, and Redis adapters.

---

### Check `#85` — `rigorous-cube-85-mid-isr-status` (Phase 7, Stage 1: Mid-ISR Non-200 Outcome Transitions)

- **Observed Failure Output:**
  `TTL=1s Mid-ISR 200->404 expected 404 + cube-mis-404-view, got status=200`
- **Root Cause IDs:** `RC-05` *(Primary)*, `RC-06` *(Secondary)*
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/mid-isr-status/to-not-found-ttl/[slug]/page.tsx`
  - `apps/next/src/app/rigorous/cube/mid-isr-status/to-gone-410/page.tsx`
  - `apps/next/src/app/rigorous/next-cached-segments.ts` (`getCubeMisNotFoundTtlState`, `getCubeMisGone410State`)
  - `scripts/verify.mjs` (Check `#85`)
- **Analysis:**
  1. **Primary Failure (`RC-05` — Short-TTL `<Suspense>` `200 OK` Status Lock):** Under Next.js 16 `cacheComponents: true`, any `"use cache"` function with `expire < 300` (`revalidate: 1, expire: 1`) must be awaited inside `<Suspense>`. PPR flushes the static shell and HTTP `200 OK` headers immediately before evaluating the body; when the 1 s TTL expires and `notFound()` runs inside the suspended subtree, Next.js streams `not-found.tsx` UI under HTTP **`200 OK`** instead of **`404 Not Found`**.
  2. **Secondary Failure (`RC-06` — No Server Component `410 Gone` API):** The immediately following sub-case tests a cached `200` page transitioning mid-ISR to HTTP **`410 Gone`** (`/to-gone-410`). Next.js App Router pages (`page.tsx`) expose no `res.status(410)` API (`next/navigation` only offers `notFound()` and `redirect()`/`permanentRedirect()`).
  3. **Contrast with Dinou:** Dinou evaluates route-level `revalidate = 1` and `getContext().res.status(410)` before committing response headers, transitions non-200 outcomes to dynamic tombstones (`transitionPageToDynamicTombstone`), serves genuine HTTP `404` and `410` mid-ISR, and cleanly recovers back to cached `200 OK`.

---

### Check `#88` — `rigorous-cube-88-encoded-params` (Phase 8, Stage 2: Unicode, Spaces & Percent-Encoded Dynamic Parameters)

- **Observed Failure Output:**
  `Encoded SSR café/crème brûlée expected 200 + decoded params, got status=200`
- **Root Cause IDs:** `RC-07` *(Primary)*, `RC-04` *(Secondary)*
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/encoded-params/[category]/layout.tsx`
  - `apps/next/src/app/rigorous/cube/encoded-params/[category]/[slug]/page.tsx`
  - `apps/next/src/app/rigorous/cube/encoded-params/actions.ts`
  - `scripts/verify.mjs` (Check `#88`)
- **Analysis:**
  1. **Primary Failure (`RC-07` — Undecoded Percent-Encoded Runtime `params` & Tag Drift):** Requesting `GET /rigorous/cube/encoded-params/caf%C3%A9/cr%C3%A8me%20br%C3%BBl%C3%A9e` passes raw percent-encoded strings to `await params` (`category === "caf%C3%A9"`, `slug === "cr%C3%A8me%20br%C3%BBl%C3%A9e"`), contradicting the decoded UTF-8 strings from `generateStaticParams()` and causing tag/key drift (`enc-cat-caf%C3%A9` vs. `enc-cat-café`).
  2. **Secondary Failure (`RC-04` — No Relative `revalidatePath("./")`):** Next.js `revalidatePath("./")` does not resolve relative paths against the active request URL inside Server Actions.
  3. **Contrast with Dinou:** Dinou canonically decodes dynamic segments across SSG, ISG, SSR, all RSC endpoints, and `normalizeRevalidatePath()` (including relative `"./"`), with zero shadow cache directories.

---

### Check `#89` — `rigorous-cube-89-http-head-headers` (Phase 8, Stage 3: HTTP `HEAD` Semantics & Custom Headers)

- **Observed Failure Output:**
  `GET dynamic-vary missing Vary: Accept-Language, got "rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch, Accept-Encoding"`
- **Root Cause IDs:** `RC-10` *(Primary)*, `RC-06` *(Secondary)*
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/proxy.ts` (`res.headers.set("Vary", "Accept-Language")`)
  - `apps/next/src/app/rigorous/cube/http-head-headers/dynamic-vary/page.tsx`
  - `scripts/verify.mjs` (Check `#89`)
- **Analysis:**
  1. **Primary Failure (`RC-10` — `Vary` Header Clobbering):** Although `proxy.ts` sets `Vary: Accept-Language` on `/dynamic-vary`, App Router rendering unconditionally overwrites `Vary` with Next.js's internal RSC negotiation list (`"rsc, next-router-state-tree, ..."`), silently dropping `Accept-Language` instead of merging it.
  2. **Secondary Failure (`RC-06` — Missing Page `res.setHeader()` & `410` Status APIs):** App Router pages cannot set custom headers (`X-Cube-Page-Dyn`, `Vary`) directly from `page.tsx` and cannot return HTTP `410` on `HEAD /mid-isr-status/to-gone-410`.
  3. **Contrast with Dinou:** Dinou merges/preserves custom `Cache-Control`, `Vary`, and `X-*` headers from both `plugin.onRequest` and `getContext().res.setHeader()` across static, PPR, dynamic, and revalidated paths, and serves RFC 9110 empty-body `HEAD` responses across `200`, `404`, `410`, and `302` routes (without executing dynamic PPR holes).

---

### Check `#90` — `rigorous-cube-90-edge-races-slots-cache` (Phase 8, Stage 4: Edge Races, Multi-Slot Tags, Slot Edge Placements & `React.cache()`)

- **Observed Failure Output:**
  `not_found.tsx slot baseline expected 404 + slot seq 100, got status=404 seq=null`
- **Root Cause ID:** `RC-08`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/cube/edge-races/not-found.tsx`
  - `apps/next/src/app/rigorous/cube/edge-races/error.tsx`
  - `scripts/verify.mjs` (Check `#90`)
- **Analysis:**
  1. **Nested `not-found.tsx` Ignored on Unmatched URLs:** Requesting `GET /rigorous/cube/edge-races/missing-leaf` renders global `/_not-found` and bypasses `apps/next/src/app/rigorous/cube/edge-races/not-found.tsx` completely, because App Router only invokes nested `not-found.tsx` when a matched page explicitly calls `notFound()`.
  2. **Client-Only `error.tsx` Cannot Host Server Cache Slots:** Next.js enforces `"use client"` on every `error.tsx` boundary, making it structurally impossible to render a server-cached slot inside `error.tsx` and invalidate it via `revalidateTag()`.
  3. **Contrast with Dinou:** Dinou automatically resolves the nearest segment `not_found.tsx` on unmatched URLs and supports Server Component `error.tsx` boundaries, enabling `<DinouCacheSlot>` inside both `not_found.tsx` and `error.tsx`.

---

### Check `#91` — `rigorous-z-91-http-security` (Series Z, Tanda Z-A: HTTP Security & Hardening)

- **Observed Failure Output:**
  `CSRF spoofed X-Forwarded-Host must reject (>=400) without executing action: status=200, pingCount=3 (expected 2)`
- **Root Cause IDs:** `RC-09` *(Primary)*, `RC-10` *(Secondary)*
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/z/security/page.tsx`
  - `apps/next/src/app/rigorous/z/security/actions.ts`
  - `apps/next/public/z-range-sample.txt`
  - `scripts/verify.mjs` (Check `#91`)
- **Analysis:**
  1. **Primary Failure (`RC-09` — CSRF Bypasses & Open Redirects):**
     - **Spoofed `X-Forwarded-Host`:** Replaying a Server Action `POST` with `X-Forwarded-Host: evil.invalid` + `Origin: https://evil.invalid` against standalone `next start` blindly trusts `X-Forwarded-Host`, returns **`200 OK`**, and executes the mutation (`2 → 3`).
     - **`Sec-Fetch-Site: cross-site` Without `Origin`:** Omitting `Origin` while sending `Sec-Fetch-Site: cross-site` also returns **`200 OK`** and executes the mutation (`2 → 3`).
     - **Open Redirects (`//` and `/\`):** `redirect("//evil.invalid/pwn")` and `redirect("/\\evil.invalid/pwn")` cause direct external navigation instead of sanitizing protocol-relative / backslash payloads.
  2. **Secondary Failure (`RC-10` — HTTP `500` on `>1 MB` Body & Unsatisfiable `Range`):**
     - A `1.25 MB` Server Action payload is blocked from executing but returns HTTP **`500`** instead of RFC 9110 **`413 Payload Too Large`**.
     - `Range: bytes=99999-100000` on `public/z-range-sample.txt` (100 B) crashes with HTTP **`500`** instead of RFC 9110 **`416 Range Not Satisfiable`**.
  3. **Contrast with Dinou:** Dinou ignores untrusted `X-Forwarded-Host` unless `security.trustProxy: true` is set, rejects `Sec-Fetch-Site: cross-site` without `Origin`, sanitizes `//`, `/\`, and `javascript:` redirects to `/`, returns RFC **`413`** with `Connection: close` (RFC 9112 §9.6), and serves RFC **`206` / `416`** byte ranges cleanly.

---

### Check `#94` — `rigorous-z-94-env-secret-isolation` (Series Z, Tanda Z-B: Env & Secret Isolation in Production)

- **Observed Failure Output:**
  `SECRET LEAKED in SSR HTML (Pass B client SSR leaked Node process.env!): CANARY_PRIVATE_9F8E7D6C`
- **Root Cause ID:** `RC-11`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/.env`
  - `apps/next/src/app/rigorous/z/env-isolation/env-client.tsx`
  - `apps/next/src/app/rigorous/z/env-isolation/page.tsx`
  - `scripts/verify.mjs` (Check `#94`)
- **Analysis:**
  1. While `.next/static/` client bundles stay clean (and `.env` probes pass), Next.js evaluates `"use client"` components (`Z94EnvClient`) during SSR directly against Node.js's live `process.env`.
  2. Any direct, destructured, bracket, or aliased non-`NEXT_PUBLIC_*` lookup evaluates to the real server secret (`CANARY_PRIVATE_9F8E7D6C`, `CANARY_SECRET_1A2B3C`), leaking secrets directly into the SSR HTML response and triggering **`Minified React error #418`** when the browser hydrates `undefined`.
  3. **Contrast with Dinou:** Dinou's Dual-Engine compiles Pass B (`ssr-engine`) with `defineProcessEnvObject: true`, statically exposing only `DINOU_PUBLIC_*` keys to Client Component SSR (`0` secret leaks, `0` `#418` hydration errors) while Pass A Server Components retain full server `process.env` access.

---

### Check `#95` — `rigorous-z-95-router-ux-resilience` (Series Z, Tanda Z-B: Advanced Client Router UX & Resilience)

- **Observed Failure Output:**
  `Async <Suspense> #hash failed to scroll down to #z95-anchor-bottom (scrollY=0)`
- **Root Cause ID:** `RC-12`
- **Relevant Fixtures & Verification Code:**
  - `apps/next/src/app/rigorous/z/router-ux/tall-a/tall-a-client.tsx`
  - `apps/next/src/app/rigorous/z/router-ux/tall-b/page.tsx`
  - `apps/next/src/app/rigorous/z/router-ux/flaky/page.tsx`
  - `scripts/verify.mjs` (Check `#95`)
- **Analysis:**
  1. **No Deferred `#hash` Scroll Observer:** Next.js passes rapid slow-redirect cancellation, `scroll={false}`, and Back/Forward scroll restoration, but when soft-navigating to `/tall-b#z95-anchor-bottom` where the target anchor streams inside a `350 ms` `<Suspense>` boundary, App Router checks for the anchor synchronously on commit and never retries on DOM insertion, leaving `window.scrollY === 0`.
  2. **Mid-SPA `503` Causes Hard MPA Reload:** When the first soft-navigation fetch to `/flaky` returns HTTP `503`, App Router triggers a full browser MPA navigation, wiping in-memory SPA state (`window.__Z95_SPA_ALIVE__ === undefined`).
  3. **Contrast with Dinou:** Dinou's `scheduleHashScroll()` observes async `<Suspense>` insertions via a bounded `MutationObserver` and scrolls cleanly to `#z95-anchor-bottom`, and transient `503` fetches evict the failed entry in place so subsequent soft-navigations recover with SPA state intact.

---

### Check `#98` — `rigorous-z-98-storage-fault-tolerance` (Series Z, Tanda Z-C: Remote Storage Outage & Timeouts — `Dinou-Core`)

- **Observed Failure Output:**
  `built-in distributed storage adapters with per-operation timeout guards (RedisStorage, CloudflareKVStorage, DenoKVStorage) are not included in Next.js core — requires custom cacheHandlers`
- **Root Cause ID:** `RC-13` (`Dinou-Core` Scope)
- **Relevant Verification Code:** `scripts/verify.mjs` (Check `#98`)
- **Analysis:**
  1. Validates per-operation `timeoutMs` guards (aborting hung remote KV/Redis sockets cleanly), `ECONNREFUSED` graceful degradation to live SSR, and intermittent flap recovery across Dinou's built-in `RedisStorage`, `CloudflareKVStorage`, and `DenoKVStorage` adapters.
  2. Next.js core ships no built-in distributed storage adapters or timeout circuit-breakers; outage resilience requires authoring custom `cacheHandlers`.

---

### Check `#100` — `rigorous-z-100-http-etag-options-errtitle` (Series Z, Tanda Z-C: Static `ETag`/`304`, `OPTIONS` & `error.tsx` `<title>`)

- **Observed Failure Output:**
  `OPTIONS /z-range-sample.txt returned 500`
- **Root Cause IDs:** `RC-10` *(Primary)*, `RC-08` *(Secondary)*
- **Relevant Fixtures & Verification Code:**
  - `apps/next/public/z-range-sample.txt`
  - `apps/next/src/app/rigorous/z/err-title/a/page.tsx`
  - `apps/next/src/app/rigorous/z/err-title/crash/error.tsx`
  - `scripts/verify.mjs` (Check `#100`)
- **Analysis:**
  1. **Primary Failure (`RC-10` — `OPTIONS` on `public/` Static File Returns `500`):** Next.js passes `ETag`/`304` (0 B) and returns `405` on `OPTIONS /rigorous/z/err-title/a`, but sending `OPTIONS /z-range-sample.txt` crashes Next.js's static file handler with HTTP **`500 Internal Server Error`**.
  2. **Secondary Failure (`RC-08` — Client-Only `error.tsx` Duplicate `<title>`):** Because `error.tsx` must be `"use client"` and cannot export `metadata`, rendering `<title>Z100 Crash Recovery</title>` leaves the root layout's metadata `<title>` first in `<head>` (2 `<title>` elements), so `document.title` stays `"Next.js 16.4.6 · benchmark"` instead of updating to `"Z100 Crash Recovery"`.
  3. **Contrast with Dinou:** Dinou serves `ETag`/`304`, handles `OPTIONS` without `500`s, and cleanly hoists a single `<title>Z100 Crash Recovery</title>` from `error.tsx` (restoring `"Z100 Title A"` on `Back`).

---

## Consolidated Catalog of Unique Root Causes (`RC-01` – `RC-15`)

Although Next.js `16.4.6` fails **`34` deterministic checks** (`29` `1:1 Parity` + `5` `Dinou-Core`), every failure traces back to just **`15` distinct, singular underlying causes** (`12` architectural/protocol/runtime causes explaining all `29` `1:1 Parity` failures, plus `3` out-of-core infrastructure causes explaining all `5` `Dinou-Core` checks and Surfaces C/D of `#84`).

In fact, **a single architectural limitation (`RC-01`: route-wide `router.refresh()` with no page-only or slot-only refresh endpoint)** accounts for **`12` of the `34` total failures (`35.3%` overall; `41.4%` of all `1:1 Parity` failures)**, and together with its client slot-registry counterpart (`RC-02`), explains **`15` of the `29` `1:1 Parity` failures (`51.7%`)**.

### Quick-Reference Rollup Table

| Root Cause ID | Scope | Unique Singular Root Cause | Primary Failures | All Affected Checks (Primary + Secondary) |
|---|---|---|---|---|
| **`RC-01`** | `1:1 Parity` | Route-wide `router.refresh()` only (no page-only or isolated slot refresh endpoint) | **12** | **Primary (12):** `#24`, `#27`, `#33`, `#41`, `#44`, `#45`, `#56`, `#59`, `#60`, `#64`, `#70`, `#71` |
| **`RC-02`** | `1:1 Parity` | No client-side slot registry, `slotOverrideCache`, or per-slot LWW concurrency guard | **3** | **Primary (3):** `#29`, `#31`, `#65` |
| **`RC-03`** | `1:1 Parity` | No atomic last-known-good cache rollback when a slot throws during revalidation | **2** | **Primary (2):** `#53`, `#80` |
| **`RC-04`** | `1:1 Parity` | Coarse `revalidatePath()` (purges ancestor layouts & collides on 0-seg `[[...slug]]`) + no relative paths | **2** | **Primary (2):** `#79`, `#84` · **Secondary (1):** `#88` |
| **`RC-05`** | `1:1 Parity` | Rigid `"use cache"` boundaries (no mid-ISR dynamic bailout & short-TTL `<Suspense>` `200 OK` status lock) | **2** | **Primary (2):** `#83`, `#85` |
| **`RC-06`** | `1:1 Parity` | No Server Component response mutation API (`res.cookie()`, `res.setHeader()`, `res.status(410)`) | **1** | **Primary (1):** `#66` · **Secondary (2):** `#85`, `#89` |
| **`RC-07`** | `1:1 Parity` | Runtime `params` remain percent-encoded (`caf%C3%A9`), causing content & cache-tag drift | **1** | **Primary (1):** `#88` |
| **`RC-08`** | `1:1 Parity` | Nested `not-found.tsx` ignored on unmatched URLs + Client-only `error.tsx` (no server slots / duplicate `<title>`) | **1** | **Primary (1):** `#90` · **Secondary (1):** `#100` |
| **`RC-09`** | `1:1 Parity` | Standalone Server Action CSRF bypasses (`X-Forwarded-Host` spoof, missing-`Origin` `Sec-Fetch-Site`) & Open Redirects (`//`, `/\`) | **1** | **Primary (1):** `#91` |
| **`RC-10`** | `1:1 Parity` | HTTP protocol defects (`Vary` header clobbering; HTTP `500` on `>1 MB` body, `Range: 416`, and `OPTIONS` static file) | **2** | **Primary (2):** `#89`, `#100` · **Secondary (1):** `#91` |
| **`RC-11`** | `1:1 Parity` | Client Component Pass B SSR executes against live Node `process.env` (leaks private secrets + React `#418`) | **1** | **Primary (1):** `#94` |
| **`RC-12`** | `1:1 Parity` | Missing deferred `#hash` scroll observer for async `<Suspense>` + hard MPA reload on mid-SPA `503` | **1** | **Primary (1):** `#95` |
| **`RC-13`** | `Dinou-Core` | No built-in distributed KV/Redis adapters, timeout guards, or standalone out-of-band worker revalidation in core | **3** | **Primary (3):** `#63`, `#68`, `#98` · **Secondary (1):** `#84` *(Surfaces C & D)* |
| **`RC-14`** | `Dinou-Core` | `output: "export"` mutually exclusive with `cacheComponents`/PPR, `proxy.ts`, and Server Actions | **1** | **Primary (1):** `#74` |
| **`RC-15`** | `Dinou-Core` | No built-in standalone single-file binary compilation (`Node`/`Bun`/`Deno` compile with embedded 3D Cube assets) | **1** | **Primary (1):** `#78` |
| **Total** | — | **`15` unique root causes (`12` `1:1 Parity` + `3` `Dinou-Core`)** | **34** | **100% of all `34` deterministic failing checks covered** |

---

### Group A — Client Refresh, Slot Granularity & Cache Lifecycle (`17` primary checks)

#### `RC-01` — Route-Wide `router.refresh()` Only (No Surgical Page-Only or Isolated Slot Refresh Endpoint)
- **Root Cause:** Next.js App Router exposes only one client-side server-refresh primitive: `useRouter().refresh()`, which always re-renders the **entire active route tree** from the root segment downward. It lacks both a page-only refresh scope (distinct from layout refresh) and an isolated sub-tree/slot Flight endpoint (`/____rsc_slot____/<id>`). Whenever a page or `"use cache"` slot is refreshed live alongside a dynamic layout (`revalidate = 0`) or inside/beside a PPR dynamic `<Suspense>` hole, `router.refresh()` unconditionally re-executes every enclosing or sibling dynamic segment.
- **Affected Checks (`12` primary):**
  - Page-only vs. layout refresh scope (`2`): **`#24`**, **`#71`**
  - Isolated live / wildcard / tag-only slot refresh without re-executing enclosing dynamic layouts, dynamic pages, or PPR holes (`10`): **`#27`**, **`#33`**, **`#41`**, **`#44`**, **`#45`**, **`#56`**, **`#59`**, **`#60`**, **`#64`**, **`#70`**
- **Dinou Design:** Separate `/____rsc_page____`, `/____rsc_layout____`, and `/____rsc_slot____/<id>` endpoints allow `router.refresh()` (page-only), `router.refresh({ layout: true })`, and `refreshSlot()` to update only the exact targeted sub-tree with zero unintended re-execution of dynamic hosts.

#### `RC-02` — No Client-Side Slot Registry, Override Patch Cache, or Out-of-Order LWW Concurrency Guard
- **Root Cause:** Because Next.js models slot refreshes as server-side `updateTag()` + full-route `router.refresh()` without a client-side slot runtime:
  1. Concurrent slot refreshes have no per-slot monotonic generation token / `AbortController` or server LWW guard, allowing slow stale responses (`250 ms`) to overwrite faster newer ones (`10 ms`).
  2. Refreshing an unmounted sibling slot invalidates the client Router Cache globally instead of storing a lightweight patch in `slotOverrideCache`, forcing full route `_rsc` refetches upon returning to a cached static page.
  3. Wildcard refreshes (`updateTag("slot:*")`) have no client list of currently mounted slots, so they globally invalidate slots belonging to unmounted routes (`no_layout`/`reset_layout`), corrupting Browser `Back` history.
- **Affected Checks (`3` primary):** **`#29`**, **`#31`**, **`#65`**
- **Dinou Design:** Client-side mounted-slot registry, LRU-bounded `slotOverrideCache`, and per-slot monotonic LWW generation tracking + `AbortController` keep concurrent races, unmounted patches, and wildcard refreshes strictly bounded and deterministic.

#### `RC-03` — No Atomic Last-Known-Good Cache Rollback on Throw During Slot Revalidation
- **Root Cause:** When a `"use cache"` entry is invalidated (`updateTag` / `revalidateTag`) and throws an error during regeneration, Next.js evicts the previously valid cache entry and surfaces the runtime error into the nearest Error Boundary (on both live refresh and `F5` reload) rather than atomically falling back to the last-known-good cached payload.
- **Affected Checks (`2` primary):** **`#53`**, **`#80`**
- **Dinou Design:** Snapshots valid slot payloads (`slotBackups`) prior to regeneration and atomically restores the last-known-good cache entry whenever a slot throws, preserving DOM and persisted cache stability until recovery.

---

### Group B — Server Revalidation, `"use cache"` Boundaries & Response Mutation (`5` primary checks)

#### `RC-04` — Coarse `revalidatePath()` Invalidation (Purges Ancestor Layouts & Collides on Optional Catch-All) + No Relative Path Resolution
- **Root Cause:** Native Next.js `revalidatePath(leafPath)` invalidates the entire route tree including ancestor layouts (e.g., blasting `L1` when revalidating `L1 → dyn-l2 → L3 → Page`). Additionally, URL-based invalidation collides outer layouts with 0-segment optional catch-all `[[...slug]]/layout.tsx` segments sharing the exact same URL, and `revalidatePath()` does not resolve relative paths (`"./"`, `"../settings"`) against the active request URL.
- **Affected Checks (`2` primary, `1` secondary):**
  - **Primary:** **`#79`**, **`#84`** *(Surface B)*
  - **Secondary:** **`#88`** *(relative `revalidatePath("./")`)*
- **Dinou Design:** Leaf-scoped `revalidatePath()` preserves ancestor layouts, distinguishes outer vs. `[[...slug]]` segment storage keys, and normalizes query strings, hashes, trailing slashes, and relative `./`/`../` paths via `normalizeRevalidatePath()`.

#### `RC-05` — Strict `"use cache"` Boundary Restrictions (No Mid-ISR Dynamic Bailout & Short-TTL `<Suspense>` `200 OK` Status Lock)
- **Root Cause:** Next.js 16 `cacheComponents: true` enforces two rigid static/dynamic boundaries:
  1. Invoking dynamic request APIs (`headers()`, `cookies()`, `connection()`) inside a `"use cache"` function throws a runtime error instead of smoothly transitioning the route to live dynamic SSR on a later ISR regeneration.
  2. Short-TTL caches (`expire < 300`, e.g., `revalidate: 1, expire: 1`) must be wrapped inside `<Suspense>`, causing PPR to flush HTTP `200 OK` headers immediately; calling `notFound()` inside that suspended boundary mid-ISR can no longer change the HTTP status code from `200` to `404`.
- **Affected Checks (`2` primary):** **`#83`**, **`#85`**
- **Dinou Design:** Evaluates route-level TTL and dynamic bailout / tombstone transitions (`transitionPageToDynamic`, `transitionPageToDynamicTombstone`) before committing response headers, supporting both seamless mid-ISR static → dynamic bailout and genuine HTTP `404` status codes after 1 s TTL expiration.

#### `RC-06` — No Server Component Response Mutation API (`res.cookie()`, `res.setHeader()`, `res.status(410)`)
- **Root Cause:** Next.js App Router Server Components (`page.tsx`, layouts, and PPR dynamic holes) cannot mutate HTTP responses: `cookies().set()` throws outside Server Actions / Route Handlers, there is no `res.status(410)` primitive to emit custom non-200 status codes like `410 Gone`, and there is no `res.setHeader()` API to emit route-specific response headers directly from page logic.
- **Affected Checks (`1` primary, `2` secondary):**
  - **Primary:** **`#66`** *(cookie set inside PPR dynamic hole)*
  - **Secondary:** **`#85`** *(mid-ISR `410 Gone`)*, **`#89`** *(page `res.setHeader()` & `HEAD 410`)*
- **Dinou Design:** Exposes `getContext().res` (`status()`, `setHeader()`, `cookie()`) directly inside Server Components and PPR holes (with inline `document.cookie` flushing for post-shell-flush non-HttpOnly cookies).

---

### Group C — App Router Routing, Params & Error/Not-Found Boundaries (`2` primary checks)

#### `RC-07` — Undecoded Percent-Encoded Runtime `params` Causing Content & Cache-Key Drift
- **Root Cause:** Next.js App Router delivers raw percent-encoded strings (`"caf%C3%A9"`, `"cr%C3%A8me%20br%C3%BBl%C3%A9e"`) in runtime `await params`, contradicting the decoded UTF-8 values returned by `generateStaticParams()`. Any component or cache tag derived from `params` without manual `decodeURIComponent()` suffers rendered mismatches and tag/path invalidation drift.
- **Affected Checks (`1` primary):** **`#88`**
- **Dinou Design:** Canonically decodes dynamic route parameters across SSG, ISG, SSR, all RSC endpoints, and revalidation paths.

#### `RC-08` — Nested `not-found.tsx` Ignored on Unmatched URLs + Client-Only `error.tsx` Limitations
- **Root Cause:** Two structural App Router boundary constraints:
  1. Unmatched sub-paths inside a nested layout bypass that segment's `not-found.tsx` and fall back to global `/_not-found` unless a catch-all explicitly calls `notFound()`.
  2. Requiring `"use client"` on every `error.tsx` prevents hosting Server Component `"use cache"` slots inside error pages and prevents exporting `metadata` — so rendering React 19 `<title>` inside `error.tsx` leaves the root layout's metadata `<title>` first in `<head>` (duplicate `<title>` tags, `document.title` never updates).
- **Affected Checks (`1` primary, `1` secondary):**
  - **Primary:** **`#90`** *(nested `not-found.tsx` + Server Component slot in `error.tsx`)*
  - **Secondary:** **`#100`** *(duplicate `<title>` on `error.tsx`)*
- **Dinou Design:** Automatically resolves the nearest segment `not_found.tsx` on unmatched URLs, allows Server Component `error.tsx` boundaries hosting `<DinouCacheSlot>`, and cleanly hoists a single `<title>` from `error.tsx`.

---

### Group D — Standalone HTTP Protocol, Security & SSR Secret Isolation (`4` primary checks)

#### `RC-09` — Standalone Server Action CSRF Bypasses & Unsanitized Open Redirects
- **Root Cause:** In default standalone `next start` deployments, Next.js blindly trusts client-supplied `X-Forwarded-Host` during Server Action Origin checks, permits `Sec-Fetch-Site: cross-site` Server Action `POST`s when `Origin` is omitted (executing mutations with `200 OK`), and does not sanitize protocol-relative (`//evil.invalid`) or backslash (`/\evil.invalid`) payloads passed to `redirect()`.
- **Affected Checks (`1` primary):** **`#91`**
- **Dinou Design:** Ignores `X-Forwarded-Host` unless `security.trustProxy: true` is opted in, enforces Fetch Metadata (`Sec-Fetch-Site: cross-site`) rejection even without `Origin`, and normalizes `//`, `/\`, and `javascript:` redirects safely to `/`.

#### `RC-10` — HTTP Protocol Compliance Defects (`Vary` Clobbering & `500` Crashes on `>1 MB` Body, `Range: 416`, `OPTIONS` Static Files)
- **Root Cause:** Next.js's built-in HTTP server unconditionally overwrites custom `Vary` headers (e.g., `Vary: Accept-Language` from `proxy.ts`) with its internal RSC negotiation header list, returns HTTP `500` instead of RFC 9110 `413 Payload Too Large` on oversized Server Action payloads, and crashes with HTTP `500` on `public/` static files when given an unsatisfiable `Range` header (expected `416`) or an `OPTIONS` request.
- **Affected Checks (`2` primary, `1` secondary):**
  - **Primary:** **`#89`** *(`Vary` clobber)*, **`#100`** *(`OPTIONS` static file `500`)*
  - **Secondary:** **`#91`** *(`>1 MB` body `500` & unsatisfiable `Range` `500`)*
- **Dinou Design:** Preserves/merges custom `Vary` headers, returns RFC `413` with `Connection: close` (RFC 9112 §9.6) on oversized bodies, returns RFC `206` / `416` on byte-range requests, and handles `OPTIONS` without `500` crashes.

#### `RC-11` — Client Component Pass B SSR Evaluates Against Live Node `process.env`
- **Root Cause:** During SSR of `"use client"` components, Next.js runs them directly against Node.js's live `process.env` rather than a public-only compile-time object. Any direct, destructured, bracket, or aliased non-`NEXT_PUBLIC_*` lookup leaks live server secrets directly into initial SSR HTML and causes React `#418` hydration mismatches when the browser evaluates `undefined`.
- **Affected Checks (`1` primary):** **`#94`**
- **Dinou Design:** Dual-Engine Pass B (`ssr-engine`) compiles with `defineProcessEnvObject: true`, statically restricting Client Component SSR `process.env` to `DINOU_PUBLIC_*` keys only (`0` leaks, `0` `#418`).

---

### Group E — Client Router UX & Mid-SPA Failure Resilience (`1` primary check)

#### `RC-12` — Missing Deferred `#hash` Scroll Observer for Async `<Suspense>` & Hard MPA Reload on Mid-SPA `503`
- **Root Cause:** App Router checks for `#hash` targets synchronously on navigation commit and never observes subsequent async `<Suspense>` DOM insertions (leaving `scrollY = 0`), and handles transient mid-SPA `503` fetch failures by falling back to a hard MPA browser reload that wipes all in-memory SPA state.
- **Affected Checks (`1` primary):** **`#95`**
- **Dinou Design:** Uses a bounded `MutationObserver` (`scheduleHashScroll()`) to scroll to `#hash` anchors once async `<Suspense>` / PPR holes commit, and recovers in-place from transient mid-SPA `503` failures without wiping SPA state.

---

### Group F — Core-Included Infrastructure & Deployment Modes Outside Next.js Core (`5` `Dinou-Core` primary checks)

#### `RC-13` — No Built-In Distributed Storage Adapters, Timeout Guards, or Standalone Out-of-Band Worker Revalidation in Core (`Dinou-Core`)
- **Root Cause:** Next.js core ships only a local in-memory/filesystem cache handler and couples `revalidateTag`/`revalidatePath` to an active Next.js HTTP request ALS store. Built-in distributed adapters (`CloudflareKVStorage` with per-request `IoContext` & `waitUntil`, `DenoKVStorage` with `>16 KB` chunking, multi-pod `RedisStorage`), per-operation storage timeout/outage degradation guards, and standalone out-of-band worker process revalidation are not included in Next.js core.
- **Affected Checks (`3` primary `Dinou-Core`, `1` secondary):**
  - **Primary (`Dinou-Core`):** **`#63`**, **`#68`**, **`#98`**
  - **Secondary:** **`#84`** *(Surfaces C & D: standalone worker & distributed KV/Redis sync)*
- **Dinou Design:** Ships first-party `FileSystemStorage`, `RedisStorage`, `CloudflareKVStorage`, and `DenoKVStorage` adapters with built-in timeout guards, cross-pod tombstones, and standalone out-of-band worker revalidation APIs out of the box.

#### `RC-14` — Mutually Exclusive Static Export (`output: "export"`) vs. Dynamic/PPR/Proxy/Actions (`Dinou-Core`)
- **Root Cause:** Next.js `output: "export"` is globally incompatible with `cacheComponents: true` (PPR), `proxy.ts`, and Server Actions, preventing exporting static 3D Cube topologies to zero-logic static hosts from an app that also uses PPR or Server Actions.
- **Affected Checks (`1` primary `Dinou-Core`):** **`#74`**
- **Dinou Design:** `dinou export-static` cleanly exports static topologies (route groups, `[[...slug]]`, baked `<DinouCacheSlot>`, `reset_layout`, `no_layout`) with zero leaked server metadata directly from `.dinou/dist2` / `.dinou/dist3`.

#### `RC-15` — No Built-In Standalone Single-File Binary Compilation (`Node` / `Bun` / `Deno` Compile) (`Dinou-Core`)
- **Root Cause:** Next.js `output: "standalone"` produces a directory tree requiring an external Node runtime and files on disk; Next.js core does not support compiling self-contained single-file executables with embedded 3D Cube `.rsc`/HTML/slot assets bootable from an empty working directory across Node, Bun, and Deno.
- **Affected Checks (`1` primary `Dinou-Core`):** **`#78`**
- **Dinou Design:** First-class `Node`, `Bun`, and `Deno` build targets compile directly into standalone single-file executables serving embedded 3D Cube topologies cleanly from an empty `cwd`.
