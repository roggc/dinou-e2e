import { Suspense } from "react";
import { getContext } from "dinou";
import { getE2e105State } from "../../state";
import { Z105SsrClient } from "../csp-client";

async function Z105SsrHole() {
  const ctx = getContext();
  const hasNonce = Boolean(ctx?.cspNonce);
  await new Promise((r) => setTimeout(r, 40));
  const s = getE2e105State();
  return (
    <div id="z105-ssr-hole-box">
      <div id="z105-ssr-hole-seq">{s.holeSeq}</div>
      <div id="z105-ssr-nonce-present">{hasNonce ? "yes" : "no"}</div>
    </div>
  );
}

export default function Z105SsrPage() {
  return (
    <main id="z105-ssr-page">
      <h1>Z105 Dynamic SSR CSP Nonce</h1>
      <Z105SsrClient />
      <Suspense fallback={<div id="z105-ssr-fb">Loading SSR hole...</div>}>
        <Z105SsrHole />
      </Suspense>
    </main>
  );
}
