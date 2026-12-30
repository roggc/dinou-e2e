export default function LspDynLayoutIndex({
  params,
}: {
  params: { lang: string };
}) {
  return (
    <main data-testid="lsp-dyn-index">{`LSP_DYN_INDEX:${params.lang}`}</main>
  );
}
