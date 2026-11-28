import { ScrollOptOutTabs } from "../RouterUxControls";

export default function TallAPage() {
  return (
    <main id="z7-tall-a-page" style={{ minHeight: "3600px", padding: "16px" }}>
      <h1>Z7 Tall Page A</h1>
      <div style={{ height: "1100px" }}>Top spacer A</div>
      <section id="z7-tall-a-mid" style={{ padding: "24px", border: "1px solid #94a3b8" }}>
        <h2>Mid Section A</h2>
        <ScrollOptOutTabs />
      </section>
      <div style={{ height: "2200px" }}>Bottom spacer A</div>
      <footer id="z7-tall-a-footer">Footer A</footer>
    </main>
  );
}
