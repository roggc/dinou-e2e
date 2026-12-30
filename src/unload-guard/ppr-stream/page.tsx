import { Suspense } from "react";
import { getContext } from "dinou";

async function SlowPprHole() {
  const ctx = getContext();
  const tag = String(ctx?.req?.query?.tag || "stream");
  const rawDelay = Number(ctx?.req?.query?.delayMs);
  const delayMs =
    Number.isFinite(rawDelay) && rawDelay >= 50
      ? Math.min(rawDelay, 3000)
      : 500;
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  return <span data-testid="ppr-hole-resolved">{`ppr-hole:${tag}`}</span>;
}

export default function UnloadGuardPprStreamPage() {
  return (
    <main data-testid="ppr-stream-page">
      <h1>Unload Guard Streaming PPR</h1>
      <a href="/unload-guard/other" data-testid="ppr-nav-link">
        Navigate Away During Stream
      </a>
      <div data-testid="ppr-hole-region">
        <Suspense
          fallback={<span data-testid="ppr-hole-fallback">Streaming hole...</span>}
        >
          <SlowPprHole />
        </Suspense>
      </div>
    </main>
  );
}
