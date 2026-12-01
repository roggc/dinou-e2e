"use server";
import { getContext } from "dinou";
import { getState, mutateState } from "../e2e-101-103/state";

export async function z103SignInAction() {
  getContext()?.res?.cookie("z103_auth", "valid-session-103", { path: "/" });
  return { ok: true, status: "signed-in" };
}

// Intentionally does NOT duplicate auth checks inside the action so the replay test
// proves the onRequest middleware gate actually blocked the unauthenticated POST.
export async function z103ProtectedMutateAction() {
  const cur = getState();
  const next = mutateState({ z103ProtectedCount: cur.z103ProtectedCount + 1 });
  return { ok: true, count: next.z103ProtectedCount };
}
