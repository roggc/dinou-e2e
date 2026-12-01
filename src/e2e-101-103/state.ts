export type E2e101103State = {
  z101PromiseSeq: number;
  z101DelayMs: number;
  z101ShouldReject: boolean;
  z101PprShellSeq: number;
  z102Seq: number;
  z102PprShellSeq: number;
  z103ProtectedCount: number;
};

const STATE_SYM = Symbol.for("dinou.e2e.101_103.state.v1");

export function createDefaultState(): E2e101103State {
  return {
    z101PromiseSeq: 100,
    z101DelayMs: 20,
    z101ShouldReject: false,
    z101PprShellSeq: 100,
    z102Seq: 100,
    z102PprShellSeq: 100,
    z103ProtectedCount: 0,
  };
}

export function getState(): E2e101103State {
  const g = globalThis as Record<symbol, E2e101103State>;
  if (!g[STATE_SYM]) g[STATE_SYM] = createDefaultState();
  return g[STATE_SYM];
}

export function mutateState(patch: Partial<E2e101103State>): E2e101103State {
  return Object.assign(getState(), patch);
}

export function resetState(): E2e101103State {
  const g = globalThis as Record<symbol, E2e101103State>;
  g[STATE_SYM] = createDefaultState();
  return g[STATE_SYM];
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
