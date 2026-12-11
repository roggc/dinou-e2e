# Fix: Temporal Dead Zone (TDZ) Crash in Dev Hot-Reload Watchers (`dinou/node/dev.js`)

## Summary

Editing a root `.env` file while `dinou dev` (Dinou `10.1.1`) is running crashes the dev server process immediately when the change does not include a `DINOU_PUBLIC_*` variable (or when `.env` is saved with no effective changes):

```text
dinou/node/dev.js:2491
      if (activeEnvReloadPromise === runPromise) {
                                     ^

ReferenceError: Cannot access 'runPromise' before initialization
    at dinou/node/dev.js:2491:38
    at triggerEnvReload (dinou/node/dev.js:2495:5)
    at Timeout._onTimeout (dinou/node/dev.js:2761:5)
```

An audit of the ejected `dinou/` directory revealed **4 instances** of this exact async-IIFE TDZ anti-pattern, all located in `dinou/node/dev.js`.

---

## Root Cause

In JavaScript, an immediately invoked `async` function (`(async () => { ... })()`) executes **synchronously** from its start until its first `await` expression.

Previously, `triggerEnvReload` was written as:

```js
const prev = activeEnvReloadPromise;
const runPromise = (async () => {
  if (prev) {
    try {
      await prev;
    } catch (e) {}
  }
  try {
    const reloadRes = loadEnvFiles(projectRoot, { mode: "development", reload: true });
    // ...
    if (!reloadRes.changed && !reloadRes.publicEnvChanged) {
      return; // No await executed!
    }
    if (reloadRes.publicEnvChanged) {
      // ... awaits client/SSR rebuild
    } else {
      logSuccess(`Reloaded server environment from ${envName}`); // No await executed!
    }
  } catch (err) {
    console.error("❌ [Dinou Dev] Failed to hot-reload .env file:", err);
  } finally {
    if (activeEnvReloadPromise === runPromise) { // 💥 TDZ ReferenceError!
      activeEnvReloadPromise = null;
    }
  }
})();
activeEnvReloadPromise = runPromise;
return runPromise;
```

When `prev` is `null` and either:
- `!reloadRes.changed && !reloadRes.publicEnvChanged` (early `return`), or
- `!reloadRes.publicEnvChanged` (server-only env var edit), or
- any synchronous call before the first `await` throws,

execution enters the `finally` block **synchronously**, before the IIFE returns its `Promise` and before `const runPromise` is initialized. Reading `runPromise` inside `finally` therefore throws:

```text
ReferenceError: Cannot access 'runPromise' before initialization
```

Note also a secondary bug in the old pattern: even if `runPromise` had been hoisted via `var`, running `finally` synchronously before `activeEnvReloadPromise = runPromise` meant `activeEnvReloadPromise === runPromise` would evaluate `false`, leaving `activeEnvReloadPromise` pointing to the already-settled promise afterward.

---

## All Affected Sites Fixed in `dinou/node/dev.js`

All four self-referencing async-IIFE cleanup blocks in `dinou/node/dev.js` were patched:

1. **`triggerEnvReload`** (`dinou/node/dev.js`, around lines 2440–2498)
   - **Severity:** Active crash on every server-only `.env` edit or no-op `.env` save while `dinou dev` is running.
2. **`syncSsrEngine`** (`dinou/node/dev.js`, around lines 1794–1820)
   - **Severity:** Latent TDZ crash if `ctxB` is null/undefined or throws synchronously before `await ctxB.rebuild()` suspends.
3. **`triggerTsconfigReload`** (`dinou/node/dev.js`, around lines 2553–2617)
   - **Severity:** Latent TDZ crash if any synchronous helper before the first `await` throws.
4. **`triggerDinouConfigReload`** (`dinou/node/dev.js`, around lines 2648–2731)
   - **Severity:** Latent TDZ crash if `clearDinouConfigCache` throws synchronously before `await getDinouConfig(...)`.

*(Upstream note: if Dinou's Bun or Deno dev servers share these helpers in the main `dinou` repository, apply the same fix there as well.)*

---

## Fix Applied

Move the promise-clearing cleanup out of the internal `try { ... } finally { ... }` block and chain it with `Promise.prototype.finally(...)`, declaring the binding with `let`:

```js
let runPromise;
runPromise = (async () => {
  if (prev) {
    try {
      await prev;
    } catch (e) {}
  }
  try {
    // ... existing reload logic (no internal finally block)
  } catch (err) {
    console.error("❌ [Dinou Dev] Failed to hot-reload .env file:", err);
  }
})().finally(() => {
  if (activeEnvReloadPromise === runPromise) {
    activeEnvReloadPromise = null;
  }
});
activeEnvReloadPromise = runPromise;
return runPromise;
```

### Why this is safe and non-breaking
- **Guaranteed microtask ordering:** `.finally(...)` always runs asynchronously in a microtask **after** `runPromise` is assigned and **after** `active*ReloadPromise = runPromise` has executed.
- **Preserves resolution & rejection:** in `syncSsrEngine()`, `.finally(...)` transparently passes through both resolved module values (`return mod`) and rethrown errors (`throw err`), keeping caller behavior identical.
- **Preserves concurrency serialization:** if two reloads are triggered back-to-back in the same tick, the second call captures `prev = runPromise1` and overwrites `active*ReloadPromise = runPromise2`. When `runPromise1`'s `.finally()` fires, `active*ReloadPromise === runPromise1` is `false`, so it never clobbers `runPromise2`.

---

## Recommended E2E / Regression Tests for `dinou-e2e`

Please add automated tests covering the following dev-mode hot-reload scenarios:

1. **Server-only `.env` edit while `dinou dev` is running (primary regression test)**
   - Start `dinou dev` with an initial `.env` (e.g., `TEST_SECRET=initial`).
   - Verify an endpoint / server function / SSR route reads `process.env.TEST_SECRET === "initial"`.
   - Modify `.env` to `TEST_SECRET=updated` (no `DINOU_PUBLIC_*` changes).
   - Assert:
     - The dev server process does **not** crash or exit.
     - Stdout logs `Reloaded server environment from .env` (and no `ReferenceError`).
     - A subsequent HTTP request / server function reads `process.env.TEST_SECRET === "updated"`.

2. **No-op `.env` save (`!changed && !publicEnvChanged`)**
   - While `dinou dev` is running, rewrite `.env` with identical contents (updating mtime).
   - Assert the dev server stays alive and subsequent requests respond cleanly without hanging on `activeEnvReloadPromise`.

3. **`DINOU_PUBLIC_*` `.env` edit while `dinou dev` is running**
   - Update `DINOU_PUBLIC_FLAG=v2` in `.env`.
   - Assert no crash occurs, client & SSR rebuild complete, and the rendered page reflects `"v2"`.

4. **Rapid consecutive `.env` edits (serialization & cleanup check)**
   - Perform 2–3 rapid writes to `.env` (`VAL=1`, `VAL=2`, `VAL=3`) spaced ~20–80ms apart.
   - Assert no crash, no unhandled rejection, and final value served is `"3"`.

5. **Error-path resilience for `tsconfig.json` and `dinou.config.*` hot-reloads**
   - Introduce a syntax error in `dinou.config.ts` or `tsconfig.json` while `dinou dev` is running, then fix it.
   - Assert the dev server logs the error gracefully, does **not** throw `Cannot access 'runPromise' before initialization`, and recovers once the file is fixed.
