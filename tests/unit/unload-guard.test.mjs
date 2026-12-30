// tests/unit/unload-guard.test.mjs
// Unit & AOT integration regression suite for Dinou cancelled-`beforeunload`
// unload-guard recovery & confirmed `pagehide` fetch aborts (ww-dinou-fixed-3.md):
//   1. State-machine invariants for BOTH `ensureUnloadGuard()` and `INLINE_UNLOAD_GUARD_SCRIPT`
//      (single controller, 0ms prompt detection, capture-phase interaction recovery,
//       2000ms fallback timer, un-prompted navigation protection, confirmed `pagehide`
//       hook execution, bfcache `pageshow` reset + hook preservation, `persisted: false` guard)
//   2. Pre-hydration click listener filtering in `INLINE_UNLOAD_GUARD_SCRIPT`
//   3. Cross-module parity contracts across `client.jsx`, `client-webpack.jsx`,
//      `server-function-proxy.js`, `server-function-proxy-webpack.js`,
//      `client-redirect.jsx`, `handler.js`, and `ppr-runtime.js`
//   4. Compiled Node AOT build & PPR shell upgrade path verification
//      (`.dinou/dist2/**/shell.html` & `index.html` emit `__DINOU_UNLOAD_CTRL__`,
//       and stale shells lacking `__DINOU_UNLOAD_CTRL__` auto-upgrade on PPR resume)

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function resolveDinouRoot() {
  const candidates = [
    path.resolve(REPO_ROOT, "dinou"),
    path.resolve(REPO_ROOT, "node_modules/dinou/dinou"),
    path.resolve(REPO_ROOT, "node_modules/dinou"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "cli.js"))) return c;
  }
  throw new Error("Could not locate dinou root directory");
}

const DINOU_ROOT = resolveDinouRoot();
const CLI_PATH = path.join(DINOU_ROOT, "cli.js");

const unloadGuardMod = await import(
  pathToFileURL(path.join(DINOU_ROOT, "core", "unload-guard.js")).href
);
const {
  INLINE_UNLOAD_GUARD_SCRIPT,
  ensureUnloadGuard,
  markTentativeUnload,
  registerConfirmedUnloadHook,
  resetTentativeUnload,
} = unloadGuardMod;

function makeTempDir(prefix) {
  const base = path.join(REPO_ROOT, ".dinou");
  try {
    fs.mkdirSync(base, { recursive: true });
    return fs.mkdtempSync(path.join(base, prefix));
  } catch {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  }
}

function removeDirSafe(dirPath) {
  try {
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 80,
    });
  } catch {}
}

