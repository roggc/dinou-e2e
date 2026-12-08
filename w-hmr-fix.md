# Dev HMR Fix Brief: Stale Client Router `pageCache` / `layoutCache` on Cross-Route `rsc-update`

> **Audience:** `dinou-e2e` Agent (regression test authoring & tri-bundler verification across Esbuild, Rollup, and Webpack)  
> **Target Release:** Dinou `10.1.0`  
> **Affected Files:**
> - `dinou/esbuild/react-refresh/esm-hmr/client.js`
> - `dinou/rollup/react-refresh/esm-hmr/client.js`
> - `dinou/core/client-webpack.jsx`

---

## 1. Executive Summary of the Bug

In development mode (`dinou dev`, across Esbuild, Rollup, and Webpack), editing a Server Component (e.g., `src/docs/plugins/page.tsx`) while the browser is currently viewing a **different route** (e.g., `/docs/api-reference`) left any previously visited or hover-prefetched entry for `/docs/plugins` **stale in the browser's in-memory `pageCache`** — forcing the developer to press `F5` (hard reload) to see their edits after navigating back to `/docs/plugins` via `<Link>`.

The same stale-cache issue also affected edits to `layout_functions.{ts,js}` or parallel `@slot/*` files (which were not matched by the previous `refreshLayout` regex, so `layoutCache` was neither evicted nor refreshed on `rsc-update`).

---

## 2. Exact Root Cause Analysis

Three interactions combined to produce the stale navigation:

1. **Static routes in `dinou dev` still populate `pageCache` as `"static"`:**
   - In `dinou/core/handler.js`, `/____rsc_page____/*` sets `X-Dinou-Cache-Mode: static` for any route without `revalidate = 0` or dynamic bailout — even when `isDevelopment === true`.
   - When the user visits `/page-a` (or hovers `<Link href="/page-a">`, triggering `window.__DINOU_PREFETCH__("/page-a")`), `client.jsx` / `client-webpack.jsx` caches the resolved Flight stream in `pageCache` indefinitely (under the unified `10.0.10` Client Router Cache policy for permanent static routes).

2. **`rsc-update` only called `window.__DINOU_ROUTER_REFRESH__()`:**
   - When the user later navigated to `/page-b` and edited `src/page-a/page.tsx` on disk, `dinou/node/dev.js` broadcast `{ type: "rsc-update", path: absFilePath }`.
   - All three HMR clients handled `rsc-update` by calling `window.__DINOU_ROUTER_REFRESH__({ layout: refreshLayout })`.

3. **`refresh()` only evicts `window.location.pathname` (the active route):**
   - In `dinou/core/client.jsx` (and `client-webpack.jsx`):
     ```js
     const currentPathname = window.location.pathname; // "/page-b"
     const currentPath = currentPathname + window.location.search;
     pageCache.delete(currentPath); // Only deletes "/page-b" — "/page-a" stays stale!
     ```
   - Consequently, clicking `<Link href="/page-a">` after the edit hit the stale `pageCache` entry for `/page-a` in `0 ms` instead of fetching the newly compiled Server Component from the dev server.

4. **Incomplete `refreshLayout` detection:**
   - The previous regex only checked `/(?:^|[\\/])layout\.[jt]sx?$/i` and `/\.module\.css$/i`, missing `layout_functions.{ts,js,tsx,jsx}` and parallel `@slot/*` files (`/[\\/]@[^\\/]+[\\/]/i`).

---

## 3. Surgical Fix Applied

In all three HMR clients (`esbuild`, `rollup`, and `webpack`), right before calling `window.__DINOU_ROUTER_REFRESH__({ layout: refreshLayout })` on `rsc-update`:

