const FLAGS_KEY = Symbol.for("dinou.e2e.isgEdge.recover.flags");
const COUNTERS_KEY = Symbol.for("dinou.e2e.isgEdge.counters");

export function getRecoverFlags(): Record<string, string> {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, string>>;
  if (!g[FLAGS_KEY]) {
    g[FLAGS_KEY] = {};
  }
  return g[FLAGS_KEY];
}

export function nextIsgEdgeCounter(bucket: string, key: string): number {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  if (!g[COUNTERS_KEY]) {
    g[COUNTERS_KEY] = {};
  }
  const fullKey = `${bucket}:${key}`;
  const next = (g[COUNTERS_KEY][fullKey] || 0) + 1;
  g[COUNTERS_KEY][fullKey] = next;
  return next;
}
