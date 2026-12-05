import { test, expect, type APIRequestContext, type Browser, type Page } from "@playwright/test";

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

function attachStrictGuards(page: Page, { allowErrorBoundary = false } = {}) {
  const hydrationErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (
      (msg.type() === "error" || msg.type() === "warning") &&
      /hydrat|didn't match|did not match|server rendered html|418|419|422|423|425/i.test(text)
    ) {
      hydrationErrors.push(text);
    }
  });
  page.on("pageerror", (err) => {
    const msg = err?.message || String(err);
    if (/hydrat|418|419|422|423|425/i.test(msg)) {
      hydrationErrors.push(msg);
    } else if (!allowErrorBoundary) {
      pageErrors.push(msg);
    }
  });
  return {
    assertClean(label: string) {
      expect(hydrationErrors, `[${label}] hydration errors`).toEqual([]);
      expect(pageErrors, `[${label}] pageerrors`).toEqual([]);
    },
  };
}

async function waitForStateBridge(page: Page) {
  await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 20000 });
  await page.waitForFunction(() => Boolean((window as any).__E2E_STATE__), { timeout: 15000 });
}

async function mutateZ101State(browser: Browser, baseURL: string, patch: Record<string, unknown>) {
  const ctx = await browser.newContext({ baseURL });
  try {
    const p = await ctx.newPage();
    await p.goto("/z101-use-promise/hub", { waitUntil: "networkidle" });
    await waitForStateBridge(p);
    await p.evaluate((arg) => (window as any).__E2E_STATE__.mutateState(arg), patch);
  } finally {
    await ctx.close();
  }
}

