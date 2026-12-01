export type E2e104State = {
  z104PingCount: number;
  z104SseTicksProduced: number;
  z104SseCancelCalled: boolean;
  z104SseSignalAborted: boolean;
};

const STATE_SYM = Symbol.for("dinou.e2e.104.state.v1");

export function createDefaultState(): E2e104State {
  return {
    z104PingCount: 0,
    z104SseTicksProduced: 0,
    z104SseCancelCalled: false,
    z104SseSignalAborted: false,
  };
}

export function getE2e104State(): E2e104State {
  const g = globalThis as Record<symbol, E2e104State>;
  if (!g[STATE_SYM]) g[STATE_SYM] = createDefaultState();
  return g[STATE_SYM];
}

export function resetE2e104State(): E2e104State {
  const g = globalThis as Record<symbol, E2e104State>;
  g[STATE_SYM] = createDefaultState();
  return g[STATE_SYM];
}