1. **Broadened `refreshLayout` detection** to include `layout_functions.{ts,js,tsx,jsx}` and parallel `@slot/*` directories (`/[\\/]@[^\\/]+[\\/]/i`) in addition to `layout.{ts,js,tsx,jsx}` and `.module.css`.
2. **Invoked the existing `window.__DINOU_INVALIDATE_CLIENT_CACHE__` bridge** (already exposed by both `dinou/core/client.jsx` and `dinou/core/client-webpack.jsx`):
   ```js
   if (typeof window.__DINOU_INVALIDATE_CLIENT_CACHE__ === "function") {
     window.__DINOU_INVALIDATE_CLIENT_CACHE__({
       allPages: true,
       allLayouts: refreshLayout,
     });
   }
   ```

### Exact Diff Applied Across All 3 Bundlers

#### 3.1. `dinou/esbuild/react-refresh/esm-hmr/client.js` & `dinou/rollup/react-refresh/esm-hmr/client.js`

```js
  if (data.type === "rsc-update") {
    if (typeof window !== "undefined" && typeof window.__DINOU_ROUTER_REFRESH__ === "function") {
      const refreshLayout = Boolean(
        data.layout ||
          (data.path &&
            (/(?:^|[\\/])layout(?:_functions)?\.[jt]sx?$/i.test(data.path) ||
              /[\\/]@[^\\/]+[\\/]/i.test(data.path) ||
              /\.module\.css$/i.test(data.path)))
      );
      if (typeof window.__DINOU_INVALIDATE_CLIENT_CACHE__ === "function") {
        window.__DINOU_INVALIDATE_CLIENT_CACHE__({
          allPages: true,
          allLayouts: refreshLayout,
        });
      }
      window.__DINOU_ROUTER_REFRESH__({ layout: refreshLayout });
      return;
    }
    reload();
    return;
  }
```

#### 3.2. `dinou/core/client-webpack.jsx`

```js
          if (msg.type === "rsc-update") {
            if (typeof window.__DINOU_ROUTER_REFRESH__ === "function") {
              const refreshLayout = Boolean(
                msg.layout ||
                  (msg.path &&
                    (/(?:^|[\\/])layout(?:_functions)?\.[jt]sx?$/i.test(msg.path) ||
                      /[\\/]@[^\\/]+[\\/]/i.test(msg.path) ||
                      /\.module\.css$/i.test(msg.path)))
              );
              if (typeof window.__DINOU_INVALIDATE_CLIENT_CACHE__ === "function") {
                window.__DINOU_INVALIDATE_CLIENT_CACHE__({
                  allPages: true,
                  allLayouts: refreshLayout,
                });
              }
              window.__DINOU_ROUTER_REFRESH__({ layout: refreshLayout });
            } else {
              window.location.reload();
            }
          }
```

### Why This Design Is Clean & Safe
- **Zero production impact:** Only dev HMR clients are modified; production `router.refresh()` semantics and production `pageCache` / `layoutCache` performance remain 100% untouched.
- **Preserves active layout client state on page edits:** Passing `allLayouts: refreshLayout` keeps `layoutCache` intact and avoids remounting or redundantly prefetching the active layout when editing an ordinary `page.tsx`, while still clearing `layoutCache` whenever any `layout.*`, `layout_functions.*`, `@slot/*`, or `.module.css` file changes.
- **Race-safe against prior hover prefetches:** Because `getPagePayload()` inserts into `pageCache` synchronously on call, `pageCache.clear()` immediately removes both completed and in-flight prefetched entries (as well as `volatilePageCacheKeys` and `pageCacheExpiresAt`).

---

## 4. Recommended Regression Tests for `dinou-e2e`

Add a dev-mode Playwright E2E spec (or extend `tests/e2e/live-hmr.spec.ts`) executed across **all three dev bundlers** (`dinou dev:esbuild`, `dinou dev:rollup`, `dinou dev:webpack`).

