# Bug Report & TDD Reproduction Spec: HTTP/1.1 Keep-Alive Socket Poisoning on Early `403`/`413` Rejections With Unconsumed Request Bodies

**Target Release:** Dinou `10.0.10`  
**Discovered In:** `dinou-benchmark` Series Z Tanda Z-A, Check `#91` (`rigorous-z-91-http-security`)  
**Affected Files:**
- `dinou/core/http-adapter.js` (`sendWebResponseToNode`)
- `dinou/core/handler.js` (`readRequestBodyWithLimit` + `413 Payload Too Large` responses)

---

## 1. Problem Summary

When Dinou's Node.js HTTP server (`node/build.js` + `core/http-adapter.js`) handles a `POST` request (such as `POST /____server_function____`) and `handler.js` returns an **early rejection before consuming `request.body`** — specifically:
- `403 Forbidden` (CSRF `Invalid Origin`, `Cross-site request blocked`, `Missing security header`), or
- `413 Payload Too Large` (`Content-Length > maxBodyBytes` rejected immediately before reading the stream, or streaming body aborted mid-flight once `total > maxBytes`),

Dinou `10.0.9` responded with **`Connection: keep-alive`** while unread request body bytes remained queued in Node's incoming `http.IncomingMessage` (`!res.req.complete`).

Under pooled HTTP/1.1 keep-alive clients (Node `undici` / `fetch()`, Nginx, ALB, Envoy), the client saw `Connection: keep-alive` and returned the TCP socket to its pool. The **next legitimate `GET` request** reused that desynchronized socket, collided with the unconsumed `POST` body bytes on the server side, **hung for the full `keepAliveTimeout` (65 seconds)**, and finally crashed with **`ECONNRESET` (`TypeError: fetch failed`)**.

This violates **RFC 9112 §9.6 (Tear-down)**: an HTTP/1.1 server that responds before receiving the complete request body MUST send `Connection: close` so the client/proxy closes the socket rather than reusing a desynchronized byte stream.

---

## 2. Root Cause

1. In `dinou/core/http-adapter.js` (`nodeToWebRequest`), `POST` bodies are lazily wrapped via `Readable.toWeb(req)` without draining `req` eagerly.
2. In `dinou/core/handler.js`:
   - `validateServerFunctionCsrf()` and the `x-server-function-call` guard return `403` before touching `request.body`.
   - `readRequestBodyWithLimit()` checks `Content-Length > maxBytes` and throws `$$dinouPayloadTooLarge` before reading `request.body` (and when a chunked/streaming body exceeded `maxBytes`, it threw without calling `reader.cancel()`).
   - All three `413` responses (`POST /____server_function____`, progressive form `POST`, and `POST /____rsc_payload_error____/*`) omitted `headers: { Connection: "close" }`.
3. `sendWebResponseToNode(webResponse, res)` in `dinou/core/http-adapter.js` never inspected whether `res.req` still had an unconsumed request body (`!incomingReq.complete`) before writing response headers.

---

## 3. Fix Implemented (`10.0.10-rc`)

1. **`dinou/core/http-adapter.js` (`sendWebResponseToNode`):**
   - Detect unconsumed request bodies on `res.req`:
     ```js
     const incomingReq = res?.req;
     const reqMethod = String(incomingReq?.method || "").toUpperCase();
     const reqHasUnreadBody = Boolean(
       incomingReq &&
         reqMethod !== "GET" &&
         reqMethod !== "HEAD" &&
         !incomingReq.complete &&
         (incomingReq.headers?.["transfer-encoding"] ||
           Number(incomingReq.headers?.["content-length"] || 0) > 0)
     );
     if (reqHasUnreadBody || webResponse.status === 413) {
       res.setHeader("Connection", "close");
     }
     ```
2. **`dinou/core/handler.js`:**
   - Cancel the `ReadableStream` reader cleanly (`reader.cancel().catch(() => {})`) when streaming request bodies exceed `maxBytes` inside `readRequestBodyWithLimit()`.
   - Include `headers: { Connection: "close" }` on all `413 Payload Too Large` responses so non-Node runtimes (Bun/Deno) also signal connection tear-down cleanly.

---

## 4. Minimal TDD Reproduction (for `dinou-e2e`)

Add a unit/integration test against a compiled production Node server (`NODE_ENV=production`) with standard keep-alive (`keepAliveTimeout: 65000`):

1. Using Node's built-in pooled `fetch()` (`undici`), send:
   - `POST /____server_function____` with `Origin: https://evil.invalid` and a small JSON body → assert `status === 403` AND `res.headers.get("connection")?.toLowerCase() === "close"`.
   - `POST /____server_function____` with valid same-origin `Origin`, `x-server-function-call: 1`, and a `1.25 MB` JSON body exceeding the `1 MB` default limit → assert `status === 413` AND `res.headers.get("connection")?.toLowerCase() === "close"`.
2. Immediately execute **5 consecutive `GET` requests** (including a `500` error route and a `200` SSR route) using the **same default `fetch()` keep-alive pool**, with a strict per-request timeout of `< 2000ms`:
   - **Before fix:** `403` and `413` returned `Connection: keep-alive`; `GET #2` hung for 65 seconds and threw `TypeError: fetch failed (ECONNRESET)`.
   - **After fix:** All 5 follow-up `GET` requests complete cleanly in `< 100ms` total with zero hangs and zero `ECONNRESET`.
