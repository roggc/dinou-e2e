"use client";

import { useEffect, useState } from "react";
import { Link } from "dinou";
import { z105IncrementAction, z105MutateState, z105ResetState } from "./actions";

export function Z105CspClientPanel() {
  const [clientCount, setClientCount] = useState(0);
  const [actionCount, setActionCount] = useState(0);
  const [actionTag, setActionTag] = useState("idle");

  useEffect(() => {
    (window as any).__E2E_105__ = {
      mutate: z105MutateState,
      reset: z105ResetState,
    };
  }, []);

  async function onServerAction() {
    const res = await z105IncrementAction("csp-ok");
    setActionCount(res.count);
    setActionTag(res.tag);
  }

  return (
    <div id="z105-client-panel">
      <div id="z105-client-count">{clientCount}</div>
      <button id="btn-z105-client" type="button" onClick={() => setClientCount((c) => c + 1)}>
        Increment Client
      </button>
      <div id="z105-action-count">{actionCount}</div>
      <div id="z105-action-tag">{actionTag}</div>
      <button id="btn-z105-action" type="button" onClick={onServerAction}>
        Run Server Action
      </button>
      <Link id="link-z105-to-b" href="/e2e-105/csp-nonce/b">
        Go to Page B
      </Link>
    </div>
  );
}

export function Z105PageBClient() {
  const [count, setCount] = useState(0);
  return (
    <div id="z105-page-b-client">
      <div id="z105-b-count">{count}</div>
      <button id="btn-z105-b-count" type="button" onClick={() => setCount((c) => c + 1)}>
        Increment B
      </button>
      <Link id="link-z105-back" href="/e2e-105/csp-nonce">
        Back
      </Link>
    </div>
  );
}

export function Z105SsrClient() {
  const [clicks, setClicks] = useState(0);
  return (
    <div id="z105-ssr-client">
      <div id="z105-ssr-clicks">{clicks}</div>
      <button id="btn-z105-ssr-click" type="button" onClick={() => setClicks((c) => c + 1)}>
        Click SSR
      </button>
    </div>
  );
}
