"use client";

import { useState } from "react";
import { useRouter, usePathname, refreshSlot } from "dinou";
import {
  bumpAlphaShellAndRevalidate,
  bumpAlphaSlotOnly,
  redirectRelativeFromShop,
} from "./actions";

export function TRwShopControls({ variant }: { variant: string }) {
  const router = useRouter();
  const pathname = usePathname();
  const [status, setStatus] = useState("idle");

  return (
    <div data-testid={`trw-controls-${variant}`}>
      <span data-testid={`trw-pathname-${variant}`}>{pathname}</span>
      <button
        type="button"
        data-testid="trw-btn-refresh"
        onClick={() => router.refresh()}
      >
        Refresh
      </button>
      <button
        type="button"
        data-testid="trw-btn-slot"
        onClick={async () => {
          setStatus("slot-pending");
          await bumpAlphaSlotOnly();
          await refreshSlot("trw-alpha-slot", { fresh: true });
          setStatus("slot-done");
        }}
      >
        Refresh Slot
      </button>
      <button
        type="button"
        data-testid="trw-btn-reval"
        onClick={async () => {
          setStatus("reval-pending");
          await bumpAlphaShellAndRevalidate();
          router.refresh();
          setStatus("reval-done");
        }}
      >
        Revalidate Relative
      </button>
      <button
        type="button"
        data-testid="trw-btn-redirect"
        onClick={async () => {
          await redirectRelativeFromShop();
        }}
      >
        Redirect Gracias
      </button>
      <span data-testid="trw-status">{status}</span>
    </div>
  );
}
