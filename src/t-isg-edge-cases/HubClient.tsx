"use client";

import { useState } from "react";
import { Link } from "dinou";
import { setRecoverFlagAction } from "./actions";

export default function HubClient() {
  const [spaSlug, setSpaSlug] = useState("default-spa");
  const [recMode, setRecMode] = useState("m500");
  const [recSlug, setRecSlug] = useState("s1");
  const [recState, setRecState] = useState("fail-500");
  const [recStatus, setRecStatus] = useState("IDLE");

  const handleApplyRecoverFlag = async () => {
    setRecStatus("SAVING");
    const res = await setRecoverFlagAction(recMode, recSlug, recState);
    setRecStatus(`APPLIED:${res.key}:${res.state}`);
  };

  return (
    <main data-testid="isge-hub">
      <h1>ISG Edge Cases Hub</h1>

      <section data-testid="isge-spa-controls">
        <input
          data-testid="isge-spa-slug-input"
          value={spaSlug}
          onChange={(e) => setSpaSlug(e.target.value)}
        />
        <Link
          href="/t-isg-edge-cases/spa-cold/[slug]"
          params={{ slug: spaSlug }}
          prefetch={false}
          data-testid="isge-spa-go-link"
        >
          Go Cold SPA ISG
        </Link>
      </section>

      <section data-testid="isge-recover-controls">
        <input
          data-testid="isge-rec-mode"
          value={recMode}
          onChange={(e) => setRecMode(e.target.value)}
        />
        <input
          data-testid="isge-rec-slug"
          value={recSlug}
          onChange={(e) => setRecSlug(e.target.value)}
        />
        <input
          data-testid="isge-rec-state"
          value={recState}
          onChange={(e) => setRecState(e.target.value)}
        />
        <button
          type="button"
          data-testid="isge-rec-apply"
          onClick={handleApplyRecoverFlag}
        >
          Apply Recover Flag
        </button>
        <div data-testid="isge-rec-status">{recStatus}</div>
      </section>
    </main>
  );
}
