import { Suspense, type ReactNode } from "react";

export default function PsciOpsLayout({
  children,
  alerts,
  params,
}: {
  children: ReactNode;
  alerts?: ReactNode;
  params: { shop: string };
}) {
  return (
    <div id="psci-ops-layout" data-shop={params.shop}>
      <section id="psci-ops-main">{children}</section>
      <aside id="psci-ops-alerts">
        <Suspense fallback={<span data-testid="psci-fb-alerts">FB_ALERTS</span>}>
          {alerts}
        </Suspense>
      </aside>
    </div>
  );
}
