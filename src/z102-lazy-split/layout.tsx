import type { ReactNode } from "react";
import { Link } from "dinou";
import { E2eStateBridge, LayoutProbe } from "../e2e-101-103/ui";

export default function Z102LazySplitLayout({ children }: { children: ReactNode }) {
  return (
    <section id="z102-layout-shell">
      <E2eStateBridge />
      <LayoutProbe id="z102-layout" label="Z102 Layout" />
      <nav>
        <Link id="link-z102-hub" href="/z102-lazy-split/hub">
          Hub
        </Link>{" "}
        <Link id="link-z102-ssr" href="/z102-lazy-split/ssr">
          SSR
        </Link>{" "}
        <Link id="link-z102-ppr" href="/z102-lazy-split/ppr">
          PPR
        </Link>
      </nav>
      <div id="z102-outlet">{children}</div>
    </section>
  );
}
