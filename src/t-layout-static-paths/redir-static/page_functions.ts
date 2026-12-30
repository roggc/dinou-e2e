import { getContext } from "dinou";

export function getProps() {
  getContext()?.res?.redirect("/t-layout-static-paths/redir-target");
  return {};
}
