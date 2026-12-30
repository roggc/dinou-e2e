import { getRecoverFlags } from "../../../state";

export const revalidate = 3600;

export function validateParams({
  mode,
  slug,
}: {
  mode: string;
  slug: string;
}) {
  const flags = getRecoverFlags();
  return flags[`${mode}:${slug}`] !== "fail-404-validate";
}
