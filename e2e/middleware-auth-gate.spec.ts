import { test, expect, type APIRequestContext, type Browser, type Page } from "@playwright/test";

const SECRET_CANARY = "Z103_PROTECTED_SECRET_CANARY_7741";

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

function attachStrictGuards(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (msg.type() === "error") {
      consoleErrors.push(text);
    } else if (
      msg.type() === "warning" &&
      /hydrat|didn't match|did not match|server rendered html|418|419|422|423|425/i.test(text)
    ) {
      consoleErrors.push(text);
    }
  });
  page.on("pageerror", (err) => {
    pageErrors.push(err?.message || String(err));
  });
  return {
    assertClean(label: string) {
      expect(consoleErrors, `[${label}] console errors`).toEqual([]);
      expect(pageErrors, `[${label}] pageerrors`).toEqual([]);
    },
  };
}

async function waitForStateBridge(page: Page) {
  await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 20000 });
  await page.waitForFunction(() => Boolean((window as any).__E2E_STATE__), { timeout: 15000 });
}

async function resetZ103State(browser: Browser, baseURL: string) {
  const ctx = await browser.newContext({ baseURL });
  try {
    const p = await ctx.newPage();
    await p.goto("/z103-mw-gate/public", { waitUntil: "networkidle" });
    await waitForStateBridge(p);
    await p.evaluate(() =>
      (window as any).__E2E_STATE__.mutateState({ z103ProtectedCount: 0 })
    );
  } finally {
    await ctx.close();
  }
}

