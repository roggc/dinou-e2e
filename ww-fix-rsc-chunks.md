# Fix: Missing RSC Chunks (`ERR_MODULE_NOT_FOUND`) After Transient Syntax Error in `dinou dev` (`dinou/node/dev.js`)

## Summary

While `dinou dev` (Dinou `10.1.2`) is running, if a transient syntax error triggers a failed rebuild of the RSC engine (`ctxA.rebuild()`), subsequent Server Function calls fail permanently with `ERR_MODULE_NOT_FOUND` — **even after the syntax error is fixed and saved**:

```text
[Dinou] Error executing server function: Error [ERR_MODULE_NOT_FOUND]: Cannot find module '<project>\.dinou\node-dev\chunks\rsc\file-system-MBDK44MA.mjs' imported from <project>\.dinou\node-dev\rsc-engine.mjs
    at finalizeResolution (node:internal/modules/esm/resolve:271:11)
    at moduleResolve (node:internal/modules/esm/resolve:861:10)
    ...
  code: 'ERR_MODULE_NOT_FOUND',
  url: 'file:///<project>/.dinou/node-dev/chunks/rsc/file-system-MBDK44MA.mjs'
```

Inspecting `.dinou/node-dev/` immediately after the syntax error is fixed reveals:
- `.dinou/node-dev/ssr-engine.mjs` exists with the latest timestamp (rebuilt on the fix save),
- `.dinou/node-dev/rsc-engine.mjs` **is completely missing from disk**, and
- all recently emitted chunks in `.dinou/node-dev/chunks/rsc/` (including `file-system-MBDK44MA.mjs`) **were deleted from disk** and never regenerated.

---

## Root Cause (Two Interacting Issues)

This bug is caused by two behaviors interacting in `dinou/node/dev.js`:

### 1. `esbuild.context()` deletes all previously emitted outputs when `rebuild()` fails (`write: true`)

Both `ctxA` (`createRscContext`, `dinou/node/dev.js:1698–1735`) and `ctxB` (`createSsrContext`, `dinou/node/dev.js:1739–1781`) use `esbuild.context()` with `splitting: true`, `outdir: devDir`, and esbuild's default `write: true`.

Internally, esbuild's incremental context tracks every output file it wrote on the previous successful build (`rsc-engine.mjs` and every hashed chunk under `chunks/rsc/[name]-[hash].mjs`). When a subsequent `ctxA.rebuild()` **fails** (for example, due to a syntax error while editing), **esbuild deletes all output files it previously wrote to disk** before rejecting the promise.

Verified directly in isolation with `esbuild`:
```text
After build 1 (valid):        outdir = ['chunks', 'rsc-engine.mjs'], chunks/rsc = ['b-YGD7TALE.mjs']
After build 2 (syntax error): outdir = ['chunks'],                   chunks/rsc = []
```

Meanwhile, in the running Node process, `rscModule` still holds the previously imported V8 module reference (`rsc-engine.mjs`), whose lazy `routeModules` / server-function dynamic imports (`() => import("./chunks/rsc/file-system-MBDK44MA.mjs")`) now point to **deleted files on disk**.

### 2. Fixing the error does not re-trigger `ctxA.rebuild()` when `hasServerChanges` is `false`

Consider the exact sequence when editing a `"use client"` file (e.g., `src/page.jsx`):

1. **Save 1 (transient syntax error in a `"use client"` file):**
   - `doRebuildBatch()` runs (`dinou/node/dev.js:2015`).
   - Either `needsStructureRebuild` becomes `true` (e.g., broken syntax altered `parseExports` / `clientDirectiveChanged` / structure change) and triggers `await Promise.all([ctxA.rebuild(), ctxB.rebuild()])` (`dinou/node/dev.js:2267`), OR a batch containing both client and server files fails in `ctxA.rebuild()`.
   - `ctxA.rebuild()` throws → esbuild wipes `rsc-engine.mjs` and `chunks/rsc/*.mjs` from disk.
   - `doRebuildBatch()` catches the error (`dinou/node/dev.js:2340`), logs `❌ [Dinou Dev] Rebuild error:`, and returns without recording that `ctxA` (or `ctxB`) is now missing/broken on disk.
