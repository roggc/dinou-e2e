# Architectural Implementation Guide: Centralized `onError()` Observability Hook in Dinou (`10.2.0`)

This document provides a complete, source-verified engineering blueprint for implementing a **centralized, production-grade `onError(error, info)` observability hook** in `dinou.config.js` plugins — enabling zero-boilerplate integration with **Sentry, Datadog, Honeycomb, OpenTelemetry, Pino/Winston**, or custom alerting pipelines across every server execution surface in Dinou, with **automatic error-digest correlation**, **zero client-bundle overhead**, and **full Edge `waitUntil` support**.

---

## 1. Proposed Public API

### 1.1 Plugin Hook in `dinou.config.js`

Add an optional `onError(error, info)` hook to `DinouPlugin` (`dinou/index.d.ts`):

```ts
// dinou.config.js
import * as Sentry from "@sentry/node";

export default {
  plugins: [
    {
      name: "sentry-observability",
      async onError(error, info) {
        // info.digest matches `error.digest` shown in production error.tsx!
        Sentry.captureException(error, {
          tags: {
            surface: info.surface,
            digest: info.digest,
            route: info.path,
            method: info.method,
            background: String(Boolean(info.isBackground)),
          },
          extra: {
            slotId: info.slotId,
            holeId: info.holeId,
            actionId: info.actionId,
            pluginName: info.pluginName,
            tenant: info.context?.tenant,
          },
        });
      },
    },
  ],
};
```

### 1.2 TypeScript Declarations (`dinou/index.d.ts`)

```ts
export type DinouErrorSurface =
  | "ssr"
  | "rsc-page"
  | "rsc-layout"
  | "ppr-hole"
  | "cache-slot"
  | "server-function"
  | "api-route"
  | "plugin"
  | "isr-revalidation"
  | "storage";

export interface DinouErrorInfo {
  /** Subsystem where the error occurred. */
  surface: DinouErrorSurface;
  /**
   * Correlation digest attached to the error and forwarded to `error.tsx` / client
   * responses in production (never contains sensitive stack details).
   */
  digest: string;
  /** Logical route pathname (e.g. `"/products/42"`). */
  path: string;
  /** HTTP method (`"GET"`, `"POST"`, etc.) or `"BACKGROUND"` for async regeneration. */
  method: string;
  /** True when the error happened during background SWR/ISR regeneration. */
  isBackground?: boolean;
  /** Cache slot ID when `surface === "cache-slot"`. */
  slotId?: string;
  /** PPR dynamic hole ID when `surface === "ppr-hole"`. */
  holeId?: string;
  /** Server Function ID when `surface === "server-function"`. */
  actionId?: string;
  /** Failing plugin name when `surface === "plugin"`. */
  pluginName?: string;
  /** Storage adapter name (`"redis"`, `"cloudflare-kv"`, `"deno-kv"`) when `surface === "storage"`. */
  storageName?: string;
  /** Incoming Web Request when available. */
  request?: Request;
  /** Active server RequestContextStore (headers, cookies, env, custom plugin properties). */
  context?: RequestContextStore;
}

export interface DinouPlugin {
  // ... existing hooks (`configureServer`, `setupFiles`, `onRequest`) ...

  /**
   * Centralized server error telemetry hook invoked whenever an unexpected
   * runtime error occurs across SSR, RSC, PPR holes, CacheSlots, Server Functions,
   * API Route Handlers, background ISR revalidation, or storage adapters.
   *
   * Benign control-flow sentinels (`redirect()`, `notFound()`), client disconnect
   * aborts (`AbortError`, `ECONNRESET`), and expected 4xx client validation rejections
   * are automatically filtered out.
   */
  onError?(error: unknown, info: DinouErrorInfo): Promise<void> | void;
}
```

---

## 2. Core Helper Design (`dinou/core/error-reporter.js` — new, ~110 lines)

Centralize **digest generation, noise filtering, deduplication, fault isolation, and Edge `waitUntil`** inside a single zero-dependency module so call sites across Dinou only need a clean 1-line call:

