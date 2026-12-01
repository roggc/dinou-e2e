import { expect, test, type APIRequestContext } from "@playwright/test";

const isCloudflare =
  (process.env.TEST_CMD || "").includes("cloudflare") ||
  (process.env.TEST_CMD || "").includes("wrangler");
const isDeno = (process.env.TEST_CMD || "").includes("deno");
const isProd =
  (process.env.TEST_CMD || "npm run build:esbuild && npm run start:esbuild").includes("start") ||
  isCloudflare ||
  isDeno;

async function pollUntilReady(request: APIRequestContext, maxRetries = 600) {
  const port = process.env.PORT || 3000;
  for (let i = 0; i < maxRetries; i++) {
    try {
      const response = await request.get(`http://localhost:${port}/__DINOU_STATUS_PLAYWRIGHT__`);
      const json = await response.json();
      if (json.isReady === true) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("Timeout waiting for server /__DINOU_STATUS_PLAYWRIGHT__ ready");
}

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

test.describe.serial("Check #105 — Strict Per-Request CSP Nonce Over Cached PPR & Streaming SSR (/e2e-105/csp-nonce)", () => {
  test.beforeAll(async ({ request }) => {
    if (!isProd || Boolean(process.env.IS_STATIC_EXPORT)) return;
    await pollUntilReady(request);
  });

  test.beforeEach(async () => {
    test.skip(
      !isProd || Boolean(process.env.IS_STATIC_EXPORT),
      "Check #105 requires production server mode (cached PPR shell + per-request CSP nonce stamping)"
    );
  });

  test("unique nonces across cached PPR & SSR, 100% <script> coverage, 0 CSP violations & negative XSS block", async ({
    browser,
    baseURL,
  }) => {
    const base = baseURL || "http://localhost:3000";

    const resetStateViaPage = async () => {
      const rCtx = await browser.newContext({ baseURL: base });
      try {
        const rPage = await rCtx.newPage();
        await rPage.goto("/e2e-105/csp-nonce", { waitUntil: "networkidle" });
        await rPage.waitForSelector('body[data-hydrated="true"]', {
          state: "attached",
          timeout: 20000,
        });
        await rPage.waitForFunction(() => Boolean((window as any).__E2E_105__), { timeout: 15000 });
        await rPage.evaluate(() => (window as any).__E2E_105__.reset());
      } finally {
        await rCtx.close();
      }
    };

    try {
      // Warm PPR shell once, reset state, then poison shellSeq=999 & bump holeSeq=201
      const setupCtx = await browser.newContext({ baseURL: base });
      try {
        const setupPage = await setupCtx.newPage();
        await setupPage.goto("/e2e-105/csp-nonce", { waitUntil: "networkidle" });
        await setupPage.waitForSelector('body[data-hydrated="true"]', {
          state: "attached",
          timeout: 20000,
        });
        await setupPage.waitForFunction(() => Boolean((window as any).__E2E_105__), {
          timeout: 15000,
        });
        await setupPage.evaluate(async () => {
          await (window as any).__E2E_105__.reset();
          await (window as any).__E2E_105__.mutate({ shellSeq: 999, holeSeq: 201 });
        });
      } finally {
        await setupCtx.close();
      }

      // 1. Two consecutive HTTP requests to cached PPR route -> nonce1 !== nonce2 & 100% <script> coverage
      const r1 = await fetch(`${base}/e2e-105/csp-nonce`, {
        headers: { Cookie: "z105_user=alice" },
      });
      const r2 = await fetch(`${base}/e2e-105/csp-nonce`, {
        headers: { Cookie: "z105_user=alice" },
      });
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
      expect(s1.status).toBe(200);
      expect(s2.status).toBe(200);
      const sn1 = extractScriptSrcNonce(s1.headers.get("content-security-policy") || "")!;
      const sn2 = extractScriptSrcNonce(s2.headers.get("content-security-policy") || "")!;
      expect(sn1).toBeTruthy();
      expect(sn2).toBeTruthy();
      expect(sn1).not.toBe(sn2);
      expectAllScriptsNonced(await s1.text(), sn1);
      expectAllScriptsNonced(await s2.text(), sn2);

      // 3. Real browser positive flow: 0 CSP violations, hydration, clicks, Server Action & soft-nav
      const ctx = await browser.newContext({ baseURL: base });
      try {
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

        await page.goto("/e2e-105/csp-nonce", { waitUntil: "networkidle" });
        await page.waitForSelector('body[data-hydrated="true"]', {
          state: "attached",
          timeout: 20000,
        });
        await expect(page.locator("#z105-shell-seq")).toHaveText("100");
        await expect(page.locator("#z105-hole-value")).toHaveText("bob:201", { timeout: 15000 });
        await expect(page.locator("#z105-server-nonce-present")).toHaveText("yes");

        await page.click("#btn-z105-client");
        await page.click("#btn-z105-client");
        await expect(page.locator("#z105-client-count")).toHaveText("2");

        await page.click("#btn-z105-action");
        await expect(page.locator("#z105-action-count")).toHaveText("1", { timeout: 15000 });
        await expect(page.locator("#z105-action-tag")).toHaveText("csp-ok:1");

        await page.click("#link-z105-to-b");
        await expect(page.locator("#z105-page-b-marker")).toBeVisible({ timeout: 15000 });
        await page.click("#btn-z105-b-count");
        await expect(page.locator("#z105-b-count")).toHaveText("1");

        await page.goto("/e2e-105/csp-nonce/ssr", { waitUntil: "networkidle" });
        await page.waitForSelector('body[data-hydrated="true"]', {
          state: "attached",
          timeout: 20000,
        });
        await expect(page.locator("#z105-ssr-hole-seq")).toHaveText("201", { timeout: 15000 });
        await expect(page.locator("#z105-ssr-nonce-present")).toHaveText("yes");
        await page.click("#btn-z105-ssr-click");
        await expect(page.locator("#z105-ssr-clicks")).toHaveText("1");

        expect(await page.evaluate(() => (window as any).__CSP_VIOLATIONS__)).toEqual([]);
        expect(pageErrors).toEqual([]);
      } finally {
        await ctx.close();
      }

      // 4. Negative sanity check: un-nonced parser-inserted <script>, inline onerror & setTimeout(string) blocked
      const negCtx = await browser.newContext({ baseURL: base });
      try {
        const negPage = await negCtx.newPage();
        await negPage.addInitScript(() => {
          (window as any).__CSP_VIOLATIONS__ = [];
          document.addEventListener("securitypolicyviolation", (e) => {
            (window as any).__CSP_VIOLATIONS__.push(e.effectiveDirective || e.violatedDirective);
          });
        });
        await negPage.goto("/e2e-105/csp-nonce", { waitUntil: "networkidle" });
        await negPage.waitForSelector('body[data-hydrated="true"]', {
          state: "attached",
          timeout: 20000,
        });
        expect(await negPage.evaluate(() => (window as any).__CSP_VIOLATIONS__)).toEqual([]);

        await negPage.evaluate(() => {
          const iframe = document.createElement("iframe");
          iframe.setAttribute(
            "srcdoc",
            "<script>window.parent.__Z105_SRCDOC_PWN__ = true;</script>"
          );
          document.body.appendChild(iframe);
          const div = document.createElement("div");
          div.innerHTML =
            '<img src="/z105-404.png" onerror="window.__Z105_EVENT_PWN__ = true" />';
          document.body.appendChild(div);
          try {
            setTimeout("window.__Z105_TIMER_PWN__ = true;", 0);
          } catch {}
        });

        await expect
          .poll(
            async () =>
              (await negPage.evaluate(() => (window as any).__CSP_VIOLATIONS__.length)) as number,
            { timeout: 5000 }
          )
          .toBeGreaterThanOrEqual(2);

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
      } finally {
        await negCtx.close();
      }
    } finally {
      await resetStateViaPage();
    }
  });
});
