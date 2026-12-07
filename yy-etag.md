# Proposal: Precomputed `ETag` & Conditional `304 Not Modified` for Cached SSG/ISR HTML Pages in Dinou

> **Status:** Future enhancement proposal (post-`10.0.15`)  
> **Target Repository:** `dinou` (`dinou/core/handler.js`, `dinou/core/storage-adapter.js`, `dinou/core/static-assets.js`, `dinou/core/cache-revalidate.js`)  
> **Motivation:** Eliminate redundant HTML payload downloads on repeated hard loads (`F5`, external revisits, CDN origin revalidation) and restore browser `bfcache` eligibility on public SSG/ISR pages — while keeping **zero per-request hashing overhead** (`O(1)` runtime cost).

---

## 1. Background & Problem Statement

As of **`dinou@10.0.15`**, Dinou already supports RFC 9110 weak `ETag` + `If-None-Match` → `304 Not Modified` for **static assets** (`/public/*`, client chunks in `.dinou/dist3/`, verified by Check `#95` via `computeStaticEtag` and `isIfNoneMatchFresh` in `dinou/core/static-assets.js:332-378`).

However, for **cached SSG / ISR HTML documents** (`/`, `/items/42`, `/rigorous/hs`, etc.), `dinou/core/handler.js:5707-5710` currently serves:

```http
HTTP/1.1 200 OK
Content-Type: text/html; charset=utf-8
Cache-Control: no-store, no-cache, must-revalidate
Content-Length: 71231
```

There is no `ETag` header and `Cache-Control` includes `no-store`.

### Practical Consequences

1. **No effect on SPA soft navigations:** Client-side `<Link>`, `router.push()`, and in-app `Back`/`Forward` navigations use Dinou's client `pageCache`/`layoutCache` (`0` HTTP requests) and are completely unaffected.
2. **Redundant bytes on repeated hard loads & CDN revalidation:** When a browser performs a normal reload (`F5`), revisits the same unchanged static/ISR URL from an external link, or a CDN/reverse proxy revalidates an expired origin object, the client cannot send `If-None-Match` and must download the full HTML body again instead of receiving a `0`-byte `304 Not Modified`.
3. **Browser `bfcache` impact:** Sending `Cache-Control: no-store` on public static HTML pages prevents browsers from placing those pages in the Back/Forward Cache (`bfcache`) when users navigate out to an external site and press the browser's Back button.

### Why We Must NOT Copy Next.js's Per-Request Hashing Approach

In Next.js (`send-payload.js:64-68` + `lib/etag.js`), `generateEtags: true` runs a pure-JS character-by-character `fnv1a52(payload)` loop over the entire HTML string **on every single HTTP request** without caching the resulting ETag. On a `74 KB` page like `/`, that adds ~`0.14–0.25 ms` of wasted CPU per request.

In Dinou, cached SSG/ISR pages already store an immutable HTML string (and since `10.0.15`, a cached pre-encoded UTF-8 `Buffer` via `cachedItem[DINOU_RAW_BUFFER]`). Computing a weak `ETag` **once at write / cache-load time** gives Dinou full conditional `304 Not Modified` support at **`~0 ms` per-request runtime overhead**.

---

## 2. Proposed Architecture (Zero Per-Request Hashing)

### 2.1 Precompute a Content-Based Weak `ETag` Once per Cached Entry

Define a small helper (e.g. `computeHtmlEtag(bufOrString)` in `dinou/core/static-assets.js` or `dinou/core/inline-rsc.js`):

- **Format:** RFC 9110 **weak** entity tag: `W/"<byteLenHex>-<hashHex>"` (e.g., `W/"1163f-8a4c91f2e0b1"`).
  - **Why weak (`W/"..."`) instead of strong (`"..."`)?** Under RFC 9110 §8.8.3.2, strong ETags must change whenever `Content-Encoding` (`gzip` / `br`) changes the wire bytes; weak ETags remain 100% RFC-compliant across transparent compression middleware (Check `#94`) and CDNs/proxies, and `isIfNoneMatchFresh()` (`static-assets.js:350`) already implements RFC 9110 §13.1.2 weak comparison.
  - **Hash function:** Fast non-cryptographic 64-bit hash (or truncated `crypto.createHash("sha256").update(buf).digest("base64url").slice(0, 16)` in Node/Bun/Deno, or pure-JS FNV-1a/xxhash fallback on Edge/Cloudflare Workers) computed **once** when persisting or hydrating a cache entry — **never** on cache hits.