2. **Save 2 (the user fixes the syntax error in `src/page.jsx` and saves):**
   - `src/page.jsx` is `"use client"`, so `hasClientChanges = true` and **`hasServerChanges = false`** (`dinou/node/dev.js:2207–2212`).
   - If `needsStructureRebuild` is `false` on this recovery save, `doRebuildBatch()` enters the incremental `else` branch (`dinou/node/dev.js:2292–2306`):
     ```js
     const rebuildTasks = [];
     if (hasServerChanges) {
       rebuildTasks.push((async () => {
         await ctxA.rebuild();
         // ...
       })());
     }
     if (hasClientChanges) {
       rebuildTasks.push(syncSsrEngine());
     }
     ```
   - Only `ctxB` (`ssr-engine.mjs`) is rebuilt! `ctxA.rebuild()` is **never called**.
   - As a result, `.dinou/node-dev/rsc-engine.mjs` and `.dinou/node-dev/chunks/rsc/*.mjs` remain **permanently deleted** until the user manually restarts `dinou dev` or happens to edit a server file.
3. **Next Server Function call (or lazy RSC route import):**
   - The stale in-memory `rscModule` executes `import("./chunks/rsc/file-system-MBDK44MA.mjs")` → `ERR_MODULE_NOT_FOUND`.

*(The exact symmetric failure can also happen to `ctxB` if `ctxB.rebuild()` fails during a structure/mixed rebuild and the subsequent fix only sets `hasServerChanges = true`.)*

---

## Fix Applied (`dinou/node/dev.js`)

The following surgical changes were applied directly in `dinou/node/dev.js` (apply the same pattern to Bun/Deno dev servers in the main `dinou` repository if they share `ctxA`/`ctxB` incremental rebuild contexts):

### 1. Startup-Only Stale Chunk Cleanup (`dinou/node/dev.js`, around line 180)
Inside the existing `if (process.env.DINOU_STANDALONE_SERVER !== "true")` startup cleanup block, prune stale `.dinou/node-dev/chunks` once on startup so old hashed chunks do not accumulate across sessions, while **never** deleting chunks during an active dev session:

```js
try {
  fs.rmSync(path.join(devDir, "chunks"), { recursive: true, force: true });
} catch (e) {}
```

### 2. Non-Destructive Disk Writes (`write: false`) + Content-Addressed Skip (`dinou/node/dev.js`, lines 1700–1835)
- Added `write: false` to both `createRscContext()` and `createSsrContext()`.
- Added `rscNeedsRecovery` / `ssrNeedsRecovery`, `writeEsbuildOutputs(result)`, `rebuildRscEngine()`, and `rebuildSsrEngine()`:

```js
let rscNeedsRecovery = false;
let ssrNeedsRecovery = false;

const devChunksDirPrefix = path.join(devDir, "chunks") + path.sep;

function writeEsbuildOutputs(result) {
  if (!result || !Array.isArray(result.outputFiles)) return;
  const createdDirs = new Set();
  for (const outFile of result.outputFiles) {
    const outPath = outFile.path;
    const isHashedChunk = outPath.startsWith(devChunksDirPrefix);
    if (isHashedChunk) {
      try {
        const st = fs.statSync(outPath);
        if (st.size === outFile.contents.byteLength) {
          continue; // Content-addressed chunk already on disk
        }
      } catch (e) {}
    }
    const dir = path.dirname(outPath);
    if (!createdDirs.has(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      createdDirs.add(dir);
    }
    fs.writeFileSync(outPath, outFile.contents);
  }
}

async function rebuildRscEngine() {
  try {
    const result = await ctxA.rebuild();
    writeEsbuildOutputs(result);
    rscNeedsRecovery = false;
    return result;
  } catch (err) {
    rscNeedsRecovery = true;
    throw err;
  }
}

async function rebuildSsrEngine() {
  try {
    const result = await ctxB.rebuild();
    writeEsbuildOutputs(result);
    ssrNeedsRecovery = false;
    return result;
  } catch (err) {
    ssrNeedsRecovery = true;
    throw err;
  }
}
```

