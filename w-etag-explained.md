# HTTP Caching, Precomputed HTML `ETag`s & `Cache-Control` in Dinou (`v10.1.0+`)

Starting in **Dinou `10.1.0`**, eligible cached static (SSG) and incrementally regenerated (ISR / ISG) HTML pages automatically emit **precomputed RFC 9110 weak `ETag` headers**, default to **`Cache-Control: no-cache`**, and respond with **`0`-byte `304 Not Modified`** on matching `If-None-Match` requests — with **zero per-request hashing overhead (`O(1)` runtime cost)**.

This guide explains how `Cache-Control`, `ETag`, `If-None-Match`, and `304 Not Modified` work together, how Dinou applies them safely across every rendering mode, how to customize CDN caching headers in `dinou.config.*`, and how to opt out with `htmlEtag: false`.

---

## 1. How `Cache-Control`, `ETag`, `If-None-Match`, and `304` Work Together

HTTP caching relies on three cooperating headers exchanged between the server and the browser (or CDN / reverse proxy):

### `Cache-Control` (sent by the server — storage & freshness rules)
Tells browsers and CDNs **whether** they may store a copy of a response and **whether** they can reuse it without checking with the origin server first:

- **`no-store`**: *"Do not store this response anywhere (neither HTTP cache nor browser `bfcache`)."* Every visit downloads the full response from scratch. Essential for private/authenticated pages, responses setting cookies, dynamic per-request HTML, and per-request CSP `nonce` pages.
- **`no-cache`** *(despite its misleading name)*: **Does NOT disable caching.** Under RFC 9111, `no-cache` means: *"You MAY store the response in the browser cache (and keep the page eligible for instant Back/Forward `bfcache`), **but you MUST revalidate with the origin server before reusing it.**"*
- **`public, max-age=31536000, immutable`**: *"Store for 1 year and reuse without ever asking the origin."* Only safe for content-hashed filenames (such as client chunks like `main-A1B2C3D4.js` or files under `/assets/`).
- **`public, max-age=60, stale-while-revalidate=300`**: *"Reuse without asking the origin for 60 seconds; once expired, revalidate with the origin."* Ideal for public pages behind a CDN or shared cache.

### `ETag` (sent by the server — content fingerprint)
An entity tag identifying the exact version of the HTML document, for example:

```http
ETag: W/"1163f-8a4c91f2e0b137a4"
```

Dinou uses **weak ETags (`W/"..."`)** for cached HTML:
- Under **RFC 9110 §8.8.3.2**, a *strong* ETag (`"..."`) must change whenever the wire representation changes (for instance, when a reverse proxy or middleware applies `gzip` or `brotli` compression).
- A **weak ETag (`W/"..."`)** asserts semantic equivalence across transfer/content encodings, so it remains **100% RFC 9110 compliant** with `gzip` / `brotli` compression middleware and CDNs without breaking conditional `304` matches.

### `If-None-Match` (sent by the browser / CDN — conditional revalidation)
When a browser or CDN already holds a cached copy with an `ETag` and needs to revalidate it (for example, on `F5` reload, an external revisit, or after a CDN `max-age` expires), it automatically sends back:

```http
GET / HTTP/1.1
If-None-Match: W/"1163f-8a4c91f2e0b137a4"
```

This asks the server: *"I already have version `W/"1163f-8a4c91f2e0b137a4"`; only send the HTML body if it has changed."*

1. **Unchanged content → `304 Not Modified` (`0` body bytes):**
   ```http
   HTTP/1.1 304 Not Modified
   Cache-Control: no-cache
   ETag: W/"1163f-8a4c91f2e0b137a4"
   ```
   The server sends no body at all; the browser renders its stored copy immediately.
2. **Changed content (after `revalidatePage()`, `revalidateLayout()`, `revalidateTag()`, `revalidatePath()`, ISR TTL expiry, or a new deploy) → `200 OK`:**
   ```http
   HTTP/1.1 200 OK
   Content-Type: text/html; charset=utf-8
   Cache-Control: no-cache
   ETag: W/"1164a-3f9e71c402aa918b"
   Content-Length: 71242
   ```
   The browser receives the fresh HTML and stores the new `ETag` for future revalidations.

---

## 2. Why `Cache-Control: no-cache` + `ETag` Is the Ideal Default for Static / ISR HTML

Compare the three possible default policies for a public SSG/ISR HTML document:

| Default HTML Policy | Repeated `F5` / Revisit (unchanged) | Freshness after `revalidate*()` or Deploy | Browser `bfcache` |
| :--- | :--- | :--- | :---: |
| `Cache-Control: no-store` | Re-downloads full HTML every time | Immediate | Disabled |
| `Cache-Control: max-age=3600` | `0` requests (local cache) | **Stale risk:** users keep seeing old HTML (and old asset references) until `max-age` expires | Enabled |
| **`Cache-Control: no-cache` + `ETag`** *(Dinou default)* | Lightweight check → **`304` (`0` bytes)** | **Immediate** (`200 OK` + fresh HTML + new `ETag`) | **Enabled** |

- **Zero stale-HTML surprises:** Because browsers always revalidate `no-cache` documents with the origin, on-demand revalidation (`revalidatePage`, `revalidateLayout`, `revalidateTag`, `revalidatePath`) and new deployments take effect on the very next hard load.
- **Zero redundant payload downloads:** When the page hasn't changed, the response is a `0`-byte `304 Not Modified`.
- **`bfcache` preserved:** Removing `no-store` from public static/ISR documents allows browsers to place those pages in the Back/Forward Cache when navigating out to external sites and pressing Back.

> **Note on SPA soft navigation:** In-app navigations via `<Link>`, `useRouter().push()`, and in-app Back/Forward already use Dinou's client-side `pageCache` and `layoutCache` (`0` HTTP requests). HTML `ETag` / `304` complements that by optimizing hard loads (`F5`, external revisits, cold tabs, and CDN origin revalidations).

---

## 3. Zero Per-Request Hashing (`O(1)` Runtime Cost)

Traditional Node.js frameworks often compute HTML ETags on the fly during every HTTP request by hashing the full HTML payload before sending it. On large HTML documents (e.g., 50–100 KB), re-hashing every response burns measurable CPU on self-hosted servers.

Dinou avoids this completely by **precomputing the `ETag` once at write time**:

1. **Deterministic, Edge-safe hash:** Dinou computes `W/"<utf8ByteLengthHex>-<hash16Hex>"` using a zero-dependency 64-bit byte hash (`computeHtmlEtag`) that produces identical ETags across **Node.js, Bun, Deno, and Cloudflare Workers**.
2. **Persisted in `metadata.json` across every write path:**
   - Build-time SSG pre-rendering
   - First-hit on-demand ISG generation (the very first response already carries `ETag` and `Cache-Control: no-cache`)
   - On-demand `revalidatePage()` / `revalidatePath()` / `revalidateTag()` (computed after inline RSC injection and before committing `metadata.json`)
   - Lazy HTML re-composition after `revalidateLayout()` (immediately replaces any previous `ETag` so stale `304` responses can never occur)
   - Background ISR / stale-while-revalidate regeneration
3. **`O(1)` cache hits across all storage adapters:**
   - Because `etag` lives inside `metadata.json` (which Dinou already reads alongside the cached HTML), every request across `FileSystemStorage`, `MemoryStorage`, `CloudflareKVStorage`, `DenoKVStorage`, and `RedisStorage` performs **zero hashing at request time** and preserves Dinou's pre-encoded `Buffer` + exact `Content-Length` fast path on `200 OK`.

---

## 4. Default HTTP Caching Matrix in Dinou (`v10.1.0+`)

| Resource Type | Default `Cache-Control` | `ETag` / `304` |
| :--- | :--- | :--- |
| Content-hashed chunks & `/assets/*` | `public, max-age=31536000, immutable` | Yes (`stat`-based weak ETag) |
| Unhashed `public/` files (`/robots.txt`, `/favicon.ico`, `/manifest.json`, etc.) | `public, max-age=0, must-revalidate` | Yes (`stat`-based weak ETag) |
| **Eligible cached SSG / ISR / ISG HTML (`200 OK`)** | **`no-cache`** *(or custom plugin `Cache-Control`)* | **Yes (precomputed weak ETag)** |
| Dynamic SSR (`revalidate = 0` or implicit bailout), PPR, dev mode, non-`200` status (`404`/`500`/`418`), `Set-Cookie`, per-request CSP `nonce`, explicit `no-store`, or `htmlEtag: false` | `no-store, no-cache, must-revalidate` *(or custom plugin `Cache-Control`)* | **No** |

---

## 5. Automatic Safety Exclusions

Dinou only emits an HTML `ETag` and evaluates `If-None-Match` → `304` when **all** safety conditions hold. HTML `ETag` and `304` are **automatically skipped** whenever any of the following is true:

