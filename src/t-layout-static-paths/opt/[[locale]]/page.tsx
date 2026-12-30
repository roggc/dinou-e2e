const OPT_IDX_SEQ_KEY = Symbol.for("dinou.e2e.lsp.opt.index.seq");

export default function LspOptIndexPage({
  params,
}: {
  params: { locale?: string };
}) {
  const loc = params?.locale || "default";
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[OPT_IDX_SEQ_KEY] = g[OPT_IDX_SEQ_KEY] || {});
  const seq = (map[loc] = (map[loc] || 0) + 1);

  return (
    <main data-testid="lsp-opt-index" data-opt-index-seq={String(seq)}>
      {`LSP_OPT_INDEX:${loc}:seq:${seq}`}
    </main>
  );
}
