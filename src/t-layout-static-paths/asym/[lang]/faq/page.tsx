const ASYM_FAQ_SEQ_KEY = Symbol.for("dinou.e2e.lsp.asym.faq.seq");

export default function LspAsymFaq({
  params,
}: {
  params: { lang: string };
}) {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[ASYM_FAQ_SEQ_KEY] = g[ASYM_FAQ_SEQ_KEY] || {});
  const seq = (map[params.lang] = (map[params.lang] || 0) + 1);

  return (
    <main data-testid="lsp-asym-faq" data-asym-faq-seq={String(seq)}>
      {`LSP_ASYM_FAQ:${params.lang}:seq:${seq}`}
    </main>
  );
}
