"use client";

export default function UnloadGuardEditorError({
  error,
  reset,
}: {
  error: Error;
  reset?: () => void;
}) {
  return (
    <div data-testid="ug-error-boundary" role="alert">
      <h2>Unload Guard Error Boundary</h2>
      <p data-testid="ug-error-message">{error?.message || "unknown error"}</p>
      {reset ? (
        <button type="button" data-testid="ug-error-reset" onClick={reset}>
          Reset Boundary
        </button>
      ) : null}
    </div>
  );
}
