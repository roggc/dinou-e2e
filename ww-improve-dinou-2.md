# Dinou Improvement Notes — Part 2

Follow-up actionable edge cases observed while building a full-stack Dinou 10.3.0+ app (`dialekt.ai`), with exact file locations, root causes, and concrete fix sketches.

---

## 1. Dynamic Sibling `page_functions.ts` (`revalidate = 0`) Blocks Static `layout_functions.ts` `getStaticPaths` Expansion for Descendant Routes

### Summary

Inside a dynamic folder (such as `src/[lang]/`) that defines BOTH:
- a **static layout** (`layout.tsx` + `layout_functions.ts` exporting `revalidate = false` and `getStaticPaths() { return ["en", "es"]; }`), and
- a **dynamic index page** (`page.tsx` + `page_functions.ts` exporting `revalidate = 0`),

`buildStaticPages()` evaluates `isDynamicRoute(revalidate)` using the merged `revalidate` variable (`0` from `page_functions.ts`) for the **entire folder branch**. As a result, Dinou skips expanding `layout_functions.getStaticPaths()` into concrete parent params (`en`, `es`) before recursing into child folders.

Any static descendant page (e.g., `src/[lang]/faq/page.tsx`) that does **not** redundantly declare its own `getStaticPaths` is therefore **not pre-rendered during SSG**, even though its parent `[lang]/layout_functions.ts` explicitly provided `getStaticPaths` and is static.

### Minimal Reproduction

```text
src/
└── [lang]/
    ├── layout.tsx
    ├── layout_functions.ts    # export const revalidate = false; export const getStaticPaths = () => ["en", "es"];
    ├── page.tsx               # Dynamic per-request page (e.g. reads session/cookies)
    ├── page_functions.ts      # export const revalidate = 0;
    └── faq/
        └── page.tsx           # Static page with NO page_functions.ts (expects ["en", "es"] from [lang]/layout_functions.ts)
```

**Expected during `dinou build`:**
- `/en` and `/es` are skipped from static page pre-rendering (because `src/[lang]/page_functions.ts` sets `revalidate = 0`).
- `[lang]/layout.tsx` is pre-rendered for `en` and `es`.
- `/en/faq` and `/es/faq` are pre-rendered statically using `[lang]/layout_functions.ts`'s `getStaticPaths()`.

**Actual during `dinou build`:**
- Because `src/[lang]/page_functions.ts` sets `revalidate = 0`, Dinou skips expanding `layout_functions.getStaticPaths()` at the `[lang]` folder level and falls into the `else` branch (`dynamicStructure = ["lang"]`, `doNotPushAtEnd = true`).
- When `collectPages` descends into `src/[lang]/faq/`, `dynamicStructure.length > 0` and `faq/page.tsx` has no own `getStaticPaths`, so `/en/faq` and `/es/faq` are **never collected or pre-rendered**.
- *(Note: Static descendants that redundantly re-export `getStaticPaths` in their own `page_functions.ts` still get built, which masks the bug until a descendant omits `getStaticPaths`.)*

### Root Cause

In `dinou/core/build-static-pages.js`, all four dynamic-folder branches inside `collectPages()` merge `page_functions` and `layout_functions` into a single `revalidate` and a single `getStaticPaths` variable before deciding whether to expand the folder:

- Optional catch-all `[[...param]]`: lines **207–253**
- Catch-all `[...param]`: lines **378–424**
- Optional dynamic `[[param]]`: lines **515–561**
- Standard dynamic `[param]`: lines **666–713**

Specifically (standard `[param]`, lines 667–702):

```js
let getStaticPaths;
let revalidate;
if (pageFunctionsPath) {
  const module = await importModule(pageFunctionsPath);
  const defMod = module.default?.default ? module.default.default : module.default;
  getStaticPaths = module.getStaticPaths || defMod?.getStaticPaths;
  revalidate = module.revalidate ?? defMod?.revalidate;
}
const lfPath = getLayoutFunctionsPath(dynamicPath);
if (lfPath) {
  const lmod = await importModule(lfPath);
  const ldefMod = lmod.default?.default ? lmod.default.default : lmod.default;
  const lmodGetStaticPaths = lmod.getStaticPaths || ldefMod?.getStaticPaths;
  const lmodRevalidate = lmod.revalidate ?? ldefMod?.revalidate;
  if (!getStaticPaths && lmodGetStaticPaths) {
    getStaticPaths = lmodGetStaticPaths;
  }
  if (revalidate === undefined && lmodRevalidate !== undefined) {
    revalidate = lmodRevalidate;
  }
}
...
if ((isLocalPage || hasLocalLayout) && !(await isDynamicRoute(revalidate))) {
  // expands getStaticPaths and recurses with concrete params
} else {
  // defers dynamic segment in dynamicStructure without expanding layout_functions.getStaticPaths
}
```

