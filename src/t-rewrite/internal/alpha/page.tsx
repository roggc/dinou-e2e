import { Suspense } from "react";
import { getContext } from "dinou";
import { DinouCacheSlot } from "dinou/server";
import { readRwState } from "../../state";
import { TRwShopControls } from "../../client-controls";

async function AlphaLiveHole() {
  await new Promise((r) => setTimeout(r, 8));
  const ctx = getContext() as any;
  return (
    <span data-testid="trw-hole-alpha">
      {`ALPHA_HOLE:pub=${ctx?.req?.publicPath}|int=${ctx?.req?.path}`}
    </span>
  );
}

export default function TRwAlphaPage() {
  const s = readRwState();
  return (
    <article data-testid="trw-page-alpha">
      <span data-testid="trw-alpha-shell">{`SHELL:${s.alphaShell}`}</span>
      <DinouCacheSlot id="trw-alpha-slot" tag="trw-alpha-slot-tag" revalidate={3600}>
        {async () => {
          const live = readRwState();
          return <span data-testid="trw-alpha-slot">{`SLOT:${live.alphaSlot}`}</span>;
        }}
      </DinouCacheSlot>
      <Suspense fallback={<span>FB_ALPHA</span>}>
        <AlphaLiveHole />
      </Suspense>
      <TRwShopControls variant="alpha" />
    </article>
  );
}
