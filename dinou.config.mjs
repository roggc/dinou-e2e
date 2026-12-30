// dinou.config.mjs
// Configuration and Plugins for Dinou v7
import { defineConfig } from "dinou/config";
import {
  getContext,
  revalidateTag,
  revalidatePath,
  revalidateLayout,
  revalidatePage,
} from "dinou/server";
import { ALIAS_EXACT_SETTINGS } from "@alias-exact-cfg";
import { createE2ETPluginsSuite } from "@/_plugins/t-plugins-suite";

export default defineConfig({
  assetExtensions: ["glb", ".gltf", "HDR"],
  setupFiles: ["@/_plugins/user-setup"],
  plugins: [
    ...createE2ETPluginsSuite("v1"),
    {
      name: "e2e-auth-and-webhook-plugin",
      async onRequest(request, context) {
        const url = new URL(request.url);

        context.aliasConfigProbe = ALIAS_EXACT_SETTINGS.configPluginTag;

        if (url.pathname.startsWith("/t-env-vars")) {
          const alsCtx = getContext();
          context.envPluginProbe = {
            hasContextEnv: Boolean(context?.env),
            hasAlsEnv: Boolean(alsCtx?.env),
            alsMatchesPluginEnv: Boolean(
              context?.env?.E2E_ENV_PRIVATE_SECRET &&
                alsCtx?.env?.E2E_ENV_PRIVATE_SECRET ===
                  context.env.E2E_ENV_PRIVATE_SECRET
            ),
            hierarchyFromPlugin:
              context?.env?.E2E_ENV_HIERARCHY_MODE ?? "missing",
          };
        }

        // 1. Webhook endpoint: Intercepts request and responds directly without React/RSC
        if (url.pathname === "/api/webhook") {
          return Response.json({
            status: "success",
            source: "dinou-plugin-webhook",
            method: request.method,
            timestamp: 123456789,
          });
        }

        // 1b. Phase 6 Stage 6 (#84) Surface B: Revalidation webhook outside React render
        if (url.pathname === "/api/cube-webhook" && request.method === "POST") {
          let body = {};
          try {
            body = await request.json();
          } catch {}
          const op = String(body?.op || "");
          const target = String(body?.target || "");
          if (op === "tag") {
            await revalidateTag(target);
          } else if (op === "path") {
            await revalidatePath(target);
          } else if (op === "layout") {
            const ok = await revalidateLayout(target);
            return Response.json({ ok, op, target, source: "cube-webhook" });
          } else if (op === "page") {
            await revalidatePage(target);
          } else {
            return Response.json({ ok: false, error: "unknown-op" }, { status: 400 });
          }
          return Response.json({ ok: true, op, target, source: "cube-webhook" });
        }

        // 1c. Phase 8 Stage 3 (#89): Scoped custom response headers for HTTP HEAD & Header Preservation tests
        if (
          url.pathname.startsWith("/t-3d-cube/http-head-headers") ||
          url.pathname.startsWith("/____rsc_page____/t-3d-cube/http-head-headers") ||
          url.pathname.startsWith("/____rsc_layout____/t-3d-cube/http-head-headers") ||
          url.pathname.startsWith("/____rsc_slot____/hh-")
        ) {
          context.res.setHeader("X-Cube-Plugin", "plugin-ok");
          if (
            url.pathname === "/t-3d-cube/http-head-headers/static-page" ||
            url.pathname === "/t-3d-cube/http-head-headers/static-page/"
          ) {
            context.res.setHeader(
              "Cache-Control",
              "public, max-age=60, stale-while-revalidate=300"
            );
            context.res.setHeader("Vary", "Accept-Encoding");
          } else if (
            url.pathname === "/t-3d-cube/http-head-headers/pure-ppr" ||
            url.pathname === "/t-3d-cube/http-head-headers/pure-ppr/"
          ) {
            context.res.setHeader(
              "Cache-Control",
              "public, max-age=45, stale-while-revalidate=120"
            );
            context.res.setHeader("X-Cube-Ppr-Plugin", "ppr-plugin-ok");
          }
        }

        // 2. Protected middleware route: Returns 401 if missing valid token
        if (url.pathname === "/api/protected") {
          const auth = request.headers.get("authorization");
          if (auth !== "Bearer dinou-secret-token") {
            return Response.json(
              { error: "Unauthorized by Dinou Plugin" },
              { status: 401 }
            );
          }
          return Response.json({
            status: "authorized",
            user: "admin",
          });
        }

        // 3. Context enrichment: Attaches user authentication data to context
        // Accessible across Server Components and Server Functions via getContext()
        const customUserName = request.headers.get("x-test-user");
        if (customUserName) {
          context.user = {
            name: customUserName,
            role: "tester",
            authenticated: true,
          };
        } else {
          context.user = {
            name: "Dinou Guest",
            role: "visitor",
            authenticated: false,
          };
        }
      },
    },
    {
      name: "z103-mw-auth-gate",
      onRequest(request, rootContext) {
        const reqUrl = new URL(request.url);
        const rawPath = reqUrl.pathname;
        const logicalPath = rootContext?.req?.path || rawPath;
        const rawCookie = request.headers.get("cookie") || "";
        const isAuthed = /(?:^|;\s*)z103_auth=valid-session-103(?:;|$)/.test(rawCookie);

        // 1. Hard-deny 401 API/route endpoint
        if (logicalPath === "/z103-mw-gate/api-denied") {
          if (!isAuthed) {
            return new Response("Z103_ACCESS_DENIED", { status: 401 });
          }
          return Response.json({ ok: true, secret: "Z103_API_SECRET_OK" });
        }

        // 2. Block unauthenticated Server Function POSTs originating from /protected
        if (rawPath === "/____server_function____" && request.method === "POST") {
          const referer = request.headers.get("referer") || "";
          let refPath = "";
          try {
            refPath = new URL(referer).pathname;
          } catch {}
          if (refPath.startsWith("/z103-mw-gate/protected") && !isAuthed) {
            return Response.json({ error: "unauthorized" }, { status: 401 });
          }
          return;
        }

        // 3. Auth gate on /protected (covers BOTH Direct SSR and /____rsc_page____ / /____rsc_layout____!)
        if (logicalPath.startsWith("/z103-mw-gate/protected") && !isAuthed) {
          const headers = new Headers({
            Location: "/z103-mw-gate/login?from=protected",
            "Cache-Control": "no-store, no-cache, must-revalidate",
          });
          headers.append("Set-Cookie", "z103_gate_reason=unauth; Path=/");
          return new Response("", { status: 302, headers });
        }
      },
    },
    {
      name: "e2e-104-sse-stream",
      onRequest(request) {
        const pathname = new URL(request.url).pathname;
        if (pathname !== "/api/z104-sse" || request.method !== "GET") {
          return;
        }
        const stateSym = Symbol.for("dinou.e2e.104.state.v1");
        if (!globalThis[stateSym]) {
          globalThis[stateSym] = {
            z104PingCount: 0,
            z104SseTicksProduced: 0,
            z104SseCancelCalled: false,
            z104SseSignalAborted: false,
          };
        }
        const runState = globalThis[stateSym];
        const encoder = new TextEncoder();
        let timer = null;
        let closed = false;
        let tick = 0;

        const stopTimer = () => {
          closed = true;
          if (timer !== null) {
            clearInterval(timer);
            timer = null;
          }
        };

        const onSignalAbort = () => {
          if (globalThis[stateSym] === runState) {
            runState.z104SseSignalAborted = true;
          }
          stopTimer();
        };

        if (request.signal) {
          if (request.signal.aborted) {
            onSignalAbort();
          } else {
            request.signal.addEventListener("abort", onSignalAbort, { once: true });
          }
        }

        const stream = new ReadableStream({
          start(controller) {
            const emitTick = () => {
              if (closed) return;
              if (globalThis[stateSym] !== runState) {
                stopTimer();
                try {
                  controller.close();
                } catch {}
                return;
              }
              tick += 1;
              runState.z104SseTicksProduced = tick;
              try {
                controller.enqueue(encoder.encode(`data: {"tick":${tick}}\n\n`));
              } catch {
                stopTimer();
                return;
              }
              if (tick >= 40) {
                stopTimer();
                try {
                  controller.close();
                } catch {}
              }
            };
            emitTick();
            timer = setInterval(emitTick, 80);
          },
          cancel() {
            if (globalThis[stateSym] === runState) {
              runState.z104SseCancelCalled = true;
            }
            stopTimer();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            "X-Accel-Buffering": "no",
          },
        });
      },
    },
    {
      name: "e2e-105-csp-nonce",
      onRequest(request, rootContext) {
        const logicalPath = rootContext?.req?.path || new URL(request.url).pathname;
        if (!logicalPath.startsWith("/e2e-105/csp-nonce")) {
          return;
        }
        const bytes = new Uint8Array(16);
        crypto.getRandomValues(bytes);
        let bin = "";
        for (let i = 0; i < bytes.length; i += 1) {
          bin += String.fromCharCode(bytes[i]);
        }
        const nonce = btoa(bin);
        const csp = `default-src 'self'; script-src 'self' 'nonce-${nonce}' 'strict-dynamic'; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'self';`;
        rootContext?.res?.setHeader?.("Content-Security-Policy", csp);
      },
    },
    {
      name: "e2e-rewrite-router",
      onRequest(request, context) {
        const p = context?.req?.path || new URL(request.url).pathname;
        if (!p.startsWith("/t-rewrite")) {
          return;
        }
        if (p === "/t-rewrite/shop") {
          const cookie = request.headers.get("cookie") || "";
          const variant = /(?:^|;\s*)t_rw_ab=beta(?:;|$)/.test(cookie)
            ? "beta"
            : "alpha";
          context.rewrite(`/t-rewrite/internal/${variant}`);
          return;
        }
        if (p === "/t-rewrite/landing") {
          context.rewrite("/t-rewrite/bare/landing");
          return;
        }
        if (p === "/t-rewrite/q-merge") {
          context.rewrite("/t-rewrite/qtarget?source=rw&sort=desc", {
            query: "merge",
          });
          return;
        }
        if (p === "/t-rewrite/q-replace") {
          context.rewrite("/t-rewrite/qtarget?source=rw&sort=desc", {
            query: "replace",
          });
          return;
        }
        if (p === "/t-rewrite/q-preserve") {
          context.rewrite("/t-rewrite/qtarget?source=rw&sort=desc", {
            query: "preserve",
          });
          return;
        }
        if (p === "/t-rewrite/gone") {
          context.rewrite("/t-rewrite/status-ok", { status: 410 });
          return;
        }
        if (p === "/t-rewrite/sentinel") {
          return context.rewrite("/t-rewrite/sentinel-dest");
        }
        if (p === "/t-rewrite/chained-guard") {
          context.rewrite("/t-rewrite/protected");
          return;
        }
      },
    },
    {
      name: "e2e-rewrite-downstream",
      onRequest(request, context) {
        const p = context?.req?.path || new URL(request.url).pathname;
        if (!p.startsWith("/t-rewrite/")) {
          return;
        }
        if (p === "/t-rewrite/sentinel-dest" || p === "/t-rewrite/protected") {
          context.res.setHeader("X-T-Rewrite-Downstream", "1");
        }
        if (p === "/t-rewrite/protected") {
          const cookie = request.headers.get("cookie") || "";
          if (!/(?:^|;\s*)t_rw_auth=ok(?:;|$)/.test(cookie)) {
            return new Response("", {
              status: 302,
              headers: { Location: "/t-rewrite/login" },
            });
          }
        }
      },
    },
    {
      name: "e2e-unload-guard-routes",
      onRequest(request, context) {
        const reqUrl = new URL(request.url);
        const p = context?.req?.path || reqUrl.pathname;
        if (p === "/api/unload-guard/download") {
          return new Response("hello", {
            status: 200,
            headers: {
              // Use application/octet-stream (not text/plain) to avoid Linux WebKit bug
              // microsoft/playwright#43763 where text/plain ignores Content-Disposition: attachment.
              "Content-Type": "application/octet-stream",
              "Content-Disposition": 'attachment; filename="test.txt"',
              "Cache-Control": "no-store",
            },
          });
        }
        const isDev =
          Boolean(globalThis.__DINOU_DEV__) ||
          (typeof process !== "undefined" &&
            (process.env?.DINOU_DEV === "true" ||
              process.env?.NODE_ENV === "development"));
        if (
          !isDev &&
          !context?.req?.isRscRequest &&
          (p === "/unload-guard/other" ||
            p === "/unload-guard/other/" ||
            ((p === "/unload-guard/editor" || p === "/unload-guard/editor/") &&
              reqUrl.searchParams.get("bfcache") === "1"))
        ) {
          context?.res?.setHeader?.("Cache-Control", "public, max-age=60");
        }
      },
    },
  ],
});
