const OPT_FAQ_SEQ_KEY = Symbol.for("dinou.e2e.lsp.opt.faq.seq");

export default function LspOptFaqPage({
  params,
}: {
  params: { locale?: string };
}) {
  const loc = params?.locale || "default";
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[OPT_FAQ_SEQ_KEY] = g[OPT_FAQ_SEQ_KEY] || {});
  const seq = (map[loc] = (map[loc] || 0) + 1);

  return (
    <main data-testid="lsp-opt-faq" data-opt-faq-seq={String(seq)}>
      {`LSP_OPT_FAQ:${loc}:seq:${seq}`}
    </main>
  );
}
