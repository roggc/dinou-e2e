import { Link } from "dinou";

export default function LspRedirHub() {
  return (
    <main data-testid="lsp-redir-hub">
      <Link
        href="/t-layout-static-paths/redir-layout"
        prefetch={false}
        data-testid="lsp-link-redir-layout"
      >
        Go Redir Layout
      </Link>
      <Link
        href="/t-layout-static-paths/redir-slot"
        prefetch={false}
        data-testid="lsp-link-redir-slot"
      >
        Go Redir Slot
      </Link>
      <Link
        href="/t-layout-static-paths/redir-static"
        prefetch={false}
        data-testid="lsp-link-redir-static"
      >
        Go Redir Static
      </Link>
    </main>
  );
}
