import { Suspense } from "react";
import { getContext } from "dinou";
import { getE2e105State } from "../state";
import { Z105CspClientPanel } from "./csp-client";

async function Z105DynamicHole() {
  const ctx = getContext();
  const user = String(ctx?.req?.cookies?.z105_user || "guest");
  const hasNonce = Boolean(ctx?.cspNonce);
  await new Promise((r) => setTimeout(r, 60));
  const s = getE2e105State();
  return (
    <div id="z105-hole-box">
      <div id="z105-hole-value">{`${user}:${s.holeSeq}`}</div>
      <div id="z105-server-nonce-present">{hasNonce ? "yes" : "no"}</div>
    </div>
  );
}

export default function Z105CspNoncePprPage() {
  const s = getE2e105State();
  return (
    <main id="z105-ppr-page">
      <h1>Z105 Strict CSP Nonce PPR</h1>
      <div id="z105-shell-seq">{s.shellSeq}</div>
      <Z105CspClientPanel />
      <Suspense fallback={<div id="z105-hole-fb">Loading CSP hole...</div>}>
        <Z105DynamicHole />
      </Suspense>
    </main>
  );
}
