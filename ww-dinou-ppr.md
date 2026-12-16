# Dinou 10.2.0 PPR Bug Report: Off-by-N Hole ID Misalignment When a PPR Layout Renders `<Suspense>` After `{children}`

- **Affected Version:** `dinou@10.2.0`
- **Subsystem:** Partial Prerendering (PPR) + Nested Layout Composition + Parallel Route Slots (`@slot`)
- **Severity:** High — Silent content misrouting & dropped `<Suspense>` holes (rendered content from Hole *k+1* streams into DOM placeholder *k*, and the first page hole can be silently dropped)
- **Discovered In:** Tiendly (`src/ops/[shop]/layout.tsx` + `src/ops/[shop]/@alerts/page.tsx` + `src/ops/[shop]/page.tsx`)

---

## 1. Executive Summary

When a layout segment with `ppr = true` (root or nested) renders **any `<Suspense>` boundary after `{children}` in JSX** (for example: a right-hand parallel slot `<aside><Suspense>{alerts}</Suspense></aside>` or a dynamic footer) and its descendant page also has `ppr = true` with `<Suspense>` boundaries:

1. **At build / ISG shell composition time**, Dinou assigns sequential `ppr-hole-N` IDs **layout-chain-first, then page** (`layout` gets `1..L`, `page` starts at `L + 1`).
2. **At runtime streaming / splicing time**, `streamDynamicHoles()` and `spliceDynamicHolesIntoShell()` traverse the **full composed JSX tree in document pre-order (DFS)** with a single flat `holeIndex` counter (`1, 2, 3, ...`).

Because `{children}` is visited **before** the layout's post-`{children}` `<Suspense>` during runtime DFS, the runtime counter diverges from the build-time IDs by the number of post-`{children}` layout `<Suspense>` boundaries. Every page hole receives the wrong `ppr-hole-N` ID, causing:

- The first *k* page hole(s) to collide with layout hole IDs (or be **silently skipped** if the layout hole was not in `knownHoleIds`),
- Every subsequent page hole to stream into the **previous** page hole's `<div data-ppr-hole="...">` DOM placeholder, and
- The layout's post-`{children}` `<Suspense>` (e.g. `@alerts`) to stream into the **last page hole's** DOM placeholder!

In addition, a secondary issue exists in `renderSingleLayoutLevel()` when probing parallel `@slot` modules before the main PPR render pass (Section 4.2).

---

## 2. Minimal Reproduction

### 2.1. Route Structure

```text
src/
├── layout.tsx                   # Root Layout (ppr = true) with 1 <Suspense> BEFORE {children}
├── layout_functions.ts          # export const ppr = true; export const revalidate = 3600;
└── ops/
    └── [shop]/
        ├── layout.tsx           # Nested Layout (ppr = true) with <Suspense>{alerts}</Suspense> AFTER {children}
        ├── layout_functions.ts  # export const ppr = true; export const revalidate = 300;
        ├── @alerts/
        │   └── page.tsx         # Parallel slot (async RSC or <DinouCacheSlot>)
        ├── page.tsx             # Child Page (ppr = true) with 5 <Suspense> holes
        └── page_functions.ts    # export const ppr = true; export const revalidate = 60;
```

### 2.2. Minimal Code

**`src/layout_functions.ts`**
```ts
import type { LayoutFunctions } from "./dinou";
export const ppr: LayoutFunctions["ppr"] = true;
export const revalidate: LayoutFunctions["revalidate"] = 3600;
```

**`src/layout.tsx`** *(1 `<Suspense>` before `{children}`)*
```tsx
import { Suspense } from "react";
import type { LayoutProps } from "./dinou";

async function HeaderSessionHole() {
  await Promise.resolve();
  return <span>Signed-in User</span>;
}

export default function RootLayout({ children }: LayoutProps) {
  return (
    <html lang="en">
      <body>
        <header>
          <Suspense fallback={<span>Loading user...</span>}>
            <HeaderSessionHole />
          </Suspense>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
```

