"use server";

import { revalidateTag } from "dinou/server";

const g = globalThis as any;

function getZ10State() {
  if (!g.__DINOU_Z10_STATE__) {
    g.__DINOU_Z10_STATE__ = {
      slotSeq: 1,
      actionCount: 0,
    };
  }
  return g.__DINOU_Z10_STATE__;
}

export async function getZ10SlotSeq(): Promise<number> {
  return getZ10State().slotSeq;
}

export async function submitCompiledNoteAction(
  prevState: { items: string[]; lastSeq: number },
  formData: FormData
): Promise<{ items: string[]; lastSeq: number }> {
  const raw = String(formData.get("note") || "").trim();
  const state = getZ10State();
  state.actionCount += 1;
  const entry = `${raw.toUpperCase()}#${state.actionCount}`;
  return {
    items: [...prevState.items, entry],
    lastSeq: state.actionCount,
  };
}

export async function bumpZ10SlotAction(): Promise<{ nextSlotSeq: number }> {
  const state = getZ10State();
  state.slotSeq += 1;
  await revalidateTag("z10-slot-tag");
  return { nextSlotSeq: state.slotSeq };
}

export async function resetZ10StateAction(): Promise<void> {
  g.__DINOU_Z10_STATE__ = { slotSeq: 1, actionCount: 0 };
  await revalidateTag("z10-slot-tag");
}
