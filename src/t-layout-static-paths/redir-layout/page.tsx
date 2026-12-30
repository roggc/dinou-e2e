const RL_PAGE_SEQ_KEY = Symbol.for("dinou.e2e.lsp.rl.page.seq");

export default function LspRedirLayoutStaticPage() {
  const g = globalThis as unknown as Record<PropertyKey, number>;
  const seq = (g[RL_PAGE_SEQ_KEY] = (g[RL_PAGE_SEQ_KEY] || 0) + 1);
  return (
    <main data-testid="lsp-rl-page" data-rl-page-seq={String(seq)}>
      {`LSP_RL_PAGE:seq:${seq}`}
    </main>
  );
}
