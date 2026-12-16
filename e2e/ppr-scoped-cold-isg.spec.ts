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

function splitWire(html: string): { shell: string; stream: string } {
  const idx = html.indexOf('<template id="ppr-content-');
  if (idx === -1) return { shell: html, stream: "" };
  return { shell: html.slice(0, idx), stream: html.slice(idx) };
}

function extractTemplates(streamHtml: string): Map<string, string> {
  const map = new Map<string, string>();
  const re =
    /<template id="ppr-content-(ppr-hole-[a-zA-Z0-9_-]+)">([\s\S]*?)<\/template>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(streamHtml)) !== null) {
    map.set(m[1], m[2].replace(/<!--\s*-->/g, ""));
  }
  return map;
}

function extractShellHoles(shellHtml: string): string[] {
  return [
    ...shellHtml.matchAll(/data-ppr-hole="(ppr-hole-[a-zA-Z0-9_-]+)"/g),
  ].map((m) => m[1]);
}

test.describe.serial(
  "PPR Segment-Scoped Holes (post-{children} @slot & revalidateLayout) + Cold ISG Layout Over Dynamic Page (/t-ppr-scoped-cold-isg)",
  () => {
    test.beforeAll(async ({ request }) => {
      if (Boolean(process.env.IS_STATIC_EXPORT)) return;
      await pollUntilReady(request);
    });

    test.beforeEach(async () => {
      test.skip(
        Boolean(process.env.IS_STATIC_EXPORT),
        "Requires live server runtime (PPR resume & on-demand ISG)"
      );
    });

    test("1. Nested PPR Layout with post-{children} @alerts (cookies + <DinouCacheSlot>) + 5 KPIs + post-{children} Root Footer aligns 1-to-1 with zero hydration errors", async ({
      page,
      context,
      request,
    }) => {
      const guards = attachStrictGuards(page);

      if (isProd) {
        // Raw wire verification across Cloudflare, Deno, Bun, and Node AOT
        const rawRes = await request.get(
          "/t-ppr-scoped-cold-isg/ops/retrolab-bcn?k=wire1",
          {
            headers: {
              Cookie: "psci_user=WireCarlos; psci_alert_tier=critical",
            },
          }
        );
        expect(rawRes.status()).toBe(200);
        const rawHtml = await rawRes.text();
        const { shell, stream } = splitWire(rawHtml);

        const shellHoles = extractShellHoles(shell);
        const templates = extractTemplates(stream);
        expect([...shellHoles].sort()).toEqual([...templates.keys()].sort());

        const expectedHoles = [
          "ppr-hole-l-t-ppr-scoped-cold-isg-1",
          "ppr-hole-l-t-ppr-scoped-cold-isg-2",
          "ppr-hole-l-t-ppr-scoped-cold-isg_ops_retrolab-bcn-1",
          "ppr-hole-p-2",
          "ppr-hole-p-3",
          "ppr-hole-p-4",
          "ppr-hole-p-5",
        ];
        expect([...templates.keys()].sort()).toEqual([...expectedHoles].sort());

        // KPI #1 (noDynamic) is baked in static shell, NOT postponed
        expect(shell).toContain("KPI_1_CATALOG:retrolab-bcn");
        expect(templates.get("ppr-hole-l-t-ppr-scoped-cold-isg-1")).toContain(
          "ROOT_HDR:WireCarlos"
        );
        expect(templates.get("ppr-hole-l-t-ppr-scoped-cold-isg-2")).toContain(
          "ROOT_FTR:WireCarlos"
        );
        expect(templates.get("ppr-hole-p-2")).toContain(
          "KPI_2_SALES:retrolab-bcn:wire1"
        );
        expect(templates.get("ppr-hole-p-5")).toContain(
          "KPI_5_DISPUTES:retrolab-bcn:wire1"
        );
        expect(templates.get("ppr-hole-p-5")).not.toContain("ALERTS_LIVE");
        expect(
          templates.get("ppr-hole-l-t-ppr-scoped-cold-isg_ops_retrolab-bcn-1")
        ).toContain("ALERTS_LIVE:retrolab-bcn:critical");

        // Soft-nav RSC endpoints splice all holes cleanly
        const rscLayoutRes = await request.get(
          "/____rsc_layout____/t-ppr-scoped-cold-isg/ops/retrolab-bcn",
          {
            headers: {
              Cookie: "psci_user=SoftCarlos; psci_alert_tier=high",
            },
          }
        );
        expect(rscLayoutRes.status()).toBe(200);
        const rscLayoutText = await rscLayoutRes.text();
        expect(rscLayoutText).not.toContain("data-ppr-hole");
        expect(rscLayoutText).toContain("ALERTS_LIVE:retrolab-bcn:high");
        expect(rscLayoutText).toContain("ROOT_HDR:SoftCarlos");
        expect(rscLayoutText).toContain("ROOT_FTR:SoftCarlos");

        const rscPageRes = await request.get(
          "/____rsc_page____/t-ppr-scoped-cold-isg/ops/retrolab-bcn?k=softk"
        );
        expect(rscPageRes.status()).toBe(200);
        const rscPageText = await rscPageRes.text();
        expect(rscPageText).not.toContain("data-ppr-hole");
        expect(rscPageText).toContain("KPI_2_SALES:retrolab-bcn:softk");
        expect(rscPageText).toContain("KPI_5_DISPUTES:retrolab-bcn:softk");
      }

      // Real browser DOM alignment, interactivity & zero-#418 reload check
      await context.addCookies([
        { name: "psci_user", value: "Carlos", path: "/", domain: "localhost" },
        {
          name: "psci_alert_tier",
          value: "critical",
          path: "/",
          domain: "localhost",
        },
      ]);

      await page.goto("/t-ppr-scoped-cold-isg/ops/retrolab-bcn?k=browser1");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });

      await expect(page.locator("#psci-root-hdr")).toContainText("ROOT_HDR:Carlos");
      await expect(page.locator("#psci-kpi-1")).toContainText(
        "KPI_1_CATALOG:retrolab-bcn"
      );
      await expect(page.locator("#psci-kpi-2")).toContainText(
        "KPI_2_SALES:retrolab-bcn:browser1"
      );
      await expect(page.locator("#psci-kpi-3")).toContainText(
        "KPI_3_ESCROW:retrolab-bcn:browser1"
      );
      await expect(page.locator("#psci-kpi-4")).toContainText(
        "KPI_4_SHIPMENTS:retrolab-bcn:browser1"
      );
      await expect(page.locator("#psci-kpi-5")).toContainText(
        "KPI_5_DISPUTES:retrolab-bcn:browser1"
      );
      await expect(page.locator("#psci-kpi-5")).not.toContainText("ALERTS_LIVE");
      await expect(page.locator("#psci-ops-alerts")).toContainText(
        "ALERTS_LIVE:retrolab-bcn:critical"
      );
      await expect(page.locator("#psci-ops-alerts")).toContainText(
        "ALERTS_SLOT:retrolab-bcn"
      );
      await expect(page.locator("#psci-root-ftr")).toContainText("ROOT_FTR:Carlos");

      await page.getByTestId("psci-inc-ops").click();
      await page.getByTestId("psci-inc-ops").click();
      await expect(page.getByTestId("psci-inc-ops")).toHaveText("count:2");

      // Reload with a new cookie value to prove live streaming + zero hydration mismatch
      await context.addCookies([
        {
          name: "psci_alert_tier",
          value: "resolved-low",
          path: "/",
          domain: "localhost",
        },
      ]);
      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.locator("#psci-ops-alerts")).toContainText(
        "ALERTS_LIVE:retrolab-bcn:resolved-low"
      );
      await expect(page.locator("#psci-kpi-5")).toContainText(
        "KPI_5_DISPUTES:retrolab-bcn:browser1"
      );
      await expect(page.locator("#psci-root-ftr")).toContainText("ROOT_FTR:Carlos");

      guards.assertClean("ops-ppr-scoped-holes");
    });

    test("2. Layout-only revalidateLayout() adding & removing a conditional <Suspense> before {children} preserves cached child page alignment with zero #418", async ({
      page,
      context,
      browserName,
    }) => {
      const guards = attachStrictGuards(page);
      const scope = browserName;
      const routeBase = `/t-ppr-scoped-cold-isg/reval/${scope}`;

      await context.addCookies([
        { name: "psci_user", value: "RevalUser", path: "/", domain: "localhost" },
      ]);

      await page.goto(`${routeBase}?tag=init`);
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });

      await expect(page.locator("#psci-reval-hdr-box")).toContainText(
        `RHDR:${scope}:RevalUser`
      );
      await expect(page.locator("#psci-reval-box-a")).toContainText(
        `RPAGE_A:${scope}:RevalUser:init`
      );
      await expect(page.locator("#psci-reval-box-c")).toContainText(
        `RPAGE_C:${scope}:RevalUser:init`
      );
      await expect(page.locator("#psci-reval-ftr-box")).toContainText(
        `RFTR:${scope}:RevalUser`
      );
      await expect(page.locator("#psci-root-ftr")).toContainText(
        "ROOT_FTR:RevalUser"
      );

      if (isProd) {
        const pageShellTokenBefore = await page
          .getByTestId("psci-reval-page")
          .getAttribute("data-page-shell-token");
        expect(pageShellTokenBefore).toBeTruthy();

        try {
          // Add extra conditional <Suspense> before {children} via layout-only revalidateLayout()
          await page.getByTestId("psci-enable-extra-btn").click();
          await expect(page.getByTestId("psci-reval-status")).toHaveText(
            "enabled",
            { timeout: 20000 }
          );

          await page.goto(`${routeBase}?tag=after-add`);
          await page.waitForSelector('body[data-hydrated="true"]', {
            timeout: 20000,
          });

          // Cached child page shell MUST remain frozen (not re-executed)
          await expect(page.getByTestId("psci-reval-page")).toHaveAttribute(
            "data-page-shell-token",
            pageShellTokenBefore!
          );
          await expect(page.locator("#psci-reval-hdr-box")).toContainText(
            `RHDR:${scope}:RevalUser`
          );
          await expect(page.locator("#psci-reval-extra-box")).toContainText(
            `REXTRA:${scope}:RevalUser`
          );
          await expect(page.locator("#psci-reval-box-a")).toContainText(
            `RPAGE_A:${scope}:RevalUser:after-add`
          );
          await expect(page.locator("#psci-reval-box-b")).toContainText(
            `RPAGE_B:${scope}:RevalUser:after-add`
          );
          await expect(page.locator("#psci-reval-box-c")).toContainText(
            `RPAGE_C:${scope}:RevalUser:after-add`
          );
          await expect(page.locator("#psci-reval-ftr-box")).toContainText(
            `RFTR:${scope}:RevalUser`
          );
          await expect(page.locator("#psci-root-ftr")).toContainText(
            "ROOT_FTR:RevalUser"
          );

          // Interactive hydration still works post-revalidation
          await page.getByTestId(`psci-inc-reval-${scope}`).click();
          await expect(
            page.getByTestId(`psci-inc-reval-${scope}`)
          ).toHaveText("count:1");
        } finally {
          // Always restore conditional <Suspense> back to false and verify shrinking also stays aligned
          if (await page.getByTestId("psci-disable-extra-btn").isVisible()) {
            await page.getByTestId("psci-disable-extra-btn").click();
            await expect(page.getByTestId("psci-reval-status")).toHaveText(
              "disabled",
              { timeout: 20000 }
            );
          }
        }

        await page.goto(`${routeBase}?tag=restored`);
        await page.waitForSelector('body[data-hydrated="true"]', {
          timeout: 20000,
        });
        await expect(page.locator("#psci-reval-extra-box")).toHaveCount(0);
        await expect(page.locator("#psci-reval-box-c")).toContainText(
          `RPAGE_C:${scope}:RevalUser:restored`
        );
        await expect(page.locator("#psci-reval-ftr-box")).toContainText(
          `RFTR:${scope}:RevalUser`
        );
      }

      guards.assertClean("reval-layout-suspense-count");
    });

    test("3. Cold ISG static/ISR layout (revalidate=300, no getStaticPaths) above dynamic page (revalidate=0) persists & freezes layout across HTML SSR and /____rsc_layout____", async ({
      page,
      request,
      browserName,
    }) => {
      const guards = attachStrictGuards(page);
      const uniqueSuffix = `${browserName}-${Date.now()}-${Math.random()
        .toString(36)
        .slice(2, 6)}`;
      const htmlShop = `cold-html-${uniqueSuffix}`;
      const softShop = `cold-soft-${uniqueSuffix}`;

      // 3A. HTML SSR cold ISG visit -> Request 2 reuses cached layout while dynamic page updates
      await page.goto(
        `/t-ppr-scoped-cold-isg/ops/${htmlShop}/cube-x?q=first`
      );
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("psci-cubex-layout-label")).toHaveText(
        `CUBEX_LAYOUT:${htmlShop}`
      );
      await expect(page.getByTestId("psci-cubex-page")).toHaveText(
        `CUBEX_PAGE:${htmlShop}:first`
      );

      const layoutToken1 = await page
        .getByTestId("psci-cubex-layout")
        .getAttribute("data-layout-token");
      const pageToken1 = await page
        .getByTestId("psci-cubex-page")
        .getAttribute("data-page-token");
      expect(layoutToken1).toBeTruthy();
      expect(pageToken1).toBeTruthy();

      await page.goto(
        `/t-ppr-scoped-cold-isg/ops/${htmlShop}/cube-x?q=second`
      );
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("psci-cubex-page")).toHaveText(
        `CUBEX_PAGE:${htmlShop}:second`
      );

      const layoutToken2 = await page
        .getByTestId("psci-cubex-layout")
        .getAttribute("data-layout-token");
      const pageToken2 = await page
        .getByTestId("psci-cubex-page")
        .getAttribute("data-page-token");
      expect(pageToken2).not.toBe(pageToken1);
      if (isProd) {
        expect(
          layoutToken2,
          "Cold ISG static/ISR layout above dynamic page must freeze after Request 1"
        ).toBe(layoutToken1);
      }

      // 3B. Soft-navigation /____rsc_layout____ cold ISG warmup -> follow-up HTML visit reuses frozen layout
      if (isProd) {
        const softRes1 = await request.get(
          `/____rsc_layout____/t-ppr-scoped-cold-isg/ops/${softShop}/cube-x`
        );
        expect(softRes1.status()).toBe(200);
        const softText1 = await softRes1.text();
        const softTokMatch1 = softText1.match(
          /cubex-layout:[^"\\]+#\d+#\d+#[a-z0-9]+/
        );
        expect(softTokMatch1).toBeTruthy();

        const softRes2 = await request.get(
          `/____rsc_layout____/t-ppr-scoped-cold-isg/ops/${softShop}/cube-x`
        );
        expect(softRes2.status()).toBe(200);
        const softText2 = await softRes2.text();
        const softTokMatch2 = softText2.match(
          /cubex-layout:[^"\\]+#\d+#\d+#[a-z0-9]+/
        );
        expect(softTokMatch2?.[0]).toBe(softTokMatch1?.[0]);

        // Subsequent browser HTML load reuses the exact layout warmed via /____rsc_layout____
        await page.goto(
          `/t-ppr-scoped-cold-isg/ops/${softShop}/cube-x?q=after-soft`
        );
        await page.waitForSelector('body[data-hydrated="true"]', {
          timeout: 20000,
        });
        await expect(page.getByTestId("psci-cubex-layout")).toHaveAttribute(
          "data-layout-token",
          softTokMatch1![0]
        );
        await expect(page.getByTestId("psci-cubex-page")).toHaveText(
          `CUBEX_PAGE:${softShop}:after-soft`
        );
      }

      guards.assertClean("cold-isg-layout-over-dynamic-page");
    });
  }
);
