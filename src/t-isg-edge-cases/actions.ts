"use server";

import { getRecoverFlags } from "./state";

export async function setRecoverFlagAction(
  mode: string,
  slug: string,
  state: string
) {
  const flags = getRecoverFlags();
  const key = `${mode}:${slug}`;
  if (state === "ok") {
    delete flags[key];
  } else {
    flags[key] = state;
  }
  return { ok: true, key, state };
}
