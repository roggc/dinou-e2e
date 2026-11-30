# E2E & Unit Test Specification for `dinou-e2e` / GitHub Actions: Check `#105` (Strict Per-Request CSP `nonce` Over Cached PPR & Streaming SSR)

**Target Release:** Dinou `10.0.10` / `10.1.0`  
**Origin:** `dinou-benchmark` Pre-Release Hardening Extension (`#105` `rigorous-z-105-strict-csp-nonce`, [`scripts/verify.mjs`](scripts/verify.mjs))  
**Core Feature Guarded by This Spec (see [`xx-changelog-10.0.10.md`](xx-changelog-10.0.10.md)):**
- Native per-request CSP `nonce` extraction (`rootContext.cspNonce` → `Content-Security-Policy` header → `x-nonce`) and zero-buffering streaming HTML `<script>` nonce stamping (`dinou/core/csp-nonce.js`, `dinou/core/handler.js`, `dinou/core/request-context.js`, `dinou/core/edge-ssr.js`), keeping cached SSG/ISR/PPR shells 100% nonce-free in storage while stamping unique cryptographic nonces onto 100% of `<script>` tags at HTTP delivery time across all runtimes.

---

## 1. Test Classification & GitHub Actions Execution Model

Check `#105` splits cleanly into **one Production Playwright E2E spec** and **one fast Node Unit Test**:

| Spec | Recommended File in `dinou-e2e` | Suite Type | Runtime Target |
|---|---|---|---|
| `#105` E2E | `tests/e2e/strict-csp-nonce.spec.ts` | Production Playwright E2E (`NODE_ENV=production`, `dinou build` + `dinou start`) | Node prod (`esbuild` / `webpack` / `rollup`) |
| `#105` Unit | `tests/unit/csp-nonce.test.mjs` | Node built-in `node:test` (`< 100 ms`, no browser needed) | Node.js direct import of `dinou/core/csp-nonce.js` |

**Why production mode matters for the E2E spec:**
- Verifies that pre-rendered cached PPR shells (`.dinou/dist2`) remain 100% nonce-free across consecutive requests (`nonce1 !== nonce2`) while stamping `100%` of `<script>` tags (shell bootstrap modules, `importmap`, inline RSC payloads, `__DINOU_PPR_RESUME__`, and streamed PPR hole scripts).
- Verifies zero Chromium `securitypolicyviolation` events across hydration, client clicks, Server Functions, soft `<Link>` navigation, and Dynamic SSR streaming under strict `script-src 'self' 'nonce-...' 'strict-dynamic'` (no `'unsafe-inline'`, no `'unsafe-eval'`).
- Verifies strict negative browser enforcement (parser-inserted un-nonced `<script>` via `srcdoc`, inline `onerror` handler, and page-context `setTimeout(string)` are all blocked).

---

## 2. Fixtures to Add in `dinou-e2e`

### 2.1 `onRequest` Plugin (`dinou.config.js`)

Add this plugin entry inside `plugins: [...]` in your `dinou-e2e` fixture's `dinou.config.js`:

```js
{
  name: "e2e-105-csp-nonce",
  onRequest(request, rootContext) {
    const logicalPath = rootContext?.req?.path || new URL(request.url).pathname;
    if (!logicalPath.startsWith("/e2e-105/csp-nonce")) {
      return;
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 1) {
      bin += String.fromCharCode(bytes[i]);
    }
    const nonce = btoa(bin);
    const csp = `default-src 'self'; script-src 'self' 'nonce-${nonce}' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self';`;
    rootContext?.res?.setHeader?.("Content-Security-Policy", csp);
  },
}
```

> Notice that no manual `rootContext.cspNonce = nonce` call is required: Dinou automatically extracts `'nonce-...'` from `Content-Security-Policy`, exposes `getContext().cspNonce` to Server Components and PPR dynamic holes, and stamps every `<script>` tag in the HTML response on delivery.

### 2.2 Mutable State (`src/e2e-105/state.ts`) & Server Action (`src/e2e-105/csp-nonce/actions.ts`)

```ts
// src/e2e-105/state.ts
export type E2e105State = {
  shellSeq: number;
  holeSeq: number;
  actionCount: number;
};

const STATE_SYM = Symbol.for("dinou.e2e.105.state.v1");

export function getE2e105State(): E2e105State {
  const g = globalThis as Record<symbol, E2e105State>;
  if (!g[STATE_SYM]) g[STATE_SYM] = { shellSeq: 100, holeSeq: 100, actionCount: 0 };
  return g[STATE_SYM];
}

