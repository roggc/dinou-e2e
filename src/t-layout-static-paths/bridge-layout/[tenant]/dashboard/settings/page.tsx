const BL_SET_SEQ_KEY = Symbol.for("dinou.e2e.lsp.bl.settings.seq");

export default function LspBridgeDashSettings({
  params,
}: {
  params: { tenant: string };
}) {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[BL_SET_SEQ_KEY] = g[BL_SET_SEQ_KEY] || {});
  const seq = (map[params.tenant] = (map[params.tenant] || 0) + 1);

  return (
    <main data-testid="lsp-bl-settings" data-bl-settings-seq={String(seq)}>
      {`LSP_BL_SETTINGS:${params.tenant}:seq:${seq}`}
    </main>
  );
}