- **Storage & in-memory attachment:**
  1. Persist `etag` in `metadata.json` when writing static/ISR `index.html` (build SSG in `handler.js`, on-demand ISG in `handler.js`, lazy HTML re-composition in `handler.js:5264-5280`, and `cache-revalidate.js`).
  2. Attach a cached symbol/property (e.g. `cachedItem[DINOU_ETAG]`) alongside `cachedItem[DINOU_RAW_BUFFER]` in `FileSystemStorage` / memory cache (`storage-adapter.js`). If an older disk artifact lacks `metadata.etag`, compute it once on first read and memoize it on `cachedItem` in RAM.
  3. Whenever `storage.set(htmlKey, ...)` or `storage.delete(htmlKey)` runs (revalidation / invalidation), the cached `DINOU_ETAG` and `DINOU_RAW_BUFFER` are atomically replaced/evicted together so stale ETags can never be served.

### 2.2 Strict Eligibility Rules (Where `ETag` + `no-cache` MUST and MUST NOT Apply)

Only emit `ETag` and evaluate `If-None-Match` → `304 Not Modified` on **pure cached SSG / ISR HTML hits** (`handler.js:5707-5745`) when **ALL** of the following hold:

| Condition | Requirement | Reason |
| :--- | :--- | :--- |
| **Rendering mode** | Non-PPR, non-dynamic cached `index.html` hit (`!isPprRoute && !isDevelopment`) | Dynamic SSR and PPR stream per-request content; dev mode mutates constantly. |
| **HTTP method** | `GET` or `HEAD` | RFC 9110 §13.1.2 conditional `If-None-Match` semantics for safe retrieval. |
| **HTTP status** | `status === 200` | Avoid caching/304 on `404`, `410`, `302`, `500`, or `error.tsx` responses. |
| **No per-request CSP `nonce`** | Response `Content-Security-Policy` header does **not** contain `/\bnonce-/i` | `csp-nonce.js` stamps a fresh cryptographic nonce onto `<script>` tags on every request; a `304` would serve a stale nonce and trigger browser CSP violations (Check `#100`). |
| **No response `Set-Cookie`** | `bridge.cookies.length === 0` and no `Set-Cookie` header | Never allow shared/browser conditional reuse when setting session/auth cookies. |
| **No explicit `no-store` / `private` override** | User plugin/route did not explicitly set `Cache-Control` containing `no-store` | Respect application-level cache opt-outs and custom headers (Check `#85`). |
| **Config enabled** | `dinouConfig?.htmlEtag !== false` (default `true`) | Clean opt-out escape hatch if an app wants legacy `no-store` everywhere. |

### 2.3 Default `Cache-Control` Adjustment for Eligible SSG/ISR Pages

In `dinou/core/handler.js:5708-5710`:

- **If eligible for HTML ETag** and `!bridge.headers.has("Cache-Control")`:
  - Set **`Cache-Control: no-cache`** (instead of `no-store, no-cache, must-revalidate`).
  - **Why `no-cache`?** Despite its misleading name, RFC 9111 `no-cache` means: *"the browser may store the response and keep it eligible for `bfcache`, but MUST revalidate with the origin (`If-None-Match`) before reusing it."*
    - Guarantees **instant freshness** after `revalidatePage()`, `revalidateLayout()`, `revalidateTag()`, or `revalidatePath()` (zero stale-browser-cache surprises!).
    - Enables **`304 Not Modified` (`0` bytes)** whenever the page has not changed.
    - Preserves **`bfcache`** on public static/ISR pages.
- **If NOT eligible** (CSP nonce present, `Set-Cookie` present, dynamic SSR, PPR, non-200 status, or `htmlEtag: false`):
  - Keep existing **`Cache-Control: no-store, no-cache, must-revalidate`** and emit **no** `ETag`.
- **If user/plugin explicitly set `Cache-Control`** (e.g. Check `#85`: `Cache-Control: public, max-age=60, stale-while-revalidate=300`):
  - Preserve the user's `Cache-Control` untouched, and still attach the precomputed `ETag` (unless user `Cache-Control` contains `no-store`) so CDNs and browsers can conditionally revalidate after `max-age` expires!

### 2.4 Request-Time Conditional Check (`handler.js:5707-5745`)

On a cache hit in `handler.js`, right after status & headers are prepared:

```js
const cspHeader = bridge.headers.get("Content-Security-Policy") || "";
const hasPerRequestNonce = /\bnonce-/i.test(cspHeader);
const userCacheControl = bridge.headers.get("Cache-Control") || "";
const userForbidsStore = /\bno-store\b/i.test(userCacheControl);
const canUseHtmlEtag =
  !isDevelopment &&
  !isPprRoute &&
  dinouConfig?.htmlEtag !== false &&
  effectiveStatus === 200 &&
  !hasPerRequestNonce &&
  !userForbidsStore &&
  bridge.cookies.length === 0 &&
  (reqMethod === "GET" || reqMethod === "HEAD");

if (canUseHtmlEtag) {
  if (!bridge.headers.has("Cache-Control")) {
    bridge.setHeader("Cache-Control", "no-cache");
  }
  const htmlEtag = getOrComputeCachedHtmlEtag(cachedItem, metadata);
  if (htmlEtag) {
    bridge.setHeader("ETag", htmlEtag);
    const ifNoneMatch = request.headers.get("if-none-match");
    if (ifNoneMatch && isIfNoneMatchFresh(ifNoneMatch, htmlEtag)) {
      bridge.status(304);
      bridge.removeHeader("Content-Length");
      bridge.end();
      return bridge.toResponse();
    }
  }
} else if (!bridge.headers.has("Cache-Control")) {
  bridge.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
}
```