Because `page_functions.ts` sets `revalidate = 0`:
1. `revalidate === undefined` is `false`, so `lmodRevalidate` (`false`) is ignored.
2. `!(await isDynamicRoute(revalidate))` evaluates to `false`, blocking expansion **even though `hasLocalLayout` is `true` and the layout itself is static (`!isDynamicRoute(lmodRevalidate)`)**.
3. Importantly, when `collectPages()` recurses into `dynamicPath` with expanded `segments`/`params`, the bottom of `collectPages()` (**lines 955–980**) **already** re-evaluates `page_functions.ts`'s own `revalidate` via `isPageDynamicForParams`:
   ```js
   const isPageDynamicForParams = pagePath ? await isDynamicRoute(revalidate, dParams) : false;
   ...
   if (pagePath && !isPageDynamicForParams && !doNotPushAtEnd) {
     pages.push({ ... });
   }
   ```
   So expanding `[lang]` for the static layout + static descendants will **not** accidentally pre-render the dynamic `src/[lang]/page.tsx`!

### Suggested Fix in Dinou

Track page and layout metadata separately in all 4 dynamic-segment branches of `collectPages()` in `dinou/core/build-static-pages.js` (extracting a small helper avoids duplicating this logic 4 times):

```js
let pageGetStaticPaths, pageRevalidate;
if (pageFunctionsPath) {
  const module = await importModule(pageFunctionsPath);
  const defMod = module.default?.default ? module.default.default : module.default;
  pageGetStaticPaths = module.getStaticPaths || defMod?.getStaticPaths;
  pageRevalidate = module.revalidate ?? defMod?.revalidate;
}

let layoutGetStaticPaths, layoutRevalidate;
const lfPath = getLayoutFunctionsPath(dynamicPath);
if (lfPath) {
  const lmod = await importModule(lfPath);
  const ldefMod = lmod.default?.default ? lmod.default.default : lmod.default;
  layoutGetStaticPaths = lmod.getStaticPaths || ldefMod?.getStaticPaths;
  layoutRevalidate = lmod.revalidate ?? ldefMod?.revalidate;
}

// Effective revalidate for the local page (falls back to layoutRevalidate only if page did not specify one)
const effectivePageRevalidate =
  pageRevalidate !== undefined ? pageRevalidate : layoutRevalidate;

const canExpandForPage =
  Boolean(isLocalPage) && !(await isDynamicRoute(effectivePageRevalidate));
const canExpandForLayout =
  Boolean(hasLocalLayout) && !(await isDynamicRoute(layoutRevalidate));

// Choose static paths from whichever side(s) are statically expandable:
// - If the local page is static, prefer its own getStaticPaths (falling back to layoutGetStaticPaths).
// - If the local page is dynamic (revalidate = 0) but the layout is static, still expand layoutGetStaticPaths
//   so the static layout and any static descendant pages inherit the resolved segment params.
const getStaticPathsToExpand = canExpandForPage
  ? pageGetStaticPaths || layoutGetStaticPaths
  : canExpandForLayout
    ? layoutGetStaticPaths
    : undefined;

if ((canExpandForPage || canExpandForLayout) && getStaticPathsToExpand) {
  // Existing path expansion & recursive collectPages(dynamicPath, ...) loop.
  // Inside the recursive call:
  // - Static layout is registered at line 138
  // - Static descendant pages receive bound params (e.g. { lang: "en" }, { lang: "es" })
  // - Dynamic local page.tsx is still skipped at line 979 via !isPageDynamicForParams
} else {
  // Existing deferred dynamicStructure branch
}
```

*(Bonus edge case: if BOTH `canExpandForPage` and `canExpandForLayout` are `true` and BOTH define distinct `getStaticPaths` sets, consider taking the union of both lists deduplicated by normalized segments so a layout with `["en", "es"]` and a page with extra static params don't drop paths.)*

### Verification Checklist

1. **Dynamic index + static layout + static child without own `getStaticPaths`:**
   - `src/[lang]/layout_functions.ts` (`revalidate = false`, `getStaticPaths = ["en", "es"]`)
   - `src/[lang]/page_functions.ts` (`revalidate = 0`)
   - `src/[lang]/faq/page.tsx` (no `page_functions.ts`)
   - Assert `dinou build` pre-renders `/en/faq`, `/es/faq`, and layouts `en` & `es`, while **not** pre-rendering `/en` or `/es`.
2. **Dynamic index + dynamic layout (`layout_functions.ts` `revalidate = 0`):**
   - Assert neither `/en` nor `/en/faq` is expanded via `layout_functions.ts`.
3. **Static index without `page_functions.ts` + static layout:**
   - Assert `/en` and `/es` still inherit `layout_functions.getStaticPaths()` and `layout_functions.revalidate` identically to current behavior.
4. **Apply identically across all 4 dynamic segment kinds:** `[param]`, `[[param]]`, `[...param]`, `[[...param]]`.
