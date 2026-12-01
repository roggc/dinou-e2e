"use client";

import { useEffect, useState } from "react";
import { z104GetState, z104ResetState, z104ValidPingAction } from "./actions";

export function SkewClient({ initialCount }: { initialCount: number }) {
  const [count, setCount] = useState(initialCount);
  const [lastPong, setLastPong] = useState("none");

  useEffect(() => {
    (window as any).__E2E_104__ = {
      getState: z104GetState,
      resetState: z104ResetState,
    };
  }, []);

  async function onPing() {
    const res = await z104ValidPingAction("pong");
    setCount(res.count);
    setLastPong(res.pong);
  }

  return (
    <section id="z104-client-panel">
      <div id="z104-ping-count">{count}</div>
      <div id="z104-last-pong">{lastPong}</div>
      <button id="btn-z104-ping" type="button" onClick={onPing}>
        Ping Valid Action
      </button>
    </section>
  );
}
