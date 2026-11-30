let dynExpSeq = 0;

export default function DynExplicitPage() {
  dynExpSeq += 1;
  const val = `de-${dynExpSeq}-${Math.random().toString(36).slice(2, 10)}`;
  return (
    <main id="v1010-dyn-exp-page">
      <span id="v1010-dyn-exp-val">{val}</span>
    </main>
  );
}
