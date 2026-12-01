import { getE2e104State } from "../state";
import { SkewClient } from "./skew-client";

export default function Page() {
  const s = getE2e104State();
  return (
    <main id="z104-page">
      <h1>Z104 Deployment Skew, Fuzzing &amp; SSE</h1>
      <SkewClient initialCount={s.z104PingCount} />
    </main>
  );
}
