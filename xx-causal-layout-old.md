# Dinou v10.0.10 Regression Brief (`Check #81`) — Missing Causal `_old` Layout Snapshot (`shell.layout.own._old.json`) Under Dynamic Ancestors

> **Audience:** `dinou-e2e` Agent (TDD reproduction, regression test authoring, and core fix verification for Dinou `10.0.10`)  
> **Discovered In:** `dinou-benchmark` Phase 6 — **Check `#81`** (`rigorous-cube-81-reval-layout-page`) against Dinou `10.0.9` (Node.js AOT Dual-Bundle)  
> **Files Affected:** `dinou/core/cache-revalidate.js`, `dinou/core/layout-composition.js`, `dinou/core/handler.js`, `dinou/core/storage-adapter.js`

---

## 1. Executive Summary of the Bug

On Dinou `10.0.9` in production mode (`NODE_ENV=production`), consider an asymmetric 3D Caching Cube route containing a **static or PPR layout underneath a dynamic ancestor**:

- `L1` (`ppr = true`, `revalidate = 3600`)
- `L2` (`revalidate = 0` — **Dynamic!**)
- `L3` (`ppr = true`, `revalidate = 3600` — Static PPR underneath Dynamic `L2`)
- `Page` (`ppr = true`, `revalidate = 3600`)

Suppose the route is cached at version **`V1`** (`L3 = 853`, `Page = 854`, `layout.metadata.json.generatedAt = T1_layout`, `metadata.json.generatedAt = T1_page`), and then `revalidateLayout("/.../dyn-l2/l3")` + `revalidatePage("/.../dyn-l2/l3")` advance the server to version **`V2`** (`L3 = 860`, `Page = 861`, `generatedAt = T2 > T1`).

When a client hydrating **`T1`** requests the causal RSC payloads carrying `?____build_id____=T1`:

- `GET /____rsc_page____/.../dyn-l2/l3?____build_id____=T1_page` → **200 OK**, returns causal **`V1` (`854`)** from `shell.page._old.json` / `page._old.rsc` *(worked)*.
- `GET /____rsc_layout____/.../dyn-l2/l3?____build_id____=T1_layout` → **200 OK**, **BUG: returns `V2` (`860`) instead of causal `V1` (`853`)!**

Any client falling back to a `/____rsc_layout____?____build_id____=T1` wire fetch during an overlapping layout revalidation on a route with a dynamic ancestor receives mismatched `V2` layout JSX against `V1` SSR HTML, risking a React `#418` hydration mismatch.

---

## 2. Exact Root Cause Analysis

### Defect 1 — `revalidateLayout()` never backed up `shell.layout.own.json` (`dinou/core/cache-revalidate.js`)

For a static layout underneath a dynamic ancestor (`hasDynAncestor === true` at `cache-revalidate.js:2002–2011`), `revalidateLayout()` correctly avoids writing a combined `layout.rsc` or `shell.layout.json` (which would illegally freeze Dynamic `L2`) and persists **only** that level's isolated own fragment (`shell.layout.own.json`, via `pendingShellLayoutOwnJson`).

However, the `_old` snapshot backup blocks in `revalidateLayout()` only backed up `layout._old.rsc` and `shell.layout._old.json`:

```js
// Dinou 10.0.9 (BUGGY — lines 2176–2186, and similarly on bailout/404 lines 2102–2141)
if (cached && cached.content) {
  await storage.set(layoutOldRscKey, cached.content);
}
if (pendingShellLayoutJson) {
  const prevShellLayout = await readEdgeStorageOrAsset(storage, shellLayoutKey);
  if (prevShellLayout && prevShellLayout.content) {
    await storage.set(shellLayoutOldKey, prevShellLayout.content);
  }
}
// ❌ pendingShellLayoutOwnJson was NEVER backed up to shell.layout.own._old.json!
```

Because both `cached` (`layout.rsc`) and `pendingShellLayoutJson` (`shell.layout.json`) are `null` for `L3` under Dynamic `L2`, **zero `_old` layout snapshot existed in storage** after `L3` revalidated from `V1` to `V2`.

