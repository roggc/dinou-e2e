import React from "react";
import { DinouCacheSlot } from "dinou/server";
import { getHsCsState } from "../hscs-state";

export default function HsCacheSlotNoCachePage() {
  const st = getHsCsState();

  return (
    <div
      id="hscs-nocache-page"
      className="p-4 rounded-xl bg-slate-900 border border-rose-500/50 space-y-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-bold text-rose-200">
          NoCache Route (Dynamic Non-PPR Host via &lt;DinouCacheSlot revalidate=&#123;0&#125;&gt;)
        </h2>
        <div className="font-mono">
          NoCache Outer Seq:{" "}
          <strong id="hscs-nocache-outer-seq">{st.pageASeq}</strong>
        </div>
      </div>

      {/* Dynamic revalidate={0} Bypass Slot on Non-PPR route: bypasses slot storage AND marks host page dynamic */}
      <DinouCacheSlot id="hscs-page-a-nocache-slot" revalidate={0}>
        {async () => {
          const s = getHsCsState();
          return (
            <div
              id="hscs-page-a-nocache-slot-box"
              className="p-3 rounded-lg bg-slate-950 border border-rose-500/60 space-y-2"
            >
              <div>
                NoCache <code>revalidate=&#123;0&#125;</code> Slot Seq:{" "}
                <strong
                  id="hscs-page-a-nocache-slot-seq"
                  className="text-rose-300"
                >
                  {s.pageANoCacheSlotSeq}
                </strong>
              </div>
            </div>
          );
        }}
      </DinouCacheSlot>
    </div>
  );
}
