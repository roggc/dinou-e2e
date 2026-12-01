import { Link } from "dinou";
import { E2eStateBridge } from "../../e2e-101-103/ui";

export default function Z103PublicPage() {
  return (
    <main id="z103-public-view">
      <E2eStateBridge />
      <h1>Z103 Public Landing</h1>
      <nav>
        <Link id="link-z103-protected" href="/z103-mw-gate/protected" prefetch={false}>
          Protected (No Prefetch)
        </Link>{" "}
        <Link id="link-z103-protected-prefetch" href="/z103-mw-gate/protected" prefetch>
          Protected (Prefetch)
        </Link>{" "}
        <Link id="link-z103-login" href="/z103-mw-gate/login">
          Login
        </Link>
      </nav>
    </main>
  );
}
