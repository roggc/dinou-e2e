"use client";
import { useState } from "react";

const HEAVY_CANARY = "Z102_HEAVY_LAZY_CHUNK_CANARY_8842";

export default function HeavyLazyWidget({ token }: { token: string }) {
  const [count, setCount] = useState(0);
  return (
    <div id="z102-heavy-widget" data-canary={HEAVY_CANARY}>
      <div id="z102-heavy-token">{token}</div>
      <button id="z102-heavy-btn" type="button" onClick={() => setCount((c) => c + 1)}>
        Heavy +1
      </button>
      <span id="z102-heavy-count">{count}</span>
    </div>
  );
}