### Defect 2 — Own-fragment composition & hole splicing ignored `____build_id____` (`dinou/core/layout-composition.js`)

Both `composeLayoutChainFromOwnFragments()` and `spliceSingleLayoutOwnHoles()` unconditionally read `${key}/shell.layout.own.json`:

- Neither function accepted a `causalBuildId` (or `useOldOwn`) option.
- Neither function compared `Number(causalBuildId) < Number(lMeta.generatedAt)` to load `${key}/shell.layout.own._old.json`.
- If a static layout transitioned mid-ISR to `lMeta.dynamic === true` after `T1`, both functions immediately returned `null` instead of serving `shell.layout.own._old.json`.

### Defect 3 — `/____rsc_layout____` dynamic-ancestor branches in `dinou/core/handler.js`

In `dinou/core/handler.js`, when `/____rsc_layout____/.../dyn-l2/l3?____build_id____=T1` arrived:

1. Because `L3`'s `layout.metadata.json` has `hasDynamicAncestor: true`, line `3314` set `dynamicState.value = true`.
2. In the PPR branch (`lines 3864–4115`), `shell.layout._old.json` and `layout._old.rsc` did not exist (`null`), so control fell through to line `4038`, which called `spliceSingleLayoutOwnHoles()` and `composeLayoutChainFromOwnFragments()` **without** forwarding `internalBuildId` / `isOld`.
3. In the non-PPR dynamic-ancestor branch (`lines 4123–4334`) — ALSO reached when **ancestor `L1`** revalidated (`T1 < L1.generatedAt`) while leaf `L3` did not (`T1 === L3.generatedAt`, so `internalBuildId < currentGeneratedAt` was `false`)! — control did not forward `causalBuildId`, **and** lines `4194–4256` could trigger eager TTL/slot revalidation synchronously during initial causal hydration!

### Defect 4 — Storage adapter layout-key classification (`dinou/core/storage-adapter.js`)

`FileSystemStorage.get()`, `FileSystemStorage.set()`, `CloudflareKVStorage._companionMetaKey()`, and `readDist2Fallback()` explicitly enumerate layout artifact names (`layout.rsc`, `layout._old.rsc`, `shell.layout.json`, `shell.layout.own.json`, `shell.layout._old.json`). Adding `shell.layout.own._old.json` requires classifying it alongside those keys so companion metadata (`layout.metadata.json`) and fallback hydration work identically across Node FS, Cloudflare KV, Redis, and Deno KV.

### Why Earlier Causal `_old` Tests Missed This Bug
- Earlier tests targeted flat or all-static layout chains (`L1(S) → L2(S)`), which DO persist `layout._old.rsc` and `shell.layout._old.json`.
- Initial browser SSR on Dinou `10.0.9` inlines RSC (`window.__DINOU_INLINE_RSC__ = true`), hiding wire-fetch `/____rsc_layout____?____build_id____=T1` regressions on dynamic-ancestor routes unless probed explicitly via HTTP or fallback fetch.

---

## 3. Minimal Reproduction (Exact Check `#81` Setup)

### 3.1. Route Tree (`L1(S/PPR) → Dyn L2(0) → L3(S/PPR) → Page(PPR)`)

