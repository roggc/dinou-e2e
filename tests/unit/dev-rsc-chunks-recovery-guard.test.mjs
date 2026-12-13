import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = process.cwd();
const DINOU_ROOT = fs.existsSync(path.resolve(REPO_ROOT, "dinou", "cli.js"))
  ? path.resolve(REPO_ROOT, "dinou")
  : fs.existsSync(
        path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou", "cli.js")
      )
    ? path.resolve(REPO_ROOT, "node_modules", "dinou", "dinou")
    : path.resolve(REPO_ROOT, "node_modules", "dinou");

function extractFunctionSource(source, fnName) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${fnName}\\s*\\(`);
  const match = re.exec(source);
  assert.ok(match, `Expected function ${fnName}() to exist in dinou/node/dev.js`);
  const braceStart = source.indexOf("{", match.index);
  assert.ok(braceStart !== -1, `Expected opening brace for ${fnName}()`);

  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = braceStart; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "\\") i++;
      else if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === "\\") i++;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === "\\") i++;
      else if (ch === "`") inTemplate = false;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "`") {
      inTemplate = true;
      continue;
    }

    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return source.slice(match.index, i + 1);
      }
    }
  }
  throw new Error(`Unterminated function body for ${fnName}()`);
}

test("dinou/node/dev.js uses write:false on ctxA & ctxB and routes all rebuilds through rebuildRscEngine/rebuildSsrEngine", () => {
  const devPath = path.join(DINOU_ROOT, "node", "dev.js");
  const source = fs.readFileSync(devPath, "utf8");

  const rscCtxSrc = extractFunctionSource(source, "createRscContext");
  const ssrCtxSrc = extractFunctionSource(source, "createSsrContext");
  assert.match(
    rscCtxSrc,
    /\bwrite\s*:\s*false\b/,
    "createRscContext() must set write: false so failed rebuilds never wipe chunks/rsc from disk"
  );
  assert.match(
    ssrCtxSrc,
    /\bwrite\s*:\s*false\b/,
    "createSsrContext() must set write: false so failed rebuilds never wipe chunks/ssr from disk"
  );
  assert.match(
    ssrCtxSrc,
    /\bmetafile\s*:\s*true\b/,
    "createSsrContext() must set metafile: true to track shared non-'use client' SSR dependencies"
  );

  // Every raw ctxA.rebuild() / ctxB.rebuild() call must live solely inside rebuildRscEngine / rebuildSsrEngine
  const rawCtxAMatches = source.match(/\bctxA\.rebuild\s*\(/g) || [];
  const rawCtxBMatches = source.match(/\bctxB\.rebuild\s*\(/g) || [];
  assert.equal(
    rawCtxAMatches.length,
    1,
    `Expected exactly 1 ctxA.rebuild() call (inside rebuildRscEngine), found ${rawCtxAMatches.length}`
  );
  assert.equal(
    rawCtxBMatches.length,
    1,
    `Expected exactly 1 ctxB.rebuild() call (inside rebuildSsrEngine), found ${rawCtxBMatches.length}`
  );

  const rebuildRscSrc = extractFunctionSource(source, "rebuildRscEngine");
  const rebuildSsrSrc = extractFunctionSource(source, "rebuildSsrEngine");
  assert.match(rebuildRscSrc, /\bctxA\.rebuild\s*\(/);
  assert.match(rebuildRscSrc, /\bwriteEsbuildOutputs\s*\(/);
  assert.match(rebuildRscSrc, /\brscNeedsRecovery\s*=\s*false\b/);
  assert.match(rebuildRscSrc, /\brscNeedsRecovery\s*=\s*true\b/);

  assert.match(rebuildSsrSrc, /\bctxB\.rebuild\s*\(/);
  assert.match(rebuildSsrSrc, /\bwriteEsbuildOutputs\s*\(/);
  assert.match(rebuildSsrSrc, /\bupdateSsrInputFiles\s*\(/);
  assert.match(rebuildSsrSrc, /\bssrNeedsRecovery\s*=\s*false\b/);
  assert.match(rebuildSsrSrc, /\bssrNeedsRecovery\s*=\s*true\b/);

  assert.match(
    source,
    /\bisSsrTrackedFile\s*\(\s*absFilePath\s*\)/,
    "doRebuildBatch() must consult isSsrTrackedFile(absFilePath) to sync ctxB when shared non-'use client' deps change"
  );

  // Recovery guards must check both recovery flags and missing outfiles on disk
  assert.match(
    source,
    /hasServerChanges\s*\|\|\s*rscNeedsRecovery\s*\|\|\s*!fs\.existsSync\(rscOutfile\)/,
    "doRebuildBatch incremental path must trigger RSC recovery on rscNeedsRecovery or missing rscOutfile"
  );
  assert.match(
    source,
    /hasClientChanges\s*\|\|\s*ssrNeedsRecovery\s*\|\|\s*!fs\.existsSync\(ssrOutfile\)/,
    "doRebuildBatch incremental path must trigger SSR recovery on ssrNeedsRecovery or missing ssrOutfile"
  );

  // Startup stale chunks cleanup must exist
  assert.match(
    source,
    /fs\.rmSync\(path\.join\(devDir,\s*["']chunks["']\)/,
    "Startup cleanup must prune stale .dinou/node-dev/chunks once on boot"
  );

  // Failed rebuilds in doRebuildBatch() must discard stale pending HMR broadcasts
  const rebuildBatchSrc = extractFunctionSource(source, "doRebuildBatch");
  assert.match(
    rebuildBatchSrc,
    /catch\s*\([^)]*\)\s*\{[\s\S]*pendingBroadcastReload\s*=\s*false\s*;[\s\S]*pendingBroadcastRscPaths\.clear\(\)/,
    "doRebuildBatch() catch block must clear pendingBroadcastReload and pendingBroadcastRscPaths on failed rebuilds"
  );
});
