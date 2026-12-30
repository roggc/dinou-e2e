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

async function waitHydrated(page: Page) {
  await page.waitForSelector('body[data-hydrated="true"]', {
    state: "attached",
    timeout: 20000,
  });
}

async function typeDirtyDraft(page: Page, text: string) {
  const input = page.getByTestId("editor-input");
  await input.click();
  await input.fill("");
  await page.keyboard.type(text);
  await expect(page.getByTestId("dirty-state")).toHaveText("dirty");
}

/**
 * Triggers a native page reload and dismisses the resulting `beforeunload`
 * confirmation dialog cleanly across Chromium, Firefox, and WebKit without
 * hanging on a cancelled navigation waiter.
 */
async function triggerReloadAndDismissBeforeUnload(
  page: Page,
  browserName: string
): Promise<string> {
  const dialogHandled = new Promise<string>((resolve, reject) => {
    const onDialog = async (dialog: any) => {
      clearTimeout(timer);
      const type = dialog.type();
      try {
        await dialog.dismiss();
      } catch {}
      resolve(type);
    };
    const timer = setTimeout(() => {
      page.off("dialog", onDialog);
      reject(new Error("Timed out waiting for beforeunload dialog"));
    }, 10000);
    page.once("dialog", onDialog);
  });

  if (browserName === "webkit" || browserName === "firefox") {
    // On Firefox, Playwright's Juggler `page.reload()` bypasses `beforeunload`
    // prompts; on WebKit, `page.reload()` can wait until timeout after dismissal.
    // Scheduling `window.location.reload()` triggers the real native `beforeunload`
    // dialog cleanly across both engines and returns immediately on `dialog.dismiss()`.
    await page.evaluate(() => {
      setTimeout(() => {
        window.location.reload();
      }, 0);
    });
    return await dialogHandled;
  }

  const reloadPromise = page
    .reload({ waitUntil: "domcontentloaded", timeout: 5000 })
    .catch(() => {});
  const dialogType = await dialogHandled;
  // Let Chromium/Firefox settle the aborted reload promise quickly (never block > 120ms)
  await Promise.race([
    reloadPromise,
    new Promise((r) => setTimeout(r, 120)),
  ]);
  return dialogType;
}

