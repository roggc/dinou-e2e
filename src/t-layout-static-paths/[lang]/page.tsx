const INDEX_SEQ_KEY = Symbol.for("dinou.e2e.lsp.lang.index.seq");

export default function LspLangIndexPage({
  params,
}: {
  params: { lang: string };
}) {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[INDEX_SEQ_KEY] = g[INDEX_SEQ_KEY] || {});
  const seq = (map[params.lang] = (map[params.lang] || 0) + 1);

  return (
    <main data-testid="lsp-lang-index" data-index-seq={String(seq)}>
      {`LSP_INDEX:${params.lang}:seq:${seq}`}
    </main>
  );
}
