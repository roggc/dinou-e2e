# Dinou Fix Report & E2E Test Specification (`dinou-e2e`) — Cancelled `beforeunload` Unload-Guard Recovery & Confirmed `pagehide` Fetch Aborts

- **Audience:** `dinou-e2e` testing agent / QA automation suite
- **Base version fixed:** `dinou@10.3.1` (patched and verified in ejected `./dinou/core/` of `notesddev`, ready to upstream into `dinou`)
- **Related patch spec:** `ww-improve-dinou-3.md`
- **Bundler / runtime matrix:** `esbuild`, `rollup`, `webpack` × `chromium`, `firefox`, `webkit` × `dev` & `prod` (`build` + `start`, plus static export where applicable)

---

## 1. Summary of the Implemented Solution in Dinou

### What Was Broken
Previously in Dinou `10.3.1`, three separate modules attached independent `beforeunload` listeners (`handler.js` / `ppr-runtime.js` inline `__DINOU_UNLOAD_GUARD__`, `client.jsx` / `client-webpack.jsx`, and `server-function-proxy.js` / `server-function-proxy-webpack.js`) that:
1. Unconditionally set `window.__DINOU_STATIC_EXPORT_UNLOADING__ = true` on `beforeunload`, pre-hydration `<a href>` click, and programmatic `window.location.*` assignments.
2. Synchronously aborted all in-flight `activeServerFunctionControllers` and `activeClientFetchControllers` inside `beforeunload`.
3. Only ever reset `window.__DINOU_STATIC_EXPORT_UNLOADING__ = false` on `pageshow` with `event.persisted === true` (bfcache restore).

Whenever a user had unsaved changes guarded by a standard `beforeunload` confirmation (`e.preventDefault(); e.returnValue = "";`), triggered Reload / Close / External navigation, and clicked **Cancel**, neither `pagehide` nor `pageshow` fired. As a result:
- `window.__DINOU_STATIC_EXPORT_UNLOADING__` stayed `true` forever for that tab.
- Every subsequent Server Function returned `new Promise(() => {})` (hanging permanently with zero network traffic).
- Any Server Function already in flight when Reload was triggered was prematurely aborted and hung forever.
- Client RSC navigations, `router.refresh()`, and `<DinouCacheSlot>` refreshes (`dinou:refresh-slot`) stopped working permanently.
- `window.onerror`, `unhandledrejection`, `ErrorBoundary`, and `SlotErrorBoundary` silently swallowed real runtime errors.

### What Was Implemented

#### Files Added / Modified in `dinou/core/`
| File | Implemented Change |
| --- | --- |
| `dinou/core/unload-guard.js` *(new)* | Introduced a zero-dependency, edge- & browser-safe singleton controller (`window.__DINOU_UNLOAD_CTRL__`) with a two-phase unload state machine (`tentative` vs `confirmed`) plus the single source of truth `INLINE_UNLOAD_GUARD_SCRIPT` and runtime helpers (`ensureUnloadGuard`, `markTentativeUnload`, `registerConfirmedUnloadHook`, `resetTentativeUnload`). |
| `dinou/core/handler.js` | Replaced both duplicated inline bootstrap snippets (`~5765`, `~7265`) with `INLINE_UNLOAD_GUARD_SCRIPT`; updated post-headers-sent streaming redirect script (`~1651`) to call `window.__DINOU_UNLOAD_CTRL__.markTentative("navigation")` (with fallback). |
| `dinou/core/ppr-runtime.js` | Replaced the duplicated inline `unloadGuardSnippet` (`~1212`) with `INLINE_UNLOAD_GUARD_SCRIPT` (keyed on `!shellHtml.includes("__DINOU_UNLOAD_CTRL__")` so stale cached shells upgrade cleanly); updated mid-stream PPR redirect script (`~1455`) to call `markTentative("navigation")`. |
| `dinou/core/client.jsx` & `dinou/core/client-webpack.jsx` | Removed duplicate `beforeunload` / `pagehide` / `pageshow` listeners; registered `abortActiveClientFetches` via `registerConfirmedUnloadHook(...)` (runs **only** on `pagehide`, never on `beforeunload`); updated pre-hydration `<a href>` click to call `markTentativeUnload("click")` + `abortActiveClientFetches()` (preserving WebKit Check `#72`); updated `executeRscRedirect`, static-export HTML fallback, and external `navigate()` (`window.location.*`) to call `markTentativeUnload("navigation")`. |
| `dinou/core/server-function-proxy.js` & `dinou/core/server-function-proxy-webpack.js` | Removed duplicate `beforeunload` / `pagehide` / `pageshow` listeners; registered `abortInFlightServerFunctions` via `registerConfirmedUnloadHook(...)` (runs **only** on confirmed `pagehide`, so cancelled reloads never abort in-flight mutations); updated `executeRedirect` to call `markTentativeUnload("navigation")`. |
| `dinou/core/client-redirect.jsx` | Updated fallback `window.location.href = safeTo` branch to call `markTentativeUnload("navigation")`. |
| `dinou/core/slot.js` & `dinou/webpack/loaders/server-functions-loader.js` | Unchanged (read-only consumers of `window.__DINOU_STATIC_EXPORT_UNLOADING__`; automatically recover once the controller resets the flag). |

