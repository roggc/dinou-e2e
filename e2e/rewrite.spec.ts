import {
  test,
  expect,
  type APIRequestContext,
  type Page,
} from "@playwright/test";

const isCloudflare =
  (process.env.TEST_CMD || "").includes("cloudflare") ||
  (process.env.TEST_CMD || "").includes("wrangler");
const isDeno = (process.env.TEST_CMD || "").includes("deno");
const isProd =
  (process.env.TEST_CMD || "npm run build:esbuild && npm run start:esbuild").includes(
    "start"
  ) ||
  isCloudflare ||
  isDeno;

async function pollUntilReady(request: APIRequestContext, maxRetries = 600) {
  const port = process.env.PORT || 3000;
  for (let i = 0; i < maxRetries; i++) {
    try {
      const response = await request.get(
        `http://localhost:${port}/__DINOU_STATUS_PLAYWRIGHT__`
      );
      const json = await response.json();
      if (json.isReady === true) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("Timeout waiting for server /__DINOU_STATUS_PLAYWRIGHT__ ready");
}

function attachStrictGuards(page: Page) {
  const hydrationErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (msg) => {
    const text = msg.text();
    if (
      (msg.type() === "error" || msg.type() === "warning") &&
      /hydrat|didn't match|did not match|server rendered html|#418|#419|#422|#423|#425/i.test(
        text
      )
    ) {
      hydrationErrors.push(text);
    }
  });
  page.on("pageerror", (err) => {
    const msg = err?.message || String(err);
    if (/hydrat|#418|#419|#422|#423|#425/i.test(msg)) {
      hydrationErrors.push(msg);
    } else {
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

test.describe.serial(
  "Dinou Native Request URL Rewrite Matrix Suite (/t-rewrite)",
  () => {
    test.beforeAll(async ({ request }) => {
      if (Boolean(process.env.IS_STATIC_EXPORT)) return;
      await pollUntilReady(request);
    });

    test.beforeEach(async () => {
      test.skip(
        Boolean(process.env.IS_STATIC_EXPORT),
        "Requires live server runtime (onRequest context.rewrite)"
      );
    });

    test("1. Cookie A/B rewrite + router.refresh() atomic layout swap + usePathname() zero-#418 + <Link prefetch> volatility + rewritten no_layout", async ({
      page,
      context,
    }) => {
      const guards = attachStrictGuards(page);

      await context.addCookies([
        { name: "t_rw_ab", value: "alpha", path: "/", domain: "localhost" },
      ]);

      await page.goto("/t-rewrite/shop");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });

      await expect(page.getByTestId("trw-layout-alpha")).toBeVisible();
      await expect(page.getByTestId("trw-page-alpha")).toBeVisible();
      await expect(page.getByTestId("trw-hole-alpha")).toHaveText(
        "ALPHA_HOLE:pub=/t-rewrite/shop|int=/t-rewrite/internal/alpha"
      );
      await expect(page.getByTestId("trw-pathname-alpha")).toHaveText(
        "/t-rewrite/shop"
      );
      expect(new URL(page.url()).pathname).toBe("/t-rewrite/shop");

      // Flip cookie alpha -> beta and call router.refresh() -> atomic layout swap while URL stays /t-rewrite/shop
      await context.addCookies([
        { name: "t_rw_ab", value: "beta", path: "/", domain: "localhost" },
      ]);
      await page.getByTestId("trw-btn-refresh").click();
      await expect(page.getByTestId("trw-layout-beta")).toBeVisible({
        timeout: 20000,
      });
      await expect(page.getByTestId("trw-page-beta")).toBeVisible();
      await expect(page.getByTestId("trw-hole-beta")).toHaveText(
        "BETA_HOLE:pub=/t-rewrite/shop|int=/t-rewrite/internal/beta"
      );
      expect(new URL(page.url()).pathname).toBe("/t-rewrite/shop");

      // <Link prefetch> volatility: hover while alpha, flip to beta, click -> renders fresh beta
      await context.addCookies([
        { name: "t_rw_ab", value: "alpha", path: "/", domain: "localhost" },
      ]);
      await page.goto("/t-rewrite");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      const prefetchResp = page
        .waitForResponse(
          (r) =>
            r.url().includes("/____rsc_page____/t-rewrite/shop") &&
            r.status() === 200,
          { timeout: 10000 }
        )
        .catch(() => null);
      await page.getByTestId("trw-link-shop-prefetch").hover();
      await prefetchResp;

      await context.addCookies([
        { name: "t_rw_ab", value: "beta", path: "/", domain: "localhost" },
      ]);
      await page.getByTestId("trw-link-shop-prefetch").click();
      await expect(page.getByTestId("trw-layout-beta")).toBeVisible({
        timeout: 20000,
      });
      expect(new URL(page.url()).pathname).toBe("/t-rewrite/shop");

      // Rewritten no_layout target: soft <Link> (with deterministic 150ms delay on
      // /____rsc_page*____/t-rewrite/landing so hover prefetch stays in-flight when
      // click promotes it to the active navigation) + direct SSR
      let delayedLandingOnce = false;
      const landingRouteHandler = async (route: any) => {
        if (!delayedLandingOnce) {
          delayedLandingOnce = true;
          await new Promise((r) => setTimeout(r, 150));
        }
        await route.continue();
      };
      await page.route(
        "**/____rsc_page*____/t-rewrite/landing*",
        landingRouteHandler
      );
      try {
        await page.getByTestId("trw-link-landing").click();
        await expect(page.getByTestId("trw-bare-landing")).toHaveText(
          "TRW_BARE_NO_LAYOUT_OK",
          { timeout: 20000 }
        );
        await expect(page.getByTestId("trw-root-layout")).toHaveCount(0);
        expect(new URL(page.url()).pathname).toBe("/t-rewrite/landing");
      } finally {
        await page.unroute(
          "**/____rsc_page*____/t-rewrite/landing*",
          landingRouteHandler
        );
      }

      await page.goto("/t-rewrite/landing");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("trw-bare-landing")).toBeVisible();
      const layoutKeyGlobal = await page.evaluate(
        () => (window as any).__DINOU_REWRITTEN_LAYOUT_KEY__
      );
      expect(layoutKeyGlobal).toBeNull();

      guards.assertClean("rewrite-ab-and-no-layout");
    });

    test("2. Query policies (merge/replace/preserve), status override (410), chaining vs sentinel, Vary: Host & 403 anti-forging", async ({
      request,
    }) => {
      const parseQ = (html: string) => {
        const m = html.match(
          /<pre[^>]*data-testid="trw-qtarget-json"[^>]*>([\s\S]*?)<\/pre>/
        );
        expect(m).toBeTruthy();
        return JSON.parse(m![1].replace(/&quot;/g, '"'));
      };

      const mergeRes = await request.get(
        "/t-rewrite/q-merge?sort=asc&page=2"
      );
      expect(mergeRes.status()).toBe(200);
      expect((mergeRes.headers()["vary"] || "").toLowerCase()).toContain("host");
      const mergeJson = parseQ(await mergeRes.text());
      expect(mergeJson.query).toEqual({ sort: "desc", page: "2", source: "rw" });
      expect(mergeJson.publicPath).toBe("/t-rewrite/q-merge");
      expect(mergeJson.path).toBe("/t-rewrite/qtarget");
      expect(mergeJson.rewritten).toBe(true);

      const replaceJson = parseQ(
        await (
          await request.get("/t-rewrite/q-replace?sort=asc&page=2")
        ).text()
      );
      expect(replaceJson.query).toEqual({ source: "rw", sort: "desc" });

      const preserveJson = parseQ(
        await (
          await request.get("/t-rewrite/q-preserve?sort=asc&page=2")
        ).text()
      );
      expect(preserveJson.query).toEqual({ sort: "asc", page: "2" });

      // Status override (410 on document, 200 on RSC page)
      const goneRes = await request.get("/t-rewrite/gone");
      expect(goneRes.status()).toBe(410);
      expect(await goneRes.text()).toContain("TRW_STATUS_BODY");

      const goneRsc = await request.get("/____rsc_page____/t-rewrite/gone");
      expect(goneRsc.status()).toBe(200);
      expect(goneRsc.headers()["x-dinou-rewritten"]).toBe("1");

      // Chained rewrite without return runs downstream RBAC guard (302 -> 200 when authed)
      const unauthGuard = await request.get("/t-rewrite/chained-guard", {
        maxRedirects: 0,
      });
      expect(unauthGuard.status()).toBe(302);
      expect(unauthGuard.headers()["location"]).toBe("/t-rewrite/login");

      const authGuard = await request.get("/t-rewrite/chained-guard", {
        headers: { Cookie: "t_rw_auth=ok" },
      });
      expect(authGuard.status()).toBe(200);
      expect(authGuard.headers()["x-t-rewrite-downstream"]).toBe("1");
      expect(await authGuard.text()).toContain("TRW_PROTECTED_SECRET");

      // Sentinel return context.rewrite(...) skips downstream plugin
      const sentinelRes = await request.get("/t-rewrite/sentinel");
      expect(sentinelRes.status()).toBe(200);
      expect(sentinelRes.headers()["x-t-rewrite-downstream"]).toBeUndefined();
      expect(await sentinelRes.text()).toContain("TRW_SENTINEL_OK");

      // Anti-forging X-Dinou-Target-Path -> 403 Forbidden
      const forged = await request.get(
        "/____rsc_layout____/t-rewrite/internal/alpha",
        {
          headers: { "x-dinou-target-path": "/t-rewrite/login" },
        }
      );
      expect(forged.status()).toBe(403);
    });

    test("3. Granular <DinouCacheSlot> refresh + Server Function relative revalidatePath('./') vs relative redirect('./gracias') on rewritten /t-rewrite/shop", async ({
      page,
      context,
    }) => {
      const guards = attachStrictGuards(page);

      await context.addCookies([
        { name: "t_rw_ab", value: "alpha", path: "/", domain: "localhost" },
      ]);

      await page.goto("/t-rewrite/shop", { waitUntil: "networkidle" });
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("trw-page-alpha")).toBeVisible();
      await expect(page.getByTestId("trw-hole-alpha")).toBeVisible({
        timeout: 20000,
      });

      const slotBefore = Number(
        ((await page.getByTestId("trw-alpha-slot").textContent()) || "").replace(
          /^SLOT:/,
          ""
        )
      );
      const shellBefore = Number(
        ((await page.getByTestId("trw-alpha-shell").textContent()) || "").replace(
          /^SHELL:/,
          ""
        )
      );

      // Granular refreshSlot("trw-alpha-slot", { fresh: true }) resolves rewritten /t-rewrite/internal/alpha
      await page.getByTestId("trw-btn-slot").click();
      await expect(page.getByTestId("trw-status")).toHaveText("slot-done", {
        timeout: 20000,
      });
      // Retry refreshSlot() without re-bumping state if WebKit selective <Suspense>
      // hydration hadn't registered DinouCacheSlotBoundary's listener on the first tick.
      const expectedSlotText = `SLOT:${slotBefore + 1}`;
      await expect(async () => {
        const curText = (
          (await page.getByTestId("trw-alpha-slot").textContent()) || ""
        ).trim();
        if (curText !== expectedSlotText) {
          await page.evaluate(() =>
            (window as any).__DINOU_REFRESH_SLOT__?.("trw-alpha-slot", {
              fresh: true,
            })
          );
        }
        await expect(page.getByTestId("trw-alpha-slot")).toHaveText(
          expectedSlotText,
          { timeout: 2000 }
        );
      }).toPass({ intervals: [250, 500], timeout: 15000 });

      // Server Function relative revalidatePath("./") revalidates /t-rewrite/internal/alpha & evicts /t-rewrite/shop cache
      await page.getByTestId("trw-btn-reval").click();
      await expect(page.getByTestId("trw-alpha-shell")).toHaveText(
        `SHELL:${shellBefore + 1}`,
        {
          timeout: 20000,
        }
      );

      // Server Function relative redirect("./gracias") navigates to /t-rewrite/shop/gracias (NEVER /t-rewrite/internal/alpha/gracias!)
      await page.getByTestId("trw-btn-redirect").click();
      await expect(page.getByTestId("trw-gracias")).toHaveText(
        "TRW_GRACIAS_OK",
        { timeout: 20000 }
      );
      expect(new URL(page.url()).pathname).toBe("/t-rewrite/shop/gracias");

      guards.assertClean("rewrite-slot-and-sf");
    });
  }
);
