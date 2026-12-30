import { getContext } from "dinou";
import { DinouCacheSlot } from "dinou/server";
import { nextUnloadGuardSlotTick } from "../state";
import EditorClient from "./EditorClient";

async function UnloadGuardSlotBody() {
  const tick = nextUnloadGuardSlotTick();
  return <span data-testid="ug-slot-value">{`slot-tick:${tick}`}</span>;
}

export default function UnloadGuardEditorPage() {
  const ctx = getContext();
  const rawMode = String(ctx?.req?.query?.mode || "standard");
  const mode =
    rawMode === "legacy-empty" ||
    rawMode === "legacy-returnvalue" ||
    rawMode === "legacy-onbeforeunload" ||
    rawMode === "none"
      ? rawMode
      : "standard";

  return (
    <main data-testid="unload-guard-editor-page">
      <EditorClient initialMode={mode} />
      <div data-testid="ug-slot-wrapper" style={{ marginTop: 12 }}>
        <DinouCacheSlot
          id="unload-guard-slot"
          tag="unload-guard-slot-tag"
          revalidate={0}
        >
          <UnloadGuardSlotBody />
        </DinouCacheSlot>
      </div>
    </main>
  );
}
