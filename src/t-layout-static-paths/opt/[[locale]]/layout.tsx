import type { ReactNode } from "react";

export default function LspOptLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { locale?: string };
}) {
  return (
    <section
      data-testid="lsp-opt-layout"
      data-locale={params?.locale || "default"}
    >
      {children}
    </section>
  );
}
