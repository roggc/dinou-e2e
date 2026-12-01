import { getState } from "../../e2e-101-103/state";
import { Z102LazyHostClient } from "../lazy-host-client";

export default function Z102SsrPage() {
  const s = getState();
  return (
    <div id="z102-ssr-page">
      <Z102LazyHostClient token={`ssr:${s.z102Seq}`} />
    </div>
  );
}
