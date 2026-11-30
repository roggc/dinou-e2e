import { revalidatePage } from "dinou/server";

export default async function RevalTtlPage() {
  await revalidatePage("/t-v1010-router-cache/ttl-page");
  return <div id="v1010-reval-ttl-ok">OK</div>;
}
