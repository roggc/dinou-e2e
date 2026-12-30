import { getContext } from "dinou";

export function getProps() {
  const ctx = getContext();
  if (ctx?.req?.cookies?.lsp_rl_auth !== "ok") {
    ctx?.res?.redirect("/t-layout-static-paths/redir-target");
    return {};
  }
  return { user: "authed-layout-user" };
}
