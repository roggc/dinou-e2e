import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REPO_ROOT = process.cwd();
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(
        path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js")
      )
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");

const {
  scanProjectDependenciesForClientComponents,
  scanProjectDependenciesForClientComponentsAsync,
} = await import(
  pathToFileURL(
    path.join(DINOU_ROOT, "core", "scan-dependency-components.js")
  ).href
);

const { useClientRegex } = await import(
  pathToFileURL(path.join(DINOU_ROOT, "constants.js")).href
);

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

function setupHybridPackageProject(tmpRoot) {
  const pkgDir = path.join(tmpRoot, "node_modules", "fake-hybrid-suspense");
  const esmDir = path.join(pkgDir, "dist", "esm");
  const cjsDir = path.join(pkgDir, "dist", "cjs");
  fs.mkdirSync(esmDir, { recursive: true });
  fs.mkdirSync(cjsDir, { recursive: true });

  // Outside file to ensure relative-import traversal stays strictly confined inside pkgDir
  const outsideClient = path.join(tmpRoot, "outside-client.js");
  fs.writeFileSync(
    outsideClient,
    `"use client";\nexport const ESCAPED = true;\n`,
    "utf8"
  );

  fs.writeFileSync(
    path.join(tmpRoot, "package.json"),
    JSON.stringify(
      {
        name: "hybrid-dep-scanner-test",
        version: "1.0.0",
        type: "module",
        dependencies: {
          "fake-hybrid-suspense": "1.0.0",
        },
      },
      null,
      2
    ),
    "utf8"
  );

  fs.writeFileSync(
    path.join(pkgDir, "package.json"),
    JSON.stringify(
      {
        name: "fake-hybrid-suspense",
        version: "1.0.0",
        type: "module",
        main: "./dist/cjs/index.cjs",
        module: "./dist/esm/index.js",
        peerDependencies: {
          react: "^19.0.0",
        },
        exports: {
          ".": {
            import: "./dist/esm/index.js",
            require: "./dist/cjs/index.cjs",
          },
        },
      },
      null,
      2
    ),
    "utf8"
  );

  // ESM entry (NO "use client") -> extensionless relative re-export -> internal server & client submodules
  const esmIndex = path.join(esmDir, "index.js");
  const esmDispatcher = path.join(esmDir, "dispatcher.js");
  const esmServerPart = path.join(esmDir, "server-part.js");
  const esmClientPart = path.join(esmDir, "client-part.js");
  const esmDts = path.join(esmDir, "client-part.d.ts");

  fs.writeFileSync(
    esmIndex,
    `export { HybridSuspense } from "./dispatcher";\n`,
    "utf8"
  );
  fs.writeFileSync(
    esmDispatcher,
    `import { ServerPart } from "./server-part.js";\n` +
      `import { ClientPart } from "./client-part.js";\n` +
      `// Attempted traversal outside package dir must be ignored:\n` +
      `import { ESCAPED } from "../../../../outside-client.js";\n` +
      `export function HybridSuspense(props) {\n` +
      `  return props.mode === "client" ? ClientPart(props) : ServerPart(props, ESCAPED);\n` +
      `}\n`,
    "utf8"
  );
  fs.writeFileSync(
    esmServerPart,
    `export function ServerPart(props) { return props; }\n`,
    "utf8"
  );
  fs.writeFileSync(
    esmClientPart,
    `"use client";\nexport function ClientPart(props) { return props; }\n`,
    "utf8"
  );
  fs.writeFileSync(
    esmDts,
    `"use client";\nexport declare function ClientPart(props: any): any;\n`,
    "utf8"
  );

  // CJS entry (NO "use client") -> require("./dispatcher.cjs") -> require("./client-part.cjs")
  const cjsIndex = path.join(cjsDir, "index.cjs");
  const cjsDispatcher = path.join(cjsDir, "dispatcher.cjs");
  const cjsServerPart = path.join(cjsDir, "server-part.cjs");
  const cjsClientPart = path.join(cjsDir, "client-part.cjs");

  fs.writeFileSync(
    cjsIndex,
    `module.exports = require("./dispatcher.cjs");\n`,
    "utf8"
  );
  fs.writeFileSync(
    cjsDispatcher,
    `const { ServerPart } = require("./server-part.cjs");\n` +
      `const { ClientPart } = require("./client-part.cjs");\n` +
      `exports.HybridSuspense = function (props) {\n` +
      `  return props.mode === "client" ? ClientPart(props) : ServerPart(props);\n` +
      `};\n`,
    "utf8"
  );
  fs.writeFileSync(
    cjsServerPart,
    `exports.ServerPart = function (props) { return props; };\n`,
    "utf8"
  );
  fs.writeFileSync(
    cjsClientPart,
    `"use client";\nexports.ClientPart = function (props) { return props; };\n`,
    "utf8"
  );

  return {
    esmIndex: path.resolve(esmIndex),
    esmDispatcher: path.resolve(esmDispatcher),
    esmServerPart: path.resolve(esmServerPart),
    esmClientPart: path.resolve(esmClientPart),
    esmDts: path.resolve(esmDts),
    cjsIndex: path.resolve(cjsIndex),
    cjsDispatcher: path.resolve(cjsDispatcher),
    cjsServerPart: path.resolve(cjsServerPart),
    cjsClientPart: path.resolve(cjsClientPart),
    outsideClient: path.resolve(outsideClient),
  };
}

