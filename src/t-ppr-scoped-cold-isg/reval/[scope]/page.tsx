import { Suspense } from "react";
import { getContext } from "dinou";
import { PsciClientControls } from "../../client-controls";
import { nextExecToken } from "../../state";

async function RevalPageHole({
  scope,
  label,
}: {
  scope: string;
  label: string;
}) {
  await new Promise((r) => setTimeout(r, 8));
  const ctx = getContext();
  const u = ctx?.req?.cookies?.psci_user || "anon";
  const tag = ctx?.req?.query?.tag || "notag";
  return (
    <span data-testid={`psci-reval-page-${label}`}>{`RPAGE_${label}:${scope}:${u}:${tag}`}</span>
  );
}

export default function PsciRevalPage({
  params,
}: {
  params: { scope: string };
}) {
  const pageShellToken = nextExecToken(`reval-page-shell:${params.scope}`);
  return (
    <div
      id="psci-reval-page"
      data-testid="psci-reval-page"
      data-page-shell-token={pageShellToken}
    >
      <PsciClientControls label={`reval-${params.scope}`} revalScope={params.scope} />
      <div id="psci-reval-box-a">
        <Suspense fallback={<span>FB_RA</span>}>
          <RevalPageHole scope={params.scope} label="A" />
        </Suspense>
      </div>
      <div id="psci-reval-box-b">
        <Suspense fallback={<span>FB_RB</span>}>
          <RevalPageHole scope={params.scope} label="B" />
        </Suspense>
      </div>
      <div id="psci-reval-box-c">
        <Suspense fallback={<span>FB_RC</span>}>
          <RevalPageHole scope={params.scope} label="C" />
        </Suspense>
      </div>
    </div>
  );
}