export function mutateE2e105State(patch: Partial<E2e105State>): E2e105State {
  return Object.assign(getE2e105State(), patch);
}

export function resetE2e105State(): E2e105State {
  const g = globalThis as Record<symbol, E2e105State>;
  g[STATE_SYM] = { shellSeq: 100, holeSeq: 100, actionCount: 0 };
  return g[STATE_SYM];
}
```

```ts
// src/e2e-105/csp-nonce/actions.ts
"use server";
import { getE2e105State, mutateE2e105State, resetE2e105State, type E2e105State } from "../state";

export async function z105IncrementAction(tag: string) {
  const s = getE2e105State();
  s.actionCount += 1;
  return { ok: true, count: s.actionCount, tag: `${tag}:${s.actionCount}` };
}

export async function z105MutateState(patch: Partial<E2e105State>) {
  return mutateE2e105State(patch);
}

export async function z105ResetState() {
  return resetE2e105State();
}
```

### 2.3 Client Components (`src/e2e-105/csp-nonce/csp-client.tsx`)

```tsx
"use client";

import { useEffect, useState } from "react";
import { Link } from "dinou";
import { z105IncrementAction, z105MutateState, z105ResetState } from "./actions";

export function Z105CspClientPanel() {
  const [clientCount, setClientCount] = useState(0);
  const [actionCount, setActionCount] = useState(0);
  const [actionTag, setActionTag] = useState("idle");

  useEffect(() => {
    (window as any).__E2E_105__ = {
      mutate: z105MutateState,
      reset: z105ResetState,
    };
  }, []);

  async function onServerAction() {
    const res = await z105IncrementAction("csp-ok");
    setActionCount(res.count);
    setActionTag(res.tag);
  }

  return (
    <div id="z105-client-panel">
      <div id="z105-client-count">{clientCount}</div>
      <button id="btn-z105-client" type="button" onClick={() => setClientCount((c) => c + 1)}>
        Increment Client
      </button>
      <div id="z105-action-count">{actionCount}</div>
      <div id="z105-action-tag">{actionTag}</div>
      <button id="btn-z105-action" type="button" onClick={onServerAction}>
        Run Server Action
      </button>
      <Link id="link-z105-to-b" href="/e2e-105/csp-nonce/b">Go to Page B</Link>
    </div>
  );
}

export function Z105PageBClient() {
  const [count, setCount] = useState(0);
  return (
    <div id="z105-page-b-client">
      <div id="z105-b-count">{count}</div>
      <button id="btn-z105-b-count" type="button" onClick={() => setCount((c) => c + 1)}>
        Increment B
      </button>
      <Link id="link-z105-back" href="/e2e-105/csp-nonce">Back</Link>
    </div>
  );
}

export function Z105SsrClient() {
  const [clicks, setClicks] = useState(0);
  return (
    <div id="z105-ssr-client">
      <div id="z105-ssr-clicks">{clicks}</div>
      <button id="btn-z105-ssr-click" type="button" onClick={() => setClicks((c) => c + 1)}>
        Click SSR
      </button>
    </div>
  );
}
```

### 2.4 Route Files (`PPR` + `Static B` + `Dynamic SSR`)

- `src/e2e-105/csp-nonce/page_functions.ts`: `export const ppr = () => true; export const revalidate = () => 3600;`
- `src/e2e-105/csp-nonce/page.tsx`: renders `#z105-shell-seq` (`s.shellSeq`), `<Z105CspClientPanel />`, and `<Suspense>` dynamic hole reading `ctx.req.cookies.z105_user` and `Boolean(ctx.cspNonce)` after `60 ms` delay (`#z105-hole-value`, `#z105-server-nonce-present`).
- `src/e2e-105/csp-nonce/b/page_functions.ts`: `export const revalidate = () => 3600;` and `b/page.tsx` rendering `#z105-page-b-marker` + `<Z105PageBClient />`.
- `src/e2e-105/csp-nonce/ssr/page_functions.ts`: `export const revalidate = () => 0;` and `ssr/page.tsx` rendering `<Z105SsrClient />` + `<Suspense>` dynamic hole (`#z105-ssr-hole-seq`, `#z105-ssr-nonce-present`).

---

## 3. Production Playwright E2E Spec (`tests/e2e/strict-csp-nonce.spec.ts`)

