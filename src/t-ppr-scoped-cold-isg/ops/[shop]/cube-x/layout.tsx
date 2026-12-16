import type { ReactNode } from "react";
import { nextExecToken } from "../../../state";

export default async function PsciCubeXLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { shop: string };
}) {
  await new Promise((r) => setTimeout(r, 10));
  const layoutToken = nextExecToken(`cubex-layout:${params.shop}`);
  return (
    <div
      id="psci-cubex-layout"
      data-testid="psci-cubex-layout"
      data-shop={params.shop}
      data-layout-token={layoutToken}
    >
      <span data-testid="psci-cubex-layout-label">{`CUBEX_LAYOUT:${params.shop}`}</span>
      {children}
    </div>
  );
}
