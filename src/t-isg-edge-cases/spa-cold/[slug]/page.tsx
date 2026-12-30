import { nextIsgEdgeCounter } from "../../state";

export default function SpaColdPage({
  params,
}: {
  params: { slug: string };
}) {
  const pseq = nextIsgEdgeCounter("spa-cold-page", params.slug);
  return (
    <main
      data-testid="isge-sc-page"
      data-slug={params.slug}
      data-pseq={String(pseq)}
    >
      {`ISGE_SPACOLD:${params.slug}:seq:${pseq}`}
    </main>
  );
}
