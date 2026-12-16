import { Suspense, type ReactNode } from "react";
import { getContext } from "dinou";
import { getExtraHeader } from "../../state";

async function RevalHdrHole({ scope }: { scope: string }) {
  await new Promise((r) => setTimeout(r, 8));
  const ctx = getContext();
  const u = ctx?.req?.cookies?.psci_user || "anon";
  return <span data-testid="psci-reval-hdr-val">{`RHDR:${scope}:${u}`}</span>;
}

async function RevalExtraHole({ scope }: { scope: string }) {
  await new Promise((r) => setTimeout(r, 8));
  const ctx = getContext();
  const u = ctx?.req?.cookies?.psci_user || "anon";
  return <span data-testid="psci-reval-extra-val">{`REXTRA:${scope}:${u}`}</span>;
}

async function RevalFtrHole({ scope }: { scope: string }) {
  await new Promise((r) => setTimeout(r, 8));
  const ctx = getContext();
  const u = ctx?.req?.cookies?.psci_user || "anon";
  return <span data-testid="psci-reval-ftr-val">{`RFTR:${scope}:${u}`}</span>;
}

export default function PsciRevalLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { scope: string };
}) {
  const showExtra = getExtraHeader(params.scope);
  return (
    <section id="psci-reval-layout" data-scope={params.scope}>
      <div id="psci-reval-hdr-box">
        <Suspense fallback={<span>FB_RHDR</span>}>
          <RevalHdrHole scope={params.scope} />
        </Suspense>
      </div>
      {showExtra ? (
        <div id="psci-reval-extra-box">
          <Suspense fallback={<span>FB_REXTRA</span>}>
            <RevalExtraHole scope={params.scope} />
          </Suspense>
        </div>
      ) : null}
      <div id="psci-reval-children">{children}</div>
      <div id="psci-reval-ftr-box">
        <Suspense fallback={<span>FB_RFTR</span>}>
          <RevalFtrHole scope={params.scope} />
        </Suspense>
      </div>
    </section>
  );
}
