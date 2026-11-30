# Dinou v10.0.10 Regression Brief (`Check #87`) — Unified Client Router Cache Policy (`dynamic` / `ppr` Volatility & Static ISR Client TTL)

> **Audience:** `dinou-e2e` Agent (TDD reproduction, regression test authoring, and core fix verification for Dinou `10.0.10`)  
> **Discovered In:** `dinou-benchmark` Phase 8 — **Check `#87`** (`rigorous-cube-87-router-coherence`) against Dinou `10.0.9` (Node.js AOT Dual-Bundle)  
> **Files Affected:** `dinou/core/handler.js`, `dinou/core/client.jsx`, `dinou/core/client-webpack.jsx`

---

## 1. Executive Summary of the Bug

On Dinou `10.0.9`, client-side router caching (`pageCache` / `layoutCache`) suffered from two coherence gaps on forward `<Link>` navigations (without `fresh`):

1. **Dynamic routes stayed frozen in `pageCache` / `layoutCache` (`A → B → A`):**
   - Whether a route became dynamic explicitly (`export const revalidate = 0;`) or implicitly (via `cookies()`, `headers()`, or an un-suspended `<DinouCacheSlot revalidate={0}>` outside PPR), `dinou/core/client.jsx` and `dinou/core/client-webpack.jsx` explicitly removed `"dynamic"` from `volatilePageCacheKeys` / `volatileLayoutCacheKeys` and only marked `"ppr"` as volatile.
   - Visiting `dyn-c` (`100`) → `static-b` → mutating server state to `876` → clicking normal `<Link href="/.../dyn-c">` rendered stale **`100`** indefinitely until hard reload or `<Link fresh>`, contradicting PPR's automatic re-visit freshness and `y-phase8-cube-tests.md` Check `#87`.
   - Initial inline SSR hydration (`window.__DINOU_INLINE_RSC__ = true`) also ignored `"dynamic"` for pages and had no layout cache mode bootstrap at all.

2. **Static ISR routes (`revalidate = N >= 1`) never expired in client `pageCache` / `layoutCache`:**
   - `pageCache` and `layoutCache` only evicted by LRU count (`50` entries) or same-tab Server Function `X-Dinou-Revalidated` headers.
   - Visiting `/rigorous/hs/ttl-page` (`revalidate = 1`) → `/rigorous/hs` → waiting `> 1s` (after the server regenerated `879`) → clicking normal `<Link href="/rigorous/hs/ttl-page">` served stale **`100`** forever in a long-lived tab.

---

## 2. Exact Root Cause in Dinou `10.0.9`

In both `dinou/core/client.jsx` and `dinou/core/client-webpack.jsx`:

```js
// Dinou 10.0.9 — lines 911, 1016–1021, 1214–1219
if (initPageMode === "ppr") {
  volatilePageCacheKeys.add(url); // ❌ Ignored "dynamic" and ISR revalidate TTL
}

const cacheMode = (res.headers.get("x-dinou-cache-mode") || "").toLowerCase();
if (cacheMode === "ppr") {
  volatilePageCacheKeys.add(url);
} else if (cacheMode === "static" || cacheMode === "dynamic") {
  volatilePageCacheKeys.delete(url); // ❌ Froze dynamic routes in pageCache!
}
```

And `dinou/core/handler.js` did not transmit the route's numeric `revalidate` TTL (`X-Dinou-Revalidate`) on `/____rsc_page____` / `/____rsc_layout____` or during initial inline SSR hydration (`window.__DINOU_PAGE_REVALIDATE__` / `window.__DINOU_LAYOUT_REVALIDATE__`).

---

## 3. Unified Fix (`revalidate` as Single Source of Truth)

No magic constants and no split behavior between explicit `revalidate = 0` and implicit dynamic bailout. The policy uses `X-Dinou-Cache-Mode` (`"static" | "ppr" | "dynamic"`) plus numeric `X-Dinou-Revalidate: <N>` (for finite static ISR `N >= 1`):

