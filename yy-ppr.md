# Future Enhancement Proposal: Simplifying PPR `metadata.holes` Sync in `revalidatePage()` (`onlyRefreshSlots: true`)

> **Status:** Implemented & Verified (`dinou@10.3.1` — Esbuild, Rollup & Webpack)  
> **Severity:** Low / Optimization — keeps `metadata.json.holes` 1-to-1 with `shell.html`  
> **Scope:** `dinou/core/cache-revalidate.js` (`revalidatePage()`)  
> **Related Work:** Segment-scoped PPR hole IDs and layout-only revalidation sync (`ww-dinou-ppr.md`, introduced in `dinou@10.2.1`)

---

## 1. Background & Current Behavior (`dinou@10.2.1`)

In `dinou/core/cache-revalidate.js` (lines 1053–1077), when `revalidatePage(reqPath, { onlyRefreshSlots: true })` takes the fast slot-splicing path (`didSpliceOnlyPageSlots === true`), it does not re-execute `page.tsx` under `runWithPprContext`. Instead, it deserializes `shell.page.json`, splices only the refreshed `<DinouCacheSlot>` nodes, and composes a fresh `shell.html` from the current `activeLayoutRscText` (`leafHoles`) + the updated `pageRscForCompose`.

To keep `currentMeta.holes` synchronized with any prior `revalidateLayout()` that added or removed layout `<Suspense>` boundaries (`ppr-hole-l-*`), `10.2.1` merges the current `leafHoles` with the preserved page holes (`ppr-hole-p-*`) from `currentMeta.holes`:

```js
currentMeta.ppr = true;
currentMeta.pagePpr = Boolean(isPagePpr);
const hasScopedLayoutHoles =
  leafHoles.length === 0 ||
  leafHoles.every((h) => String(h).startsWith("ppr-hole-l-"));
const mergedHoles =
  onlyRefreshSlots && didSpliceOnlyPageSlots && Array.isArray(currentMeta.holes)
    ? hasScopedLayoutHoles
      ? Array.from(
          new Set([
            ...leafHoles,
            ...currentMeta.holes.filter(
              (h) => !String(h).startsWith("ppr-hole-l-")
            ),
          ])
        )
      : currentMeta.holes
    : Array.from(new Set([...leafHoles, ...pageHoles]));
if (
  mergedHoles.length > 0 ||
  !didSpliceOnlyPageSlots ||
  !Array.isArray(currentMeta.holes)
) {
  currentMeta.holes = mergedHoles;
}
```

---

## 2. Narrow Remaining Edge Case (Harmless at Runtime)

Consider the following sequence on a PPR route whose page segment has **0 dynamic holes** (`pagePpr === false` or all page `<Suspense>` boundaries use `noDynamic()`):

1. Originally, an ancestor `ppr = true` layout had at least one dynamic hole (e.g., `["ppr-hole-l-root-1"]`), so `metadata.json` stored `holes: ["ppr-hole-l-root-1"]`.
2. A layout-only `revalidateLayout()` removes **all** dynamic `<Suspense>` boundaries from that layout (`leafHoles = []`).
3. Before any HTTP `GET` triggers lazy HTML re-composition in `handler.js`, a page `<DinouCacheSlot>` expires or is refreshed via `revalidatePage(reqPath, { onlyRefreshSlots: true })`.
4. `mergedHoles` evaluates to `[]`, `didSpliceOnlyPageSlots` is `true`, and `Array.isArray(currentMeta.holes)` is `true` — so the `if (mergedHoles.length > 0 || !didSpliceOnlyPageSlots || !Array.isArray(currentMeta.holes))` guard skips overwriting `currentMeta.holes`, leaving the stale `["ppr-hole-l-root-1"]` in `metadata.json` until the next full page revalidation or lazy HTML re-composition.

### Why This Is Harmless in Production (`10.2.1`)

- In `dinou/core/ppr-runtime.js`, `handlePprResume()` always extracts the actual `data-ppr-hole` markers present in `shellPrelude` whenever `shellPrelude` is a string (`if (extracted.length > 0 || Array.isArray(metadata?.holes)) holes = extracted;`).
- Therefore, even if `metadata.json` transiently holds a stale non-empty `holes` array, `handlePprResume()` sees `extracted = []` from the newly composed `shell.html`, takes the 0-hole fast path, emits zero phantom `<template>` chunks, and causes zero hydration mismatches (`#418`).
- The only minor side effect is that `isZeroHolePprRoute` in `handler.js` (which checks `cachedItem.metadata?.holes?.length === 0` before calling `handlePprResume()`) skips the pre-snapshot 0-hole shortcut on that request and reads `shell.page.json` / `shell.layout.json` unnecessarily once.

---

## 3. Proposed Future Simplification

Immediately after `revalidatePage()` composes `newHtml` from `activeLayoutRscText` + `pageRscForCompose` (lines 1162–1201 of `dinou/core/cache-revalidate.js`), `newHtml` is already the **single causal source of truth** for every `data-ppr-hole` placeholder in the persisted `shell.html` — identical to how lazy HTML re-composition in `dinou/core/handler.js` computes `updatedMeta.holes`.

Extracting `currentMeta.holes` directly from `newHtml` when `isRoutePpr && didRenderNewHtml && newHtml`:

```js
if (isRoutePpr && didRenderNewHtml && typeof newHtml === "string") {
  currentMeta.holes = Array.from(
    new Set(
      [...newHtml.matchAll(/data-ppr-hole="(ppr-hole-[a-zA-Z0-9_-]+)"/g)].map(
        (m) => m[1]
      )
    )
  );
}
```

### Benefits

1. **Single source of truth:** `metadata.json.holes` is guaranteed to match `shell.html` 1-to-1 in every case — adding holes, removing some holes, or removing **all** holes down to `[]`.
2. **No format-mixing edge cases:** Automatically handles both scoped (`ppr-hole-l-*` / `ppr-hole-p-*`) and legacy flat (`ppr-hole-\d+`) IDs without prefix heuristics (`hasScopedLayoutHoles`).
3. **Preserves the 0-hole fast path immediately:** When the last layout hole is removed on a 0-page-hole route during `onlyRefreshSlots: true`, `currentMeta.holes` immediately transitions to `[]`, keeping `isZeroHolePprRoute` active on the very next request.

### Suggested Verification When Implemented

- Extend `tests/unit/ppr-scoped-holes-and-cold-isg-layout.test.mjs` with a route where:
  - Layout (`ppr = true`) initially has 1 conditional `<Suspense>` hole (`ppr-hole-l-*`),
  - Child page (`ppr = false`, or `ppr = true` with 0 dynamic holes) contains a `<DinouCacheSlot tag="leaf-slot" revalidate={3600}>`,
  - Layout toggles its conditional `<Suspense>` off + calls `revalidateLayout()`,
  - Immediately afterward (before any `GET`), `revalidateTag("leaf-slot")` triggers `revalidatePage(..., { onlyRefreshSlots: true })`,
  - Assert persisted `metadata.json` has `holes: []` and `GET` takes the 0-hole path cleanly.
