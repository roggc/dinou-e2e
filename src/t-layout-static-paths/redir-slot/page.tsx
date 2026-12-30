const RS_PAGE_SEQ_KEY = Symbol.for("dinou.e2e.lsp.rs.page.seq");

export default function LspRedirSlotStaticPage() {
  const g = globalThis as unknown as Record<PropertyKey, number>;
  const seq = (g[RS_PAGE_SEQ_KEY] = (g[RS_PAGE_SEQ_KEY] || 0) + 1);
  return (
    <main data-testid="lsp-rs-page" data-rs-page-seq={String(seq)}>
      {`LSP_RS_PAGE:seq:${seq}`}
    </main>
  );
}
