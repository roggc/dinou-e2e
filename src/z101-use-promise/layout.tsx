import type { ReactNode } from "react";
import { Link } from "dinou";
import { E2eStateBridge, LayoutProbe } from "../e2e-101-103/ui";

export default function Z101UsePromiseLayout({ children }: { children: ReactNode }) {
  return (
    <section id="z101-layout-shell">
      <E2eStateBridge />
      <LayoutProbe id="z101-layout" label="Z101 Layout" />
      <nav>
        <Link id="link-z101-hub" href="/z101-use-promise/hub">
          Hub
        </Link>{" "}
        <Link id="link-z101-ssr" href="/z101-use-promise/ssr">
          SSR
        </Link>{" "}
        <Link id="link-z101-ppr" href="/z101-use-promise/ppr">
          PPR
        </Link>
      </nav>
      <div id="z101-outlet">{children}</div>
    </section>
  );
}
