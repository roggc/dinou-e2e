"use server";

import { revalidateLayout } from "dinou/server";
import { setExtraHeader } from "./state";

export async function toggleScopedExtraHeaderAndRevalidate(
  scope: string,
  enabled: boolean
) {
  setExtraHeader(scope, Boolean(enabled));
  await revalidateLayout(`/t-ppr-scoped-cold-isg/reval/${scope}`);
  return { ok: true, scope, enabled: Boolean(enabled) };
}
