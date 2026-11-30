import type { ReactNode } from "react";
import { ClientMountId } from "../client-mount";

let dynSubL2Seq = 0;

export default function DynSubLayout({ children }: { children: ReactNode }) {
  dynSubL2Seq += 1;
  const val = `l2-${dynSubL2Seq}-${Math.random().toString(36).slice(2, 10)}`;
  return (
    <div id="v1010-dyn-sub-layout">
      <span id="v1010-dyn-l2-val">{val}</span>
      <ClientMountId id="v1010-dyn-l2" />
      {children}
    </div>
  );
}
