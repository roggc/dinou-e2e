"use client";
import { Component, useEffect, useState, type ReactNode } from "react";
import { e2eGetState, e2eMutateState, e2eResetState } from "./controls-actions";

export function E2eStateBridge() {
  useEffect(() => {
    (window as any).__E2E_STATE__ = {
      getState: e2eGetState,
      mutateState: e2eMutateState,
      resetState: e2eResetState,
    };
  }, []);
  return null;
}

export function LayoutProbe({ id, label }: { id: string; label: string }) {
  const [mountId, setMountId] = useState("ssr");
  const [count, setCount] = useState(0);
  useEffect(() => {
    setMountId(`m-${Math.random().toString(36).slice(2, 8)}`);
  }, []);
  return (
    <div data-testid={id}>
      <span>{label}</span>{" "}
      <strong id={`${id}-mount`}>{mountId}</strong>{" "}
      <strong id={`${id}-count`}>{count}</strong>{" "}
      <button id={`${id}-btn`} type="button" onClick={() => setCount((c) => c + 1)}>
        +1
      </button>
    </div>
  );
}

export class HoleErrorBoundary extends Component<
  { id: string; children: ReactNode },
  { hasError: boolean; message: string }
> {
  state = { hasError: false, message: "" };
  static getDerivedStateFromError(err: unknown) {
    return { hasError: true, message: err instanceof Error ? err.message : String(err) };
  }
  render() {
    if (this.state.hasError) {
      return <div id={this.props.id}>Isolated Hole Error: {this.state.message}</div>;
    }
    return this.props.children;
  }
}