### 3. Routed All `ctxA.rebuild()` / `ctxB.rebuild()` Call Sites + Automatic Recovery
- Routed every rebuild call site (`syncSsrEngine`, `doInitialBuild`, `DINOU_BUILD_DEV_ONLY`, `doRebuildBatch` structure & incremental branches, `triggerTsconfigReload`, `triggerDinouConfigReload`, and `syncWithClientManifest`) through `rebuildRscEngine()` / `rebuildSsrEngine()` (also setting `ssrNeedsRecovery = true` in `syncSsrEngine`'s `catch`).
- In `doRebuildBatch()`'s incremental branch (and in the `needsClientBundlerRestart && !needsStructureRebuild` early-return branch), forced recovery whenever an engine previously failed or its outfile is missing:

```js
const shouldRebuildRsc =
  hasServerChanges || rscNeedsRecovery || !fs.existsSync(rscOutfile);
const shouldRebuildSsr =
  hasClientChanges || ssrNeedsRecovery || !fs.existsSync(ssrOutfile);
```

- In `doRebuildBatch()`'s `catch (err)` block, cleared `pendingBroadcastReload = false`, `pendingBroadcastStyleUpdate = false`, and `pendingBroadcastRscPaths.clear()` so a failed rebuild (e.g., when `needsClientBundlerRestart` already set `pendingBroadcastReload = true` before `rebuildRscEngine()` / `rebuildSsrEngine()` threw) never flushes a spurious `{ type: "reload" }` to the browser onto broken output.

### 4. Exact SSR Sync for Shared Non-`"use client"` Dependencies (`ctxB` `metafile: true`)
- **Additional issue caught during regression testing:** Editing a shared non-`"use client"` module (e.g., `src/lib/shared.ts` holding constants, helpers, or shared components) that is imported by a `"use client"` component updated the browser bundle (`isClientRelevant === true`) and `ctxA` (`hasServerChanges === true`), but previously left `hasClientChanges === false` — causing `ctxB` (`ssr-engine.mjs`) to stay on the old version and emit a React 19 hydration mismatch (`server rendered text didn't match the client`) on `F5` reload until a `"use client"` file was touched.
- **Fix applied in `dinou/node/dev.js`:**
  - Enabled `metafile: true` and `absWorkingDir: projectRoot` on `createSsrContext()` (`ctxB`).
  - Added `ssrInputFiles`, `updateSsrInputFiles(result?.metafile)` (invoked on every successful `rebuildSsrEngine()`), and `isSsrTrackedFile(absFilePath)` to record the exact set of non-`node_modules` project files bundled into `ctxB` (case-insensitive normalized on Windows, stripping plugin namespaces while preserving drive letters).
  - In `doRebuildBatch()`:
    ```js
    const isSsrSharedDep =
      !isServerFile &&
      !isCssFile &&
      !isAssetFile &&
      isSsrTrackedFile(absFilePath);

    if (isClientFile || isSsrSharedDep || cssModuleClassesChanged || isAssetFile) {
      hasClientChanges = true;
    }
    ```
  - **Zero wasted rebuilds:** pure server-only helpers imported only by Server Components never enter `ctxB`'s `metafile.inputs`, so `isSsrTrackedFile()` returns `false` and `ctxB` is not rebuilt needlessly. Meanwhile, any shared helper/constant/component transitively imported by a `"use client"` module immediately syncs `ctxB` (`ssr-engine.mjs`) alongside the client bundle, eliminating dev hydration mismatches across Esbuild, Rollup, and Webpack.

### Why Combining Both Safeguards Is Safe and Non-Breaking
- **While a syntax error exists (between Save 1 and Save 2):** `ctxA.rebuild()` / `ctxB.rebuild()` still fail and log the exact syntax error in the dev terminal, **without** deleting the last-known-good `rsc-engine.mjs` and `chunks/rsc/*.mjs` from disk — so background Server Functions and in-flight requests never throw misleading `ERR_MODULE_NOT_FOUND` errors.
- **When the syntax error is fixed (Save 2):** `rscNeedsRecovery` / `ssrNeedsRecovery` guarantee both engines automatically recompile and reload in V8 on the user's normal fix save — even when the fixed file is `"use client"` (`hasServerChanges === false`) or server-only (`hasClientChanges === false`).
- **Faster incremental rebuilds on Windows/NTFS:** skipping writes for unchanged content-addressed chunks under `.dinou/node-dev/chunks/` avoids unnecessary disk churn and antivirus rescans on every edit.

---

## Recommended E2E / Regression Tests for `dinou-e2e`

Please add automated tests covering the following dev-mode recovery scenarios:

1. **Transient syntax error in a `"use client"` component followed by fix + Server Function invocation (primary regression test)**
   - Start `dinou dev` on an app containing a `"use client"` page/component that invokes a `"use server"` function (e.g. `src/server-functions/actions.ts`).
   - Verify initial SSR load (`HTTP 200`) and verify the Server Function executes cleanly.
   - Introduce a syntax error in the `"use client"` file (e.g. unclosed JSX/export change that causes a rebuild error in `ctxA`/`ctxB`).
   - Wait for the failed rebuild log, and assert:
     - `.dinou/node-dev/rsc-engine.mjs` and previously emitted `chunks/rsc/*.mjs` **still exist on disk** (verifies Safeguard 2).
     - Calling the Server Function while the client file is broken does **not** throw `ERR_MODULE_NOT_FOUND`.
   - Restore valid syntax in the `"use client"` file and save (do **not** touch any server file).
   - Wait for the rebuild to complete, and assert:
     - `.dinou/node-dev/rsc-engine.mjs` exists and was freshly rebuilt (verifies Safeguard 1).
     - Calling the Server Function succeeds with `HTTP 200` and zero `ERR_MODULE_NOT_FOUND` errors.
     - Requesting the SSR page returns the updated content.

2. **Transient syntax error in a `"use server"` file followed by fix**
   - Break a `"use server"` file with a syntax error, wait for rebuild failure, assert previous `rsc-engine.mjs` & chunks were not wiped, then fix and save the `"use server"` file.
   - Assert subsequent Server Function calls execute the updated implementation cleanly with zero `ERR_MODULE_NOT_FOUND`.

3. **Manual deletion / missing `rsc-engine.mjs` self-healing check**
   - While `dinou dev` is running, simulate a missing `.dinou/node-dev/rsc-engine.mjs` (or failed structure rebuild), then save a `"use client"` file.
   - Assert `!fs.existsSync(rscOutfile)` triggers `ctxA.rebuild()` and restores `rsc-engine.mjs` + `chunks/rsc/*.mjs` automatically.

4. **Symmetric SSR recovery (`ssrNeedsRecovery`)**
   - Trigger a failure during a structure rebuild where `ctxB` fails, then fix a server-only or shared file.
   - Assert `ctxB` (`ssr-engine.mjs`) recovers automatically and SSR renders without error.

5. **Clean incremental edit of a shared non-`"use client"` module imported by a `"use client"` component (zero hydration mismatch + zero wasted SSR rebuild for server-only helpers)**
   - Edit `src/lib/shared.ts` (no `"use client"`, imported by `"use client"` `src/page.tsx`) without any syntax error or structure rebuild (`SHARED_V2` → `SHARED_V3`).
   - Assert raw SSR HTML (`GET /`) immediately contains `SHARED_V3` and full browser reload hydrates with **zero** hydration mismatch errors.
   - Edit a pure server-only helper (`src/lib/server-only-helper.ts`, imported only by a Server Component route `/server-only`) and assert `ssr-engine.mjs` mtime is **not** churned while `/server-only` reflects the updated server helper value.
