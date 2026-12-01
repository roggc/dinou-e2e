"use client";
import { Suspense, lazy, useState } from "react";

const HeavyLazyWidget = lazy(() => import("./heavy-lazy-widget"));
const ModalLazyWidget = lazy(() => import("./modal-lazy-widget"));

export function Z102LazyHostClient({ token }: { token: string }) {
  const [showModal, setShowModal] = useState(false);
  return (
    <div id="z102-lazy-host">
      <Suspense fallback={<div id="z102-heavy-fb">Loading heavy chunk...</div>}>
        <HeavyLazyWidget token={token} />
      </Suspense>
      <button id="z102-open-modal" type="button" onClick={() => setShowModal(true)}>
        Open Lazy Modal
      </button>
      {showModal ? (
        <Suspense fallback={<div id="z102-modal-fb">Loading modal chunk...</div>}>
          <ModalLazyWidget />
        </Suspense>
      ) : null}
    </div>
  );
}
