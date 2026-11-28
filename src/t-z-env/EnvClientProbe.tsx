"use client";

import { formatZ6PublicBadge } from "./shared";

export default function EnvClientProbe() {
  // 1. Direct access
  const directSecret = String(process.env.E2E_ENV_PRIVATE_SECRET);
  const directPublic = String(process.env.DINOU_PUBLIC_E2E_APP_TITLE);

  // 2. Destructuring
  const {
    E2E_ENV_PRIVATE_SECRET: destructuredSecret,
    DINOU_PUBLIC_E2E_APP_TITLE: destructuredPublic,
  } = process.env;

  // 3. Dynamic bracket access
  const privKey = "E2E_ENV_" + "PRIVATE_SECRET";
  const pubKey = "DINOU_PUBLIC_" + "E2E_APP_TITLE";
  const bracketSecret = String((process.env as Record<string, string | undefined>)[privKey]);
  const bracketPublic = String((process.env as Record<string, string | undefined>)[pubKey]);

  // 4. Aliased reference
  const envAlias = process.env as Record<string, string | undefined>;
  const aliasedSecret = String(envAlias.E2E_ENV_PRIVATE_SECRET);
  const aliasedPublic = String(envAlias.DINOU_PUBLIC_E2E_APP_TITLE);

  // 5. Shared helper
  const sharedBadge = formatZ6PublicBadge();

  return (
    <section
      data-testid="z6-e2e-client-probe"
      data-direct-secret={directSecret}
      data-destructured-secret={String(destructuredSecret)}
      data-bracket-secret={bracketSecret}
      data-aliased-secret={aliasedSecret}
      data-direct-public={directPublic}
      data-destructured-public={String(destructuredPublic)}
      data-bracket-public={bracketPublic}
      data-aliased-public={aliasedPublic}
      data-shared-badge={sharedBadge}
    >
      <p data-testid="z6-e2e-badge">{sharedBadge}</p>
    </section>
  );
}