```js
// dinou/core/error-reporter.js
import { isNotFoundError } from "./not-found.js";
import { getDinouConfig } from "./load-dinou-config.js";

const PPR_POSTPONE_SYM = Symbol.for("dinou.ppr.postpone");
const reportedErrors = new WeakSet();

/**
 * Filters out control-flow sentinels and benign client disconnects so telemetry
 * is never flooded with non-errors.
 */
export function shouldIgnoreErrorForTelemetry(err) {
  if (!err) return true;
  if (typeof err === "object") {
    if (err.$$type === "dinou-internal-redirect") return true;
    if (isNotFoundError(err)) return true;
    if (err.$$typeof === PPR_POSTPONE_SYM) return true;
    if (err.$$dinouPayloadTooLarge) return true;
    if (
      err.name === "AbortError" ||
      err.code === "ECONNRESET" ||
      err.code === "EPIPE" ||
      err.code === "ERR_STREAM_PREMATURE_CLOSE"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Ensures every reported error has a compact, non-sensitive correlation digest.
 * Preserves any explicit `err.digest` set by user code; otherwise generates a
 * deterministic-prefix unique digest (`DINOU-<8-hex>`) and attaches it so both
 * `onError(err, { digest })` and production `error.tsx` share the exact same ID.
 */
export function ensureErrorDigest(err) {
  if (err && typeof err === "object" && typeof err.digest === "string" && err.digest.length > 0) {
    return err.digest;
  }
  let suffix;
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    suffix = crypto.randomUUID().replace(/-/g, "").slice(0, 10);
  } else {
    suffix = Math.random().toString(16).slice(2, 12).padEnd(10, "0");
  }
  const digest = `DINOU-${suffix}`;
  if (err && typeof err === "object") {
    try {
      err.digest = digest;
    } catch (_) {
      // Frozen error object — still return digest in `info`
    }
  }
  return digest;
}

/**
 * Reports an unexpected server error to all configured `plugin.onError` hooks.
 * - Deduplicates via WeakSet so an error bubbling through inner + outer catches fires once.
 * - Isolates every plugin in try/catch + Promise catch (never crashes request or causes unhandledRejection).
 * - Automatically registers async plugin promises with Cloudflare/Edge `ctx.waitUntil()`.
 *
 * @param {unknown} error
 * @param {object} meta
 * @returns {string} The correlation digest (empty string if ignored)
 */
export function reportDinouError(error, meta = {}) {
  if (shouldIgnoreErrorForTelemetry(error)) {
    return "";
  }
  const digest = ensureErrorDigest(error);
  if (error && typeof error === "object") {
    if (reportedErrors.has(error)) {
      return digest;
    }
    reportedErrors.add(error);
  }

  const info = {
    surface: meta.surface || "ssr",
    digest,
    path: meta.path || meta.context?.req?.path || "/",
    method: meta.method || meta.context?.req?.method || (meta.isBackground ? "BACKGROUND" : "GET"),
    isBackground: Boolean(meta.isBackground),
    ...(meta.slotId ? { slotId: meta.slotId } : {}),
    ...(meta.holeId ? { holeId: meta.holeId } : {}),
    ...(meta.actionId ? { actionId: meta.actionId } : {}),
    ...(meta.pluginName ? { pluginName: meta.pluginName } : {}),
    ...(meta.storageName ? { storageName: meta.storageName } : {}),
    ...(meta.request ? { request: meta.request } : {}),
    ...(meta.context ? { context: meta.context } : {}),
  };

  const dispatch = async () => {
    let cfg = meta.config;
    if (!cfg) {
      try {
        cfg = await getDinouConfig();
      } catch {
        return;
      }
    }
    const plugins = cfg?.plugins;
    if (!Array.isArray(plugins) || plugins.length === 0) return;

    const tasks = [];
    for (const plugin of plugins) {
      if (!plugin || typeof plugin.onError !== "function") continue;
      tasks.push(
        Promise.resolve()
          .then(() => plugin.onError(error, info))
          .catch((hookErr) => {
            console.error(
              `[Dinou Plugin Error: "${plugin.name || "unnamed"}" (onError)]:`,
              hookErr
            );
          })
      );
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  };

  const promise = dispatch().catch(() => {});
  const waitUntil =
    meta.platformContext?.ctx?.waitUntil ||
    meta.context?.platformContext?.ctx?.waitUntil ||
    meta.context?.ctx?.waitUntil;
  if (typeof waitUntil === "function") {
    try {
      waitUntil.call(
        meta.platformContext?.ctx || meta.context?.platformContext?.ctx || meta.context?.ctx,
        promise
      );
    } catch (_) {}
  }

  return digest;
}
```

