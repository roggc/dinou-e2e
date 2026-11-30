import { getContext } from "dinou/server";

let dynImpSeq = 0;

export default function DynImplicitPage() {
  // Implicit dynamic bailout without exporting revalidate = 0
  const ua = String(getContext()?.req?.headers?.["user-agent"] || "unknown");
  dynImpSeq += 1;
  const val = `di-${dynImpSeq}-${Math.random().toString(36).slice(2, 10)}`;
  return (
    <main id="v1010-dyn-imp-page" data-ua-len={String(ua.length)}>
      <span id="v1010-dyn-imp-val">{val}</span>
    </main>
  );
}
