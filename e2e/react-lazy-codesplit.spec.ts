import { test, expect, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";

const HEAVY_CANARY = "Z102_HEAVY_LAZY_CHUNK_CANARY_8842";
const MODAL_CANARY = "Z102_MODAL_LAZY_CHUNK_CANARY_9917";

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
    if (/hydrat|418|419|422|423|425/i.test(msg)) hydrationErrors.push(msg);
    else pageErrors.push(msg);
  });
  return {
    assertClean(label: string) {
      expect(hydrationErrors, `[${label}] hydration errors`).toEqual([]);
      expect(pageErrors, `[${label}] pageerrors`).toEqual([]);
    },
  };
}

function collectJsFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(full, acc);
    } else if (/\.(js|mjs)$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

async function waitForStateBridge(page: Page) {
  await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 20000 });
  await page.waitForFunction(() => Boolean((window as any).__E2E_STATE__), { timeout: 15000 });
}

async function mutateZ102State(browser: Browser, baseURL: string, patch: Record<string, unknown>) {
  const ctx = await browser.newContext({ baseURL });
  try {
    const p = await ctx.newPage();
    await p.goto("/z102-lazy-split/hub", { waitUntil: "networkidle" });
    await waitForStateBridge(p);
    await p.evaluate((arg) => (window as any).__E2E_STATE__.mutateState(arg), patch);
  } finally {
    await ctx.close();
  }
}