test.describe.serial("Check #103: onRequest Plugin Auth Gate (/z103-mw-gate)", () => {
  test.beforeAll(async ({ request }) => {
    if (!isProd || Boolean(process.env.IS_STATIC_EXPORT)) return;
    await pollUntilReady(request);
  });

  test.beforeEach(async () => {
    test.skip(
      !isProd || Boolean(process.env.IS_STATIC_EXPORT),
      "Check #103 requires production server mode for onRequest middleware auth gate"
    );
  });

  test.afterEach(async ({ browser, baseURL }) => {
    if (!isProd || Boolean(process.env.IS_STATIC_EXPORT)) return;
    await resetZ103State(browser, baseURL || "http://localhost:3000");
  });

  test("1. Direct SSR 302 redirect + Set-Cookie & hard-deny 401 (unauthenticated vs. authenticated)", async ({
    baseURL,
  }) => {
    const origin = baseURL || "http://localhost:3000";

    // Unauthenticated /protected -> 302 with Location, Set-Cookie, zero secret leak
    const unauthProtected = await fetch(`${origin}/z103-mw-gate/protected`, {
      redirect: "manual",
    });
    const unauthProtectedBody = await unauthProtected.text();
    expect(unauthProtected.status).toBe(302);
    expect(unauthProtected.headers.get("location") || "").toContain(
      "/z103-mw-gate/login?from=protected"
    );
    expect(unauthProtected.headers.get("set-cookie") || "").toContain("z103_gate_reason=unauth");
    expect(unauthProtectedBody).not.toContain(SECRET_CANARY);

    // Unauthenticated /api-denied -> 401
    const unauthApi = await fetch(`${origin}/z103-mw-gate/api-denied`);
    const unauthApiBody = await unauthApi.text();
    expect(unauthApi.status).toBe(401);
    expect(unauthApiBody).toContain("Z103_ACCESS_DENIED");

    // Authenticated /protected -> 200 OK with secret canary
    const authProtected = await fetch(`${origin}/z103-mw-gate/protected`, {
      headers: { cookie: "z103_auth=valid-session-103" },
      redirect: "manual",
    });
    const authProtectedBody = await authProtected.text();
    expect(authProtected.status).toBe(200);
    expect(authProtectedBody).toContain(SECRET_CANARY);

    // Authenticated /api-denied -> 200 OK JSON with secret
    const authApi = await fetch(`${origin}/z103-mw-gate/api-denied`, {
      headers: { cookie: "z103_auth=valid-session-103" },
    });
    expect(authApi.status).toBe(200);
    const authApiJson = await authApi.json();
    expect(authApiJson).toEqual({ ok: true, secret: "Z103_API_SECRET_OK" });
  });

  test("2. Soft <Link> navigation auth gate redirects with zero RSC secret leak and forwards Set-Cookie", async ({
    browser,
    baseURL,
  }) => {
    const origin = baseURL || "http://localhost:3000";
    const ctx = await browser.newContext({ baseURL: origin });
    try {
      const page = await ctx.newPage();
      const guards = attachStrictGuards(page);
      const leakedUrls: string[] = [];
      const pendingChecks: Promise<void>[] = [];

      page.on("response", (res) => {
        const url = res.url();
        if (/\.(js|mjs|css|png|jpg|svg|ico|woff2?)(?:$|\?)/i.test(url)) return;
        const p = res
          .text()
          .then((body) => {
            if (body.includes(SECRET_CANARY)) leakedUrls.push(url);
          })
          .catch(() => {});
        pendingChecks.push(p);
      });

      await page.goto("/z103-mw-gate/public", { waitUntil: "networkidle" });
      await waitForStateBridge(page);

      await page.click("#link-z103-protected");
      await expect(page).toHaveURL(/\/z103-mw-gate\/login/, { timeout: 15000 });
      await expect(page.locator("#z103-login-view")).toBeVisible();
      await expect(page.locator("#z103-login-from")).toHaveText("protected");

      await Promise.all(pendingChecks);
      expect(leakedUrls, "Unauthenticated soft navigation MUST NOT leak protected secret").toEqual(
        []
      );

      const cookies = await page.evaluate(() => document.cookie);
      expect(cookies).toContain("z103_gate_reason=unauth");

      guards.assertClean("z103-soft-link-gate");
    } finally {
      await ctx.close();
    }
  });

  test("3. <Link prefetch> before login does NOT poison redirect cache after signing in", async ({
    browser,
    baseURL,
  }) => {
    const origin = baseURL || "http://localhost:3000";
    const ctx = await browser.newContext({ baseURL: origin });
    try {
      const page = await ctx.newPage();
      const guards = attachStrictGuards(page);
      let allowSecretNow = false;
      const preLoginLeaks: string[] = [];
      const pendingChecks: Promise<void>[] = [];

      page.on("response", (res) => {
        const url = res.url();
        if (/\.(js|mjs|css|png|jpg|svg|ico|woff2?)(?:$|\?)/i.test(url)) return;
        const allowedAtResponse = allowSecretNow;
        const p = res
          .text()
          .then((body) => {
            if (!allowedAtResponse && body.includes(SECRET_CANARY)) {
              preLoginLeaks.push(url);
            }
          })
          .catch(() => {});
        pendingChecks.push(p);
      });

      await page.goto("/z103-mw-gate/public", { waitUntil: "networkidle" });
      await waitForStateBridge(page);

      // Hover prefetch link while unauthenticated
      await page.hover("#link-z103-protected-prefetch");
      await page.waitForTimeout(400);
      await Promise.all(pendingChecks);
      expect(preLoginLeaks, "Unauthenticated prefetch MUST NOT leak protected secret").toEqual([]);

      // Sign in via Server Action on /login, then return to /public
      await page.click("#link-z103-login");
      await expect(page.locator("#z103-login-view")).toBeVisible({ timeout: 15000 });
      await page.click("#btn-z103-login");
      await expect(page.locator("#z103-login-status")).toHaveText("signed-in", { timeout: 15000 });

      await page.click("#link-z103-back-public");
      await expect(page.locator("#z103-public-view")).toBeVisible({ timeout: 15000 });

      // Click the previously-hovered prefetch link: MUST enter /protected cleanly (not stuck on cached redirect!)
      allowSecretNow = true;
      await page.click("#link-z103-protected-prefetch");
      await expect(page).toHaveURL(/\/z103-mw-gate\/protected/, { timeout: 15000 });
      await expect(page.locator("#z103-protected-view")).toBeVisible();
      await expect(page.locator("#z103-protected-secret")).toHaveText(SECRET_CANARY);

      guards.assertClean("z103-prefetch-login");
    } finally {
      await ctx.close();
    }
  });

  test("4. Authenticated Server Action succeeds & unauthenticated replay of captured POST is blocked", async ({
    browser,
    baseURL,
  }) => {
    const origin = baseURL || "http://localhost:3000";
    const ctx = await browser.newContext({ baseURL: origin });
    try {
      const page = await ctx.newPage();
      const guards = attachStrictGuards(page);

      await page.goto("/z103-mw-gate/login", { waitUntil: "networkidle" });
      await waitForStateBridge(page);
      await page.click("#btn-z103-login");
      await expect(page.locator("#z103-login-status")).toHaveText("signed-in", { timeout: 15000 });

      await page.goto("/z103-mw-gate/protected", { waitUntil: "networkidle" });
      await waitForStateBridge(page);
      await expect(page.locator("#z103-protected-secret")).toHaveText(SECRET_CANARY);

      const [capturedReq] = await Promise.all([
        page.waitForRequest(
          (req) => req.method() === "POST" && req.url().includes("/____server_function____")
        ),
        page.click("#btn-z103-protected-mutate"),
      ]);
      const captured = {
        url: capturedReq.url(),
        headers: await capturedReq.allHeaders(),
        postData: capturedReq.postData() || "",
      };

      await expect(page.locator("#z103-protected-live-count")).toHaveText("1", { timeout: 15000 });

      const stateAfterAuth = await page.evaluate(() => (window as any).__E2E_STATE__.getState());
      expect(stateAfterAuth.z103ProtectedCount).toBe(1);

      // Strip cookie and transport headers, then replay the exact captured Server Action POST
      const replayHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(captured.headers)) {
        const lower = k.toLowerCase();
        if (
          lower.startsWith(":") ||
          lower === "cookie" ||
          lower === "content-length" ||
          lower === "host" ||
          lower === "connection" ||
          lower === "accept-encoding"
        ) {
          continue;
        }
        replayHeaders[k] = v;
      }

      const replayRes = await fetch(captured.url, {
        method: "POST",
        headers: replayHeaders,
        body: captured.postData,
        redirect: "manual",
      });
      await replayRes.text();
      expect([401, 403, 302, 307]).toContain(replayRes.status);

      const stateAfterReplay = await page.evaluate(() => (window as any).__E2E_STATE__.getState());
      expect(
        stateAfterReplay.z103ProtectedCount,
        "Unauthenticated Server Action replay MUST NOT mutate protected server state"
      ).toBe(1);

      guards.assertClean("z103-server-action-replay");
    } finally {
      await ctx.close();
    }
  });
});
