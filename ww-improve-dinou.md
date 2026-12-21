# Dinou Improvement Notes

Actionable edge cases observed while building a full-stack Dinou 10.3.0 app (`dialekt.ai`), with exact file locations, root causes, and concrete fix sketches.

> **Status:** Items **#1–#5** have been applied in the ejected `./dinou/` copy of this workspace.

---

## 1. React Dev `key` Warning on Sibling Layout Children

### Summary

When a `layout.tsx` renders `{children}` alongside one or more sibling elements inside the same parent (for example `<body>{children}<ToastViewport /></body>`), React 19 in development mode logs:

```text
Each child in a list should have a unique "key" prop.
Check the top-level render call using <body>.
```

### Minimal Reproduction

```tsx
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>...</head>
      <body>
        {children}
        <ToastViewport />
      </body>
    </html>
  );
}
```

### Root Cause

In `dinou/core/render-jsx-to-client-jsx.js` (`replaceLayoutChildrenPlaceholder`, lines ~628–658):

1. Because `<body>` has multiple direct children, React compiles its `children` prop as an array: `[placeholder, <ToastViewport />]`.
2. `replaceLayoutChildrenPlaceholder` maps over that array (`node.map(...)`) and swaps `placeholder` for `replacement` (the page/slot element), then clones `<body>` via `cloneWithDevProps(node, newProps, node.key)`.
3. After Flight serialization/deserialization on the client in dev mode, `<body>` receives a plain JS array `[replacement, <ToastViewport />]` whose elements have `key: null` (and lack React's static-children dev validation flag), causing React's reconciler to treat the array as a dynamic list without keys.

### Suggested Fix in Dinou

When `Array.isArray(node)` in `replaceLayoutChildrenPlaceholder`, assign deterministic fallback keys to the replaced `{children}` element and any unkeyed static siblings in that array:

```js
if (Array.isArray(node)) {
  let changed = false;
  const mapped = node.map((item, idx) => {
    const updated = replaceLayoutChildrenPlaceholder(item, replacement, placeholder);
    if (updated !== item) {
      changed = true;
      if (
        updated &&
        typeof updated === "object" &&
        updated.$$typeof === Symbol.for("react.transitional.element") &&
        updated.key == null
      ) {
        return cloneWithDevProps(updated, updated.props, `__dinou_layout_children_${idx}`);
      }
    }
    return updated;
  });

  if (changed) {
    return mapped.map((item, idx) => {
      if (
        item &&
        typeof item === "object" &&
        item.$$typeof === Symbol.for("react.transitional.element") &&
        item.key == null
      ) {
        return cloneWithDevProps(item, item.props, `__dinou_layout_sibling_${idx}`);
      }
      return item;
    });
  }

  return node;
}
```

### Current App-Level Workaround

Key the direct siblings inside `<body>` and wrap `{children}` so it is the sole child of its wrapper:

```tsx
<body>
  <div key="layout-page-root">{children}</div>
  <ToastViewport key="layout-toast-viewport" />
</body>
```

---

## 2. Stale Transitive Imports in `dinou.config.ts` Cache During `dinou dev`

### Summary

When `dinou.config.ts` imports local server modules (such as API handlers, middleware helpers, auth modules, or domain engines under `./src/server/...`), editing those imported files during `dinou dev` does **not** trigger a rebuild/reload of `dinou.config.ts`. The dev server keeps running the previously bundled version of those modules until either `dinou.config.ts` itself is modified or `dinou dev` is restarted.

### Minimal Reproduction

1. In `dinou.config.ts`, import a local helper:
   ```ts
   import { handleStream } from "./src/server/api-handlers";
   ```
2. Start `dinou dev` and hit the route handled by `onRequest`.
3. Edit `src/server/api-handlers.ts` (or a module imported by it) without modifying `dinou.config.ts`.
4. Hit the route again — `dinou dev` still executes the stale pre-edit code.

### Root Cause

In `dinou/core/load-dinou-config.js`:

1. Lines ~418–435 bundle `dinou.config.ts` together with all local relative/aliased imports using `esbuild.build({ bundle: true, packages: "external", ... })` into a temporary `.mjs` file.
2. Lines ~547–585 cache the loaded config in `devConfigCacheByCwd` keyed **only** by `statSync(configFile)` (`mtimeMs` and `size`) of `dinou.config.ts` itself — none of the transitive local files inlined into the bundle are checked.

### Suggested Fix in Dinou

Enable `metafile: true` in the dev `esbuild.build(...)` call inside `loadConfigFromDisk`, extract all local project input paths (`Object.keys(result.metafile.inputs)` excluding `node_modules`), record their `{ filePath, mtimeMs, size }` snapshot alongside `configFile` in `devConfigCacheByCwd`, and validate all tracked dependencies on subsequent dev cache checks:

```js
// Inside loadConfigFromDisk (dev esbuild call):
const buildResult = await esbuild.build({
  entryPoints: [configFile],
  outfile: tempBundledPath,
  absWorkingDir: cwd,
  bundle: true,
  metafile: true,
  // ...existing options
});

const trackedDeps = [];
if (buildResult.metafile?.inputs) {
  for (const relInput of Object.keys(buildResult.metafile.inputs)) {
    const absInput = path.resolve(cwd, relInput);
    if (absInput.includes(`${path.sep}node_modules${path.sep}`)) continue;
    try {
      const st = statSync(absInput);
      trackedDeps.push({ filePath: absInput, mtimeMs: st.mtimeMs, size: st.size });
    } catch {}
  }
}
```

Then in `getDinouConfig()` when checking `cachedDev`:

```js
function areTrackedDepsFresh(deps) {
  if (!Array.isArray(deps) || deps.length === 0) return true;
  for (const dep of deps) {
    try {
      const st = statSync(dep.filePath);
      if (st.mtimeMs !== dep.mtimeMs || st.size !== dep.size) return false;
    } catch {
      return false;
    }
  }
  return true;
}
```

Checking `areTrackedDepsFresh(cachedDev.deps)` takes sub-millisecond `statSync` calls in dev and guarantees that editing any handler/domain file imported by `dinou.config.ts` hot-reloads immediately on the very next HTTP request.

Additionally, in `dinou/node/dev.js` (lines ~3017–3023), when `dinou.config.ts` fails to bundle due to a transient syntax error in an imported file, `dinouConfig` is overwritten with `{ plugins: [] }`. Triggering a config reload whenever any tracked dependency (or any `src/` file while `CONFIG_LOAD_FAILED_SYM` is set) changes prevents `dinouConfig.plugins` from remaining stuck empty until `dinou.config.ts` itself is re-saved.

---

## 3. Hard-Navigation Opt-Out for Same-Origin `<a href="/api/...">` Links (OAuth, Downloads, Webhooks)

### Summary

Dinou's global client router click listener in `dinou/core/client.jsx` (`onNavigate`, lines ~2197–2228) intercepts every same-origin `<a href="/...">` click (even plain HTML `<a>` tags rather than `<Link>`) and turns it into an RSC soft navigation (`GET /____rsc_page____/...`).

When an app links to a same-origin `onRequest` endpoint such as an OAuth start route (`<a href="/api/auth/openrouter/start">`), Stripe/Polar redirect endpoint, or non-RSC export endpoint, the soft navigation fetches `/____rsc_page____/api/...` (`isRscRequest === true`), which bypasses non-RSC API middleware and resolves to a **404 Not Found** page while leaving the `/api/...` URL in the browser address bar.

### Minimal Reproduction

```tsx
// Handled by plugin.onRequest when !context.req.isRscRequest
<a href="/api/auth/openrouter/start?locale=en">Connect with OpenRouter</a>
```

Clicking this link after hydration triggers `navigate("/api/auth/openrouter/start?locale=en")` instead of a native browser document navigation.

### Root Cause

In `dinou/core/client.jsx` (lines ~2200–2227), `onNavigate` only skips anchors when:
- `e.defaultPrevented`
- `anchor.target && anchor.target !== "_self"`
- `anchor.hasAttribute("download")`
- modifier keys / non-primary button
- `mailto:`, `tel:`, external URL, or hash-only change.

There is currently no standard opt-out attribute (such as `data-dinou-reload`, `data-no-spa`, or `rel="external"`) for same-origin hard navigations.

### Suggested Fix in Dinou

1. Support explicit hard-navigation opt-out attributes in `onNavigate` (and in `client-webpack.jsx` if duplicated):

```js
const relTokens = (anchor.getAttribute("rel") || "").toLowerCase().split(/\s+/);
if (
  !anchor ||
  (anchor.target && anchor.target !== "_self") ||
  anchor.hasAttribute("download") ||
  anchor.hasAttribute("data-dinou-reload") ||
  anchor.hasAttribute("data-no-spa") ||
  relTokens.includes("external") ||
  e.button !== 0 ||
  e.metaKey ||
  e.ctrlKey ||
  e.shiftKey ||
  e.altKey
) {
  return;
}
```

2. Optionally, expose a `reload` / `hard` prop on `<Link>` or document `rel="external"` / `data-dinou-reload` for same-origin OAuth & API redirect links.

### Current App-Level Workaround

Use a `<button type="button" onClick={() => window.location.assign("/api/auth/...")}>` instead of `<a href="/api/...">` for OAuth and server-redirect endpoints so `e.target.closest("a")` is `null` and the browser performs a native document navigation.

---

## 4. Hover Prefetch Triggers Unintended Redirect When Prefetched Layout Returns `x-rsc-redirect`

### Summary

Hovering a `<Link>` (which defaults to `prefetch={true}`) that points to a protected/redirecting route sharing the **same layout** as the current page — especially with a query string such as `<Link href="/es/settings?buy=pack_starter">` while on `/es` — immediately navigates the browser to the redirect target (e.g. `/es/auth?redirect=...`) **without the user clicking**.

### Minimal Reproduction

1. Have a shared layout (e.g. `src/[lang]/layout.tsx`) covering both a public page (`/es`) and a protected route (`/es/settings`).
2. In `dinou.config.ts`, guard `/es/settings` in `onRequest` by returning a `302` redirect to `/es/auth` when unauthenticated (which Dinou turns into `x-rsc-redirect` for RSC requests).
3. On `/es` (logged out), render:
   ```tsx
   <Link href="/es/settings?buy=pack_starter">Choose pack</Link>
   ```
4. Move the mouse pointer over the link without clicking — the browser immediately redirects to `/es/auth?redirect=...`.

### Root Cause

In both `dinou/core/client.jsx` and `dinou/core/client-webpack.jsx`:

1. On `onMouseEnter`, `<Link>` (`dinou/core/link.jsx`, lines ~29–43 & 78) calls `window.__DINOU_PREFETCH__(resolvedHref)`.
2. `window.__DINOU_PREFETCH__` (lines ~2149–2172) computes `lKey = resolveEffectiveLayoutKey(cleanUrlPath)` (`"/es"`) and `prefetchLayoutCacheKey = "${lKey}${prefetchSearchPart}"` (`"/es?buy=pack_starter"`). Because that query-keyed entry is not yet in `layoutCache`, it calls `getLayoutPayload(lKey, prefetchSearchPart, 0, true, cleanUrlPath)` with `isPrefetch = true` and header `x-dinou-target-path: /es/settings`.
3. Server-side RBAC evaluates `/es/settings`, returns `302` → Dinou responds with header `x-rsc-redirect`.
4. Inside `getLayoutPayload` (lines ~1448–1463), the `x-rsc-redirect` handler **does not check `!isPrefetch`** and only compares `layoutKey` against the current page's layout:
   ```js
   if (res.headers.has("x-rsc-redirect")) {
     const redirectUrl = res.headers.get("x-rsc-redirect");
     const isCurrentLayout =
       typeof window !== "undefined" &&
       !isLayoutSuperseded() &&
       resolveEffectiveLayoutKey(window.location.pathname) === layoutKey;
     untrackActiveLayoutNavEntry();
     layoutCache.delete(cacheKey);
     try {
       res.body?.cancel?.();
     } catch {}
     if (isCurrentLayout && redirectUrl) {
       executeRscRedirect(redirectUrl);
     }
     return new Promise(() => {});
   }
   ```
5. Because `/es` and `/es/settings` share `layoutKey === "/es"`, `isCurrentLayout` evaluates to `true` during hover prefetch and immediately calls `executeRscRedirect(redirectUrl)`.

### Suggested Fix in Dinou

In both `dinou/core/client.jsx` and `dinou/core/client-webpack.jsx`:

1. Inside `getLayoutPayload` (lines ~1448–1479), verify that both the current pathname and search match the requested target route (requiring `resolvedTargetPath` when `isPrefetch` is true) before redirecting — **without** blindly gating on `!isPrefetch &&`, so a user click that promotes an already in-flight hover prefetch to the active navigation still executes `executeRscRedirect()` instead of hanging on `new Promise(() => {})`:
   ```js
   if (res.headers.has("x-rsc-redirect")) {
     const redirectUrl = res.headers.get("x-rsc-redirect");
     const currentPathname =
       typeof window !== "undefined"
         ? normalizeCachePathname(window.location.pathname)
         : "";
     const currentSearch =
       typeof window !== "undefined" ? window.location.search || "" : "";
     const matchesTargetPath = resolvedTargetPath
       ? currentPathname === normalizeCachePathname(resolvedTargetPath)
       : !isPrefetch;
     const matchesSearch = staticExport || currentSearch === searchPart;
     const isCurrentLayout =
       typeof window !== "undefined" &&
       !isLayoutSuperseded() &&
       resolveEffectiveLayoutKey(window.location.pathname) === layoutKey &&
       matchesTargetPath &&
       matchesSearch;
     untrackActiveLayoutNavEntry();
     layoutCache.delete(cacheKey);
     try {
       res.body?.cancel?.();
     } catch {}
     if (isCurrentLayout && redirectUrl) {
       executeRscRedirect(redirectUrl);
     }
     return new Promise(() => {});
   }
   ```

2. In `window.__DINOU_PREFETCH__`, skip prefetching when `cleanUrl === getCurrentRoute()`, and in `getPagePayload` keep `getCurrentRoute() === url.split("#")[0]` (without `!isPrefetch &&`) so hovering another route never redirects while fast hover→click promotion redirects immediately.

3. Optional regression test for Dinou's test suite: render a public route `/a` and a middleware-redirected route `/b` sharing a layout, hover `<Link href="/b?foo=1">` on `/a`, wait for the prefetch response, and assert `window.location.pathname` remains `/a` until the link is actually clicked (after which clicking navigates to the redirect target).

### Current App-Level Workaround

Pass `prefetch={false}` on `<Link>` / `<LocaleLink>` elements targeting protected or auth-redirecting routes (e.g. `<LocaleLink locale={locale} href="/settings?buy=..." prefetch={false}>`).

---

## 5. Error Page Inside Dynamic Layout Folder (`src/[lang]/layout.tsx`) Flashes and Goes Blank on Hydration

### Summary

When a page inside a dynamic layout folder (such as `src/[lang]/layout.tsx` or `src/[tenant]/layout.tsx`) throws during SSR and recovers via `error.tsx`, the SSR HTML renders the error screen briefly and then **goes completely blank on client hydration** for any non-rewritten URL (e.g. `/es/council`). Rewritten URLs (e.g. `/council` rewritten internally to `/en/council`) only survive by coincidence.

### Minimal Reproduction

1. Create `src/[lang]/layout.tsx` (`reset_layout`), `src/[lang]/error.tsx` (`"use client"`), and `src/[lang]/demo/page.tsx` that throws `new Error("boom")`.
2. Visit `/es/demo` directly (without `context.rewrite()`).
3. Observe: the SSR error page flashes briefly, then disappears into a blank white screen. In DevTools Network, `GET /____rsc_layout____/[lang]` with `X-Dinou-Target-Path: /es/demo` returns **HTTP `403 Forbidden`**.

### Root Cause

Two interacting issues in Dinou 10.3.0:

1. **Un-interpolated `appliedLayoutKey` in `dinou/core/get-error-jsx.js` (lines ~383–386):**
   ```js
   if (!appliedLayoutKey) {
     const relDir = path.relative(srcFolder, path.dirname(layoutPath)).replace(/\\/g, "/");
     appliedLayoutKey = relDir === "" ? "/" : "/" + relDir;
   }
   ```
   For `src/[lang]/layout.tsx`, `relDir` is the raw folder pattern `"[lang]"`, so `getErrorJSX` outputs `appliedLayoutKey = "/[lang]"` instead of the concrete resolved route key `"/es"`. `handler.js` (lines ~7335 & ~7568) injects `window.__DINOU_ACTIVE_LAYOUT__ = "/[lang]"`.

   During client hydration (`dinou/core/client.jsx`, lines ~2351–2358), `Router` uses `window.__DINOU_ACTIVE_LAYOUT__` and requests `GET /____rsc_layout____/[lang]` with header `X-Dinou-Target-Path: /es/demo`. On the server (`dinou/core/handler.js`, lines ~2702–2734), the layout-chain security check compares `requestedCleanKey` (`"[lang]"`) against `getActiveLayoutChain(["es", "demo"])` (`cleanLayoutKey: "es"`), sees a mismatch, and returns **`403 Forbidden`** (`text/plain`).
   *(Rewritten routes like `/council` → `/en/council` accidentally masked this bug because `handler.js` lines ~2657–2696 discard the requested URL key and recompute `leafCleanKey = "en"` via `getActiveLayoutChain`.)*

2. **Non-5xx non-RSC layout failures blank the root document in `dinou/core/client.jsx` (lines ~1499–1524 & ~2408–2418):**
   - `getLayoutPayload` only treats `res.status >= 500` non-RSC responses as `isDinouNavError`; a `403` plain-text `"Forbidden"` response is passed straight to React Flight `createFromFetch(...)`, throwing a Flight decode error inside `use(layoutPromise)`.
   - The top-level `<ErrorBoundary onError={setNavError}>` catches it and re-renders `navError ? use(pagePromise) : ...`, where `getErrorRSCPayload` (`POST /____rsc_payload_error____/*`, `handler.js` line ~3194) renders `{ segment: "page" }` (a bare `<div>` without `<html>`/`<body>`) directly into `hydrateRoot(document, ...)`, blanking the page.

### Suggested Fix in Dinou

1. **In `dinou/core/get-error-jsx.js`:** import `computeLayoutKeyFromFolder` (already exported from `./layout-functions.js`, line ~640) and compute `appliedLayoutKey` using the concrete request segments and resolved `dParams`:
   ```js
   import { computeLayoutKeyFromFolder, getLayoutProps } from "./layout-functions.js";
   ```
   ```js
   if (!appliedLayoutKey) {
     const relDir = path.relative(srcFolder, path.dirname(layoutPath)).replace(/\\/g, "/");
     const rawFolderSegs = relDir.split("/").filter(Boolean);
     const { layoutRoutePath } = computeLayoutKeyFromFolder(
       rawFolderSegs,
       reqSegments,
       dParams
     );
     appliedLayoutKey = layoutRoutePath;
   }
   ```

2. **In `dinou/core/client.jsx` (and `client-webpack.jsx`):**
   - In `getLayoutPayload` (line ~1502), also catch non-OK (`!res.ok`, including `403`/`404`) non-Flight (`!layoutContentType.includes("text/x-component")`) responses instead of passing plain text into `createFromFetch`.
   - Extract `function RouterContent({ navError, layoutPromise, pagePromise })` rendered **inside** `<ErrorBoundary>` so rejected `layoutPromise` (and `no_layout` `pagePromise`) `isDinouNavError` throws are caught by `ErrorBoundary` and render its full-document `<html><body>` `"Navigation Failed"` + `Retry` UI instead of escaping `Router` and blanking the document root.

### Current App-Level Workaround

In `dinou.config.ts`, when an RSC layout fetch arrives with the literal dynamic pattern `/____rsc_layout____/[lang]` targeting `/es` or `/es/...`, call `context.rewrite(pathname, { clientCache: "preserve", varyOnHost: false })` (without returning, so downstream RBAC still runs) so `handler.js` recomputes `leafCleanKey = "es"` cleanly.