**`src/ops/[shop]/layout_functions.ts`**
```ts
import type { LayoutFunctions } from "./dinou";
export const ppr: LayoutFunctions["ppr"] = true;
export const revalidate: LayoutFunctions["revalidate"] = 300;
```

**`src/ops/[shop]/layout.tsx`** *(`<Suspense>{alerts}</Suspense>` placed AFTER `{children}`)*
```tsx
import { Suspense } from "react";
import type { LayoutProps } from "./dinou";

export default function OpsLayout({ children, alerts }: LayoutProps) {
  return (
    <div className="grid grid-cols-12">
      <div className="col-span-9">{children}</div>
      <aside className="col-span-3">
        <Suspense fallback={<div>Loading alerts...</div>}>
          {alerts}
        </Suspense>
      </aside>
    </div>
  );
}
```

**`src/ops/[shop]/@alerts/page.tsx`**
```tsx
import { DinouCacheSlot } from "dinou/server";
import type { SlotProps } from "./dinou";

async function AlertsContent({ shop }: { shop: string }) {
  await Promise.resolve();
  return <div>Alerts for {shop}</div>;
}

export default async function AlertsSlot({ params }: SlotProps) {
  return (
    <DinouCacheSlot id={`ops-${params.shop}-alerts`} revalidate={5}>
      {() => <AlertsContent shop={params.shop} />}
    </DinouCacheSlot>
  );
}
```

**`src/ops/[shop]/page_functions.ts`**
```ts
import type { PageFunctions } from "./dinou";
export const ppr: PageFunctions["ppr"] = true;
export const revalidate: PageFunctions["revalidate"] = 60;
```

**`src/ops/[shop]/page.tsx`** *(5 `<Suspense>` holes)*
```tsx
import { Suspense } from "react";
import { DinouCacheSlot } from "dinou/server";
import type { PageProps } from "./dinou";

async function Kpi({ label }: { label: string }) {
  await Promise.resolve();
  return <div>{label}</div>;
}

export default function OpsPage({ params }: PageProps) {
  const kpis = ["Catalog", "Sales", "Escrow", "Shipments", "Disputes"];
  return (
    <section className="grid grid-cols-5">
      {kpis.map((label) => (
        <Suspense key={label} fallback={<div>...</div>}>
          <DinouCacheSlot id={`ops-${params.shop}-${label}`} revalidate={15}>
            {() => <Kpi label={label} />}
          </DinouCacheSlot>
        </Suspense>
      ))}
    </section>
  );
}
```

### 2.3. Steps to Reproduce

1. Run `npm run build` and start the production server (`npm start`).
2. Request `GET /ops/retrolab-bcn`.
3. Inspect the streamed HTML `<div data-ppr-hole="...">` placeholders and `<template id="ppr-content-...">` chunks.

---

## 3. Observed vs. Expected Output (Actual Captured Trace)

### Actual Captured HTML Trace from `dinou@10.2.0`

**Placeholders rendered in the KPI grid of `shell.html`:**
```html
<div data-ppr-hole="ppr-hole-3">...</div> <!-- KPI #1 slot (Catalog)   -->
<div data-ppr-hole="ppr-hole-4">...</div> <!-- KPI #2 slot (Sales)     -->
<div data-ppr-hole="ppr-hole-5">...</div> <!-- KPI #3 slot (Escrow)    -->
<div data-ppr-hole="ppr-hole-6">...</div> <!-- KPI #4 slot (Shipments) -->
<div data-ppr-hole="ppr-hole-7">...</div> <!-- KPI #5 slot (Disputes)  -->
```

