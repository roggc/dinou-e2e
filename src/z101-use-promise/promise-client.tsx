"use client";
import { Suspense, use, useState } from "react";
import { HoleErrorBoundary } from "../e2e-101-103/ui";

export type Z101PromisePayload = { label: string; seq: number };
export type Z101PprPayload = { user: string; seq: number };

function FastReader({ promise }: { promise: Promise<Z101PromisePayload> }) {
  const data = use(promise);
  return <div id="z101-fast-value">{`${data.label}:${data.seq}`}</div>;
}

function SlowReader({ promise }: { promise: Promise<Z101PromisePayload> }) {
  const data = use(promise);
  return <div id="z101-slow-value">{`${data.label}:${data.seq}`}</div>;
}

export function Z101PromiseConsumer({
  fastPromise,
  slowPromise,
}: {
  fastPromise: Promise<Z101PromisePayload>;
  slowPromise: Promise<Z101PromisePayload>;
}) {
  const [clicks, setClicks] = useState(0);
  return (
    <div id="z101-consumer">
      <button id="z101-client-btn" type="button" onClick={() => setClicks((c) => c + 1)}>
        Click
      </button>
      <span id="z101-client-count">{clicks}</span>
      <Suspense fallback={<div id="z101-fast-fb">Loading fast...</div>}>
        <FastReader promise={fastPromise} />
      </Suspense>
      <div id="z101-slow-container">
        <HoleErrorBoundary id="z101-slow-err">
          <Suspense fallback={<div id="z101-slow-fb">Loading slow...</div>}>
            <SlowReader promise={slowPromise} />
          </Suspense>
        </HoleErrorBoundary>
      </div>
    </div>
  );
}

function PprReader({ promise }: { promise: Promise<Z101PprPayload> }) {
  const data = use(promise);
  return <div id="z101-ppr-promise-val">{`ppr:${data.user}:${data.seq}`}</div>;
}

export function Z101PprPromiseConsumer({
  userPromise,
}: {
  userPromise: Promise<Z101PprPayload>;
}) {
  const [clicks, setClicks] = useState(0);
  return (
    <div id="z101-ppr-consumer">
      <button id="z101-ppr-client-btn" type="button" onClick={() => setClicks((c) => c + 1)}>
        Click PPR
      </button>
      <span id="z101-ppr-client-count">{clicks}</span>
      <Suspense fallback={<div id="z101-ppr-promise-fb">Loading PPR promise...</div>}>
        <PprReader promise={userPromise} />
      </Suspense>
    </div>
  );
}
