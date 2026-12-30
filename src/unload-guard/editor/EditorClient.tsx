"use client";

import { useEffect, useState } from "react";
import { Link, refreshSlot, useRouter } from "dinou";
import { saveDraft, saveDraftSlow } from "../actions";

declare global {
  interface Window {
    __testSaveDraft?: (
      text: string
    ) => Promise<{ savedText: string; count: number }>;
  }
}

export default function EditorClient({
  initialMode = "standard",
}: {
  initialMode?: string;
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [dirty, setDirty] = useState(false);
  const [status, setStatus] = useState("Idle");
  const [saveCount, setSaveCount] = useState(0);
  const [shouldThrow, setShouldThrow] = useState(false);

  const mode = initialMode || "standard";

  if (shouldThrow) {
    throw new Error("UNLOAD_GUARD_RENDER_BOOM");
  }

  useEffect(() => {
    window.__testSaveDraft = async (overrideText: string) => {
      const res = await saveDraft(overrideText);
      setStatus(`Saved: ${res.savedText}`);
      setSaveCount(res.count);
      return res;
    };
    return () => {
      delete window.__testSaveDraft;
    };
  }, []);

  useEffect(() => {
    if (!dirty || mode === "none") {
      return;
    }

    if (mode === "legacy-onbeforeunload") {
      const prev = window.onbeforeunload;
      window.onbeforeunload = () => "Unsaved changes";
      return () => {
        window.onbeforeunload = prev ?? null;
      };
    }

    const handler = (e: BeforeUnloadEvent) => {
      if (mode === "standard") {
        e.preventDefault();
        e.returnValue = "";
      } else if (mode === "legacy-empty") {
        // Legacy idiom without e.preventDefault()
        e.returnValue = "";
      } else if (mode === "legacy-returnvalue") {
        // Legacy non-empty returnValue idiom without e.preventDefault()
        e.returnValue = "Unsaved changes";
      }
    };

    window.addEventListener("beforeunload", handler);
    return () => {
      window.removeEventListener("beforeunload", handler);
    };
  }, [dirty, mode]);

  const handleSave = async () => {
    setStatus("Saving...");
    const res = await saveDraft(text);
    setStatus(`Saved: ${res.savedText}`);
    setSaveCount(res.count);
  };

  const handleSlowSave = async () => {
    setStatus("Saving slow...");
    const res = await saveDraftSlow(text, 600);
    setStatus(`Saved: ${res.savedText}`);
    setSaveCount(res.count);
  };

  return (
    <section data-testid="editor-root" data-mode={mode}>
      <h1>Unload Guard Editor ({mode})</h1>

      <div>
        <textarea
          data-testid="editor-input"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            setDirty(true);
          }}
          placeholder="Type draft text..."
        />
      </div>

      <div data-testid="dirty-state">{dirty ? "dirty" : "clean"}</div>
      <div data-testid="save-status">{status}</div>
      <div data-testid="save-count">{String(saveCount)}</div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 8 }}>
        <button type="button" data-testid="save-btn" onClick={handleSave}>
          Save
        </button>
        <button
          type="button"
          data-testid="slow-save-btn"
          onClick={handleSlowSave}
        >
          Slow Save
        </button>
        <button
          type="button"
          data-testid="throw-error-btn"
          onClick={() => setShouldThrow(true)}
        >
          Trigger Render Error
        </button>
        <button
          type="button"
          data-testid="refresh-slot-btn"
          onClick={() => refreshSlot("unload-guard-slot", { fresh: true })}
        >
          Refresh Slot
        </button>
      </div>

      <nav style={{ display: "flex", gap: 12, marginTop: 12 }}>
        <Link href="/unload-guard/other" data-testid="internal-link">
          Internal Other
        </Link>
        <a
          href="https://example.invalid/"
          data-testid="external-link"
          onClick={(e) => {
            e.preventDefault();
            router.push("https://example.invalid/");
          }}
        >
          External Link
        </a>
        <a
          href="/unload-guard/other"
          data-dinou-reload
          data-testid="hard-nav-link"
        >
          Hard Nav Other
        </a>
        <a
          href="/api/unload-guard/download"
          data-dinou-reload
          data-testid="download-link"
        >
          Download Attachment
        </a>
      </nav>
    </section>
  );
}