### Implemented Runtime Contract & Invariants
The E2E suite must verify the following exact behavioral contract of `window.__DINOU_UNLOAD_CTRL__`:
1. **Single Controller Instance:** Both inline bootstrap HTML and hydrated client code share one `window.__DINOU_UNLOAD_CTRL__` singleton (and preserve `window.__DINOU_UNLOAD_GUARD__ = 1`).
2. **Tentative Unload (`beforeunload`, pre-hydration `<a href>` click, `window.location.*`):**
   - Sets `window.__DINOU_STATIC_EXPORT_UNLOADING__ = true` temporarily.
   - **Never** aborts `activeServerFunctionControllers` or post-hydration `activeClientFetchControllers` on `beforeunload`.
   - Recovers automatically to `window.__DINOU_STATIC_EXPORT_UNLOADING__ = false` via three complementary mechanisms whenever `pagehide` does not fire:
     1. **Immediate `0ms` macrotask prompt check** after `beforeunload`: detects `event.defaultPrevented`, non-empty `event.returnValue`, `typeof window.onbeforeunload === "function"`, or modal thread pause `>= 150ms` — resets immediately even with **zero** subsequent user clicks/keystrokes.
     2. **Capture-phase user interaction listeners** (`pointerdown`, `keydown`, `click`, `input`, `submit`, deferred by `setTimeout(..., 0)` for `click`/`navigation` reasons so the triggering click/Enter never self-cancels) — resets synchronously **before** React event handlers execute.
     3. **Bounded `2000ms` fallback timer** — recovers non-navigating responses (`Content-Disposition: attachment` downloads without `download` attribute, HTTP `204 No Content`, blocked protocols, Escape/Stop).
3. **Un-Prompted Real Navigation Protection (WebKit/Firefox Check `#72` & `#Z3`):**
   - When `beforeunload` was **not** prompted (`!defaultPrevented`, empty `returnValue`, no `window.onbeforeunload`, elapsed `< 150ms`), `window.__DINOU_STATIC_EXPORT_UNLOADING__` stays `true` for up to `2000ms` until `pagehide` fires, suppressing mid-flight stream/chunk/Server-Function abort errors and preventing spurious `POST /____rsc_payload_error____` requests or late `hydrateRoot()`.
4. **Confirmed Unload (`pagehide`) & bfcache Restore (`pageshow` with `event.persisted === true`):**
   - `pagehide` marks `confirmed = true`, clears recovery timers/capture listeners, sets `window.__DINOU_STATIC_EXPORT_UNLOADING__ = true`, and invokes all registered abort hooks (`hooks.slice()`).
   - `pageshow` resets `confirmed = false`, `tentative = false`, and `window.__DINOU_STATIC_EXPORT_UNLOADING__ = false` **only** when `event.persisted === true` (so initial streaming `pageshow` with `persisted === false` never breaks pre-hydration click guarding).
   - Registered abort hooks are preserved across bfcache restores so a second `pagehide` still aborts active controllers.

