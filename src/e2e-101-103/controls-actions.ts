"use server";
import { getState, mutateState, resetState, type E2e101103State } from "./state";

export async function e2eGetState() {
  return getState();
}

export async function e2eMutateState(patch: Partial<E2e101103State>) {
  return mutateState(patch);
}

export async function e2eResetState() {
  return resetState();
}
