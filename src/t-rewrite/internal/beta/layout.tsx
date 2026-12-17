import type { ReactNode } from "react";

export default function TRwBetaLayout({ children }: { children: ReactNode }) {
  return (
    <section data-testid="trw-layout-beta">
      <span>TRW_LAYOUT_BETA</span>
      {children}
    </section>
  );
}
