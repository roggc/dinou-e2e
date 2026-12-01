import { E2eStateBridge } from "../../e2e-101-103/ui";
import { getState } from "../../e2e-101-103/state";
import { Z103ProtectedControls } from "../mw-gate-client";

export default function Z103ProtectedPage() {
  const s = getState();
  return (
    <main id="z103-protected-view">
      <E2eStateBridge />
      <h1>Z103 Protected Area</h1>
      <div id="z103-protected-secret">Z103_PROTECTED_SECRET_CANARY_7741</div>
      <div id="z103-protected-count">{s.z103ProtectedCount}</div>
      <Z103ProtectedControls initialCount={s.z103ProtectedCount} />
    </main>
  );
}
