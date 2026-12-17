import { Suspense } from "react";
import { getContext } from "dinou";
import { TRwShopControls } from "../../client-controls";

async function BetaLiveHole() {
  await new Promise((r) => setTimeout(r, 8));
  const ctx = getContext() as any;
  return (
    <span data-testid="trw-hole-beta">
      {`BETA_HOLE:pub=${ctx?.req?.publicPath}|int=${ctx?.req?.path}`}
    </span>
  );
}

export default function TRwBetaPage() {
  return (
    <article data-testid="trw-page-beta">
      <Suspense fallback={<span>FB_BETA</span>}>
        <BetaLiveHole />
      </Suspense>
      <TRwShopControls variant="beta" />
    </article>
  );
}