**Streamed `<template id="ppr-content-...">` chunks emitted at runtime:**
```text
ppr-hole-1 => "Carlos"                          (RootLayout header)           ✅ Correct
ppr-hole-2 => (NOT EMITTED — Catalog dropped!)                                ❌ Missing!
ppr-hole-3 => "Volumen ventas (30s)"            (KPI #2 -> KPI #1 DOM slot!)  ❌ Shifted -1
ppr-hole-4 => "En Escrow (15s)"                 (KPI #3 -> KPI #2 DOM slot!)  ❌ Shifted -1
ppr-hole-5 => "Envíos SLA (10s)"                (KPI #4 -> KPI #3 DOM slot!)  ❌ Shifted -1
ppr-hole-6 => "Disputas (5s)"                   (KPI #5 -> KPI #4 DOM slot!)  ❌ Shifted -1
ppr-hole-7 => "Alertas SLA (@alerts)"           (@alerts -> KPI #5 DOM slot!) ❌ Misrouted into page grid!
```

### Expected Behavior

- `RootLayout` header streams into `RootLayout`'s header placeholder.
- All 5 page KPIs (`Catalog`, `Sales`, `Escrow`, `Shipments`, `Disputes`) stream into their respective 5 KPI placeholders in the page grid.
- `@alerts` streams into `OpsLayout`'s `<aside>` sidebar placeholder.

---

## 4. Exact Root-Cause Analysis (Dinou 10.2.0 Source)

### 4.1. Primary Root Cause: Build-Time Layout-First Numbering vs. Runtime Pre-Order DFS Counter

Dinou's PPR build/composition layer and runtime streaming layer use **two incompatible numbering orders** whenever any layout contains a `<Suspense>` boundary **after** `{children}`:

1. **Per-level layout rendering (`dinou/core/layout-composition.js`, lines 339–388):**
   - `renderSingleLayoutLevel()` renders each layout level in isolation using `createLayoutChildrenPlaceholder()` for `children` and calls `resetPprHoles(0)` (line 348).
   - Every `<Suspense>` in that layout — **both before and after `{children}`** — increments the layout's local counter `1..ownSuspenseCount` (lines 380–382).
   - For `RootLayout`: `ownSuspenseCount = 1` (`ppr-hole-1`).
   - For `OpsLayout`: `ownSuspenseCount = 1` (`ppr-hole-1` locally, even though `<Suspense>{alerts}</Suspense>` appears **after** `{children}`).

2. **Layout-chain composition (`dinou/core/layout-composition.js`, lines 580–628):**
   - `composeLayoutChainFromOwnFragments()` iterates outermost → innermost, maintaining a single `runningOffset`:
     - `RootLayout`: `runningOffset = 0` → holes stay `ppr-hole-1`; `runningOffset` becomes `1`.
     - `OpsLayout`: `runningOffset = 1` → `shiftPprHoleIdsInTree(ownTree, 1)` shifts `OpsLayout`'s post-`{children}` hole to **`ppr-hole-2`**; `runningOffset` becomes `2`.
   - Returns `suspenseCount: runningOffset` (`2`), stored as `leafLayoutSuspenseCount` (`dinou/core/handler.js`, line 3480).

3. **Page rendering (`dinou/core/handler.js`, lines 4011–4012):**
   - Starts the page's hole counter at `leafLayoutSuspenseCount`:
     ```js
     const startIdx = isLayoutReq ? 0 : leafLayoutSuspenseCount;
     resetPprHoles(startIdx);
     ```
   - Thus the 5 page KPIs get **`ppr-hole-3`, `ppr-hole-4`, `ppr-hole-5`, `ppr-hole-6`, `ppr-hole-7`**.
   - **Notice the actual DOM order in the composed shell:**
     `[ppr-hole-1 (Root header), ppr-hole-3..7 (Page KPIs 1..5), ppr-hole-2 (OpsLayout @alerts)]`.