test("scanProjectDependenciesForClientComponentsAsync discovers internal 'use client' submodules in hybrid ESM+CJS packages", async () => {
  const tmpRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "dinou-hybrid-scan-async-")
  );
  try {
    const files = setupHybridPackageProject(tmpRoot);
    const discovered = new Set();

    await scanProjectDependenciesForClientComponentsAsync(
      tmpRoot,
      discovered,
      useClientRegex
    );

    assert.ok(
      discovered.has(files.esmClientPart),
      `Expected ESM internal 'use client' submodule to be discovered: ${files.esmClientPart}\nActual: ${JSON.stringify([...discovered])}`
    );
    assert.ok(
      discovered.has(files.cjsClientPart),
      `Expected CJS internal 'use client' submodule to be discovered: ${files.cjsClientPart}\nActual: ${JSON.stringify([...discovered])}`
    );

    // Entry/server/declaration/out-of-package files must NOT be misclassified as client modules
    assert.equal(discovered.has(files.esmIndex), false);
    assert.equal(discovered.has(files.esmDispatcher), false);
    assert.equal(discovered.has(files.esmServerPart), false);
    assert.equal(discovered.has(files.esmDts), false);
    assert.equal(discovered.has(files.cjsIndex), false);
    assert.equal(discovered.has(files.cjsDispatcher), false);
    assert.equal(discovered.has(files.cjsServerPart), false);
    assert.equal(discovered.has(files.outsideClient), false);
  } finally {
    removeDirSafe(tmpRoot);
  }
});

test("scanProjectDependenciesForClientComponents (sync) discovers internal 'use client' submodules in hybrid ESM+CJS packages", () => {
  const tmpRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "dinou-hybrid-scan-sync-")
  );
  try {
    const files = setupHybridPackageProject(tmpRoot);
    const discovered = new Set();

    scanProjectDependenciesForClientComponents(
      tmpRoot,
      discovered,
      useClientRegex
    );

    assert.ok(
      discovered.has(files.esmClientPart),
      `Expected ESM internal 'use client' submodule to be discovered (sync): ${files.esmClientPart}\nActual: ${JSON.stringify([...discovered])}`
    );
    assert.ok(
      discovered.has(files.cjsClientPart),
      `Expected CJS internal 'use client' submodule to be discovered (sync): ${files.cjsClientPart}\nActual: ${JSON.stringify([...discovered])}`
    );
    assert.equal(discovered.has(files.outsideClient), false);
  } finally {
    removeDirSafe(tmpRoot);
  }
});
