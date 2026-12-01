"use client";
import { useState } from "react";
import { z103ProtectedMutateAction, z103SignInAction } from "./actions";

export function Z103LoginControls() {
  const [status, setStatus] = useState("signed-out");
  return (
    <div id="z103-login-controls">
      <button
        id="btn-z103-login"
        type="button"
        onClick={async () => {
          const res = await z103SignInAction();
          if (res?.ok) setStatus("signed-in");
        }}
      >
        Sign In
      </button>
      <span id="z103-login-status">{status}</span>
    </div>
  );
}

export function Z103ProtectedControls({ initialCount }: { initialCount: number }) {
  const [liveCount, setLiveCount] = useState(initialCount);
  return (
    <div id="z103-protected-controls">
      <button
        id="btn-z103-protected-mutate"
        type="button"
        onClick={async () => {
          const res = await z103ProtectedMutateAction();
          if (res?.ok) setLiveCount(res.count);
        }}
      >
        Mutate Protected
      </button>
      <span id="z103-protected-live-count">{liveCount}</span>
    </div>
  );
}
