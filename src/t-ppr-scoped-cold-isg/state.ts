const STATE_KEY = Symbol.for("dinou.e2e.tPprScopedColdIsg.state");

interface PsciState {
  extraHeaderByScope: Record<string, boolean>;
  seqByKey: Record<string, number>;
}

function getState(): PsciState {
  const g = globalThis as Record<symbol, PsciState | undefined>;
  if (!g[STATE_KEY]) {
    g[STATE_KEY] = {
      extraHeaderByScope: {},
      seqByKey: {},
    };
  }
  return g[STATE_KEY]!;
}

export function getExtraHeader(scope: string): boolean {
  return Boolean(getState().extraHeaderByScope[scope]);
}

export function setExtraHeader(scope: string, enabled: boolean): boolean {
  const s = getState();
  s.extraHeaderByScope[scope] = Boolean(enabled);
  return s.extraHeaderByScope[scope];
}

export function nextExecToken(key: string): string {
  const s = getState();
  const next = (s.seqByKey[key] || 0) + 1;
  s.seqByKey[key] = next;
  return `${key}#${next}#${Date.now()}#${Math.random().toString(36).slice(2, 7)}`;
}
