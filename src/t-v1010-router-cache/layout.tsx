import type { ReactNode } from "react";
import { Link } from "dinou";

export default function V1010RouterCacheLayout({
  children,
}: {
  children: ReactNode;
}) {
  return (
    <html lang="en">
      <head>
        <meta charSet="UTF-8" />
        <title>Dinou v10.0.10 Unified Router Cache</title>
      </head>
      <body>
        <section id="v1010-rc-root">
          <nav style={{ display: "flex", gap: 8, margin: "8px 0" }}>
            <Link
              id="link-v1010-static-b"
              href="/t-v1010-router-cache/static-b"
              prefetch={false}
            >
              Static B (3600s)
            </Link>
            <Link
              id="link-v1010-static-b-fresh"
              href="/t-v1010-router-cache/static-b"
              fresh
              prefetch={false}
            >
              Static B (Fresh)
            </Link>
            <Link
              id="link-v1010-ttl"
              href="/t-v1010-router-cache/ttl-page"
              prefetch={false}
            >
              TTL Page (1s)
            </Link>
            <Link
              id="link-v1010-dyn-exp"
              href="/t-v1010-router-cache/dyn-explicit"
              prefetch={false}
            >
              Dyn Explicit (0)
            </Link>
            <Link
              id="link-v1010-dyn-imp"
              href="/t-v1010-router-cache/dyn-implicit"
              prefetch={false}
            >
              Dyn Implicit
            </Link>
            <Link
              id="link-v1010-leaf-1"
              href="/t-v1010-router-cache/dyn-sub/leaf-1"
              prefetch={false}
            >
              Dyn Sub Leaf 1
            </Link>
            <Link
              id="link-v1010-leaf-2"
              href="/t-v1010-router-cache/dyn-sub/leaf-2"
              prefetch={false}
            >
              Dyn Sub Leaf 2
            </Link>
          </nav>
          <div id="v1010-rc-outlet">{children}</div>
        </section>
      </body>
    </html>
  );
}
