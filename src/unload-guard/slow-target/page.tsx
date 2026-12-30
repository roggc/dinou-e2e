export default function SlowTargetPage({
  delayedAt,
}: {
  delayedAt?: number;
}) {
  return (
    <main data-testid="slow-target-page">
      <h1>Unload Guard Slow Target</h1>
      <span data-testid="slow-target-ts">{String(delayedAt ?? 0)}</span>
    </main>
  );
}
