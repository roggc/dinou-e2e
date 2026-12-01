// tests/unit/ppr-runtime-waitforall.test.mjs
// Fast unit regression guard for Dinou 10.0.10 Check #101:
// Verifies that streamDynamicHoles() in dinou/core/ppr-runtime.js passes
// `waitForAll: true` to platformContext.renderHtmlStream() across ALL THREE
// buffered HTML rendering paths (ancestor skeleton, direct fallback, and hole error),
// preventing React #419 hydration errors when PPR dynamic holes render suspending
// Client Components such as React 19 `use(promise)`.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

function resolveDinouCoreUrl(fileName) {
  const root = process.cwd();
  const candidates = [
    path.resolve(root, "dinou/core", fileName),
    path.resolve(root, "node_modules/dinou/dinou/core", fileName),
    path.resolve(root, "node_modules/dinou/core", fileName),
  ];
  const found = candidates.find((p) => fs.existsSync(p)) ?? candidates[0];
  return pathToFileURL(found).href;
}

test("streamDynamicHoles() passes waitForAll: true to renderHtmlStream across skeleton, direct fallback, and hole error paths", () => {
  const pprRuntimeUrl = resolveDinouCoreUrl("ppr-runtime.js");
  const reqCtxUrl = resolveDinouCoreUrl("request-context.js");

  const childScript = `
import assert from "node:assert/strict";
import React from "react";
import { streamDynamicHoles } from ${JSON.stringify(pprRuntimeUrl)};
import { requestStorage } from ${JSON.stringify(reqCtxUrl)};

function makeTextStream(text) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}

function makeMemoryWriter() {
  const decoder = new TextDecoder();
  const chunks = [];
  return {
    writer: {
      async write(u8) {
        chunks.push(decoder.decode(u8, { stream: true }));
      },
    },
    getOutput() {
      return chunks.join("");
    },
  };
}

const encoder = new TextEncoder();
const mockCtx = {
  req: { path: "/z101-unit", url: "http://localhost/z101-unit", method: "GET", headers: {}, cookies: {}, query: {} },
  res: { status() {}, setHeader() {}, cookie() {}, clearCookie() {}, redirect() {} },
  env: {},
  platformContext: {},
};

// 1. Ancestor-skeleton path
{
  const calls = [];
  const { writer, getOutput } = makeMemoryWriter();
  const AsyncHole = async () => React.createElement("span", { id: "ok-skel" }, "SKEL_OK");
  const node = React.createElement(
    React.Suspense,
    { fallback: React.createElement("span", null, "loading") },
    React.createElement(AsyncHole)
  );
  const shellContext = {
    pageTree: React.createElement("div", { "data-ppr-hole": "ppr-hole-1" }),
  };
  const platformContext = {
    async renderHtmlStream(_rscStream, options) {
      calls.push({ ...options });
      return makeTextStream('<dinou-ppr-extract data-h="ppr-hole-1"><span id="ok-skel">SKEL_OK</span></dinou-ppr-extract>');
    },
  };

  await requestStorage.run(mockCtx, () =>
    streamDynamicHoles(node, ["ppr-hole-1"], writer, encoder, platformContext, false, null, null, null, shellContext)
  );

  assert.equal(calls.length, 1, "Expected 1 renderHtmlStream call on skeleton path");
  assert.equal(calls[0].waitForAll, true, "Skeleton path MUST pass waitForAll: true");
  assert.ok(getOutput().includes("SKEL_OK"), "Skeleton output should include extracted hole HTML");
}

// 2. Direct fallback path (no shellContext)
{
  const calls = [];
  const { writer, getOutput } = makeMemoryWriter();
  const AsyncHole = async () => React.createElement("span", { id: "ok-direct" }, "DIRECT_OK");
  const node = React.createElement(
    React.Suspense,
    { fallback: React.createElement("span", null, "loading") },
    React.createElement(AsyncHole)
  );
  const platformContext = {
    async renderHtmlStream(_rscStream, options) {
      calls.push({ ...options });
      return makeTextStream('<span id="ok-direct">DIRECT_OK</span>');
    },
  };

  await requestStorage.run(mockCtx, () =>
    streamDynamicHoles(node, ["ppr-hole-1"], writer, encoder, platformContext, false, null, null, null, null)
  );

  assert.equal(calls.length, 1, "Expected 1 renderHtmlStream call on direct fallback path");
  assert.equal(calls[0].waitForAll, true, "Direct fallback path MUST pass waitForAll: true");
  assert.ok(getOutput().includes("DIRECT_OK"), "Direct fallback output should include hole HTML");
}

// 3. Hole error path
{
  const calls = [];
  const { writer, getOutput } = makeMemoryWriter();
  const FailingHole = async () => {
    throw new Error("UNIT_DELIBERATE_PPR_HOLE_CRASH");
  };
  const node = React.createElement(
    React.Suspense,
    { fallback: React.createElement("span", null, "loading") },
    React.createElement(FailingHole)
  );
  const platformContext = {
    async renderHtmlStream(_rscStream, options) {
      calls.push({ ...options });
      return makeTextStream("<div>PPR_ERR_HTML</div>");
    },
  };

  const origConsoleError = console.error;
  console.error = () => {};
  try {
    await requestStorage.run(mockCtx, () =>
      streamDynamicHoles(node, ["ppr-hole-1"], writer, encoder, platformContext, false, null, null, null, null)
    );
  } finally {
    console.error = origConsoleError;
  }

  assert.equal(calls.length, 1, "Expected 1 renderHtmlStream call on hole error path");
  assert.equal(calls[0].waitForAll, true, "Hole error path MUST pass waitForAll: true");
  assert.ok(getOutput().includes("PPR_ERR_HTML"), "Hole error output should include rendered error HTML");
}

console.log("PPR_WAITFORALL_3_PATHS_OK");
`;

  const out = execFileSync(
    process.execPath,
    ["--conditions=react-server", "--input-type=module", "-e", childScript],
    { cwd: process.cwd(), encoding: "utf8", timeout: 30000 }
  );
  assert.ok(out.includes("PPR_WAITFORALL_3_PATHS_OK"), `Unexpected child output: ${out}`);
});
