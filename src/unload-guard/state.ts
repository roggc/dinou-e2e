const STATE_KEY = Symbol.for("dinou.e2e.unloadGuard.state.v1");

interface UnloadGuardState {
  saveCount: number;
  otherCount: number;
  slotTick: number;
}

export function getUnloadGuardState(): UnloadGuardState {
  const g = globalThis as Record<PropertyKey, unknown>;
  if (!g[STATE_KEY]) {
    g[STATE_KEY] = {
      saveCount: 0,
      otherCount: 0,
      slotTick: 0,
    } satisfies UnloadGuardState;
  }
  return g[STATE_KEY] as UnloadGuardState;
}

export function nextUnloadGuardSlotTick(): number {
  const s = getUnloadGuardState();
  s.slotTick += 1;
  return s.slotTick;
}