4. **Runtime streaming & splicing (`dinou/core/ppr-runtime.js`, lines 638–644 and lines 707, 886–897):**
   - Both `spliceDynamicHolesIntoShell()` and `streamDynamicHoles()` walk the **live composed tree** in pre-order DFS with a single flat counter:
     ```js
     let holeIndex = 0;
     // ...
     if (current?.type === Symbol.for("react.suspense") || current?.type === React.Suspense) {
       holeIndex++;
       const currentHoleId = `ppr-hole-${holeIndex}`;
       const shouldStream = hasExplicitHoles ? knownHoleIds.has(currentHoleId) : true;
     ```
   - Walking the live tree in pre-order DFS encounters `{children}` **before** `<Suspense>{alerts}</Suspense>`, so runtime assigns:
     - Root header → `holeIndex = 1` (`ppr-hole-1`)
     - Page KPI #1 (`Catalog`) → `holeIndex = 2` (`ppr-hole-2` — **mismatch!** Because `ppr-hole-2` wasn't even in `knownHoleIds`, `Catalog` was dropped!)
     - Page KPI #2 (`Sales`) → `holeIndex = 3` (`ppr-hole-3` — **clobbers KPI #1's slot!**)
     - Page KPI #3 (`Escrow`) → `holeIndex = 4` (`ppr-hole-4` — **clobbers KPI #2's slot!**)
     - Page KPI #4 (`Shipments`) → `holeIndex = 5` (`ppr-hole-5` — **clobbers KPI #3's slot!**)
     - Page KPI #5 (`Disputes`) → `holeIndex = 6` (`ppr-hole-6` — **clobbers KPI #4's slot!**)
     - OpsLayout `@alerts` → `holeIndex = 7` (`ppr-hole-7` — **clobbers KPI #5's slot!**)

> **Important Note:** This is **not specific to `@slot`**! The exact same bug occurs if **any** `ppr = true` layout (including `src/layout.tsx` itself) renders a `<Suspense>` boundary **after `{children}`** (e.g., a dynamic footer or right sidebar) above a `ppr = true` page.

---

### 4.2. Secondary Root Cause: Parallel `@slot` Error-Probe Runs at `suspenseDepth === 0`

In `dinou/core/layout-composition.js` (lines 248–280):

```js
const resolvedSlot = await runInLayoutSegment(
  () => asyncRenderJSXToClientJSX(elementToRender),
  layoutSegmentStore
);
updatedSlotElement =
  usePprContext && layoutEffectivePpr ? elementToRender : resolvedSlot;
```

When `usePprContext && layoutEffectivePpr` is true:
1. The pre-probe executes `asyncRenderJSXToClientJSX(elementToRender)` while **`suspenseDepth === 0`** (outside the `<Suspense>` that wraps `{alerts}` in `layout.tsx`), and **before** `resetPprHoles(0)` at line 348.
2. This causes two subtle side effects:
   - If the `@slot` renders a `<DinouCacheSlot>`, the probe executes and populates `slot.json` outside `<Suspense>`. When the real pass runs inside `<Suspense>{alerts}</Suspense>` (line 362), the slot hits cache synchronously without postponing, leaving `ownHoles = []` while still incrementing `ownSuspenseCount = 1` — which is why `ppr-hole-2` was absent from `knownHoleIds` in our trace while still shifting page holes by `+1`.
   - If the `@slot` reads `getContext()` / `req.cookies` / `useSearchParams()`, executing it at `suspenseDepth === 0` risks triggering a full-layout dynamic bailout even though the layout wraps `{slot}` in `<Suspense>`.

---

## 5. Proposed Fix Architecture

### 5.1. Recommended Fix for Primary Cause: Segment-Scoped PPR Hole IDs

Dinou **already** scopes `useId()` per segment (`_layout_`, `_page_`, `_slot_`, `_hole_`) and **already** tracks exact segment boundaries during runtime traversal in `ppr-runtime.js` (lines 806–820):

```js
if (isPageRootElement(current)) {
  await runInPageSegment(runEval);
  return;
}
if (isLayoutRootElement(current)) {
  const layoutScope = getLayoutRootScope(current);
  // ...
  await runInLayoutSegment(runEval, layoutStore);
  return;
}
```

Instead of assigning a single flat global integer `ppr-hole-${N}` and trying to reconcile build-time offsets (`shiftPprHoleIdsInTree` + `leafLayoutSuspenseCount`) with runtime pre-order DFS:

1. **Generate segment-scoped hole IDs in `runInSuspense()` (`dinou/core/ppr-context.js`):**
   - When inside a layout segment (`layoutStore.active && !isInsidePageSegment()`):
     increment `layoutStore.pprHoleCount` and emit `ppr-hole-l-${layoutStore.scopePrefix}-${layoutStore.pprHoleCount}` (e.g. `ppr-hole-l-root-1`, `ppr-hole-l-ops_retrolab-bcn-1`).
   - When inside a page segment (`pageStore.active`):
     increment `pageStore.pprHoleCount` and emit `ppr-hole-p-${pageStore.pprHoleCount}` (e.g. `ppr-hole-p-1` .. `ppr-hole-p-5`).
2. **Use the exact same segment-scoped counters in `streamDynamicHoles()` and `spliceDynamicHolesIntoShell()` (`dinou/core/ppr-runtime.js`):**
   - Because `traverse()` already enters `runInLayoutSegment(..., layoutStore)` and `runInPageSegment(...)` as it descends into each layout and page root, reading the active segment store produces the **exact same hole ID** regardless of whether layout `<Suspense>` boundaries appear before `{children}`, after `{children}`, or both!
3. **Additional Architectural Benefits:**
   - **Eliminates `shiftPprHoleIdsInTree()`, `runningOffset`, and `leafLayoutSuspenseCount` coupling:** Adding or removing a `<Suspense>` boundary during a layout-only revalidation (`revalidateLayout`) can no longer break or desynchronize cached child `page.rsc` / `shell.page.json` hole IDs.
   - **Preserves Horizontal + Temporal isolation** cleanly across arbitrary nesting depths (`Root → L1 → L2 → Page`) and mixed-PPR chains (`ppr=true` → `ppr=false` → `ppr=true`).

*(Alternative quick patch if keeping flat IDs were ever desired: count `ownSuspenseCountBeforeChildren` and `ownSuspenseCountAfterChildren` separately in `renderSingleLayoutLevel()`, shift page holes only by `beforeChildren`, and shift post-`{children}` layout holes by `pageSuspenseCount`. However, that requires knowing the child page's suspense count to finalize layout IDs, breaking layout/page cache independence. **Segment-scoped hole IDs are strictly superior and simpler.**)*

### 5.2. Recommended Fix for Secondary Cause (`@slot` Pre-Probe in PPR Layouts)

In `renderSingleLayoutLevel()` (`dinou/core/layout-composition.js`, lines 248–328):
- When `usePprContext && layoutEffectivePpr`, avoid eagerly evaluating `@slot` at `suspenseDepth === 0` before the layout renders.
- Instead, wrap each `slotElement` in a lightweight server-side error-catching wrapper (or intercept errors per-slot inside `asyncRenderJSXToClientJSX` during the real pass at line 362) so the `@slot` executes **once**, at the exact `suspenseDepth` where the layout mounts `{slot}`, while preserving isolated per-slot `error.tsx` boundaries and avoiding premature `<DinouCacheSlot>` caching or false dynamic bailouts.

---

## 6. Suggested Regression Tests for Dinou's Test Suite

1. **Layout `<Suspense>` after `{children}` (footer / right sidebar):**
   - `src/layout.tsx` (`ppr = true`) renders `<Suspense><HeaderHole /></Suspense>`, `{children}`, and `<Suspense><FooterHole /></Suspense>`.
   - `src/page.tsx` (`ppr = true`) renders 3 `<Suspense>` holes (`HoleA`, `HoleB`, `HoleC`).
   - Assert every `<template id="ppr-content-...">` maps to the exact matching `data-ppr-hole` container in the final DOM (`Header` → header, `HoleA/B/C` → page slots 1/2/3, `Footer` → footer).
2. **Nested PPR Layout + Parallel `@slot` after `{children}` + PPR Page:**
   - `RootLayout (ppr=true)` → `NestedLayout (ppr=true)` with `{children}` followed by `<Suspense>{alerts}</Suspense>` → `Page (ppr=true)` with multiple `<Suspense><DinouCacheSlot>` holes.
   - Assert zero dropped holes, zero shifted holes, and `@alerts` streams into `<aside>`, not into the page grid.
3. **Layout-only revalidation with changing `<Suspense>` count:**
   - Revalidate a `ppr = true` layout after adding a new `<Suspense>` boundary before `{children}` without re-rendering cached child pages; verify child page holes still align 100% with zero hydration mismatch (`#418`).
4. **Parallel `@slot` reading `getContext().req.cookies` inside `<Suspense>` in a `ppr = true` layout:**
   - Assert the layout remains a PPR Static Shell (no false dynamic bailout from pre-probing at `suspenseDepth === 0`).

---

## 7. Resolution (Fixed & Verified in Ejected `dinou/`)

- **Status:** **FIXED & VERIFIED** in the ejected local `dinou/core/` (ready to port upstream to `dinou@10.2.1+`).
- **Additional Subtlety Discovered During Verification:** Even after deferring the `@slot` pre-probe with `DinouSlotErrorBoundary`, parallel `@slot` elements were still marked with `markLayoutRootElement(..., layoutEffectivePpr, scope)`. When `asyncRenderJSXToClientJSX` descended into `{alerts}` inside `<Suspense>{alerts}</Suspense>`, hitting `isLayoutRootElement(jsx)` invoked `runWithSegmentPpr()`, which reset `suspenseDepth: 0` and `hasOuterSuspenseOutsideSlot: false` in the middle of `<Suspense>`! Guarding `isLayoutRootElement(jsx)` with `if (isSameLayoutScope && isInsideSuspense())` preserves the active `<Suspense>` context cleanly.

### Summary of Changed Files in `dinou/core/`

1. **`dinou/core/ppr-context.js`**
   - Added `pprHoleCount: 0` to `pageSegmentStorage` and `layoutSegmentStorage` stores and `allocatedHoles: []` to `runWithPprContext()`.
   - Exported `allocateScopedPprHoleId()` generating `ppr-hole-l-${scope}-${n}` inside layout segments and `ppr-hole-p-${n}` inside page segments.
   - Updated `runInSuspense()`, `enterSuspense()`, `getPprHoleCounter()`, `rollbackPprHolesAfter()` (LIFO rollback across segments), and `resetPprHoles()`.
2. **`dinou/core/render-jsx-to-client-jsx.js`**
   - Exported `DinouSlotErrorBoundary` (`$$dinouSlotErrorBoundary = true`) handled directly inside `asyncRenderJSXToClientJSXInner` so `@slot` error boundaries execute at the exact `<Suspense>` depth without prematurely postponing sync/`noDynamic()` slots or swallowing `dinou.ppr.postpone` / `dinou-internal-redirect`.
   - Preserved `suspenseDepth` when `isLayoutRootElement(jsx)` re-encounters the same layout `scopePrefix` inside `<Suspense>` (`if (isSameLayoutScope && isInsideSuspense())`).
3. **`dinou/core/ppr-runtime.js`**
   - Updated both `spliceDynamicHolesIntoShell()` and `streamDynamicHoles()` to enter `runInPageSegment` / `runInLayoutSegment` on marked root nodes and allocate IDs via `allocateScopedPprHoleId()` (with automatic fallback to legacy `ppr-hole-\d+` when inspecting pre-existing flat cache entries).
   - Updated `handlePprResume()` shell regexes from `ppr-hole-\d+` to `ppr-hole-[a-zA-Z0-9_-]+`.
4. **`dinou/core/layout-composition.js`**, **`dinou/core/get-jsx.js`**, **`dinou/core/build-static-pages.js`**
   - Replaced eager `suspenseDepth === 0` `@slot` pre-probes on PPR layouts with `DinouSlotErrorBoundary`.
   - Passed `layoutScope` to `markLayoutRootElement()` in `build-static-pages.js` and initialized `pprHoleCount: 0` in segment stores.
5. **`dinou/core/handler.js`**, **`dinou/core/ppr-runtime.js`**, **`dinou/core/cache-revalidate.js`** *(follow-up fix caught by Scenario #3 regression test)*
   - Updated lazy HTML re-composition (`handler.js`) to recompute `updatedMeta.holes` from `recomposedHtml` whenever `isPprRoute` so layout-only revalidations (`revalidateLayout()`) that add or remove `<Suspense>` boundaries persist the exact updated hole set into `metadata.json`.
   - Updated `handlePprResume()` (`ppr-runtime.js`) to derive active `holes` directly from `shellPrelude`'s `data-ppr-hole` markers whenever `shellPrelude` is a string (falling back to `metadata?.holes`), preventing dropped or phantom holes if `metadata.json` lags behind a recomposed shell.
   - Updated `revalidatePage(..., { onlyRefreshSlots: true })` (`cache-revalidate.js`) to merge fresh scoped `leafHoles` (`ppr-hole-l-*`) with preserved page holes instead of keeping stale layout holes in `currentMeta.holes`.

### Live Verification Results (After Re-Enabling `ppr = true` on `src/ops/[shop]/layout_functions.ts`)

- `ops/retrolab-bcn/layout.metadata.json`: `ownHoles: ["ppr-hole-l-ops_retrolab-bcn-1"]`, `holes: ["ppr-hole-l-root-1", "ppr-hole-l-ops_retrolab-bcn-1"]`.
- `ops/retrolab-bcn/metadata.json`: `holes: ["ppr-hole-l-root-1", "ppr-hole-l-ops_retrolab-bcn-1", "ppr-hole-p-1", "ppr-hole-p-2", "ppr-hole-p-3", "ppr-hole-p-4"]`.
- Live `GET /ops/retrolab-bcn`: exact 6/6 1-to-1 match between `<div data-ppr-hole="...">` placeholders and `<template id="ppr-content-...">` chunks (`RootLayout` → `Carlos`, KPI #1 baked in shell, KPIs #2–#5 → `ppr-hole-p-1..4`, `@alerts` → `ppr-hole-l-ops_retrolab-bcn-1`).
- Live soft-navigation `/____rsc_layout____/ops/retrolab-bcn` & `/____rsc_page____/ops/retrolab-bcn`: 100% spliced with zero remaining `data-ppr-hole` placeholders.
- Live 3-level nested `/ops/retrolab-bcn/cube/xyz`: exact 5/5 1-to-1 alignment (`noDynamic()` baked into shell, `@alerts` routed to `<aside>`).

### Automated Regression Coverage (`dinou-e2e`, Verified for `dinou@10.2.1`)

- **`tests/unit/ppr-scoped-holes-and-cold-isg-layout.test.mjs`** (runs in `npm run test:unit` across **Esbuild, Rollup & Webpack**): verifies post-`{children}` layout `<Suspense>`, nested Tiendly `@alerts` (`cookies` + `<DinouCacheSlot>`) + 5 KPIs, `revalidateLayout("/")` adding and removing a conditional `<Suspense>` before `{children}` without re-rendering cached child pages (including `metadata.json` persistence), and `DinouSlotErrorBoundary` error isolation into `@slot/error.tsx`.
- **`tests/e2e/ppr-scoped-holes-and-cold-isg-layout.spec.ts`** (runs in `npm run test:e2e:standalone`): verifies real-browser hydration, interactivity, `F5` reload, and post-`revalidateLayout()` alignment with **0 `#418`/`#425` hydration errors**.
- **`src/t-ppr-scoped-cold-isg/` + `e2e/ppr-scoped-cold-isg.spec.ts`** (runs across the full CI matrix: Node DEV, Node AOT, Cloudflare Workers, Deno & Bun; pure in-memory state with `reset_layout`): verified **3/3** in `dev:esbuild` and **9/9** across Chromium, Firefox & WebKit in `start:node:esbuild`.
- **Zero-regression full suite runs:** Chromium `dev:esbuild` (**289/289 passed**) and `build:node:esbuild` + `start:node:esbuild` (**371/371 executable passed**, 0 failed).
