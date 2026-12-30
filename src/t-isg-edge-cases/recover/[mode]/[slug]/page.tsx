import { getContext } from "dinou";
import { getRecoverFlags, nextIsgEdgeCounter } from "../../../state";

export default function IsgRecoverPage({
  params,
}: {
  params: { mode: string; slug: string };
}) {
  const flags = getRecoverFlags();
  const key = `${params.mode}:${params.slug}`;
  const state = flags[key];

  if (state === "fail-500") {
    throw new Error(`ISGE_TRANSIENT_500_${params.slug}`);
  }
  if (state === "fail-404") {
    getContext()?.res?.status(404);
    return (
      <main data-testid="isge-rec-404">{`ISGE_404:${params.slug}`}</main>
    );
  }
  if (state === "fail-410") {
    getContext()?.res?.status(410);
    return (
      <main data-testid="isge-rec-410">{`ISGE_410:${params.slug}`}</main>
    );
  }
  if (state === "fail-302") {
    getContext()?.res?.redirect("/t-isg-edge-cases/target");
    return null;
  }

  const seq = nextIsgEdgeCounter("recover", key);
  return (
    <main
      data-testid="isge-rec-ok"
      data-mode={params.mode}
      data-slug={params.slug}
      data-seq={String(seq)}
    >
      {`ISGE_RECOVER_OK:${params.mode}:${params.slug}:seq:${seq}`}
    </main>
  );
}
