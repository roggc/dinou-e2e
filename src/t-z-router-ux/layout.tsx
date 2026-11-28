import type { ReactNode } from "react";
import { RouterUxShellBar } from "./RouterUxControls";

export default function RouterUxLayout({ children }: { children: ReactNode }) {
  return (
    <div id="z7-router-ux-shell">
      <RouterUxShellBar />
      <div id="z7-router-ux-content">{children}</div>
    </div>
  );
}