test.describe.serial("Check #101: React 19 use(promise) Streaming & PPR #419 Guard (/z101-use-promise)", () => {
  test.beforeAll(async ({ request }) => {
    if (!isProd || Boolean(process.env.IS_STATIC_EXPORT)) return;
    await pollUntilReady(request);
  });

  test.beforeEach(async () => {
    test.skip(
      !isProd || Boolean(process.env.IS_STATIC_EXPORT),
      "Check #101 requires production server mode (PPR shell resumption + prod error redaction)"
    );
  });

  test.afterEach(async ({ browser, baseURL }) => {
    if (!isProd || Boolean(process.env.IS_STATIC_EXPORT)) return;
    await mutateZ101State(browser, baseURL || "http://localhost:3000", {
      z101PromiseSeq: 100,
      z101DelayMs: 20,
      z101ShouldReject: false,
      z101PprShellSeq: 100,
    });
  });

  test("1. Staggered Direct SSR streaming with React 19 use(promise) & live interactivity", async ({
    browser,
    baseURL,
  }) => {
    const origin = baseURL || "http://localhost:3000";
    await mutateZ101State(browser, origin, {
      z101PromiseSeq: 1011,
      z101DelayMs: 1500,
      z101ShouldReject: false,
    });

    const ctx = await browser.newContext({ baseURL: origin });
    try {
      const page = await ctx.newPage();
      const guards = attachStrictGuards(page);

      await page.goto("/z101-use-promise/ssr", { waitUntil: "commit" });
      await expect(page.locator("#z101-fast-value")).toHaveText("fast:1011", { timeout: 15000 });
      await expect(page.locator("#z101-slow-fb")).toBeVisible();

      await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 15000 });
      await page.click("#z101-client-btn");
      await expect(page.locator("#z101-client-count")).toHaveText("1");

      await expect(page.locator("#z101-slow-value")).toHaveText("slow:1011", { timeout: 15000 });
      await expect(page.locator("#z101-client-count")).toHaveText("1");

      guards.assertClean("z101-ssr");
    } finally {
      await ctx.close();
    }
  });

  test("2. PPR dynamic hole -> Client use(promise) hydrates with zero React #419/#418 errors", async ({
    browser,
    baseURL,
  }) => {
    const origin = baseURL || "http://localhost:3000";
    const ctx = await browser.newContext({ baseURL: origin });
    try {
      const page = await ctx.newPage();
      const guards = attachStrictGuards(page);

      await page.goto("/z101-use-promise/ppr", { waitUntil: "networkidle" });
      await waitForStateBridge(page);
      await expect(page.locator("#z101-ppr-shell-seq")).toHaveText("shell:100");

      await ctx.addCookies([
        { name: "z101_user", value: "orion", url: origin },
      ]);
      await page.evaluate(() =>
        (window as any).__E2E_STATE__.mutateState({
          z101PprShellSeq: 999,
          z101PromiseSeq: 1012,
        })
      );

      await page.reload({ waitUntil: "networkidle" });
      await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 15000 });

      await expect(page.locator("#z101-ppr-shell-seq")).toHaveText("shell:100");
      await expect(page.locator("#z101-ppr-promise-val")).toHaveText("ppr:orion:1012", {
        timeout: 15000,
      });

      await page.click("#z101-ppr-client-btn");
      await expect(page.locator("#z101-ppr-client-count")).toHaveText("1");

      guards.assertClean("z101-ppr");
    } finally {
      await ctx.close();
    }
  });

  test("3. Soft <Link> navigation /hub -> /ssr streams both promises while preserving layout state", async ({
    browser,
    baseURL,
  }) => {
    const origin = baseURL || "http://localhost:3000";
    const ctx = await browser.newContext({ baseURL: origin });
    try {
      const page = await ctx.newPage();
      const guards = attachStrictGuards(page);

      await page.goto("/z101-use-promise/hub", { waitUntil: "networkidle" });
      await waitForStateBridge(page);
      await expect(page.locator("#z101-layout-mount")).not.toHaveText("ssr", { timeout: 15000 });

      await page.click("#z101-layout-btn");
      await expect(page.locator("#z101-layout-count")).toHaveText("1");
      const layoutMount = (await page.locator("#z101-layout-mount").textContent())?.trim();

      await page.evaluate(() =>
        (window as any).__E2E_STATE__.mutateState({
          z101PromiseSeq: 1013,
          z101DelayMs: 120,
          z101ShouldReject: false,
        })
      );

      await page.click("#link-z101-ssr");
      await expect(page.locator("#z101-fast-value")).toHaveText("fast:1013", { timeout: 15000 });
      await expect(page.locator("#z101-slow-value")).toHaveText("slow:1013", { timeout: 15000 });
      await expect(page.locator("#z101-layout-mount")).toHaveText(layoutMount || "");
      await expect(page.locator("#z101-layout-count")).toHaveText("1");

      guards.assertClean("z101-soft-nav");
    } finally {
      await ctx.close();
    }
  });

  test("4. Rejected server promise isolation, production redaction & clean recovery", async ({
    browser,
    request,
    baseURL,
  }) => {
    const origin = baseURL || "http://localhost:3000";
    await mutateZ101State(browser, origin, {
      z101PromiseSeq: 1014,
      z101DelayMs: 60,
      z101ShouldReject: true,
    });

    // Raw HTML MUST redact the internal error message in production
    const rawRes = await request.get("/z101-use-promise/ssr");
    const rawHtml = await rawRes.text();
    expect(rawHtml).not.toContain("Z101_SECRET_PROMISE_STACK_CANARY");

    // Client ErrorBoundary isolates the rejected slow promise while fast promise renders cleanly
    const errCtx = await browser.newContext({ baseURL: origin });
    try {
      const page = await errCtx.newPage();
      const guards = attachStrictGuards(page, { allowErrorBoundary: true });

      await page.goto("/z101-use-promise/ssr", { waitUntil: "networkidle" });
      await expect(page.locator("#z101-fast-value")).toHaveText("fast:1014", { timeout: 15000 });
      await expect(page.locator("#z101-slow-container")).toContainText(/Isolated Hole Error|Error/i, {
        timeout: 15000,
      });
      const slowContainerText = (await page.locator("#z101-slow-container").textContent()) || "";
      expect(slowContainerText).not.toContain("Z101_SECRET_PROMISE_STACK_CANARY");

      guards.assertClean("z101-rejected-hydration");
    } finally {
      await errCtx.close();
    }

    // Recovery after clearing rejection
    await mutateZ101State(browser, origin, {
      z101PromiseSeq: 1015,
      z101DelayMs: 20,
      z101ShouldReject: false,
    });

    const cleanCtx = await browser.newContext({ baseURL: origin });
    try {
      const page = await cleanCtx.newPage();
      const guards = attachStrictGuards(page);

      await page.goto("/z101-use-promise/ssr", { waitUntil: "networkidle" });
      await expect(page.locator("#z101-fast-value")).toHaveText("fast:1015", { timeout: 15000 });
      await expect(page.locator("#z101-slow-value")).toHaveText("slow:1015", { timeout: 15000 });

      guards.assertClean("z101-recovery");
    } finally {
      await cleanCtx.close();
    }
  });
});
