// tests/unit/csp-nonce.test.mjs
// Fast Node.js unit regression guard for Dinou 10.0.10 Check #105:
// Verifies sanitizeCspNonce, extractNonceFromCspHeader, resolveCspNonce,
// createCspNonceHtmlRewriter (1-byte chunk splits), injectCspNonceIntoHtmlString,
// and applyCspNonceToHtmlResponse.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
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

const {
  sanitizeCspNonce,
  extractNonceFromCspHeader,
  resolveCspNonce,
  createCspNonceHtmlRewriter,
  injectCspNonceIntoHtmlString,
  applyCspNonceToHtmlResponse,
} = await import(resolveDinouCoreUrl("csp-nonce.js"));

test("sanitizeCspNonce rejects attribute breakout characters", () => {
  assert.equal(sanitizeCspNonce("AbCd1234+/=_-"), "AbCd1234+/=_-");
  assert.equal(sanitizeCspNonce('abc" onload="evil'), null);
  assert.equal(sanitizeCspNonce("abc def"), null);
  assert.equal(sanitizeCspNonce("<script>"), null);
  assert.equal(sanitizeCspNonce(""), null);
});

test("extractNonceFromCspHeader follows script-src-elem -> script-src -> default-src and ignores style-src", () => {
  assert.equal(
    extractNonceFromCspHeader(
      "style-src 'nonce-STYLEONLY'; script-src 'self' 'nonce-SCRIPT123' 'strict-dynamic'"
    ),
    "SCRIPT123"
  );
  assert.equal(
    extractNonceFromCspHeader("style-src 'nonce-STYLEONLY'; script-src 'self'"),
    null
  );
  assert.equal(
    extractNonceFromCspHeader("default-src 'self' 'nonce-DEF999'"),
    "DEF999"
  );
  assert.equal(
    extractNonceFromCspHeader("script-src 'nonce-OLD'; script-src-elem 'nonce-ELEM777'"),
    "ELEM777"
  );
});

test("resolveCspNonce follows priority: rootContext.cspNonce -> CSP header -> CSP-Report-Only -> x-nonce", () => {
  const reqWithHeader = new Request("http://localhost/", {
    headers: { "x-nonce": "FROM_REQ_HDR" },
  });
  const resWithCsp = new Response("", {
    headers: { "Content-Security-Policy": "script-src 'nonce-FROM_CSP'" },
  });
  const resWithRo = new Response("", {
    headers: { "Content-Security-Policy-Report-Only": "script-src 'nonce-FROM_RO'" },
  });

  assert.equal(
    resolveCspNonce({
      request: reqWithHeader,
      rootContext: { cspNonce: "FROM_CTX" },
      response: resWithCsp,
    }),
    "FROM_CTX"
  );
  assert.equal(
    resolveCspNonce({
      request: reqWithHeader,
      rootContext: {},
      response: resWithCsp,
    }),
    "FROM_CSP"
  );
  assert.equal(
    resolveCspNonce({
      request: reqWithHeader,
      rootContext: {},
      response: resWithRo,
    }),
    "FROM_RO"
  );
  assert.equal(
    resolveCspNonce({
      request: reqWithHeader,
      rootContext: {},
      response: new Response(""),
    }),
    "FROM_REQ_HDR"
  );
});

test("createCspNonceHtmlRewriter handles 1-byte chunk splits without touching comments, script bodies, or existing nonces", () => {
  const sample =
    "<!DOCTYPE html><html><head>" +
    "<!--<script>ignoredComment()</script>-->" +
    '<script type="importmap">{"imports":{"react":"/r.js"}}</script>' +
    '<script nonce="KEEP_ME">keep()</script>' +
    '<script type="module" src="/main.js" async=""></script>' +
    "</head><body>" +
    "<scripting>not a script tag café 🚀</scripting>" +
    '<script>var x = "<script>fake";</script>' +
    "</body></html>";

  // Feed 1 character at a time to stress every boundary split (`<scr` + `ipt`, `</scr` + `ipt>`, `<!--`)
  const rewriter = createCspNonceHtmlRewriter("N123");
  let chunkedOut = "";
  for (const ch of sample) {
    chunkedOut += rewriter.write(ch);
  }
  chunkedOut += rewriter.end();

  const wholeOut = injectCspNonceIntoHtmlString(sample, "N123");
  assert.equal(chunkedOut, wholeOut);

  assert.ok(chunkedOut.includes("<!--<script>ignoredComment()</script>-->"));
  assert.ok(chunkedOut.includes('<script nonce="N123" type="importmap">'));
  assert.ok(chunkedOut.includes('<script nonce="KEEP_ME">keep()</script>'));
  assert.ok(
    chunkedOut.includes('<script nonce="N123" type="module" src="/main.js" async=""></script>')
  );
  assert.ok(chunkedOut.includes("<scripting>not a script tag café 🚀</scripting>"));
  assert.ok(chunkedOut.includes('<script nonce="N123">var x = "<script>fake";</script>'));
});

test("applyCspNonceToHtmlResponse deletes stale Content-Length and skips non-HTML / compressed responses", async () => {
  const html = "<html><head><script>ok()</script></head></html>";
  const htmlRes = new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(html)),
    },
  });
  const stamped = applyCspNonceToHtmlResponse(htmlRes, "REQ_NONCE_1");
  assert.equal(stamped.headers.get("content-length"), null);
  assert.equal(
    await stamped.text(),
    '<html><head><script nonce="REQ_NONCE_1">ok()</script></head></html>'
  );

  const jsonRes = Response.json({ html: "<script>raw</script>" });
  const untouchedJson = applyCspNonceToHtmlResponse(jsonRes, "REQ_NONCE_1");
  assert.equal(untouchedJson, jsonRes);

  const gzRes = new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Encoding": "gzip",
    },
  });
  const untouchedGz = applyCspNonceToHtmlResponse(gzRes, "REQ_NONCE_1");
  assert.equal(untouchedGz, gzRes);
});
