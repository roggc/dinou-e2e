const ASYM_IDX_SEQ_KEY = Symbol.for("dinou.e2e.lsp.asym.index.seq");

export default function LspAsymIndex({
  params,
}: {
  params: { lang: string };
}) {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[ASYM_IDX_SEQ_KEY] = g[ASYM_IDX_SEQ_KEY] || {});
  const seq = (map[params.lang] = (map[params.lang] || 0) + 1);

  return (
    <main data-testid="lsp-asym-index" data-asym-index-seq={String(seq)}>
      {`LSP_ASYM_IDX:${params.lang}:seq:${seq}`}
    </main>
  );
}
