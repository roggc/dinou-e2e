const RW_STATE_KEY = Symbol.for("dinou.e2e.tRewrite.state");

interface TRwState {
  alphaShell: number;
  alphaSlot: number;
}

function getState(): TRwState {
  const g = globalThis as Record<symbol, TRwState | undefined>;
  if (!g[RW_STATE_KEY]) {
    g[RW_STATE_KEY] = { alphaShell: 100, alphaSlot: 100 };
  }
  return g[RW_STATE_KEY]!;
}

export function readRwState(): TRwState {
  return { ...getState() };
}

export function writeRwState(patch: Partial<TRwState>): TRwState {
  const s = getState();
  Object.assign(s, patch);
  return { ...s };
}
