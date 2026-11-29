import { DinouCacheSlot } from "dinou/server";
import CompilerLab from "./CompilerLab";
import { getZ10SlotSeq } from "./actions";

export default function ReactCompilerTestPage() {
  return (
    <main data-testid="z10-page">
      <h1>Series Z Phase 2 — Check #Z10: React Compiler Interop</h1>
      <section data-testid="z10-slot-wrapper">
        <DinouCacheSlot
          id="z10-compiler-slot"
          revalidate={3600}
          tags={["z10-slot-tag"]}
        >
          {async () => {
            const seq = await getZ10SlotSeq();
            return (
              <span data-testid="z10-slot-seq" data-slot-seq={String(seq)}>
                {`Z10_SLOT_SEQ:${seq}`}
              </span>
            );
          }}
        </DinouCacheSlot>
      </section>
      <CompilerLab />
    </main>
  );
}
