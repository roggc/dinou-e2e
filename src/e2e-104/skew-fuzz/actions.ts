"use server";

import { getE2e104State, resetE2e104State } from "../state";

export async function z104ValidPingAction(tag: string) {
  const s = getE2e104State();
  s.z104PingCount += 1;
  return { ok: true, pong: `${tag}:#${s.z104PingCount}`, count: s.z104PingCount };
}

export async function z104GetState() {
  return getE2e104State();
}

export async function z104ResetState() {
  return resetE2e104State();
}
