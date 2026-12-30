export default function LspBridgePassDash({
  params,
}: {
  params: { tenant: string };
}) {
  return (
    <main data-testid="lsp-bp-dash">{`LSP_BP_DASH:${params.tenant}`}</main>
  );
}