---

## 2. Test Fixtures the `dinou-e2e` Agent Should Create

Create a small, dedicated test route group inside the E2E fixture app (or extend existing Server Function / PPR / navigation test routes) with:

1. **Dirty Editor Route (`/unload-guard/editor`):**
   - A Client Component with a `<textarea data-testid="editor-input">`, a **Save** button (`data-testid="save-btn"`) calling a `"use server"` function `saveDraft(text)` returning `{ savedText, count }`, a **Slow Save** button (`data-testid="slow-save-btn"`) calling a `"use server"` function `saveDraftSlow(text)` with a `600ms` server delay, a **Programmatic Save** handle exposed on `window.__testSaveDraft` (for testing non-interactive calls after cancel), a **Trigger Render Error** button (`data-testid="throw-error-btn"`) inside a route with an `error.tsx` boundary, a **Refresh Slot** button (`data-testid="refresh-slot-btn"`) calling `refreshSlot("unload-guard-slot")` targeting a `<DinouCacheSlot id="unload-guard-slot">` showing server timestamp/counter, an internal `<Link href="/unload-guard/other" data-testid="internal-link">`, an external `<a href="https://example.invalid/" data-testid="external-link">`, and a non-`download`-attribute attachment link `<a href="/api/unload-guard/download" data-testid="download-link">`.
   - Supports query param `?mode=standard|legacy-empty|legacy-onbeforeunload|none`:
     - `standard` *(default)*: `window.addEventListener("beforeunload", (e) => { e.preventDefault(); e.returnValue = ""; })` when dirty.
     - `legacy-empty`: `window.addEventListener("beforeunload", (e) => { e.returnValue = ""; })` (no `e.preventDefault()`, Chromium-specific legacy idiom).
     - `legacy-onbeforeunload`: `window.onbeforeunload = () => "Unsaved changes";`.
     - `none`: no `beforeunload` listener (for un-prompted navigation tests).
2. **Download API Route (`/api/unload-guard/download`):**
   - Returns `200 OK` with `Content-Type: text/plain`, `Content-Disposition: attachment; filename="test.txt"`, body `"hello"`.
3. **Slow Target Route (`/unload-guard/slow-target`):**
   - Dynamic SSR page with a `400ms` server delay before sending headers/HTML (used to verify that un-prompted navigations keep `window.__DINOU_STATIC_EXPORT_UNLOADING__ === true` across slow TTFB without regressing WebKit Check `#72` / `#Z3`).
4. **Streaming PPR Route (`/unload-guard/ppr-stream`):**
   - PPR page with a `500ms` dynamic Suspense hole and an immediately rendered `<a href="/unload-guard/other" data-testid="ppr-nav-link">` (or reuse the existing Check `#72` PPR fixture).
5. **Secondary Route (`/unload-guard/other`):**
   - Simple page with a `<button data-testid="other-sf-btn">` calling a Server Function and static/cacheable headers (`Cache-Control: public, max-age=60` in prod) for bfcache navigation tests.

---

## 3. E2E Test Matrix for the `dinou-e2e` Agent

### Group A — Core Bug Fix: Cancelled `beforeunload` Recovery (Must Pass on Chromium, Firefox, WebKit)

