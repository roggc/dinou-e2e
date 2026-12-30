import { getContext } from "dinou";

export default function LspGuardSlot() {
  const ctx = getContext();
  if (ctx?.req?.cookies?.lsp_rs_auth !== "ok") {
    ctx?.res?.redirect("/t-layout-static-paths/redir-target");
    return null;
  }
  return <aside data-testid="lsp-rs-guard">LSP_RS_GUARD_OK</aside>;
}