function writeDinouShim(tmpApp) {
  const dinouShimDir = path.join(tmpApp, "node_modules", "dinou");
  fs.mkdirSync(dinouShimDir, { recursive: true });
  const relTo = (relPath) => {
    const rel = path
      .relative(dinouShimDir, path.join(DINOU_ROOT, relPath))
      .replace(/\\/g, "/");
    return rel.startsWith(".") ? rel : "./" + rel;
  };
  fs.writeFileSync(
    path.join(dinouShimDir, "package.json"),
    JSON.stringify(
      {
        name: "dinou",
        version: "10.3.1",
        type: "module",
        exports: {
          ".": "./index.js",
          "./server": "./server.js",
          "./config": "./config.js",
        },
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(dinouShimDir, "index.js"),
    `export * from ${JSON.stringify(relTo("index.js"))};\nexport { default } from ${JSON.stringify(relTo("index.js"))};\n`
  );
  fs.writeFileSync(
    path.join(dinouShimDir, "server.js"),
    `export * from ${JSON.stringify(relTo("server.js"))};\n`
  );
  fs.writeFileSync(
    path.join(dinouShimDir, "config.js"),
    `export * from ${JSON.stringify(relTo("core/config.js"))};\nexport { default } from ${JSON.stringify(relTo("core/config.js"))};\n`
  );
}

/**
 * Deterministic fake browser environment with controllable clock, timers,
 * and capture/bubble event dispatch for testing both `INLINE_UNLOAD_GUARD_SCRIPT`
 * and `ensureUnloadGuard()` without flaky wall-clock delays.
 */
function createFakeWindowEnv(initialHref = "http://localhost:3000/unload-guard/editor") {
  let nowMs = 1_000_000;
  let nextTimerId = 1;
  const timers = new Map();
  const listeners = new Map(); // key: `${type}:${capture}` -> Array<fn>

  const fakeDate = class extends Date {
    constructor(...args) {
      super(...(args.length ? args : [nowMs]));
    }
    static now() {
      return nowMs;
    }
  };

  const fakeSetTimeout = (fn, delay = 0) => {
    const id = nextTimerId++;
    timers.set(id, {
      id,
      fn,
      runAt: nowMs + Math.max(0, Number(delay) || 0),
    });
    return id;
  };

  const fakeClearTimeout = (id) => {
    timers.delete(id);
  };

  const advanceTime = (ms) => {
    const target = nowMs + ms;
    while (true) {
      let earliest = null;
      for (const entry of timers.values()) {
        if (entry.runAt <= target) {
          if (!earliest || entry.runAt < earliest.runAt || (entry.runAt === earliest.runAt && entry.id < earliest.id)) {
            earliest = entry;
          }
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      if (earliest.runAt > nowMs) nowMs = earliest.runAt;
      earliest.fn();
    }
    nowMs = target;
  };

  const addEventListener = (type, fn, capture = false) => {
    const cap = Boolean(typeof capture === "object" ? capture?.capture : capture);
    const key = `${type}:${cap}`;
    if (!listeners.has(key)) listeners.set(key, []);
    const arr = listeners.get(key);
    if (!arr.includes(fn)) arr.push(fn);
  };

  const removeEventListener = (type, fn, capture = false) => {
    const cap = Boolean(typeof capture === "object" ? capture?.capture : capture);
    const key = `${type}:${cap}`;
    const arr = listeners.get(key);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx !== -1) arr.splice(idx, 1);
  };

  const dispatch = (type, event = {}) => {
    const ev = {
      type,
      defaultPrevented: false,
      returnValue: "",
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...event,
    };
    const capList = (listeners.get(`${type}:true`) || []).slice();
    for (const fn of capList) fn(ev);
    const bubList = (listeners.get(`${type}:false`) || []).slice();
    for (const fn of bubList) fn(ev);
    return ev;
  };

  const listenerCount = (type, capture) => {
    const key = `${type}:${Boolean(capture)}`;
    return (listeners.get(key) || []).length;
  };

  const locUrl = new URL(initialHref);
  const fakeWindow = {
    location: {
      href: locUrl.href,
      origin: locUrl.origin,
      pathname: locUrl.pathname,
      search: locUrl.search,
      hash: locUrl.hash,
    },
    addEventListener,
    removeEventListener,
    setTimeout: fakeSetTimeout,
    clearTimeout: fakeClearTimeout,
    Date: fakeDate,
    URL,
    onbeforeunload: null,
  };
  fakeWindow.window = fakeWindow;

  return {
    window: fakeWindow,
    dispatch,
    advanceTime,
    setNow(deltaMs) {
      nowMs += deltaMs;
    },
    listenerCount,
    pendingTimerCount: () => timers.size,
  };
}

function runStateMachineContractSuite(mode) {
  test(`1.${mode === "inline" ? "A" : "B"}. Unload-guard state machine (${mode}): prompt recovery, capture listeners, 2000ms fallback, confirmed pagehide & bfcache`, () => {
    const env = createFakeWindowEnv();
    const prevWindow = globalThis.window;
    const prevSetTimeout = globalThis.setTimeout;
    const prevClearTimeout = globalThis.clearTimeout;
    const prevDate = globalThis.Date;

    if (mode === "runtime") {
      globalThis.window = env.window;
      globalThis.setTimeout = env.window.setTimeout;
      globalThis.clearTimeout = env.window.clearTimeout;
      globalThis.Date = env.window.Date;
    }

    try {
      const install = () => {
        if (mode === "inline") {
          const ctx = vm.createContext({
            window: env.window,
            location: env.window.location,
            setTimeout: env.window.setTimeout,
            clearTimeout: env.window.clearTimeout,
            Date: env.window.Date,
            URL,
          });
          vm.runInContext(INLINE_UNLOAD_GUARD_SCRIPT, ctx);
          return env.window.__DINOU_UNLOAD_CTRL__;
        } else {
          const ctrl = ensureUnloadGuard();
          assert.equal(ensureUnloadGuard(), ctrl);
          return ctrl;
        }
      };

      const ctrl = install();
    assert.ok(ctrl, "Controller must be installed on window.__DINOU_UNLOAD_CTRL__");
    assert.equal(env.window.__DINOU_UNLOAD_GUARD__, 1);
    assert.equal(typeof ctrl.markTentative, "function");
    assert.equal(typeof ctrl.markConfirmed, "function");
    assert.equal(typeof ctrl.reset, "function");
    assert.equal(typeof ctrl.onConfirmedUnload, "function");

    // Idempotent re-install must keep the exact same controller and listener counts
    const beforeBuCount = env.listenerCount("beforeunload", false);
    const beforePhCount = env.listenerCount("pagehide", false);
    const beforePsCount = env.listenerCount("pageshow", false);
    const ctrl2 = install();
    assert.equal(ctrl2, ctrl);
    assert.equal(env.listenerCount("beforeunload", false), beforeBuCount);
    assert.equal(env.listenerCount("pagehide", false), beforePhCount);
    assert.equal(env.listenerCount("pageshow", false), beforePsCount);

    // Register confirmed unload hooks (including one that throws to verify isolation)
    let hook1Calls = 0;
    let hook2Calls = 0;
    let unsubCalls = 0;
    ctrl.onConfirmedUnload(() => {
      hook1Calls += 1;
    });
    ctrl.onConfirmedUnload(() => {
      throw new Error("simulated hook failure");
    });
    ctrl.onConfirmedUnload(() => {
      hook2Calls += 1;
    });
    const unsub = ctrl.onConfirmedUnload(() => {
      unsubCalls += 1;
    });
    unsub();

    // Case A: Prompted beforeunload (defaultPrevented = true) -> 0ms macrotask auto-reset, ZERO hooks invoked
    env.dispatch("beforeunload", { defaultPrevented: true, returnValue: "" });
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);
    assert.equal(hook1Calls, 0, "beforeunload must NEVER invoke confirmed abort hooks");
    env.advanceTime(0);
    assert.equal(
      env.window.__DINOU_STATIC_EXPORT_UNLOADING__,
      false,
      "defaultPrevented beforeunload must auto-reset on 0ms macrotask"
    );
    assert.equal(env.listenerCount("pointerdown", true), 0, "Capture listeners disarmed after reset");

    // Case B: Prompted beforeunload via non-empty returnValue -> 0ms auto-reset
    env.dispatch("beforeunload", { defaultPrevented: false, returnValue: "Unsaved changes" });
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);
    env.advanceTime(0);
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, false);

    // Case C: Prompted beforeunload via legacy window.onbeforeunload -> 0ms auto-reset
    env.window.onbeforeunload = () => "Leave?";
    env.dispatch("beforeunload", { defaultPrevented: false, returnValue: "" });
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);
    env.advanceTime(0);
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, false);
    env.window.onbeforeunload = null;

    // Case D: Prompted beforeunload detected via modal thread block >= 150ms -> 0ms auto-reset
    env.dispatch("beforeunload", { defaultPrevented: false, returnValue: "" });
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);
    env.setNow(180); // Simulate modal dialog blocking JS thread before 0ms macrotask runs
    env.advanceTime(0);
    assert.equal(
      env.window.__DINOU_STATIC_EXPORT_UNLOADING__,
      false,
      "Modal block >= 150ms must auto-reset on 0ms macrotask"
    );

    // Case E: Un-prompted real navigation -> MUST stay true past 50ms (Check #Z3/#72 protection!)
    //         and MUST NOT be cleared by pageshow with persisted=false!
    env.dispatch("beforeunload", { defaultPrevented: false, returnValue: "" });
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);
    env.advanceTime(50);
    assert.equal(
      env.window.__DINOU_STATIC_EXPORT_UNLOADING__,
      true,
      "Un-prompted navigation must stay true past 50ms"
    );
    env.dispatch("pageshow", { persisted: false });
    assert.equal(
      env.window.__DINOU_STATIC_EXPORT_UNLOADING__,
      true,
      "pageshow(persisted=false) must NOT clear tentative unload"
    );
    // Capture-phase user interaction resets synchronously (legacy Chromium empty returnValue / download recovery)
    let sawFlagInBubbleClick = null;
    const bubbleProbe = () => {
      sawFlagInBubbleClick = env.window.__DINOU_STATIC_EXPORT_UNLOADING__;
    };
    env.window.addEventListener("click", bubbleProbe, false);
    env.dispatch("click");
    env.window.removeEventListener("click", bubbleProbe, false);
    assert.equal(
      sawFlagInBubbleClick,
      false,
      "Capture-phase click listener must reset flag synchronously BEFORE bubble/React handlers"
    );
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, false);

    // Case F: Non-navigating response (e.g. Content-Disposition: attachment) with ZERO clicks -> 2000ms fallback resets
    env.dispatch("beforeunload", { defaultPrevented: false, returnValue: "" });
    env.advanceTime(1999);
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);
    env.advanceTime(1);
    assert.equal(
      env.window.__DINOU_STATIC_EXPORT_UNLOADING__,
      false,
      "2000ms fallback timer must recover tentative unload"
    );

    // Case G: markTentative("click") / ("navigation") defers capture arming by setTimeout(..., 0)
    //         so the triggering click event does NOT self-cancel on the same tick!
    ctrl.markTentative("click");
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);
    assert.equal(
      env.listenerCount("click", true),
      0,
      "Capture listeners must be deferred by 0ms for click/navigation reason"
    );
    // Simulate same-tick click bubbling after markTentative("click")
    env.dispatch("click");
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);
    // After 0ms tick, capture listeners are armed so a subsequent user pointerdown resets it
    env.advanceTime(0);
    assert.equal(env.listenerCount("pointerdown", true), 1);
    env.dispatch("pointerdown");
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, false);

    // Case H: Confirmed pagehide fires all registered hooks, ignores subsequent reset() & pageshow(persisted=false)
    env.dispatch("pagehide");
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);
    assert.equal(hook1Calls, 1);
    assert.equal(hook2Calls, 1, "Throwing hook must not prevent subsequent hooks from running");
    assert.equal(unsubCalls, 0, "Unsubscribed hook must not fire");
    ctrl.reset();
    assert.equal(
      env.window.__DINOU_STATIC_EXPORT_UNLOADING__,
      true,
      "reset() must be a no-op once confirmed=true"
    );
    env.dispatch("pageshow", { persisted: false });
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);

    // Case I: bfcache restore (pageshow with persisted=true) resets state AND preserves hooks for 2nd pagehide!
    env.dispatch("pageshow", { persisted: true });
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, false);
    env.dispatch("pagehide");
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);
    assert.equal(hook1Calls, 2, "Hooks must survive bfcache restore and fire again on 2nd pagehide");
    assert.equal(hook2Calls, 2);
    } finally {
      if (mode === "runtime") {
        globalThis.window = prevWindow;
        globalThis.setTimeout = prevSetTimeout;
        globalThis.clearTimeout = prevClearTimeout;
        globalThis.Date = prevDate;
      }
    }
  });
}

