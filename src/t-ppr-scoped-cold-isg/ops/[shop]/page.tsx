import { Suspense } from "react";
import { getContext } from "dinou";
import { DinouCacheSlot, noDynamic } from "dinou/server";
import { PsciClientControls } from "../../client-controls";

async function KpiStaticCard({ shop }: { shop: string }) {
  noDynamic();
  await new Promise((r) => setTimeout(r, 5));
  return <span data-testid="psci-kpi-1-val">{`KPI_1_CATALOG:${shop}`}</span>;
}

async function KpiDynamicCard({
  shop,
  index,
  name,
}: {
  shop: string;
  index: number;
  name: string;
}) {
  await new Promise((r) => setTimeout(r, 8));
  const ctx = getContext();
  const k = ctx?.req?.query?.k || "all";
  return (
    <div data-testid={`psci-kpi-${index}-val`}>
      <span>{`KPI_${index}_${name}:${shop}:${k}`}</span>
      <DinouCacheSlot id={`psci-kpi-slot-${shop}-${index}`} revalidate={3600}>
        {async () => <span>{`KSLOT_${index}`}</span>}
      </DinouCacheSlot>
    </div>
  );
}

export default function PsciOpsPage({ params }: { params: { shop: string } }) {
  const shop = params.shop;
  return (
    <div id="psci-kpi-grid" data-shop={shop}>
      <PsciClientControls label="ops" />
      <div id="psci-kpi-1">
        <Suspense fallback={<span>FB1</span>}>
          <KpiStaticCard shop={shop} />
        </Suspense>
      </div>
      <div id="psci-kpi-2">
        <Suspense fallback={<span>FB2</span>}>
          <KpiDynamicCard shop={shop} index={2} name="SALES" />
        </Suspense>
      </div>
      <div id="psci-kpi-3">
        <Suspense fallback={<span>FB3</span>}>
          <KpiDynamicCard shop={shop} index={3} name="ESCROW" />
        </Suspense>
      </div>
      <div id="psci-kpi-4">
        <Suspense fallback={<span>FB4</span>}>
          <KpiDynamicCard shop={shop} index={4} name="SHIPMENTS" />
        </Suspense>
      </div>
      <div id="psci-kpi-5">
        <Suspense fallback={<span>FB5</span>}>
          <KpiDynamicCard shop={shop} index={5} name="DISPUTES" />
        </Suspense>
      </div>
    </div>
  );
}
