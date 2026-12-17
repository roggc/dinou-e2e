"use server";

import { redirect } from "dinou";
import { revalidatePath } from "dinou/server";
import { readRwState, writeRwState } from "./state";

export async function bumpAlphaShellAndRevalidate() {
  const nextVal = readRwState().alphaShell + 1;
  writeRwState({ alphaShell: nextVal });
  await revalidatePath("./");
  return { ok: true, nextVal };
}

export async function bumpAlphaSlotOnly() {
  const nextSlot = readRwState().alphaSlot + 1;
  writeRwState({ alphaSlot: nextSlot });
  return { ok: true, nextSlot };
}

export async function redirectRelativeFromShop() {
  redirect("./gracias");
}