1. **`triple-asym/layout_functions.ts`**: `export const ppr = true; export const revalidate = 3600; export const getCacheTags = () => ["cube-ta-l1"];`
2. **`triple-asym/layout.tsx`**: Static PPR shell rendering `#cube-ta-l1-shell-seq`, a `<DinouCacheSlot revalidate={3600}>`, and a `<Suspense>` dynamic hole.
3. **`triple-asym/dyn-l2/layout_functions.ts`**: `export const revalidate = 0;` (Dynamic `L2`).
4. **`triple-asym/dyn-l2/layout.tsx`**: Dynamic host rendering `#cube-ta-dyn-l2-host-seq` + a cached `<DinouCacheSlot revalidate={3600}>`.
5. **`triple-asym/dyn-l2/l3/layout_functions.ts`**: `export const ppr = true; export const revalidate = 3600; export const getCacheTags = () => ["cube-ta-l3"];`
6. **`triple-asym/dyn-l2/l3/layout.tsx`**: Static PPR shell rendering `#cube-ta-l3-shell-seq`, a `<DinouCacheSlot id="cube-ta-l3-slot" tags={["cube-ta-l3-slot-tag"]} revalidate={3600}>`, and a `<Suspense>` dynamic hole (`void ctx?.req?.headers?.["user-agent"]`).
7. **`triple-asym/dyn-l2/l3/page_functions.ts`**: `export const ppr = true; export const revalidate = 3600; export const getCacheTags = () => ["cube-ta-page"];`
8. **`triple-asym/dyn-l2/l3/page.tsx`**: Static PPR shell rendering `#cube-ta-page-shell-seq` + `<DinouCacheSlot>` + `<Suspense>` dynamic hole.

### 3.2. Triggering the Failure (Production Build)

```js
// 1. Put server at V1: L3 = 853, Page = 854
await mutateState({ cubeTaL3ShellSeq: 853, cubeTaPageShellSeq: 854 });
await revalidateLayout("/rigorous/cube/triple-asym/dyn-l2/l3");
await revalidatePage("/rigorous/cube/triple-asym/dyn-l2/l3");

// 2. Capture exact V1 generatedAt timestamps (what Tab A received as __DINOU_BUILD_ID__ at V1)
const l3MetaV1 = JSON.parse(
  await readFile(".dinou/dist2/rigorous/cube/triple-asym/dyn-l2/l3/layout.metadata.json", "utf8")
);
const pageMetaV1 = JSON.parse(
  await readFile(".dinou/dist2/rigorous/cube/triple-asym/dyn-l2/l3/metadata.json", "utf8")
);
const v1LayoutBuildId = String(l3MetaV1.generatedAt);
const v1PageBuildId = String(pageMetaV1.generatedAt);

// 3. Advance server to V2: L3 = 860, Page = 861
await mutateState({ cubeTaL3ShellSeq: 860, cubeTaPageShellSeq: 861 });
await revalidateLayout("/rigorous/cube/triple-asym/dyn-l2/l3");
await revalidatePage("/rigorous/cube/triple-asym/dyn-l2/l3");

// 4. Probe causal _old endpoints (?____build_id____=T1) vs fresh endpoints (no buildId)
const oldPage = await (await fetch(`${base}/____rsc_page____/rigorous/cube/triple-asym/dyn-l2/l3?____build_id____=${v1PageBuildId}`)).text();
const freshPage = await (await fetch(`${base}/____rsc_page____/rigorous/cube/triple-asym/dyn-l2/l3`)).text();
const oldLayout = await (await fetch(`${base}/____rsc_layout____/rigorous/cube/triple-asym/dyn-l2/l3?____build_id____=${v1LayoutBuildId}`)).text();
const freshLayout = await (await fetch(`${base}/____rsc_layout____/rigorous/cube/triple-asym/dyn-l2/l3`)).text();

// On Dinou 10.0.9 (before fix):
//   oldPage   -> contains "854" and NOT "861"  (PASS)
//   oldLayout -> contains "860" instead of "853" (FAIL!)
// Expected (after fix):
assert(oldPage.includes("854") && !oldPage.includes("861"));
assert(freshPage.includes("861"));
assert(oldLayout.includes("853") && !oldLayout.includes("860"));
assert(freshLayout.includes("860"));
```

### 3.3. Additional Edge Cases to Cover in `dinou-e2e`

1. **Non-PPR Static `L3` under Dynamic `L2` (`L1(S, ppr=false) → L2(D) → L3(S, ppr=false)`):**
   - Exercises the `else` (`dynamicState.value && !isRoutePpr`) branch in `handler.js:4123–4334` + `composeLayoutChainFromOwnFragments({ causalBuildId })`.
   - Assert `?____build_id____=T1` serves `L3 = V1` (and does NOT trigger eager TTL/slot revalidation!), while fresh serves `V2`.
