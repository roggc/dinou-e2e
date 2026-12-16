import { getContext } from "dinou";
import { DinouCacheSlot } from "dinou/server";
import { nextExecToken } from "../../../state";

export default async function PsciAlertsSlot({
  params,
}: {
  params: { shop: string };
}) {
  await new Promise((r) => setTimeout(r, 10));
  const ctx = getContext();
  const tier = ctx?.req?.cookies?.psci_alert_tier || "default-tier";
  return (
    <div data-testid="psci-alerts-resolved">
      <span>{`ALERTS_LIVE:${params.shop}:${tier}`}</span>
      <DinouCacheSlot id={`psci-alerts-slot-${params.shop}`} revalidate={3600}>
        {async () => {
          const tok = nextExecToken(`alerts-slot:${params.shop}`);
          return (
            <span data-testid="psci-alerts-slot-token" data-token={tok}>
              {`ALERTS_SLOT:${params.shop}`}
            </span>
          );
        }}
      </DinouCacheSlot>
    </div>
  );
}
