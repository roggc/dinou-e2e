"use client";

import {
  useActionState,
  useEffect,
  useOptimistic,
  useRef,
  useState,
  useTransition,
} from "react";
import { useRouter, useSearchParams } from "dinou";
import {
  submitCompiledNoteAction,
  bumpZ10SlotAction,
  resetZ10StateAction,
} from "./actions";

function MemoizedLeaf({
  staticLabel,
  onPing,
}: {
  staticLabel: string;
  onPing: () => void;
}) {
  const countElRef = useRef<HTMLSpanElement | null>(null);
  const rendersRef = useRef(0);

  useEffect(() => {
    rendersRef.current += 1;
    if (countElRef.current) {
      countElRef.current.textContent = String(rendersRef.current);
      countElRef.current.setAttribute(
        "data-render-count",
        String(rendersRef.current)
      );
    }
  });

  return (
    <div data-testid="z10-memo-leaf" data-label={staticLabel}>
      <span
        ref={countElRef}
        data-testid="z10-memo-renders"
        data-render-count="0"
      >
        0
      </span>
      <button type="button" data-testid="z10-memo-ping" onClick={onPing}>
        Ping Compiled Leaf
      </button>
    </div>
  );
}

function NoMemoLeaf({
  staticLabel,
  onPing,
}: {
  staticLabel: string;
  onPing: () => void;
}) {
  const countElRef = useRef<HTMLSpanElement | null>(null);
  const rendersRef = useRef(0);

  useEffect(() => {
    rendersRef.current += 1;
    if (countElRef.current) {
      countElRef.current.textContent = String(rendersRef.current);
      countElRef.current.setAttribute(
        "data-render-count",
        String(rendersRef.current)
      );
    }
  });

  return (
    <div data-testid="z10-nomemo-leaf" data-label={staticLabel}>
      <span
        ref={countElRef}
        data-testid="z10-nomemo-renders"
        data-render-count="0"
      >
        0
      </span>
      <button type="button" data-testid="z10-nomemo-ping" onClick={onPing}>
        Ping NoMemo Leaf
      </button>
    </div>
  );
}

function CompilerMemoParent() {
  const [parentCount, setParentCount] = useState(0);
  const [pingCount, setPingCount] = useState(0);

  // Plain inline callback WITHOUT manual useCallback — React Compiler auto-memoizes this!
  const handlePing = () => {
    setPingCount((c) => c + 1);
  };

  return (
    <section data-testid="z10-memo-section">
      <h2>Compiled Parent (Auto-Memoized)</h2>
      <span data-testid="z10-parent-count">{parentCount}</span>
      <span data-testid="z10-ping-count">{pingCount}</span>
      <button
        type="button"
        data-testid="z10-inc-parent"
        onClick={() => setParentCount((c) => c + 1)}
      >
        Increment Parent
      </button>
      <MemoizedLeaf staticLabel="fixed-z10" onPing={handlePing} />
    </section>
  );
}

function NoMemoParent() {
  "use no memo";
  const [count, setCount] = useState(0);
  const handlePing = () => {};

  return (
    <section data-testid="z10-nomemo-section">
      <h2>Opt-Out Parent (&quot;use no memo&quot;)</h2>
      <span data-testid="z10-nomemo-parent-count">{count}</span>
      <button
        type="button"
        data-testid="z10-inc-nomemo"
        onClick={() => setCount((c) => c + 1)}
      >
        Increment NoMemo Parent
      </button>
      <NoMemoLeaf staticLabel="fixed-z10" onPing={handlePing} />
    </section>
  );
}

function React19PrimitivesLab() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const activeFilter = searchParams.get("filter") || "all";

  const [actionState, formAction, isActionPending] = useActionState(
    submitCompiledNoteAction,
    { items: [], lastSeq: 0 }
  );
  const [optimisticItems, addOptimisticItem] = useOptimistic(
    actionState.items,
    (current: string[], nextLabel: string) => [...current, `opt:${nextLabel}`]
  );
  const [noteInput, setNoteInput] = useState("hello");
  const [isSlotPending, startSlotTransition] = useTransition();

  const handleSubmit = (formData: FormData) => {
    const val = String(formData.get("note") || "").trim();
    if (val) {
      addOptimisticItem(val);
    }
    return formAction(formData);
  };

  const handleBumpAndRefreshSlot = () => {
    startSlotTransition(async () => {
      await bumpZ10SlotAction();
      router.refreshSlot("z10-compiler-slot", { fresh: true });
    });
  };

  const handleReset = () => {
    startSlotTransition(async () => {
      await resetZ10StateAction();
      router.refreshSlot("z10-compiler-slot", { fresh: true });
    });
  };

  return (
    <section data-testid="z10-primitives-section">
      <h2>React 19 Primitives + Dinou Hooks Under Compiler</h2>

      <div data-testid="z10-search-filter">{activeFilter}</div>
      <button
        type="button"
        data-testid="z10-set-filter-active"
        onClick={() =>
          router.push("/t-z-react-compiler?filter=active", { scroll: false })
        }
      >
        Filter Active
      </button>
      <button
        type="button"
        data-testid="z10-set-filter-archived"
        onClick={() =>
          router.push("/t-z-react-compiler?filter=archived", { scroll: false })
        }
      >
        Filter Archived
      </button>

      <form action={handleSubmit} data-testid="z10-action-form">
        <input
          name="note"
          data-testid="z10-note-input"
          value={noteInput}
          onChange={(e) => setNoteInput(e.target.value)}
        />
        <button
          type="submit"
          data-testid="z10-submit-note"
          disabled={isActionPending}
        >
          Submit Compiled Action
        </button>
      </form>
      <div data-testid="z10-optimistic-items">{optimisticItems.join("|")}</div>
      <div data-testid="z10-action-last-seq">{actionState.lastSeq}</div>

      <button
        type="button"
        data-testid="z10-refresh-slot"
        disabled={isSlotPending}
        onClick={handleBumpAndRefreshSlot}
      >
        Bump &amp; Refresh Slot
      </button>
      <button
        type="button"
        data-testid="z10-reset-state"
        onClick={handleReset}
      >
        Reset Z10 State
      </button>
    </section>
  );
}

export default function CompilerLab() {
  return (
    <div data-testid="z10-compiler-lab">
      <CompilerMemoParent />
      <NoMemoParent />
      <React19PrimitivesLab />
    </div>
  );
}