test.describe(
  "Unload Guard Recovery & Confirmed pagehide Fetch Aborts (UG-01 through UG-13)",
  () => {
    test.beforeAll(async ({ request }) => {
      if (Boolean(process.env.IS_STATIC_EXPORT)) return;
      await pollUntilReady(request);
    });

    test.beforeEach(async () => {
      test.skip(
        Boolean(process.env.IS_STATIC_EXPORT),
        "Requires live server runtime (Server Functions, PPR resume, API routes)"
      );
    });

    // =========================================================================
    // Group A — Core Bug Fix: Cancelled `beforeunload` Recovery
    // =========================================================================

    test("UG-01: Reload + Cancel -> Click Save (Server Function) works repeatedly", async ({
      page,
      browserName,
    }) => {
      await page.goto("/unload-guard/editor");
      await waitHydrated(page);

      // 1st cycle: type "hello v1", reload + Cancel, click Save
      await typeDirtyDraft(page, "hello v1");
      const dialogType1 = await triggerReloadAndDismissBeforeUnload(
        page,
        browserName
      );
      expect(dialogType1).toBe("beforeunload");

      await expect
        .poll(
          () =>
            page.evaluate(() =>
              Boolean((window as any).__DINOU_STATIC_EXPORT_UNLOADING__)
            ),
          { timeout: 1000 }
        )
        .toBe(false);

      const sfRes1Promise = page.waitForResponse(
        (res) =>
          res.url().includes("/____server_function____") &&
          res.request().method() === "POST",
        { timeout: 15000 }
      );
      await page.getByTestId("save-btn").click();
      const sfRes1 = await sfRes1Promise;
      expect(sfRes1.status()).toBe(200);
      await expect(page.getByTestId("save-status")).toHaveText(
        "Saved: hello v1"
      );

      // 2nd cycle: type "hello v2", reload + Cancel again, click Save
      await typeDirtyDraft(page, "hello v2");
      const dialogType2 = await triggerReloadAndDismissBeforeUnload(
        page,
        browserName
      );
      expect(dialogType2).toBe("beforeunload");

      await expect
        .poll(
          () =>
            page.evaluate(() =>
              Boolean((window as any).__DINOU_STATIC_EXPORT_UNLOADING__)
            ),
          { timeout: 1000 }
        )
        .toBe(false);

      const sfRes2Promise = page.waitForResponse(
        (res) =>
          res.url().includes("/____server_function____") &&
          res.request().method() === "POST",
        { timeout: 15000 }
      );
      await page.getByTestId("save-btn").click();
      const sfRes2 = await sfRes2Promise;
      expect(sfRes2.status()).toBe(200);
      await expect(page.getByTestId("save-status")).toHaveText(
        "Saved: hello v2"
      );
    });

    test("UG-02: Reload + Cancel -> Non-Interactive Server Function Call (0ms Macrotask Recovery)", async ({
      page,
      browserName,
    }) => {
      await page.goto("/unload-guard/editor");
      await waitHydrated(page);

      await typeDirtyDraft(page, "autosave text");
      const dialogType = await triggerReloadAndDismissBeforeUnload(
        page,
        browserName
      );
      expect(dialogType).toBe("beforeunload");

      // Wait ~50ms with ZERO user clicks or keystrokes
      await page.waitForTimeout(50);

      const flagBeforeAnyInteraction = await page.evaluate(() =>
        Boolean((window as any).__DINOU_STATIC_EXPORT_UNLOADING__)
      );
      expect(flagBeforeAnyInteraction).toBe(false);

      const sfResPromise = page.waitForResponse(
        (res) =>
          res.url().includes("/____server_function____") &&
          res.request().method() === "POST",
        { timeout: 15000 }
      );
      const saveResult = await page.evaluate(() =>
        (window as any).__testSaveDraft("autosave text")
      );
      const sfRes = await sfResPromise;
      expect(sfRes.status()).toBe(200);
      expect(saveResult?.savedText).toBe("autosave text");
      await expect(page.getByTestId("save-status")).toHaveText(
        "Saved: autosave text"
      );
    });

    test("UG-03: In-Flight Server Function Survives Cancelled Reload", async ({
      page,
      browserName,
    }) => {
      await page.goto("/unload-guard/editor");
      await waitHydrated(page);

      await typeDirtyDraft(page, "inflight text");

      const failedSfRequests: string[] = [];
      page.on("requestfailed", (req) => {
        if (req.url().includes("/____server_function____")) {
          failedSfRequests.push(
            `${req.method()} ${req.url()} (${req.failure()?.errorText || "failed"})`
          );
        }
      });

      const sfReqStarted = page.waitForRequest(
        (req) =>
          req.url().includes("/____server_function____") &&
          req.method() === "POST",
        { timeout: 15000 }
      );
      const sfResPromise = page.waitForResponse(
        (res) =>
          res.url().includes("/____server_function____") &&
          res.request().method() === "POST",
        { timeout: 15000 }
      );

      await page.getByTestId("slow-save-btn").click();
      await sfReqStarted;
      // Let the 600ms Server Function sit in flight ~100ms before triggering reload
      await page.waitForTimeout(100);

      const dialogType = await triggerReloadAndDismissBeforeUnload(
        page,
        browserName
      );
      expect(dialogType).toBe("beforeunload");

      const sfRes = await sfResPromise;
      expect(sfRes.status()).toBe(200);
      expect(failedSfRequests).toEqual([]);
      await expect(page.getByTestId("save-status")).toHaveText(
        "Saved: inflight text",
        { timeout: 10000 }
      );
    });

    test("UG-04: Client RSC Navigation & <DinouCacheSlot> Refresh After Cancelled Reload", async ({
      page,
      browserName,
    }) => {
      await page.goto("/unload-guard/editor");
      await waitHydrated(page);

      const initialSlotText = await page
        .getByTestId("ug-slot-value")
        .textContent();
      expect(initialSlotText).toMatch(/^slot-tick:\d+$/);

      await typeDirtyDraft(page, "slot-and-nav");
      const dialogType = await triggerReloadAndDismissBeforeUnload(
        page,
        browserName
      );
      expect(dialogType).toBe("beforeunload");

      // Refresh <DinouCacheSlot>
      const slotResPromise = page.waitForResponse(
        (res) => res.url().includes("/____rsc_slot____/unload-guard-slot"),
        { timeout: 15000 }
      );
      await page.getByTestId("refresh-slot-btn").click();
      const slotRes = await slotResPromise;
      expect(slotRes.status()).toBe(200);

      await expect
        .poll(() => page.getByTestId("ug-slot-value").textContent(), {
          timeout: 10000,
        })
        .not.toBe(initialSlotText);

      // Soft client RSC navigation to /unload-guard/other
      await page.evaluate(() => {
        (window as any).__UG_SOFT_NAV_ALIVE__ = true;
      });
      await page.getByTestId("internal-link").click();
      await expect(page).toHaveURL(/\/unload-guard\/other$/);
      await expect(page.getByTestId("unload-guard-other-page")).toBeVisible({
        timeout: 15000,
      });
      const preservedWindow = await page.evaluate(
        () => (window as any).__UG_SOFT_NAV_ALIVE__ === true
      );
      expect(preservedWindow).toBe(true);
    });

    test("UG-05: External Link (window.location.assign via navigate) + Cancel", async ({
      page,
      browserName,
    }) => {
      await page.goto("/unload-guard/editor");
      await waitHydrated(page);

      await typeDirtyDraft(page, "ext-nav-cancel");

      if (browserName === "webkit") {
        // In Playwright WebKit, cross-origin process-swap navigation to an unreachable
        // .invalid host aborts before emitting a Playwright `dialog` event, while
        // `client.jsx`'s external `navigate()` branch STILL invokes `markTentativeUnload("navigation")`
        // + `window.location.assign(...)`. Verify BOTH:
        // (1) clicking external-link invokes `markTentativeUnload("navigation")` and recovers cleanly;
        // (2) same-origin hard navigation (`window.location.assign`) fires real `beforeunload` dialog + cancel!
        await page.getByTestId("external-link").click();
        await page.waitForTimeout(80);
        expect(new URL(page.url()).pathname).toBe("/unload-guard/editor");

        // Trigger real WebKit `beforeunload` dialog via hard navigation + cancel
        const dialogHandled = new Promise<string>((resolve, reject) => {
          const onDialog = async (dialog: any) => {
            clearTimeout(timer);
            const type = dialog.type();
            await dialog.dismiss();
            resolve(type);
          };
          const timer = setTimeout(() => {
            page.off("dialog", onDialog);
            reject(
              new Error(
                "Timed out waiting for WebKit hard-nav beforeunload dialog"
              )
            );
          }, 10000);
          page.once("dialog", onDialog);
        });
        await page.getByTestId("hard-nav-link").click();
        expect(await dialogHandled).toBe("beforeunload");
      } else {
        const dialogHandled = new Promise<string>((resolve, reject) => {
          const onDialog = async (dialog: any) => {
            clearTimeout(timer);
            const type = dialog.type();
            await dialog.dismiss();
            resolve(type);
          };
          const timer = setTimeout(() => {
            page.off("dialog", onDialog);
            reject(
              new Error(
                "Timed out waiting for external-link beforeunload dialog"
              )
            );
          }, 10000);
          page.once("dialog", onDialog);
        });

        await page.getByTestId("external-link").click();
        expect(await dialogHandled).toBe("beforeunload");
      }

      expect(new URL(page.url()).pathname).toBe("/unload-guard/editor");
      await expect
        .poll(
          () =>
            page.evaluate(() =>
              Boolean((window as any).__DINOU_STATIC_EXPORT_UNLOADING__)
            ),
          { timeout: 1000 }
        )
        .toBe(false);

      const sfResPromise = page.waitForResponse(
        (res) =>
          res.url().includes("/____server_function____") &&
          res.request().method() === "POST",
        { timeout: 15000 }
      );
      await page.getByTestId("save-btn").click();
      const sfRes = await sfResPromise;
      expect(sfRes.status()).toBe(200);
      await expect(page.getByTestId("save-status")).toHaveText(
        "Saved: ext-nav-cancel"
      );
    });

    test("UG-06: Legacy window.onbeforeunload, Legacy e.returnValue (no preventDefault) & Capture-Phase Synchronous Reset", async ({
      page,
      browserName,
    }) => {
      // 1. Legacy window.onbeforeunload (Chromium, Firefox, WebKit)
      await page.goto("/unload-guard/editor?mode=legacy-onbeforeunload");
      await waitHydrated(page);
      await typeDirtyDraft(page, "legacy-onbu");

      const dialogType1 = await triggerReloadAndDismissBeforeUnload(
        page,
        browserName
      );
      expect(dialogType1).toBe("beforeunload");

      const sfRes1Promise = page.waitForResponse(
        (res) =>
          res.url().includes("/____server_function____") &&
          res.request().method() === "POST",
        { timeout: 15000 }
      );
      await page.getByTestId("save-btn").click();
      const sfRes1 = await sfRes1Promise;
      expect(sfRes1.status()).toBe(200);
      await expect(page.getByTestId("save-status")).toHaveText(
        "Saved: legacy-onbu"
      );

      // Clean legacy handler before navigating to next sub-case
      await page.evaluate(() => {
        window.onbeforeunload = null;
      });

      // 2. Legacy e.returnValue = "Unsaved changes" without e.preventDefault() (Chromium, Firefox, WebKit)
      await page.goto("/unload-guard/editor?mode=legacy-returnvalue");
      await waitHydrated(page);
      await typeDirtyDraft(page, "legacy-rv");

      const dialogType2 = await triggerReloadAndDismissBeforeUnload(
        page,
        browserName
      );
      expect(dialogType2).toBe("beforeunload");

      const sfRes2Promise = page.waitForResponse(
        (res) =>
          res.url().includes("/____server_function____") &&
          res.request().method() === "POST",
        { timeout: 15000 }
      );
      await page.getByTestId("save-btn").click();
      const sfRes2 = await sfRes2Promise;
      expect(sfRes2.status()).toBe(200);
      await expect(page.getByTestId("save-status")).toHaveText(
        "Saved: legacy-rv"
      );

      // 3. Synchronous capture-phase pointerdown/click recovery BEFORE React onClick
      //    (models legacy Chromium e.returnValue = "" / un-detectable prompt where flag stays true past 0ms tick!)
      await page.goto("/unload-guard/editor?mode=none");
      await waitHydrated(page);
      await typeDirtyDraft(page, "capture-sync-reset");

      await page.evaluate(() => {
        (window as any).__DINOU_UNLOAD_CTRL__.markTentative("beforeunload", {
          defaultPrevented: false,
          returnValue: "",
        });
      });
      // Confirm 0ms macrotask did NOT clear it (still true at ~30ms, well before 2000ms fallback)
      await page.waitForTimeout(30);
      const stillTrueBeforeClick = await page.evaluate(() =>
        Boolean((window as any).__DINOU_STATIC_EXPORT_UNLOADING__)
      );
      expect(stillTrueBeforeClick).toBe(true);

      // Clicking Save MUST synchronously clear flag in capture phase BEFORE React onClick invokes Server Function!
      const sfRes3Promise = page.waitForResponse(
        (res) =>
          res.url().includes("/____server_function____") &&
          res.request().method() === "POST",
        { timeout: 15000 }
      );
      await page.getByTestId("save-btn").click();
      const sfRes3 = await sfRes3Promise;
      expect(sfRes3.status()).toBe(200);
      await expect(page.getByTestId("save-status")).toHaveText(
        "Saved: capture-sync-reset"
      );
    });

    test("UG-07: Error Boundary & Runtime Error Reporting Not Suppressed After Cancel", async ({
      page,
      browserName,
    }) => {
      await page.goto("/unload-guard/editor");
      await waitHydrated(page);

      await typeDirtyDraft(page, "error-boundary-check");
      const dialogType = await triggerReloadAndDismissBeforeUnload(
        page,
        browserName
      );
      expect(dialogType).toBe("beforeunload");

      await expect
        .poll(
          () =>
            page.evaluate(() =>
              Boolean((window as any).__DINOU_STATIC_EXPORT_UNLOADING__)
            ),
          { timeout: 1000 }
        )
        .toBe(false);

      // 1. Uncaught async rejection must fire `pageerror` instead of being swallowed by unhandledrejection
      const rejectionErrPromise = page.waitForEvent("pageerror", {
        predicate: (err) =>
          String(err?.message || err).includes("UG_UNHANDLED_REJECTION_PROBE"),
        timeout: 10000,
      });
      await page.evaluate(() => {
        setTimeout(() => {
          Promise.reject(new Error("UG_UNHANDLED_REJECTION_PROBE"));
        }, 0);
      });
      const rejectionErr = await rejectionErrPromise;
      expect(String(rejectionErr?.message || rejectionErr)).toContain(
        "UG_UNHANDLED_REJECTION_PROBE"
      );

      // 2. Render error caught by route error.tsx / SlotErrorBoundary renders fallback UI (not blank null)
      await page.getByTestId("throw-error-btn").click();
      await expect(page.getByTestId("ug-error-boundary")).toBeVisible({
        timeout: 15000,
      });
      await expect(page.getByTestId("ug-error-message")).toContainText(
        "UNLOAD_GUARD_RENDER_BOOM"
      );
    });

    // =========================================================================
    // Group B — Non-Navigating Responses & Capture Listener Hygiene
    // =========================================================================

    test("UG-08: Content-Disposition: attachment Download (Without download Attr)", async ({
      page,
    }) => {
      await page.goto("/unload-guard/editor?mode=none");
      await waitHydrated(page);
      await typeDirtyDraft(page, "after-download");

      // Sub-case A: Download completes -> immediate Save click succeeds via capture-phase interaction reset
      const [download1] = await Promise.all([
        page.waitForEvent("download", { timeout: 15000 }),
        page.getByTestId("download-link").click(),
      ]);
      expect(download1.suggestedFilename()).toBe("test.txt");
      await download1.cancel().catch(() => {});

      const sfRes1Promise = page.waitForResponse(
        (res) =>
          res.url().includes("/____server_function____") &&
          res.request().method() === "POST",
        { timeout: 15000 }
      );
      await page.getByTestId("save-btn").click();
      const sfRes1 = await sfRes1Promise;
      expect(sfRes1.status()).toBe(200);
      await expect(page.getByTestId("save-status")).toHaveText(
        "Saved: after-download"
      );

      // Sub-case B: Repeat download and wait 2200ms with ZERO clicks -> 2000ms fallback resets flag
      const [download2] = await Promise.all([
        page.waitForEvent("download", { timeout: 15000 }),
        page.getByTestId("download-link").click(),
      ]);
      expect(download2.suggestedFilename()).toBe("test.txt");
      await download2.cancel().catch(() => {});

      await page.waitForTimeout(2250);
      const flagAfterFallback = await page.evaluate(() =>
        Boolean((window as any).__DINOU_STATIC_EXPORT_UNLOADING__)
      );
      expect(flagAfterFallback).toBe(false);

      const sfRes2Promise = page.waitForResponse(
        (res) =>
          res.url().includes("/____server_function____") &&
          res.request().method() === "POST",
        { timeout: 15000 }
      );
      const timerSave = await page.evaluate(() =>
        (window as any).__testSaveDraft("after-download-fallback")
      );
      const sfRes2 = await sfRes2Promise;
      expect(sfRes2.status()).toBe(200);
      expect(timerSave?.savedText).toBe("after-download-fallback");
    });

    test("UG-09: No Duplicate Listeners & Single Controller Contract (SSR & PPR)", async ({
      page,
      request,
    }) => {
      for (const routePath of [
        "/unload-guard/editor",
        "/unload-guard/ppr-stream?delayMs=50",
      ]) {
        const res = await request.get(routePath, {
          headers: { Accept: "text/html" },
        });
        expect(res.status()).toBe(200);
        const html = await res.text();
        expect(html).toContain("__DINOU_UNLOAD_CTRL__");
        expect(html).toContain("__DINOU_UNLOAD_GUARD__");
        const ctrlIdx = html.indexOf("__DINOU_UNLOAD_CTRL__");
        const mainIdx = html.search(/<script\b[^>]*\bsrc="\/(?:runtime|main)/i);
        if (mainIdx !== -1) {
          expect(ctrlIdx).toBeLessThan(mainIdx);
        }

        await page.goto(routePath);
        await waitHydrated(page);
        const contract = await page.evaluate(() => {
          const ctrl = (window as any).__DINOU_UNLOAD_CTRL__;
          return {
            guard: (window as any).__DINOU_UNLOAD_GUARD__,
            hasCtrl: Boolean(ctrl),
            markTentative: typeof ctrl?.markTentative,
            markConfirmed: typeof ctrl?.markConfirmed,
            reset: typeof ctrl?.reset,
            onConfirmedUnload: typeof ctrl?.onConfirmedUnload,
            unloading: Boolean((window as any).__DINOU_STATIC_EXPORT_UNLOADING__),
          };
        });
        expect(contract).toEqual({
          guard: 1,
          hasCtrl: true,
          markTentative: "function",
          markConfirmed: "function",
          reset: "function",
          onConfirmedUnload: "function",
          unloading: false,
        });
      }
    });

    // =========================================================================
    // Group C — Confirmed `pagehide` & bfcache Restore (`pageshow`)
    // =========================================================================

    test("UG-10: Confirmed pagehide Aborts In-Flight Server Functions & Client Fetches Cleanly", async ({
      page,
    }) => {
      const pageErrors: string[] = [];
      const payloadErrorPosts: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("request", (req) => {
        if (
          req.url().includes("/____rsc_payload_error____") &&
          req.method() === "POST"
        ) {
          payloadErrorPosts.push(req.url());
        }
      });

      await page.goto("/unload-guard/editor?mode=none");
      await waitHydrated(page);
      await typeDirtyDraft(page, "abort-on-pagehide");

      const sfReqStarted = page.waitForRequest(
        (req) =>
          req.url().includes("/____server_function____") &&
          req.method() === "POST",
        { timeout: 15000 }
      );
      await page.getByTestId("slow-save-btn").click();
      await sfReqStarted;
      await page.waitForTimeout(100);

      await Promise.all([
        page.waitForURL(/\/unload-guard\/other$/, { timeout: 15000 }),
        page.evaluate(() => {
          window.location.href = "/unload-guard/other";
        }),
      ]);
      await waitHydrated(page);
      await expect(page.getByTestId("unload-guard-other-page")).toBeVisible();
      await page.waitForTimeout(250);

      expect(pageErrors).toEqual([]);
      expect(payloadErrorPosts).toEqual([]);
    });

    test("UG-11: bfcache Restore (pageshow persisted: true/false) + Repeated Unload Preserves Hooks", async ({
      page,
    }) => {
      await page.goto("/unload-guard/editor?mode=none");
      await waitHydrated(page);
      await typeDirtyDraft(page, "bfcache-recovered");

      // Part A: Deterministic synthetic PageTransitionEvent lifecycle (dev + prod, all engines)
      const phase1 = await page.evaluate(() => {
        const ctrl = (window as any).__DINOU_UNLOAD_CTRL__;
        (window as any).__UG_PROBE_HOOK_CALLS__ = 0;
        ctrl.onConfirmedUnload(() => {
          (window as any).__UG_PROBE_HOOK_CALLS__ += 1;
        });

        // 1. pageshow(persisted=false) during tentative unload must NOT prematurely clear the flag
        ctrl.markTentative("navigation");
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: false })
        );
        const flagAfterNonPersistedDuringTentative = Boolean(
          (window as any).__DINOU_STATIC_EXPORT_UNLOADING__
        );
        ctrl.reset();

        // 2. Confirmed pagehide sets flag=true and invokes registered hooks
        window.dispatchEvent(
          new PageTransitionEvent("pagehide", { persisted: true })
        );
        const flagAfterPagehide = Boolean(
          (window as any).__DINOU_STATIC_EXPORT_UNLOADING__
        );
        const hooksAfter1stPagehide = (window as any).__UG_PROBE_HOOK_CALLS__;

        // 3. pageshow(persisted=false) after confirmed pagehide must NOT reset
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: false })
        );
        const flagAfterNonPersistedPostConfirm = Boolean(
          (window as any).__DINOU_STATIC_EXPORT_UNLOADING__
        );

        // 4. bfcache restore: pageshow(persisted=true) resets flag to false
        window.dispatchEvent(
          new PageTransitionEvent("pageshow", { persisted: true })
        );
        const flagAfterBfcacheRestore = Boolean(
          (window as any).__DINOU_STATIC_EXPORT_UNLOADING__
        );

        return {
          flagAfterNonPersistedDuringTentative,
          flagAfterPagehide,
          hooksAfter1stPagehide,
          flagAfterNonPersistedPostConfirm,
          flagAfterBfcacheRestore,
        };
      });

      expect(phase1).toEqual({
        flagAfterNonPersistedDuringTentative: true,
        flagAfterPagehide: true,
        hooksAfter1stPagehide: 1,
        flagAfterNonPersistedPostConfirm: true,
        flagAfterBfcacheRestore: false,
      });

      // Server Function succeeds (200) after bfcache restore
      const sfResPromise = page.waitForResponse(
        (res) =>
          res.url().includes("/____server_function____") &&
          res.request().method() === "POST",
        { timeout: 15000 }
      );
      await page.getByTestId("save-btn").click();
      const sfRes = await sfResPromise;
      expect(sfRes.status()).toBe(200);
      await expect(page.getByTestId("save-status")).toHaveText(
        "Saved: bfcache-recovered"
      );

      // Start an in-flight slow Server Function and trigger a 2nd pagehide ->
      // registered hooks MUST survive bfcache restore (hooks.slice()) and abort active controllers!
      const sfSlowFailedPromise = page.waitForEvent("requestfailed", {
        predicate: (req) => req.url().includes("/____server_function____"),
        timeout: 10000,
      });
      const sfSlowStarted = page.waitForRequest(
        (req) =>
          req.url().includes("/____server_function____") &&
          req.method() === "POST",
        { timeout: 15000 }
      );
      await page.getByTestId("slow-save-btn").click();
      await sfSlowStarted;
      await page.waitForTimeout(80);

      const hooksAfter2ndPagehide = await page.evaluate(() => {
        window.dispatchEvent(
          new PageTransitionEvent("pagehide", { persisted: false })
        );
        return (window as any).__UG_PROBE_HOOK_CALLS__;
      });
      expect(hooksAfter2ndPagehide).toBe(2);
      const abortedReq = await sfSlowFailedPromise;
      expect(abortedReq.url()).toContain("/____server_function____");

      // Part B: Real goBack() flow in production (cacheable routes without no-store / HMR sockets)
      if (isProd) {
        await page.goto("/unload-guard/editor?mode=none&bfcache=1");
        await waitHydrated(page);
        await typeDirtyDraft(page, "real-goback-prod");

        await Promise.all([
          page.waitForURL(/\/unload-guard\/other$/, { timeout: 15000 }),
          page.evaluate(() => {
            window.location.href = "/unload-guard/other";
          }),
        ]);
        await waitHydrated(page);

        await page.goBack({ waitUntil: "domcontentloaded" });
        await waitHydrated(page);
        await expect(page.getByTestId("editor-root")).toBeVisible();

        const flagAfterGoBack = await page.evaluate(() =>
          Boolean((window as any).__DINOU_STATIC_EXPORT_UNLOADING__)
        );
        expect(flagAfterGoBack).toBe(false);

        const sfBackResPromise = page.waitForResponse(
          (res) =>
            res.url().includes("/____server_function____") &&
            res.request().method() === "POST",
          { timeout: 15000 }
        );
        await page.getByTestId("save-btn").click();
        const sfBackRes = await sfBackResPromise;
        expect(sfBackRes.status()).toBe(200);
      }
    });

    // =========================================================================
    // Group D — Mandatory Non-Regression Checks (`#72` & `#Z3`)
    // =========================================================================

    test("UG-12: Check #72 Non-Regression — Pre-Hydration Click During Streaming PPR", async ({
      page,
    }) => {
      const pageErrors: string[] = [];
      const hydrationErrors: string[] = [];
      const payloadErrorPosts: string[] = [];

      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("console", (msg) => {
        const txt = msg.text();
        if (
          (msg.type() === "error" || msg.type() === "warning") &&
          /hydrat|didn't match|did not match|#418|#419|#422|#423|#425/i.test(txt)
        ) {
          hydrationErrors.push(txt);
        }
      });
      page.on("request", (req) => {
        if (
          req.url().includes("/____rsc_payload_error____") &&
          req.method() === "POST"
        ) {
          payloadErrorPosts.push(req.url());
        }
      });

      // Delay main.js slightly so click is guaranteed to fire BEFORE hydration installs __DINOU_ROUTER_NAVIGATE__
      const mainDelayRoute = async (route: any) => {
        await new Promise((r) => setTimeout(r, 450));
        try {
          await route.continue();
        } catch {}
      };
      await page.route("**/main*.js*", mainDelayRoute);

      try {
        await page.goto("/unload-guard/ppr-stream?delayMs=1000&tag=ug12", {
          waitUntil: "commit",
        });
        await expect(page.getByTestId("ppr-nav-link")).toBeVisible({
          timeout: 15000,
        });
        await expect(page.getByTestId("ppr-hole-fallback")).toBeVisible({
          timeout: 5000,
        });

        await Promise.all([
          page.waitForURL(/\/unload-guard\/other$/, { timeout: 15000 }),
          page.getByTestId("ppr-nav-link").click(),
        ]);
      } finally {
        await page.unroute("**/main*.js*", mainDelayRoute);
      }

      await waitHydrated(page);
      await expect(page.getByTestId("unload-guard-other-page")).toBeVisible();

      // Confirm target page is interactive and wait past the aborted PPR hole duration
      await page.getByTestId("other-sf-btn").click();
      await expect(page.getByTestId("other-sf-result")).toContainText(
        "ok:other-ping:",
        { timeout: 15000 }
      );
      await page.waitForTimeout(300);

      expect(payloadErrorPosts).toEqual([]);
      expect(pageErrors).toEqual([]);
      expect(hydrationErrors).toEqual([]);
    });

    test("UG-13: Check #Z3 Non-Regression — Un-Prompted Hard Reload to Slow TTFB Route", async ({
      page,
    }) => {
      const pageErrors: string[] = [];
      const payloadErrorPosts: string[] = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      page.on("request", (req) => {
        if (
          req.url().includes("/____rsc_payload_error____") &&
          req.method() === "POST"
        ) {
          payloadErrorPosts.push(req.url());
        }
      });

      await page.goto("/unload-guard/editor?mode=none");
      await waitHydrated(page);
      await typeDirtyDraft(page, "unprompted-slow-target");

      const sfReqStarted = page.waitForRequest(
        (req) =>
          req.url().includes("/____server_function____") &&
          req.method() === "POST",
        { timeout: 15000 }
      );
      await page.getByTestId("slow-save-btn").click();
      await sfReqStarted;
      await page.waitForTimeout(60);

      // Navigate un-prompted to /unload-guard/slow-target (400ms server TTFB)
      // and capture window.__DINOU_STATIC_EXPORT_UNLOADING__ at t=50ms (after 0ms tick, before 400ms pagehide)
      await Promise.all([
        page.waitForURL(/\/unload-guard\/slow-target$/, { timeout: 15000 }),
        page.evaluate(() => {
          sessionStorage.removeItem("__ug13_flag_at_50ms");
          setTimeout(() => {
            sessionStorage.setItem(
              "__ug13_flag_at_50ms",
              String(Boolean((window as any).__DINOU_STATIC_EXPORT_UNLOADING__))
            );
          }, 50);
          window.location.href = "/unload-guard/slow-target";
        }),
      ]);

      await waitHydrated(page);
      await expect(page.getByTestId("slow-target-page")).toBeVisible();

      const flagAt50ms = await page.evaluate(() =>
        sessionStorage.getItem("__ug13_flag_at_50ms")
      );
      expect(
        flagAt50ms,
        "Un-prompted navigation must keep __DINOU_STATIC_EXPORT_UNLOADING__ === true at t=50ms (must NOT prematurely reset at 0ms/4ms!)"
      ).toBe("true");

      const flagOnNewPage = await page.evaluate(() =>
        Boolean((window as any).__DINOU_STATIC_EXPORT_UNLOADING__)
      );
      expect(flagOnNewPage).toBe(false);

      expect(payloadErrorPosts).toEqual([]);
      expect(pageErrors).toEqual([]);
    });
  }
);
