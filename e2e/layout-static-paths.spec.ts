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
  }
);
