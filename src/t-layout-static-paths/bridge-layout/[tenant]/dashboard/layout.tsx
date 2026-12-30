import type { ReactNode } from "react";

const BL_LAYOUT_SEQ_KEY = Symbol.for("dinou.e2e.lsp.bl.layout.seq");

export default function LspBridgeDashLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { tenant: string };
}) {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[BL_LAYOUT_SEQ_KEY] = g[BL_LAYOUT_SEQ_KEY] || {});
  const seq = (map[params.tenant] = (map[params.tenant] || 0) + 1);

  return (
    <section
      data-testid="lsp-bl-layout"
      data-tenant={params.tenant}
      data-bl-layout-seq={String(seq)}
    >
      {children}
    </section>
  );
}
