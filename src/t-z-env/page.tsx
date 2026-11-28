import { getContext } from "dinou/server";
import EnvClientProbe from "./EnvClientProbe";
import { checkZ6ServerSecret } from "./shared";

export default function Z6EnvPage() {
  const ctx = getContext();
  const hasServerSecret = checkZ6ServerSecret(ctx?.env);
  return (
    <main data-testid="z6-e2e-page" data-server-secret-present={String(hasServerSecret)}>
      <h1>Z6 Env Isolation E2E</h1>
      <EnvClientProbe />
    </main>
  );
}