runStateMachineContractSuite("inline");
runStateMachineContractSuite("runtime");

test("2. Helper exports (markTentativeUnload, registerConfirmedUnloadHook, resetTentativeUnload) operate on the shared singleton", () => {
  const env = createFakeWindowEnv();
  const prevWindow = globalThis.window;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  const prevDate = globalThis.Date;
  globalThis.window = env.window;
  globalThis.setTimeout = env.window.setTimeout;
  globalThis.clearTimeout = env.window.clearTimeout;
  globalThis.Date = env.window.Date;
  try {
    let aborted = 0;
    const unsub = registerConfirmedUnloadHook(() => {
      aborted += 1;
    });
    markTentativeUnload("navigation");
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, true);
    assert.equal(aborted, 0);
    resetTentativeUnload();
    assert.equal(env.window.__DINOU_STATIC_EXPORT_UNLOADING__, false);
    env.dispatch("pagehide");
    assert.equal(aborted, 1);
    unsub();
  } finally {
    globalThis.window = prevWindow;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
    globalThis.Date = prevDate;
  }
});

test("3. INLINE_UNLOAD_GUARD_SCRIPT pre-hydration click guard filters non-navigating anchors cleanly", () => {
  const env = createFakeWindowEnv("http://localhost:3000/unload-guard/ppr-stream?x=1");
  const ctx = vm.createContext({
    window: env.window,
    location: env.window.location,
    setTimeout: env.window.setTimeout,
    clearTimeout: env.window.clearTimeout,
    Date: env.window.Date,
    URL,
  });
  vm.runInContext(INLINE_UNLOAD_GUARD_SCRIPT, ctx);

  const makeAnchor = ({ href, target = "", download = false }) => ({
    target,
    hasAttribute: (name) => name === "download" && download,
    getAttribute: (name) => (name === "href" ? href : null),
    closest: (sel) => (sel === "a" ? anchorRef : null),
  });
  let anchorRef = null;

  const clickAnchor = (opts, evOverrides = {}) => {
    anchorRef = makeAnchor(opts);
    env.window.__DINOU_UNLOAD_CTRL__.reset();
    env.dispatch("click", {
      button: 0,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: anchorRef,
      ...evOverrides,
    });
    return Boolean(env.window.__DINOU_STATIC_EXPORT_UNLOADING__);
  };

  // Non-navigating clicks MUST NOT mark tentative unload
  assert.equal(clickAnchor({ href: "#section" }), false);
  assert.equal(clickAnchor({ href: "/unload-guard/ppr-stream?x=1#top" }), false);
  assert.equal(clickAnchor({ href: "mailto:test@example.com" }), false);
  assert.equal(clickAnchor({ href: "tel:+1234567" }), false);
  assert.equal(clickAnchor({ href: "javascript:void(0)" }), false);
  assert.equal(clickAnchor({ href: "/unload-guard/other", target: "_blank" }), false);
  assert.equal(clickAnchor({ href: "/unload-guard/other", download: true }), false);
  assert.equal(clickAnchor({ href: "/unload-guard/other" }, { ctrlKey: true }), false);
  assert.equal(clickAnchor({ href: "/unload-guard/other" }, { button: 1 }), false);
  assert.equal(clickAnchor({ href: "/unload-guard/other" }, { defaultPrevented: true }), false);

  // Real pre-hydration internal link click MUST mark tentative unload (Check #72)
  assert.equal(clickAnchor({ href: "/unload-guard/other" }), true);

  // Once hydrated (`__DINOU_ROUTER_NAVIGATE__` defined), pre-hydration listener stands down
  env.window.__DINOU_ROUTER_NAVIGATE__ = () => {};
  assert.equal(clickAnchor({ href: "/unload-guard/other" }), false);
});