| ID | Test Case | Steps | Required Assertions |
| --- | --- | --- | --- |
| **UG-01** | **Reload + Cancel -> Click Save (Server Function)** | 1. Visit `/unload-guard/editor`.<br>2. Click textarea & type `"hello v1"` (establishes sticky user activation + dirty state).<br>3. Attach `page.once("dialog", d => d.dismiss())` and trigger reload.<br>4. Click `[data-testid="save-btn"]`. | - Native `beforeunload` dialog appeared and was dismissed.<br>- `window.__DINOU_STATIC_EXPORT_UNLOADING__` is `false`.<br>- `POST /____server_function____` fires and returns `200`.<br>- UI displays `"Saved: hello v1"`.<br>- Works repeatedly (trigger reload + cancel a **2nd time** and save `"hello v2"`). |
| **UG-02** | **Reload + Cancel -> Non-Interactive Server Function Call (0ms Macrotask Recovery)** | 1. Visit `/unload-guard/editor`, type `"autosave text"`.<br>2. Trigger reload and dismiss the `beforeunload` dialog.<br>3. Without clicking or pressing any key, invoke `page.evaluate(() => window.__testSaveDraft("autosave text"))` ~50ms after dismiss. | - `window.__DINOU_STATIC_EXPORT_UNLOADING__` is already `false` **before** any pointer/keyboard event.<br>- `POST /____server_function____` returns `200` and resolves cleanly (does not hang). |
| **UG-03** | **In-Flight Server Function Survives Cancelled Reload** | 1. Visit `/unload-guard/editor`, type `"inflight text"`.<br>2. Click `[data-testid="slow-save-btn"]` (`600ms` server delay) and wait until the `POST /____server_function____` request is in flight (~100ms).<br>3. Trigger reload and dismiss the `beforeunload` dialog.<br>4. Wait for the original in-flight save to settle. | - The **original** `POST /____server_function____` is **NOT aborted** (`requestfailed` does NOT fire).<br>- Original request returns `200` and UI shows `"Saved: inflight text"`. |
| **UG-04** | **Client RSC Navigation & `<DinouCacheSlot>` Refresh After Cancelled Reload** | 1. Visit `/unload-guard/editor`, make dirty, reload + Cancel.<br>2. Click `[data-testid="refresh-slot-btn"]` (`refreshSlot`).<br>3. Click `[data-testid="internal-link"]` to `/unload-guard/other`. | - `GET/POST /____rsc_slot____` succeeds (`200`) and updates the slot counter in DOM.<br>- Soft client RSC navigation to `/unload-guard/other` succeeds (URL updates, page renders, no full reload hang). |
| **UG-05** | **External Link (`window.location.assign`) + Cancel** | 1. Visit `/unload-guard/editor`, make dirty.<br>2. Click `[data-testid="external-link"]` (handled by `client.jsx`'s `navigate()` external branch -> `markTentativeUnload("navigation")` + `window.location.assign`).<br>3. Dismiss the `beforeunload` dialog.<br>4. Click `[data-testid="save-btn"]`. | - Page stays on `/unload-guard/editor`.<br>- `window.__DINOU_STATIC_EXPORT_UNLOADING__` resets to `false`.<br>- Subsequent Save Server Function succeeds (`200`). |
| **UG-06** | **Legacy `window.onbeforeunload` & Legacy `e.returnValue = ""` Handlers** | 1. Repeat **UG-01** on `/unload-guard/editor?mode=legacy-onbeforeunload` (all engines).<br>2. On **Chromium**, repeat **UG-01** on `/unload-guard/editor?mode=legacy-empty` (no `e.preventDefault()`), clicking `[data-testid="save-btn"]` immediately (<50ms after dismiss). | - Capture-phase `pointerdown`/`click` resets `window.__DINOU_STATIC_EXPORT_UNLOADING__` synchronously before React `onClick` runs.<br>- `POST /____server_function____` succeeds (`200`). |
| **UG-07** | **Error Boundary & Runtime Error Reporting Not Suppressed After Cancel** | 1. Visit `/unload-guard/editor`, make dirty, reload + Cancel.<br>2. Click `[data-testid="throw-error-btn"]` (throws a render error caught by route `error.tsx` / `SlotErrorBoundary`). | - Error boundary renders the fallback error UI (not blank `null` suppressed by `__DINOU_STATIC_EXPORT_UNLOADING__`).<br>- An uncaught async rejection triggers `pageerror` instead of being swallowed by `window.addEventListener("unhandledrejection")`. |

### Group B — Non-Navigating Responses & Capture Listener Hygiene

| ID | Test Case | Steps | Required Assertions |
| --- | --- | --- | --- |
| **UG-08** | **`Content-Disposition: attachment` Download (Without `download` Attr)** | 1. Visit `/unload-guard/editor?mode=none`.<br>2. Intercept download via `page.waitForEvent("download")` and click `[data-testid="download-link"]`.<br>3. Immediately click `[data-testid="save-btn"]` (sub-case A: user interaction reset).<br>4. Repeat download and wait `2200ms` with no clicks, then check flag via `page.evaluate` (sub-case B: `2000ms` fallback timer reset). | - Download completes.<br>- Sub-case A: Save succeeds immediately (`200`).<br>- Sub-case B: `window.__DINOU_STATIC_EXPORT_UNLOADING__` is `false` after `2000ms` fallback without any click. |
| **UG-09** | **No Duplicate Listeners & Single Controller Contract** | 1. Visit `/unload-guard/editor` (SSR / ISG / PPR).<br>2. Inspect `window.__DINOU_UNLOAD_CTRL__` and `window.__DINOU_UNLOAD_GUARD__`. | - `window.__DINOU_UNLOAD_GUARD__ === 1`.<br>- `window.__DINOU_UNLOAD_CTRL__` exposes `markTentative`, `markConfirmed`, `reset`, `onConfirmedUnload`.<br>- Initial HTML response contains `__DINOU_UNLOAD_CTRL__` inline before `main.js`. |

### Group C — Confirmed `pagehide` & bfcache Restore (`pageshow`)

| ID | Test Case | Steps | Required Assertions |
| --- | --- | --- | --- |
| **UG-10** | **Confirmed `pagehide` Aborts In-Flight Server Functions & Client Fetches** | 1. Visit `/unload-guard/editor?mode=none`.<br>2. Click `[data-testid="slow-save-btn"]` (`600ms`).<br>3. At `~100ms`, hard-navigate away (`window.location.href = "/unload-guard/other"`). | - Navigation to `/unload-guard/other` completes cleanly.<br>- Zero `pageerror` events and zero `POST /____rsc_payload_error____` requests. |
| **UG-11** | **bfcache Restore (`pageshow` with `persisted: true`) + Repeated Unload** | 1. *(Prod build without HMR sockets)* Visit `/unload-guard/editor?mode=none` -> hard-navigate to `/unload-guard/other` -> `page.goBack()`.<br>2. *(Or deterministically in dev/prod)* Dispatch synthetic `pagehide`, verify `window.__DINOU_STATIC_EXPORT_UNLOADING__ === true`, then dispatch `new PageTransitionEvent("pageshow", { persisted: true })`.<br>3. Verify flag is `false`, invoke Save Server Function (`200`), then trigger a second `pagehide` while a slow Server Function is in flight. | - After bfcache `pageshow`, `window.__DINOU_STATIC_EXPORT_UNLOADING__ === false` and Server Functions return `200`.<br>- On the **second** `pagehide`, `onConfirmedUnload` hooks still fire (proving `hooks.slice()` preserved registered abort hooks across bfcache).<br>- Dispatching `new PageTransitionEvent("pageshow", { persisted: false })` during tentative unload does **NOT** prematurely clear the flag. |

### Group D — Mandatory Non-Regression Checks (`#72` & `#Z3`)

| ID | Test Case | Steps | Required Assertions |
| --- | --- | --- | --- |
| **UG-12** | **Check `#72` Non-Regression: Pre-Hydration Click During Streaming PPR (WebKit & Firefox)** | 1. Visit `/unload-guard/ppr-stream` (or throttle `main.js` slightly so click occurs before `window.__DINOU_ROUTER_NAVIGATE__` is set).<br>2. Click `[data-testid="ppr-nav-link"]` while the `500ms` PPR Suspense hole is still streaming. | - Target route renders cleanly.<br>- **Zero** `POST /____rsc_payload_error____` requests.<br>- **Zero** `pageerror` / React hydration error logs. |
| **UG-13** | **Check `#Z3` Non-Regression: Un-Prompted Hard Reload to Slow TTFB Route** | 1. Visit `/unload-guard/editor?mode=none`.<br>2. Start slow Server Function (`600ms`), then immediately navigate via `window.location.href = "/unload-guard/slow-target"` (`400ms` TTFB).<br>3. Poll `window.__DINOU_STATIC_EXPORT_UNLOADING__` at `t = 50ms` (after `0ms` timer tick, before `400ms` `pagehide`). | - At `t = 50ms`, `window.__DINOU_STATIC_EXPORT_UNLOADING__` is **still `true`** (proving un-prompted navigations do NOT reset prematurely at `4ms`!).<br>- **Zero** `POST /____rsc_payload_error____` requests and **zero** uncaught `pageerror`s across Chromium, Firefox, and WebKit. |

---

## 4. Playwright Authoring Gotchas for `dinou-e2e`

Keep these browser/Playwright subtleties in mind when implementing the tests above:

1. **Sticky User Activation Is Required for `beforeunload` Dialogs:**
   All modern browsers suppress the native `beforeunload` prompt unless the user interacted with the page. Always perform a real Playwright input action (`await page.locator('[data-testid="editor-input"]').click(); await page.keyboard.type("dirty");`) rather than mutating DOM state via `page.evaluate(...)`.
2. **Handling `page.reload()` + `dialog.dismiss()` Cleanly Across All 3 Engines:**
   When a `beforeunload` dialog is dismissed, `page.reload()` rejects (e.g., `net::ERR_ABORTED` on Chromium or navigation abort on Firefox/WebKit). Use a race/promise pattern so the dialog handler is attached *before* reload starts and never deadlocks:
   ```ts
   const dialogHandled = new Promise<string>((resolve) => {
     page.once("dialog", async (dialog) => {
       const type = dialog.type();
       await dialog.dismiss();
       resolve(type);
     });
   });

   await Promise.all([
     dialogHandled,
     page.reload({ waitUntil: "domcontentloaded" }).catch(() => {}),
   ]);
   expect(await dialogHandled).toBe("beforeunload");
   ```
   *(On WebKit, if `page.reload()` hangs waiting after dismissal in a given Playwright version, trigger `page.evaluate(() => window.location.reload())` or pass `{ timeout: 5000 }` on `.reload(...).catch(() => {})` after awaiting `dialogHandled`.)*
3. **Testing All 3 Bundlers (`esbuild`, `rollup`, `webpack`):**
   - `esbuild` & `rollup` bundle `dinou/core/client.jsx` + `dinou/core/server-function-proxy.js`.
   - `webpack` bundles `dinou/core/client-webpack.jsx` + `dinou/core/server-function-proxy-webpack.js` + `dinou/webpack/loaders/server-functions-loader.js`.
   - Run **at least UG-01, UG-03, UG-05, UG-12, and UG-13** across all 3 bundlers so both ESM and Webpack code paths are verified!
4. **Testing Real bfcache vs Synthetic `pageshow`:**
   - `dinou dev` maintains an active HMR WebSocket/SSE connection, which disqualifies pages from real browser bfcache. Test real `goBack()` bfcache only in **production** (`dinou build` + `dinou start`) on a route without `Cache-Control: no-store`, and pair it with the deterministic synthetic `PageTransitionEvent("pageshow", { persisted: true | false })` test so both dev and prod CI suites stay deterministic.
5. **Testing `PPR` Shell Upgrade Path (`ppr-runtime.js`):**
   - Verify that pre-rendered `.dinou/dist2/**/shell.html` and `index.html` files include `__DINOU_UNLOAD_CTRL__`, and verify in a unit or E2E test that `ppr-runtime.js` injects `INLINE_UNLOAD_GUARD_SCRIPT` when resuming a shell HTML lacking `__DINOU_UNLOAD_CTRL__`.

---

## 5. Exit Criteria for `dinou-e2e`

Mark the fix verified when:
- All **UG-01 through UG-13** pass across **Chromium, Firefox, and WebKit**.
- All **3 bundlers** (`esbuild`, `rollup`, `webpack`) pass both `dev` and `prod` (`build` + `start`) builds with zero regressions in existing Check `#72`, Check `#Z3`, Server Function, PPR, and Static Export E2E suites.
