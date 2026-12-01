import { getContext, Link } from "dinou";
import { E2eStateBridge } from "../../e2e-101-103/ui";
import { Z103LoginControls } from "../mw-gate-client";

export default function Z103LoginPage() {
  const ctx = getContext();
  const fromParam = String(ctx?.req?.query?.from || "");
  return (
    <main id="z103-login-view">
      <E2eStateBridge />
      <h1>Z103 Login</h1>
      <div id="z103-login-from">{fromParam}</div>
      <Z103LoginControls />
      <Link id="link-z103-back-public" href="/z103-mw-gate/public">
        Back to Public
      </Link>
    </main>
  );
}
