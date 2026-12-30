import type { ReactNode } from "react";
import { Link } from "dinou";
import { nextIsgEdgeCounter } from "../../state";

export default function SpaColdLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { slug: string };
}) {
  const lseq = nextIsgEdgeCounter("spa-cold-layout", params.slug);
  return (
    <section
      data-testid="isge-sc-layout"
      data-slug={params.slug}
      data-lseq={String(lseq)}
    >
      <header>
        <Link
          href="/t-isg-edge-cases"
          prefetch={false}
          data-testid="isge-back-hub"
        >
          Back Hub
        </Link>
        <span data-testid="isge-sc-lseq">{String(lseq)}</span>
      </header>
      {children}
    </section>
  );
}
