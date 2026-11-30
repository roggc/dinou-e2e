import { revalidatePage } from "dinou/server";

export default async function RevalFreshRandomPage() {
  await revalidatePage("/t-spa-fresh/random");
  return <div id="reval-ok">OK</div>;
}
