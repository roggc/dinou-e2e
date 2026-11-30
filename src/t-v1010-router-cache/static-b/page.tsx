let staticSeq = 0;

export default function StaticBPage() {
  staticSeq += 1;
  const val = `sb-${staticSeq}-${Math.random().toString(36).slice(2, 10)}`;
  return (
    <main id="v1010-static-b-page">
      <span id="v1010-static-b-val">{val}</span>
    </main>
  );
}
