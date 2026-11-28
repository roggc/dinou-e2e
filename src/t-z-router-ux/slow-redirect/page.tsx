import { getContext } from "dinou";

export default async function SlowRedirectPage() {
  const ctx = getContext();
  await new Promise((resolve) => setTimeout(resolve, 1200));
  ctx?.res?.redirect("/t-z-router-ux/redirect-target");
  return <main id="z7-slow-redirect-fallback">Redirecting...</main>;
}
