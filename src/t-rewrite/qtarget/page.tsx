import { getContext } from "dinou";

export default function TRwQueryTarget() {
  const ctx = getContext() as any;
  return (
    <pre data-testid="trw-qtarget-json">
      {JSON.stringify({
        path: ctx?.req?.path,
        publicPath: ctx?.req?.publicPath,
        rewritten: ctx?.req?.rewritten,
        query: ctx?.req?.query,
      })}
    </pre>
  );
}