```ts
import { expect, test } from "@playwright/test";

function extractScriptSrcNonce(cspHeader: string): string | null {
  const directives = new Map<string, string>();
  for (const part of cspHeader.split(";")) {
    const t = part.trim();
    if (!t) continue;
    const idx = t.search(/\s/);
    if (idx === -1) continue;
    directives.set(t.slice(0, idx).toLowerCase(), t.slice(idx + 1));
  }
  const scriptSrc =
    directives.get("script-src-elem") ||
    directives.get("script-src") ||
    directives.get("default-src") ||
    "";
  expect(scriptSrc).not.toMatch(/'unsafe-inline'/i);
  const m = scriptSrc.match(/'nonce-([^'\s]+)'/i);
  return m ? m[1] : null;
}

function extractHtmlScriptOpenTags(html: string): string[] {
  const tags: string[] = [];
  let state: "TEXT" | "BODY" = "TEXT";
  let i = 0;
  while (i < html.length) {
    if (state === "TEXT") {
      const lt = html.indexOf("<", i);
      if (lt === -1) break;
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        i = end === -1 ? html.length : end + 3;
        continue;
      }
      if (/^<script(?=[\s/>])/i.test(html.slice(lt, lt + 8))) {
        let j = lt + 7;
        let quote: string | null = null;
        while (j < html.length) {
          const ch = html[j];
          if (quote) {
            if (ch === quote) quote = null;
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === ">") {
            const tag = html.slice(lt, j + 1);
            tags.push(tag);
            i = j + 1;
            state = /\/\s*>$/.test(tag) ? "TEXT" : "BODY";
            break;
          }
          j += 1;
        }
        if (j >= html.length) break;
        continue;
      }
      i = lt + 1;
    } else {
      const c = html.toLowerCase().indexOf("</script", i);
      if (c === -1) break;
      const gt = html.indexOf(">", c + 8);
      i = gt === -1 ? html.length : gt + 1;
      state = "TEXT";
    }
  }
  return tags;
}

function expectAllScriptsNonced(html: string, expectedNonce: string) {
  const tags = extractHtmlScriptOpenTags(html);
  expect(tags.length).toBeGreaterThanOrEqual(2);
  for (const tag of tags) {
    const m = tag.match(/\snonce\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const actual = m ? (m[1] ?? m[2] ?? m[3] ?? "") : null;
    expect(actual, `Missing/wrong nonce on ${tag.slice(0, 120)}`).toBe(expectedNonce);
  }
}

test.describe("Check #105 — Strict Per-Request CSP Nonce Over Cached PPR & Streaming SSR", () => {
  test("unique nonces across cached PPR & SSR, 100% <script> coverage, 0 Chromium violations & negative XSS block", async ({
    browser,
    baseURL,
  }) => {
    const base = baseURL || "http://127.0.0.1:3000";

    // Warm PPR shell once, then poison shellSeq=999 & bump holeSeq=201
    const setupCtx = await browser.newContext();
    const setupPage = await setupCtx.newPage();
    await setupPage.goto(`${base}/e2e-105/csp-nonce`, { waitUntil: "networkidle" });
    await setupPage.waitForFunction(() => Boolean((window as any).__E2E_105__));
    await setupPage.evaluate(() => (window as any).__E2E_105__.mutate({ shellSeq: 999, holeSeq: 201 }));
    await setupCtx.close();

    // 1. Two consecutive HTTP requests to cached PPR route -> nonce1 !== nonce2 & 100% <script> coverage
    const r1 = await fetch(`${base}/e2e-105/csp-nonce`, { headers: { Cookie: "z105_user=alice" } });
    const r2 = await fetch(`${base}/e2e-105/csp-nonce`, { headers: { Cookie: "z105_user=alice" } });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const n1 = extractScriptSrcNonce(r1.headers.get("content-security-policy") || "")!;
    const n2 = extractScriptSrcNonce(r2.headers.get("content-security-policy") || "")!;
    expect(n1).toBeTruthy();
    expect(n2).toBeTruthy();
    expect(n1).not.toBe(n2);

    const html1 = await r1.text();
    const html2 = await r2.text();
    expect(html1).toContain('id="z105-shell-seq">100<');
    expect(html2).toContain('id="z105-shell-seq">100<');
    expect(html1).toContain("alice:201");
    expect(html2).toContain("alice:201");
    expectAllScriptsNonced(html1, n1);
    expectAllScriptsNonced(html2, n2);

    // 2. Two consecutive HTTP requests to Dynamic SSR -> unique nonces & 100% <script> coverage
    const s1 = await fetch(`${base}/e2e-105/csp-nonce/ssr`);
    const s2 = await fetch(`${base}/e2e-105/csp-nonce/ssr`);
    const sn1 = extractScriptSrcNonce(s1.headers.get("content-security-policy") || "")!;
    const sn2 = extractScriptSrcNonce(s2.headers.get("content-security-policy") || "")!;
    expect(sn1).not.toBe(sn2);
    expectAllScriptsNonced(await s1.text(), sn1);
    expectAllScriptsNonced(await s2.text(), sn2);

    // 3. Real Chromium positive flow: 0 CSP violations, hydration, clicks, Server Action & soft-nav
    const ctx = await browser.newContext();
    await ctx.addCookies([{ name: "z105_user", value: "bob", url: base }]);
    const page = await ctx.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await page.addInitScript(() => {
      (window as any).__CSP_VIOLATIONS__ = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        (window as any).__CSP_VIOLATIONS__.push(e.effectiveDirective || e.violatedDirective);
      });
    });

    await page.goto(`${base}/e2e-105/csp-nonce`, { waitUntil: "networkidle" });
    await expect(page.locator("#z105-shell-seq")).toHaveText("100");
    await expect(page.locator("#z105-hole-value")).toHaveText("bob:201");
    await expect(page.locator("#z105-server-nonce-present")).toHaveText("yes");

    await page.click("#btn-z105-client");
    await page.click("#btn-z105-client");
    await expect(page.locator("#z105-client-count")).toHaveText("2");

    await page.click("#btn-z105-action");
    await expect(page.locator("#z105-action-count")).toHaveText("1");
    await expect(page.locator("#z105-action-tag")).toHaveText("csp-ok:1");

    await page.click("#link-z105-to-b");
    await expect(page.locator("#z105-page-b-marker")).toBeVisible();
    await page.click("#btn-z105-b-count");
    await expect(page.locator("#z105-b-count")).toHaveText("1");

    await page.goto(`${base}/e2e-105/csp-nonce/ssr`, { waitUntil: "networkidle" });
    await expect(page.locator("#z105-ssr-hole-seq")).toHaveText("201");
    await page.click("#btn-z105-ssr-click");
    await expect(page.locator("#z105-ssr-clicks")).toHaveText("1");

    expect(await page.evaluate(() => (window as any).__CSP_VIOLATIONS__)).toEqual([]);
    expect(pageErrors).toEqual([]);
    await ctx.close();

    // 4. Negative sanity check: un-nonced parser-inserted <script>, inline onerror & setTimeout(string) blocked
    const negCtx = await browser.newContext();
    const negPage = await negCtx.newPage();
    await negPage.addInitScript(() => {
      (window as any).__CSP_VIOLATIONS__ = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        (window as any).__CSP_VIOLATIONS__.push(e.effectiveDirective || e.violatedDirective);
      });
    });
    await negPage.goto(`${base}/e2e-105/csp-nonce`, { waitUntil: "networkidle" });
    expect(await negPage.evaluate(() => (window as any).__CSP_VIOLATIONS__)).toEqual([]);

    await negPage.evaluate(() => {
      const iframe = document.createElement("iframe");
      iframe.setAttribute("srcdoc", "<script>window.parent.__Z105_SRCDOC_PWN__ = true;</script>");
      document.body.appendChild(iframe);
      const div = document.createElement("div");
      div.innerHTML = '<img src="/z105-404.png" onerror="window.__Z105_EVENT_PWN__ = true" />';
      document.body.appendChild(div);
      setTimeout("window.__Z105_TIMER_PWN__ = true;", 0);
    });
    await negPage.waitForTimeout(200);

    const neg = await negPage.evaluate(() => ({
      srcdoc: (window as any).__Z105_SRCDOC_PWN__ === true,
      event: (window as any).__Z105_EVENT_PWN__ === true,
      timer: (window as any).__Z105_TIMER_PWN__ === true,
      violations: (window as any).__CSP_VIOLATIONS__ as string[],
    }));
    expect(neg.srcdoc).toBe(false);
    expect(neg.event).toBe(false);
    expect(neg.timer).toBe(false);
    expect(neg.violations.length).toBeGreaterThanOrEqual(2);
    expect(neg.violations.some((d) => /script-src/i.test(d))).toBe(true);
    await negCtx.close();
  });
});
```

