"use client";

import { useState } from "react";
import { toggleScopedExtraHeaderAndRevalidate } from "./actions";

export function PsciClientControls({
  label,
  revalScope,
}: {
  label: string;
  revalScope?: string;
}) {
  const [count, setCount] = useState(0);
  const [status, setStatus] = useState("idle");

  return (
    <div data-testid={`psci-controls-${label}`}>
      <button
        type="button"
        data-testid={`psci-inc-${label}`}
        onClick={() => setCount((c) => c + 1)}
      >
        {`count:${count}`}
      </button>
      {revalScope ? (
        <>
          <button
            type="button"
            data-testid="psci-enable-extra-btn"
            onClick={async () => {
              setStatus("enabling");
              await toggleScopedExtraHeaderAndRevalidate(revalScope, true);
              setStatus("enabled");
            }}
          >
            Enable Extra Layout Hole
          </button>
          <button
            type="button"
            data-testid="psci-disable-extra-btn"
            onClick={async () => {
              setStatus("disabling");
              await toggleScopedExtraHeaderAndRevalidate(revalScope, false);
              setStatus("disabled");
            }}
          >
            Disable Extra Layout Hole
          </button>
          <span data-testid="psci-reval-status">{status}</span>
        </>
      ) : null}
    </div>
  );
}
