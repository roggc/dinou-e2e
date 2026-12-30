const FAQ_SEQ_KEY = Symbol.for("dinou.e2e.lsp.lang.faq.seq");

export default function LspLangFaqPage({
  params,
}: {
  params: { lang: string };
}) {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[FAQ_SEQ_KEY] = g[FAQ_SEQ_KEY] || {});
  const seq = (map[params.lang] = (map[params.lang] || 0) + 1);

  return (
    <main data-testid="lsp-lang-faq" data-faq-seq={String(seq)}>
      {`LSP_FAQ:${params.lang}:seq:${seq}`}
    </main>
  );
}
