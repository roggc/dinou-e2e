# Dinou 10.2.0 Bug Report: Cold ISG Static/ISR Layout Above a Dynamic Page Never Persists to Cache

- **Affected Version:** `dinou@10.2.0`
- **Subsystem:** Horizontal Segmentation (HS) + On-Demand ISG (`allowISG = true`) on Asymmetric Routes (`Static/ISR Layout` + `Dynamic Page`)
- **Severity:** Medium-High — Silent cache miss on every request (0% cache hit rate for the layout until `revalidateLayout()` is called manually or `getStaticPaths` pre-generates it)
- **Discovered In:** Tiendly (`src/ops/[shop]/cube/x/` and `src/ops/[shop]/cube/xy/`)

---

## 1. Executive Summary

When a dynamic route segment has an **asymmetric Horizontal Segmentation** setup:
- **Layout:** static or ISR (`revalidate = false` or `revalidate >= 1`, e.g. `300`), **not** pre-rendered at build time (no `getStaticPaths`, relying on on-demand ISG `allowISG = true`), AND
- **Page:** dynamic SSR (`revalidate = 0`),

every incoming HTTP request re-executes the layout (`layout_functions.ts` + `layout.tsx`) dynamically **forever** and never persists `layout.rsc`, `layout.metadata.json`, or `shell.layout.own.json` to storage.

By contrast, sibling routes under the exact same `[shop]` param where the page is also static/ISR (`revalidate = 60`, e.g. `cube/xz` and `cube/xyz`) **do** persist `layout.rsc` / `layout.metadata.json` / `shell.layout.own.json` on first ISG visit.

---

## 2. Minimal Reproduction

```text
src/ops/[shop]/cube/x/
├── layout_functions.ts   # export const revalidate = 300; (NO getStaticPaths)
├── layout.tsx            # renders layoutRenderedAt timestamp
├── page_functions.ts     # export const revalidate = 0;   (Dynamic SSR)
└── page.tsx              # renders pageRenderedAt timestamp
```

### Steps to Reproduce

1. Run `npm run build` and `npm start`.
2. Send two consecutive requests to `GET /ops/retrolab-bcn/cube/x` separated by 350 ms.
3. Inspect `.dinou/dist2/ops/retrolab-bcn/cube/x/` and compare `layoutRenderedAt` across both responses.

### Observed Result

- `.dinou/dist2/ops/retrolab-bcn/cube/x/` does **not** exist (no `layout.rsc`, `layout.metadata.json`, or `shell.layout.own.json` written).
- Both `layoutRenderedAt` **and** `pageRenderedAt` change on every request:
  ```text
  Request 1: layout=10:33:22.295, page=10:33:22.251
  Request 2: layout=10:33:22.684, page=10:33:22.674  <-- Layout re-executed!
  ```

### Expected Result

- Request 1 renders and persists `ops/retrolab-bcn/cube/x/layout.rsc`, `layout.metadata.json`, and `shell.layout.own.json` (on-demand ISG for the static/ISR layout level).
- Request 2 reuses the cached layout fragment (`layoutRenderedAt` stays frozen for 300s) while re-executing only the dynamic `page.tsx` (`pageRenderedAt` changes).

---

## 3. Exact Root Cause (`dinou/core/handler.js`, lines 6356–6378)

In the asymmetric per-level composition branch (`dinou/core/handler.js`, lines 6337–6378):

```js
const isEntryDynamic = Boolean(
  isDevelopment || entry.isDynamicConfig || lMeta?.dynamic || !lMeta
);
if (isEntryDynamic) {
  anyDynamicInChain = true;
  try {
    const single = await renderSingleLayoutLevel(entry, {
      reqSegments,
      queryObj,
      isDevelopment,
      usePprContext: false,
    });
    if (context._hasRedirected) break;
    if (single && single.ownTree) {
      overrides.set(entry.cleanLayoutKey || "", single);
    }
```

Because `!lMeta` (a **cold ISG cache miss** on a static/ISR layout) is merged into the same `isEntryDynamic` condition as `entry.isDynamicConfig` (`revalidate === 0`):

1. The static/ISR layout is rendered with `usePprContext: false` purely as an ephemeral in-memory `override`.
2. Nothing persists `shell.layout.own.json`, `layout.rsc`, or `layout.metadata.json` to `storage`, nor triggers `revalidateLayout(entry.layoutRoutePath)` in the background (`waitUntil`).
3. Therefore `lMeta` remains `null` on every subsequent request, permanently defeating Horizontal Segmentation cache isolation on ISG routes with dynamic pages.

---

## 4. Proposed Fix

Split the `!lMeta` cold-ISG case from genuinely dynamic layouts (`entry.isDynamicConfig || lMeta?.dynamic`) in `dinou/core/handler.js` around line 6356:

