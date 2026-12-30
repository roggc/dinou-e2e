import type { ReactNode } from "react";

export default function LspDynLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { lang: string };
}) {
  return (
    <section data-testid="lsp-dyn-layout" data-lang={params.lang}>
      {children}
    </section>
  );
}
