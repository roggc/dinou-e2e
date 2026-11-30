import { revalidatePage } from "dinou/server";

export default async function RevalStaticPage() {
  await revalidatePage("/t-v1010-router-cache/static-b");
  return <div id="v1010-reval-static-ok">OK</div>;
}
