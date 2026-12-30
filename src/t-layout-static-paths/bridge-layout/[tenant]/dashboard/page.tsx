const BL_IDX_SEQ_KEY = Symbol.for("dinou.e2e.lsp.bl.index.seq");

export default function LspBridgeDashIndex({
  params,
}: {
  params: { tenant: string };
}) {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[BL_IDX_SEQ_KEY] = g[BL_IDX_SEQ_KEY] || {});
  const seq = (map[params.tenant] = (map[params.tenant] || 0) + 1);

  return (
    <main data-testid="lsp-bl-index" data-bl-index-seq={String(seq)}>
      {`LSP_BL_IDX:${params.tenant}:seq:${seq}`}
    </main>
  );
}