### Fixtures Needed
A minimal route subtree under a shared persistent layout (with a `"use client"` state probe `mountId` + counter to prove layout state preservation):
- `src/hmr-cross-route/layout.tsx` (renders `<LayoutStateProbe />`, `{sidebar}`, `<Link>`s to `/a` and `/b`, and `{children}`)
- `src/hmr-cross-route/layout_functions.ts` (`export async function getProps() { return { banner: "LAYOUT_V1" }; }`)
- `src/hmr-cross-route/@sidebar/page.tsx` (renders `"SIDEBAR_V1"`)
- `src/hmr-cross-route/a/page.tsx` (Server Component — static, no `revalidate = 0` — rendering `"PAGE_A_V1"`)
- `src/hmr-cross-route/b/page.tsx` (Server Component rendering `"PAGE_B_V1"`)

*(Restore modified fixture files in `afterEach` / `finally`.)*

### Test Scenarios

1. **Scenario 1 — Cross-route Server Component edit (visited `pageCache` invalidation):**
   - Navigate to `/hmr-cross-route/a` → assert `"PAGE_A_V1"`.
   - Record `#layout-mount-id` and increment `#layout-counter` (`0` → `1`).
   - Soft-navigate via `<Link>` to `/hmr-cross-route/b` → assert `"PAGE_B_V1"` (now `/a` is cached in `pageCache`).
   - Edit `src/hmr-cross-route/a/page.tsx` on disk (`"PAGE_A_V1"` → `"PAGE_A_V2"`), wait for HMR `rsc-update` to settle.
   - Assert `#layout-mount-id` and `#layout-counter === "1"` were **preserved** (active layout was NOT remounted).
   - Soft-navigate via `<Link>` back to `/hmr-cross-route/a` (**no `F5` / `page.reload()`!**).
   - **Before fix:** renders stale `"PAGE_A_V1"`.
   - **After fix:** renders `"PAGE_A_V2"` immediately, with `#layout-mount-id` and `#layout-counter === "1"` still intact and `0` console/hydration errors.

2. **Scenario 2 — Hover-prefetched route edit (prefetched `pageCache` invalidation):**
   - Start fresh on `/hmr-cross-route/b` (never visited `/a`).
   - Hover `<Link href="/hmr-cross-route/a">` and wait for the `/____rsc_page____/hmr-cross-route/a` prefetch response to complete (warming `pageCache`).
   - Edit `src/hmr-cross-route/a/page.tsx` on disk (`"PAGE_A_V1"` → `"PAGE_A_V3"`), wait for `rsc-update`.
   - Click `<Link href="/hmr-cross-route/a">`.
   - **After fix:** renders `"PAGE_A_V3"` (not the stale prefetched `"PAGE_A_V1"`).

3. **Scenario 3 — `layout_functions.ts` and `@slot/page.tsx` edits trigger `refreshLayout` + `layoutCache` invalidation:**
   - Visit `/hmr-cross-route/a`, verify `"LAYOUT_V1"` and `"SIDEBAR_V1"`.
   - Edit `src/hmr-cross-route/layout_functions.ts` (`"LAYOUT_V1"` → `"LAYOUT_V2"`) → assert live view updates to `"LAYOUT_V2"` without `F5`.
   - Edit `src/hmr-cross-route/@sidebar/page.tsx` (`"SIDEBAR_V1"` → `"SIDEBAR_V2"`) → assert live view updates to `"SIDEBAR_V2"` without `F5`.
   - Navigate out to `/` (different layout branch), edit `src/hmr-cross-route/layout_functions.ts` (`"LAYOUT_V2"` → `"LAYOUT_V3"`), then soft-navigate via `<Link>` back to `/hmr-cross-route/a` → assert `"LAYOUT_V3"` without `F5`.

### Verification Checklist
- [ ] **Red before fix:** Scenarios 1 & 2 fail showing stale `"PAGE_A_V1"`, and Scenario 3 fails on `layout_functions.ts` / `@sidebar/page.tsx` edits.
- [ ] **Green after fix on all 3 dev bundlers:** `dinou dev:esbuild`, `dinou dev:rollup`, and `dinou dev:webpack`.
- [ ] **No regressions:** Existing `live-hmr.spec.ts` (React Fast Refresh client state preservation, CSS HMR, Server Function proxy HMR) remains 100% green.
