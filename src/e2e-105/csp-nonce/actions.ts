"use server";

import { getE2e105State, mutateE2e105State, resetE2e105State, type E2e105State } from "../state";

export async function z105IncrementAction(tag: string) {
  const s = getE2e105State();
  s.actionCount += 1;
  return { ok: true, count: s.actionCount, tag: `${tag}:${s.actionCount}` };
}

export async function z105MutateState(patch: Partial<E2e105State>) {
  return mutateE2e105State(patch);
}

export async function z105ResetState() {
  return resetE2e105State();
}
