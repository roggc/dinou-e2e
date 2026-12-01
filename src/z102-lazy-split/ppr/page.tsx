import { Suspense } from "react";
import { getContext } from "dinou";
import { getState } from "../../e2e-101-103/state";
import { Z102LazyHostClient } from "../lazy-host-client";

async function Z102PprHole() {
  const ctx = getContext();
  const user = String(ctx?.req?.cookies?.z102_user || "guest");
  const s = getState();
  return <Z102LazyHostClient token={`ppr:${user}:${s.z102Seq}`} />;
}

export default function Z102PprPage() {
  const s = getState();
  return (
    <div id="z102-ppr-page">
      <div id="z102-ppr-shell-seq">{`shell:${s.z102PprShellSeq}`}</div>
      <Suspense fallback={<div id="z102-ppr-hole-fb">Loading PPR hole...</div>}>
        <Z102PprHole />
      </Suspense>
    </div>
  );
}
