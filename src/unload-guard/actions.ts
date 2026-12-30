"use server";

import { getUnloadGuardState } from "./state";

export async function saveDraft(text: string) {
  const s = getUnloadGuardState();
  s.saveCount += 1;
  return { savedText: text, count: s.saveCount };
}

export async function saveDraftSlow(text: string, delayMs = 600) {
  const clamped = Math.max(50, Math.min(Number(delayMs) || 600, 3000));
  await new Promise((resolve) => setTimeout(resolve, clamped));
  const s = getUnloadGuardState();
  s.saveCount += 1;
  return { savedText: text, count: s.saveCount };
}

export async function otherServerFn(tag: string) {
  const s = getUnloadGuardState();
  s.otherCount += 1;
  return { ok: true, tag, count: s.otherCount };
}
