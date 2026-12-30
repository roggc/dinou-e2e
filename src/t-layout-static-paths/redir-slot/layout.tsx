import type { ReactNode } from "react";

export default function LspRedirSlotLayout({
  children,
  guard,
}: {
  children: ReactNode;
  guard: ReactNode;
}) {
  return (
    <section data-testid="lsp-rs-layout">
      {guard}
      {children}
    </section>
  );
}
