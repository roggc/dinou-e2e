import type { ReactNode } from "react";

const ASYM_LAYOUT_SEQ_KEY = Symbol.for("dinou.e2e.lsp.asym.layout.seq");

export default function LspAsymLangLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { lang: string };
}) {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[ASYM_LAYOUT_SEQ_KEY] = g[ASYM_LAYOUT_SEQ_KEY] || {});
  const seq = (map[params.lang] = (map[params.lang] || 0) + 1);

  return (
    <section
      data-testid="lsp-asym-layout"
      data-asym-lang={params.lang}
      data-asym-layout-seq={String(seq)}
    >
      {children}
    </section>
  );
}
