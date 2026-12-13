import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const REPO_ROOT = process.cwd();
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(
        path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js")
      )
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");

const formatMod = await import(
  pathToFileURL(path.join(DINOU_ROOT, "core", "format-dev-build-error.js")).href
);
const overlayMod = await import(
  pathToFileURL(path.join(DINOU_ROOT, "core", "dev-error-overlay.js")).href
);
const { EsmHmrEngine: EsbuildHmrEngine } = await import(
  pathToFileURL(
    path.join(DINOU_ROOT, "esbuild", "react-refresh", "esm-hmr", "server.js")
  ).href
);
const { EsmHmrEngine: RollupHmrEngine } = await import(
  pathToFileURL(
    path.join(DINOU_ROOT, "rollup", "react-refresh", "esm-hmr", "server.js")
  ).href
);

const dinouRequire = createRequire(path.join(DINOU_ROOT, "package.json"));
const esbuild = dinouRequire("esbuild");

function removeDirSafe(dirPath) {
  try {
    fs.rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 8,
      retryDelay: 50,
    });
  } catch {}
}

test("1. Real esbuild.build() syntax error -> workspace-relative file, 1-based line/col, disk frame & zero ANSI", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dinou-fmt-esbuild-"));
  try {
    const srcFile = path.join(tmpRoot, "src", "broken.tsx");
    fs.mkdirSync(path.dirname(srcFile), { recursive: true });
    fs.writeFileSync(
      srcFile,
      `export function Demo() {\n  const broken = ;\n  return <div>{broken}</div>;\n}\n`,
      "utf8"
    );

    let caught = null;
    try {
      await esbuild.build({
        entryPoints: [srcFile],
        absWorkingDir: tmpRoot,
        bundle: false,
        write: false,
        logLevel: "silent",
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught, "Expected esbuild.build() to fail on syntax error");
    const formatted = formatMod.formatDevBuildError(caught, {
      source: "rsc",
      projectRoot: tmpRoot,
    });

    assert.equal(formatted.title, "Dinou Build Error");
    assert.equal(formatted.source, "RSC / Server");
    assert.equal(formatted.sourceKey, "rsc");
    assert.equal(formatted.file, "src/broken.tsx");
    assert.equal(formatted.line, 2);
    assert.ok(formatted.column >= 1, `Expected 1-based column, got ${formatted.column}`);
    assert.doesNotMatch(formatted.message, /\x1B\[/);
    assert.doesNotMatch(formatted.frame, /\x1B\[/);
    assert.match(formatted.frame, />\s*2\s*\|\s*const broken = ;/);
    assert.match(formatted.frame, /\|\s+\^/);

    // Multi-error deduplication by location
    const dupes = formatMod.dedupeDevBuildErrors([
      formatted,
      { ...formatted, source: "SSR Engine" },
      { ...formatted, line: 3, message: "Second error" },
    ]);
    assert.equal(dupes.length, 2);
    assert.equal(dupes[0].line, 2);
    assert.equal(dupes[1].line, 3);
  } finally {
    removeDirSafe(tmpRoot);
  }
});

test("2. SWC syntax errors (Windows ASCII ',-[' and Unix Unicode '╭─[') parse file, line, inferred column & frame", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dinou-fmt-swc-"));
  try {
    const srcFile = path.join(tmpRoot, "src", "widget.tsx");
    fs.mkdirSync(path.dirname(srcFile), { recursive: true });
    fs.writeFileSync(
      srcFile,
      `export function Widget() {\n  const x = ;\n  return <span>{x}</span>;\n}\n`,
      "utf8"
    );

    const winErr = new Error(
      `\x1B[31m  x Expected expression, got ';'\x1B[0m\n` +
        `   ,-[${srcFile}:2:1]\n` +
        ` 1 | export function Widget() {\n` +
        ` 2 |   const x = ;\n` +
        `   :             ^\n` +
        ` 3 |   return <span>{x}</span>;\n` +
        `   \`----\n`
    );
    const fmtWin = formatMod.formatDevBuildError(winErr, {
      source: "client",
      projectRoot: tmpRoot,
    });
    assert.equal(fmtWin.file, "src/widget.tsx");
    assert.equal(fmtWin.line, 2);
    assert.equal(fmtWin.column, 13);
    assert.equal(fmtWin.message, "Expected expression, got ';'");
    assert.doesNotMatch(fmtWin.message, /\x1B\[/);
    assert.match(fmtWin.frame, />\s*2\s*\|\s*const x = ;/);

    const unixErr = new Error(
      `  × Unexpected token ';'\n` +
        `   ╭─[${srcFile}:2:1]\n` +
        ` 1 │ export function Widget() {\n` +
        ` 2 │   const x = ;\n` +
        `   ·             ─\n` +
        `   ╰────\n`
    );
    const fmtUnix = formatMod.formatDevBuildError(unixErr, {
      source: "client",
      projectRoot: tmpRoot,
    });
    assert.equal(fmtUnix.file, "src/widget.tsx");
    assert.equal(fmtUnix.line, 2);
    assert.equal(fmtUnix.column, 13);
    assert.equal(fmtUnix.message, "Unexpected token ';'");
    assert.match(fmtUnix.frame, />\s*2\s*\|\s*const x = ;/);
  } finally {
    removeDirSafe(tmpRoot);
  }
});

test("3. SWC mirror remapping (.dinou/swc/...js -> src/...tsx) with disk frame & diverged lineText fallback", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dinou-fmt-mirror-"));
  try {
    const origFile = path.join(tmpRoot, "src", "components", "Demo.tsx");
    const mirrorFile = path.join(
      tmpRoot,
      ".dinou",
      "swc",
      "src",
      "components",
      "Demo.js"
    );
    fs.mkdirSync(path.dirname(origFile), { recursive: true });
    fs.mkdirSync(path.dirname(mirrorFile), { recursive: true });
    fs.writeFileSync(
      origFile,
      `export function Demo() {\n  const a = 1;\n  return <div>{a}</div>;\n}\n`,
      "utf8"
    );
    fs.writeFileSync(mirrorFile, `export function Demo() {}\n`, "utf8");

    const mapped = formatMod.mapSwcMirrorToSource(mirrorFile, tmpRoot);
    assert.equal(mapped.wasMirror, true);
    assert.equal(path.resolve(mapped.file), path.resolve(origFile));

    // Matching lineText -> uses multi-line disk frame from original .tsx
    const matchingErr = {
      errors: [
        {
          text: "Syntax error in mirror",
          location: {
            file: mirrorFile,
            line: 2,
            column: 8,
            length: 1,
            lineText: "  const a = 1;",
          },
        },
      ],
    };
    const fmtMatch = formatMod.formatDevBuildError(matchingErr, {
      source: "client",
      projectRoot: tmpRoot,
    });
    assert.equal(fmtMatch.file, "src/components/Demo.tsx");
    assert.equal(fmtMatch.line, 2);
    assert.equal(fmtMatch.column, 9);
    assert.match(fmtMatch.frame, /export function Demo\(\)/);
    assert.match(fmtMatch.frame, />\s*2\s*\|\s*const a = 1;/);

    // Diverged lineText -> falls back to buildSingleLineFrame(location.lineText)
    const divergedErr = {
      errors: [
        {
          text: "Diverged compiled line",
          location: {
            file: mirrorFile,
            line: 2,
            column: 4,
            length: 3,
            lineText: "const __swc_transformed__ = broken();",
          },
        },
      ],
    };
    const fmtDiverged = formatMod.formatDevBuildError(divergedErr, {
      source: "client",
      projectRoot: tmpRoot,
    });
    assert.equal(fmtDiverged.file, "src/components/Demo.tsx");
    assert.match(fmtDiverged.frame, /__swc_transformed__/);
    assert.match(fmtDiverged.frame, /\^\^\^/);
  } finally {
    removeDirSafe(tmpRoot);
  }
});

test("4. Rollup, PostCSS, Webpack (string loc + multi-error array), and Generic Error shapes", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dinou-fmt-bundlers-"));
  try {
    const cssFile = path.join(tmpRoot, "src", "app.css");
    const tsFile = path.join(tmpRoot, "src", "mod.ts");
    fs.mkdirSync(path.dirname(cssFile), { recursive: true });
    fs.writeFileSync(cssFile, `.box {\n  color: ;\n}\n`, "utf8");
    fs.writeFileSync(
      tsFile,
      `const l1 = 1;\nconst l2 = 2;\nconst l3 = 3;\nconst l4 = 4;\nconst l5 = 5;\nconst l6 = 6;\nconst l7 = 7;\nconst l8 = 8;\nconst l9 = 9;\nconst l10 = ;\n`,
      "utf8"
    );

    // PostCSS CssSyntaxError
    const postCssErr = {
      name: "CssSyntaxError",
      reason: "Unclosed block",
      file: cssFile,
      line: 2,
      column: 3,
    };
    const fmtCss = formatMod.formatDevBuildError(postCssErr, {
      source: "css",
      projectRoot: tmpRoot,
    });
    assert.equal(fmtCss.source, "CSS / Tailwind");
    assert.equal(fmtCss.file, "src/app.css");
    assert.equal(fmtCss.line, 2);
    assert.equal(fmtCss.column, 3);
    assert.equal(fmtCss.message, "Unclosed block");
    assert.match(fmtCss.frame, />\s*2\s*\|\s*color: ;/);

    // PostCSS CssSyntaxError wrapped inside esbuild BuildFailure under source "client"
    // must display "CSS / Tailwind" while retaining sourceKey "client" for devBuildErrors clearing
    const fmtEsbuildCss = formatMod.formatDevBuildError(
      { errors: [{ text: "Unclosed block", detail: postCssErr }] },
      { source: "client", projectRoot: tmpRoot }
    );
    assert.equal(fmtEsbuildCss.source, "CSS / Tailwind");
    assert.equal(fmtEsbuildCss.sourceKey, "client");
    assert.equal(fmtEsbuildCss.file, "src/app.css");
    assert.equal(fmtEsbuildCss.line, 2);

    // Webpack stats error with string loc "10:4-12" must NOT be misclassified as Rollup
    const wpErrors = [
      {
        moduleName: "./src/mod.ts",
        loc: "10:4-12",
        message: "Module parse failed: Unexpected token",
      },
      {
        moduleName: "./src/mod.ts",
        loc: "10:4-12",
        message: "Duplicate location should dedupe",
      },
      {
        moduleName: "./src/app.css",
        loc: "2:1-5",
        message: "CSS loader error",
      },
    ];
    const fmtWpList = formatMod.formatDevBuildErrors(wpErrors, {
      source: "client",
      projectRoot: tmpRoot,
    });
    assert.equal(fmtWpList.length, 2);
    assert.equal(fmtWpList[0].file, "src/mod.ts");
    assert.equal(fmtWpList[0].line, 10);
    assert.equal(fmtWpList[0].column, 5);
    assert.match(fmtWpList[0].frame, />\s*10\s*\|\s*const l10 = ;/);

    // Rollup error object
    const rollupErr = {
      plugin: "rollup-plugin-esbuild",
      loc: { file: tsFile, line: 10, column: 12 },
      message: "Unexpected token in Rollup",
    };
    const fmtRollup = formatMod.formatDevBuildError(rollupErr, {
      source: "client",
      projectRoot: tmpRoot,
    });
    assert.equal(fmtRollup.file, "src/mod.ts");
    assert.equal(fmtRollup.line, 10);
    assert.equal(fmtRollup.column, 13);
    assert.match(fmtRollup.frame, />\s*10\s*\|\s*const l10 = ;/);

    // Generic Error
    const genericErr = new Error("\x1B[31mGeneric boom\x1B[0m");
    const fmtGeneric = formatMod.formatDevBuildError(genericErr, {
      source: "config",
      projectRoot: tmpRoot,
    });
    assert.equal(fmtGeneric.source, "dinou.config");
    assert.equal(fmtGeneric.message, "Generic boom");
    assert.ok(fmtGeneric.stack.length > 0);
  } finally {
    removeDirSafe(tmpRoot);
  }
});

test("5. HMR connectClient replay (Esbuild & Rollup) replays build-error, skips when null, and emits overlay-disabled on opt-out", () => {
  const prevErr = globalThis.__DINOU_DEV_BUILD_ERROR__;
  const prevErrs = globalThis.__DINOU_DEV_BUILD_ERRORS__;
  const prevDisable = process.env.DINOU_DEV_OVERLAY;

  const sampleErrors = [
    {
      title: "Dinou Build Error",
      source: "RSC / Server",
      file: "src/page.tsx",
      line: 3,
      column: 5,
      message: "Expected token",
      timestamp: 12345,
    },
    {
      title: "Dinou Build Error",
      source: "Client Bundle",
      file: "src/counter.tsx",
      line: 7,
      column: 2,
      message: "Second error",
      timestamp: 12340,
    },
  ];

  try {
    for (const Engine of [EsbuildHmrEngine, RollupHmrEngine]) {
      // A. Active build errors -> replays { type: "build-error", error, errors }
      delete process.env.DINOU_DEV_OVERLAY;
      globalThis.__DINOU_DEV_BUILD_ERRORS__ = sampleErrors;
      globalThis.__DINOU_DEV_BUILD_ERROR__ = sampleErrors[0];

      const sentA = [];
      const mockClientA = { readyState: 1, send: (m) => sentA.push(JSON.parse(m)) };
      Engine.prototype.connectClient.call({ clients: new Set() }, mockClientA);
      assert.equal(sentA.length, 1);
      assert.equal(sentA[0].type, "build-error");
      assert.equal(sentA[0].error.file, "src/page.tsx");
      assert.equal(sentA[0].errors.length, 2);

      // B. No active build errors -> sends nothing
      globalThis.__DINOU_DEV_BUILD_ERRORS__ = null;
      globalThis.__DINOU_DEV_BUILD_ERROR__ = null;
      const sentB = [];
      const mockClientB = { readyState: 1, send: (m) => sentB.push(JSON.parse(m)) };
      Engine.prototype.connectClient.call({ clients: new Set() }, mockClientB);
      assert.equal(sentB.length, 0);

      // C. DINOU_DEV_OVERLAY=false -> sends { type: "overlay-disabled" } even when errors exist
      process.env.DINOU_DEV_OVERLAY = "false";
      globalThis.__DINOU_DEV_BUILD_ERRORS__ = sampleErrors;
      const sentC = [];
      const mockClientC = { readyState: 1, send: (m) => sentC.push(JSON.parse(m)) };
      Engine.prototype.connectClient.call({ clients: new Set() }, mockClientC);
      assert.equal(sentC.length, 1);
      assert.equal(sentC[0].type, "overlay-disabled");
    }
  } finally {
    globalThis.__DINOU_DEV_BUILD_ERROR__ = prevErr;
    globalThis.__DINOU_DEV_BUILD_ERRORS__ = prevErrs;
    if (prevDisable === undefined) delete process.env.DINOU_DEV_OVERLAY;
    else process.env.DINOU_DEV_OVERLAY = prevDisable;
  }
});

test("6. renderStartupBuildErrorHtml embeds renderedTs loop guard, pagination, and Webpack/ESM WS handling", () => {
  const err1 = {
    title: "Dinou Build Error",
    source: "RSC / Server",
    file: "src/page.tsx",
    line: 4,
    column: 2,
    message: "First startup error",
    frame: "> 4 | const a = ;\n    |           ^",
    timestamp: 1000,
  };
  const err2 = {
    title: "Dinou Build Error",
    source: "Client Bundle",
    file: "src/client.tsx",
    line: 8,
    column: 3,
    message: "Second startup error",
    timestamp: 2000,
  };

  const esmHtml = formatMod.renderStartupBuildErrorHtml([err1, err2], {
    hmrPort: 3456,
    isWebpack: false,
  });
  assert.match(esmHtml, /var renderedTs = 2000;/);
  assert.match(esmHtml, /Number\(msg\.error\.timestamp \|\| 0\) > renderedTs/);
  assert.match(esmHtml, /msg\.type === "build-ok" \|\| msg\.type === "reload"/);
  assert.match(esmHtml, /id="dinou-pager-count">1 \/ 2</);
  assert.match(esmHtml, /"esm-hmr"/);
  assert.match(esmHtml, /:3456/);

  const wpHtml = formatMod.renderStartupBuildErrorHtml(err1, {
    hmrPort: 4567,
    isWebpack: true,
  });
  assert.match(wpHtml, /var renderedTs = 1000;/);
  assert.match(wpHtml, /:4567\/ws/);
  assert.doesNotMatch(wpHtml, /id="dinou-pager-count"/);
});

test("7. Security: buildCodeFrame blocks .env* secrets and files outside projectRoot", () => {
  const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), "dinou-fmt-sec-"));
  try {
    const projectRoot = path.join(outerDir, "app");
    fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });

    const envFile = path.join(projectRoot, ".env");
    const envLocalFile = path.join(projectRoot, ".env.local");
    const outsideFile = path.join(outerDir, "secret-outside.js");
    const safeFile = path.join(projectRoot, "src", "ok.ts");

    fs.writeFileSync(envFile, "SUPER_SECRET=do-not-leak\n", "utf8");
    fs.writeFileSync(envLocalFile, "LOCAL_SECRET=do-not-leak\n", "utf8");
    fs.writeFileSync(outsideFile, "export const OUTSIDE = 'secret';\n", "utf8");
    fs.writeFileSync(safeFile, "export const OK = 1;\n", "utf8");

    assert.equal(formatMod.buildCodeFrame(envFile, 1, 1, 1, 2, projectRoot), "");
    assert.equal(formatMod.buildCodeFrame(envLocalFile, 1, 1, 1, 2, projectRoot), "");
    assert.equal(formatMod.buildCodeFrame(outsideFile, 1, 1, 1, 2, projectRoot), "");

    const safeFrame = formatMod.buildCodeFrame(safeFile, 1, 1, 1, 2, projectRoot);
    assert.match(safeFrame, /export const OK = 1;/);
  } finally {
    removeDirSafe(outerDir);
  }
});