2. **Ancestor `L1` revalidates while leaf `L3` stays unchanged (`T1 < L1.generatedAt`, `T1 === L3.generatedAt`):**
   - Because `currentGeneratedAt` equals `L3.generatedAt === T1`, `Number(internalBuildId) < Number(currentGeneratedAt)` is `false` — exercising `handler.js:4123` even on a PPR route!
   - Assert `?____build_id____=T1` serves `L1 = V1` (from `L1/shell.layout.own._old.json`) + live `L2` + `L3 = V1` (from `L3/shell.layout.own.json`), while fresh serves `L1 = V2`.
3. **Mid-ISR dynamic/redirect/404 transition of `L3` under Dynamic `L2`:**
   - Revalidate `L3` after flipping a flag causing `L3` (or its `layout_functions.getProps`) to bail out / redirect (`lMeta.dynamic = true`, `generatedAt = T2 > T1`).
   - Assert `L3/shell.layout.own._old.json` is preserved before `L3/shell.layout.own.json` is deleted, and `?____build_id____=T1` still returns causal `V1` (`200 OK`, no redirect header mutated on `res`), while fresh requests execute dynamically / redirect!
4. **Static Export Hygiene (`dinou export-static`):**
   - After triggering `revalidateLayout()` (which creates `shell.layout.own._old.json` in `.dinou/dist2`), run `dinou export-static` and assert zero `shell.layout.own._old.json` or `shell.layout._old.json` files are copied into `out/`.
5. **Distributed Storage Parity (`CloudflareKVStorage`, `RedisStorage`, `DenoKVStorage`):**
   - Verify `shell.layout.own._old.json` is stored/retrieved across cold isolates/pods and classified under `layout.metadata.json` (never `metadata.json`).

---

## 4. Applied Core Fix (Dinou `10.0.10`)

### 4.1. `dinou/core/cache-revalidate.js` (`revalidateLayout`)

1. Define `shellLayoutOwnOldKey` right alongside `shellLayoutOwnKey`:
   ```js
   const shellLayoutOwnKey = cleanPathKey ? `${cleanPathKey}/shell.layout.own.json` : "shell.layout.own.json";
   const shellLayoutOwnOldKey = cleanPathKey ? `${cleanPathKey}/shell.layout.own._old.json` : "shell.layout.own._old.json";
   const shellLayoutOldKey = cleanPathKey ? `${cleanPathKey}/shell.layout._old.json` : "shell.layout._old.json";
   ```
2. Preserve `shell.layout.own._old.json` in all three pre-commit / pre-eviction backup sites:
   - Dynamic bailout / redirect (`if (revalDynamicState.value || layoutHasRedirected)`),
   - Removed route / 404 transition (`if (!didRenderFreshLayout && !resolvedLayoutFilePath)`),
   - Normal commit (`if (pendingShellLayoutOwnJson)` before overwriting `shellLayoutOwnKey` and advancing `layout.metadata.json`).

### 4.2. `dinou/core/layout-composition.js` (`composeLayoutChainFromOwnFragments` & `spliceSingleLayoutOwnHoles`)

- Accept `{ causalBuildId = null, useOldOwn = false }` in both functions.
- For each static layout level `key`:
  ```js
  const ownKey = key ? `${key}/shell.layout.own.json` : "shell.layout.own.json";
  const ownOldKey = key ? `${key}/shell.layout.own._old.json` : "shell.layout.own._old.json";
  const lMeta = await readLayoutMeta(storage, key, platformContext, reqUrl);
  const levelGen = Number(lMeta?.generatedAt || 0);
  const shouldUseOldOwn = Boolean(
    useOldOwn ||
      (hasCausalBuildId && levelGen > 0 && numericCausalBuildId < levelGen)
  );
  let ownItem = null;
  let usedOldOwn = false;
  if (shouldUseOldOwn) {
    ownItem = await readStorageArtifact(storage, ownOldKey, platformContext, reqUrl);
    if (ownItem && ownItem.content) {
      usedOldOwn = true;
    }
  }
  if (!ownItem && !lMeta?.dynamic) {
    ownItem = await readStorageArtifact(storage, ownKey, platformContext, reqUrl);
  }
  ```
