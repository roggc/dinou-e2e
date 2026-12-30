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

function uniqueSlug(prefix: string, projectName: string) {
  const rand = Math.random().toString(36).slice(2, 7);
  return `${prefix}-${projectName}-${Date.now()}-${rand}`;
}

async function applyRecoverFlag(
  page: Page,
  mode: string,
  slug: string,
  state: string
) {
  await page.getByTestId("isge-rec-mode").fill(mode);
  await page.getByTestId("isge-rec-slug").fill(slug);
  await page.getByTestId("isge-rec-state").fill(state);
  await page.getByTestId("isge-rec-apply").click();
  await expect(page.getByTestId("isge-rec-status")).toHaveText(
    `APPLIED:${mode}:${slug}:${state}`,
    { timeout: 15000 }
  );
}

test.describe(
  "ISG Edge Cases (Cold SPA vs HTML Coherence, Non-200 Recovery & Concurrent Mixed Isolation)",
  () => {
    test.beforeAll(async ({ request }) => {
      if (Boolean(process.env.IS_STATIC_EXPORT)) return;
      await pollUntilReady(request);
    });

    test.beforeEach(async () => {
      test.skip(
        Boolean(process.env.IS_STATIC_EXPORT),
        "Tests live on-demand ISG edge cases on active runtime"
      );
    });

    test("1. Cold ISG via soft SPA <Link> warms layout for follow-up HTML SSR and stays coherent with HTML-first ISG across /____rsc_page____ & /____rsc_layout____", async ({
      page,
      request,
    }, testInfo) => {
      const guards = attachStrictGuards(page);
      const dist2Root = path.resolve(process.cwd(), ".dinou/dist2");
      const canInspectFs =
        isProd && !isCloudflare && !isDeno && !isCompiled && fs.existsSync(dist2Root);

      const spaSlug = uniqueSlug("spa", testInfo.project.name);
      const htmlSlug = uniqueSlug("html", testInfo.project.name);

      // 1A. Cold ISG initiated via soft SPA <Link> from hub
      await page.goto("/t-isg-edge-cases");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });

      await page.getByTestId("isge-spa-slug-input").fill(spaSlug);
      await expect(page.getByTestId("isge-spa-go-link")).toHaveAttribute(
        "href",
        `/t-isg-edge-cases/spa-cold/${spaSlug}`
      );
      await page.getByTestId("isge-spa-go-link").click();

      await expect(page).toHaveURL(
        new RegExp(`/t-isg-edge-cases/spa-cold/${spaSlug}/?$`),
        { timeout: 15000 }
      );
      await expect(page.getByTestId("isge-sc-page")).toContainText(
        `ISGE_SPACOLD:${spaSlug}:seq:`,
        { timeout: 15000 }
      );

      const spaLayoutSeq = await page
        .getByTestId("isge-sc-layout")
        .getAttribute("data-lseq");
      expect(spaLayoutSeq).toBeTruthy();

      if (canInspectFs) {
        expect(
          fs.existsSync(
            path.join(
              dist2Root,
              "t-isg-edge-cases",
              "spa-cold",
              spaSlug,
              "layout.rsc"
            )
          ),
          "Cold SPA /____rsc_layout____ must persist layout.rsc to .dinou/dist2"
        ).toBe(true);
      }

      // First HTML SSR reload on the SPA-warmed slug: reuses warmed layout and promotes HTML + page.rsc
      await page.reload();
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("isge-sc-page")).toContainText(
        `ISGE_SPACOLD:${spaSlug}:seq:`
      );
      const htmlLayoutSeq1 = await page
        .getByTestId("isge-sc-layout")
        .getAttribute("data-lseq");
      const htmlPageSeq1 = await page
        .getByTestId("isge-sc-page")
        .getAttribute("data-pseq");
      expect(htmlLayoutSeq1).toBeTruthy();
      expect(htmlPageSeq1).toBeTruthy();

      if (isProd) {
        expect(
          htmlLayoutSeq1,
          "Follow-up HTML SSR must reuse layout warmed by cold SPA navigation"
        ).toBe(spaLayoutSeq);

        if (canInspectFs) {
          expect(
            fs.existsSync(
              path.join(
                dist2Root,
                "t-isg-edge-cases",
                "spa-cold",
                spaSlug,
                "index.html"
              )
            )
          ).toBe(true);
          expect(
            fs.existsSync(
              path.join(
                dist2Root,
                "t-isg-edge-cases",
                "spa-cold",
                spaSlug,
                "page.rsc"
              )
            )
          ).toBe(true);
        }

        // Second HTML reload must stay frozen
        await page.reload();
        await page.waitForSelector('body[data-hydrated="true"]', {
          timeout: 20000,
        });
        expect(
          await page.getByTestId("isge-sc-layout").getAttribute("data-lseq")
        ).toBe(spaLayoutSeq);
        expect(
          await page.getByTestId("isge-sc-page").getAttribute("data-pseq")
        ).toBe(htmlPageSeq1);

        // Subsequent /____rsc_page____ must match promoted frozen page seq
        const rscPageRes = await request.get(
          `/____rsc_page____/t-isg-edge-cases/spa-cold/${spaSlug}`
        );
        expect(rscPageRes.status()).toBe(200);
        const rscPageText = await rscPageRes.text();
        expect(rscPageText).toContain(`"data-pseq":"${htmlPageSeq1}"`);
      }

      // 1B. HTML-first cold ISG -> subsequent reload, /____rsc_page____ & /____rsc_layout____ all match
      await page.goto(`/t-isg-edge-cases/spa-cold/${htmlSlug}`);
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      await expect(page.getByTestId("isge-sc-page")).toContainText(
        `ISGE_SPACOLD:${htmlSlug}:seq:`
      );
      const htmlFirstLSeq = await page
        .getByTestId("isge-sc-layout")
        .getAttribute("data-lseq");
      const htmlFirstPSeq = await page
        .getByTestId("isge-sc-page")
        .getAttribute("data-pseq");
      expect(htmlFirstLSeq).toBeTruthy();
      expect(htmlFirstPSeq).toBeTruthy();

      if (isProd) {
        if (canInspectFs) {
          for (const artifact of ["index.html", "page.rsc", "layout.rsc"]) {
            expect(
              fs.existsSync(
                path.join(
                  dist2Root,
                  "t-isg-edge-cases",
                  "spa-cold",
                  htmlSlug,
                  artifact
                )
              ),
              `Expected HTML-first ISG artifact ${artifact}`
            ).toBe(true);
          }
        }

        await page.reload();
        await page.waitForSelector('body[data-hydrated="true"]', {
          timeout: 20000,
        });
        expect(
          await page.getByTestId("isge-sc-layout").getAttribute("data-lseq")
        ).toBe(htmlFirstLSeq);
        expect(
          await page.getByTestId("isge-sc-page").getAttribute("data-pseq")
        ).toBe(htmlFirstPSeq);

        const rscPageHtmlFirst = await request.get(
          `/____rsc_page____/t-isg-edge-cases/spa-cold/${htmlSlug}`
        );
        expect(rscPageHtmlFirst.status()).toBe(200);
        expect(await rscPageHtmlFirst.text()).toContain(
          `"data-pseq":"${htmlFirstPSeq}"`
        );

        const rscLayoutHtmlFirst = await request.get(
          `/____rsc_layout____/t-isg-edge-cases/spa-cold/${htmlSlug}`
        );
        expect(rscLayoutHtmlFirst.status()).toBe(200);
        expect(await rscLayoutHtmlFirst.text()).toContain(
          `"data-lseq":"${htmlFirstLSeq}"`
        );
      }

      guards.assertClean("cold-spa-vs-html-coherence");
    });

    test("2. Cold ISG recovery after initial 500, 404 (status & validateParams), 410, and 302 never poisons cache and promotes cleanly on healthy 200", async ({
      page,
      request,
    }, testInfo) => {
      const guards = attachStrictGuards(page);
      const dist2Root = path.resolve(process.cwd(), ".dinou/dist2");
      const canInspectFs =
        isProd && !isCloudflare && !isDeno && !isCompiled && fs.existsSync(dist2Root);

      const cases = [
        {
          mode: "m500",
          slug: uniqueSlug("r500", testInfo.project.name),
          failFlag: "fail-500",
          expectedStatus: 500,
        },
        {
          mode: "m404s",
          slug: uniqueSlug("r404s", testInfo.project.name),
          failFlag: "fail-404",
          expectedStatus: 404,
        },
        {
          mode: "m404v",
          slug: uniqueSlug("r404v", testInfo.project.name),
          failFlag: "fail-404-validate",
          expectedStatus: 404,
        },
        {
          mode: "m410",
          slug: uniqueSlug("r410", testInfo.project.name),
          failFlag: "fail-410",
          expectedStatus: 410,
        },
        {
          mode: "m302",
          slug: uniqueSlug("r302", testInfo.project.name),
          failFlag: "fail-302",
          expectedStatus: 302,
        },
      ];

      await page.goto("/t-isg-edge-cases");
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });

      // Step 1: Arm all failure states and probe each cold route -> exact non-200 & zero cache artifacts
      for (const c of cases) {
        await applyRecoverFlag(page, c.mode, c.slug, c.failFlag);
        const badRes = await request.get(
          `/t-isg-edge-cases/recover/${c.mode}/${c.slug}`,
          { maxRedirects: 0 }
        );
        expect(
          badRes.status(),
          `Expected initial non-200 ${c.expectedStatus} for ${c.mode}/${c.slug}`
        ).toBe(c.expectedStatus);
        if (c.expectedStatus === 302) {
          expect(badRes.headers()["location"] || "").toContain(
            "/t-isg-edge-cases/target"
          );
        }
        if (canInspectFs) {
          expect(
            fs.existsSync(
              path.join(
                dist2Root,
                "t-isg-edge-cases",
                "recover",
                c.mode,
                c.slug,
                "index.html"
              )
            ),
            `Non-200 (${c.expectedStatus}) must NOT poison .dinou/dist2`
          ).toBe(false);
        }
      }

      // Step 2: Flip all routes back to healthy "ok"
      for (const c of cases) {
        await applyRecoverFlag(page, c.mode, c.slug, "ok");
      }

      // Step 3: Load each recovered route in the browser -> 200, clean hydration, and frozen ISG in prod
      for (const c of cases) {
        const res = await page.goto(
          `/t-isg-edge-cases/recover/${c.mode}/${c.slug}`
        );
        expect(res?.status()).toBe(200);
        await page.waitForSelector('body[data-hydrated="true"]', {
          timeout: 20000,
        });
        await expect(page.getByTestId("isge-rec-ok")).toContainText(
          `ISGE_RECOVER_OK:${c.mode}:${c.slug}:seq:`
        );
        const seq1 = await page
          .getByTestId("isge-rec-ok")
          .getAttribute("data-seq");
        expect(seq1).toBeTruthy();

        if (isProd) {
          if (canInspectFs) {
            expect(
              fs.existsSync(
                path.join(
                  dist2Root,
                  "t-isg-edge-cases",
                  "recover",
                  c.mode,
                  c.slug,
                  "index.html"
                )
              ),
              `Recovered route ${c.mode}/${c.slug} must promote to .dinou/dist2`
            ).toBe(true);
          }

          await page.reload();
          await page.waitForSelector('body[data-hydrated="true"]', {
            timeout: 20000,
          });
          expect(
            await page.getByTestId("isge-rec-ok").getAttribute("data-seq"),
            `Recovered route ${c.mode}/${c.slug} must remain frozen in ISG cache`
          ).toBe(seq1);
        }
      }

      guards.assertClean("non-200-isg-recovery");
    });

    test("3. Concurrent clean + cookie + query cold ISG requests never allow ?preview=1 to poison storage and freeze cleanly on follow-up", async ({
      page,
      request,
    }, testInfo) => {
      const guards = attachStrictGuards(page);
      const dist2Root = path.resolve(process.cwd(), ".dinou/dist2");
      const canInspectFs =
        isProd && !isCloudflare && !isDeno && !isCompiled && fs.existsSync(dist2Root);

      // 3A. Query-only hit on brand-new cold slug must NEVER create ISG cache
      const qSlug = uniqueSlug("qonly", testInfo.project.name);
      const qOnlyRes = await request.get(
        `/t-isg-edge-cases/mixed/${qSlug}?preview=1`
      );
      expect(qOnlyRes.status()).toBe(200);
      const qOnlyHtml = await qOnlyRes.text();
      const qOnlySeq = qOnlyHtml.match(
        new RegExp(`ISGE_MIXED:${qSlug}:seq:(\\d+)`)
      )?.[1];
      expect(qOnlySeq).toBeTruthy();

      if (canInspectFs) {
        expect(
          fs.existsSync(
            path.join(
              dist2Root,
              "t-isg-edge-cases",
              "mixed",
              qSlug,
              "index.html"
            )
          ),
          "Query-string request (?preview=1) must NEVER write .dinou/dist2"
        ).toBe(false);
      }

      await page.goto(`/t-isg-edge-cases/mixed/${qSlug}`);
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      const cleanAfterQSeq1 = await page
        .getByTestId("isge-mixed-page")
        .getAttribute("data-seq");
      expect(cleanAfterQSeq1).toBeTruthy();
      expect(cleanAfterQSeq1).not.toBe(qOnlySeq);

      if (isProd) {
        if (canInspectFs) {
          expect(
            fs.existsSync(
              path.join(
                dist2Root,
                "t-isg-edge-cases",
                "mixed",
                qSlug,
                "index.html"
              )
            )
          ).toBe(true);
        }
        await page.reload();
        await page.waitForSelector('body[data-hydrated="true"]', {
          timeout: 20000,
        });
        expect(
          await page.getByTestId("isge-mixed-page").getAttribute("data-seq")
        ).toBe(cleanAfterQSeq1);
      }

      // 3B. Concurrent wave: clean x2 + cookie + query on brand-new cold slug
      const waveSlug = uniqueSlug("wave", testInfo.project.name);
      const [rAnon1, rAnon2, rCookie, rQuery] = await Promise.all([
        request.get(`/t-isg-edge-cases/mixed/${waveSlug}`),
        request.get(`/t-isg-edge-cases/mixed/${waveSlug}`),
        request.get(`/t-isg-edge-cases/mixed/${waveSlug}`, {
          headers: { Cookie: "isge_probe=alice" },
        }),
        request.get(`/t-isg-edge-cases/mixed/${waveSlug}?preview=1`),
      ]);

      for (const r of [rAnon1, rAnon2, rCookie, rQuery]) {
        expect(r.status()).toBe(200);
      }
      const seqRe = new RegExp(`ISGE_MIXED:${waveSlug}:seq:(\\d+)`);
      const [anon1Html, anon2Html, cookieHtml, queryWaveHtml] = await Promise.all([
        rAnon1.text(),
        rAnon2.text(),
        rCookie.text(),
        rQuery.text(),
      ]);
      const anon1Seq = anon1Html.match(seqRe)?.[1];
      const anon2Seq = anon2Html.match(seqRe)?.[1];
      const cookieSeq = cookieHtml.match(seqRe)?.[1];
      const queryWaveSeq = queryWaveHtml.match(seqRe)?.[1];
      expect(anon1Seq).toBeTruthy();
      expect(anon2Seq).toBeTruthy();
      expect(cookieSeq).toBeTruthy();
      expect(queryWaveSeq).toBeTruthy();

      await page.goto(`/t-isg-edge-cases/mixed/${waveSlug}`);
      await page.waitForSelector('body[data-hydrated="true"]', {
        timeout: 20000,
      });
      const waveBrowserSeq1 = await page
        .getByTestId("isge-mixed-page")
        .getAttribute("data-seq");
      expect(waveBrowserSeq1).toBeTruthy();

      if (isProd) {
        const nonQuerySeqs = [anon1Seq, anon2Seq, cookieSeq];
        const queryWasOwnColdRender = !nonQuerySeqs.includes(queryWaveSeq);
        if (queryWasOwnColdRender) {
          expect(
            waveBrowserSeq1,
            "Query-string cold render in concurrent wave must never poison ISG cache"
          ).not.toBe(queryWaveSeq);
        }
        expect(
          nonQuerySeqs,
          "Follow-up clean load must serve a cached non-query render from the wave"
        ).toContain(waveBrowserSeq1);
        await page.reload();
        await page.waitForSelector('body[data-hydrated="true"]', {
          timeout: 20000,
        });
        expect(
          await page.getByTestId("isge-mixed-page").getAttribute("data-seq")
        ).toBe(waveBrowserSeq1);
      }

      guards.assertClean("concurrent-mixed-isg-isolation");
    });
  }
);