---

## 3. Source-Verified Audit of All Instrumentation Sites Across Dinou Core

Based on auditing every `console.error(` across `apps/dinou/dinou/core/*.js`, wiring `reportDinouError()` at these **10 clean integration points** covers **100% of production failure surfaces** (while `WeakSet` deduplication prevents any double-firing):

| # | Surface (`info.surface`) | Exact File & Line(s) | Notes & `digest` Propagation |
|---|---|---|---|
| 1 | `"plugin"` | `handler.js:1721`, `2405`; `node-middleware-runner.js:183` | Pass `pluginName: plugin.name \|\| "unnamed"`, `request`, `context`. |
| 2 | `"server-function"` | `handler.js:2595` (RPC), `2715` (progressive form) | Attach returned `digest` to production `500` JSON payload `{ error: "Internal Server Error", digest }`! **Do NOT** report `400`/`403`/`404`/`413` client rejections. |
| 3 | `"ssr"` | `handler.js:6332` (`getJSX`), `6783`/`6801`/`6810` (`Edge Native SSR`), `edge-ssr.js:378`/`395` | Attach returned `digest` into `serializedError.digest` passed to `error.tsx` so production UI shows the exact correlation ID! Skip during build-time SSG (`platformContext?.isSSG`). |
| 4 | `"rsc-page"` / `"rsc-layout"` | `handler.js:4508`; `get-jsx.js:526`/`580`/`630` (slot & layout error isolation) | Set `surface: segment === "layout" ? "rsc-layout" : "rsc-page"`, attach `digest` into `serializedError.digest` passed to `error.tsx`. |
| 5 | `"ppr-hole"` | `ppr-runtime.js:305`, `1009`, `1514` | Pass `holeId: currentHoleId`, `context`, `platformContext`. Attach `digest` onto `createPprHoleErrorElement(holeErr, isDevelopment)` so `<ErrorBoundary>` receives `error.digest`! |
| 6 | `"cache-slot"` | `cache-slot.js:1118`, `1204`, `1591`, `1957`; `handler.js:2876` (`/____rsc_slot____`) | Pass `slotId`, `isBackground: true` for SWR catches (`1118`, `1591`), `isBackground: false` for live slot renders. |
| 7 | `"isr-revalidation"` | `handler.js:3387`, `3618`, `4031`, `4969`, `5422`, `5442`, `5618`, `5886`, `5925`; `cache-revalidate.js` | Pass `isBackground: true`, `path: reqPath` — critical for alerting on silent background regeneration failures! |
| 8 | `"storage"` | `storage-adapter.js` (`RedisStorage`, `CloudflareKVStorage`, `DenoKVStorage` timeouts & `ECONNREFUSED` failures) | Pass `storageName: "redis" \| "cloudflare-kv" \| "deno-kv"` — gives instant visibility into degraded storage outages tested in Check `#98`! |
| 9 | `"api-route"` | Future `dinou/core/route-handler.js` (`route.ts`) | Pass `path`, `method`, `request`, `context`; return `500` with `{ error: "Internal Server Error", digest }` in prod. |
| 10 | Node Server Top-Level Catch | `dinou/node/build.js:262` (`[Dinou Node Server] Request error`) | Last-resort safety net for uncaught middleware/adapter errors before `500` fallback. |

---

## 4. Production Security & Redaction Compatibility (Check `#91` Guarantee)

