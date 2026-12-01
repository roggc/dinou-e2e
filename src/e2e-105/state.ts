export type E2e105State = {
  shellSeq: number;
  holeSeq: number;
  actionCount: number;
};

const STATE_SYM = Symbol.for("dinou.e2e.105.state.v1");

export function getE2e105State(): E2e105State {
  const g = globalThis as Record<symbol, E2e105State>;
  if (!g[STATE_SYM]) g[STATE_SYM] = { shellSeq: 100, holeSeq: 100, actionCount: 0 };
  return g[STATE_SYM];
}

export function mutateE2e105State(patch: Partial<E2e105State>): E2e105State {
  return Object.assign(getE2e105State(), patch);
}

export function resetE2e105State(): E2e105State {
  const g = globalThis as Record<symbol, E2e105State>;
  g[STATE_SYM] = { shellSeq: 100, holeSeq: 100, actionCount: 0 };
  return g[STATE_SYM];
}
