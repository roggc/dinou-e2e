import { getContext } from "dinou";
import { nextExecToken } from "../../../state";

export default async function PsciCubeXPage({
  params,
}: {
  params: { shop: string };
}) {
  const ctx = getContext();
  const q = ctx?.req?.query?.q || "none";
  const pageToken = nextExecToken(`cubex-page:${params.shop}`);
  return (
    <article
      id="psci-cubex-page"
      data-testid="psci-cubex-page"
      data-shop={params.shop}
      data-page-token={pageToken}
      data-q={q}
    >
      {`CUBEX_PAGE:${params.shop}:${q}`}
    </article>
  );
}
