let ttlSeq = 0;

export default function TtlPage() {
  ttlSeq += 1;
  const val = `ttl-${ttlSeq}-${Math.random().toString(36).slice(2, 10)}`;
  return (
    <main id="v1010-ttl-page">
      <span id="v1010-ttl-val">{val}</span>
    </main>
  );
}
