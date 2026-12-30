const BP_SET_SEQ_KEY = Symbol.for("dinou.e2e.lsp.bp.settings.seq");

export default function LspBridgePassSettings({
  params,
}: {
  params: { tenant: string };
}) {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[BP_SET_SEQ_KEY] = g[BP_SET_SEQ_KEY] || {});
  const seq = (map[params.tenant] = (map[params.tenant] || 0) + 1);

  return (
    <main data-testid="lsp-bp-settings" data-bp-seq={String(seq)}>
      {`LSP_BP_SETTINGS:${params.tenant}:seq:${seq}`}
    </main>
  );
}