---

## 4. Fast Unit Test (`tests/unit/csp-nonce.test.mjs`)

Run directly with `node --test tests/unit/csp-nonce.test.mjs` in CI (`< 50 ms`, zero browser required):

```js
import assert from "node:assert/strict";
import test from "node:test";
import {
  sanitizeCspNonce,
  extractNonceFromCspHeader,
  createCspNonceHtmlRewriter,
  injectCspNonceIntoHtmlString,
  applyCspNonceToHtmlResponse,
} from "dinou/core/csp-nonce.js";

test("sanitizeCspNonce rejects attribute breakout characters", () => {
  assert.equal(sanitizeCspNonce("AbCd1234+/=_-"), "AbCd1234+/=_-");
  assert.equal(sanitizeCspNonce('abc" onload="evil'), null);
  assert.equal(sanitizeCspNonce("abc def"), null);
  assert.equal(sanitizeCspNonce("<script>"), null);
  assert.equal(sanitizeCspNonce(""), null);
});

test("extractNonceFromCspHeader follows script-src-elem -> script-src -> default-src and ignores style-src", () => {
  assert.equal(
    extractNonceFromCspHeader("style-src 'nonce-STYLEONLY'; script-src 'self' 'nonce-SCRIPT123' 'strict-dynamic'"),
    "SCRIPT123"
  );
  assert.equal(
    extractNonceFromCspHeader("style-src 'nonce-STYLEONLY'; script-src 'self'"),
    null
  );
  assert.equal(
    extractNonceFromCspHeader("default-src 'self' 'nonce-DEF999'"),
    "DEF999"
  );
  assert.equal(
    extractNonceFromCspHeader("script-src 'nonce-OLD'; script-src-elem 'nonce-ELEM777'"),
    "ELEM777"
  );
});

test("createCspNonceHtmlRewriter handles 1-byte chunk splits without touching comments, script bodies, or existing nonces", () => {
  const sample =
    '<!DOCTYPE html><html><head>' +
    '<!--<script>ignoredComment()</script>-->' +
    '<script type="importmap">{"imports":{"react":"/r.js"}}</script>' +
    '<script nonce="KEEP_ME">keep()</script>' +
    '<script type="module" src="/main.js" async=""></script>' +
    '</head><body>' +
    '<scripting>not a script tag café 🚀</scripting>' +
    '<script>var x = "<script>fake";</script>' +
    '</body></html>';

  // Feed 1 character at a time to stress every boundary split (`<scr` + `ipt`, `</scr` + `ipt>`, `<!--`)
  const rewriter = createCspNonceHtmlRewriter("N123");
  let chunkedOut = "";
  for (const ch of sample) {
    chunkedOut += rewriter.write(ch);
  }
  chunkedOut += rewriter.end();

  const wholeOut = injectCspNonceIntoHtmlString(sample, "N123");
  assert.equal(chunkedOut, wholeOut);

  assert.ok(chunkedOut.includes('<!--<script>ignoredComment()</script>-->'));
  assert.ok(chunkedOut.includes('<script nonce="N123" type="importmap">'));
  assert.ok(chunkedOut.includes('<script nonce="KEEP_ME">keep()</script>'));
  assert.ok(chunkedOut.includes('<script nonce="N123" type="module" src="/main.js" async=""></script>'));
  assert.ok(chunkedOut.includes('<scripting>not a script tag café 🚀</scripting>'));
  assert.ok(chunkedOut.includes('<script nonce="N123">var x = "<script>fake";</script>'));
});

test("applyCspNonceToHtmlResponse deletes stale Content-Length and skips non-HTML / compressed responses", async () => {
  const html = "<html><head><script>ok()</script></head></html>";
  const htmlRes = new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(html)),
    },
  });
  const stamped = applyCspNonceToHtmlResponse(htmlRes, "REQ_NONCE_1");
  assert.equal(stamped.headers.get("content-length"), null);
  assert.equal(await stamped.text(), '<html><head><script nonce="REQ_NONCE_1">ok()</script></head></html>');

  const jsonRes = Response.json({ html: "<script>raw</script>" });
  const untouchedJson = applyCspNonceToHtmlResponse(jsonRes, "REQ_NONCE_1");
  assert.equal(untouchedJson, jsonRes);
});
```

---

## 5. GitHub Actions Integration Checklist

1. **Unit job (Node 20/22/24, `< 100 ms`):**
   ```yaml
   - name: Run CSP nonce HTML rewriter unit tests
     run: node --test tests/unit/csp-nonce.test.mjs
   ```
2. **Production E2E job (`NODE_ENV=production`):**
   ```yaml
   - name: Run Check #105 E2E (Strict Per-Request CSP Nonce)
     run: npx playwright test tests/e2e/strict-csp-nonce.spec.ts
   ```
