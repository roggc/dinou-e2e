export default function LspDynLayoutFaq({
  params,
}: {
  params: { lang: string };
}) {
  return <main data-testid="lsp-dyn-faq">{`LSP_DYN_FAQ:${params.lang}`}</main>;
}
