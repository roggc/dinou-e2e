import {
  test,
  expect,
  type APIRequestContext,
  type Page,
} from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

const isCloudflare =
  (process.env.TEST_CMD || "").includes("cloudflare") ||
  (process.env.TEST_CMD || "").includes("wrangler");
const isDeno = (process.env.TEST_CMD || "").includes("deno");
const isCompiled = (process.env.TEST_CMD || "").includes("compile");
const isProd =
  (
    process.env.TEST_CMD || "npm run build:node:esbuild && npm run start:node:esbuild"
  ).includes("start") ||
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
  throw new Error(
    "Timeout waiting for server /__DINOU_STATUS_PLAYWRIGHT__ ready"
  );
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
    pageErrors.push(err?.message || String(err));
  });
  return {
    assertClean(label: string) {
      expect(hydrationErrors, `[${label}] hydration errors`).toEqual([]);
      expect(pageErrors, `[${label}] pageerrors`).toEqual([]);
    },
  };
}

test.describe(
  "Static layout_functions.getStaticPaths Expansion with Dynamic Sibling page_functions (ww-improve-dinou-2.md)",
  () => {
    test.beforeAll(async ({ request }) => {
      if (Boolean(process.env.IS_STATIC_EXPORT)) return;
      await pollUntilReady(request);
    });

    test.beforeEach(async () => {
      test.skip(
        Boolean(process.env.IS_STATIC_EXPORT),
        "Tests dynamic sibling index + static descendant coexistence on live runtime"
      );
    });

    test("1. [lang] static layout + dynamic index (revalidate=0) pre-renders static /en/faq & /es/faq while keeping /en & /es dynamic", async ({
      page,
    }) => {
      const guards = attachStrictGuards(page);
      const dist2Root = path.resolve(process.cwd(), ".dinou/dist2");

      // Artifact check in local filesystem prod builds (Node/Bun/Deno non-compiled)
      if (isProd && !isCloudflare && !isCompiled && fs.existsSync(dist2Root)) {
        for (const expectedRel of [
          "t-layout-static-paths/en/faq/index.html",
          "t-layout-static-paths/es/faq/index.html",
          "t-layout-static-paths/en/layout.rsc",
          "t-layout-static-paths/es/layout.rsc",
          "t-layout-static-paths/opt/en/faq/index.html",
          "t-layout-static-paths/opt/es/faq/index.html",
        ]) {
          expect(
            fs.existsSync(path.join(dist2Root, expectedRel)),
            `Expected pre-rendered artifact to exist: .dinou/dist2/${expectedRel}`
          ).toBe(true);
        }

        for (const forbiddenRel of [
          "t-layout-static-paths/en/index.html",
          "t-layout-static-paths/es/index.html",
          "t-layout-static-paths/opt/index.html",
          "t-layout-static-paths/opt/en/index.html",
          "t-layout-static-paths/dyn-layout/en/index.html",
          "t-layout-static-paths/dyn-layout/en/faq/index.html",
          "t-layout-static-paths/dyn-layout/en/layout.rsc",
        ]) {
          expect(
            fs.existsSync(path.join(dist2Root, forbiddenRel)),
            `Dynamic route must NOT be pre-rendered: .dinou/dist2/${forbiddenRel}`
          ).toBe(false);
        }
      }

      // 1A. Static descendant /en/faq: renders inside static layout en and stays frozen in prod
      await page.goto("/t-layout-static-paths/en/faq");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("lsp-lang-layout")).toHaveAttribute(
        "data-lang",
        "en"
      );
      await expect(page.getByTestId("lsp-lang-faq")).toContainText(
        "LSP_FAQ:en:seq:"
      );
      const faqSeq1 = await page
        .getByTestId("lsp-lang-faq")
        .getAttribute("data-faq-seq");
      const layoutSeq1 = await page
        .getByTestId("lsp-lang-layout")
        .getAttribute("data-layout-seq");

      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      const faqSeq2 = await page
        .getByTestId("lsp-lang-faq")
        .getAttribute("data-faq-seq");
      const layoutSeq2 = await page
        .getByTestId("lsp-lang-layout")
        .getAttribute("data-layout-seq");

      if (isProd) {
        expect(faqSeq2).toBe(faqSeq1);
        expect(layoutSeq2).toBe(layoutSeq1);
      }

      // 1B. Dynamic sibling index /en: re-renders fresh on every request while reusing static layout in prod
      await page.goto("/t-layout-static-paths/en");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("lsp-lang-index")).toContainText(
        "LSP_INDEX:en:seq:"
      );
      const idxSeq1 = await page
        .getByTestId("lsp-lang-index")
        .getAttribute("data-index-seq");
      const idxLayoutSeq1 = await page
        .getByTestId("lsp-lang-layout")
        .getAttribute("data-layout-seq");

      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      const idxSeq2 = await page
        .getByTestId("lsp-lang-index")
        .getAttribute("data-index-seq");
      const idxLayoutSeq2 = await page
        .getByTestId("lsp-lang-layout")
        .getAttribute("data-layout-seq");

      expect(idxSeq2).not.toBe(idxSeq1);
      if (isProd) {
        expect(idxLayoutSeq1).toBe(layoutSeq1);
        expect(idxLayoutSeq2).toBe(layoutSeq1);
      }

      // 1C. Soft <Link> navigation between dynamic index and static descendants across locales
      await page.getByTestId("lsp-link-faq").click();
      await expect(page).toHaveURL(/\/t-layout-static-paths\/en\/faq$/);
      await expect(page.getByTestId("lsp-lang-faq")).toContainText(
        "LSP_FAQ:en:seq:"
      );

      await page.getByTestId("lsp-link-es-faq").click();
      await expect(page).toHaveURL(/\/t-layout-static-paths\/es\/faq$/);
      await expect(page.getByTestId("lsp-lang-layout")).toHaveAttribute(
        "data-lang",
        "es"
      );
      await expect(page.getByTestId("lsp-lang-faq")).toContainText(
        "LSP_FAQ:es:seq:"
      );

      await page.getByTestId("lsp-link-es-index").click();
      await expect(page).toHaveURL(/\/t-layout-static-paths\/es$/);
      await expect(page.getByTestId("lsp-lang-index")).toContainText(
        "LSP_INDEX:es:seq:"
      );

      guards.assertClean("lang-static-layout-dynamic-index");
    });

    test("2. [[locale]] optional dynamic static layout + dynamic index (revalidate = () => 0) pre-renders /opt/en/faq & /opt/es/faq", async ({
      page,
    }) => {
      const guards = attachStrictGuards(page);

      await page.goto("/t-layout-static-paths/opt/en/faq");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("lsp-opt-layout")).toHaveAttribute(
        "data-locale",
        "en"
      );
      await expect(page.getByTestId("lsp-opt-faq")).toContainText(
        "LSP_OPT_FAQ:en:seq:"
      );
      const optFaqSeq1 = await page
        .getByTestId("lsp-opt-faq")
        .getAttribute("data-opt-faq-seq");

      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      const optFaqSeq2 = await page
        .getByTestId("lsp-opt-faq")
        .getAttribute("data-opt-faq-seq");
      if (isProd) {
        expect(optFaqSeq2).toBe(optFaqSeq1);
      }

      // Dynamic optional index /opt renders fresh on every request
      await page.goto("/t-layout-static-paths/opt");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("lsp-opt-index")).toContainText(
        "LSP_OPT_INDEX:default:seq:"
      );
      const optIdx1 = await page
        .getByTestId("lsp-opt-index")
        .getAttribute("data-opt-index-seq");

      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      const optIdx2 = await page
        .getByTestId("lsp-opt-index")
        .getAttribute("data-opt-index-seq");
      expect(optIdx2).not.toBe(optIdx1);

      guards.assertClean("opt-locale-static-layout-dynamic-index");
    });

    test("3. Deferred static-bridge folders (dynamicStructure.length > 0): passthrough local page without getStaticPaths & intermediate layout_functions.getStaticPaths", async ({
      page,
    }) => {
      const guards = attachStrictGuards(page);
      const dist2Root = path.resolve(process.cwd(), ".dinou/dist2");

      if (isProd && !isCloudflare && !isCompiled && fs.existsSync(dist2Root)) {
        for (const expectedRel of [
          "t-layout-static-paths/bridge-pass/acme/dashboard/settings/index.html",
          "t-layout-static-paths/bridge-pass/globex/dashboard/settings/index.html",
          "t-layout-static-paths/bridge-layout/acme/dashboard/settings/index.html",
          "t-layout-static-paths/bridge-layout/beta/dashboard/settings/index.html",
          "t-layout-static-paths/bridge-layout/acme/dashboard/layout.rsc",
          "t-layout-static-paths/bridge-layout/beta/dashboard/layout.rsc",
        ]) {
          expect(
            fs.existsSync(path.join(dist2Root, expectedRel)),
            `Expected deferred bridge artifact: .dinou/dist2/${expectedRel}`
          ).toBe(true);
        }

        for (const forbiddenRel of [
          "t-layout-static-paths/bridge-pass/acme/dashboard/index.html",
          "t-layout-static-paths/bridge-layout/acme/dashboard/index.html",
          "t-layout-static-paths/bridge-layout/beta/dashboard/index.html",
        ]) {
          expect(
            fs.existsSync(path.join(dist2Root, forbiddenRel)),
            `Must NOT pre-render: .dinou/dist2/${forbiddenRel}`
          ).toBe(false);
        }
      }

      // 3A. Passthrough: /bridge-pass/acme/dashboard/settings renders static & stays frozen in prod
      await page.goto("/t-layout-static-paths/bridge-pass/acme/dashboard/settings");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("lsp-bp-settings")).toContainText(
        "LSP_BP_SETTINGS:acme:seq:"
      );
      const bpSeq1 = await page
        .getByTestId("lsp-bp-settings")
        .getAttribute("data-bp-seq");
      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      const bpSeq2 = await page
        .getByTestId("lsp-bp-settings")
        .getAttribute("data-bp-seq");
      if (isProd) {
        expect(bpSeq2).toBe(bpSeq1);
      }

      // 3B. Intermediate layout_functions.getStaticPaths: settings frozen, dashboard index dynamic
      await page.goto("/t-layout-static-paths/bridge-layout/acme/dashboard/settings");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("lsp-bl-layout")).toHaveAttribute(
        "data-tenant",
        "acme"
      );
      await expect(page.getByTestId("lsp-bl-settings")).toContainText(
        "LSP_BL_SETTINGS:acme:seq:"
      );
      const blLayout1 = await page
        .getByTestId("lsp-bl-layout")
        .getAttribute("data-bl-layout-seq");
      const blSet1 = await page
        .getByTestId("lsp-bl-settings")
        .getAttribute("data-bl-settings-seq");

      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      const blLayout2 = await page
        .getByTestId("lsp-bl-layout")
        .getAttribute("data-bl-layout-seq");
      const blSet2 = await page
        .getByTestId("lsp-bl-settings")
        .getAttribute("data-bl-settings-seq");
      if (isProd) {
        expect(blLayout2).toBe(blLayout1);
        expect(blSet2).toBe(blSet1);
      }

      await page.goto("/t-layout-static-paths/bridge-layout/acme/dashboard");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      const blIdx1 = await page
        .getByTestId("lsp-bl-index")
        .getAttribute("data-bl-index-seq");
      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      const blIdx2 = await page
        .getByTestId("lsp-bl-index")
        .getAttribute("data-bl-index-seq");
      const blIdxLayout = await page
        .getByTestId("lsp-bl-layout")
        .getAttribute("data-bl-layout-seq");
      expect(blIdx2).not.toBe(blIdx1);
      if (isProd) {
        expect(blIdxLayout).toBe(blLayout1);
      }

      guards.assertClean("deferred-static-bridge");
    });

    test("4. Asymmetric revalidate(params) in layout_functions ('en' static, 'es' dynamic=0) + dynamic index + static faq (2x2 matrix)", async ({
      page,
    }) => {
      const guards = attachStrictGuards(page);
      const dist2Root = path.resolve(process.cwd(), ".dinou/dist2");

      if (isProd && !isCloudflare && !isCompiled && fs.existsSync(dist2Root)) {
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/asym/en/faq/index.html")
          )
        ).toBe(true);
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/asym/en/layout.rsc")
          )
        ).toBe(true);
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/asym/es/faq/page.rsc")
          )
        ).toBe(true);
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/asym/es/faq/index.html")
          )
        ).toBe(false);
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/asym/es/layout.rsc")
          )
        ).toBe(false);
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/asym/en/index.html")
          )
        ).toBe(false);
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/asym/es/index.html")
          )
        ).toBe(false);
      }

      // Q1: /asym/en/faq -> frozen layout + frozen faq in prod
      await page.goto("/t-layout-static-paths/asym/en/faq");
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      const enFaqL1 = await page
        .getByTestId("lsp-asym-layout")
        .getAttribute("data-asym-layout-seq");
      const enFaqP1 = await page
        .getByTestId("lsp-asym-faq")
        .getAttribute("data-asym-faq-seq");
      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      const enFaqL2 = await page
        .getByTestId("lsp-asym-layout")
        .getAttribute("data-asym-layout-seq");
      const enFaqP2 = await page
        .getByTestId("lsp-asym-faq")
        .getAttribute("data-asym-faq-seq");
      if (isProd) {
        expect(enFaqL2).toBe(enFaqL1);
        expect(enFaqP2).toBe(enFaqP1);
      }

      // Q2: /asym/es/faq -> dynamic layout (increments) + frozen isolated page.rsc in prod
      await page.goto("/t-layout-static-paths/asym/es/faq");
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      const esFaqL1 = await page
        .getByTestId("lsp-asym-layout")
        .getAttribute("data-asym-layout-seq");
      const esFaqP1 = await page
        .getByTestId("lsp-asym-faq")
        .getAttribute("data-asym-faq-seq");
      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      const esFaqL2 = await page
        .getByTestId("lsp-asym-layout")
        .getAttribute("data-asym-layout-seq");
      const esFaqP2 = await page
        .getByTestId("lsp-asym-faq")
        .getAttribute("data-asym-faq-seq");
      expect(esFaqL2).not.toBe(esFaqL1);
      if (isProd) {
        expect(esFaqP2).toBe(esFaqP1);
      }

      // Q3: /asym/en -> frozen layout + dynamic index
      await page.goto("/t-layout-static-paths/asym/en");
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      const enIdxL1 = await page
        .getByTestId("lsp-asym-layout")
        .getAttribute("data-asym-layout-seq");
      const enIdxP1 = await page
        .getByTestId("lsp-asym-index")
        .getAttribute("data-asym-index-seq");
      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      const enIdxL2 = await page
        .getByTestId("lsp-asym-layout")
        .getAttribute("data-asym-layout-seq");
      const enIdxP2 = await page
        .getByTestId("lsp-asym-index")
        .getAttribute("data-asym-index-seq");
      expect(enIdxP2).not.toBe(enIdxP1);
      if (isProd) {
        expect(enIdxL1).toBe(enFaqL1);
        expect(enIdxL2).toBe(enFaqL1);
      }

      // Q4: /asym/es -> dynamic layout + dynamic index
      await page.goto("/t-layout-static-paths/asym/es");
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      const esIdxL1 = await page
        .getByTestId("lsp-asym-layout")
        .getAttribute("data-asym-layout-seq");
      const esIdxP1 = await page
        .getByTestId("lsp-asym-index")
        .getAttribute("data-asym-index-seq");
      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      const esIdxL2 = await page
        .getByTestId("lsp-asym-layout")
        .getAttribute("data-asym-layout-seq");
      const esIdxP2 = await page
        .getByTestId("lsp-asym-index")
        .getAttribute("data-asym-index-seq");
      expect(esIdxL2).not.toBe(esIdxL1);
      expect(esIdxP2).not.toBe(esIdxP1);

      guards.assertClean("asymmetric-revalidate-params-2x2");
    });

    test("5. SSG res.redirect() in getLayoutProps, @guard slot & getProps: never freezes redirect HTML, preserves isolated page.rsc & redirects SSR + SPA cleanly", async ({
      page,
      context,
      request,
    }) => {
      const guards = attachStrictGuards(page);
      const dist2Root = path.resolve(process.cwd(), ".dinou/dist2");

      if (isProd && !isCloudflare && !isCompiled && fs.existsSync(dist2Root)) {
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/redir-layout/index.html")
          )
        ).toBe(false);
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/redir-layout/page.rsc")
          )
        ).toBe(true);
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/redir-slot/index.html")
          )
        ).toBe(false);
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/redir-slot/page.rsc")
          )
        ).toBe(true);
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/redir-static/index.html")
          )
        ).toBe(false);
        expect(
          fs.existsSync(
            path.join(dist2Root, "t-layout-static-paths/redir-static/page.rsc")
          )
        ).toBe(false);
      }

      // 5A. Direct HTTP 302 wire verification (unauthenticated)
      for (const routePath of [
        "/t-layout-static-paths/redir-layout",
        "/t-layout-static-paths/redir-slot",
        "/t-layout-static-paths/redir-static",
      ]) {
        const res = await request.get(routePath, { maxRedirects: 0 });
        expect(res.status(), `${routePath} must redirect 302`).toBe(302);
        expect(res.headers()["location"]).toBe(
          "/t-layout-static-paths/redir-target"
        );
      }

      // 5B. Unauthenticated SPA soft-nav redirects from hub -> redir-target
      for (const linkTestId of [
        "lsp-link-redir-layout",
        "lsp-link-redir-slot",
        "lsp-link-redir-static",
      ]) {
        await page.goto("/t-layout-static-paths/redir-hub");
        await page.waitForSelector('body[data-hydrated="true"]', {
          timeout: 20000,
        });
        await page.getByTestId(linkTestId).click();
        await expect(page).toHaveURL(/\/t-layout-static-paths\/redir-target$/, {
          timeout: 15000,
        });
        await expect(page.getByTestId("lsp-redir-target")).toHaveText(
          "LSP_REDIR_TARGET_OK"
        );
      }

      // 5C. Authenticated cookie allows through & reuses frozen isolated page.rsc in prod
      await context.addCookies([
        {
          name: "lsp_rl_auth",
          value: "ok",
          path: "/",
          domain: "localhost",
        },
        {
          name: "lsp_rs_auth",
          value: "ok",
          path: "/",
          domain: "localhost",
        },
      ]);

      await page.goto("/t-layout-static-paths/redir-layout");
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      await expect(page.getByTestId("lsp-rl-layout")).toHaveAttribute(
        "data-rl-user",
        "authed-layout-user"
      );
      const rlSeq1 = await page
        .getByTestId("lsp-rl-page")
        .getAttribute("data-rl-page-seq");
      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      const rlSeq2 = await page
        .getByTestId("lsp-rl-page")
        .getAttribute("data-rl-page-seq");
      if (isProd) {
        expect(rlSeq2).toBe(rlSeq1);
      }

      await page.goto("/t-layout-static-paths/redir-slot");
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      await expect(page.getByTestId("lsp-rs-guard")).toHaveText(
        "LSP_RS_GUARD_OK"
      );
      const rsSeq1 = await page
        .getByTestId("lsp-rs-page")
        .getAttribute("data-rs-page-seq");
      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', { timeout: 20000 });
      const rsSeq2 = await page
        .getByTestId("lsp-rs-page")
        .getAttribute("data-rs-page-seq");
      if (isProd) {
        expect(rsSeq2).toBe(rsSeq1);
      }

      guards.assertClean("ssg-redirects-getLayoutProps-slot-getProps");
    });
  }
);
