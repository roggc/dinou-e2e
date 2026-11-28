import { Suspense } from "react";
import { Link } from "dinou";

async function SlowAsyncAnchorSection() {
  // Exceeds legacy 20 * 50ms = 1000ms polling limit!
  await new Promise((resolve) => setTimeout(resolve, 1250));
  return (
    <section
      id="anchor-bottom"
      data-async-anchor="ready"
      style={{
        padding: "32px",
        marginTop: "16px",
        background: "#dcfce7",
        border: "2px solid #16a34a",
      }}
    >
      <h2>Async Suspense Anchor Bottom Ready</h2>
    </section>
  );
}

export default function TallBPage() {
  return (
    <main id="z7-tall-b-page" style={{ minHeight: "3800px", padding: "16px" }}>
      <h1>Z7 Tall Page B</h1>
      <div style={{ display: "flex", gap: "12px", marginBottom: "16px" }}>
        <Link id="z7-same-page-hash-mid" href="#anchor-mid" prefetch={false}>
          Jump to #anchor-mid
        </Link>
        <Link id="z7-same-page-hash-bottom" href="#anchor-bottom" prefetch={false}>
          Jump to #anchor-bottom
        </Link>
      </div>
      <div style={{ height: "1400px" }}>Upper spacer B</div>
      <section
        id="anchor-mid"
        style={{ padding: "24px", background: "#dbeafe", border: "1px solid #2563eb" }}
      >
        <h2>Immediate Mid Anchor B</h2>
      </section>
      <div style={{ height: "1400px" }}>Lower spacer B</div>
      <Suspense fallback={<div id="z7-anchor-bottom-loading">Loading async anchor...</div>}>
        <SlowAsyncAnchorSection />
      </Suspense>
      <div style={{ height: "800px" }}>Tail spacer B</div>
    </main>
  );
}
