import { nextIsgEdgeCounter } from "../../state";

export default async function IsgMixedPage({
  params,
}: {
  params: { slug: string };
}) {
  const seq = nextIsgEdgeCounter("mixed", params.slug);
  await new Promise((r) => setTimeout(r, 80));
  return (
    <main
      data-testid="isge-mixed-page"
      data-slug={params.slug}
      data-seq={String(seq)}
    >
      {`ISGE_MIXED:${params.slug}:seq:${seq}`}
    </main>
  );
}