test.describe.serial("Check #102: React.lazy() & Dynamic import() Code-Splitting (/z102-lazy-split)", () => {
  test.beforeAll(async ({ request }) => {
    if (!isProd || Boolean(process.env.IS_STATIC_EXPORT)) return;
    await pollUntilReady(request);
  });

  test.beforeEach(async () => {
    test.skip(
      !isProd || Boolean(process.env.IS_STATIC_EXPORT),
      "Check #102 requires production build code-splitting (.dinou/dist3)"
    );
  });

  test.afterEach(async ({ browser, baseURL }) => {
    if (!isProd || Boolean(process.env.IS_STATIC_EXPORT)) return;
    await mutateZ102State(browser, baseURL || "http://localhost:3000", {
      z102Seq: 100,
      z102PprShellSeq: 100,
    });
  });

  test("1. Build artifacts in .dinou/dist3 emit Heavy and Modal lazy widgets in distinct split chunks", async () => {
    const dist3Dir = path.resolve(process.cwd(), ".dinou/dist3");
    expect(fs.existsSync(dist3Dir), "Expected .dinou/dist3 to exist after production build").toBe(
      true
    );

    const jsFiles = collectJsFiles(dist3Dir);
    const heavyFiles: string[] = [];
    const modalFiles: string[] = [];
    const combinedFiles: string[] = [];

    for (const file of jsFiles) {
      const content = fs.readFileSync(file, "utf8");
      const hasHeavy = content.includes(HEAVY_CANARY);
      const hasModal = content.includes(MODAL_CANARY);
      if (hasHeavy) heavyFiles.push(path.relative(dist3Dir, file));
      if (hasModal) modalFiles.push(path.relative(dist3Dir, file));
      if (hasHeavy && hasModal) combinedFiles.push(path.relative(dist3Dir, file));
    }

    expect(heavyFiles.length, "Expected HeavyLazyWidget canary in .dinou/dist3").toBeGreaterThanOrEqual(1);
    expect(modalFiles.length, "Expected ModalLazyWidget canary in .dinou/dist3").toBeGreaterThanOrEqual(1);
    expect(
      combinedFiles,
      "Heavy and Modal lazy widgets MUST NOT be merged into the same chunk file"
    ).toEqual([]);
  });

  test("2. Direct SSR + hydration loads HeavyLazyWidget cleanly with zero failed JS chunks", async ({
    browser,
    baseURL,
  }) => {
    const origin = baseURL || "http://localhost:3000";
    const ctx = await browser.newContext({ baseURL: origin });
    try {
      const page = await ctx.newPage();
      const guards = attachStrictGuards(page);
      const failedJs: string[] = [];

      page.on("response", (res) => {
        const url = res.url();
        if (/\.(js|mjs)(?:$|\?)/i.test(url) && res.status() >= 400) {
          failedJs.push(`${res.status()} ${url}`);
        }
      });

      await page.goto("/z102-lazy-split/ssr", { waitUntil: "networkidle" });
      await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 15000 });
      await expect(page.locator("#z102-heavy-token")).toHaveText("ssr:100", { timeout: 15000 });

      await page.click("#z102-heavy-btn");
      await expect(page.locator("#z102-heavy-count")).toHaveText("1");

      expect(failedJs, "Expected zero failed .js/.mjs requests").toEqual([]);
      guards.assertClean("z102-ssr");
    } finally {
      await ctx.close();
    }
  });

  test("3. Pure PPR + React.lazy() widget inside dynamic hole preserves static shell & hydrates cleanly", async ({
    browser,
    baseURL,
  }) => {
    const origin = baseURL || "http://localhost:3000";
    const ctx = await browser.newContext({ baseURL: origin });
    try {
      const page = await ctx.newPage();
      const guards = attachStrictGuards(page);

      await page.goto("/z102-lazy-split/ppr", { waitUntil: "networkidle" });
      await waitForStateBridge(page);
      await expect(page.locator("#z102-ppr-shell-seq")).toHaveText("shell:100");

      await ctx.addCookies([{ name: "z102_user", value: "lyra", url: origin }]);
      await page.evaluate(() =>
        (window as any).__E2E_STATE__.mutateState({
          z102PprShellSeq: 999,
          z102Seq: 1021,
        })
      );

      await page.reload({ waitUntil: "networkidle" });
      await page.waitForSelector('body[data-hydrated="true"]', { state: "attached", timeout: 15000 });

      await expect(page.locator("#z102-ppr-shell-seq")).toHaveText("shell:100");
      await expect(page.locator("#z102-heavy-token")).toHaveText("ppr:lyra:1021", {
        timeout: 15000,
      });

      await page.click("#z102-heavy-btn");
      await expect(page.locator("#z102-heavy-count")).toHaveText("1");

      guards.assertClean("z102-ppr");
    } finally {
      await ctx.close();
    }
  });

  test("4. Cold soft <Link> navigation /hub -> /ssr fetches Heavy chunk on demand, then Modal chunk on click", async ({
    browser,
    baseURL,
  }) => {
    const origin = baseURL || "http://localhost:3000";
    const ctx = await browser.newContext({ baseURL: origin });
    try {
      const page = await ctx.newPage();
      const guards = attachStrictGuards(page);

      let phase: "hub" | "ssr-nav" | "modal" = "hub";
      const heavyPhases = new Set<string>();
      const modalPhases = new Set<string>();
      const pendingBodyChecks: Promise<void>[] = [];

      page.on("response", (res) => {
        const url = res.url();
        if (!/\.(js|mjs)(?:$|\?)/i.test(url)) return;
        const capturedPhase = phase;
        const p = res
          .text()
          .then((body) => {
            if (body.includes(HEAVY_CANARY)) heavyPhases.add(capturedPhase);
            if (body.includes(MODAL_CANARY)) modalPhases.add(capturedPhase);
          })
          .catch(() => {});
        pendingBodyChecks.push(p);
      });

      // Phase 1: /hub (zero lazy chunks downloaded)
      await page.goto("/z102-lazy-split/hub", { waitUntil: "networkidle" });
      await waitForStateBridge(page);
      await expect(page.locator("#z102-layout-mount")).not.toHaveText("ssr", { timeout: 15000 });
      await Promise.all(pendingBodyChecks);

      expect(heavyPhases.has("hub"), "Heavy lazy chunk must NOT be downloaded on /hub").toBe(false);
      expect(modalPhases.has("hub"), "Modal lazy chunk must NOT be downloaded on /hub").toBe(false);

      await page.click("#z102-layout-btn");
      await expect(page.locator("#z102-layout-count")).toHaveText("1");
      const layoutMount = (await page.locator("#z102-layout-mount").textContent())?.trim();

      await page.evaluate(() =>
        (window as any).__E2E_STATE__.mutateState({
          z102Seq: 1022,
        })
      );

      // Phase 2: Cold soft-nav /hub -> /ssr (fetches Heavy chunk on demand, NOT Modal)
      phase = "ssr-nav";
      await page.click("#link-z102-ssr");
      await expect(page.locator("#z102-heavy-token")).toHaveText("ssr:1022", { timeout: 15000 });
      await page.click("#z102-heavy-btn");
      await expect(page.locator("#z102-heavy-count")).toHaveText("1");
      await Promise.all(pendingBodyChecks);

      expect(heavyPhases.has("ssr-nav"), "Heavy lazy chunk MUST be fetched on demand during /hub -> /ssr").toBe(
        true
      );
      expect(
        modalPhases.has("hub") || modalPhases.has("ssr-nav"),
        "Modal lazy chunk must STILL NOT be downloaded before clicking #z102-open-modal"
      ).toBe(false);
      await expect(page.locator("#z102-layout-mount")).toHaveText(layoutMount || "");
      await expect(page.locator("#z102-layout-count")).toHaveText("1");

      // Phase 3: Click #z102-open-modal (fetches Modal chunk on demand)
      phase = "modal";
      await page.click("#z102-open-modal");
      await expect(page.locator("#z102-modal-label")).toHaveText("Modal Chunk Loaded", {
        timeout: 15000,
      });
      await page.click("#z102-modal-btn");
      await expect(page.locator("#z102-modal-count")).toHaveText("1");
      await Promise.all(pendingBodyChecks);

      expect(modalPhases.has("modal"), "Modal lazy chunk MUST be fetched on demand on modal click").toBe(
        true
      );

      guards.assertClean("z102-cold-soft-nav");
    } finally {
      await ctx.close();
    }
  });
});
