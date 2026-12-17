import type { ReactNode } from "react";

export default function TRwAlphaLayout({ children }: { children: ReactNode }) {
  return (
    <section data-testid="trw-layout-alpha">
      <span>TRW_LAYOUT_ALPHA</span>
      {children}
    </section>
  );
}