- **Development mode (`dinou dev`)** or **build-time SSG**
- **Dynamic SSR** or **Partial Prerendering (PPR)** routes (which stream per-request dynamic content)
- **HTTP method** other than `GET` or `HEAD`
- **HTTP status** other than `200` (e.g., `404`, `410`, `302`, `418`, `500`, or `error.tsx` responses — ensuring status transitions are never masked by a `304`)
- **Per-request CSP `nonce` active**, detected across all four Dinou nonce sources (`rootContext.cspNonce`, `Content-Security-Policy`, `Content-Security-Policy-Report-Only`, and incoming `x-nonce` header) — preventing a `304` from ever serving a stale cryptographic nonce
- **Response cookies set** (`context.res.cookie(...)`, `clearCookie(...)`, or `Set-Cookie` header)
- **Explicit `no-store`** in a custom `Cache-Control` header set by a plugin or route
- **`htmlEtag: false`** configured in `dinou.config.*`

### `HEAD` Requests (RFC 9110 Parity)
- `HEAD` on an eligible cached SSG/ISR route returns `200 OK` with `ETag`, `Cache-Control`, exact `Content-Length`, and `0` body bytes.
- `HEAD` with a matching `If-None-Match` returns `304 Not Modified` with `ETag`, `Cache-Control`, no `Content-Length`, and `0` body bytes.

---

## 6. Customizing `Cache-Control` for CDNs in `dinou.config.js`

If you want browsers or a CDN (Cloudflare, CloudFront, Fastly, Nginx, etc.) to serve public SSG/ISR pages **without even revalidating** for a time window — such as `public, max-age=60, stale-while-revalidate=300` — set `Cache-Control` in an `onRequest` plugin in `dinou.config.js` (or `dinou.config.ts` / `dinou.config.mjs`).

Dinou **preserves your custom `Cache-Control` header untouched** and **still attaches the precomputed `ETag`** (unless your header includes `no-store`), so when `max-age` expires, the CDN/browser can revalidate conditionally and receive a `0`-byte `304 Not Modified`:

```js
import { defineConfig } from "dinou";

export default defineConfig({
  plugins: [
    {
      name: "cdn-cache-headers",
      onRequest(request, context) {
        const method = request.method.toUpperCase();
        if (method !== "GET" && method !== "HEAD") return;
        if (context.req.isRscRequest) return; // apply to HTML documents only, not /____rsc_* fetches

        const { pathname } = new URL(request.url);

        // 1. Public marketing / blog / catalog pages:
        //    Dinou preserves your Cache-Control verbatim AND adds the precomputed ETag + 304 support
        if (pathname === "/" || pathname.startsWith("/blog/")) {
          context.res.setHeader(
            "Cache-Control",
            "public, max-age=60, stale-while-revalidate=300"
          );
          return;
        }

        // 2. Private / sensitive routes:
        //    Because `no-store` is present, Dinou preserves `private, no-store`
        //    and automatically suppresses ETag and 304 responses
        if (pathname.startsWith("/account")) {
          context.res.setHeader("Cache-Control", "private, no-store");
        }
      },
    },
  ],
});
```

### What Happens at Runtime for `/blog/hello-world` (SSG/ISR)

1. **Initial request (`GET /blog/hello-world`):**
   ```http
   HTTP/1.1 200 OK
   Content-Type: text/html; charset=utf-8
   Cache-Control: public, max-age=60, stale-while-revalidate=300
   ETag: W/"4a2f-9c10ab34e5f12890"
   Content-Length: 18991
   ```
   For the next 60 seconds, browsers and CDNs serve the cached response directly without contacting the origin.
2. **After 60 seconds, CDN/browser revalidates with `If-None-Match: W/"4a2f-9c10ab34e5f12890"`:**
   - If the page has **not** changed → Dinou returns **`304 Not Modified`** (`0` bytes) with your `Cache-Control: public, max-age=60, stale-while-revalidate=300` and matching `ETag`.
   - If the page **was** revalidated in the meantime → Dinou returns **`200 OK`** with the updated HTML and the new `ETag`.

*(If a plugin also sets a custom `ETag` header explicitly via `context.res.setHeader("ETag", ...)`, Dinou respects that custom `ETag` instead of overwriting it.)*

---

## 7. Disabling HTML ETags Globally (`htmlEtag: false`)

If your application prefers legacy `Cache-Control: no-store, no-cache, must-revalidate` behavior with no HTML `ETag` or `304` responses on static/ISR HTML pages, you can disable the feature globally in `dinou.config.js` / `dinou.config.ts`:

```js
import { defineConfig } from "dinou";

export default defineConfig({
  htmlEtag: false,
});
```

### Important Scope Note: HTML Documents Only
`htmlEtag: false` applies **exclusively to cached SSG/ISR HTML documents**. Static assets (`public/*`, content-hashed JS/CSS chunks in `.dinou/dist3/`, images, fonts, etc.) use Dinou's dedicated static asset pipeline and **always** retain `ETag` + `304 Not Modified` support regardless of `htmlEtag`.
