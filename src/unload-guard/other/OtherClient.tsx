"use client";

import { useState } from "react";
import { otherServerFn } from "../actions";

export default function OtherClient() {
  const [result, setResult] = useState("idle");

  return (
    <section data-testid="other-client">
      <button
        type="button"
        data-testid="other-sf-btn"
        onClick={async () => {
          const res = await otherServerFn("other-ping");
          setResult(`ok:${res.tag}:${res.count}`);
        }}
      >
        Call Other SF
      </button>
      <span data-testid="other-sf-result">{result}</span>
    </section>
  );
}
