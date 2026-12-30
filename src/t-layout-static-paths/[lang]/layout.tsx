import type { ReactNode } from "react";
import { Link } from "dinou";

const LAYOUT_SEQ_KEY = Symbol.for("dinou.e2e.lsp.lang.layout.seq");

export default function LspLangLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: { lang: string };
}) {
  const g = globalThis as unknown as Record<PropertyKey, Record<string, number>>;
  const map = (g[LAYOUT_SEQ_KEY] = g[LAYOUT_SEQ_KEY] || {});
  const seq = (map[params.lang] = (map[params.lang] || 0) + 1);

  return (
    <section
      data-testid="lsp-lang-layout"
      data-lang={params.lang}
      data-layout-seq={String(seq)}
    >
      <nav style={{ display: "flex", gap: 10 }}>
        <Link
          href="/t-layout-static-paths/[lang]"
          params={{ lang: params.lang }}
          data-testid="lsp-link-index"
        >
          Index ({params.lang})
        </Link>
        <Link
          href="/t-layout-static-paths/[lang]/faq"
          params={{ lang: params.lang }}
          data-testid="lsp-link-faq"
        >
          FAQ ({params.lang})
        </Link>
        <Link
          href="/t-layout-static-paths/[lang]/faq"
          params={{ lang: "en" }}
          data-testid="lsp-link-en-faq"
        >
          EN FAQ
        </Link>
        <Link
          href="/t-layout-static-paths/[lang]/faq"
          params={{ lang: "es" }}
          data-testid="lsp-link-es-faq"
        >
          ES FAQ
        </Link>
        <Link
          href="/t-layout-static-paths/[lang]"
          params={{ lang: "es" }}
          data-testid="lsp-link-es-index"
        >
          ES Index
        </Link>
      </nav>
      {children}
    </section>
  );
}