| Server Route / Segment Mode | Headers / Inline Bootstrap | Forward `<Link>` / `router.push()` | `<Link fresh>` | `Back` / `Forward` (`popstate`) |
|---|---|---|---|---|
| **`dynamic`** (`revalidate = 0` **or** implicit bailout via `cookies()`/`headers()`/`slot revalidate={0}` outside PPR) | `X-Dinou-Cache-Mode: dynamic` | **Always fresh** (volatile; layouts refresh only on `nextLayoutKey !== prevLayoutKey`) | Always fresh | Instant from cache |
| **`ppr`** (`ppr = true`) | `X-Dinou-Cache-Mode: ppr` | **Always fresh** (dynamic holes live; static shell cached on server) | Always fresh | Instant from cache |
| **`static` ISR** (`revalidate = N >= 1`) | `X-Dinou-Cache-Mode: static`<br>`X-Dinou-Revalidate: N` | **Cached for `N` seconds** (`0` reqs within window; fresh fetch once `Date.now() >= expiresAt`) | Bypasses cache immediately within window | Instant from cache |
| **`static` permanent** (`revalidate = false` / omitted, no bailout) | `X-Dinou-Cache-Mode: static` | **Cached indefinitely** until LRU (50), same-tab `X-Dinou-Revalidated`, or `<Link fresh>` | Bypasses cache immediately | Instant from cache |
| **Static Export (`export-static`)** | `window.__DINOU_STATIC_EXPORT__ = true` | Cached indefinitely (no ISR server) | N/A | Instant from cache |

### 3.1 `dinou/core/handler.js`
1. **RSC endpoints (`/____rsc_page____` & `/____rsc_layout____`):**
   - Compute `resolvedRscRevalidate`: for pages, `pageConfig?.revalidate >= 1 ? pageConfig.revalidate : null`; for layouts, minimum finite `revalidate >= 1` across `perimeterLayoutChain` (or `layoutConfig?.revalidate`).
   - Whenever `X-Dinou-Cache-Mode` is `"static"` (all 4 static cache-hit branches + the live-render fallback), also emit `X-Dinou-Revalidate: String(resolvedRscRevalidate)` when non-null.
2. **Initial inline SSR bootstrap (`canUseInlineRsc`):**
   - Track `layoutMinRevalidate` while evaluating `activeLayoutsForRoute`.
   - Compute `isPageOwnDynamic = Boolean(pageDynamicStateRef.value || isDynamicConfig || (!shouldCacheISG && !hasDynamicLayoutConfig))` so a dynamic ancestor layout does **not** falsely classify a static child page as `"dynamic"`.
   - Emit `window.__DINOU_PAGE_CACHE_MODE__`, `window.__DINOU_LAYOUT_CACHE_MODE__`, `window.__DINOU_PAGE_REVALIDATE__`, and `window.__DINOU_LAYOUT_REVALIDATE__`.

### 3.2 `dinou/core/client.jsx` & `dinou/core/client-webpack.jsx` (Identical in Both)
1. Add `pageCacheExpiresAt = new Map()` and `layoutCacheExpiresAt = new Map()`, cleaned alongside `volatilePageCacheKeys` / `volatileLayoutCacheKeys` on LRU eviction (`setBoundedPageCache` / `setBoundedLayoutCache`) and `invalidateClientRouterCache()`.
2. Add unified helpers `applyPageCachePolicy(url, rawMode, rawRevalidate)` and `applyLayoutCachePolicy(cacheKey, rawMode, rawRevalidate)`:
   - No-op in `isStaticExportMode()`.
   - If `mode === "ppr" || mode === "dynamic"` → add to `volatile*CacheKeys`, delete from `*CacheExpiresAt`.
   - If `mode === "static"` → delete from `volatile*CacheKeys`; if `Number(rawRevalidate) >= 1`, store `Date.now() + secs * 1000` in `*CacheExpiresAt`, else delete from `*CacheExpiresAt`.
3. Call `applyPageCachePolicy` / `applyLayoutCachePolicy` on both initial inline hydration (`consumeInlineRscResponse("P" | "L")`) and RSC fetch responses (`res.headers.get("x-dinou-cache-mode")`, `res.headers.get("x-dinou-revalidate")`).
4. In `navigate()` (forward navigation only — leaving `onPopState` untouched for instant `Back`/`Forward`):
   - Evict page entry when `options.fresh || isVolatilePage || isExpiredPage`.
   - Evict layout entry when `nextLayoutKey !== prevLayoutKey && (volatileLayoutCacheKeys.has(nextLayoutCacheKey) || isExpiredLayout)`.

---

## 4. TDD Reproduction Recipe for `dinou-e2e`

Run across **Esbuild, Rollup, and Webpack** and across **Chromium, Firefox, and WebKit**:

### Assertions
1. **Explicit `revalidate = 0` page forward re-visit (`C → B → C`):**
   - Start at `/static-b`, click normal `<Link href="/.../dyn-c">` → renders `100`; verify `/____rsc_page____/.../dyn-c` returns `X-Dinou-Cache-Mode: dynamic`.
   - Click `<Link href="/.../static-b">`, mutate `dynCSeq = 876` out-of-band (no Server Function invalidation), click normal `<Link href="/.../dyn-c">` → **RED on `10.0.9` (`100`), GREEN on `10.0.10` (`876`)**.
2. **Implicit dynamic bailout page (`cookies()` / `headers()` without `revalidate = 0`):**
   - Same `A → B → A` forward `<Link>` loop renders fresh data on return, proving zero inconsistency between explicit `revalidate = 0` and implicit dynamic bailout.
3. **Initial SSR inline hydration → away → back (`SSR dyn-c → B → dyn-c`):**
   - `page.goto("/.../dyn-c")` (`100`) → click `<Link href="/.../static-b">` → mutate `dynCSeq = 877` → click normal `<Link href="/.../dyn-c">` → renders **`877`**.
4. **Explicit `revalidate = 0` layout re-entry (`dyn-sub/leaf → static-b → dyn-sub/leaf`):**
   - Visit `dyn-sub/leaf` (`100`) → navigate outside to `static-b` → mutate `dynSubL2Seq = 878` → navigate back to `dyn-sub/leaf` → `L2` renders **`878`** (while sibling navigation *inside* `dyn-sub` keeps `L2` mounted!).
5. **Client-side static ISR TTL expiration (`revalidate = 1`):**
   - Verify `/____rsc_page____/.../static-b` (`revalidate = 3600`) returns `X-Dinou-Cache-Mode: static` and `X-Dinou-Revalidate: 3600`.
   - Visit `/rigorous/hs/ttl-page` (`revalidate = 1`, `seq = 100`) → soft-nav to `/rigorous/hs` → mutate `hsTtlPageOnlySeq = 879` → wait `1250ms` → click normal `<Link href="/rigorous/hs/ttl-page">` (NO `fresh`!) → **RED on `10.0.9` (`100`), GREEN on `10.0.10` (`879`)**.
6. **Non-regression assertions:**
   - **Static `<Link>` vs `<Link fresh>` within TTL (Check `#23`):** On a `revalidate = 3600` route (`sibling-a`), out-of-band server revalidation to `260` serves **`100`** with `0` requests on normal `<Link>` within the 3600s window, while `<Link fresh>` fetches **`260`**.
   - **Unmounted `<DinouCacheSlot>` refresh + `slotOverrideCache` on static page (Check `#31`):** On a pure static `revalidate = 3600` page containing a cached `<DinouCacheSlot revalidate={3600}>` (Page B), refreshing its slot while unmounted on Page A and returning via normal `<Link>` serves host **`100`** with `0` page RSC fetches and applies slot override **`410`**.
   - **History `Back` / `Forward` (`popstate`):** Navigating `dyn-c (876) → static-b` and calling `page.goBack()` restores `dyn-c` cleanly from cache with zero hydration/router errors.

> **Migration Note for `dinou-e2e` Legacy Tests:** If any pre-Phase-8 test in `dinou-e2e` asserted client `pageCache` deduplication (`<Link>` serving stale V1 vs `<Link fresh>` fetching V2) on a dynamic route (either `revalidate = 0` or a non-PPR page with an implicit dynamic bailout such as `<DinouCacheSlot revalidate={0}>` or `cookies()`), update that test to target a pure static/ISR route (`revalidate = 3600` or `false`, matching Checks `#23` and `#31`), because dynamic routes now consistently deliver fresh data on forward `<Link>` navigations.

---

## 5. Verification Evidence in `dinou-benchmark`

- `node scripts/verify.mjs --only=dinou --skip-build --checks=23,31,87` → **`3 / 3` (100% PASS)**
- `node scripts/verify.mjs --only=dinou --skip-build --checks=87-90` → **`4 / 4` (100% PASS)**
- `node scripts/verify.mjs --only=dinou --skip-build --checks=1-90` → **`90 / 90` (100% PASS)** — zero hydration errors, zero router errors, 0 `export-static` internal leaks (`#74`), and 3/3 compiled standalone Node/Bun/Deno binaries passing (`#78`).
