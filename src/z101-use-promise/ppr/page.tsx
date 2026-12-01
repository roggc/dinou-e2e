import { Suspense } from "react";
import { getContext } from "dinou";
import { getState, sleep } from "../../e2e-101-103/state";
import { Z101PprPromiseConsumer, type Z101PprPayload } from "../promise-client";

async function makeUserPromise(user: string, seq: number): Promise<Z101PprPayload> {
  await sleep(40);
  return { user, seq };
}

async function Z101PprHole() {
  const ctx = getContext();
  const user = String(ctx?.req?.cookies?.z101_user || "guest");
  const s = getState();
  return <Z101PprPromiseConsumer userPromise={makeUserPromise(user, s.z101PromiseSeq)} />;
}

export default function Z101PprPromisePage() {
  const s = getState();
  return (
    <div id="z101-ppr-page">
      <div id="z101-ppr-shell-seq">{`shell:${s.z101PprShellSeq}`}</div>
      <Suspense fallback={<div id="z101-ppr-hole-fb">Loading PPR hole...</div>}>
        <Z101PprHole />
      </Suspense>
    </div>
  );
}
