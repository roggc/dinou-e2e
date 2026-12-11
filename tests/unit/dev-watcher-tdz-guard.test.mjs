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

function collectJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "compiled") continue;
      collectJsFiles(full, out);
    } else if (/\.(?:m?js|jsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Extracts the body of a function declaration starting at `function <name>(` or `async function <name>(`.
 */
function extractFunctionSource(source, fnName) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${fnName}\\s*\\(`);
  const match = re.exec(source);
  assert.ok(match, `Expected function ${fnName}() to exist in dinou/node/dev.js`);
  const braceStart = source.indexOf("{", match.index);
  assert.ok(braceStart !== -1, `Expected body brace for ${fnName}()`);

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

test("dinou/node/dev.js hot-reload watchers chain .finally() instead of TDZ self-referencing const async IIFE", () => {
  const devPath = path.join(DINOU_ROOT, "node", "dev.js");
  const source = fs.readFileSync(devPath, "utf8");

  const targetFunctions = [
    { name: "syncSsrEngine", promiseVar: "promise" },
    { name: "triggerEnvReload", promiseVar: "runPromise" },
    { name: "triggerTsconfigReload", promiseVar: "runPromise" },
    { name: "triggerDinouConfigReload", promiseVar: "runPromise" },
  ];

  for (const { name, promiseVar } of targetFunctions) {
    const fnSrc = extractFunctionSource(source, name);

    // Must NOT use `const runPromise = (async () => ...` (TDZ trap)
    assert.doesNotMatch(
      fnSrc,
      new RegExp(`const\\s+${promiseVar}\\s*=\\s*\\(async\\s*\\(`),
      `${name}() must not bind '${promiseVar}' with const on a self-referencing async IIFE`
    );

    // Must chain `.finally(() => { ... })` outside the async IIFE body
    assert.match(
      fnSrc,
      /\}\)\(\)\.finally\(\(\)\s*=>\s*\{/,
      `${name}() must clear its active promise inside an async .finally() microtask callback`
    );
  }
});

test("no JS/JSX module in dinou/ has a self-referencing const async-IIFE TDZ anti-pattern", () => {
  const files = collectJsFiles(DINOU_ROOT);
  assert.ok(files.length > 0, "Expected dinou/ JS files to exist");

  const violations = [];
  const constAsyncIifeRe = /const\s+([A-Za-z_$][\w$]*)\s*=\s*\(async\s*\(/g;

  for (const filePath of files) {
    const src = fs.readFileSync(filePath, "utf8");
    let m;
    while ((m = constAsyncIifeRe.exec(src)) !== null) {
      const varName = m[1];
      // Find the matching `})();` of this IIFE (bounded scan)
      const startIdx = m.index;
      const snippet = src.slice(startIdx, startIdx + 6000);
      const iifeEnd = snippet.indexOf("})();");
      if (iifeEnd === -1) continue;
      const iifeBody = snippet.slice(m[0].length, iifeEnd);
      // Flag any reference to the const binding inside the IIFE body itself
      const selfRefRe = new RegExp(`\\b${varName}\\b`);
      if (selfRefRe.test(iifeBody)) {
        violations.push(
          `${path.relative(DINOU_ROOT, filePath)}: const ${varName} = (async () => { ... ${varName} ... })()`
        );
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Found self-referencing const async-IIFE TDZ anti-patterns:\n${violations.join("\n")}`
  );
});
