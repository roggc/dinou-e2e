import type { ReactNode } from "react";
import { Link } from "dinou";

export default function TRwRootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <head>
        <meta charSet="UTF-8" />
        <title>Dinou Rewrite E2E</title>
      </head>
      <body>
        <header data-testid="trw-root-layout">
          <span>TRW_ROOT_LAYOUT</span>
          <nav>
            <Link href="/t-rewrite/shop" prefetch data-testid="trw-link-shop-prefetch">
              Shop Prefetch
            </Link>
            <Link href="/t-rewrite/landing" data-testid="trw-link-landing">
              Landing
            </Link>
          </nav>
        </header>
        <main>{children}</main>
      </body>
    </html>
  );
}