test("8. classifyHydrationDiff strictly requires 100% known browser-extension attributes", () => {
  const extOnly = overlayMod.classifyHydrationDiff(
    `  <div\n-   bis_skin_checked="1"\n+   bis_register="W3sid..."\n-   fdprocessedid="abc"\n+   data-gramm="false"\n+   data-darkreader-inline-color=""\n+   __processed_a1b2c3-d4__="true"\n  >`
  );
  assert.equal(extOnly.likelyBrowserExtension, true);
  assert.ok(extOnly.detectedExtensionAttrs.includes("bis_skin_checked"));
  assert.ok(extOnly.detectedExtensionAttrs.includes("fdprocessedid"));
  assert.ok(extOnly.detectedExtensionAttrs.includes("data-gramm"));

  // Mixed extension attr + real app prop (className) MUST return false
  const mixed = overlayMod.classifyHydrationDiff(
    `  <div\n-   bis_skin_checked="1"\n+   className="dark"\n  >`
  );
  assert.equal(mixed.likelyBrowserExtension, false);
  assert.deepEqual(mixed.detectedExtensionAttrs, []);

  // Text content mismatch MUST return false
  const textMismatch = overlayMod.classifyHydrationDiff(
    `  <span>\n-   Server Value\n+   Client Value\n  </span>`
  );
  assert.equal(textMismatch.likelyBrowserExtension, false);
  assert.deepEqual(textMismatch.detectedExtensionAttrs, []);
});