**CRITICAL CHECK:** Look at `handler.js:2596–2607` (Server Functions) and `handler.js:6347–6356` (SSR `serializedError`):
- Currently in `handler.js:2596`:
  ```js
  const hasIntentionalDigest =
    err && typeof err.digest === "string" && err.digest.length > 0;
  const shouldExposeMessage =
    isDevelopment || hasIntentionalDigest || Boolean(err && err.expose === true);
  ```
- **WATCH OUT FOR THIS SUBTLE SECURITY TRAP!!**
  Look at line `2599`: currently `shouldExposeMessage` treats ANY truthy `err.digest` as permission to expose `err.message` in production!
  If `ensureErrorDigest(err)` stamps `err.digest = "DINOU-a1b2c3d4e5"` onto an **unexpected** error containing `"Z91_SF_SECRET_CANARY_DB_PASSWORD"`, then line `2599` would accidentally **expose the secret message in production** and **FAIL Check `#91`**!!
- **THE CLEAN FIX (MUST DO!):**
  - Distinguish **auto-generated telemetry digests** from **explicit user-exposed messages**:
    - Stamp `err.$$dinouAutoDigest = true` (or check `const hasExplicitUserDigest = Boolean(err?.digest && !err?.$$dinouAutoDigest);`), so:
      - `shouldExposeMessage = isDevelopment || Boolean(err?.expose === true) || hasExplicitUserDigest;`
      - Production responses still **redact `err.message` completely** (`"Internal Server Error"` / `"An error occurred in the Server Components render"`) while **safely emitting `{ error: "Internal Server Error", digest: "DINOU-a1b2c3d4e5" }`** for log/Sentry correlation!
  - Always re-run Check `#91` (`6-surface prod error redaction`) right after wiring `reportDinouError()` to guarantee `0` leaked secret canaries across all 6 surfaces!

---

## 5. Verification & Test Plan

### 5.1 Unit Tests (`tests/unit/error-reporter.test.mjs`)
1. **Deduplication:** Calling `reportDinouError(err, ...)` twice with the same `Error` instance invokes `plugin.onError` **exactly once** and returns the same `digest`.
2. **Noise Filtering:** `redirect` sentinel (`$$type: "dinou-internal-redirect"`), `notFound()` sentinel, PPR postpone symbol, `413` `$$dinouPayloadTooLarge`, `AbortError`, and `ECONNRESET` are **never** forwarded to `plugin.onError`.
3. **Fault Isolation:** If Plugin A's `onError` throws synchronously or rejects asynchronously, Plugin B's `onError` still runs and zero `unhandledRejection` occurs.
4. **Edge `waitUntil` Propagation:** Async `onError` returning a `50 ms` Promise registers cleanly with mock `platformContext.ctx.waitUntil(p)`.
5. **Digest Safety:** Auto-generated `DINOU-*` digest sets `err.$$dinouAutoDigest = true` and preserves any pre-existing user `err.digest`.

### 5.2 Production E2E Tests (`tests/e2e/on-error-observability.spec.ts`)
1. **All 6 live runtime surfaces fire `onError` exactly once** with matching `surface` and `path`:
   - Direct SSR crash → `surface: "ssr"`, `error.tsx` receives matching `error.digest`, raw secret message still **redacted** in HTML (`#91` guarantee!).
   - Soft-nav RSC crash → `surface: "rsc-page"`, matching `digest`.
   - PPR dynamic hole throw → `surface: "ppr-hole"`, `holeId` populated, matching `digest`.
   - `<DinouCacheSlot>` throw → `surface: "cache-slot"`, `slotId` populated, last-known-good cache still preserved (`#53` guarantee!).
   - Server Function throw → `surface: "server-function"`, `actionId` populated, `500` JSON has matching `digest` with redacted message.
   - `onRequest` plugin throw → `surface: "plugin"`, `pluginName` populated.
2. **Zero noise on benign flows:** `redirect()`, `notFound()`, CSRF `403`, oversized `413`, malformed JSON/multipart `400`, and aborted SSE client disconnects produce **`0`** `onError` invocations.
3. **Background ISR / Storage Outage capture:** Background ISR regeneration error fires `onError` with `surface: "isr-revalidation", isBackground: true`; storage timeout fires `surface: "storage", storageName: "redis"`.