- In `composeLayoutChainFromOwnFragments()`:
  - Permit `lMeta?.dynamic` when `usedOldOwn === true` (`if (lMeta?.dynamic && !usedOldOwn) return null;`).
  - Disable `shouldRefreshSlots` when `usedOldOwn || hasCausalBuildId` so causal hydration never mutates V1 slots.
- In `spliceSingleLayoutOwnHoles()`:
  - Permit `lMeta?.dynamic` when `usedOldOwn === true`, and if `usedOldOwn && lMeta?.dynamic`, return `{ ownTree: cachedOwnTree, ownHoles: [], ownSuspenseCount: 0, ... }` directly without running the newly-dynamic/redirecting `getLayoutProps()` against the outer response bridge.

### 4.3. `dinou/core/handler.js`

- In both `/____rsc_layout____` own-fragment composition blocks (`lines 4038–4115` and `4123–4334`):
  - Derive `causalBuildId = !internalRefreshVersion && internalBuildId && Number(internalBuildId) > 0 ? Number(internalBuildId) : null`.
  - Allow mid-ISR dynamic levels with a causal `_old` snapshot (`isLevelCausalOldDynamic`) to resolve from `shell.layout.own._old.json` instead of re-executing dynamically.
  - Guard eager TTL / slot revalidation (`lines 4194–4256`) with `if (!causalBuildId && !isOld)`.
  - Pass `{ causalBuildId, useOldOwn: isOld }` to both `spliceSingleLayoutOwnHoles()` and `composeLayoutChainFromOwnFragments()`.
  - Trigger `composeLayoutChainFromOwnFragments()` whenever `overrides.size > 0 || causalBuildId !== null || isOld`.
- Add `"shell.layout.own._old.json"` to the cold-ISG non-200 cleanup suffix array (`line 4800`).

### 4.4. `dinou/core/storage-adapter.js`

- Add `shell.layout.own._old.json` alongside `shell.layout.own.json` and `shell.layout._old.json` in:
  - `FileSystemStorage.get()` & `FileSystemStorage.set()` (`isLayoutKey`),
  - `CloudflareKVStorage._companionMetaKey()` (`isLayoutKey`),
  - `readDist2Fallback()` (`isShellJson` and `isLayoutKey`).

---

## 5. Verification Checklist for `dinou-e2e`

- [ ] **Red before fix:** On Dinou `10.0.9`, `GET /____rsc_layout____/.../dyn-l2/l3?____build_id____=T1` returns `V2` (`860`) instead of `V1` (`853`) after `revalidateLayout()`.
- [ ] **Green after fix:** Both `/____rsc_page____?____build_id____=T1` (`854`) and `/____rsc_layout____?____build_id____=T1` (`853`) return exact causal `V1`, while fresh requests return `V2` (`861` / `860`), with `0` React `#418` hydration errors.
- [ ] **All edge cases green:** Non-PPR static `L3` under dynamic `L2`, ancestor `L1` revalidation with unchanged `L3`, mid-ISR dynamic/redirect/404 transition of `L3`, `export-static` 0 leaks into `out/`, and KV/Redis/Deno KV storage parity.
- [ ] **Zero regressions:** Full `dinou-benchmark` suite **`84 / 84` (100%)** green on Dinou (including `#74` `export-static` and `#78` 3/3 compiled Node/Bun/Deno binaries).
- [ ] **Cross-runtime / Cross-bundler:** Verify across Node AOT, Bun, Deno, and Cloudflare Workers × Esbuild, Rollup, and Webpack.