*(Per RFC 9110 §15.4.5, a `304 Not Modified` response MUST include `ETag`, `Cache-Control`, `Vary`, and `Date` headers matching what a `200 OK` would have sent, and MUST NOT send a message body.)*

---

## 3. Interaction with Existing Dinou Features & Benchmark Checks

1. **Zero regression on production throughput (`autocannon`):**
   - When `If-None-Match` is absent (normal load test / first visit), the hot path does **zero hashing** — only reading the precomputed `htmlEtag` string and setting one header (`ETag`), preserving `10.0.15`'s pre-encoded `DINOU_RAW_BUFFER` fast path.
2. **Check `#85` (RFC 9110 `HEAD` & custom headers):**
   - Custom `Cache-Control` / `Vary` / `X-*` set by plugins remain untouched; `HEAD` continues to return `0`-byte body and exact `Content-Length` (or `304` when `If-None-Match` matches).
3. **Check `#94` (streaming `gzip` / `br` compression):**
   - Using a **weak** ETag (`W/"..."`) ensures full RFC 9110 compatibility when compression middleware compresses the HTML body without invalidating `If-None-Match`.
4. **Check `#95` (static asset `ETag` / `304`):**
   - Reuses the exact same battle-tested `isIfNoneMatchFresh()` helper from `dinou/core/static-assets.js`.
5. **Check `#100` (strict per-request CSP `nonce`):**
   - Explicitly excluded via `/\bnonce-/i.test(cspHeader)` so cached SSG/ISR pages protected by per-request CSP nonces never emit a static `ETag`, never return `304`, and keep `Cache-Control: no-store, no-cache, must-revalidate`.
6. **Check `#16`, `#36`, `#77`, `#81` (revalidation, lazy HTML re-composition, mid-ISR status transitions):**
   - When `revalidatePage()` / `revalidateLayout()` / `revalidateTag()` / TTL expiration regenerates `index.html`, the new `index.html` receives a new `etag` in `metadata.json` and `cachedItem[DINOU_ETAG]`. Any browser sending the previous `If-None-Match` gets an immediate `200 OK` with the fresh HTML and new `ETag`.
   - When a route transitions from `200` → `404` / `410` / `302` (Check `#81`), `effectiveStatus !== 200` disables `ETag`/`304`, guaranteeing the new status is never masked by a `304`.
7. **Distributed storage adapters (`CloudflareKVStorage`, `RedisStorage`, `DenoKVStorage`, Checks `#101`, `#102`, `#105`):**
   - Because `etag` is persisted inside `metadata.json` (which is already stored and read alongside `index.html`), multi-pod and Edge deployments produce **100% identical ETags** across all replicas without extra storage reads.

---

## 4. Suggested Verification Tests (when implemented in `dinou`)

1. **SSG/ISR `200` → `304` round-trip:** `GET /` returns `200`, `Cache-Control: no-cache`, `ETag: W/"..."`, full body; subsequent `GET /` with `If-None-Match: <etag>` returns `304 Not Modified` with `0` body bytes and matching `ETag` + `Cache-Control`.
2. **Stale `If-None-Match` after revalidation:** After `revalidatePage()` or `revalidateLayout()` mutates rendered output, `GET` with the old `ETag` returns `200 OK` with updated HTML and a **different** `ETag`.
3. **CSP `nonce` exclusion:** On a cached SSG page where an `onRequest` plugin sets `Content-Security-Policy: ... 'nonce-...'`, verify **no `ETag`** is emitted, `Cache-Control` stays `no-store, no-cache, must-revalidate`, and sending `If-None-Match: *` still returns `200 OK` with a fresh nonce.
4. **Dynamic SSR & PPR exclusion:** `/dashboard` and `/ppr` continue returning `no-store, no-cache, must-revalidate` with no `ETag`.
5. **Custom `Cache-Control` preservation:** Plugin setting `Cache-Control: public, max-age=60` keeps its header + gets precomputed `ETag`; plugin setting `Cache-Control: private, no-store` suppresses `ETag` and `304`.
6. **Compression interop:** `GET /` with `Accept-Encoding: gzip` + `If-None-Match: <weak-etag>` returns `304` (`0` bytes) cleanly with no mismatched `Content-Length`.