test("4. Cross-module parity: ESM & Webpack clients, Server Function proxies, redirect, handler & ppr-runtime share unified unload-guard", () => {
  // Client runtimes: no direct beforeunload/pagehide/pageshow; abort hooks ONLY via registerConfirmedUnloadHook
  for (const rel of ["core/client.jsx", "core/client-webpack.jsx"]) {
    const src = fs.readFileSync(path.join(DINOU_ROOT, rel), "utf8");
    assert.match(src, /from "\.\/unload-guard\.js"/, `${rel} must import unload-guard.js`);
    assert.match(
      src,
      /registerConfirmedUnloadHook\(abortActiveClientFetches\)/,
      `${rel} must register abortActiveClientFetches via registerConfirmedUnloadHook`
    );
    assert.doesNotMatch(
      src,
      /window\.addEventListener\(["'](?:beforeunload|pagehide|pageshow)["']/,
      `${rel} must NOT attach duplicate beforeunload/pagehide/pageshow listeners`
    );
    assert.match(
      src,
      /markTentativeUnload\("click"\);\s*abortActiveClientFetches\(\);/,
      `${rel} pre-hydration click must call markTentativeUnload("click") + abortActiveClientFetches()`
    );
    const navMarks = src.match(/markTentativeUnload\("navigation"\)/g) || [];
    assert.ok(
      navMarks.length >= 3,
      `${rel} must use markTentativeUnload("navigation") for redirects, static fallback, and external navigate (found ${navMarks.length})`
    );
  }

  // Server Function proxies: abort ONLY on confirmed pagehide
  for (const rel of [
    "core/server-function-proxy.js",
    "core/server-function-proxy-webpack.js",
  ]) {
    const src = fs.readFileSync(path.join(DINOU_ROOT, rel), "utf8");
    assert.match(src, /from "\.\/unload-guard\.js"/, `${rel} must import unload-guard.js`);
    assert.match(
      src,
      /registerConfirmedUnloadHook\(abortInFlightServerFunctions\)/,
      `${rel} must register abortInFlightServerFunctions via registerConfirmedUnloadHook`
    );
    assert.doesNotMatch(
      src,
      /window\.addEventListener\(["'](?:beforeunload|pagehide|pageshow)["']/,
      `${rel} must NOT attach duplicate beforeunload/pagehide/pageshow listeners`
    );
    assert.match(
      src,
      /markTentativeUnload\("navigation"\)/,
      `${rel} executeRedirect must call markTentativeUnload("navigation")`
    );
  }

  // client-redirect.jsx
  const clientRedirectSrc = fs.readFileSync(
    path.join(DINOU_ROOT, "core/client-redirect.jsx"),
    "utf8"
  );
  assert.match(clientRedirectSrc, /from "\.\/unload-guard\.js"/);
  assert.match(clientRedirectSrc, /markTentativeUnload\("navigation"\)/);

  // handler.js
  const handlerSrc = fs.readFileSync(path.join(DINOU_ROOT, "core/handler.js"), "utf8");
  assert.match(handlerSrc, /INLINE_UNLOAD_GUARD_SCRIPT.*from "\.\/unload-guard\.js"/);
  const inlineUses = handlerSrc.match(/\$\{INLINE_UNLOAD_GUARD_SCRIPT\}/g) || [];
  assert.ok(
    inlineUses.length >= 2,
    `handler.js must inject INLINE_UNLOAD_GUARD_SCRIPT in both bootstrap paths (found ${inlineUses.length})`
  );
  assert.match(handlerSrc, /__DINOU_UNLOAD_CTRL__\.markTentative\("navigation"\)/);

  // ppr-runtime.js
  const pprSrc = fs.readFileSync(path.join(DINOU_ROOT, "core/ppr-runtime.js"), "utf8");
  assert.match(pprSrc, /INLINE_UNLOAD_GUARD_SCRIPT.*from "\.\/unload-guard\.js"/);
  assert.match(pprSrc, /!shellHtml\.includes\("__DINOU_UNLOAD_CTRL__"\)/);
  assert.match(pprSrc, /__DINOU_UNLOAD_CTRL__\.markTentative\("navigation"\)/);
});

test("5. Compiled Node AOT: pre-rendered index.html & PPR shell.html include __DINOU_UNLOAD_CTRL__, and ppr-runtime upgrades stale shells lacking __DINOU_UNLOAD_CTRL__", () => {
  const tmpApp = makeTempDir("tmp-ug-ppr-upgrade-");
  try {
    writeDinouShim(tmpApp);
    fs.writeFileSync(
      path.join(tmpApp, "package.json"),
      JSON.stringify({ name: "ug-ppr-upgrade", private: true, type: "module" }, null, 2)
    );
    fs.writeFileSync(
      path.join(tmpApp, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            moduleResolution: "bundler",
            jsx: "react-jsx",
            strict: false,
            skipLibCheck: true,
          },
          include: ["src/**/*"],
        },
        null,
        2
      )
    );

    const write = (rel, content) => {
      const p = path.join(tmpApp, rel);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, content, "utf8");
    };

    write(
      "src/layout.tsx",
      `import type { ReactNode } from "react";
export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head><meta charSet="UTF-8" /><title>UG PPR Upgrade</title></head>
      <body>{children}</body>
    </html>
  );
}
`
    );
    write(
      "src/page.tsx",
      `export default function Home() { return <main id="ssg-home">SSG_HOME</main>; }\n`
    );
    write(
      "src/ppr-check/page_functions.ts",
      `export const ppr = true;\nexport const revalidate = 3600;\n`
    );
    write(
      "src/ppr-check/page.tsx",
      `import { Suspense } from "react";
import { getContext } from "dinou";

async function DynamicHole() {
  const tag = String(getContext()?.req?.query?.tag || "live");
  await new Promise((r) => setTimeout(r, 10));
  return <span id="ug-ppr-hole">{\`HOLE:\${tag}\`}</span>;
}

export default function PprCheckPage() {
  return (
    <main id="ug-ppr-page">
      <a href="/">Home</a>
      <Suspense fallback={<span id="ug-ppr-fb">loading</span>}>
        <DynamicHole />
      </Suspense>
    </main>
  );
}
`
    );

    const buildRes = spawnSync(process.execPath, [CLI_PATH, "build:node:esbuild"], {
      cwd: tmpApp,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
      timeout: 90_000,
    });
    assert.equal(
      buildRes.status,
      0,
      `build:node:esbuild failed:\nSTDOUT:\n${buildRes.stdout}\nSTDERR:\n${buildRes.stderr}`
    );

    // 1. Verify freshly built SSG index.html and PPR shell.html contain __DINOU_UNLOAD_CTRL__ before main.js
    const indexHtmlPath = path.join(tmpApp, ".dinou", "dist2", "index.html");
    const pprShellPath = path.join(tmpApp, ".dinou", "dist2", "ppr-check", "shell.html");
    assert.ok(fs.existsSync(indexHtmlPath), `Expected ${indexHtmlPath} to exist`);
    assert.ok(fs.existsSync(pprShellPath), `Expected ${pprShellPath} to exist`);

    const indexHtml = fs.readFileSync(indexHtmlPath, "utf8");
    const pprShellHtml = fs.readFileSync(pprShellPath, "utf8");
    for (const [label, html] of [
      ["index.html", indexHtml],
      ["ppr-check/shell.html", pprShellHtml],
    ]) {
      assert.ok(
        html.includes("__DINOU_UNLOAD_CTRL__"),
        `${label} must include __DINOU_UNLOAD_CTRL__`
      );
      assert.ok(
        html.includes("__DINOU_UNLOAD_GUARD__"),
        `${label} must preserve __DINOU_UNLOAD_GUARD__`
      );
      const ctrlIdx = html.indexOf("__DINOU_UNLOAD_CTRL__");
      const mainIdx = html.search(/<script\b[^>]*\bsrc="\/(?:runtime|main)/i);
      if (mainIdx !== -1) {
        assert.ok(
          ctrlIdx < mainIdx,
          `${label}: __DINOU_UNLOAD_CTRL__ must appear before main.js`
        );
      }
    }

    // 2. Replace the cached PPR shell.html with a simulated stale pre-fix shell
    //    (having old __DINOU_UNLOAD_GUARD__ but NO __DINOU_UNLOAD_CTRL__)
    //    and verify ppr-runtime.js injects INLINE_UNLOAD_GUARD_SCRIPT on resume!
    const staleShell = pprShellHtml.replace(
      INLINE_UNLOAD_GUARD_SCRIPT,
      `(function(){if(window.__DINOU_UNLOAD_GUARD__)return;window.__DINOU_UNLOAD_GUARD__=1;})();`
    );
    assert.ok(
      !staleShell.includes("__DINOU_UNLOAD_CTRL__"),
      "Simulated stale shell must not contain __DINOU_UNLOAD_CTRL__"
    );
    fs.writeFileSync(pprShellPath, staleShell, "utf8");

    const verifyScript = path.join(tmpApp, "_verify_ppr_upgrade.mjs");
    fs.writeFileSync(
      verifyScript,
      `import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";

const cwd = process.cwd();
const rscMod = await import(pathToFileURL(path.join(cwd, ".dinou/node/rsc-engine.mjs")).href);
const ssrMod = await import(pathToFileURL(path.join(cwd, ".dinou/node/ssr-engine.mjs")).href);
globalThis.__DINOU_RUNTIME__ = "node-bundle";
globalThis.__DINOU_RENDER_HTML_STREAM__ = ssrMod.renderHtml;
const platformContext = {
  runtime: "node-bundle",
  renderHtmlStream: ssrMod.renderHtml,
};

const res = await rscMod.handleRequest(
  new Request("http://localhost:3000/ppr-check?tag=upgraded", {
    headers: { host: "localhost:3000" },
  }),
  platformContext
);
assert.equal(res.status, 200);
const html = await res.text();
assert.ok(
  html.includes("__DINOU_UNLOAD_CTRL__"),
  "Resumed PPR HTML must upgrade stale shell by injecting __DINOU_UNLOAD_CTRL__"
);
assert.ok(
  html.includes("HOLE:upgraded"),
  "Resumed PPR HTML must still stream dynamic Suspense hole"
);
console.log("PPR_SHELL_UPGRADE_OK");
`,
      "utf8"
    );

    const runRes = spawnSync(process.execPath, [verifyScript], {
      cwd: tmpApp,
      encoding: "utf8",
      env: { ...process.env, NODE_ENV: "production", NODE_OPTIONS: "" },
      timeout: 60_000,
    });
    assert.equal(
      runRes.status,
      0,
      `PPR shell upgrade verification failed:\nSTDOUT:\n${runRes.stdout}\nSTDERR:\n${runRes.stderr}`
    );
    assert.ok(runRes.stdout.includes("PPR_SHELL_UPGRADE_OK"));
  } finally {
    removeDirSafe(tmpApp);
  }
});
