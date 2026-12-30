import type { ReactNode } from "react";

export default function LspRedirGuardLayout({
  children,
  user,
}: {
  children: ReactNode;
  user?: string;
}) {
  return (
    <section data-testid="lsp-rl-layout" data-rl-user={user || "none"}>
      {children}
    </section>
  );
}