- When `!isDevelopment && !entry.isDynamicConfig && !lMeta && entry.allowISG !== false`:
  - Either render the layout level via `revalidateLayout(entry.layoutRoutePath)` (or render with `usePprContext: true` and persist `shell.layout.own.json`, `layout.rsc`, and `layout.metadata.json` to `storage`, optionally via `waitUntil` after returning the current response).
  - Subsequent requests will find `lMeta` and hit `shell.layout.own.json` with 0 layout re-execution!

---

## 5. Resolution (Fixed & Verified in Ejected `dinou/`)

- **Status:** **FIXED & VERIFIED** in the ejected local `dinou/core/` (ready to port upstream to `dinou@10.2.1+`).

### Summary of Changed Files in `dinou/core/`

1. **`dinou/core/cache-revalidate.js`**
   - Added internal `onlyIfMissing: true` option to `revalidateLayout()`:
     - Skips `recordClientRevalidationHint()` (cold ISG warmup is not a mutation invalidation).
     - Uses a distinct `inFlightKey` suffix (`:isg`) for concurrent cold-request deduplication.
     - Short-circuits immediately (`if (onlyIfMissing && hasCachedMeta) return false;`) if another request already warmed the layout.
     - Avoids marking non-existent keys deleted when a cold warmup aborts before persisting.
2. **`dinou/core/handler.js`**
   - Added cold ISG layout warmup (`await revalidateLayout(entry.layoutRoutePath, { onlyIfMissing: true })` followed by re-reading `lMeta`) whenever `!isDevelopment && !entry.isDynamicConfig && !lMeta && entry._layoutConfig?.allowISG !== false && !isPathBlocked` in:
     - The asymmetric HTML SSR per-level composition loop (around line 6356),
     - The `/____rsc_layout____` PPR fallback composition loop (around line 4263), and
     - The `/____rsc_layout____` dynamic composition loop (around line 4380, also falling back to `renderSingleLayoutLevel` if `!lMeta` remains null after error).

### Live Verification Results (After Removing `getStaticPaths` from `src/ops/[shop]/cube/x/layout_functions.ts` and Clearing `.dinou/dist2/ops/*/cube/x/`)

- **HTML SSR cold ISG (`GET /ops/retrolab-bcn/cube/x`):**
  - Before Request 1: `ops/retrolab-bcn/cube/x/layout.metadata.json` did not exist.
  - Immediately after Request 1: `layout.metadata.json`, `shell.layout.own.json`, and `layout.rsc` persisted to disk.
  - Request 1 vs Request 2 (+400 ms): `layoutRenderedAt` remained frozen (`11:05:10.922 === 11:05:10.922`) while `pageRenderedAt` updated (`11:05:10.908 !== 11:05:11.375`).
- **Soft-navigation cold ISG (`GET /____rsc_layout____/ops/taller-norte/cube/x`):**
  - Before Request 1: `ops/taller-norte/cube/x/layout.metadata.json` did not exist.
  - Immediately after Request 1: `layout.metadata.json` and `shell.layout.own.json` persisted to disk; Request 2 (+350 ms) returned identical frozen layout timestamp (`11:05:11.403 === 11:05:11.403`).

### Automated Regression Coverage (`dinou-e2e`, Verified for `dinou@10.2.1`)

- **`tests/unit/ppr-scoped-holes-and-cold-isg-layout.test.mjs`** (runs in `npm run test:unit` across **Esbuild, Rollup & Webpack**): verifies HTML SSR cold ISG (`layout.metadata.json`, `shell.layout.own.json`, `layout.rsc` persisted on Request 1 and frozen on Request 2 while the dynamic page re-executes), `/____rsc_layout____` cold ISG warmup + follow-up HTML reuse, 3-way concurrent stampede deduplication (`:isg` lock, single layout execution, no spurious `X-Dinou-Revalidated`), and negative guard (`allowISG = false` → `404` with zero persisted artifacts).
- **`tests/e2e/ppr-scoped-holes-and-cold-isg-layout.spec.ts`** (runs in `npm run test:e2e:standalone`): verifies soft `<Link>` navigation into a cold ISG layout above a dynamic page + `F5` reload reusing the frozen layout with **0 hydration errors**.
- **`src/t-ppr-scoped-cold-isg/ops/[shop]/cube-x/` + `e2e/ppr-scoped-cold-isg.spec.ts`** (runs across the full CI matrix: Node DEV, Node AOT, Cloudflare Workers, Deno & Bun; pure in-memory tokens with per-browser unique `[shop]` slugs): verified **3/3** in `dev:esbuild` and **9/9** across Chromium, Firefox & WebKit in `start:node:esbuild`.
