export function formatZ6PublicBadge(): string {
  return `z6-pub:${String(process.env.DINOU_PUBLIC_E2E_APP_TITLE ?? "missing")}`;
}

export function checkZ6ServerSecret(ctxEnv?: Record<string, unknown>): boolean {
  const procSecret = process.env.E2E_ENV_PRIVATE_SECRET;
  const ctxSecret = ctxEnv?.E2E_ENV_PRIVATE_SECRET;
  return Boolean(
    (typeof procSecret === "string" && procSecret.length > 10) ||
      (typeof ctxSecret === "string" && ctxSecret.length > 10)
  );
}
